#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
RUNTIME_ROOT=${APP_DATA_HOME:-"$ROOT/runtime"}
RUN_ROOT="$RUNTIME_ROOT/run"
LOG_ROOT="$RUNTIME_ROOT/logs"
mkdir -p "$RUN_ROOT" "$LOG_ROOT" "$RUNTIME_ROOT/data" "$RUNTIME_ROOT/storage"

if [ -x "$ROOT/.runtime/node/bin/node" ]; then
  NODE_BIN="$ROOT/.runtime/node/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN=$(command -v node)
else
  printf '%s\n' 'Node.js 24 未找到，请先运行 ./scripts/install.sh' >&2
  exit 1
fi

NODE_MAJOR=$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
if [ "$NODE_MAJOR" != "24" ]; then
  printf '%s\n' "需要 Node.js 24，当前为 ${NODE_MAJOR:-unknown}。请运行 ./scripts/install.sh。" >&2
  exit 1
fi

PID_FILE="$RUN_ROOT/server.pid"
PORT_FILE="$RUN_ROOT/server.port"
ENTRY="$ROOT/server/index.js"

is_owned_process() {
  pid=$1
  case "$(uname -s)" in
    Linux*)
      [ -r "/proc/$pid/cmdline" ] || return 1
      command_line=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
      case "$command_line" in *"$ENTRY"*) return 0 ;; esac
      ;;
    Darwin*)
      command_line=$(ps -p "$pid" -o command= 2>/dev/null || true)
      case "$command_line" in *"$ENTRY"*) return 0 ;; esac
      ;;
  esac
  return 1
}

if [ -f "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && is_owned_process "$PID"; then
    PORT=$(cat "$PORT_FILE" 2>/dev/null || printf '%s' "${MUGUANG_PORT:-8787}")
    printf 'Muguang Studio 已运行：PID %s，http://127.0.0.1:%s\n' "$PID" "$PORT"
    if [ "${MUGUANG_NO_BROWSER:-0}" != 1 ]; then
      if command -v xdg-open >/dev/null 2>&1; then xdg-open "http://127.0.0.1:$PORT/" >/dev/null 2>&1 || true;
      elif command -v open >/dev/null 2>&1; then open "http://127.0.0.1:$PORT/" >/dev/null 2>&1 || true; fi
    fi
    exit 0
  fi
  rm -f "$PID_FILE"
fi

PORT=${MUGUANG_PORT:-${APP_PORT:-8787}}
case "$PORT" in *[!0-9]*|'') PORT=8787 ;; esac
export APP_HOST=127.0.0.1 APP_PORT="$PORT" APP_DATA_HOME="$RUNTIME_ROOT"
export DATA_DIR="${DATA_DIR:-$RUNTIME_ROOT/data}" STORAGE_DIR="${STORAGE_DIR:-$RUNTIME_ROOT/storage}"
export SEED_DEMO="${SEED_DEMO:-0}"
printf '%s\n' "$PORT" > "$PORT_FILE"
nohup "$NODE_BIN" "$ROOT/server/index.js" >> "$LOG_ROOT/server.log" 2>&1 < /dev/null &
PID=$!
printf '%s\n' "$PID" > "$PID_FILE"

healthy=0
for _ in $(seq 1 30); do
  if "$NODE_BIN" -e "fetch('http://127.0.0.1:'+process.env.APP_PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then healthy=1; break; fi
  sleep 1
done
if [ "$healthy" -ne 1 ]; then
  printf '%s\n' '后端健康检查失败，请查看 runtime/logs/server.log' >&2
  exit 1
fi
printf 'Muguang Studio 已启动：PID %s，http://127.0.0.1:%s\n' "$PID" "$PORT"
if [ "${MUGUANG_NO_BROWSER:-0}" != 1 ]; then
  if command -v xdg-open >/dev/null 2>&1; then xdg-open "http://127.0.0.1:$PORT/" >/dev/null 2>&1 || true;
  elif command -v open >/dev/null 2>&1; then open "http://127.0.0.1:$PORT/" >/dev/null 2>&1 || true; fi
fi
