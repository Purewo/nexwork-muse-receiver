import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,createCipheriv,createPublicKey,diffieHellman,hkdfSync,randomBytes} from "node:crypto";
import {mkdtemp,writeFile,mkdir,readFile,rm} from "node:fs/promises";
import {dirname,join,sep} from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {exchange} from "../muse/channel.mjs";

const entry=fileURLToPath(new URL("../muse/receive.mjs",import.meta.url));
const origin="https://relay.example.invalid";
const bytes=()=>randomBytes(32);
const token=()=>bytes().toString("base64url");

test("worker instructions render offline without initializing or changing the account",async t=>{
  const home=await mkdtemp(join(tmpdir(),"muse-instructions-"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const env={...process.env,HOME:home,USERPROFILE:home};
  const p=spawnSync(process.execPath,[entry,"worker-instructions"],{cwd:home,env,encoding:"utf8",timeout:5000});
  assert.equal(p.status,0,p.stderr);
  assert.ok(p.stdout.includes(JSON.stringify(dirname(dirname(entry))+sep)));
  for(const phrase of ["记忆","历史上下文","Skills","工作区读写","审批","受阻","失败","receive.mjs reply"])
    assert.ok(p.stdout.includes(phrase),phrase);
  assert.doesNotMatch(p.stdout,/\{\{RECEIVER_DIR\}\}|只允许回答本次|不读取私人数据|NXM1\.|NXR1\./);
  await assert.rejects(readFile(join(home,".local","state","nexwork-muse","receiver.json")),{code:"ENOENT"});
});

test("direct plan listens by default; dry runs and explicit pauses stay separate",async t=>{
  const home=await mkdtemp(join(tmpdir(),"muse-hook-"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const env={...process.env,HOME:home,USERPROFILE:home};
  const state=join(home,".local","state","nexwork-muse");
  await mkdir(state,{recursive:true});
  const center={origin:"https://nexwork.test",registration:"b6047a53-f7ab-433d-9d33-a2feceb15fe4"};
  const config=join(state,"center.json");
  await writeFile(config,JSON.stringify(center));
  const run=(...args)=>spawnSync(process.execPath,[entry,...args],{cwd:home,env,encoding:"utf8",timeout:5000});
  const probe=run("detector");
  assert.equal(probe.status,0,probe.stderr);
  assert.match(probe.stdout,/^mode='silent'$/m);
  const live=run("hook-plan");
  assert.equal(live.status,0,live.stderr);
  const plan=JSON.parse(live.stdout);
  assert.equal(plan.enabled,true);
  assert.equal(plan.poll_interval_secs,5);
  assert.equal(plan.script_timeout_secs,60);
  assert.equal(plan.script,probe.stdout.replace("mode='silent'","mode='wake'"));
  assert.ok(plan.script.includes(center.origin+"/api/v1/agent-registry/"+center.registration+"/signal"));
  assert.doesNotMatch(plan.script,/Bearer|signing\.der|\/report#/);
  const paused=JSON.parse(run("hook-plan","--paused").stdout);
  assert.deepEqual(paused,{...plan,enabled:false});
  assert.notEqual(run("hook-plan","--pause").status,0);
  assert.equal(await readFile(config,"utf8"),JSON.stringify(center));
});

function seal(key,aad,data) {
  const iv=randomBytes(12);
  const enc=createCipheriv("aes-256-gcm",key,iv);
  if(aad) enc.setAAD(Buffer.from(aad));
  const cipher=Buffer.concat([enc.update(data),enc.final()]);
  return Buffer.concat([iv,enc.getAuthTag(),cipher]).toString("base64url");
}

test("preserve legacy identity, refuse a replacement sender and a damaged card",async t=>{
  const home=await mkdtemp(join(tmpdir(),"muse-test-"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const env={...process.env,HOME:home,USERPROFILE:home};
  const run=(args,input="",fail=false)=>{
    const p=spawnSync(process.execPath,[entry,...args],{cwd:home,env,input,encoding:"utf8",timeout:5000});
    assert.equal(p.status,fail?1:0,p.stderr);
    return p.stdout.trim();
  };
  const {publicKey,privateKey}=generateKeyPairSync("x25519");
  const sender=publicKey.export({format:"jwk"}).x;
  const state=join(home,".local","state","nexwork-muse",sender);
  const legacy=join(home,"legacy");
  await mkdir(join(legacy,"muse"),{recursive:true});
  const pubFile=join(legacy,"muse","sender.pub");
  await writeFile(pubFile,sender);
  await writeFile(join(legacy,"muse","pairing.mjs"),'export const origin="'+origin+'";\nthrow Error("never execute legacy code");');
  run(["migrate",legacy],"",true);
  await mkdir(state,{recursive:true});
  const me=generateKeyPairSync("x25519");
  const pub=me.publicKey.export({format:"jwk"}).x;
  const der=me.privateKey.export({format:"der",type:"pkcs8"});
  await writeFile(join(state,"identity.der"),der,{mode:0o600});
  const shared=diffieHellman({privateKey,publicKey:createPublicKey(me.privateKey)});
  const info=Buffer.from(["nx-muse-pair-v1",origin,sender,pub].join("\n"));
  const key=hkdfSync("sha256",shared,Buffer.alloc(32),info,32);
  const expiration=Buffer.alloc(8);
  expiration.writeBigUInt64BE(BigInt(Date.now()+60000));
  const raw=Buffer.from(seal(key,null,Buffer.concat([expiration,bytes(),bytes()])),"base64url");
  const card="NXR1."+Buffer.concat([raw.subarray(0,12),raw.subarray(28),raw.subarray(12,28)]).toString("base64url");
  await writeFile(join(state,"channel.sealed"),card,{mode:0o600});
  for(let i=0;i<2;i++) {
    assert.equal(JSON.parse(run(["migrate",legacy])).channel,"configured");
    assert.ok(run(["worker-instructions"]).includes("原生能力"));
    assert.equal(run(["pair"]),"NXM1."+pub);
    assert.equal(JSON.parse(run(["status"])).side,"answer");
  }
  run(["bind"],card.slice(0,30)+"!"+card.slice(31),true);
  await writeFile(pubFile,token());
  run(["init",origin,pubFile],"",true);
  run(["init","http://example.invalid",pubFile],"",true);
  assert.equal(await readFile(join(state,"channel.sealed"),"utf8"),card);
  assert.deepEqual(await readFile(join(state,"identity.der")),der);
});

test("authenticated incoming message and idempotent reply, no network",async t=>{
  const key=bytes();
  const profile={origin,key:key.toString("base64url"),token:token(),until:Date.now()+30000};
  const id="sample-1";
  let saved;
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    assert.equal(url,origin+"/v1/message");
    assert.equal(opts.redirect,"error");
    const packet=JSON.parse(opts.body);
    if(packet.action==="read") return Response.json({status:"received",id,blob:seal(key,"ask/"+id,"测试")});
    assert.equal(packet.action,"answer");
    assert.equal(packet.id,id);
    const blob=saved;
    saved??=packet.blob;
    return Response.json({status:"answered",id,blob});
  });
  assert.equal((await exchange(profile)).untrusted_text,"测试");
  assert.equal((await exchange(profile,id,"ok")).duplicate,false);
  assert.equal((await exchange(profile,id,"ok")).duplicate,true);
  await assert.rejects(exchange(profile,id,"different"),/Conflicting/);
  await assert.rejects(exchange(profile,"wrong id","no"));
  await assert.rejects(exchange({...profile,until:0}),/expired/);
});
