---
name: macos-computer-use
description: Operate macOS desktop apps (WeChat, Finder, WPS, Notes, System Settings, browsers) using the dual-engine setup — official `cua-driver` (Rust native fast path, virtual display, incremental AX diff, background menu, `run_steps`/`run_script`) paired with local `cua-turbo` (`windows`/`observe`/`act` with L0–L3 evidence grading, sandboxed save-panel chain, sparse-AX/Qt handling, `vhid-click`/OmniParser fallback, and risky-action guard). Use whenever the user asks to click, type, select, sort, save, or inspect a native Mac app's UI, or when a task has no CLI/API.
---

# macOS Computer Use — `cua-driver` + `cua-turbo` 双引擎协同手册

本机已同时接入两个桌面自动化 MCP，**按场景分工、优势互补**：
- **官方 `cua-driver`**（`/Applications/CuaDriver.app`，Rust 原生守护进程）：快、省 Token、功能全（后台启动、增量 AX diff、后台菜单、虚拟屏、批处理/脚本）。
- **本地 `cua-turbo`**（`~/.gemini/config/cua-turbo/server-v2.mjs`，Node 编排层）：极稳、懂 macOS/国产软件深坑（L0–L3 证据分级、沙盒保存面板全链、Qt/WPS 画像、`vhid-click`/OmniParser 兜底、高危拦截）。
- `cua-turbo` 文档快照：`~/.gemini/antigravity/mcp/cua-turbo/{windows,observe,act}.json`（由代码生成，别手改）。

## 0. 先选层，再选引擎

### 0.1 先选层（能不用 GUI 就不用 GUI）
1. **CLI / API**：`lark-cli`、`gh`、`wps-office` MCP、shell —— 最快最稳。
2. **浏览器**：网页 / Web App 用 `ego-browser` 或 `tabbit`，别用桌面点击去操作 Chrome 内容。
3. **AppleScript**：`osascript -e '...'`，Finder 取路径、Notes、音量、外观这类系统任务。
4. **GUI（本 Skill）**：上面都不行，或用户明确要求操作桌面界面时才用。

### 0.2 双引擎分工路由（核心决策表）

| 场景 / 需求 | 首选引擎 | 原因与用法 |
|---|---|---|
| **后台启动 App / 查进程与窗口** | **`cua-driver`** | `launch_app({ bundle_id })` 原生后台启动不抢焦点；`list_windows({ app/pid })` 毫秒级返回（含 `off-screen` 与模态层）。 |
| **常规原生 macOS App 多步交互** | **`cua-driver`** | `get_window_state(since:"latest")` 增量 diff 极省上下文；`run_steps` / `run_script` 一次调用跑完多步 + 校验。 |
| **需要彻底不打扰用户当前屏幕** | **`cua-driver`** | 用 `agent_display` 建虚拟显示器 + `set_window_frame` 把窗口移过去操作，主屏零打扰。 |
| **后台触发原生菜单栏** | **`cua-driver`** | `invoke_menu({ pid, window_id, path: ["文件", "保存"] })` 可在 App 位于后台/`off-screen` 时直接通过 AX 触发。 |
| **沙盒 App 保存 / 另存为 / 覆盖文件** | **`cua-turbo`** | `act` 的 `save` 全链内置沙盒预判、防 `.txt.rtf` 静默改名、防路径粘进正文、覆盖确认框 `ax_gone` + `file_sig` 文件落盘硬验证。 |
| **Qt / 自绘 / 国产软件（WPS、微信、飞书、剪映）遇到 AX 空壳** | **`cua-turbo`**（或双引擎配合） | `cua-turbo` 内置 `app_profile` 画像 + `vhid-click` + `OmniParser`；也可以用 `cua-driver` 后台启动/调菜单/点原生弹窗，遇到自绘区切 `cua-turbo` 或前台像素点。 |
| **高风险操作（删/清空/发送/支付/提交）** | **`cua-turbo`** | 内置 `allow_risky:false` 门禁 + `dry_run:true` 预演；用 `cua-driver` 时也必须先征得用户确认。 |
| **瞬时态输入（Finder 行内重命名、单元格编辑）** | **`cua-turbo`** | `paste` 默认不自动切前台，防止抢焦点导致编辑态提交/文字落错位。 |

> **混合协作范式**：同一个任务完全可以混用两个引擎。例如：用 `cua-driver` 后台 `launch_app` + `invoke_menu` 调出对话框、用 `since:"latest"` 轻量监控变化；遇到需要严格落盘验证或 Qt 自绘控件卡壳时，直接切 `cua-turbo` 兜底，最后用文件系统或截图做独立复核。

---

## A. 官方 `cua-driver` 实战速查与极速优化法则

1. **已持久化的底层提速配置**：
   - `cursor.motion.timing="native"` + `cursor.float/halo/rotate="off"`（砍掉默认每次移动 600ms 动画地板）；
   - `CUA_DRIVER_FAST_PATH=on`（已在 `mcp_config.json` 中开启：目标变化自动拦截防误点 + 动作结果自带小 delta 变化）；
   - `telemetry` 已关闭。
