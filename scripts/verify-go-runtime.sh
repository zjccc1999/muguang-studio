#!/usr/bin/env bash
# Repeatable QA verification for the Muguang Studio Go edition (embedded backend) 1.0.0.
# Runs in WSL/Linux bash. ASCII output, no third-party test framework.
# Optional: MUGUANG_VERIFY_ONLINE=1 also runs "check-update --json" against
# GitHub (may need MUGUANG_GITHUB_TOKEN / GITHUB_TOKEN / GH_TOKEN or gh auth;
# token values are never read or printed by this script).
set -euo pipefail

PASS_COUNT=0
FAIL_COUNT=0
SKIP_COUNT=0
FAILURES=()
TMP_DIR=""

cleanup() {
  if [[ -n "${TMP_DIR:-}" && -e "$TMP_DIR" ]]; then
    rm -rf -- "$TMP_DIR" || true
  fi
  TMP_DIR=""
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

pass() { PASS_COUNT=$((PASS_COUNT + 1)); printf '[PASS] %s\n' "$*"; }
fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  FAILURES+=("$*")
  printf '[FAIL] %s\n' "$*"
}
skip() { SKIP_COUNT=$((SKIP_COUNT + 1)); printf '[SKIP] %s\n' "$*"; }
info() { printf '[INFO] %s\n' "$*"; }
section() { printf '\n== %s ==\n' "$*"; }

print_indented() {
  local text="${1:-}"
  if [[ -z "$text" ]]; then
    return 0
  fi
  local line
  while IFS= read -r line; do
    printf '    %s\n' "$line"
  done <<< "$text"
}

