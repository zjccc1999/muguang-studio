#!/usr/bin/env sh
set -eu

# Download the latest GitHub Release asset, verify SHA256, and extract it.
# This script only reads release metadata. It never writes GitHub content.
OWNER=${MUGUANG_GITHUB_OWNER:-zjccc1999}
REPO=${MUGUANG_GITHUB_REPO:-muguang-studio}
VERSION=${MUGUANG_VERSION:-latest}
DEST=${MUGUANG_INSTALL_DIR:-"$PWD/muguang-studio"}
PROXY=${MUGUANG_PROXY:-${HTTPS_PROXY:-${HTTP_PROXY:-}}}

command -v curl >/dev/null 2>&1 || { printf '%s\n' '需要 curl。' >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { printf '%s\n' '需要 tar。' >&2; exit 1; }

case "$(uname -s):$(uname -m)" in
  Linux:x86_64|Linux:amd64) ASSET_PREFIX=muguang-studio-linux-source; ARCHIVE_EXT=tar.gz ;;
  Linux:aarch64|Linux:arm64) ASSET_PREFIX=muguang-studio-linux-source; ARCHIVE_EXT=tar.gz ;;
  Darwin:arm64) ASSET_PREFIX=muguang-studio-macos-arm64-source; ARCHIVE_EXT=tar.gz ;;
  *) printf '%s\n' '此安装器支持 Linux 与 macOS Apple Silicon。Windows 请下载 windows-x64-portable.zip。' >&2; exit 2 ;;
esac

API_BASE=${MUGUANG_GITHUB_API_BASE:-https://api.github.com}
API="$API_BASE/repos/$OWNER/$REPO/releases"
if [ "$VERSION" = latest ]; then API="$API/latest"; else API="$API/tags/$VERSION"; fi
ASSET_API="$API_BASE/repos/$OWNER/$REPO/releases/assets"
headers='Accept: application/vnd.github+json'
token=${GH_TOKEN:-}
if [ -z "$token" ] && command -v gh >/dev/null 2>&1; then token=$(gh auth token 2>/dev/null || true); fi
if [ -n "$token" ]; then headers="$headers|Authorization: Bearer $token"; fi

request() {
  url=$1
  set -- -fsSL --retry 3 --connect-timeout 20
  [ -z "$PROXY" ] || set -- "$@" --proxy "$PROXY"
  old_ifs=$IFS; IFS='|'; for header in $headers; do set -- "$@" -H "$header"; done; IFS=$old_ifs
  curl "$@" "$url"
}

request_asset() {
  endpoint=$1
  output=$2
  response_headers="$output.headers"
  set -- -sS --retry 3 --connect-timeout 20 -D "$response_headers" -o "$output"
  [ -z "$PROXY" ] || set -- "$@" --proxy "$PROXY"
  set -- "$@" -H 'Accept: application/octet-stream'
  [ -z "$token" ] || set -- "$@" -H "Authorization: Bearer $token"
  status=$(curl "$@" --write-out '%{http_code}' "$endpoint") || {
    rm -f "$response_headers" "$output"
    return 1
  }
  if [ "$status" = 200 ]; then
    rm -f "$response_headers"
    return 0
  fi
  location=$(awk 'BEGIN { IGNORECASE = 1 } /^location:/ { sub(/^[^:]*:[[:space:]]*/, ""); gsub(/\r/, ""); print; exit }' "$response_headers")
  rm -f "$response_headers" "$output"
  case "$status" in
    301|302|303|307|308)
      case "$location" in https://*) ;; *) printf '%s\n' 'GitHub 资源重定向不是 HTTPS，已拒绝。' >&2; return 1 ;; esac
      set -- -fsSL --retry 3 --connect-timeout 20 --max-redirs 3
      [ -z "$PROXY" ] || set -- "$@" --proxy "$PROXY"
      curl "$@" "$location" > "$output"
      ;;
    *) printf 'GitHub release asset 下载失败，HTTP %s\n' "$status" >&2; return 1 ;;
  esac
}