2. **用 `run_script` / `run_steps` 压掉多轮 LLM 往返（最大提速项）**：
   - **有分支、循环、轮询等待的多步流程**（如查找元素 → 聚焦 → 粘贴 → 发送 → 轮询确认状态）→ 优先用 **`run_script`**，在 1 次 MCP 调用里用 JS 毫秒级跑完，彻底省掉 N 次模型往返。
   - **固定顺序动作** → 用 **`run_steps` + `observe:{}`** 合并执行与增量 diff 校验。
3. **固定 `session` 标签 & 文本优先验证（避免大图拖慢 TTFT）**：
   - 同一任务传同一个短标签（如 `session: "codex-task"`）。
   - `tree_format` **保持默认 `"markdown"`**（Antigravity 客户端只展示 text content，不展示 `structuredContent`，传 `"elements"` 会看不到树）。
   - **能用 `since: "latest", include_screenshot: false` 或 `query` 文本验证的，绝不读 PNG 截图**（多张大图会显著拖慢后续轮次的推理 TTFT）；仅在 Qt 自绘控件或最终成品验收时才落盘并 `read_file` 看图。
4. **Electron / WebArea 与 `[off-screen]` 零空转规则**：
   - **Electron / WebArea 应用（Codex、Chrome、Cursor、VS Code）**：先用 `query` 精准拿 `AXTextArea` / `AXTextField` / `AXButton` 的 `element_token` 直接操作，**绝不盲猜像素坐标**。
   - **窗口标了 `[off-screen]` 时**：纯 AX/菜单操作可直接后台执行；一旦需要前台键鼠输入（如 Electron 粘贴/Qt 坐标点击），**第一步就直接唤起到当前桌面（`bring_to_front` / `open -b`）或移到 `agent_display` 虚拟屏**，不白试失败一轮。
   - **文档型 App 0 窗口与跨 Space SwiftUI 避坑**：TextEdit / Preview 等文档型 App 裸调 `launch_app({ bundle_id })` 后台启动后可能处于 **0 窗口状态**（`bring_to_front` / `hotkey` 会报无窗口），直接传 `urls: ["/path/to/file"]` 即可一步拉起窗口；跨 Space 的 SwiftUI 应用（如系统设置 `on_current_space: false`）后台 AX 树易浅层或失活，需先拉到当前 Space 或移入虚拟屏。
   - **`run_script` 菜单项查询务必带 `name` 过滤**：`app.query({ role: "menuitem" })` 受 50 条上限限制，不带 `name` 会从顶部 Apple 菜单栏扫起并被「最近使用的项目」占满；查下拉菜单项时直接用 `app.query({ role: "menuitem", name: "像素" })` 即可毫秒级精准命中。
   - 点击升级阶梯：① `element_token` 后台 AX 点击 → ② `delivery_mode: "background"` 像素点击 → ③ `delivery_mode: "foreground"` 像素点击。
5. **验证铁律（与 `cua-turbo` 一致）**：
   - `cua-driver` 返回 `Sent, effect not verified` 只代表事件已发出，**不代表生效**；必须用 `fast_path` delta、`get_window_state(since:"latest")`、`list_windows`、截图或文件 mtime/size 独立确认。
6. **虚拟显示器零打扰工作流（`agent_display`）**：
   - 需要彻底不抢占用户主屏鼠标/焦点时：
     1. `agent_display({ action: "create", width: 1280, height: 800, name: "Agent Desktop", session })` → 拿到 `display_id` 与虚拟屏坐标 `(x, y, width, height)`；
     2. `launch_app({ bundle_id })` 后台启动目标应用 → `list_windows({ pid })` 拿 `window_id`；
     3. 对**可调整大小的窗口**（TextEdit、Finder、WPS、Codex 等）用 `set_window_frame({ pid, window_id, x, y, width, height, session })` 移入虚拟屏区域操作；
     4. 任务结束务必 `agent_display({ action: "remove", display_id, session })` 清理虚拟屏。
   - **实测注意**：
     - 虚拟屏截图为 **1:1 非 Retina** 分辨率，坐标无需除以 2；
     - 固定尺寸窗口（如 macOS 计算器）没有可写 `AXSize`，`set_window_frame` 会返回 `does not expose a settable AXSize`——此类窗口直接走后台 `element_token` / `run_script` 操作即可，不必强移虚拟屏。
7. **`zoom` 两段式视觉精点（自绘 / Canvas / 无 AX 树界面）**：
   - 遇到完全没有无障碍树或按钮极小密集的界面（Canvas、远程桌面、复杂自绘面板），**不要直接全图盲点**，走标准两段式精点：
     1. `get_window_state({ pid, window_id, include_accessibility_tree: false, include_screenshot: true, session })` 建立本会话截图上下文并粗定位目标大致区域 `(x1, y1)–(x2, y2)`；
     2. `zoom({ pid, window_id, x1, y1, x2, y2, session })` 截取带 20% 边距的局部放大 JPEG（宽 ≤ 500px）；
     3. 在放大图上读出精准像素 `(zx, zy)`，调用 `click({ pid, window_id, x: zx, y: zy, from_zoom: true, session })`（自动换算回全窗口坐标）。
   - **实测注意**：若窗口处于 `[off-screen]`（最小化或在其他桌面 Space），`zoom` 仍能截图，但 `click(from_zoom: true, delivery_mode: "background")` 会报 `not_visible` 拒绝盲点——此时先将窗口移入可见屏/虚拟屏，或改用 `delivery_mode: "foreground"`。
