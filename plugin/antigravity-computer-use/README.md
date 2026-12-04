# Antigravity Computer Use Plugin

本目录为符合 **Google Antigravity 原生插件规范** 的标准插件包（包含 `plugin.json`、`mcp_config.json`、`rules/AGENTS.md` 与 `skills/macos-computer-use/SKILL.md`）。

## 一键安装（推荐）

在仓库根目录执行：

```bash
# 先预览安装路径与生成的 mcp_config.json（不改动本机任何文件）
bash scripts/install-plugin.sh --dry-run

# 正式安装到 ~/.gemini/config/plugins/antigravity-computer-use/
bash scripts/install-plugin.sh
```

> ⚠️ **避免 MCP 重名冲突**：如果你此前已在 `~/.gemini/config/mcp_config.json` 中手动配置了 `cua-driver` 或 `cua-turbo`，安装本插件后请移除全局 `mcp_config.json` 中的重复条目（或在 Customizations 页面中按需开关本插件），然后重启 Antigravity。
