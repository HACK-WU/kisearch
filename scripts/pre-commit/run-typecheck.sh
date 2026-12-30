#!/usr/bin/env bash
set -euo pipefail

pkg="${1:-}"
if [ "$pkg" != "ki-client" ] && [ "$pkg" != "web" ]; then
  echo "用法: run-typecheck.sh <ki-client|web> [files...]" >&2
  exit 2
fi

root="$(git rev-parse --show-toplevel)"
cd "$root"

# pre-commit 会在匹配 files 前剔除已删除文件：无文件参数（纯删除/纯非匹配后缀）时查暂存区决定是否补跑
if [ "$#" -le 1 ]; then
  changed="$(git diff --cached --no-renames --name-only --diff-filter=ACMRD -- "$pkg/")"
  if ! printf '%s\n' "$changed" | grep -Eq "^${pkg}/.*\.(ts|tsx|mts|cts|json)$"; then
    exit 0
  fi
fi

export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  dirs="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null || true)"
  sorted="$(printf '%s\n' "$dirs" | { sort -Vr 2>/dev/null || sort -r; } 2>/dev/null || true)"
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    if [ -x "$dir/node" ] && [ -x "$dir/npm" ]; then
      export PATH="$dir:$PATH"
      break
    fi
  done <<< "$sorted"
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "❌ 未找到 node 或 npm，请确认已安装 Node.js（或在交互终端中执行 git commit）。" >&2
  exit 1
fi

cd "$root/$pkg"

if [ ! -d node_modules ]; then
  echo "❌ $pkg/node_modules 不存在，请先在 $pkg 目录执行 npm install。" >&2
  exit 1
fi

echo "[$pkg] 执行类型检查 (npm run typecheck)..."
npm run typecheck --silent
