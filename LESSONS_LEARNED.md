# 三代实战踩坑与经验教训总录（Lessons Learned）

本文汇总了在 Apple Silicon macOS 上为 **Google Antigravity** 打造桌面端 Computer Use 能力的三代演进过程中（**v1.0 Peekaboo → v2.0 自研 `cua-turbo` → v3.0 官方 `cua-driver` 双引擎协同**）踩过的全部真实大坑、根因分析与工程级解法。

---

## 一、v1.0 阶段踩坑（Peekaboo 原始直连）

### 坑 1：权限已勾选但 `permissions` 仍报未授权（孤儿守护进程）
- **现象**：已在 macOS 系统设置里授权，但工具仍报权限不足或无响应。
- **根因**：旧版本或手动启动的后台守护进程（`daemon.sock`）占用了连接，其进程归属与当前 Antigravity 进程树不一致，导致 macOS TCC 权限归因错位。
- **解法**：
  1. 停止孤儿守护进程：`/opt/homebrew/bin/peekaboo daemon stop`；
  2. 在 MCP 启动参数中强制加上 `--no-remote`，直连本地进程；
  3. 在「系统设置 → 隐私与安全性 → 辅助功能」中同时勾选 **Antigravity** 与 `/opt/homebrew/bin/peekaboo`。

### 坑 2：目标窗口最小化导致 `see` 抓不到画面
- **现象**：启动应用后直接截屏报 `reason=window minimized`。
- **解法**：调用 `window(action: "restore", ...)` 先将窗口从最小化恢复（约 0.02s），再读取画面与控件树。

### 坑 3：普通终端沙箱无法做 GUI 自动化
- **根因**：Antigravity 的默认终端沙箱会拦截 macOS 的屏幕录制、辅助功能与底层事件注入权限。
- **解法**：必须通过 **MCP Server** 由宿主进程拉起，才能正常继承并使用 macOS 系统授权。

---

## 二、v2.0 阶段踩坑（`cua-turbo` 十轮实战血泪）

### 坑 4：假成功——把「事件已派发 / exit 0」当成「操作已生效」
- **现象**：`peekaboo` 拒绝操作（如 `menu click --app Finder` 返回 `success:false / effect:refused`）时，进程退出码依然是 `0`；或点击后界面纹丝不动却返回 `ok:true`。
- **解法（L0–L3 证据分级铁律）**：
  - 永远看 **`verified`**，不看 `ok`。
  - 只有 `L3_durable`（文件 mtime/size 变化）或 `L2_state`（控件消失 `ax_gone` / 结构性 AX 变化）才算可信；
  - `exit_code_only`、纯视觉按压态（`L2_weak_visual`）、无回执派发一律降级处理，绝不对外谎报成功。

### 坑 5：macOS 沙盒应用的 AppleScript 保存会被静默丢弃
- **现象**：对 TextEdit 等只持 `files.user-selected.read-write` 权限的沙盒应用执行 `save d in POSIX file "/任意路径"`，`osascript` 退出码 `0`，但磁盘上**一个字节都没写**。
- **根因**：这不是语法问题，是 macOS 沙盒权限模型禁止未经过系统文件选择器的任意路径写盘。
- **解法**：通过 `pid → bundle_id → lsappinfo → codesign -d --entitlements` 预判是否沙盒应用；沙盒应用另存到新路径时直接跳过 AppleScript，走系统保存面板全链。同时注意中文系统上应用名是本地化的（如 TextEdit 显示为「文本编辑」、Finder 显示为「访达」），不能只按英文名查。

### 坑 6：保存面板的 5 个连环坑（实测差点改坏用户文件）
1. **富文本静默改名**：未转纯文本直接存 `x.txt`，系统会无任何提示落成 `x.txt.rtf`。存纯文本扩展名（`.txt`/`.md`/`.csv`）前必须先点 `格式 > 制作纯文本`。
2. **`⌘⇧G` 路径框是「插入」不是「替换」**：直接粘贴会把两条路径拼成 `/tmp/a/x.txt/tmp/a/`。务必先 `⌘A` 全选再粘贴，并读回核对。
3. **路径粘进文档正文（真实事故）**：面板未拿到焦点时 `⌘⇧G` 不生效，随后的粘贴直接落进文档正文并被自动保存，直接改坏原文件。必须在填完后读回面板字段核对，发现泄漏立即 `⌘Z` 撤销并中止。
4. **接管了外来保存面板**：上一轮失败残留的保存面板会把**另一份文档**存到当前路径。打开前必须核对面板初值文件名是否匹配当前窗口标题，不匹配先取消。
5. **覆盖确认框与清场层序**：覆盖确认框是挂在文档窗口上的 sheet（普通 `dialog click` 无效），必须用带 `--window-id` 的 AX 点击并以 `ax_gone` 确认消失；失败清场必须按 **GoTo 表单 → 覆盖确认框 → 保存面板** 的层序逐层关闭，否则残留模态面板会吃掉后续所有按键。

