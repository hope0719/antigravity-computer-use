// TextEdit 靶场重置（测试专用，只做环境准备，不测任何逻辑）
//
// 踩过的坑，写在这里省得下次再查：
//   ① TextEdit 会把上次的文档窗口恢复回来；**如果那些文件已经被删掉**，它启动时
//      会弹一个「打开」面板去找文件 —— 那个面板是模态的，会把 cmd+n / 菜单新建
//      全部吃掉，测试看起来像「代码坏了」，其实只是环境脏。
//   ② 所以测试产物**不删**（/tmp 系统会清），宁可多恢复几个窗口，也别制造
//      「文件不存在 → 弹打开面板」这个状态。
//   ③ 万一还是弹了面板，这里统一 Escape 收掉（面板层 Escape 只关自己这一层）。
import { execFileSync } from "node:child_process";

const PB = "/opt/homebrew/bin/peekaboo";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const pbRun = (args, timeout = 20000) => {
  try {
    return execFileSync(PB, args, { encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });
  } catch (e) {
    return `${e.stdout || ""}${e.stderr || ""}`;
  }
};
export const pbJson = (args, timeout) => {
  const s = pbRun(args, timeout);
  const i = s.indexOf("{");
  if (i < 0) return null;
  try { return JSON.parse(s.slice(i)); } catch { return null; }
};
export const teWins = () => pbJson(["window", "list", "--app", "TextEdit", "--json", "--no-remote"])?.data?.windows || [];

const PANEL_RE = /^(打开|保存|存储|另存为)$/;

// 关掉任何模态面板（打开/保存）。返回还剩几个。
export async function dismissTePanels(maxTries = 4) {
  for (let i = 0; i < maxTries; i++) {
    const p = teWins().find((w) => PANEL_RE.test(String(w.window_title || "").trim()));
    if (!p) return 0;
    pbRun(["press", "Escape", "--pid", String(pidOf()), "--foreground", "--no-remote", "--json"]);
    await sleep(700);
  }
  return teWins().filter((w) => PANEL_RE.test(String(w.window_title || "").trim())).length;
}
function pidOf() {
  const d = pbJson(["window", "list", "--app", "TextEdit", "--json", "--no-remote"]);
  return d?.data?.target_application_info?.pid;
}

// 杀干净 → 重启 → 收掉模态面板 → 打开一个真实文件当落点。
export async function resetTextEdit(openPath) {
  execFileSync("/bin/sh", ["-c", "pkill -9 -x TextEdit; sleep 1.4"]);
  await sleep(600);
  execFileSync("/usr/bin/open", ["-a", "TextEdit"]);
  await sleep(2200);
  await dismissTePanels();
  if (openPath) {
    execFileSync("/usr/bin/open", ["-a", "TextEdit", openPath]);
    await sleep(2300);
    await dismissTePanels(2);
  }
}