8. **轨迹录制与回归评测（`start_recording` / `stop_recording` + `trajectory-eval.mjs`）**：
   - 调试新软件或定位偶发翻车时，用 `start_recording({ output_dir: "/tmp/cua-rec-xxx", record_video: false, session })` 开启每步自动留证（记录 `before.png` / `after.png` / `click.png` / `before_state.json` / `after_state.json` / `evidence.json` / `action.json`；涉及密码/Token 时传 `redact_values` 自动脱敏），结束后 `stop_recording({ session })`。
   - **不要使用已废弃的 `replay_trajectory`**（会盲点旧坐标）；回归验证应改用 `run_steps` / `run_script` 重跑，再用仓库内置评测脚本分析与对比：
     ```bash
     node cua-turbo/tools/trajectory-eval.mjs /tmp/cua-rec-xxx
     node cua-turbo/tools/trajectory-eval.mjs --diff /tmp/rec-base /tmp/rec-cand
     ```
9. **`run_script` 模板化批处理**：
   - 仓库 `scripts/run-script-templates/` 内置了可直接复用的 `run_script` JS 模板（顺序批量点击+读回、Electron 输入框精准查找、条件等待与弹窗分支），高频重复桌面任务优先改写模板一次跑完。
10. **WPS / Qt 实测备忘**：
   - 首页「+ 新建」和模板页「+ 空白表格」属于自绘/WebView 控件，后台 `AXPress` 无效，需前台像素点击；
   - 表格多行写入用 `clipboard_write` 写入换行分隔文本再粘贴，若 `hotkey(["cmd","v"])` 在 Qt 表格中被吞，直接点工具栏「粘贴」图标即可；
   - 保存时直接用 `invoke_menu(["文件", "保存"])` 后台弹出「另存为」，再用 `element_token` 后台点「保存」按钮，全程不抢焦点也能落盘。

---

## B. 本地 `cua-turbo` v2 三工具闭环（详细规范）

## 1. 三个工具，别再想别的

| 工具 | 作用 | 关键返回 |
|---|---|---|
| `windows {app}` | 列真窗口，拿 `window_id` | `count`（真窗口数）、`windows[].ax_window/on_screen/is_key/bounds` |
| `observe {window_id, annotate?, ocr?, max_elements?, roi?, inline_image?}` | 离屏看窗口（遮挡也能看） | `snapshot_id`、`elements[]`（id/role/label/bounds）、`coordinate_space`、`image.{path,size,at_from_image_px}`、`blocking_dialog?` |
| `act {window_id, snapshot?, ops[], watch?, observe_after?, inline_image?, max_ms?, dry_run?, allow_risky?}` | 一串动作 + 自动校验 | `ok`、`log[].route_used/routes_tried/degraded/focus_stolen`、`files{changed}`、`final.{snapshot_id, elements}` |

`ax_window:false` 是应用级占位条目（标题通常为空），它的 `window_id` **不能**用于 `observe`/`act`。真窗口永远排在数组最前。

## 2. 标准闭环

```
windows(app)                         → window_id
observe(window_id)                   → snapshot_id + elements
act(window_id, ops=[多步], snapshot)  → final.snapshot_id + final.elements(≤12)
act(…, snapshot=上一步的 final.snapshot_id)   ← 直接接着点，不必再 observe
```

- **`act` 默认就把快照还给你**：`final.snapshot_id` + 最多 12 个元素（承载数据的控件优先：文本框/行/勾选，然后才是工具栏按钮）。下一步 `act` 直接把这个 id 填进 `snapshot`，省一次往返。
- 只有需要**画面**（截图/OCR/看自绘界面）或需要 `bounds` 做坐标点击时，才单独 `observe`。
- 想看动作后的完整画面：`act(..., observe_after: true)`，返回的 `final` 就是一份完整 observe 结果（含 bounds/坐标空间，并附图）。
- **一次 `act` 尽量串多步**，中间夹 `assert` 断点，比十次单步调用快一个数量级。

## 3. 元素 id 与快照：用一次就失效

- `elem_*` 是**快照作用域**的编号，只在产出它的那个 `snapshot_id` 里有效。
- 一次变更（click/paste/press/save…）后旧快照即 stale，必须换新 id。
- 服务端有安全重定位：退前台路线时按 `role + label` **唯一**匹配重新找元素，多个同名就报 `element_ambiguous_after_focus` 而**不猜** —— 它绝不会「拿旧 id 去新快照里点同序号」，那会点到别的东西。
- 报 `stale_snapshot` / `element_id_not_in_window` 时：重新 `observe`，别拿同一份参数重试。

## 4. 坐标：默认窗口相对，全局坐标要显式声明

