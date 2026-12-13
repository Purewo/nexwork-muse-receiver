// Message IDs and delivery IDs select isolated workspaces. Only explicit outputs leave them.
import {constants} from "node:fs";
import {link,lstat,mkdir,open,realpath,unlink} from "node:fs/promises";
import {createHash} from "node:crypto";
import {join} from "node:path";

const BLOCK=96*1024;
const hash=data=>createHash("sha256").update(data).digest("hex");
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const unsafe=()=>Error("Unsafe file");

function names(items) {
  const seen=new Set();
  if(items.length>20) throw unsafe();
  for(const name of items) {
    if(typeof name!=="string" || !name || name.trim()!==name || name.endsWith(".") ||
       /[<>:"/\\|?*\x00-\x1f]/.test(name) || Buffer.byteLength(name)>240 ||
       /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) throw unsafe();
    const key=name.normalize("NFC").toLowerCase();
    if(seen.has(key)) throw unsafe();
    seen.add(key);
  }
}

async function directory(root,name) {
  const path=join(root,name);
  try {await mkdir(path,{mode:0o700});} catch(e) {if(e.code!=="EEXIST") throw e;}
  if(!(await lstat(path)).isDirectory() || await realpath(path)!==path) throw unsafe();
  return path;
}

export async function workspace(home,registration,id,delivery) {
  let root=await realpath(home);
  if(![registration,id,delivery].every(v=>uuid.test(v))) throw unsafe();
  for(const dir of ["workspace","nexwork-files",registration,id,delivery]) root=await directory(root,dir);
  return {input:await directory(root,"input"),output:await directory(root,"output"),
          partial:await directory(root,".partial")};
}

async function regular(path,flags=constants.O_RDONLY) {
  const f=await open(path,flags|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0),0o600);
  try {
    const [s,t]=await Promise.all([f.stat(),lstat(path)]);
    if(!s.isFile() || !t.isFile() || s.nlink!==1 || t.dev!==s.dev || t.ino!==s.ino) throw unsafe();
    return f;
  } catch(e) {await f.close();throw e;}
}

async function digest(f) {
  const h=createHash("sha256");
  const info=await f.stat();
  const buf=Buffer.alloc(BLOCK);
  let pos=0;
  while(pos<info.size) {
    const {bytesRead}=await f.read(buf,0,Math.min(buf.length,info.size-pos),pos);
    if(!bytesRead) throw Error("AGENT_FILE_CHANGED");
    h.update(buf.subarray(0,bytesRead));
    pos+=bytesRead;
  }
  const after=await f.stat();
  if(after.size!==pos || after.mtimeMs!==info.mtimeMs || after.nlink!==1) throw Error("AGENT_FILE_CHANGED");
  return {sha256:h.digest("hex"),byte_size:pos};
}

async function accept(file,dirs,transfer) {
  const {file_id,file_name,byte_size,sha256}=file;
  if(!uuid.test(file_id) || file.direction!=="input" || !Number.isSafeInteger(byte_size) ||
     byte_size<0 || !/^[a-f0-9]{64}$/.test(sha256)) throw unsafe();
  const path=join(dirs.input,file_name);
  const part=join(dirs.partial,file_id);
  try {
    const current=await regular(path);
    try {
      if((await digest(current)).sha256!==sha256) throw Error("AGENT_FILE_CHANGED");
      return path;
    } finally {await current.close();}
  } catch(e) {if(e.code!=="ENOENT") throw e;}
  const f=await regular(part,constants.O_RDWR|constants.O_CREAT);
  try {
    let offset=(await f.stat()).size;
    if(offset>byte_size) throw Error("AGENT_FILE_CHANGED");
    if(offset!==byte_size && offset%BLOCK) {
      offset-=offset%BLOCK;
      await f.truncate(offset);
    }
    while(offset<byte_size) {
      const {chunk}=await transfer({kind:"fetch",file_id,offset});
      if(chunk?.file_id!==file_id || chunk.offset!==offset) throw Error("AGENT_FILE_CHANGED");
      const data=Buffer.from(chunk.data,"base64");
      if(data.length!==Math.min(BLOCK,byte_size-offset) || hash(data)!==chunk.sha256)
        throw Error("AGENT_FILE_DIGEST");
      if((await f.write(data,0,data.length,offset)).bytesWritten!==data.length) throw Error("Short write");
      await f.sync();
      offset+=data.length;
    }
    if((await digest(f)).sha256!==sha256) {
      await f.truncate(0);
      throw Error("AGENT_FILE_DIGEST");
    }
  } finally {await f.close();}
  // Atomically publish without replacing an existing user file.
  await link(part,path);
  await unlink(part);
  return path;
}

export async function download(files,dirs,transfer) {
  names(files.map(f=>f.file_name));
  const results=[];
  for(const file of files) {
    const path=await accept(file,dirs,transfer);
    results.push({path,byte_size:file.byte_size,sha256:file.sha256});
  }
  return results;
}

export async function upload(selected,dirs,transfer) {
  names(selected);
  const files=[],handles=[];
  try {
    for(const file_name of selected) {
      const f=await regular(join(dirs.output,file_name));
      handles.push(f);
      files.push({file_name,...await digest(f)});
    }
    const {files:targets}=await transfer({kind:"begin",files});
    if(targets?.length!==files.length) throw Error("AGENT_FILE_CHANGED");
    for(const [i,item] of targets.entries()) {
      const {file_id,byte_size,offset_bytes}=item;
      if(!uuid.test(file_id) || item.direction!=="output" || files[i].file_name!==item.file_name ||
         files[i].sha256!==item.sha256 || files[i].byte_size!==byte_size ||
         !Number.isSafeInteger(offset_bytes) || offset_bytes<0 || offset_bytes>byte_size)
        throw Error("AGENT_FILE_CHANGED");
      for(let offset=offset_bytes;offset<byte_size;) {
        const buf=Buffer.alloc(Math.min(BLOCK,byte_size-offset));
        if((await handles[i].read(buf,0,buf.length,offset)).bytesRead!==buf.length)
          throw Error("AGENT_FILE_CHANGED");
        const r=await transfer({kind:"put",file_id,offset,data:buf.toString("base64"),sha256:hash(buf)});
        offset+=buf.length;
        if(r.files?.[0]?.file_id!==file_id || r.files[0].offset_bytes!==offset)
          throw Error("AGENT_FILE_INCOMPLETE");
      }
      if((await digest(handles[i])).sha256!==item.sha256) throw Error("AGENT_FILE_CHANGED");
    }
    return targets.map(t=>t.file_id);
  } finally {await Promise.all(handles.map(f=>f.close()));}
}
