// 模板 3：等待加载完成并按界面状态分支（安全处理已知非高危提示）
// 用途：触发耗时操作后轮询等待目标控件出现，或检测是否弹出意外模态框。

const APP_TARGET = "TextEdit"; // 应用名、bundle_id 或 { pid, windowId }
const EXPECTED_READY = { role: "textarea", timeout_ms: 8000 };
const SAFE_DISMISS_LABELS = ["好", "OK", "知道了", "继续"];

const app = await cua.getApp(APP_TARGET);

try {
  await app.waitFor(EXPECTED_READY);
  const st = await app.getState({ include_screenshot: false });
  return { ok: true, state: "ready", snapshot_id: st.snapshot_id };
} catch (err) {
  // 目标未就绪时检查是否有可安全关闭的非破坏性提示按钮
  const buttons = await app.query({ role: "button" });
  const safeBtn = buttons.find((b) => SAFE_DISMISS_LABELS.includes(String(b.label || "").trim()));
  if (safeBtn && safeBtn.element_token) {
    await app.click(safeBtn.element_token);
    await app.waitFor(EXPECTED_READY);
    return { ok: true, state: "recovered_after_dismiss", dismissed: safeBtn.label };
  }
  return {
    ok: false,
    state: "blocked_or_timeout",
    error: String(err?.message || err),
    visible_buttons: buttons.slice(0, 10).map((b) => b.label),
  };
}
