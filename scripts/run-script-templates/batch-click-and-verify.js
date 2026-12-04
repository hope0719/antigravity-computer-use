// 模板 1：批量顺序点击 + 状态读回校验（1 次 MCP 调用跑完多步）
// 用途：替换 APP_TARGET、STEPS、READBACK_ROLE 后传给 cua-driver 的 run_script
// 实测：在 macOS 计算器上后台运行 7 次驱动调用仅 ~3.9s，零 LLM 往返。

const APP_TARGET = "com.apple.calculator"; // 应用名、bundle_id 或 { pid, windowId }
const STEPS = ["全部清除", "7", "乘", "6", "等于"];
const READBACK_ROLE = "statictext";

const app = await cua.getApp(APP_TARGET);
for (const name of STEPS) {
  await app.click({ role: "button", name });
}

const texts = await app.query({ role: READBACK_ROLE });
return {
  ok: true,
  steps_executed: STEPS.length,
  readback: texts.map((t) => ({ label: t.label, value: t.value, text: t.text })),
};
