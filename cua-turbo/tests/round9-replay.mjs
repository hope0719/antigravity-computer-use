// 复演第 9 轮原题：新建未命名文档 → 存到已存在文件（覆盖） → 同一文档另存到带空格的路径。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resetTextEdit } from "./_reset.mjs";

const SERVER = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const STAMP = Date.now();
const DIR = "/tmp";
const EXISTING = path.join(DIR, `cua-r9-old-${STAMP}.txt`);
const SEO = `cua-r9-覆盖 副本 空格-${STAMP}.txt`;
const SPACED = path.join(DIR, SEO);
const WARM = path.join(DIR, `cua-r9-warm-${STAMP}.txt`);
const TEXT = "v2.6.0 覆盖验证\n目标：旧文件应被替换\n中文标点：，。！？（）【】“引号”";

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
  fs.writeFileSync(EXISTING, "OLD-ORIGINAL", "utf8");
  fs.writeFileSync(WARM, "warm", "utf8");
  const t0 = Date.now();

  await resetTextEdit(WARM);

  const w0 = await call("windows", { app: "TextEdit" });
  const warm = (w0.windows || []).find((x) => String(x.title || "").includes("cua-r9-warm-"));
  if (!warm) { console.log("❌ 打不开预热文档"); child.kill(); process.exit(1); }
  const beforeIds = new Set((w0.windows || []).map((x) => x.window_id));

  // 用菜单「新建」拿到一个未命名文档（比 cmd+n 稳：菜单不依赖快捷键绑定）
  await call("act", { window_id: warm.window_id, ops: [{ op: "menu", path: "文件 > 新建", foreground: true }] });
  await new Promise((r) => setTimeout(r, 1400));
  let doc = null;
  for (let i = 0; i < 3 && !doc; i++) {
    const w = await call("windows", { app: "TextEdit" });
    doc = (w.windows || []).find((x) => x.ax_window !== false && !beforeIds.has(x.window_id)) || null;
    if (!doc) await new Promise((r) => setTimeout(r, 900));
  }
  if (!doc) { console.log("❌ 没能新建未命名文档"); child.kill(); process.exit(1); }
  console.log(`靶场: 新文档 #${doc.window_id} 「${doc.title}」`);

  // 第一次 save：覆盖已存在文件
  const a1 = await call("act", {
    window_id: doc.window_id,
    ops: [{ op: "paste", text: TEXT }, { op: "save", path: EXISTING }],
    watch: [EXISTING],
  });
  const s1 = (a1.log || []).find((x) => x.op === "save") || {};
  if (!a1.log) console.log("--- act#1 无 log，原始返回 ---\n" + JSON.stringify(a1).slice(0, 900));
  if (s1.ok !== true) fs.writeFileSync("/tmp/r9-save1.json", JSON.stringify(s1, null, 2));
  const st1 = s1.strategy_detail?.steps || [];
  const co = st1.find((s) => s.step === "confirm_overwrite") || {};
  console.log(`\n[save #1] ok=${s1.ok} strategy=${s1.strategy_used} verified_by=${s1.verified_by} ${a1.elapsed_ms}ms`);
  console.log(`[save #1] attempts: ${(s1.attempts || []).map((x) => `${x.name}:${x.ms}ms${x.skipped ? "(skip)" : ""}`).join(" ")}`);
  console.log(`[save #1] steps: ${st1.map((s) => `${s.step}${s.ok === false ? "(F)" : ""}`).join(" → ")}`);
  console.log(`[save #1] confirm_overwrite: ${JSON.stringify(co)}`);
  check("save#1 成功", s1.ok === true, `${s1.strategy_used} ${s1.verified_by}`);
  check("save#1 内容逐字节正确", fs.readFileSync(EXISTING, "utf8") === TEXT);
  check("save#1 点掉了覆盖确认框", co.ok === true && co.verified_by === "ax_gone" && co.still_open !== true, `via=${co.via}`);
  check("save#1 菜单路线被跳过（未命名只开面板）", (s1.attempts || []).some((x) => x.name === "menu" && x.skip_reason === "untitled_opens_panel_only") || (s1.attempts || []).every((x) => x.name !== "menu"), (s1.attempts || []).map((x) => `${x.name}:${x.skip_reason || x.ok}`).join(" "));

  // 第二次 save：另存到带空格的路径
  await new Promise((r) => setTimeout(r, 600));
  const a2 = await call("act", {
    window_id: doc.window_id,
    ops: [{ op: "save", path: SPACED }],
    watch: [SPACED],
  });
  const s2 = (a2.log || []).find((x) => x.op === "save") || {};
  if (!a2.log) console.log("--- act#2 无 log，原始返回 ---\n" + JSON.stringify(a2).slice(0, 900));
  if (s2.ok !== true) fs.writeFileSync("/tmp/r9-save2.json", JSON.stringify(s2, null, 2));
  console.log(`\n[save #2] ok=${s2.ok} strategy=${s2.strategy_used} verified_by=${s2.verified_by} ${a2.elapsed_ms}ms`);
  console.log(`[save #2] steps: ${(s2.strategy_detail?.steps || []).map((s) => `${s.step}${s.ok === false ? "(F)" : ""}`).join(" → ")}`);
  const pf = (s2.strategy_detail?.steps || []).find((s) => s.step === "panel_filled") || {};
  console.log(`[save #2] panel_filled: ${JSON.stringify(pf)}`);
  check("save#2 成功", s2.ok === true, `${s2.strategy_used} ${s2.verified_by}`);
  check("save#2 空格文件名精确命中", fs.existsSync(SPACED));
  check("save#2 内容正确", fs.existsSync(SPACED) && fs.readFileSync(SPACED, "utf8") === TEXT);
  check("save#2 token 未被截断（stem 完全一致）", pf.stem_ok === true, `name=${pf.name} requested=${pf.requested?.base}`);

  const stray = fs.readdirSync(DIR).filter((n) => n.startsWith(`cua-r9-`) && /\.rtf/.test(n));
  check("无 .rtf 旁支", stray.length === 0, stray.join(","));

  // 产物不删（同上：避免 TextEdit 恢复时找不到文件而弹「打开」面板）
  void EXISTING; void SPACED; void WARM;
  console.log(`\n${fails === 0 ? "✅ 通过" : "❌ 失败 " + fails + " 项"}  用时 ${Date.now() - t0}ms`);
  child.kill();
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("❌ 异常:", e.message); child.kill(); process.exit(1); });
