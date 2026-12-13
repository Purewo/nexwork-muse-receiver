import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const validId = id => typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);

function seal(key,id,text) {
  if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text)>65536)
    throw Error("Invalid answer");
  const iv = randomBytes(12);
  const enc = createCipheriv("aes-256-gcm",key,iv);
  enc.setAAD(Buffer.from("answer/"+id));
  const body = Buffer.concat([enc.update(text,"utf8"),enc.final()]);
  return Buffer.concat([iv,enc.getAuthTag(),body]).toString("base64url");
}

function open(key,id,side,blob) {
  const raw = Buffer.from(blob,"base64url");
  const dec = createDecipheriv("aes-256-gcm",key,raw.subarray(0,12));
  dec.setAAD(Buffer.from(side+"/"+id));
  dec.setAuthTag(raw.subarray(12,28));
  return Buffer.concat([dec.update(raw.subarray(28)),dec.final()]).toString("utf8");
}

export async function exchange(profile,id,text) {
  if (profile.until <= Date.now()) throw Error("Channel expired");
  const key = Buffer.from(profile.key,"base64url");
  const read = id === undefined;
  if (!read && !validId(id)) throw Error("Invalid message ID");
  const packet = read ? {action:"read"} : {action:"answer",id,blob:seal(key,id,text)};
  const r = await fetch(profile.origin+"/v1/message", {
    method:"POST", headers:{"content-type":"application/json",authorization:"Bearer "+profile.token},
    body:JSON.stringify(packet), redirect:"error", signal:AbortSignal.timeout(15000)
  });
  if (!r.ok) throw Error("HTTP "+r.status);
  const row = await r.json();
  if (read && row.status === "empty") return {status:"empty"};
  if (!validId(row.id)) throw Error("Invalid response ID");
  if (read && row.status === "received")
    return {id:row.id,status:"received",untrusted_text:open(key,row.id,"ask",row.blob)};
  if (read || row.id !== id || row.status !== "answered") throw Error("Unexpected response");
  if (row.blob !== undefined && open(key,id,"answer",row.blob) !== text)
    throw Error("Conflicting retry");
  return {id,status:"answered",duplicate:row.blob !== undefined};
}
