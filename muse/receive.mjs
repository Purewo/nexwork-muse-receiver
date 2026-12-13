import { readFile, writeFile, mkdir, rename, lstat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { identity, unseal, validate } from "./pairing.mjs";
import { exchange, validId } from "./channel.mjs";

const base = join(homedir(),".local","state","nexwork-muse");
const pointer = join(base,"receiver.json");
const print = obj => console.log(JSON.stringify(obj));

async function input() {
  const blocks = [];
  let size = 0;
  for await (const block of process.stdin) {
    size += block.length;
    if (size > 65538) throw Error("Input too large");
    blocks.push(block);
  }
  return Buffer.concat(blocks).toString("utf8").replace(/\r?\n$/,"");
}

async function current() {
  return validate(JSON.parse(await readFile(pointer,"utf8")));
}

async function select(config) {
  await mkdir(base,{recursive:true,mode:0o700});
  if (!(await lstat(base)).isDirectory()) throw Error("Invalid state directory");
  try {
    await writeFile(pointer,JSON.stringify(config),{flag:"wx",mode:0o600});
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const old = await current();
    if (old.sender !== config.sender || old.origin !== config.origin)
      throw Error("Another sender is selected");
  }
}

async function migrate(dir) {
  // The legacy ZIP is data only. Never import or evaluate its JavaScript.
  const sender = (await readFile(join(dir,"muse","sender.pub"),"utf8")).trim();
  const legacy = await readFile(join(dir,"muse","pairing.mjs"),"utf8");
  const origin = legacy.match(/^export const origin="(https:\/\/[^"]+)";\r?$/m)?.[1];
  const config = validate({sender,origin});
  const state = join(base,sender);
  const me = await identity(state);
  let channel = "configured";
  try {
    unseal(me,config,await readFile(join(state,"channel.sealed"),"utf8"));
  } catch(e) {
    if (e.code === "ENOENT") channel = "not_bound";
    else if (e.message === "Channel expired") channel = "expired";
    else throw e;
  }
  await select(config);
  print({status:"migrated",channel,public_id:"NXM1."+me.publicId});
}

async function main() {
  // Render locally even before pairing or after expiry. Never read account state here.
  if (process.argv.length === 3 && process.argv[2] === "worker-instructions") {
    const template = await readFile(new URL("./WORKER.md", import.meta.url), "utf8");
    const directory = fileURLToPath(new URL("../", import.meta.url));
    process.stdout.write(template.replace("{{RECEIVER_DIR}}", () => JSON.stringify(directory)));
    return;
  }
  const [op,arg,...extra] = process.argv.slice(2);
  if (op === "version" && arg === undefined)
    return console.log(JSON.parse(await readFile(new URL("../package.json",import.meta.url),"utf8")).version);
  if (op === "migrate" && arg && !extra.length) return migrate(arg);
  if (op === "init" && arg && extra.length === 1) {
    const config = validate({origin:arg,sender:(await readFile(extra[0],"utf8")).trim()});
    await select(config);
    return print({status:"selected"});
  }
  if (!["pair","bind","status","read","reply"].includes(op) || extra.length ||
      (op==="reply" ? !validId(arg) : arg!==undefined)) throw Error("Usage");
  const config = await current();
  const dir = join(base,config.sender);
  const me = await identity(dir,op==="pair");
  if (op==="pair") return console.log("NXM1."+me.publicId);

  const file = join(dir,"channel.sealed");
  const card = op==="bind" ? (await input()).trim() : await readFile(file,"utf8");
  const profile = unseal(me,config,card);
  if (op==="bind") {
    const temp = file+"."+randomUUID();
    await writeFile(temp,card,{flag:"wx",mode:0o600});
    await rename(temp,file);
  }
  if (op==="status" || op==="bind")
    return print({status:"configured",side:"answer",expires_utc:new Date(profile.until).toISOString()});
  print(await exchange(profile,arg,op==="reply" ? await input() : undefined));
}

main().catch(e=>{
  const hints = {
    "Usage":"Usage: worker-instructions | version | migrate OLD_DIR | init HTTPS_ORIGIN SENDER_PUBLIC_KEY_FILE | pair | bind | status | read | reply ID",
    "Another sender is selected":"已配置其他发起端。保留原绑定并核对目录。",
    "Channel expired":"通道已过期。保留原身份，请发起端更新配对回执。",
    "Unsafe identity file":"检查本用户身份文件是否为普通文件，且仅当前用户可读写。",
    "Conflicting retry":"该编号已有不同回复，停止重复提交。",
    "Invalid answer":"请输入非空纯文本，UTF-8 编码最多 65536 字节。",
    "Input too large":"输入超出长度限制。"
  };
  const reason = e.code==="ENOENT" ? "缺少配置或身份。核对原账户、HOME 与目录，首次使用请参阅 README。" :
    /^HTTP \d{3}$/.test(e.message) ? "中转返回 "+e.message+"。请核对通道状态和有效期。" :
    e.message==="fetch failed" || e.name==="TimeoutError" ? "连接失败。请核对网络，结果不明时仅按原编号和原文重试。" :
    Object.hasOwn(hints,e.message) ? hints[e.message] : "操作未完成。请检查配置、回执、输入与文件权限。";
  console.error(reason);
  process.exitCode=1;
});