print_summary() {
  printf '\n==== SUMMARY (Linux/WSL bash) ====\n'
  printf 'PASS=%d FAIL=%d SKIP=%d\n' "$PASS_COUNT" "$FAIL_COUNT" "$SKIP_COUNT"
  if (( ${#FAILURES[@]} > 0 )); then
    printf 'Failed checks:\n'
    local f
    for f in "${FAILURES[@]}"; do
      printf '  - %s\n' "$f"
    done
  fi
  if (( FAIL_COUNT == 0 && PASS_COUNT > 0 )); then
    printf 'RESULT: PASS\n'
  else
    printf 'RESULT: FAIL\n'
  fi
}

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." >/dev/null 2>&1 && pwd)"
cd -- "$REPO_ROOT"

printf '== Muguang Studio Go edition 1.0.0 verification (Linux/WSL bash) ==\n'
info "repo root: $REPO_ROOT"

# ---------------------------------------------------------------------------
# 1. Go toolchain
# ---------------------------------------------------------------------------
section '1. Go toolchain'
if ! command -v go >/dev/null 2>&1; then
  fail 'locate go: go not found in PATH; install Go 1.26 in this Linux/WSL environment'
  print_summary
  exit 1
fi
GO_BIN="$(command -v go)"
GOFMT_BIN="$(command -v gofmt 2>/dev/null || true)"
if [[ -z "$GOFMT_BIN" ]]; then
  GO_ROOT_DETECTED="$(go env GOROOT 2>/dev/null || true)"
  if [[ -n "$GO_ROOT_DETECTED" && -x "$GO_ROOT_DETECTED/bin/gofmt" ]]; then
    GOFMT_BIN="$GO_ROOT_DETECTED/bin/gofmt"
  fi
fi
export GOTOOLCHAIN="${GOTOOLCHAIN:-local}"
info "go: $GO_BIN (GOTOOLCHAIN=$GOTOOLCHAIN)"
info "gofmt: ${GOFMT_BIN:-<not found>}"

if GO_VERSION_OUT="$(go version 2>&1)"; then
  pass "go version: $GO_VERSION_OUT"
else
  fail "go version failed: $GO_VERSION_OUT"
  print_summary
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Source layout preflight for the repository-root Go application
# ---------------------------------------------------------------------------
section '2. Source layout preflight'
MISSING=()
for rel in go.mod go.sum assets.go webdist/placeholder.txt; do
  if [[ ! -f "$rel" ]]; then
    MISSING+=("$rel")
  fi
done
for rel in cmd/muguang internal/backend internal/version internal/updater; do
  if [[ ! -d "$rel" ]]; then
    MISSING+=("$rel/")
    continue
  fi
  if ! find "$rel" -maxdepth 1 -type f -name '*.go' ! -name '*_test.go' -print -quit | grep -q .; then
    MISSING+=("$rel/*.go")
  fi
done
for rel in webdist/skills-data webdist/dist; do
  if [[ ! -d "$rel" ]]; then
    MISSING+=("$rel/")
  fi
done
if (( ${#MISSING[@]} > 0 )); then
  fail "source layout: Go edition layout incomplete (run scripts/build-go-frontend.mjs first). Missing: ${MISSING[*]}"
  skip 'gofmt, go test, go vet, native build, smoke, cross-build: blocked by incomplete Go edition layout'
  print_summary
  exit 1
fi
pass 'source layout: go.mod, go.sum, assets.go, cmd/muguang, internal/backend, internal/version, internal/updater, webdist embed dirs present'

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/muguang-go-verify.XXXXXX")"
info "temp dir: $TMP_DIR"
mkdir -p "$TMP_DIR/native" "$TMP_DIR/cross" "$TMP_DIR/jsoncheck"

# ---------------------------------------------------------------------------
# 3. gofmt -l cmd internal (must be empty)
# ---------------------------------------------------------------------------
section '3. gofmt'
if [[ -z "$GOFMT_BIN" ]]; then
  fail 'gofmt: gofmt not found in PATH or GOROOT/bin'
else
  FMT_RC=0
  FMT_OUT="$(gofmt -l cmd internal 2>&1)" || FMT_RC=$?
  if (( FMT_RC != 0 )); then
    print_indented "$FMT_OUT"
    fail "gofmt -l cmd internal failed (exit $FMT_RC): $FMT_OUT"
  elif [[ -n "$(printf '%s' "$FMT_OUT" | tr -d '[:space:]')" ]]; then
    fail "gofmt reports unformatted files: $(printf '%s' "$FMT_OUT" | tr '\n' ' ')"
  else
    pass 'gofmt -l cmd internal: clean (empty list)'
  fi
fi

# ---------------------------------------------------------------------------
# 4. go test ./... and go vet ./...
# ---------------------------------------------------------------------------
section '4. go test ./...'
TEST_RC=0
TEST_OUT="$(go test ./... 2>&1)" || TEST_RC=$?
if [[ -n "$TEST_OUT" ]]; then
  print_indented "$TEST_OUT"
fi
if (( TEST_RC == 0 )); then
  pass 'go test ./...: exit 0'
else
  fail "go test ./... failed (exit $TEST_RC)"
fi

section '5. go vet ./...'
VET_RC=0
VET_OUT="$(go vet ./... 2>&1)" || VET_RC=$?
if [[ -n "$VET_OUT" ]]; then
  print_indented "$VET_OUT"
fi
if (( VET_RC == 0 )); then
  pass 'go vet ./...: exit 0'
else
  fail "go vet ./... failed (exit $VET_RC)"
fi

# ---------------------------------------------------------------------------
# JSON helper, compiled from stdlib only inside the temp dir (no jq/python).
# ---------------------------------------------------------------------------
mkdir -p "$TMP_DIR/jsoncheck"
printf 'module muguang-verify-jsoncheck\n\ngo 1.20\n' > "$TMP_DIR/jsoncheck/go.mod"
cat > "$TMP_DIR/jsoncheck/main.go" <<'GO'
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
)

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: jsoncheck <status|valid> <json-file>")
		os.Exit(2)
	}
	mode, path := os.Args[1], os.Args[2]
	data, err := os.ReadFile(path)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read failed: %v\n", err)
		os.Exit(2)
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		fmt.Fprintln(os.Stderr, "JSON output is empty")
		os.Exit(1)
	}
	if mode == "valid" {
		var v any
		if err := decodeOne(trimmed, &v); err != nil {
			fmt.Fprintf(os.Stderr, "invalid JSON: %v\n", err)
			os.Exit(1)
		}
		fmt.Println("valid JSON")
		return
	}
	if mode != "status" {
		fmt.Fprintln(os.Stderr, "unknown mode: "+mode)
		os.Exit(2)
	}
	var obj map[string]any
	if err := decodeOne(trimmed, &obj); err != nil {
		fmt.Fprintf(os.Stderr, "stdout is not a single JSON object: %v\n", err)
		os.Exit(1)
	}
	if obj == nil {
		fmt.Fprintln(os.Stderr, "stdout JSON is null, want object")
		os.Exit(1)
	}
	ok := true
	rawRunning, exists := obj["running"]
	if !exists {
		fmt.Fprintln(os.Stderr, "missing JSON field: running")
		ok = false
	} else if b, isBool := rawRunning.(bool); !isBool {
		fmt.Fprintf(os.Stderr, "JSON field running is not a boolean: %T\n", rawRunning)
		ok = false
	} else if b {
		fmt.Fprintln(os.Stderr, "JSON field running is true, expected false")
		ok = false
	}
	rawVersion, exists := obj["launcherVersion"]
	if !exists {
		fmt.Fprintln(os.Stderr, "missing JSON field: launcherVersion")
		ok = false
	} else if s, isString := rawVersion.(string); !isString {
		fmt.Fprintf(os.Stderr, "JSON field launcherVersion is not a string: %T\n", rawVersion)
		ok = false
	} else if s != "1.0.0" {
		fmt.Fprintf(os.Stderr, "JSON field launcherVersion=%q, expected \"1.0.0\"\n", s)
		ok = false
	}
	if !ok {
		os.Exit(1)
	}
	fmt.Println("running=false launcherVersion=1.0.0")
}

func decodeOne(data []byte, out any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(out); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		if err == nil {
			return fmt.Errorf("unexpected trailing JSON value")
		}
		return fmt.Errorf("trailing data: %v", err)
	}
	return nil
}
GO
JSONCHECK="$TMP_DIR/jsoncheck-bin"
JSONCHECK_RC=0
JSONCHECK_BUILD_OUT="$(cd "$TMP_DIR/jsoncheck" && CGO_ENABLED=0 go build -o "$JSONCHECK" . 2>&1)" || JSONCHECK_RC=$?
if (( JSONCHECK_RC != 0 )); then
  print_indented "$JSONCHECK_BUILD_OUT"
  fail "internal JSON helper build failed (exit $JSONCHECK_RC)"
fi

# ---------------------------------------------------------------------------
# 6. Native Linux build, version, isolated status --json, optional update
# ---------------------------------------------------------------------------
section '6. Native Linux build and runtime smoke'
NATIVE_GOOS="$(go env GOOS)"
NATIVE_GOARCH="$(go env GOARCH)"
NATIVE_BIN="$TMP_DIR/native/muguang-go-${NATIVE_GOOS}-${NATIVE_GOARCH}"
if [[ "$NATIVE_GOOS" == "windows" ]]; then
  NATIVE_BIN="${NATIVE_BIN}.exe"
fi
info "native target: ${NATIVE_GOOS}/${NATIVE_GOARCH}"
NATIVE_RC=0
NATIVE_BUILD_OUT="$(CGO_ENABLED=0 go build -trimpath -buildvcs=false -o "$NATIVE_BIN" ./cmd/muguang 2>&1)" || NATIVE_RC=$?
NATIVE_OK=0
if (( NATIVE_RC != 0 )); then
  print_indented "$NATIVE_BUILD_OUT"
  fail "native build ${NATIVE_GOOS}/${NATIVE_GOARCH} failed (exit $NATIVE_RC)"
elif [[ ! -s "$NATIVE_BIN" ]]; then
  fail "native build ${NATIVE_GOOS}/${NATIVE_GOARCH}: output missing or empty"
else
  NATIVE_SIZE="$(wc -c < "$NATIVE_BIN" | tr -d '[:space:]')"
  NATIVE_SUM_LINE="$(sha256sum "$NATIVE_BIN")"
  NATIVE_SUM="${NATIVE_SUM_LINE%% *}"
  pass "native build ${NATIVE_GOOS}/${NATIVE_GOARCH}: ${NATIVE_SIZE} bytes sha256=${NATIVE_SUM}"
  NATIVE_OK=1
fi

if (( NATIVE_OK == 1 )); then
  # 6a. version must contain 1.0.0 (no ldflags injected on purpose).
  VER_RC=0
  VER_OUT="$("$NATIVE_BIN" version 2>&1)" || VER_RC=$?
  if (( VER_RC == 0 )) && [[ "$VER_OUT" == *"1.0.0"* ]]; then
    pass "binary version: $(printf '%s' "$VER_OUT" | tr '\n' ' ')"
  else
    fail "binary version: exit $VER_RC; expected output containing 1.0.0; got: $(printf '%s' "$VER_OUT" | tr '\n' ' ')"
  fi

  # 6b. isolated status --json on an empty root: exit 1 + JSON assertions.
  EMPTY_ROOT="$TMP_DIR/empty-root"
  mkdir -p "$EMPTY_ROOT"
  STATUS_JSON="$TMP_DIR/status.json"
  STATUS_ERR="$TMP_DIR/status.stderr.txt"
  STATUS_RC=0
  "$NATIVE_BIN" status --json --root "$EMPTY_ROOT" >"$STATUS_JSON" 2>"$STATUS_ERR" || STATUS_RC=$?
  STATUS_TEXT="$(cat "$STATUS_JSON")"
  STATUS_ERR_TEXT="$(cat "$STATUS_ERR" 2>/dev/null || true)"
  info "status exit code: $STATUS_RC (expected 1)"
  if [[ -n "$STATUS_TEXT" ]]; then
    print_indented "$STATUS_TEXT"
  else
    info 'status stdout is empty'
  fi
  if [[ -n "$STATUS_ERR_TEXT" ]]; then
    printf '    stderr: %s\n' "$STATUS_ERR_TEXT"
  fi
  STATUS_PROBLEMS=()
  if (( STATUS_RC != 1 )); then
    STATUS_PROBLEMS+=("exit code $STATUS_RC, expected 1")
  fi
  if (( JSONCHECK_RC != 0 )); then
    STATUS_PROBLEMS+=('JSON helper unavailable')
  else
    CHK_RC=0
    CHK_OUT="$("$JSONCHECK" status "$STATUS_JSON" 2>&1)" || CHK_RC=$?
    if (( CHK_RC == 0 )); then
      info "json check: $CHK_OUT"
    else
      STATUS_PROBLEMS+=("JSON validation failed: $(printf '%s' "$CHK_OUT" | tr '\n' ' ')")
    fi
  fi
  if (( ${#STATUS_PROBLEMS[@]} == 0 )); then
    pass 'status --json --root <empty>: exit 1, running=false, launcherVersion=1.0.0, valid JSON'
  else
    STATUS_JOINED="${STATUS_PROBLEMS[0]}"
    for ((i = 1; i < ${#STATUS_PROBLEMS[@]}; i++)); do
      STATUS_JOINED="$STATUS_JOINED; ${STATUS_PROBLEMS[$i]}"
    done
    fail "status --json --root <empty>: $STATUS_JOINED"
  fi

  # 6c. Optional online check only when explicitly requested.
  if [[ "${MUGUANG_VERIFY_ONLINE:-}" == "1" ]]; then
    section '7. Optional online check-update'
    UPDATE_JSON="$TMP_DIR/check-update.json"
    UPDATE_ERR="$TMP_DIR/check-update.stderr.txt"
    UPDATE_RC=0
    "$NATIVE_BIN" check-update --json >"$UPDATE_JSON" 2>"$UPDATE_ERR" || UPDATE_RC=$?
    UPDATE_TEXT="$(cat "$UPDATE_JSON")"
    UPDATE_ERR_TEXT="$(cat "$UPDATE_ERR" 2>/dev/null || true)"
    if [[ -n "$UPDATE_TEXT" ]]; then
      print_indented "$UPDATE_TEXT"
    fi
    if [[ -n "$UPDATE_ERR_TEXT" ]]; then
      printf '    stderr: %s\n' "$UPDATE_ERR_TEXT"
    fi
    UPDATE_WHY=""
    if (( UPDATE_RC != 0 )); then
      UPDATE_WHY="exit $UPDATE_RC"
    elif (( JSONCHECK_RC != 0 )); then
      UPDATE_WHY='JSON helper unavailable'
    else
      UPD_CHK_RC=0
      UPD_CHK_OUT="$("$JSONCHECK" valid "$UPDATE_JSON" 2>&1)" || UPD_CHK_RC=$?
      if (( UPD_CHK_RC != 0 )); then
        UPDATE_WHY="stdout invalid JSON: $(printf '%s' "$UPD_CHK_OUT" | tr '\n' ' ')"
      fi
    fi
    if [[ -z "$UPDATE_WHY" ]]; then
      pass 'check-update --json: exit 0, valid JSON'
    else
      fail "check-update --json: $UPDATE_WHY"
    fi
  else
    skip 'check-update --json (online): set MUGUANG_VERIFY_ONLINE=1 to query GitHub Releases (may need GH_TOKEN/GITHUB_TOKEN/MUGUANG_GITHUB_TOKEN or gh auth; token values are never printed)'
  fi
else
  skip 'binary version, status smoke, online check-update: native build failed'
fi

# ---------------------------------------------------------------------------
# 8. Cross-compile six release targets (CGO_ENABLED=0), keep in mktemp only
# ---------------------------------------------------------------------------
section '8. Cross-compile matrix (CGO_ENABLED=0)'
TARGETS=(
  'windows amd64 .exe'
  'windows arm64 .exe'
  'linux amd64'
  'linux arm64'
  'darwin amd64'
  'darwin arm64'
)
CROSS_OK=0
CROSS_TOTAL=0
for spec in "${TARGETS[@]}"; do
  read -r T_OS T_ARCH T_EXT <<< "$spec"
  CROSS_TOTAL=$((CROSS_TOTAL + 1))
  OUT="$TMP_DIR/cross/muguang-go-${T_OS}-${T_ARCH}${T_EXT}"
  B_RC=0
  B_OUT="$(CGO_ENABLED=0 GOOS="$T_OS" GOARCH="$T_ARCH" go build -trimpath -buildvcs=false -o "$OUT" ./cmd/muguang 2>&1)" || B_RC=$?
  if (( B_RC != 0 )); then
    print_indented "$B_OUT"
    fail "cross build ${T_OS}/${T_ARCH} failed (exit $B_RC): $(printf '%s' "$B_OUT" | tr '\n' ' ')"
    continue
  fi
  if [[ ! -f "$OUT" || ! -s "$OUT" ]]; then
    fail "cross build ${T_OS}/${T_ARCH}: output missing or empty (${OUT##*/})"
    continue
  fi
  OUT_SIZE="$(wc -c < "$OUT" | tr -d '[:space:]')"
  OUT_SUM_LINE="$(sha256sum "$OUT")"
  OUT_SUM="${OUT_SUM_LINE%% *}"
  OUT_FILE=''
  if command -v file >/dev/null 2>&1; then
    OUT_FILE="$(file -b "$OUT" 2>/dev/null || true)"
  fi
  CROSS_OK=$((CROSS_OK + 1))
  if [[ -n "$OUT_FILE" ]]; then
    pass "build ${T_OS}/${T_ARCH}: ${OUT_SIZE} bytes sha256=${OUT_SUM} file=[${OUT_FILE}]"
  else
    pass "build ${T_OS}/${T_ARCH}: ${OUT_SIZE} bytes sha256=${OUT_SUM}"
  fi
done
BUILT_COUNT="$(find "$TMP_DIR/cross" -maxdepth 1 -type f -size +0c | wc -l | tr -d '[:space:]')"
if (( CROSS_OK == CROSS_TOTAL )) && [[ "$BUILT_COUNT" == "6" ]]; then
  pass "cross-build matrix: ${CROSS_OK}/${CROSS_TOTAL} targets built non-empty; ${BUILT_COUNT}/6 files present before cleanup"
else
  fail "cross-build matrix: ${CROSS_OK}/${CROSS_TOTAL} targets built; ${BUILT_COUNT}/6 non-empty files in temp dir"
fi

# ---------------------------------------------------------------------------
# 9. Cleanup (trap is the backstop) and summary
# ---------------------------------------------------------------------------
section '9. Cleanup'
TMP_TARGET="$TMP_DIR"
NATIVE_BIN=''
cleanup
if [[ ! -e "$TMP_TARGET" ]]; then
  pass "cleanup: removed temp dir $TMP_TARGET"
else
  fail "cleanup: temp dir still present: $TMP_TARGET"
fi

print_summary
if (( FAIL_COUNT > 0 )); then
  exit 1
fi
exit 0
