#!/usr/bin/env sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
RUNTIME_ROOT=${APP_DATA_HOME:-"$ROOT/runtime"}
PID_FILE="$RUNTIME_ROOT/run/server.pid"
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

if [ ! -f "$PID_FILE" ]; then printf '%s\n' 'Muguang Studio 未运行'; exit 0; fi
PID=$(cat "$PID_FILE" 2>/dev/null || true)
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && is_owned_process "$PID"; then
  kill "$PID" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$PID" 2>/dev/null || break; sleep 0.25; done
  kill -9 "$PID" 2>/dev/null || true
  printf 'Muguang Studio 已停止：PID %s\n' "$PID"
else
  printf '%s\n' 'Muguang Studio 未运行'
fi
rm -f "$PID_FILE" "$RUNTIME_ROOT/run/server.port"
