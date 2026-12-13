import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createHash,createPublicKey,randomBytes,randomUUID,verify} from "node:crypto";
import {connect,detector,selected,invitation,inbox} from "../muse/center.mjs";

const hash=value=>createHash("sha256").update(value).digest("hex");
const id=randomUUID(), ticket=randomBytes(32).toString("base64url");
const url="https://center.example.invalid:9443/api/v1/agent-registry/"+id;
const link=url+"/report#"+ticket;

test("invitation requires the exact HTTPS endpoint",()=>{
  for(const bad of [link.replace("https","http"),link.replace("center","user@center"),link.replace("report","other"),url+"/report",link+"\nextra"])
    assert.throws(()=>invitation(bad));
});

test("lost join ack, signed traffic and no credentials in hook",async t=>{
  const base=await mkdtemp(join(tmpdir(),"center-"));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const message=randomUUID(), delivery=randomUUID();
  let joins=0, agent;
  t.mock.method(globalThis,"fetch",async (endpoint,options)=>{
    assert.equal(options.redirect,"error");
    const p=JSON.parse(options.body);
    const pub=Buffer.from(p.public_key,"hex");
    const key=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:pub.toString("base64url")},format:"jwk"});
    const fields=p.kind?["nexwork-agent-v1",id,p.kind,"muse",p.public_key,p.sequence,p.timestamp,
        p.kind==="join"?hash(ticket):"-"]:
      ["nexwork-inbox-v1",id,p.public_key,p.sequence,p.timestamp,hash(p.body)];
    assert.ok(verify(null,Buffer.from(fields.join("\n")),key,Buffer.from(p.signature,"hex")));
    if(p.kind==="join") {
      assert.equal(options.headers.authorization,"Bearer "+ticket);
      if(joins++) return Response.json({code:"AGENT_INVITE_USED"},{status:409});
      agent=hash(pub);
      throw Error("lost ack");
    }
    assert.equal(hash(pub),agent);
    assert.equal(options.headers.authorization,undefined);
    if(p.kind) {
      assert.equal(endpoint,url+"/report");
      return Response.json({agent_id:agent,registration_id:id,sequence:p.sequence});
    }
    assert.equal(endpoint,url+"/inbox");
    const body=JSON.parse(p.body);
    if(body.action==="read") return Response.json({status:"received",id:message,delivery_id:delivery,untrusted_text:"hello"});
    assert.equal(body.delivery_id,delivery);
    assert.equal(body.id,message);
    return Response.json({id:message,status:body.outcome});
  });
  await assert.rejects(connect(base,link),/lost ack/);
  assert.equal(await selected(base),null);
  const status=await connect(base,link);
  assert.equal(status.signal,url+"/signal");
  const center=await selected(base);
  const script=await detector(center);
  assert.ok(script.includes(status.signal));
  assert(!script.includes(ticket) && !script.includes("Bearer"));
  assert(!(await readFile(join(base,"center.json"),"utf8")).includes(ticket));
  await assert.rejects(connect(base,link.replace(id,randomUUID())),/Another sender/);
  const item=await inbox(base,center,"read",undefined,undefined,"answered",[],base);
  assert.equal(item.untrusted_text,"hello");
  assert.equal((await inbox(base,center,"reply",item.id,"not available","blocked")).status,"blocked");
});
