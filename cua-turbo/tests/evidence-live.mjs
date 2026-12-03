#!/usr/bin/env node
// 证据机制实机验证（v2.7.0）
//
// 单元测试只证明 settle() 的规则自洽，证明不了「真跑一次界面时它确实会报警」。
// 这个用例做一件事：按一个不改变任何界面的键（F19），然后要求返回值诚实地
// 说「我没拿到证据」—— 如果它还敢报 verified:true，那这套机制就还没落地。
import { spawn } from "node:child_process";
import path from "node:path";

const SERVER = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "pipe"] });
let buf = "";
const pending = new Map();
let nextId = 1;
child.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
const rpc = (method, params, t = 90000) => {
  const id = nextId++;
  return new Promise((res, rej) => {
    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timeout`)); }, t);
    pending.set(id, (m) => { clearTimeout(timer); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
};
const call = async (name, args) => {
  const m = await rpc("tools/call", { name, arguments: args });
  const t = m?.result?.content?.find?.((c) => c.type === "text")?.text;
  try { return JSON.parse(t); } catch { return { raw: t }; }
};

let fails = 0;
const check = (label, cond, extra = "") => {
  if (!cond) fails++;
  console.log(`${cond ? "✅" : "❌"} ${label}${extra ? "  " + extra : ""}`);
};

try {
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "evidence-live", version: "1" } }, 15000);
  const w = await call("windows", { app: "TextEdit" });
  const win = (w.windows || []).find((x) => x.ax_window);
  if (!win) throw new Error("TextEdit 没有可交互窗口，先 open 一个文档");

  const r = await call("act", {
    app: "TextEdit",
    window_id: win.window_id,
    ops: [{ op: "press", key: "F19" }],
  });

  console.log("返回摘要:", JSON.stringify({
    ok: r.ok,
    verified: r.verified,
    evidence: r.evidence,
    batch_effect: r.batch_effect,
    dispatched: r.dispatched,
    elapsed_ms: r.elapsed_ms,
  }));

  check("不报成功过头：verified 必须是 false（没有文件/AX 证据）", r.verified === false, `verified=${r.verified}`);
  check("有 evidence 分级字段", typeof r.evidence === "string" && r.evidence.length > 0, `evidence=${r.evidence}`);
  check(
    "无论成败都给出下一步指示（hint）",
    typeof r.hint === "string" && r.hint.length > 10,
    r.hint ? r.hint.slice(0, 50) + "…" : "缺失",
  );
  // 成功且世界未动时必须点名；失败时至少要能说清原因
  check(
    "世界未动被点名 / 失败给原因",
    r.batch_effect === "no_observed_change" || (r.ok === false && !!r.reason),
    `ok=${r.ok} batch_effect=${r.batch_effect} reason=${String(r.reason || "").slice(0, 40)}`,
  );
} catch (e) {
  fails++;
  console.error("❌ 异常:", e.message);
} finally {
  child.kill();
}
console.log(fails ? `\n❌ ${fails} 条不通过` : "\n✅ 实机证据链通过");
process.exit(fails ? 1 : 0);
