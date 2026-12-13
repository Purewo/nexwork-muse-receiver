// Outbound only. Pair once over HTTPS. Every subsequent operation signs a fresh request.
import {createHash,createPrivateKey,createPublicKey,generateKeyPairSync,randomUUID,sign} from "node:crypto";
import {lstat,mkdir,readFile,rename,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {homedir} from "node:os";
import {workspace,download,upload} from "./files.mjs";

const hash = value=>createHash("sha256").update(value).digest("hex");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validOrigin = origin=>{
  const url=new URL(origin);
  // No paths, credentials or executable shell syntax in the generated detector.
  if(url.origin!==origin || !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(origin))
    throw Error("Invalid invitation");
  return origin;
};

export function invitation(link) {
  const match=/^(https:\/\/[^/]+)\/api\/v1\/agent-registry\/([^/]+)\/report#([A-Za-z0-9_-]{43})$/.exec(link);
  if(!match || !uuid.test(match[2])) throw Error("Invalid invitation");
  return {origin:validOrigin(match[1]),registration:match[2],ticket:match[3]};
}

export async function selected(base) {
  let data;
  try {data=JSON.parse(await readFile(join(base,"center.json"),"utf8"));}
  catch(e) {if(e.code==="ENOENT") return null;throw e;}
  if(!uuid.test(data.registration)) throw Error("Invalid registration");
  return {origin:validOrigin(data.origin),registration:data.registration};
}

const address=({origin,registration})=>origin+"/api/v1/agent-registry/"+registration;
const home=(base,target)=>join(base,"centers",hash(address(target)));

async function persist(path,data) {
  const tmp=path+"."+randomUUID();
  await writeFile(tmp,JSON.stringify(data),{flag:"wx",mode:0o600,flush:true});
  await rename(tmp,path);
}

async function local(base,target,create=false) {
  const dir=home(base,target);
  const path=join(dir,"signing.der");
  if(create) {
    await mkdir(dir,{recursive:true,mode:0o700});
    if(!(await lstat(dir)).isDirectory()) throw Error("Unsafe identity file");
    try {
      await writeFile(path,generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8",format:"der"}),
                      {flag:"wx",mode:0o600,flush:true});
    } catch(e) {if(e.code!=="EEXIST") throw e;}
  }
  const stat=await lstat(path);
  if(!stat.isFile() || (process.platform!=="win32" && (stat.mode&0o077))) throw Error("Unsafe identity file");
  const key=createPrivateKey({key:await readFile(path),type:"pkcs8",format:"der"});
  if(key.asymmetricKeyType!=="ed25519") throw Error("Unsafe identity file");
  const pub=createPublicKey(key).export({type:"spki",format:"der"}).subarray(-32);
  return {dir,key,public_key:pub.toString("hex"),agent_id:hash(pub)};
}

let lastSequence=0;
async function send(target,identity,action,body,ticket) {
  const report=action==="report";
  const {public_key,key}=identity;
  const sequence=Math.max(Date.now()*1000,lastSequence+1), timestamp=Math.floor(Date.now()/1000);
  lastSequence=sequence;
  const packet={version:1,public_key,sequence,timestamp};
  let parts;
  if(report) {
    packet.kind=ticket?"join":"heartbeat";
    packet.source="muse";
    parts=["nexwork-agent-v1",target.registration,packet.kind,packet.source,
           public_key,sequence,timestamp,ticket?hash(ticket):"-"];
  } else {
    packet.body=JSON.stringify(body);
    parts=["nexwork-inbox-v1",target.registration,public_key,sequence,timestamp,hash(packet.body)];
  }
  packet.signature=sign(null,Buffer.from(parts.join("\n")),key).toString("hex");
  const headers={"Content-Type":"application/json"};
  if(ticket) headers.authorization="Bearer "+ticket;
  const r=await fetch(address(target)+"/"+action,{method:"POST",headers,body:JSON.stringify(packet),
                                            signal:AbortSignal.timeout(15000),redirect:"error"});
  if(!r.ok) {
    const code=(await r.json().catch(()=>null))?.code;
    if(typeof code==="string" && /^AGENT_[A-Z_]+$/.test(code)) throw Error(code);
    throw Error("HTTP "+r.status);
  }
  const result=await r.json();
  if(report && (result.registration_id!==target.registration ||
    result.agent_id!==identity.agent_id || result.sequence!==sequence)) throw Error("Wrong center receipt");
  return result;
}

export async function connect(base,link,replace=false) {
  const {ticket,...target}=invitation(link);
  const existing=await selected(base);
  if(existing && address(existing)!==address(target) && !replace) throw Error("Another sender is selected");
  const me=await local(base,target,true);
  try {await send(target,me,"report",null,ticket);}
  catch(e) {
    if(e.message!=="AGENT_INVITE_USED") throw e;
    // Only the first key can recover an interrupted join.
    await send(target,me,"report");
  }
  await persist(join(base,"center.json"),target);
  return centerStatus(base,target);
}

export async function centerStatus(base,target,check=false) {
  const me=await local(base,target);
  if(check) await send(target,me,"report");
  return {status:check?"verified":"configured",transport:"direct",origin:target.origin,
          registration_id:target.registration,agent_id:me.agent_id,signal:address(target)+"/signal"};
}

export async function detector(target) {
  const template=await readFile(new URL("../hooks/muse-detector.sh",import.meta.url),"utf8");
  return template.replace("https://example.invalid/v1/signal",address(target)+"/signal");
}

export async function inbox(base,target,op,id,text,outcome="answered",names=[],root=homedir()) {
  const me=await local(base,target);
  const file=message=>join(me.dir,message+".receipt");
  const transferFor=(id,delivery_id)=>async transfer=>{
    const r=await send(target,me,"inbox",{action:"files",id,delivery_id,transfer});
    if(r.id!==id || r.delivery_id!==delivery_id || r.status!=="transfer") throw Error("Bad delivery");
    return r;
  };
  if(op==="read") {
    const r=await send(target,me,"inbox",{action:"read",file_protocol:1});
    if(r.status==="empty") return {status:"empty"};
    if(r.status!=="received" || !uuid.test(r.id) || !uuid.test(r.delivery_id) ||
       typeof r.untrusted_text!=="string") throw Error("Bad delivery");
    await persist(file(r.id),{delivery_id:r.delivery_id});
    const dirs=await workspace(root,target.registration,r.id,r.delivery_id);
    const files=await download(r.files??[],dirs,transferFor(r.id,r.delivery_id));
    return {id:r.id,status:r.status,duplicate:r.duplicate,untrusted_text:r.untrusted_text,
            files,output_dir:dirs.output};
  }
  if(!uuid.test(id)) throw Error("Invalid ID");
  if(!text?.trim() || Buffer.byteLength(text)>65536) throw Error("Invalid answer");
  const {delivery_id}=JSON.parse(await readFile(file(id),"utf8"));
  if(!uuid.test(delivery_id)) throw Error("Bad delivery");
  if(names.length && outcome!=="answered") throw Error("Invalid answer");
  const ids=names.length ? await upload(names,await workspace(root,target.registration,id,delivery_id),
                                      transferFor(id,delivery_id)) : [];
  const r=await send(target,me,"inbox",{action:"reply",id,delivery_id,text,outcome,...(ids.length?{file_ids:ids}:{})});
  if(r.id!==id || r.status!==outcome) throw Error("Bad receipt");
  return {id:r.id,status:r.status,duplicate:!!r.duplicate,...(ids.length?{file_ids:ids}:{})};
}