- `at:{x,y}` **默认窗口相对坐标**（0,0 = 窗口左上角），截图像素坐标就是它。
- 自己算出来的屏幕坐标才加 `global:true`；服务端会减窗口原点，落点在窗口外直接报 `point_outside_window`（副屏在主屏左/上时全局坐标是负数，最常混）。
- 看图估坐标：`at.x = 图内像素 x × factor_x`（`observe.image.at_from_image_px` 已给系数）；用 `roi` 裁剪过要再加 roi 偏移，且**别拿裁剪图驱动坐标点击**。
- `click` 同时给 `on` 和 `at` → 元素路线失败会自动退坐标，等于自带 plan B。

## 5. 怎么读返回值（决定下一步干什么）

**第一准则：看 `verified`，不看 `ok`。**

- `ok:true` 只表示「动作已派发、执行器接受了」，**不表示它生效了**。
- `verified:true` 才表示「有独立证据」。没证据时一律 `verified:false`，并且 `evidence` 会说明到了哪一级。
- 这条分界是 v2.7.0 加的：前十轮反复踩的坑（沙盒预判假成功、假归因、面板残留、confirm_overwrite 假成功、修复动作写坏靶场），形状完全一样——返回值说成功，世界没变。根因是每个分支各自 `return ok:true`，把「我发出去了」当成「它生效了」。

| evidence | 含义 | 该怎么办 |
|---|---|---|
| `L3_durable` | 文件字节/mtime 变了（`file_sig` / `file_changed`） | 可以信 |
| `L2_state` | 界面确实响应了（`ax_gone` 控件消失 / 结构性 `ax_changed`） | 可信「它反应了」，**不等于反应正确**：内容类操作要另用 `assert` / `file_contains` 验 |
| `L2_weak_visual` | **按钮点了、AX 也变了，但元素数/标题/窗口数都没变** —— 多半只是按压态 → v2.8.0 起**不算成功** | 先 `observe` 看结果是否真出现 |
| `L1_dispatched` | 派发确认，但没有状态变化 | 先 `observe` 复核 |
| `L1_soft_only` | 只回了「已派发」，无回执也无变化 → **已降级 `ok:false`** | 换手段或加 `watch` |
| `L1_weak` | 只有退出码（`exit_code_only`）→ **已降级 `ok:false`** | 绝不对外说成功 |
| `L0_dirty_scene` | 面板/确认框没收掉 → **降级 `ok:false`**，哪怕文件已写入 | 先收现场 |
| `L0_blocked_dialog` | 有模态框挡着，动作没落到主界面 | 先点掉对话框 |
| `L0_none` | 没有派发 | 看 `reason` |
| `readonly` | `assert` / `sleep` / `wait_for` / `dry_run`，本来就不需要证据 | 正常 |

另外两个信号：

- `batch_effect:"no_observed_change"` = 整批都返回成功，但 AX 树没变、被监听文件一个字节没动 —— **极可能整体没生效**。不要在这一步之上继续叠加动作。
- `ax_changed:false` + `verify_hint` = 这一下可能只改了视觉（排序箭头、hover、光标），也可能完全没生效。先 `observe`。

`verified_by` 是更细的原始判据：

| verified_by | 含义 | 可信度 |
|---|---|---|
| `file_sig` | `save` 前后文件签名（mtime+size）变了 —— **save 唯一可信判据** | 硬证据 |
| `file_changed` | `menu` / `watch` 目标变了（目录 mtime 也算） | 硬证据 |
| `ax_gone` | 控件真的从 AX 里消失（覆盖确认框按钮） | 强证据 |
| `ax_changed` | AX 树变了，且是**结构性**变化（元素数/标题/窗口数变了，或成片行变化） | 弱证据 |
| `soft_no_change` | 元素点击已派发，但树没变（常见于「点一个已经选中的行」）→ `ok:true` + `verified:false`，且**不换前台** | 弱证据 |
| `exit_code_only` | 只是命令退出 0 —— 早前会被当成功，v2.7.0 起**一律降级 `ok:false`** | **不可信** |

- `degraded:true` / `focus_stolen:true` = 退到了抢焦点路线；`route_used`、`routes_tried`、`front_before/front_after` 是完整体检报告。
- `route_aborted:true` = 元素根本不在窗口里 / 占位窗口，服务端提前收手，别再换路硬试。
- 失败返回也带 `hint`：里面写的是「先看现场，别叠加动作」，照着做。

## 6. save 的语义：只认文件变化

```
act(ops=[{op:"save", path:"/tmp/a.txt", content:"..."}])
act(ops=[{op:"save", path:"/tmp/a.txt", keys:"cmd+s"}], watch:["/tmp/a.txt"])
```