### 坑 7：Qt / 国产自绘软件的 `AXPress` 是空壳
- **现象**：WPS（Qt）、微信、飞书、剪映等应用的按钮在无障碍树里能看到，但发 `AXPress` 返回成功、界面毫无反应。
- **解法**：建立 `app_profile` 画像标记 `ax:"sparse" / ax_unreliable:true`，直接放弃反复点 `AXPress`，改用像素坐标点击，或走 `vhid-click` + `OmniParser` 视觉兜底，并以画面/窗口标题复核。

### 坑 8：中文与多行文本用 `type` 触发输入法候选框
- **现象**：逐字键入中文或长文本时，系统中文输入法弹出候选框，导致文字错乱或吞字。
- **解法**：中文、多行、长文本一律走系统剪贴板临时接管 + 粘贴（`paste` / `clipboard_write` + 粘贴）。

### 坑 9：瞬时态抢焦点导致编辑态丢失
- **现象**：Finder 行内重命名、表格单元格编辑、搜索框输入等状态依赖当前焦点，一旦切前台重放就会导致编辑态被提交或取消，文字落到别处。
- **解法**：`paste` 默认只投后台、不自动切前台；写标题/名称类字段优先用直写 AX value（`set_value`）。

### 坑 10：到处写死 `sleepSync(300)`（等待纪律）
- **现象**：猜短了假失败+重试，猜长了每次操作白等几十秒。
- **解法**：只允许基于可观测状态收敛的 `until(谓词)` 与 `waitFileChange()`；确无判据处才允许裸 `sleep` 且必须写注释说明原因，并用 `tests/lint-waits.mjs` 设 0 容忍门禁。

---

## 三、v3.0 阶段踩坑（官方 `cua-driver` 双引擎实测）

### 坑 11：官方默认光标移动自带 600ms 动画地板
- **现象**：实测多步点击时体感偏慢、一顿一顿的。
- **根因**：`cua-driver` 默认配置 `cursor.motion.timing="steady"` 给每次光标移动强制加了至少 600ms 动画时长，外加 `float`/`halo`/`rotate` 重绘特效。
- **解法**：调用 `set_config` 持久化改为 `cursor.motion.timing="native"`，关闭 `cursor.float`、`cursor.halo`、`cursor.rotate`，并在 `mcp_config.json` 中设置 `CUA_DRIVER_FAST_PATH=on`（开启防目标漂移 + 动作结果自带小 delta）。

### 坑 12：Antigravity 客户端不渲染 `structuredContent`
- **现象**：调用 `get_window_state(tree_format: "elements")` 时，模型只能看到一句话提示，看不到元素列表。
- **解法**：`tree_format` 保持默认 `"markdown"`（走 text content 返回紧凑树与 `element_token`），配合 `query` 精准过滤。

### 坑 13：Electron 应用（如 Codex）盲猜像素坐标容易聚焦失败
- **现象**：直接按截图坐标点击 Codex 的「随心输入」并 `cmd+v`，3 步全返回 `ok`，但截图复核发现输入框还是空的。
- **解法**：Electron / WebArea 应用的无障碍树其实非常完整，**先用 `query` 拿 `AXTextArea` / `AXButton` 的 `element_token`**，先确保窗口不在 `[off-screen]`，再以 `element_token` 聚焦 + 粘贴 + 发送。

### 坑 14：全屏 Space 下的 `[off-screen]` 窗口空转
- **现象**：当 Antigravity 处于独立全屏 Space 时，其它桌面软件在 `list_windows` 中显示为 `[off-screen]`，直接发前台像素点击会失败或无法获取键盘焦点。
- **解法**：纯 AX / 原生菜单调用（如 `invoke_menu(["文件", "保存"])`）可以直接在后台 `off-screen` 状态完成；一旦需要前台键鼠输入，第一步直接唤起到当前桌面（`bring_to_front` / `open -b`）或移到 `agent_display` 虚拟屏，避免白试一轮。

### 坑 15：WPS 表格内 `cmd+v` 在 Qt 下偶发吞键
- **现象**：A1 单元格已选中且窗口在前台，发送 `hotkey(["cmd", "v"])` 仍未粘贴进去。
- **解法**：直接点击 WPS 工具栏左上角的「粘贴」图标，一次把剪贴板里的多行文本整整齐齐贴入 A1:A20；保存时则直接用 `invoke_menu(["文件", "保存"])` 后台弹出另存为对话框，并用 `element_token` 后台点击「保存」按钮落盘。

### 坑 16：主会话堆太多 PNG 截图拖慢推理（TTFT 飙升）
- **现象**：每步都截一张大图并 `read_file` 进主会话，几轮之后大模型首字响应明显变慢。
- **解法**：优先使用 `run_script`（单次调用在 Rust 进程内跑完多步逻辑）和 `get_window_state(since:"latest", include_screenshot:false)` 文本增量 diff 校验，只在 Qt 自绘界面或最终成图验收时才看图。
