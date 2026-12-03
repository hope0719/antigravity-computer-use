#!/usr/bin/env node
// 保存面板（Save-As）回归（2026-11-25，v2.4.8）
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
const TARGET = `/tmp/cua-panel-${STAMP}.txt`;
const WARM = `/tmp/cua-panel-warm-${STAMP}.txt`;
const TEXT = "panel 回归 第一行\n第二行：中文标点，。！？（）【】";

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
  fs.writeFileSync(WARM, "warm", "utf8");
  const t0 = Date.now();
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "save-panel", version: "1" } });

  // 用统一重置（含「打开面板」清理），再让应用自己新建一个未命名文档。
  // cmd+n / 菜单新建 都依赖应用在前台且没有被模态面板挡住，所以重置必须先做干净。
  await resetTextEdit(WARM);
  let w0 = await call("windows", { app: "TextEdit" });
  const beforeIds = new Set((w0.windows || []).map((x) => x.window_id));
  const any = (w0.windows || []).find((x) => x.ax_window !== false);
  if (!any) { console.log("❌ TextEdit 没有真窗口"); child.kill(); process.exit(1); }

  let target = null;
  for (let i = 0; i < 3 && !target; i++) {
    await call("act", { window_id: any.window_id, ops: [{ op: "menu", path: "文件 > 新建", foreground: true }] });
    await new Promise((r) => setTimeout(r, 1300));
    const w = await call("windows", { app: "TextEdit" });
    target = (w.windows || []).find((x) => x.ax_window !== false && !beforeIds.has(x.window_id)) || null;
  }
  if (!target) { console.log("❌ 没能新建出未命名文档"); child.kill(); process.exit(1); }
  console.log(`靶场: TextEdit #${target.window_id} 「${target.title}」→ ${TARGET}`);

  const a = await call("act", {
    window_id: target.window_id,
    ops: [
      { op: "paste", text: TEXT },
      { op: "save", path: TARGET },
    ],
    watch: [TARGET],
  });
  const sv = (a.log || []).find((x) => x.op === "save") || {};
  const route = sv.strategy_used;

  check("save 判成功", sv.ok === true, `strategy_used=${route} elapsed=${a.elapsed_ms}ms`);
  check("verified_by=file_sig（不是 exit_code_only）", sv.verified_by === "file_sig", String(sv.verified_by));
  check("真的写盘", fs.existsSync(TARGET));
  if (fs.existsSync(TARGET)) {
    const got = fs.readFileSync(TARGET, "utf8");
    check("内容逐字节一致", got === TEXT, got === TEXT ? "" : `实际 ${JSON.stringify(got).slice(0, 80)}`);
  }
  // 静默改名的三种常见产物
  const dir = path.dirname(TARGET);
  const stem = path.basename(TARGET, ".txt");
  const stray = fs.readdirSync(dir).filter((n) => n.startsWith(stem) && !TARGET.endsWith(`/${n}`) && Date.now() - fs.statSync(path.join(dir, n)).mtimeMs < 60000);
  check("没有 x.txt.rtf / x.rtfd 之类的改名产物", stray.length === 0, stray.join(", "));
  check("保存后没留下面板", sv.strategy_detail?.panel_closed === true, String(sv.strategy_detail?.panel_closed));
  const steps = sv.strategy_detail?.steps || [];
  check("面板路线留下了可追溯的 steps", steps.length > 0, steps.map((s) => s.step).join(" → "));
  check("确实点到了「保存」按钮", steps.some((s) => s.step === "click_save" && s.via === "OKButton"));
  // steps 的形态要可被调用方直接消费：每步都得有 ok，且有一步给出填完后的读回值
  check("steps 每步都带 ok 字段", steps.every((s) => "ok" in s), steps.filter((s) => !("ok" in s)).map((s) => s.step).join(", "));
  check("panel_filled 给出填完的读回值与一致性", steps.some((s) => s.step === "panel_filled" && s.ok === true && s.stem_ok === true));
  // 沙盒应用只能在 panel 里写成；applescript 那条必然 no_effect
  check("applescript 被静默忽略时如实标注", !(sv.applescript_no_effect === true && route !== "panel"), `route=${route}, no_effect=${sv.applescript_no_effect}`);
  // v2.5.0：沙盒应用 + 另存新路径时 applescript 必须**预判跳过**，不能白跑 4 次 osascript
  const att0 = (sv.attempts || [])[0] || {};
  check(
    "沙盒应用预判跳过 applescript（不白跑 4 次）",
    att0.name === "applescript" && att0.skipped === true && /^sandboxed_/.test(String(att0.skip_reason || "")),
    `skipped=${att0.skipped} reason=${att0.skip_reason} ms=${att0.ms}`,
  );
  check("每条路线都带 ms（归因不靠猜）", (sv.attempts || []).every((a) => typeof a.ms === "number"), "");
  // 成功路径里不许留 ok:false 的步骤（例如 make_plain_text 的「没必要转」）
  check("成功路径里没有 ok:false 的 step", steps.every((s) => s.ok !== false), steps.filter((s) => s.ok === false).map((s) => s.step).join(", "));

  // 产物不删（同上：避免 TextEdit 恢复时找不到文件而弹「打开」面板）
  void TARGET;
  for (const s of stray) { try { fs.rmSync(path.join(dir, s), { recursive: true, force: true }); } catch {} }

  console.log(`\n${fails === 0 ? "✅ 通过" : "❌ 失败 " + fails + " 项"}  用时 ${Date.now() - t0}ms`);
  child.kill();
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("❌ 异常:", e.message); child.kill(); process.exit(1); });