- 路线顺序（可用 `strategy` 覆盖）：`applescript → panel(仅给了 path) → menu(仅前台) → cmd+s(前台) → menu(前台) → direct(需 content)`。
- **沙盒应用只能靠保存面板落盘**（TextEdit 及所有只持 `files.user-selected.read-write` 的应用）：AppleScript 的 `save d in POSIX file "/任意/路径"` 属于「没经过系统文件选择器」的写盘，沙盒会**静默丢弃** —— osascript 退出 0、四种写法全部 `changed:false`、连容器目录里都没有产物。这不是语法问题，是权限模型，别再试写法了。
  - 这种情形服务端会自动走 `strategy:"panel"`：`格式 > 制作纯文本`（目标扩展名是 txt/md/csv 等时）→ `文件 > 保存为…` → `⌘⇧G` 粘完整路径 → 读回核对文件名/目录 → 点 `OKButton`。
  - 显式要面板：`strategy:"panel"`（会抢焦点，返回 `degraded/focus_stolen` 且 `reason:save_panel_requires_foreground`）。
  - **不转纯文本会静默改名**：富文本文档存 `x.txt` 会落成 `x.txt.rtf`（无任何确认框，面板里只把「文件格式」显示成多信息文本文稿）。要保留富文本用 `keep_rich_format:true`，但那就别指望 `.txt` 精确命中。
  - **面板只在「文档当前不在目标路径上」时才用**：服务端会先跑一个**只读探针**（`tell … path of document 1`，不写盘所以沙盒放行）拿到文档真实路径。目标路径 == 文档当前路径 → 这是「保存」不是「另存为」，面板会 `skipped:true, skip_reason:"already_saved_use_plain_save"`，该走菜单/⌘S；目标路径不同 → 面板是对的路（另存一份）。
  - 探针拿不到路径（自动化被拒）时才退回标题判断，返回里会标 `document_path_state:"unknown_by_title"`。
- **沙盒应用 + 目标路径 ≠ 文档当前路径 → applescript 直接被跳过**（`skip_reason:"sandboxed_save_as_denied"` 文档未落盘 / `"sandboxed_save_as_to_new_path_denied"` 另存到新路径，带 `app_sandboxed:true`、`doc_path_state`）。沙盒判定走 `pid→bundle_id` + `lsappinfo` 取 bundle 路径 + `codesign -d --entitlements`，不依赖 `ps`（受限环境下 `ps` 会被拒执行）。
  - 自查某个应用到底是不是沙盒：`node server-v2.mjs --diag-sandbox TextEdit`（只读，输出 bundle_id / bundle_path / entitlements / verdict）。
  - 中文系统上应用名是**本地化**的（TextEdit 显示为「文本编辑」、Finder 显示为「访达」），按英文名查 bundle id 必 miss —— 这条曾经让「跳过 applescript」永远不生效，每次保存白烧 4 次 osascript ≈1s。
- **另存请求不会裸跑 `save d`**：文档已有落盘路径、但请求的是另一个文件时，裸 `save d` 会把内容写回旧文件（调用方没要求的副作用，实测会改掉旧文件 mtime）。服务端按「目标路径 vs 文档当前路径」决定脚本形态，只有确认同一个文件才用不带路径的 save。
- **`-2763`（表达式没有结果返回）会早停**：探针确认文档未落盘时，第一种写法报 -2763 就不再试剩下三种（返回 `early_break`）。
- 显式 `strategy:"applescript"` 时不跳过任何一步，那种调用方就是要看试错证据。
- **看 `strategy_detail.steps` 判面板是否真的填对了**，形态固定：
  | step | 含义 |
  |---|---|
  | `make_plain_text` | 转纯文本。`converted:false + skipped:true` 表示菜单里没这一项（文档已是纯文本）—— 这是「不必转」，**不是失败**，`ok` 仍为 true |
  | `cancel_foreign_panel` | 发现已开着的保存面板不属于当前文档（面板初值文件名 ≠ 窗口标题），先取消。接管别人的面板 = 把那份文档存到本路径 |
  | `reuse_open_panel` | 面板确实属于本文档，直接接手 |
  | `open_save_as` | 点了「保存为…」 |
  | `panel_opened` | 面板刚出现的**原始**字段 `name_at_open/where_at_open` —— 这是填之前的状态，`where` 常是应用上次用过的目录，不代表目标目录 |
  | `panel_filled` | **填完的读回值**：`name/where/requested/stem_ok/dir_ok`，这才是填对了的证据 |
  | `input_leaked_into_document` | 粘贴的路径没进面板、落进了文档正文（面板没拿到焦点时会发生）。已按 ⌘Z 撤销；`recovered_by_undo:false` 时要人工检查 |
  | `click_save` | 点了 `OKButton`。面板点完立刻消失，peekaboo 常回 `Click was dispatched, but final target identity validation failed`；文件确实变了的话这条 err 会被降级成 `note` 并标 `resolved_by:"file_sig"`，别被 `dispatched_unverified:true` 吓到 —— 写盘与否只看文件 |
  | `goto_failed` | 「前往文件夹」不接受这个路径（**目录不存在**最常见）。此时 `typed` 是路径框里的真实内容，`requested_dir` 是你要的目录；服务端会收掉 GoTo + 面板并返回 `ok:false`，**不会**带着 GoTo 去点「保存」 |
  | `confirm_overwrite` | 目标文件已存在时系统会再弹「…已存在。你要替换它吗？」。它是**挂在文档窗口上的 sheet**（`dialog click` 对它无效）。判据是 `verified_by:"ax_gone"` —— 替换按钮真的从 AX 里消失了；`tries` 记录每一试的回执与 `alert_gone`。`skipped:true` 表示文件没变但也没找到确认框；出现 `still_open:true` 说明**没点掉**，`ok:false`，绝不能当成功 |
