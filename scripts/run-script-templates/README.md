# `cua-driver` `run_script` 模板库

`cua-driver` 的 `run_script` 允许在 **1 次 MCP 调用** 内执行带 `if` / `for` / `waitFor` / `verify` 的异步 JavaScript（沙盒运行，无文件系统/网络权限，仅暴露 `cua` 对象），彻底消除多轮大模型往返延迟。

## 使用方式

直接读取对应 `.js` 文件内容（或按任务替换顶部的参数常量），作为 `script` 参数传给 `cua-driver` 的 `run_script` 工具：

```json
{
  "session": "my-task",
  "timeout_ms": 30000,
  "script": "<粘贴模板内容并替换参数>"
}
```

## 模板清单

| 模板文件 | 适用场景 | 实测特性 |
| :--- | :--- | :--- |
| [`batch-click-and-verify.js`](./batch-click-and-verify.js) | 固定序列按钮点击 + 状态读回校验（如计算器、工具栏批处理、多步表单） | 7 次驱动调用 1 轮跑完，后台 `[off-screen]` 亦可运行 |
| [`electron-query-and-send.js`](./electron-query-and-send.js) | Electron / WebArea 应用（Codex、Cursor、VS Code、Chrome）精准定位输入框并提交 | 用 `app.query` 拿 `element_token`，绝不盲猜像素坐标 |
| [`wait-and-branch.js`](./wait-and-branch.js) | 带条件分支的弹窗/加载等待流程（如等待导出完成、自动处理已知提示框） | 内置 `try/catch` 兜底，遇到意外弹窗直接安全返回给模型决策 |

## 注意事项

- 模板是 `async function` 的函数体，支持顶层 `await` 和 `return`（返回值必须可 JSON 序列化）。
- 涉及高危动作（发送、删除、支付、登录）的脚本，**必须先征得用户确认**再执行。
- 查询下拉菜单项时务必带上 `name` 过滤（如 `app.query({ role: "menuitem", name: "像素" })`），否则无过滤查询受 50 条上限限制，容易被顶部 Apple 菜单栏与「最近使用的项目」占满。
- 默认上限：`timeout_ms: 30000`（最大 `120000`），`max_calls: 100`（最大 `500`）。
