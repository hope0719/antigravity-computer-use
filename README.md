# 反重力 Computer Use 能力增强（Antigravity Computer Use）

为 **Google Antigravity（谷歌反重力）** 打造的 macOS 桌面端 **Computer Use 双引擎增强方案**：将 Google AI Studio 官方推荐的 Rust 原生引擎 **`cua-driver`** 与本地实战打磨的高可靠三工具编排引擎 **`cua-turbo v2`** 结合，通过统一的协同 Skill（`macos-computer-use`）实现「**快车道提速 + 疑难杂症防翻车**」的完整闭环。

---

## 一、三代演进脉络

| 版本 | 核心方案 | 解决的问题与定位 |
| :--- | :--- | :--- |
| **v1.0** | `Peekaboo MCP` 原始直连 | 跑通 macOS 屏幕录制、辅助功能树读取与基础键鼠点击，让 Antigravity 具备桌面 GUI 控制能力。 |
| **v2.0** | **自研 `cua-turbo v2.8.0`** | 解决裸驱动的工程痛点：新增 **L0–L3 证据分级**（杜绝假成功）、**沙盒应用保存面板全链**、**Qt/国产软件稀疏 AX 画像**、`vhid-click` / `OmniParser` 视觉兜底、瞬时态防抢焦点、高危操作门禁与 9 套回归测试。 |
| **v3.0** | **官方 `cua-driver` + 本地 `cua-turbo` 双引擎协同** | 引入 Google 官方合作的 Rust 原生驱动 `cua-driver`（后台启动、`since:"latest"` 增量树 diff、后台菜单 `invoke_menu`、虚拟显示器 `agent_display`、`run_steps`/`run_script`），并与 `cua-turbo` 在 Skill 层按场景自动路由、完成底层极速调优。 |
| **v3.1（当前）** | **4 大进阶能力 + 标准 Antigravity 插件包** | 实测落地并封装：① **`agent_display` 虚拟屏隔离 + `run_script` 模板库**；② **`start_recording`/`stop_recording` 轨迹录制 + `trajectory-eval.mjs` 回归评测工具**；③ **`zoom` 两段式视觉精点 + 5 级安全分类护栏（含 CAPTCHA 硬拦截）**；④ **标准 Antigravity Plugin 插件包与一键安装脚本**。 |

---

## 二、仓库结构

```text
antigravity-computer-use/
├── README.md                              # 完整部署、调优与双引擎协同指南
├── LESSONS_LEARNED.md                     # 三代实战踩坑与经验教训总录（16 个真实大坑与解法）
├── config/
│   └── mcp_config.example.json            # Antigravity 双引擎 MCP 配置模板
├── plugin/
│   └── antigravity-computer-use/          # 标准 Antigravity 原生插件包（开箱即用，按需安装）
│       ├── plugin.json                    # 插件清单（含 displayName / suggestedPrompts）
│       ├── mcp_config.json                # 双引擎 MCP 配置模板
│       ├── rules/AGENTS.md                # 常驻双引擎路由与 5 级安全护栏规则
│       └── skills/macos-computer-use/     # 内置双引擎协同 Skill
├── scripts/
│   ├── install-plugin.sh                  # 一键插件安装脚本（支持 --dry-run 预览）
│   └── run-script-templates/              # cua-driver run_script 可复用批处理 JS 模板库
├── skills/
│   └── macos-computer-use/
│       └── SKILL.md                       # 最终版双引擎协同 Skill（直接可用）
└── cua-turbo/                             # 自研第二代高可靠 MCP 引擎（v2.9.0）
    ├── server-v2.mjs                      # 核心三工具 MCP 服务端（windows / observe / act + 5 级安全护栏）
    ├── server.mjs                         # v1 历史版本
    ├── app-routes.json                    # 应用路由配置
    ├── grid_overlay.py                    # 网格标注辅助脚本
    ├── tools/
    │   └── trajectory-eval.mjs            # cua-driver 轨迹录制解析与回归 --diff 评测工具
    └── tests/                             # 自动化回归测试与等待纪律门禁
```

> 📖 **强烈建议阅读**：三代演进中踩过的 16 个真实大坑（孤儿进程、假成功、沙盒静默丢弃、保存面板改坏正文、Qt 空壳、600ms 默认光标延迟、Electron 聚焦、全屏 Space 空转等）已完整整理在 [**`LESSONS_LEARNED.md`**](LESSONS_LEARNED.md)。

---

## 三、快速部署（macOS）

### 1. 安装官方 `cua-driver`（Rust 原生引擎）

```bash
# 安装最新 Rust 版 Cua Driver（不修改其他编辑器配置）
/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)" -- --no-connect --no-test

# 授权 macOS「辅助功能」与「录屏与系统录音」权限
~/.local/bin/cua-driver permissions grant

# 可选：关闭默认匿名遥测
~/.local/bin/cua-driver telemetry disable
```

### 2. 部署本地 `cua-turbo` 与双引擎 Skill

