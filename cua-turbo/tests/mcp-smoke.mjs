#!/usr/bin/env node
// cua-turbo 冒烟：直接走 stdio JSON-RPC，验证「客户端看到的东西」而不是内部函数。
// 用法: node tests/mcp-smoke.mjs [appName]
// 只读：windows + observe，不点击、不输入、不改文件。

import { spawn } from "node:child_process";
import path from "node:path";

const SERVER = path.resolve(import.meta.dirname, "..", "server-v2.mjs");
const APP = process.argv[2] || "TextEdit";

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
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});
child.stderr.on("data", (d) => {
  const s = d.toString().trim();
  if (s && !/^$/.test(s)) console.error("[server stderr]", s.slice(0, 300));
});

function rpc(method, params, timeoutMs = 40000) {
  const id = nextId++;
  return new Promise((res, rej) => {
    const t = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timeout`)); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
function call(name, args) { return rpc("tools/call", { name, arguments: args }); }
function payload(m) {
  const t = m?.result?.content?.find?.((c) => c.type === "text")?.text;
  if (!t) return m?.result ?? m;
  try { return JSON.parse(t); } catch { return t; }
}
const ok = (b) => (b ? "✅" : "❌");
let fails = 0;
function check(label, cond, extra = "") {
  if (!cond) fails++;
  console.log(`${ok(cond)} ${label}${extra ? "  " + extra : ""}`);
}

(async () => {
  const t0 = Date.now();

  const init = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1" },
  });
  check("initialize", !!init.result?.serverInfo, `${init.result?.serverInfo?.name} ${init.result?.serverInfo?.version}`);

  const list = await rpc("tools/list", {});
  const tools = list.result?.tools ?? [];
  check("tools/list = observe/act/windows", tools.length === 3 && ["observe", "act", "windows"].every((n) => tools.some((t) => t.name === n)), tools.map((t) => t.name).join(","));

  // schema 合法性：客户端会静默丢弃不合法 server，这里提前拦住
  const bad = tools.filter((t) => !t.inputSchema || t.inputSchema.type !== "object");
  check("每个工具的 inputSchema 是 object", bad.length === 0, bad.map((t) => t.name).join(","));

  const w = payload(await call("windows", { app: APP }));
  const wins = w?.windows ?? [];
  const real = wins.filter((x) => x.ax_window !== false);
  check(`windows(${APP}) 有真窗口`, real.length > 0, `共 ${wins.length} 条，真窗口 ${real.length}`);
  check("每条都带 ax_window 判据", wins.length > 0 && wins.every((x) => "ax_window" in x));
  if (wins.some((x) => x.ax_window === false)) {
    console.log(`   ↳ 占位条目已标注: ${wins.filter((x) => x.ax_window === false).map((x) => x.window_id).join(",")}`);
  }

  const target = real[0];
  if (!target) { console.log("⚠️  没有真窗口，后续 observe 跳过"); child.kill(); process.exit(1); }

  const obsMsg = await call("observe", { window_id: target.window_id });
  const o = payload(obsMsg);
  const blocks = obsMsg?.result?.content || [];
  const imgBlock = blocks.find((b) => b.type === "image");
  const cs = o?.coordinate_space;
  check("observe 成功", !o?.error, o?.error ? String(o.error).slice(0, 90) : "");
  check("带 coordinate_space", !!cs, cs ? `at_expects=${cs.at_expects}` : "");
  check("带 AX 元素", (o?.elements?.length ?? 0) > 0, `${o?.elements?.length ?? 0} 个`);
  // 回归 2026-11-25：--max-elements 按树顺序截断，40 的预算会被菜单栏/侧边栏吃光，
  // Finder 这类深树应用于是返回 elements:[] —— 模型会以为窗口里没有可操作元素。
  // 现在原始预算给足、裁剪放在 actionable 过滤之后；若真截断了，必须显式说出来。
  const actTotal = o?.actionable_total ?? 0;
  check(
    "深树不吞元素（actionable 或明确兜底）",
    actTotal > 0 || !!o?.elements_fallback || o?.elements_truncated === true,
    `actionable=${actTotal} total=${o?.elements_total ?? "?"} fallback=${o?.elements_fallback ? "yes" : "no"}`,
  );
  // 看图为能力底线：只解析 text 块会误判「没有图像」，这里直接数 content 块。
  check(
    "返回 image content（模型真能看图）",
    !!imgBlock,
    imgBlock ? `${imgBlock.mimeType} ${Math.round(((imgBlock.data || "").length * 3) / 4 / 1024)}KB` : "没有图像块",
  );
  check("带看图换算依据", !!(o?.image?.size && o?.image?.at_from_image_px), JSON.stringify(o?.image?.size || null));
  // 2026-11-25：Antigravity 会把 image content 落盘成文件，模型只看到文件链接。
  // 文本里必须保留我们自己的 image.path，否则模型既没像素也没路径。
  check("文本里带 image.path", !!o?.image?.path, o?.image?.path || "");
  // ops 字段名曾经没写进 schema，模型每次都在猜 value/text、path/file。
  const actTool = (tools?.tools || tools || []).find((t) => t.name === "act");
  if (actTool) {
    const opsDesc = actTool.inputSchema?.properties?.ops?.description || "";
    check("act.ops 带字段签名", /set_value:\{on,value/.test(opsDesc) && /save:\{path\?/.test(opsDesc), opsDesc.slice(0, 40));
  }
  check("snapshot_id 非空（真窗口判据）", !!o?.snapshot_id, String(o?.snapshot_id));

  const dt = Date.now() - t0;
  console.log(`\n${fails === 0 ? "✅ 冒烟通过" : "❌ 冒烟失败 " + fails + " 项"}  用时 ${dt}ms`);
  child.kill();
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error("❌ 异常:", e.message); child.kill(); process.exit(1); });
