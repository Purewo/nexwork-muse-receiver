import { createDecipheriv, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync } from "node:crypto";
import { mkdir, readFile, writeFile, lstat } from "node:fs/promises";
import { join } from "node:path";

export function validate({sender, origin}) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin ||
      typeof sender !== "string" || !/^[\w-]{43}$/.test(sender) ||
      Buffer.from(sender, "base64url").toString("base64url") !== sender) {
    throw Error("Invalid configuration");
  }
  return {sender, origin};
}

export async function identity(dir, create = false) {
  const file = join(dir, "identity.der");
  if (create) await mkdir(dir, {recursive: true, mode: 0o700});
  if (!(await lstat(dir)).isDirectory()) throw Error("Unsafe identity directory");
  if (create) {
    try {
      const {privateKey} = generateKeyPairSync("x25519");
      await writeFile(file, privateKey.export({type: "pkcs8", format: "der"}),
        {mode: 0o600, flag: "wx"});
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  const stat = await lstat(file);
  if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077)))
    throw Error("Unsafe identity file");
  const privateKey = createPrivateKey({key: await readFile(file), type: "pkcs8", format: "der"});
  if (privateKey.asymmetricKeyType !== "x25519") throw Error("Unexpected key type");
  return {privateKey, publicId: createPublicKey(privateKey).export({format: "jwk"}).x};
}

// Keep the original NXM1 / NXR1 framing so updates never require a new identity.
export function unseal(me, config, value) {
  const {origin, sender} = validate(config);
  if (!/^NXR1\.[a-zA-Z0-9_-]{134}$/.test(value) || me.publicId === sender)
    throw Error("Invalid card");
  const data = Buffer.from(value.slice(5), "base64url");
  if (data.toString("base64url") !== value.slice(5)) throw Error("Invalid encoding");
  const peer = createPublicKey({format:"jwk", key:{kty:"OKP", crv:"X25519", x:sender}});
  const shared = diffieHellman({privateKey:me.privateKey, publicKey:peer});
  const info = Buffer.from(["nx-muse-pair-v1",origin,sender,me.publicId].join("\n"));
  const key = hkdfSync("sha256",shared,Buffer.alloc(32),info,32);
  const dec = createDecipheriv("aes-256-gcm",key,data.subarray(0,12));
  dec.setAuthTag(data.subarray(-16));
  const body = Buffer.concat([dec.update(data.subarray(12,-16)),dec.final()]);
  const until = Number(body.readBigUInt64BE());
  if (!Number.isSafeInteger(until) || until <= Date.now()) throw Error("Channel expired");
  return {origin, until, token:body.subarray(8,40).toString("base64url"),
          key:body.subarray(40).toString("base64url")};
}
