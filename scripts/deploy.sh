#!/bin/bash
# =============================================================================
# deploy.sh — WFE 生产环境构建 & 部署脚本
#
# 用法：
#   bash scripts/deploy.sh [pm2-app-name]
#
#   pm2-app-name 默认为 "wfe"
# =============================================================================

set -eu

# sh 执行时自动切换到 bash 重新运行
if [ -z "${BASH_VERSION:-}" ]; then
  exec bash "$0" "$@"
fi

# ── 配置 ─────────────────────────────────────────────────────────────────────
APP_NAME="${1:-wfe}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# ── 颜色输出 ──────────────────────────────────────────────────────────────────
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

log()  { echo -e "${GREEN}[deploy]${NC} $*"; }
warn() { echo -e "${YELLOW}[deploy]${NC} $*"; }
die()  { echo -e "${RED}[deploy] ERROR:${NC} $*" >&2; exit 1; }

cd "$ROOT_DIR"
log "工作目录：$ROOT_DIR"

# ── 前置检查 ──────────────────────────────────────────────────────────────────
command -v pnpm  >/dev/null 2>&1 || die "未找到 pnpm，请先安装"
command -v pm2   >/dev/null 2>&1 || die "未找到 pm2，请先安装：npm i -g pm2"
TSX_BIN="$ROOT_DIR/node_modules/.bin/tsx"

[ -f ".env.prod" ] || die "未找到 .env.prod，请先创建（参考 .env.example）"

# ── 安装依赖 ──────────────────────────────────────────────────────────────────
log "安装依赖..."
pnpm install --frozen-lockfile

# ── 编译 Web 前端 ─────────────────────────────────────────────────────────────
log "编译 Web 前端..."
pnpm web:build
log "Web 前端编译完成"

# ── 启动 / 重启服务 ───────────────────────────────────────────────────────────
log "使用 pm2 守护进程部署服务（应用名：$APP_NAME）..."

# 设置生产环境标识，pm2 子进程会继承
export NODE_ENV=production

# 将 .env.prod 导出到当前 shell，pm2 子进程会继承这些环境变量
# 用 grep 过滤注释/空行后逐行 export，避免 source 时 glob 展开（如 cron 表达式里的 *）
# 将 .env.prod 导出到当前 shell，pm2 子进程会继承这些环境变量
# 用 grep 过滤注释/空行后逐行 export，避免 source 时 glob 展开（如 cron 表达式里的 *）
# 用 here-doc 喂给 while（而非 < <(...) 进程替换），保证在 sh/dash 下也能运行
while IFS= read -r line; do
  [ -z "$line" ] && continue
  export "$line"
done <<EOF
$(grep -v '^[[:space:]]*#' ".env.prod" | grep -v '^[[:space:]]*$')
EOF

if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
  # 已存在：重启并重新加载环境变量
  warn "检测到已运行的实例，执行 reload..."
  pm2 reload "$APP_NAME" --update-env
else
  # 首次启动
  log "首次启动，创建 pm2 进程..."
  TSX_CLI="$ROOT_DIR/node_modules/tsx/dist/cli.cjs"
  [ -f "$TSX_CLI" ] || die "未找到本地 tsx，请先执行：pnpm install"
  pm2 start node \
    --name "$APP_NAME" \
    --time \
    -- "$TSX_CLI" src/index.ts
fi

# 保存 pm2 进程列表，确保服务器重启后自动恢复
pm2 save

log "部署完成！当前进程状态："
pm2 show "$APP_NAME"
