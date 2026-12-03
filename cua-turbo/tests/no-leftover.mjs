// 负向回归：保存注定失败时，必须把模态面板收拾干净，并如实报失败。
//
// 为什么要专门测这个：模态 sheet 是这条链上最贵的坑 —— 一次失败留下的保存面板
// 会把之后所有按键静默吃掉（第 9 轮两个面板 + 一个覆盖确认框叠在一起，谁也点不动，
// leftover_panel_closed:false）。所以「失败」也必须是干净失败。
//
// 靶场：让 panel 把路径填到一个不存在的目录，panel_filled 的 dir_ok 必然为 false。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resetTextEdit } from "./_reset.mjs";

const SERVER = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const STAMP = Date.now();
const WARM = `/tmp/cua-nl-warm-${STAMP}.txt`;
const BAD = `/tmp/cua-nl-不存在-${STAMP}/x.txt`;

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
function rpc(method, params, timeoutMs = 120000) {
  const id = nextId++;
  return new Promise((res, rej) => {
    const t = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timeout`)); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
const call = async (name, args) => {
  const m = await rpc("tools/call", { name, arguments: args });
  const t = m?.result?.content?.find?.((c) => c.text)?.text;
  try { return JSON.parse(t); } catch { return { raw: t }; }
};
let fails = 0;
const check = (label, cond, extra = "") => {
  if (!cond) fails++;
  console.log(`${cond ? "✅" : "❌"} ${label}${extra ? "  " + extra : ""}`);
};

(async () => {
  fs.writeFileSync(WARM, "warm", "utf8");
  const t0 = Date.now();
  await resetTextEdit(WARM);
  const w0 = await call("windows", { app: "TextEdit" });
  const doc = (w0.windows || []).find((x) => String(x.title || "").includes("cua-nl-warm-"));
  if (!doc) { console.log("❌ 打不开预热文档"); child.kill(); process.exit(1); }

  const a = await call("act", {
    window_id: doc.window_id,
    ops: [{ op: "save", path: BAD }],
    watch: [BAD],
  });
  const sv = (a.log || []).find((x) => x.op === "save") || {};
  // 失败时没有顶层 strategy_detail，steps 在 attempts[panel].steps 里
  const panelAtt = (sv.attempts || []).find((x) => x.name === "panel") || {};
  const steps = sv.strategy_detail?.steps || panelAtt.steps || [];
  console.log(`ok=${sv.ok} strategy=${sv.strategy_used || "无"} fallback_exhausted=${sv.fallback_exhausted} ${a.elapsed_ms}ms`);
  console.log(`attempts: ${(sv.attempts || []).map((x) => `${x.name}:${x.ms}ms${x.skipped ? "(" + x.skip_reason + ")" : ""}`).join(" ")}`);
  console.log(`steps: ${steps.map((s) => `${s.step}${s.ok === false ? "(F)" : ""}`).join(" → ")}`);

  check("失败如实上报（ok:false）", sv.ok === false);
  check("没有伪造 verified_by", !sv.verified_by, String(sv.verified_by));
  check("目标文件确实没被创建", !fs.existsSync(BAD));
  // 目录不存在必须被及早识别（GoTo 表单不接受路径），而不是闷头点「保存」然后留一堆模态层
  const gf = steps.find((s) => s.step === "goto_failed") || {};
  check("识别出 GoTo 失败（目录不存在）", gf.ok === false, `typed=${gf.typed}`);
  check("GoTo 失败时面板已撤掉", gf.panel_closed === true, String(gf.panel_closed));
  check("填进路径框的是完整路径（没被拼接污染）", String(gf.typed || "") === BAD, String(gf.typed));

  // 关键：失败之后环境还能不能用 —— 立刻查一次窗口，不应残留「保存」面板
  const after = await call("windows", { app: "TextEdit" });
  // 只认「可读的」面板：毁掉的窗口对象会以 ghost 形式在 window list 里挂一会儿
  // （title 还是「保存」，ax_window:false 且读不到任何控件），那不是活面板。
  const panels = (after.windows || []).filter(
    (x) => /^(保存|存储|另存为)$/.test(String(x.title || "").trim()) && x.ax_window !== false,
  );
  check("失败后没有残留保存面板", panels.length === 0, panels.map((p) => p.title).join(","));

  // 产物不删：删了下次启动 TextEdit 恢复不到文件，会弹「打开」面板把环境搞脏
  void WARM;
  console.log(`\n${fails === 0 ? "✅ 通过" : "❌ 失败 " + fails + " 项"}  用时 ${Date.now() - t0}ms`);
  child.kill();
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("❌ 异常:", e.message); child.kill(); process.exit(1); });
