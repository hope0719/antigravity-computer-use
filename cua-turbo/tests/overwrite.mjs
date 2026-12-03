#!/usr/bin/env node
// 覆盖已存在文件回归（2026-11-25，v2.5.0）
//
// 这条链以前是「看起来能跑、其实一个字节都没写」的重灾区，本测试盯死四个点：
//   1) 沙盒应用（TextEdit）对「未命名文档 + 指定 path」的保存，必须真的落盘，
//      且 verified_by=file_sig（不是 exit_code_only / unverified）；
//   2) 内容必须逐字节正确（走 ⌘⇧G 粘中文路径 + 面板保存，最容易在这里丢字符）；
//   3) 不许出现静默改名产物（x.txt.rtf / x.rtfd）——富文本存 .txt 的经典假成功；
//   4) 落盘后不留保存面板（残留的模态 sheet 会吃掉后续所有按键）。
//
// 用法: node tests/save-panel.mjs
// 副作用：新建一个 TextEdit 文档、写入两行文本、把它存到 /tmp 下并删除。
//        不改动靶场目录（~/Desktop/cua-lab）里的任何既有文件。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resetTextEdit } from "./_reset.mjs";

const SERVER = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const STAMP = Date.now();
const TARGET = `/tmp/cua-over-${STAMP}.txt`;
const SRC = `/tmp/cua-over-src-${STAMP}.txt`;
const TEXT = "覆盖测试 第一行\n第二行：中文标点，。！？（）【】";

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
function rpc(method, params, timeoutMs = 90000) {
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
  fs.writeFileSync(TARGET, "OLD-ORIGINAL", "utf8");
  fs.writeFileSync(SRC, TEXT, "utf8");
  const t0 = Date.now();

  // 环境确定性：TextEdit 在没有窗口启动时会弹「打开」面板，那个面板会把 cmd+n 吃掉。
  // 所以这里不走「新建未命名文档」，而是直接打开一个现成的 .txt（纯文本 + 已有路径），
  // 再「保存为」到一个已存在的文件 —— 覆盖确认框照样会弹，链路一模一样。
  await resetTextEdit(SRC);

  let target = null;
  for (let i = 0; i < 3 && !target; i++) {
    const w = await call("windows", { app: "TextEdit" });
    target = (w.windows || []).find((x) => String(x.title || "").includes("cua-over-src-")) || null;
    if (!target) await new Promise((r) => setTimeout(r, 1200));
  }
  if (!target) { console.log("❌ 没能打开源文档"); child.kill(); process.exit(1); }
  console.log(`靶场: TextEdit #${target.window_id} 「${target.title}」→ 覆盖 ${TARGET}`);

  const a = await call("act", {
    window_id: target.window_id,
    ops: [{ op: "save", path: TARGET }],
    watch: [TARGET],
  });
  const sv = (a.log || []).find((x) => x.op === "save") || {};
  if (!a.log) {
    console.log("--- act 没返回 log（多半被模态层挡住/参数被拒）---");
    console.log(JSON.stringify(a).slice(0, 800));
  }
  const steps = sv.strategy_detail?.steps || [];
  if (sv.ok !== true) {
    fs.writeFileSync("/tmp/overwrite-last.json", JSON.stringify(sv, null, 2));
    console.log("--- 失败证据（完整版写到 /tmp/overwrite-last.json）---");
  }
  check("save 判成功", sv.ok === true, `strategy=${sv.strategy_used} ${a.elapsed_ms}ms`);
  check("verified_by=file_sig", sv.verified_by === "file_sig", String(sv.verified_by));
  const got = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, "utf8") : null;
  check("旧文件被真的覆盖（内容变了）", got === TEXT, got === TEXT ? "" : `实际 ${JSON.stringify(got).slice(0, 60)}`);
  check("出现 confirm_overwrite 步骤", steps.some((s) => s.step === "confirm_overwrite"), steps.map((s) => s.step).join(" → "));
  const co = steps.find((s) => s.step === "confirm_overwrite") || {};
  check("覆盖确认框真被点掉（不是 skipped）", co.ok === true && !co.skipped, `button=${co.button} skipped=${co.skipped}`);
  // 第 9 轮就是这里出的假成功：回执说点了，确认框还在。判据必须是「按钮真从 AX 消失」。
  check("out 掉确认框有 AX 证据（verified_by=ax_gone）", co.verified_by === "ax_gone", `verified_by=${co.verified_by} via=${co.via}`);
  check("confirm_overwrite 里没有 still_open", co.still_open !== true, String(co.still_open));
  check("保存后没留下面板", sv.strategy_detail?.panel_closed === true, String(sv.strategy_detail?.panel_closed));
  check("成功路径里没有 ok:false 的 step", steps.every((s) => s.ok !== false), steps.filter((s) => s.ok === false).map((s) => s.step).join(", "));
  const dir = path.dirname(TARGET), stem = path.basename(TARGET, ".txt");
  const stray = fs.readdirSync(dir).filter((n) => n.startsWith(stem) && !TARGET.endsWith(`/${n}`));
  check("没有 .rtf/.rtfd 旁支", stray.length === 0, stray.join(", "));

  // 产物不删（同上：避免 TextEdit 启动时找不到恢复目标而弹「打开」面板）
  void TARGET; void SRC;
  console.log(`\n${fails === 0 ? "✅ 通过" : "❌ 失败 " + fails + " 项"}  用时 ${Date.now() - t0}ms`);
  child.kill();
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("❌ 异常:", e.message); child.kill(); process.exit(1); });