extract_asset() {
  file=$1
  prefix=$2
  suffix=$3
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$prefix" "$suffix" <<'PY'
import json, sys
with open(sys.argv[1], encoding='utf-8') as handle:
    data = json.load(handle)
prefix, suffix = sys.argv[2], sys.argv[3]
for asset in data.get('assets', []):
    name = asset.get('name', '')
    if name.startswith(prefix) and name.endswith(suffix):
        print(f"{asset['id']}|{name}")
        break
PY
  elif command -v node >/dev/null 2>&1; then
    node -e 'const d=require("fs").readFileSync(process.argv[1],"utf8"); const j=JSON.parse(d); const a=(j.assets||[]).find(x=>x.name.startsWith(process.argv[2])&&x.name.endsWith(process.argv[3])); if(!a) process.exit(2); process.stdout.write(`${a.id}|${a.name}`)' "$file" "$prefix" "$suffix"
  elif command -v jq >/dev/null 2>&1; then
    jq -r --arg p "$prefix" --arg s "$suffix" '.assets[] | select(.name | startswith($p) and endswith($s)) | "\(.id)|\(.name)"' "$file" | head -n 1
  elif command -v gh >/dev/null 2>&1; then
    gh api "$API" --jq ".assets[] | select(.name | startswith(\"$prefix\") and endswith(\"$suffix\")) | [.id, .name] | join(\"|\")" | head -n 1
  else
    awk -v prefix="$prefix" -v suffix="$suffix" '
      /"id"[[:space:]]*:/ { id=$0; sub(/.*"id"[[:space:]]*:[[:space:]]*/, "", id); sub(/,.*/, "", id); gsub(/[^0-9]/, "", id) }
      /"name"[[:space:]]*:/ {
        name=$0; sub(/.*"name"[[:space:]]*:[[:space:]]*"/, "", name); sub(/".*/, "", name)
        if (id && name ~ "^" prefix && name ~ suffix "$") { print id "|" name; exit }
      }
    ' "$file"
  fi
}

TMP_DIR=${TMPDIR:-/tmp}/muguang-release-$$
mkdir -p "$TMP_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT HUP INT TERM
JSON="$TMP_DIR/release.json"
request "$API" > "$JSON"

asset_info=$(extract_asset "$JSON" "$ASSET_PREFIX" "$ARCHIVE_EXT")
sums_info=$(extract_asset "$JSON" 'SHA256SUMS' '.txt')
asset_id=${asset_info%%|*}
name=${asset_info#*|}
sums_id=${sums_info%%|*}
[ -n "$asset_id" ] && [ -n "$sums_id" ] || { printf '%s\n' 'Release 元数据中缺少平台归档或 SHA256SUMS.txt' >&2; exit 3; }

ARCHIVE="$TMP_DIR/package.$ARCHIVE_EXT"
SUMS="$TMP_DIR/SHA256SUMS.txt"
request_asset "$ASSET_API/$asset_id" "$ARCHIVE"
request_asset "$ASSET_API/$sums_id" "$SUMS"
expected=$(awk -v n="$name" '$2==n || $2==("*" n) {print $1; exit}' "$SUMS")
[ -n "$expected" ] || { printf '%s\n' "SHA256SUMS.txt 中没有 $name" >&2; exit 4; }
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$ARCHIVE" | awk '{print $1}')
else
  actual=$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')
fi
[ "$actual" = "$expected" ] || { printf '%s\n' "SHA256 校验失败：$actual != $expected" >&2; exit 5; }

mkdir -p "$DEST"
tar -xzf "$ARCHIVE" -C "$DEST" --strip-components=1
mkdir -p "$DEST/runtime/data" "$DEST/runtime/storage" "$DEST/runtime/logs" "$DEST/runtime/run"
if [ ! -f "$DEST/scripts/install.sh" ]; then
  printf '%s\n' '发行包缺少 scripts/install.sh，无法安装目标平台 native 依赖。' >&2
  exit 6
fi
sh "$DEST/scripts/install.sh"
printf '%s\n' "安装完成：$DEST"
printf '%s\n' '依赖安装完成。运行 ./scripts/start.sh。已有 .env 不会被覆盖。'