- **层序：GoTo 表单 > 覆盖确认框 > 保存面板**。收面板必须先收上层，否则按钮收不到事件（实测 `leftover_panel_closed:false` 的真因就是 GoTo 还开着）。`cancelPanel` 已按这个顺序处理。
- ⚠️ **`⌘⇧G` 的路径框是「插入」不是「替换」**：框里预填了当前目录，直接 `paste` 会把两条路径拼起来（实测粘出 `/tmp/a/x.txt/tmp/a/`），然后 Return 报「找不到文件夹」、GoTo 留在原地。自写脚本务必 `⌘A` → `paste` → 读回核对 → `Return`。
- **点 AX 元素必须给该元素所属窗口的 snapshot + `--window-id`**。少 `--window-id` 会回 `final target identity validation failed`（soft）而事件根本没派发；snapshot 与 `--window-id` 不匹配则直接 `VALIDATION_ERROR`。参数正确时点掉确认框约 570ms，加 `--foreground` 反而要 5.9s。
- **面板被同应用其它窗口压住时后台点击会被拒**（`Point (757,591) is occluded ... resolved an element in a different window of the same app`）。服务端会自动升级成「顶到前台 + 前台点击」，`click_save.escalated_foreground` 记录这次升级。自己写脚本时记住：这种情况不能直接判失败。
- ⚠️ **粘贴路径会弄坏文档（实测事故）**：面板没拿到焦点时 `⌘⇧G` 不生效，随后的 `paste` 直接落进文档正文，TextEdit 再自动保存 —— 一次调试把 98 字节的文件写成了 167 字节的垃圾。所以：开面板前先确认面板归属，粘贴后核对 name 字段读回值，出现 `input_leaked_into_document` 就地放弃、不要继续点「保存」。
- **唯一成功判据是文件 mtime/size 变化**，不是命令退出码，也不是标题变了。
- **`file_sig` 不等于「应用自己保存了」**：`strategy_used:"direct"` 时是服务端替你写盘，应用内缓冲区与磁盘不一致（返回值里有 `note` 明说）。要「应用也同步」，必须看 `strategy_used` 是 `applescript` / `menu` / `panel` / `foreground`。
- **`skipped` 的路线不会被记功**：服务端会重新取基线（应用自动保存造成的改动不算任何路线的成绩）。看到 `skipped:true` 就别当成它成功了。
- 整条链失败时若还有保存面板开着，服务端会撤掉它并在返回里给 `leftover_panel_closed` —— 模态 sheet 会静默吃掉后续所有按键，不能留。撤的顺序是 GoTo → 确认框 → 面板。
- **未命名文档（`has_path:false`）时 `menu` / `menu_fg` 会被跳过**（`skip_reason:"untitled_opens_panel_only"`）：菜单「保存」只会弹出面板、一个字节都不写，而模态面板会堵住后续路线（第 9 轮就是 menu 与 menu_fg 各开一个面板，最后两个面板 + 确认框叠在一起谁也点不动）。
- 没给 `path` 但 `watch` 里只有一个文件 → 自动拿它当校验目标（返回 `path_inferred`）。两者都没有只能算 `unverified`，不许报成功。
- 大批量 / 应用没有保存按钮：`strategy:"direct"` + `content` 直接写盘。写完**别让应用再保存**，否则它用旧缓冲覆盖。
- 用 `set_value` 改过文本框再 `cmd+s` 常是空操作（直写 AX 不标脏）。两种解法：`set_value` 加 `mark_dirty:true`（写完按一次方向键走真实编辑流程），或改用 `press cmd+a` + `paste`。
- 事后确认内容用 `assert`：`file_exists("/tmp/a.txt")`、`file_contains("/tmp/a.txt","片段")`、`file_changed("/tmp/a.txt")`。
- **`on_screen:false` 不等于不能操作**：`ax_window:true` + `is_key:true` 就够（应用在别的 Space 或被遮挡时整个应用的所有窗口都会报 false，实测保存面板照样能填完落盘）。只是这时 `annotate`/截图会是空白 —— 需要看图就先把窗口顶到前台。真正不可用的是 `ax_window:false` 的占位条目。
- 降级耗时预警：自动化权限被拒（`-10004/-1743`）时 applescript 立刻失败并拉黑该应用，之后整条链会走到前台路线。**未命名 + 未授权自动化**是最慢的组合（约 9–13s：applescript 试错 → panel 抢焦点开面板 → 填路径 → 点保存）；**已命名文档**退到菜单/⌘S，通常 0.2–4s。这种情形下 `strategy:"direct"` + content 反而最快，但代价是应用缓冲与磁盘不一致。

## 7. menu：菜单栏是前台应用的资源

- 分隔符是 **` > `**（`文件 > 保存`）。写 `文件/保存` 会被归一化，别指望别的写法。
- 未给 `path` 时候选只有 `文件 > 保存`、`文件 > 存储`、`File > Save`。**不要**指 `存储为 / 另存为` —— 会弹模态面板把任务卡死。
- 目标应用不在前台时 `menu` 路线会被跳过（`skipped:true, skip_reason:"not_frontmost"`），这是故意的：强行派发 = 假成功。
- 成功判定同样分级：`watch` 变了 → `file_changed`；AX 变了 → `ax_changed`；都没有 → `unverified`。此时想加 `foreground:true` 重试，先掂量：它会抢焦点，而且重试可能把同一个动作执行两遍。

