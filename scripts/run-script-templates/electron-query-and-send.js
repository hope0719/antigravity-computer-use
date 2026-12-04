// 模板 2：Electron / WebArea 应用精准查找输入框并输入（不盲猜坐标）
// 用途：适用于 Codex、Cursor、VS Code、Chrome 等 Electron/WebArea 窗口。
// 安全提醒：若 SUBMIT_KEY 会触发对外发送/提交，请先征得用户确认后再执行。

const APP_TARGET = "Codex"; // 或 bundle_id / { pid, windowId }
const INPUT_HINT = "";      // 可选：输入框 label/name 关键字，留空取首个可用输入框
const PAYLOAD = "Hello from run_script";
const SUBMIT_KEY = null;    // 例如 "return" 或 "cmd+return"；默认 null 仅输入不自动提交

const app = await cua.getApp(APP_TARGET);
const fields = await app.query({ role: "textarea", ...(INPUT_HINT ? { name: INPUT_HINT } : {}) });
const target = fields.find((f) => f.enabled !== false) || (await app.query({ role: "textfield" }))[0];

if (!target || !target.element_token) {
  return { ok: false, reason: "no_editable_input_found", candidates: fields.length };
}

await app.click(target.element_token);
await app.typeText(PAYLOAD, target.element_token);

if (SUBMIT_KEY) {
  await app.pressKey(SUBMIT_KEY, target.element_token);
}

const delta = await app.getState({ since: "latest", include_screenshot: false });
return {
  ok: true,
  used_token: target.element_token,
  submitted: Boolean(SUBMIT_KEY),
  snapshot_id: delta.snapshot_id,
};
