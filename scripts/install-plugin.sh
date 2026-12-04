#!/usr/bin/env bash
# 一键将 antigravity-computer-use 打包安装为 Antigravity 原生插件
# 用法：
#   bash scripts/install-plugin.sh --dry-run   # 仅预览，不写入 ~/.gemini/config
#   bash scripts/install-plugin.sh             # 安装到 ~/.gemini/config/plugins/antigravity-computer-use

set -euo pipefail

DRY_RUN=0
TARGET_DIR="${HOME}/.gemini/config/plugins/antigravity-computer-use"

for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
    --target=*)
      TARGET_DIR="${arg#*=}"
      ;;
    -h|--help)
      echo "用法: bash scripts/install-plugin.sh [--dry-run] [--target=<dir>]"
      exit 0
      ;;
    *)
      echo "未知参数: $arg" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PLUGIN_SRC="${REPO_ROOT}/plugin/antigravity-computer-use"
TURBO_SRC="${REPO_ROOT}/cua-turbo"
SKILL_SRC="${REPO_ROOT}/skills/macos-computer-use/SKILL.md"

# 自动探测 node 与 cua-driver 可执行路径
NODE_BIN="${HOME}/.local/bin/node"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node || echo "/usr/local/bin/node")"
fi

CUA_DRIVER_BIN="${HOME}/.local/bin/cua-driver"
if [[ ! -x "$CUA_DRIVER_BIN" ]]; then
  CUA_DRIVER_BIN="$(command -v cua-driver || echo "${HOME}/.local/bin/cua-driver")"
fi

RENDERED_MCP="$(sed \
  -e "s|__NODE_BIN__|${NODE_BIN}|g" \
  -e "s|__PLUGIN_DIR__|${TARGET_DIR}|g" \
  -e "s|__CUA_DRIVER_BIN__|${CUA_DRIVER_BIN}|g" \
  "${PLUGIN_SRC}/mcp_config.json")"

echo "📦 Antigravity Computer Use Plugin Installer"
echo "   Repo Root     : ${REPO_ROOT}"
echo "   Target Plugin : ${TARGET_DIR}"
echo "   Node Binary   : ${NODE_BIN}"
echo "   cua-driver    : ${CUA_DRIVER_BIN}"
echo ""

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "🧪 [DRY-RUN] 未写入任何文件。将生成的 mcp_config.json 如下："
  echo "${RENDERED_MCP}"
  echo ""
  echo "✅ Dry-run 检查通过。"
  exit 0
fi

# 检查冲突提示
USER_MCP="${HOME}/.gemini/config/mcp_config.json"
if [[ -f "$USER_MCP" ]] && grep -qE '"cua-driver"|"cua-turbo"' "$USER_MCP"; then
  echo "⚠️  检测到 ${USER_MCP} 中已存在 cua-driver 或 cua-turbo 配置。"
  echo "    为避免全局 MCP 名称冲突，安装后建议移除全局 mcp_config.json 中的重复项。"
fi

mkdir -p "${TARGET_DIR}"
cp -R "${PLUGIN_SRC}/." "${TARGET_DIR}/"
mkdir -p "${TARGET_DIR}/skills/macos-computer-use"
cp "${SKILL_SRC}" "${TARGET_DIR}/skills/macos-computer-use/SKILL.md"
rm -rf "${TARGET_DIR}/cua-turbo"
cp -R "${TURBO_SRC}" "${TARGET_DIR}/cua-turbo"
printf "%s\n" "${RENDERED_MCP}" > "${TARGET_DIR}/mcp_config.json"

echo "✅ 插件已安装到: ${TARGET_DIR}"
echo "   请完全退出并重启 Antigravity 以加载 MCP 服务与插件规则。"