```bash
# 安装 cua-turbo 底层依赖 Peekaboo
brew install openclaw/tap/peekaboo

# 复制 cua-turbo 到 Antigravity 配置目录
cp -R cua-turbo ~/.gemini/config/cua-turbo

# 安装双引擎协同 Skill
mkdir -p ~/.gemini/config/skills/macos-computer-use
cp skills/macos-computer-use/SKILL.md ~/.gemini/config/skills/macos-computer-use/SKILL.md
```

### 3. 写入 Antigravity 全局 MCP 配置

参考 [`config/mcp_config.example.json`](config/mcp_config.example.json)，将 `cua-driver` 与 `cua-turbo` 合并写入 `~/.gemini/config/mcp_config.json`（注意把 `<YOUR_USER>` 替换为你的用户名），**完全退出并重启 Antigravity** 生效：

```json
{
  "mcpServers": {
    "cua-turbo": {
      "command": "/Users/<YOUR_USER>/.local/bin/node",
      "args": [
        "/Users/<YOUR_USER>/.gemini/config/cua-turbo/server-v2.mjs"
      ]
    },
    "cua-driver": {
      "command": "/Users/<YOUR_USER>/.local/bin/cua-driver",
      "args": [
        "mcp"
      ],
      "env": {
        "CUA_DRIVER_FAST_PATH": "on"
      }
    }
  }
}
```

### 4. 关键极速调优（强烈推荐）

`cua-driver` 默认的 `cursor.motion.timing="steady"` 会给每次光标移动强行加入 **600ms 动画延迟**。首次连接后可通过 `set_config` 持久化关闭动画拖延并开启快速路径：

- `cursor.motion.timing`: `"native"`
- `cursor.float` / `cursor.halo` / `cursor.rotate`: `"off"`
- `fast_path`: `"on"`（已通过上方 `CUA_DRIVER_FAST_PATH=on` 持久化）
- `max_image_dimension`: `1280`

### 5. 可选：以标准 Antigravity 插件一键安装（开箱即用）

如果你想把双引擎 MCP + Skill + 常驻规则作为一个独立插件统一开关，直接运行内置安装脚本（支持先 `--dry-run` 预览，不修改本机配置）：

```bash
# 预览目标路径与生成的 mcp_config.json（不改动本机文件）
bash scripts/install-plugin.sh --dry-run

# 正式安装到 ~/.gemini/config/plugins/antigravity-computer-use
bash scripts/install-plugin.sh
```

> 提示：若本机已按上文手动配置了全局 `~/.gemini/config/mcp_config.json`，可暂不安装插件，或安装后移除全局配置中的重复 `cua-driver` / `cua-turbo` 条目以避免重名冲突。

---

## 四、双引擎分工路由

详细规则见 [`skills/macos-computer-use/SKILL.md`](skills/macos-computer-use/SKILL.md)：

| 任务场景 | 首选引擎 | 核心优势 |
| :--- | :--- | :--- |
| 后台启动 App、查进程与窗口 | **`cua-driver`** | `launch_app` 原生后台启动，`list_windows` 毫秒级返回 |
| 原生 App / Electron 多步交互 | **`cua-driver`** | `since:"latest"` 增量 diff + `run_steps` / `run_script` 单次调用跑完多步 |
| 彻底不打扰用户当前屏幕 | **`cua-driver`** | `agent_display` 虚拟显示器隔离操作 |
| 后台触发原生菜单栏 | **`cua-driver`** | `invoke_menu` 支持 App 处于后台/`off-screen` 时直接调用 |
| 沙盒应用保存 / 另存为 / 覆盖确认 | **`cua-turbo`** | 沙盒预判、防 `.txt.rtf` 静默改名、覆盖确认 `ax_gone` + `file_sig` 文件落盘硬验证 |
| WPS / 微信 / 飞书 / 剪映等 Qt/自绘软件 | **`cua-turbo` + 协同** | `app_profile` 画像 + `vhid-click` / `OmniParser` 视觉兜底 |
| 行内重命名 / 单元格编辑等瞬时态 | **`cua-turbo`** | `paste` 默认不自动切前台，避免抢焦点打断编辑态 |
| 删除 / 发送 / 支付等高危操作 | **`cua-turbo`** | `allow_risky:false` 门禁 + `dry_run:true` 预演 |

---

## 五、本地回归测试（`cua-turbo`）

修改 `cua-turbo/server-v2.mjs` 后可运行内置回归套件验证：

```bash
cd cua-turbo
node server-v2.mjs --selftest             # L0-L3 证据分级 + 5 级安全分类 30 条自检
node tests/lint-waits.mjs                 # 等待纪律门禁（禁止无说明的裸 sleep）
node tests/trajectory-eval.mjs            # 轨迹解析与回归对比单元测试
node tools/trajectory-eval.mjs <rec_dir>  # 分析 cua-driver 录制轨迹并输出每步耗时/报错/AX 变化
node tools/trajectory-eval.mjs --diff <base_dir> <cand_dir>  # 两次录制回归对比
node tests/mcp-smoke.mjs                  # 三工具冒烟测试
node tests/save-panel.mjs                 # 沙盒保存面板全链测试
node tests/overwrite.mjs                  # 覆盖确认框与文件内容校验
node tests/no-leftover.mjs                # 失败清场测试（不留残留模态面板）
```
