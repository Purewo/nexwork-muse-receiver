import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,readFile,rm,link,stat} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {workspace,download,upload} from "../muse/files.mjs";

const size=96*1024;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");

async function sample(t) {
  const root=await mkdtemp(join(tmpdir(),"muse-file-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dirs=await workspace(root,randomUUID(),randomUUID(),randomUUID());
  const bytes=randomBytes(size*2+45);
  const file={file_name:"report.zip",file_id:randomUUID(),direction:"input",byte_size:bytes.length,sha256:digest(bytes)};
  const get=async ({file_id,offset})=>{
    const data=bytes.subarray(offset,offset+size);
    return {chunk:{file_id,offset,data:data.toString("base64"),sha256:digest(data)}};
  };
  return {dirs,bytes,file,get};
}

test("receive can resume at block boundary, verify bytes and never overwrite a user edit",async t=>{
  const {dirs,bytes,file,get}=await sample(t);
  await assert.rejects(download([file],dirs,q=>q.offset?Promise.reject(Error("offline")):get(q)),/offline/);
  const offsets=[];
  const [result]=await download([file],dirs,q=>{ offsets.push(q.offset); return get(q); });
  assert.deepEqual(offsets,[size,2*size]);
  assert.deepEqual(await readFile(result.path),bytes);
  await download([file],dirs,()=>assert.fail("unnecessary download"));
  await writeFile(result.path,"mine");
  await assert.rejects(download([file],dirs,get),/CHANGED/);
  assert.equal(await readFile(result.path,"utf8"),"mine");
});

test("wrong block or file hash never publishes a partial input",async t=>{
  const {dirs,file,get}=await sample(t);
  await assert.rejects(download([file],dirs,async q=>{
    const {chunk}=await get(q);
    return {chunk:{...chunk,sha256:"0".repeat(64)}};
  }),/DIGEST/);
  await assert.rejects(download([{...file,sha256:"0".repeat(64)}],dirs,get),/DIGEST/);
  await assert.rejects(stat(join(dirs.input,file.file_name)),{code:"ENOENT"});
  assert.equal((await stat(join(dirs.partial,file.file_id))).size,0);
  await download([file],dirs,get);
});

test("resume a lost upload acknowledgement and reject links and unsafe names",async t=>{
  const {dirs,file,bytes,get}=await sample(t);
  const output=join(dirs.output,file.file_name);
  await writeFile(output,bytes);
  let offset=0;
  const sent=[];
  const transfer=async q=>{
    if(q.kind==="begin") {
      assert.equal(q.files[0].sha256,file.sha256);
      return {files:[{...file,direction:"output",offset_bytes:offset}]};
    }
    const part=Buffer.from(q.data,"base64");
    assert.equal(q.offset,offset);
    sent.push(q.offset);
    assert.equal(q.sha256,digest(part));
    offset+=part.length;
    if(offset===size) throw Error("disconnected");
    return {files:[{file_id:q.file_id,offset_bytes:offset}]};
  };
  await assert.rejects(upload([file.file_name],dirs,transfer),/disconnected/);
  assert.deepEqual(await upload([file.file_name],dirs,transfer),[file.file_id]);
  assert.deepEqual(sent,[0,size,2*size]);
  await link(output,join(dirs.output,"other.zip"));
  await assert.rejects(upload([file.file_name],dirs,transfer),/Unsafe/);
  for(const bad of ["../secret","C:\\config","a/b","..","CON.txt"]) {
    await assert.rejects(upload([bad],dirs,transfer),/Unsafe/);
    await assert.rejects(download([{...file,file_name:bad}],dirs,get),/Unsafe/);
  }
});