## 8. 弹窗：先看 `blocking_dialog`

- `observe` / `act` 都会检测模态面板并返回 `blocking_dialog.{buttons, typical_buttons}`。
- `act` 执行前若发现面板挡路、而这批 ops 不是点面板按钮 → 直接 `blocked:true, needs_confirmation:true`，一步都不执行（键鼠全会落到对话框上）。
- 真想处理它：把「点那个按钮」放 `ops[0]`，服务端会放行。
- 保存类弹窗（覆盖/替换/仍要保存）优先用 `save` 的 `direct` 策略绕开，别在弹窗上做键盘博弈。

## 9. 稀疏 AX 应用与能力边界（v2.8.0 起有 `app_profile`）

`act` / `observe` 的返回值里带 `app_profile`，它回答一件事：**这台应用的 AX 能不能信**。

| app_profile | 含义 | 该怎么操作 |
|---|---|---|
| `ax:"rich"` | AppKit 类应用，元素与动作都可靠 | 正常用 `elem_*` 点击 |
| `ax:"sparse"` + `ax_unreliable:true` | Qt / 自绘 / Electron：控件「登记」了但 `AXPress` 常常回成功、界面纹丝不动 | **改用 `at:{x,y}` 坐标点击**，并用画面/文本/窗口标题复核 |

- 典型踩坑：WPS(Qt) 首页的「+ 新建」、最近文档列表 —— 点击回 `ok:true`、AX 无变化、界面无反应。旧版没有画像，模型会一路当成成功，直到最后导出时才崩。
- `actionable_total:0` 时元素列表退化成「带 label 但 interactive:false」的兜底清单，只能坐标点击。加 `ocr:true` 拿屏幕文字位置。
- **带 AXPress 的元素**：窗口被完全遮挡、甚至不在当前 Space，后台也能点（实测 Finder 视图切换零焦点变化）。
- **坐标 / 合成点击**：要求窗口真实在屏上，否则系统拒绝（`needs_visible_window`）。出路只有两条 —— 改用带 AXPress 的元素，或让窗口可见（会 `degraded`）。
- 部分客户端（Antigravity 自己就是）会把 image content 落盘成 `media_0.jpg`，模型只看到文件链接而非像素。这时以 `elements` 的 `label`/`bounds` 为准，或按 `image.path` 自行读文件。不需要图就传 `inline_image:false`，省一次十几 KB 传输。

### 瞬时态：paste 为什么默认不切前台

Finder 行内重命名、表格单元格编辑、搜索框输入 —— 这些状态的命是挂在**焦点**上的。任何「切前台重放」都会先把焦点抢走，应用会把编辑态提交或取消，第二段粘贴就落到别处（Finder 里会变成「键入选择」，看起来像多选了一个文件）。

所以 v2.8.0 起 `paste` **默认只投后台，不自动换路**。失败时返回 `auto_fallback_blocked:"paste_foreground_requires_opt_in"` + hint，而不是替你抢焦点。确实需要时显式加 `allow_foreground:true`；写「名字/标题」这类字段优先用 `set_value`（直写 AX value，不碰焦点）。

## 10. 风险与预演（5 级高危动作安全分类标准）

参考 `google-gemini/computer-use-preview` 安全确认规范，`cua-turbo`（v2.9.0+）内置 **5 级高危分类拦截**，`cua-driver` 侧亦必须严格遵守同等护栏：

| 分类 (`risk_category`) | 级别 (`risk_level`) | 典型触发词 / 场景 | 处理策略 |
| :--- | :--- | :--- | :--- |
| **`captcha_antibot`** | **`hard_block`** | 验证码、人机验证、滑块验证、reCAPTCHA / hCaptcha / Turnstile | **硬拦截**：即便传 `allow_risky:true` 也绝不放行，必须暂停交由用户手动完成。 |
| **`financial_payment`** | `confirm` | 付款、支付、立即购买、确认下单、转账、充值、订阅、checkout | 拦截并返回 `needs_confirmation:true`，须用户明确确认后才可用 `allow_risky:true` 放行。 |
| **`irreversible_destructive`** | `confirm` | 永久删除、删除、清空、格式化、抹掉、卸载、注销、恢复出厂 | 同上：先向用户说明影响范围并确认。 |
| **`external_communication`** | `confirm` | 发送、群发、发布、提交、邮寄、转发、send / publish / submit | 同上：对外发出前先给用户预览内容并确认。 |
| **`auth_credentials`** | `confirm` | 登录、授权、密码、2FA / OTP、允许访问、sign in / authorize | 同上：涉及账号鉴权或凭据时由用户确认或接管。 |

- `dry_run:true` 只解析参数与风险分类（返回 `risk.{category, level, target, hit}`）、不执行 —— 大批量提交前先演一遍。
- `max_ms` 给整次调用设上限（步间检查），避免一次调用挂死。长任务建议 15000–30000。

