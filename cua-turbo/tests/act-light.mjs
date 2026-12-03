#!/usr/bin/env node
// act 轻量快照回归（2026-11-25，v2.4.6）
//
// 验证三件以前会静默坏掉的事：
//   1) act 默认档的 final 必须带 snapshot_id（以前恒为 null：axSignature 没带 --json，
//      data 为 null，快照拿不到）；
//   2) final.elements 必须非空且优先是「承载数据」的控件（以前 slimElements 的
//      parseElemLine 只认带引号的标签，真实树文本 `elem_7 [image] 时钟` 一条都解析不出来）；
//   3) 上一步的 snapshot_id 能直接给下一次 act 复用（省一次 observe 往返）。
//
// 用法: node tests/act-light.mjs [appName]
// 副作用：只点文件条目改「选中态」，不改文件内容、不改排序。
// 不传 app 时用 Finder（深树 + 文件名在 textField 里，是最能暴露 1/2 的靶场）。
import { spawn } from "node:child_process";
import path from "node:path";

const SERVER = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const APP = process.argv[2] || "Finder";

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
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
function rpc(method, params, timeoutMs = 60000) {
  const id = nextId++;
  return new Promise((res, rej) => {
    const t = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timeout`)); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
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

(async () => {
  const t0 = Date.now();
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "act-light", version: "1" } });

  const w = await call("windows", { app: APP });
  const target = (w.windows || []).find((x) => x.ax_window !== false);
  if (!target) { console.log(`❌ ${APP} 没有真窗口`); child.kill(); process.exit(1); }
  console.log(`靶场: ${APP} #${target.window_id} 「${target.title}」`);

  const o = await call("observe", { window_id: target.window_id, annotate: false, ocr: false, max_elements: 20 });
  const host = (o.elements || []).find((e) => /textfield|row|cell/i.test(e.role)) || (o.elements || [])[0];
  if (!host) { console.log("❌ observe 没给可用元素，先看 observe 本身"); child.kill(); process.exit(1); }

  // 第 1 次 act：点一个承载数据的元素（后台路线，不抢焦点）
  const a1 = await call("act", { window_id: target.window_id, snapshot: o.snapshot_id, ops: [{ op: "click", on: host.id, snapshot: o.snapshot_id }] });
  check("第 1 次 act 成功", a1.ok === true, a1.ok ? "" : String(a1.error || a1.reason || "").slice(0, 120));
  check("final.snapshot_id 非空", !!a1.final?.snapshot_id, String(a1.final?.snapshot_id));
  check("final.elements 非空", (a1.final?.elements?.length ?? 0) > 0, `${a1.final?.elements?.length ?? 0} 个`);
  const first = a1.final?.elements?.[0];
  check("首个元素是数据类而非壳按钮", !!first && /textfield|row|cell|checkbox|link|tab/i.test(first.role), first ? `${first.role} "${first.label}"` : "空");
  check("没抢焦点", !a1.degraded && !(a1.log || []).some((l) => l.focus_stolen), (a1.log?.[0]?.route_used || "") + "");

  // 第 2 次 act：直接复用上一步的 snapshot（这是本次改动的核心收益）
  const pick = a1.final?.elements?.find((e) => e.id !== host.id) || first;
  if (a1.final?.snapshot_id && pick) {
    const a2 = await call("act", { window_id: target.window_id, snapshot: a1.final.snapshot_id, ops: [{ op: "click", on: pick.id, snapshot: a1.final.snapshot_id }] });
    check("复用 final.snapshot_id 的 act 成功", a2.ok === true, a2.ok ? `route=${a2.log?.[0]?.route_used || "?"}` : String(a2.error || a2.reason || "").slice(0, 120));
    check("复用后仍拿到新快照", !!a2.final?.snapshot_id && a2.final.snapshot_id !== a1.final.snapshot_id);
  }

  console.log(`\n${fails === 0 ? "✅ 通过" : "❌ 失败 " + fails + " 项"}  用时 ${Date.now() - t0}ms`);
  child.kill();
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("❌ 异常:", e.message); child.kill(); process.exit(1); });
