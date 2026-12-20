#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
NODE_VERSION=${MUGUANG_NODE_VERSION:-24.18.0}
RUNTIME_DIR="$ROOT/.runtime"
NODE_DIR="$RUNTIME_DIR/node"

download_file() {
  if [ -n "${MUGUANG_PROXY:-}" ]; then
    curl --proxy "$MUGUANG_PROXY" "$@"
  else
    curl "$@"
  fi
}

verify_sha256() {
  archive=$1
  checksum_file=$2
  archive_name=$3
  expected=$(awk -v name="$archive_name" '$2 == name || $2 == ("*" name) { print $1; exit }' "$checksum_file")
  [ -n "$expected" ] || { printf '%s\n' "Node.js 校验文件中找不到 $archive_name" >&2; exit 6; }
  actual=''
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$archive" 2>/dev/null | awk '{print $1}') || actual=''
  fi
  if [ -z "$actual" ] && command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$archive" 2>/dev/null | awk '{print $1}') || actual=''
  fi
  if [ -z "$actual" ]; then
    printf '%s\n' '需要 sha256sum 或 shasum -a 256 校验 Node.js 下载文件。' >&2
    exit 7
  fi
  [ "$actual" = "$expected" ] || {
    printf 'Node.js SHA256 校验失败：%s != %s\n' "$actual" "$expected" >&2
    exit 8
  }
}

if [ -n "${MUGUANG_PROXY:-}" ]; then
  export HTTP_PROXY="${HTTP_PROXY:-$MUGUANG_PROXY}"
  export HTTPS_PROXY="${HTTPS_PROXY:-$MUGUANG_PROXY}"
fi

if [ -x "$NODE_DIR/bin/node" ]; then
  NODE_BIN="$NODE_DIR/bin/node"
elif command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)" = 24 ]; then
  NODE_BIN=$(command -v node)
else
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64|Linux:amd64) NODE_OS=linux NODE_ARCH=x64 NODE_ARCHIVE_EXT=tar.xz ;;
    Linux:aarch64|Linux:arm64) NODE_OS=linux NODE_ARCH=arm64 NODE_ARCHIVE_EXT=tar.xz ;;
    Darwin:arm64) NODE_OS=darwin NODE_ARCH=arm64 NODE_ARCHIVE_EXT=tar.gz ;;
    *) printf '%s\n' '此安装包支持 Linux x64/arm64 与 macOS Apple Silicon。' >&2; exit 2 ;;
  esac
  command -v curl >/dev/null 2>&1 || { printf '%s\n' '需要 curl 才能下载 Node.js。' >&2; exit 3; }
  if [ -L "$RUNTIME_DIR" ]; then
    printf '%s\n' '.runtime 不能是符号链接。' >&2
    exit 9
  fi
  mkdir -p "$RUNTIME_DIR"
  ARCHIVE_NAME="node-v$NODE_VERSION-$NODE_OS-$NODE_ARCH.$NODE_ARCHIVE_EXT"
  ARCHIVE="$RUNTIME_DIR/$ARCHIVE_NAME"
  BASE_URL="https://nodejs.org/dist/v$NODE_VERSION"
  download_file --fail --location --retry 3 --connect-timeout 15 -o "$ARCHIVE" "$BASE_URL/$ARCHIVE_NAME"
  download_file --fail --location --retry 3 --connect-timeout 15 -o "$RUNTIME_DIR/SHASUMS256.txt" "$BASE_URL/SHASUMS256.txt"
  verify_sha256 "$ARCHIVE" "$RUNTIME_DIR/SHASUMS256.txt" "$ARCHIVE_NAME"
  rm -rf "$NODE_DIR" "$RUNTIME_DIR/node-v$NODE_VERSION-$NODE_OS-$NODE_ARCH"
  if [ "$NODE_ARCHIVE_EXT" = 'tar.gz' ]; then
    tar -xzf "$ARCHIVE" -C "$RUNTIME_DIR"
  else
    tar -xJf "$ARCHIVE" -C "$RUNTIME_DIR"
  fi
  mv "$RUNTIME_DIR/node-v$NODE_VERSION-$NODE_OS-$NODE_ARCH" "$NODE_DIR"
  rm -f "$ARCHIVE" "$RUNTIME_DIR/SHASUMS256.txt"
  NODE_BIN="$NODE_DIR/bin/node"
fi

NODE_MAJOR=$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" = 24 ] || { printf '%s\n' "需要 Node.js 24，当前为 $NODE_MAJOR" >&2; exit 4; }
cd "$ROOT"
if [ ! -f .env ] && [ -f .env.example ]; then cp .env.example .env; fi
if [ -f "$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js" ]; then
  "$NODE_BIN" "$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js" ci --omit=dev
elif command -v npm >/dev/null 2>&1; then
  npm ci --omit=dev
else
  printf '%s\n' '找不到 npm，请安装 Node.js 24 完整发行版。' >&2
  exit 5
fi
printf '%s\n' '安装完成。运行 ./scripts/start.sh，配置文件 .env 不会被覆盖。'
