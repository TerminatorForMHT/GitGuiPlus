#!/usr/bin/env bash
# 使用工作区私有 Node/npm；不改变调用者的终端配置。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) printf '%s\n' '请直接使用已安装的 Node.js 22+ 和 npm。' >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) printf '%s\n' '暂不支持此 CPU 架构。' >&2; exit 1 ;;
esac
export PATH="$ROOT/.tools/node-v22.23.5-$OS-$ARCH/bin:$PATH"
if ! command -v npm >/dev/null; then
  printf '%s\n' '请先执行 python3 scripts/setup-node.py。' >&2
  exit 1
fi
cd "$ROOT"
exec npm "$@"