## 11. 反模式清单（每条都是真踩过的坑）

- ❌ 拿 `windows` 里 `ax_window:false` 的 id 去 `observe` → 永远失败。
- ❌ 变更后还用旧 `snapshot` / 旧 `elem_*` 硬点 → stale，或被解析到别的控件。
- ❌ 把 `exit_code_only` 当成功对外汇报。
- ❌ 保存后不验证就宣布完成 —— 必须 `files[].changed:true` 或文件内容断言。
- ❌ 用 `menu` 点「另存为 / 存储为」→ 弹模态面板。
- ❌ 失败就不停重试同一份参数。先读 `error_kind` / `hint` / `routes_tried`，再决定换路还是换工具。
- ❌ `press` 给多键数组给 Qt/WPS → 第一个键没回执就整串中止。用 `paste`。
- ❌ 中文/多行文本用 `type` → 触发输入法候选窗。用 `paste`（服务端会临时接管剪贴板并恢复）。
- ❌ 每步都 `observe_after:true` 看画面 —— 默认 `final` 已经够用，别白付截图 + OCR。
- ❌ 复用「已经开着的保存面板」而不核对它属于谁 —— 上一轮失败留下的面板会让这一轮把**别的文档**存到你的路径。服务端已经会先取消外来面板，但你自己别绕过 `save` 去手点面板。
- ❌ 面板还没拿到焦点就 `paste` 路径 —— 会粘进文档正文，再被自动保存，直接改坏用户文件。
- ❌ 在**瞬时态**（行内重命名、单元格编辑、搜索框）里用 `paste` 并让它切前台 → 焦点被抢，编辑态被提交/取消，文字落到别处。默认已不自动切前台；别自己加 `allow_foreground:true` 去"救"它，先 `observe` 看焦点在哪。
- ❌ `app_profile.ax_unreliable:true` 时还反复点同一个 `elem_*` —— Qt 应用的 AXPress 是空壳，点十次也不会动。改坐标。
- ❌ 成功路径里只要看到一条 `err` 就宣布失败 —— 先看 `resolved_by` / `ok` / 文件是否真变了。同理，`ok:false + skipped:true` 往往是「不必做」而不是「做砸了」。

## 12. 维护

改完 schema 描述后**重新生成**文档快照（否则模型看到的是旧文案）：

```
/Users/hope/.local/bin/node ~/.gemini/config/cua-turbo/server-v2.mjs --dump-schemas
```

排查保存路线为什么没按预期走（只读）：

```
node ~/.gemini/config/cua-turbo/server-v2.mjs --diag-sandbox TextEdit
```

回归测试（都在 `~/.gemini/config/cua-turbo/tests/`，改完必须全绿）：

```
node tests/mcp-smoke.mjs      # 三工具 + 图像 content
node tests/act-light.mjs      # final 快照 / 元素精简 / 快照复用（需 Finder 前台且有文件的窗口）
node tests/save-panel.mjs     # 保存面板全链：落盘 + 内容逐字节 + 无 .rtf 旁支 + 沙盒预判跳过
node tests/overwrite.mjs      # 覆盖已存在文件：替换确认框必须被点掉（verified_by=ax_gone），旧文件内容必须真的变
node tests/round9-replay.mjs  # 第 9 轮原题：未命名文档 → 覆盖旧文件 → 另存到带空格的路径
node tests/no-leftover.mjs    # 失败也要干净：目录不存在 → goto_failed + 不留模态面板
node tests/lint-waits.mjs     # 等待纪律：不许出现没有判据也没有说明的裸 sleepSync（基线 0）
node server-v2.mjs --selftest # 证据分级 14 条：L3/L2 认、L0/L1 降级、只读放行
node tests/evidence-live.mjs  # 实机：没证据时 verified 必须为 false，且必须给 hint
```

## 13. 等待纪律（v2.7.0）

UI 侧只允许两种等待：

- `until(谓词, {timeout, interval})` —— 等到某个可观测状态成立，返回 `{settled, waited_ms, tries}`。
- `waitFileChange()` —— 等到文件系统真的变了。

裸 `sleepSync` 只留给「确实没有可观测判据」的地方（动画、采样间隔、⌘A 这种不改变 value 的操作），
**且必须在上一行写清为什么没有判据**。`tests/lint-waits.mjs` 会把违规列出来，基线是 0。

为什么这么严：前十轮里二十多处裸 sleep 全是「猜多久」——猜短了状态没到（假失败+重试），
猜长了白等（一次 act 三十秒），猜对了也照样慢。而每次修 bug 的收尾动作都是「再猜一个新的数字」。
不设门禁，这个约定一定会在下一次改版里烂回去。

机器上常驻的其它应用（Antigravity / ego lite / WorkBuddy）会抢焦点，`cmd+n` 可能打给别人 ——
两个测试都做了「置前 → cmd+n → 没新窗口就重试」，别因为一次没建出窗口就以为工具坏了。

MCP 配置或 `server-v2.mjs` 代码改动后必须**完全退出并重启 Antigravity**（MCP 随进程启动加载，热改不生效）。
