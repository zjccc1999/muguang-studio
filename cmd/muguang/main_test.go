package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/zjccc1999/muguang-studio/internal/updater"
	"github.com/zjccc1999/muguang-studio/internal/version"
)

// newerReleaseVersion outranks any plausible current version so the update fixture stays "available".
const newerReleaseVersion = "9.9.9"

func invoke(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func TestVersion(t *testing.T) {
	for _, args := range [][]string{{"version"}, {"--version"}, {"-version"}} {
		t.Run(strings.Join(args, "_"), func(t *testing.T) {
			code, stdout, stderr := invoke(args...)
			if code != 0 {
				t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
			}
			want := "Muguang Studio Go " + version.Version + "\n"
			if stdout != want {
				t.Errorf("stdout = %q, want %q", stdout, want)
			}
			if stderr != "" {
				t.Errorf("stderr = %q, want empty", stderr)
			}
		})
	}
}

func TestHelp(t *testing.T) {
	for _, args := range [][]string{{"help"}, {"--help"}, {"-h"}} {
		t.Run(strings.Join(args, "_"), func(t *testing.T) {
			code, stdout, stderr := invoke(args...)
			if code != 0 {
				t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
			}
			if stderr != "" {
				t.Errorf("stderr = %q, want empty", stderr)
			}
			for _, want := range []string{
				"Usage:",
				"start",
				"stop",
				"status",
				"version",
				"check-update",
				"Portable install",
				"内嵌",
				"无需 Node",
				"MUGUANG_NO_BROWSER",
				"MUGUANG_GITHUB_TOKEN",
				"MUGUANG_UPDATE_REPO",
				"MUGUANG_GITHUB_API",
				"MUGUANG_TRAY",
				"MUGUANG_NO_TRAY",
				"--tray",
				"--no-tray",
				"系统托盘",
				"独立应用窗口",
				"does not download or replace",
			} {
				if !strings.Contains(stdout, want) {
					t.Errorf("help output does not mention %q", want)
				}
			}
		})
	}
}

func TestUsageErrors(t *testing.T) {
	tests := []struct {
		name string
		args []string
		want string
	}{
		{name: "unknown command", args: []string{"explode"}, want: "unknown command"},
		{name: "unknown option", args: []string{"--explode"}, want: "unknown option"},
		{name: "version positional", args: []string{"version", "extra"}, want: "unexpected argument"},
		{name: "help positional", args: []string{"help", "extra"}, want: "unexpected argument"},
		{name: "status unknown flag", args: []string{"status", "--bogus"}, want: "flag provided but not defined"},
		{name: "legacy status positional", args: []string{"--status", "extra"}, want: "unexpected argument"},
		{name: "start positional", args: []string{"start", "extra"}, want: "unexpected argument"},
		{name: "start unknown flag", args: []string{"start", "--bogus"}, want: "flag provided but not defined"},
		{name: "check-update positional", args: []string{"check-update", "extra"}, want: "unexpected argument"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			code, stdout, stderr := invoke(tc.args...)
			if code != 2 {
				t.Fatalf("exit code = %d, want 2; stdout=%q stderr=%q", code, stdout, stderr)
			}
			if stdout != "" {
				t.Errorf("stdout = %q, want empty", stdout)
			}
			if !strings.HasPrefix(stderr, "muguang: ") {
				t.Errorf("stderr = %q, want muguang: prefix", stderr)
			}
			if !strings.Contains(stderr, tc.want) {
				t.Errorf("stderr = %q, want it to contain %q", stderr, tc.want)
			}
			if !strings.Contains(stderr, "muguang help") {
				t.Errorf("stderr = %q, want a muguang help suggestion", stderr)
			}
		})
	}
}

func TestStartHelpDoesNotLaunch(t *testing.T) {
	for _, args := range [][]string{
		{"start", "--help"},
		{"start", "--tray", "--help"},
		{"start", "--no-tray", "--help"},
	} {
		t.Run(strings.Join(args, "_"), func(t *testing.T) {
			code, stdout, stderr := invoke(args...)
			if code != 0 {
				t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
			}
			if stdout != "" {
				t.Errorf("stdout = %q, want empty", stdout)
			}
			if !strings.Contains(stderr, "Usage: muguang start") || !strings.Contains(stderr, "muguang help") {
				t.Errorf("stderr = %q, want concise start usage", stderr)
			}
			for _, want := range []string{"--tray", "--no-tray", "--no-browser"} {
				if !strings.Contains(stderr, want) {
					t.Errorf("stderr = %q, want it to mention %q", stderr, want)
				}
			}
		})
	}
}

func TestResolveTrayMode(t *testing.T) {
	tests := []struct {
		name        string
		requested   bool
		goos        string
		wantEnabled bool
		wantWarning bool
	}{
		{name: "off windows", requested: false, goos: "windows"},
		{name: "on windows", requested: true, goos: "windows", wantEnabled: true},
		{name: "on linux falls back", requested: true, goos: "linux", wantWarning: true},
		{name: "on darwin falls back", requested: true, goos: "darwin", wantWarning: true},
		{name: "off linux", requested: false, goos: "linux"},
		{name: "off darwin", requested: false, goos: "darwin"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			enabled, warning := resolveTrayMode(tc.requested, tc.goos)
			if enabled != tc.wantEnabled {
				t.Errorf("enabled = %v, want %v", enabled, tc.wantEnabled)
			}
			if tc.wantWarning {
				if warning == "" || !strings.Contains(warning, "Windows") || !strings.Contains(warning, "foreground") {
					t.Errorf("warning = %q, want clear Windows/foreground fallback notice", warning)
				}
			} else if warning != "" {
				t.Errorf("warning = %q, want empty", warning)
			}
		})
	}
}

func TestTrayEnvEnabled(t *testing.T) {
	for value, want := range map[string]bool{"": false, "0": false, "true": false, "1": true, " 1 ": true} {
		t.Setenv("MUGUANG_TRAY", value)
		if got := trayEnvEnabled(); got != want {
			t.Errorf("MUGUANG_TRAY=%q: trayEnvEnabled() = %v, want %v", value, got, want)
		}
	}
}

func TestResolveStartTrayMode(t *testing.T) {
	tests := []struct {
		name        string
		goos        string
		flags       trayFlagSelection
		trayEnv     string
		noTrayEnv   string
		wantEnabled bool
		wantWarning bool
	}{
		{name: "windows default", goos: "windows", wantEnabled: true},
		{name: "windows explicit tray", goos: "windows", flags: trayFlagSelection{traySet: true, tray: true}, wantEnabled: true},
		{name: "windows no-tray", goos: "windows", flags: trayFlagSelection{noTraySet: true, noTray: true}},
		{name: "windows tray false", goos: "windows", flags: trayFlagSelection{traySet: true, tray: false}},
		{name: "windows no-tray wins over tray", goos: "windows", flags: trayFlagSelection{traySet: true, tray: true, noTraySet: true, noTray: true}},
		{name: "windows env tray 0", goos: "windows", trayEnv: "0"},
		{name: "windows env tray false", goos: "windows", trayEnv: "false"},
		{name: "windows env no-tray 1", goos: "windows", noTrayEnv: "1"},
		{name: "windows env tray 1", goos: "windows", trayEnv: "1", wantEnabled: true},
		{name: "windows env conflict disables", goos: "windows", trayEnv: "1", noTrayEnv: "1"},
		{name: "windows cli no-tray beats env tray 1", goos: "windows", flags: trayFlagSelection{noTraySet: true, noTray: true}, trayEnv: "1"},
		{name: "windows cli tray beats env tray 0", goos: "windows", flags: trayFlagSelection{traySet: true, tray: true}, trayEnv: "0", wantEnabled: true},
		{name: "windows cli tray beats env no-tray 1", goos: "windows", flags: trayFlagSelection{traySet: true, tray: true}, noTrayEnv: "1", wantEnabled: true},
		{name: "windows env whitespace", goos: "windows", trayEnv: " 0 "},
		{name: "linux default", goos: "linux"},
		{name: "darwin default", goos: "darwin"},
		{name: "linux explicit tray warns", goos: "linux", flags: trayFlagSelection{traySet: true, tray: true}, wantWarning: true},
		{name: "darwin env tray 1 warns", goos: "darwin", trayEnv: "1", wantWarning: true},
		{name: "linux no-tray no warning", goos: "linux", flags: trayFlagSelection{noTraySet: true, noTray: true}},
		{name: "linux env tray 0 no warning", goos: "linux", trayEnv: "0"},
		{name: "linux env no-tray 1 no warning", goos: "linux", noTrayEnv: "1"},
		{name: "linux cli no-tray beats env tray 1", goos: "linux", flags: trayFlagSelection{noTraySet: true, noTray: true}, trayEnv: "1"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			enabled, warning := resolveStartTrayMode(tc.goos, tc.flags, tc.trayEnv, tc.noTrayEnv)
			if enabled != tc.wantEnabled {
				t.Errorf("enabled = %v, want %v", enabled, tc.wantEnabled)
			}
			if tc.wantWarning {
				if warning == "" || !strings.Contains(warning, "Windows") || !strings.Contains(warning, "foreground") {
					t.Errorf("warning = %q, want clear Windows/foreground fallback notice", warning)
				}
			} else if warning != "" {
				t.Errorf("warning = %q, want empty", warning)
			}
		})
	}
}

func TestResolveStartPlanNoBrowserStillTray(t *testing.T) {
	tests := []struct {
		name         string
		in           startInputs
		wantTray     bool
		wantAutoOpen bool
	}{
		{name: "windows default opens app window", in: startInputs{goos: "windows"}, wantTray: true, wantAutoOpen: true},
		{name: "windows no-browser keeps tray without auto window", in: startInputs{goos: "windows", noBrowser: true}, wantTray: true},
		{name: "windows env no-browser keeps tray without auto window", in: startInputs{goos: "windows", noBrowserEnv: "1"}, wantTray: true},
		{name: "windows no-tray falls back to browser", in: startInputs{goos: "windows", noTraySet: true, noTray: true}, wantAutoOpen: true},
		{name: "windows no-tray no-browser opens nothing", in: startInputs{goos: "windows", noTraySet: true, noTray: true, noBrowser: true}},
		{name: "linux default foreground opens browser", in: startInputs{goos: "linux"}, wantAutoOpen: true},
		{name: "linux no-browser foreground opens nothing", in: startInputs{goos: "linux", noBrowser: true}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			plan := resolveStartPlan(tc.in)
			if plan.trayMode != tc.wantTray {
				t.Errorf("trayMode = %v, want %v", plan.trayMode, tc.wantTray)
			}
			if plan.autoOpen != tc.wantAutoOpen {
				t.Errorf("autoOpen = %v, want %v", plan.autoOpen, tc.wantAutoOpen)
			}
			if plan.trayWarning != "" {
				t.Errorf("trayWarning = %q, want empty", plan.trayWarning)
			}
		})
	}
}

func TestParseStartFlagsTraySelection(t *testing.T) {
	t.Setenv("MUGUANG_TRAY", "")
	t.Setenv("MUGUANG_NO_TRAY", "")
	t.Setenv("MUGUANG_NO_BROWSER", "")
	tests := []struct {
		name          string
		args          []string
		wantTraySet   bool
		wantTray      bool
		wantNoTraySet bool
		wantNoTray    bool
		wantNoBrowser bool
		wantTrayMode  bool
		wantAutoOpen  bool
	}{
		{name: "windows defaults", wantTrayMode: true, wantAutoOpen: true},
		{name: "no-tray disables tray", args: []string{"--no-tray"}, wantNoTraySet: true, wantNoTray: true, wantAutoOpen: true},
		{name: "tray explicit", args: []string{"--tray"}, wantTraySet: true, wantTray: true, wantTrayMode: true, wantAutoOpen: true},
		{name: "tray false disables tray", args: []string{"--tray=false"}, wantTraySet: true, wantAutoOpen: true},
		{name: "no-browser keeps tray without auto window", args: []string{"--no-browser"}, wantNoBrowser: true, wantTrayMode: true},
		{name: "no-tray no-browser opens nothing", args: []string{"--no-tray", "--no-browser"}, wantNoTraySet: true, wantNoTray: true, wantNoBrowser: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var stderr bytes.Buffer
			parsed, code, ok := parseStartFlags(tc.args, &stderr)
			if !ok || code != 0 {
				t.Fatalf("parseStartFlags(%q) = (code=%d, ok=%v), stderr=%q", tc.args, code, ok, stderr.String())
			}
			in := parsed.inputs
			if in.traySet != tc.wantTraySet || in.tray != tc.wantTray {
				t.Errorf("tray flag = (set=%v, value=%v), want (set=%v, value=%v)", in.traySet, in.tray, tc.wantTraySet, tc.wantTray)
			}
			if in.noTraySet != tc.wantNoTraySet || in.noTray != tc.wantNoTray {
				t.Errorf("no-tray flag = (set=%v, value=%v), want (set=%v, value=%v)", in.noTraySet, in.noTray, tc.wantNoTraySet, tc.wantNoTray)
			}
			if in.noBrowser != tc.wantNoBrowser {
				t.Errorf("no-browser = %v, want %v", in.noBrowser, tc.wantNoBrowser)
			}
			in.goos = "windows"
			plan := resolveStartPlan(in)
			if plan.trayMode != tc.wantTrayMode {
				t.Errorf("windows trayMode = %v, want %v", plan.trayMode, tc.wantTrayMode)
			}
			if plan.autoOpen != tc.wantAutoOpen {
				t.Errorf("autoOpen = %v, want %v", plan.autoOpen, tc.wantAutoOpen)
			}
		})
	}
}

func TestStatusJSON(t *testing.T) {
	t.Run("root flag", func(t *testing.T) {
		root := t.TempDir()
		t.Setenv("MUGUANG_ROOT", root)
		assertEmptyStatusJSON(t, "status", "--root", root, "--json")
	})
	t.Run("environment root", func(t *testing.T) {
		root := t.TempDir()
		t.Setenv("MUGUANG_ROOT", root)
		assertEmptyStatusJSON(t, "status", "--json")
	})
	t.Run("legacy switch", func(t *testing.T) {
		root := t.TempDir()
		t.Setenv("MUGUANG_ROOT", root)
		assertEmptyStatusJSON(t, "--status", "--json", "--root", root)
	})
}

func assertEmptyStatusJSON(t *testing.T, args ...string) {
	t.Helper()
	code, stdout, stderr := invoke(args...)
	if code != 1 {
		t.Fatalf("exit code = %d, want 1; stdout=%q stderr=%q", code, stdout, stderr)
	}
	if stderr != "" {
		t.Errorf("stderr = %q, want empty", stderr)
	}
	trimmed := strings.TrimSpace(stdout)
	if !json.Valid([]byte(trimmed)) {
		t.Fatalf("stdout is not valid JSON: %q", stdout)
	}
	if !strings.HasPrefix(stdout, "{") || !strings.HasSuffix(stdout, "}\n") {
		t.Errorf("stdout = %q, want one JSON object followed by a newline", stdout)
	}

	var status Status
	if err := json.Unmarshal([]byte(stdout), &status); err != nil {
		t.Fatalf("unmarshal status: %v; stdout=%q", err, stdout)
	}
	if status.Running || status.Healthy || status.PID != 0 || status.Port != 0 || status.URL != "" {
		t.Errorf("status = %+v, want a stopped, empty status", status)
	}
	if status.Version != version.Version {
		t.Errorf("launcherVersion = %q, want %s", status.Version, version.Version)
	}

	var raw map[string]any
	if err := json.Unmarshal([]byte(stdout), &raw); err != nil {
		t.Fatalf("unmarshal raw JSON: %v", err)
	}
	if running, ok := raw["running"].(bool); !ok || running {
		t.Errorf("running = %#v, want false", raw["running"])
	}
	if healthy, ok := raw["healthy"].(bool); !ok || healthy {
		t.Errorf("healthy = %#v, want false", raw["healthy"])
	}
	if got := raw["launcherVersion"]; got != version.Version {
		t.Errorf("launcherVersion = %#v, want %s", got, version.Version)
	}
	for _, key := range []string{"pid", "port", "url"} {
		if _, exists := raw[key]; exists {
			t.Errorf("empty field %q should be omitted, got %#v", key, raw[key])
		}
	}
	for _, want := range []string{"  \"running\": false", "  \"healthy\": false", "  \"launcherVersion\": \"" + version.Version + "\""} {
		if !strings.Contains(stdout, want) {
			t.Errorf("stdout does not contain indented %q: %q", want, stdout)
		}
	}
}

func TestStatusText(t *testing.T) {
	root := t.TempDir()
	t.Setenv("MUGUANG_ROOT", root)
	code, stdout, stderr := invoke("status", "--root", root)
	if code != 1 {
		t.Fatalf("exit code = %d, want 1; stderr=%q", code, stderr)
	}
	want := "running=false\nhealthy=false\npid=\nport=\nurl=\nversion=" + version.Version + "\n"
	if stdout != want {
		t.Errorf("stdout = %q, want %q", stdout, want)
	}
	if stderr != "" {
		t.Errorf("stderr = %q, want empty", stderr)
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen on ephemeral port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func TestHelperProcess(t *testing.T) {
	if os.Getenv("MUGUANG_TEST_HELPER") != "1" {
		return
	}
	time.Sleep(10 * time.Minute)
	os.Exit(0)
}

// startHelperProcess launches this test binary as a long-lived child whose
// image name contains "muguang", standing in for the Go backend process.
func startHelperProcess(t *testing.T) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperProcess$")
	cmd.Env = append(os.Environ(), "MUGUANG_TEST_HELPER=1")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper process: %v", err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	})
	return cmd
}

func TestResolveRootPrecedence(t *testing.T) {
	envRoot := t.TempDir()
	flagRoot := t.TempDir()
	t.Setenv("MUGUANG_ROOT", envRoot)
	if got := resolveRoot(flagRoot); got != cleanAbs(flagRoot) {
		t.Errorf("resolveRoot(flag) = %q, want %q", got, cleanAbs(flagRoot))
	}
	if got := resolveRoot(""); got != cleanAbs(envRoot) {
		t.Errorf("resolveRoot(env) = %q, want %q", got, cleanAbs(envRoot))
	}
}

func TestReadConfiguredPortPrecedence(t *testing.T) {
	t.Run("MUGUANG_PORT wins", func(t *testing.T) {
		root := t.TempDir()
		t.Setenv("MUGUANG_PORT", "9123")
		t.Setenv("APP_PORT", "9456")
		if err := os.WriteFile(filepath.Join(root, ".env"), []byte("APP_PORT=9666\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := readConfiguredPort(root); got != 9123 {
			t.Errorf("port = %d, want 9123", got)
		}
	})
	t.Run("APP_PORT next", func(t *testing.T) {
		root := t.TempDir()
		t.Setenv("MUGUANG_PORT", "")
		t.Setenv("APP_PORT", "9456")
		if got := readConfiguredPort(root); got != 9456 {
			t.Errorf("port = %d, want 9456", got)
		}
	})
	t.Run("dotenv APP_PORT", func(t *testing.T) {
		root := t.TempDir()
		t.Setenv("MUGUANG_PORT", "")
		t.Setenv("APP_PORT", "")
		content := "\ufeff# comment\nexport APP_PORT=9666\n"
		if err := os.WriteFile(filepath.Join(root, ".env"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := readConfiguredPort(root); got != 9666 {
			t.Errorf("port = %d, want 9666", got)
		}
	})
	t.Run("default", func(t *testing.T) {
		root := t.TempDir()
		t.Setenv("MUGUANG_PORT", "not-a-port")
		t.Setenv("APP_PORT", "")
		if got := readConfiguredPort(root); got != defaultPort {
			t.Errorf("port = %d, want %d", got, defaultPort)
		}
	})
}

func TestStatusHealthyAndUnhealthy(t *testing.T) {
	helper := startHelperProcess(t)
	root := t.TempDir()
	l := newRuntimeLayout(root)
	if err := l.ensureDirs(); err != nil {
		t.Fatal(err)
	}
	if err := writeRunFile(l.pidFile, strconv.Itoa(helper.Process.Pid)); err != nil {
		t.Fatal(err)
	}

	// Live PID but nothing answering on the port: running yet unhealthy.
	deadPort := freePort(t)
	if err := writeRunFile(l.portFile, strconv.Itoa(deadPort)); err != nil {
		t.Fatal(err)
	}
	st := getStatus(root)
	if !st.Running || st.Healthy || st.PID != helper.Process.Pid || st.Port != deadPort {
		t.Fatalf("unhealthy status = %+v", st)
	}
	if code, _, _ := invoke("status", "--root", root, "--json"); code != 1 {
		t.Errorf("status --json exit = %d, want 1 for unhealthy instance", code)
	}

	// Health endpoint answers 2xx: healthy.
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/health" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"ok":true,"name":"muguang-studio"}`)
	}))
	defer health.Close()
	u, err := url.Parse(health.URL)
	if err != nil {
		t.Fatal(err)
	}
	healthPort, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatal(err)
	}
	if err := writeRunFile(l.portFile, strconv.Itoa(healthPort)); err != nil {
		t.Fatal(err)
	}
	st = getStatus(root)
	wantURL := fmt.Sprintf("http://127.0.0.1:%d", healthPort)
	if !st.Running || !st.Healthy || st.PID != helper.Process.Pid || st.Port != healthPort || st.URL != wantURL || st.Version != version.Version {
		t.Fatalf("healthy status = %+v", st)
	}

	code, stdout, stderr := invoke("status", "--root", root, "--json")
	if code != 0 {
		t.Fatalf("status --json exit = %d, want 0; stdout=%q stderr=%q", code, stdout, stderr)
	}
	var decoded Status
	if err := json.Unmarshal([]byte(stdout), &decoded); err != nil {
		t.Fatalf("unmarshal status JSON: %v; stdout=%q", err, stdout)
	}
	if decoded != st {
		t.Errorf("decoded status = %+v, want %+v", decoded, st)
	}

	code, stdout, stderr = invoke("status", "--root", root)
	if code != 0 || stderr != "" {
		t.Fatalf("status text exit = %d stderr=%q", code, stderr)
	}
	wantText := fmt.Sprintf("running=true\nhealthy=true\npid=%d\nport=%d\nurl=%s\nversion=%s\n", helper.Process.Pid, healthPort, wantURL, version.Version)
	if stdout != wantText {
		t.Errorf("status text = %q, want %q", stdout, wantText)
	}
}

func TestStopInstance(t *testing.T) {
	root := t.TempDir()
	l := newRuntimeLayout(root)
	if err := l.ensureDirs(); err != nil {
		t.Fatal(err)
	}

	code, stdout, stderr := invoke("stop", "--root", root)
	if code != 0 || stdout != "Muguang Studio is not running\n" || stderr != "" {
		t.Fatalf("stop on empty root: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}

	helper := startHelperProcess(t)
	if err := writeRunFile(l.pidFile, strconv.Itoa(helper.Process.Pid)); err != nil {
		t.Fatal(err)
	}
	if err := writeRunFile(l.startFile, strconv.FormatInt(time.Now().UnixNano(), 10)); err != nil {
		t.Fatal(err)
	}
	if err := writeRunFile(l.portFile, strconv.Itoa(freePort(t))); err != nil {
		t.Fatal(err)
	}

	code, stdout, stderr = invoke("stop", "--root", root)
	if code != 0 || stdout != "Muguang Studio stopped\n" || stderr != "" {
		t.Fatalf("stop live helper: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
	_ = helper.Wait()
	if _, alive, err := inspectProcess(helper.Process.Pid); err != nil || alive {
		t.Errorf("helper still alive after stop (alive=%v err=%v)", alive, err)
	}
	for _, p := range []string{l.pidFile, l.startFile, l.portFile} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Errorf("run file %s was not removed", p)
		}
	}
	code, stdout, stderr = invoke("stop", "--root", root)
	if code != 0 || stdout != "Muguang Studio is not running\n" || stderr != "" {
		t.Fatalf("second stop: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
}

func TestStopIgnoresStaleAndUnrelatedPID(t *testing.T) {
	root := t.TempDir()
	l := newRuntimeLayout(root)
	if err := l.ensureDirs(); err != nil {
		t.Fatal(err)
	}

	// A PID that already exited is stale: clean records, report not running.
	exited := exec.Command(os.Args[0], "-test.run=^TestHelperProcess$")
	if err := exited.Run(); err != nil {
		t.Fatalf("run short-lived helper: %v", err)
	}
	if err := writeRunFile(l.pidFile, strconv.Itoa(exited.Process.Pid)); err != nil {
		t.Fatal(err)
	}
	if err := writeRunFile(l.portFile, strconv.Itoa(freePort(t))); err != nil {
		t.Fatal(err)
	}
	stopped, err := stopInstance(root)
	if err != nil || stopped {
		t.Fatalf("stale stop = (%v, %v), want (false, nil)", stopped, err)
	}
	if _, err := os.Stat(l.pidFile); !os.IsNotExist(err) {
		t.Errorf("stale pid file was not removed")
	}

	// A live PID whose process is not muguang must not be killed.
	var unrelated *exec.Cmd
	if runtime.GOOS == "windows" {
		unrelated = exec.Command("cmd", "/c", "ping -n 30 127.0.0.1 > nul")
	} else {
		unrelated = exec.Command("sleep", "30")
	}
	if err := unrelated.Start(); err != nil {
		t.Fatalf("start unrelated process: %v", err)
	}
	t.Cleanup(func() {
		if unrelated.Process != nil {
			_ = unrelated.Process.Kill()
		}
		_ = unrelated.Wait()
	})
	if err := writeRunFile(l.pidFile, strconv.Itoa(unrelated.Process.Pid)); err != nil {
		t.Fatal(err)
	}
	if err := writeRunFile(l.portFile, strconv.Itoa(freePort(t))); err != nil {
		t.Fatal(err)
	}
	stopped, err = stopInstance(root)
	if err != nil || stopped {
		t.Fatalf("unrelated stop = (%v, %v), want (false, nil)", stopped, err)
	}
	if _, alive, err := inspectProcess(unrelated.Process.Pid); err != nil || !alive {
		t.Errorf("unrelated process was killed (alive=%v err=%v)", alive, err)
	}
	if _, err := os.Stat(l.pidFile); !os.IsNotExist(err) {
		t.Errorf("unrelated pid record was not cleaned up")
	}
}

func TestStartBackendLifecycle(t *testing.T) {
	t.Setenv("MUGUANG_PORT", "")
	t.Setenv("APP_PORT", "")
	t.Setenv("MUGUANG_NO_BROWSER", "1")
	root := t.TempDir()
	port := freePort(t)

	var stdout, stderr bytes.Buffer
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- startBackend(ctx, root, port, true, &stdout, &stderr)
	}()

	deadline := time.Now().Add(20 * time.Second)
	for !probeHealth(port, 500*time.Millisecond) {
		select {
		case err := <-done:
			t.Fatalf("backend exited before healthy: %v; stdout=%q stderr=%q", err, stdout.String(), stderr.String())
		default:
		}
		if time.Now().After(deadline) {
			cancel()
			t.Fatalf("backend did not become healthy; stdout=%q stderr=%q", stdout.String(), stderr.String())
		}
		time.Sleep(100 * time.Millisecond)
	}

	l := newRuntimeLayout(root)
	for _, p := range []string{l.pidFile, l.startFile, l.portFile, l.logFile, filepath.Join(l.dataDir, "muguang.db")} {
		if _, err := os.Stat(p); err != nil {
			t.Errorf("expected runtime file %s: %v", p, err)
		}
	}
	if pid, ok := readPID(l.pidFile); !ok || pid != os.Getpid() {
		t.Errorf("pid file = (%d, %v), want current PID %d", pid, ok, os.Getpid())
	}
	if got := readPortFile(l.portFile); got != port {
		t.Errorf("port file = %d, want %d", got, port)
	}
	if data, err := os.ReadFile(l.startFile); err != nil {
		t.Errorf("read started file: %v", err)
	} else if n, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64); err != nil || n <= 0 {
		t.Errorf("server.started = %q, want positive UnixNano", data)
	}

	code, out, errOut := invoke("status", "--root", root, "--json")
	if code != 0 {
		t.Fatalf("status while running: code=%d stdout=%q stderr=%q", code, out, errOut)
	}
	var st Status
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatalf("unmarshal status: %v; stdout=%q", err, out)
	}
	if !st.Running || !st.Healthy || st.PID != os.Getpid() || st.Port != port || st.URL != fmt.Sprintf("http://127.0.0.1:%d", port) {
		t.Errorf("status while running = %+v", st)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("startBackend returned %v; stdout=%q stderr=%q", err, stdout.String(), stderr.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatal("backend did not stop after context cancellation")
	}
	for _, p := range []string{l.pidFile, l.startFile, l.portFile} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Errorf("run file %s was not cleaned up on exit", p)
		}
	}
	if code, _, _ := invoke("status", "--root", root, "--json"); code != 1 {
		t.Errorf("status after shutdown exit = %d, want 1", code)
	}
}

func TestStartFailureReturnsOne(t *testing.T) {
	root := t.TempDir()
	blocker := filepath.Join(root, "not-a-directory")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	code, stdout, stderr := invoke("start", "--root", blocker, "--no-browser")
	if code != 1 {
		t.Fatalf("exit code = %d, want 1; stdout=%q stderr=%q", code, stdout, stderr)
	}
	if !strings.HasPrefix(stderr, "muguang: ") {
		t.Errorf("stderr = %q, want muguang: prefix", stderr)
	}
}

type releaseFixture struct {
	Tag         string
	Name        string
	Notes       string
	PublishedAt string
}

var fixturePlatforms = []struct {
	goos   string
	goarch string
}{
	{goos: "windows", goarch: "amd64"},
	{goos: "windows", goarch: "arm64"},
	{goos: "linux", goarch: "amd64"},
	{goos: "linux", goarch: "arm64"},
	{goos: "darwin", goarch: "amd64"},
	{goos: "darwin", goarch: "arm64"},
}

func fixtureAssetName(goos, goarch string) string {
	name := "muguang-go-" + goos + "-" + goarch
	if goos == "windows" {
		name += ".exe"
	}
	return name
}

func runtimeFixtureAssetName() string {
	return fixtureAssetName(runtime.GOOS, runtime.GOARCH)
}

func fixtureDigest(tag, name string) string {
	sum := sha256.Sum256([]byte("muguang-fixture:" + tag + ":" + name))
	return hex.EncodeToString(sum[:])
}

func longReleaseNotes() string {
	return "HEAD-" + strings.Repeat("幕光", 450) + "-TAIL"
}

type updateTestServer struct {
	server     *httptest.Server
	failStatus int

	mu          sync.Mutex
	requests    []string
	authHeaders []string
}

func newUpdateTestServer(t *testing.T, releases []releaseFixture) *updateTestServer {
	t.Helper()
	return newUpdateTestServerWithStatus(t, releases, 0)
}

func newUpdateTestServerWithStatus(t *testing.T, releases []releaseFixture, failStatus int) *updateTestServer {
	t.Helper()
	fixture := &updateTestServer{failStatus: failStatus}
	checksums := make(map[string]string, len(releases))
	for _, rel := range releases {
		names := make([]string, 0, len(fixturePlatforms))
		for _, platform := range fixturePlatforms {
			names = append(names, fixtureAssetName(platform.goos, platform.goarch))
		}
		sort.Strings(names)
		var body strings.Builder
		for _, name := range names {
			body.WriteString(fixtureDigest(rel.Tag, name))
			body.WriteString("  ")
			body.WriteString(name)
			body.WriteByte('\n')
		}
		checksums[rel.Tag] = body.String()
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		fixture.mu.Lock()
		fixture.requests = append(fixture.requests, r.URL.Path)
		fixture.authHeaders = append(fixture.authHeaders, r.Header.Get("Authorization"))
		fixture.mu.Unlock()

		const releasesPath = "/repos/owner/repo/releases"
		path := r.URL.Path
		switch {
		case path == releasesPath || path == releasesPath+"/":
			if fixture.failStatus != 0 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(fixture.failStatus)
				fmt.Fprint(w, `{"message":"Bad credentials"}`)
				return
			}
			payload := make([]map[string]any, 0, len(releases))
			for i, rel := range releases {
				payload = append(payload, fixture.releasePayload(rel, i, len(checksums[rel.Tag])))
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_ = json.NewEncoder(w).Encode(payload)
		case path == releasesPath+"/latest" && len(releases) > 0:
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_ = json.NewEncoder(w).Encode(fixture.releasePayload(releases[0], 0, len(checksums[releases[0].Tag])))
		case strings.HasSuffix(path, "/SHA256SUMS.txt"):
			tag := ""
			for _, segment := range strings.Split(strings.Trim(path, "/"), "/") {
				if _, ok := checksums[segment]; ok {
					tag = segment
					break
				}
			}
			body, ok := checksums[tag]
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			fmt.Fprint(w, body)
		default:
			http.NotFound(w, r)
		}
	})

	fixture.server = httptest.NewServer(handler)
	t.Cleanup(fixture.server.Close)
	return fixture
}

func (f *updateTestServer) releasePayload(rel releaseFixture, index int, checksumSize int) map[string]any {
	assets := make([]map[string]any, 0, len(fixturePlatforms)+1)
	for j, platform := range fixturePlatforms {
		name := fixtureAssetName(platform.goos, platform.goarch)
		assets = append(assets, map[string]any{
			"id":                   1000 + index*100 + j,
			"name":                 name,
			"content_type":         "application/octet-stream",
			"size":                 1024 + j,
			"digest":               "sha256:" + fixtureDigest(rel.Tag, name),
			"browser_download_url": f.server.URL + "/download/" + rel.Tag + "/" + name,
			"url":                  f.server.URL + "/api/assets/" + rel.Tag + "/" + name,
		})
	}
	assets = append(assets, map[string]any{
		"id":                   1000 + index*100 + 90,
		"name":                 "SHA256SUMS.txt",
		"content_type":         "text/plain",
		"size":                 checksumSize,
		"browser_download_url": f.server.URL + "/download/" + rel.Tag + "/SHA256SUMS.txt",
		"url":                  f.server.URL + "/api/assets/" + rel.Tag + "/SHA256SUMS.txt",
	})
	return map[string]any{
		"id":           2000 + index,
		"tag_name":     rel.Tag,
		"name":         rel.Name,
		"draft":        false,
		"prerelease":   false,
		"html_url":     f.server.URL + "/releases/tag/" + rel.Tag,
		"created_at":   rel.PublishedAt,
		"published_at": rel.PublishedAt,
		"body":         rel.Notes,
		"assets":       assets,
	}
}

func (f *updateTestServer) recordedAuthHeaders() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.authHeaders...)
}

func assertFixtureTokenForwarded(t *testing.T, fixture *updateTestServer, token string) {
	t.Helper()
	for _, header := range fixture.recordedAuthHeaders() {
		if strings.Contains(header, token) {
			return
		}
	}
	t.Errorf("updater did not forward the token in Authorization; recorded headers: %q", fixture.recordedAuthHeaders())
}

func setUpdateEnv(t *testing.T, apiBase, repo, token string) {
	t.Helper()
	t.Setenv("MUGUANG_GITHUB_TOKEN", token)
	t.Setenv("GITHUB_TOKEN", "")
	t.Setenv("GH_TOKEN", "")
	t.Setenv("MUGUANG_GITHUB_API", apiBase)
	t.Setenv("MUGUANG_UPDATE_REPO", repo)
}

func TestCheckUpdateJSON(t *testing.T) {
	notes := longReleaseNotes()
	fixture := newUpdateTestServer(t, []releaseFixture{
		{Tag: "go-v" + newerReleaseVersion, Name: "Muguang Studio Go " + newerReleaseVersion, Notes: notes, PublishedAt: "2026-12-01T10:00:00Z"},
		{Tag: "go-v1.0.0", Name: "Muguang Studio Go 1.0.0", Notes: "Older release notes", PublishedAt: "2026-11-01T10:00:00Z"},
	})
	setUpdateEnv(t, fixture.server.URL, "env/repo", "test-token")

	code, stdout, stderr := invoke("check-update", "--json", "--repo", "owner/repo")
	if code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
	}
	if stderr != "" {
		t.Errorf("stderr = %q, want empty", stderr)
	}
	if !utf8.ValidString(stdout) {
		t.Fatalf("stdout is not valid UTF-8")
	}
	if !strings.HasPrefix(stdout, "{") || !strings.HasSuffix(stdout, "\n") {
		t.Errorf("stdout = %q, want a single JSON object with no extra output", stdout)
	}
	if !json.Valid([]byte(stdout)) {
		t.Fatalf("stdout is not valid JSON: %q", stdout)
	}

	assetName := runtimeFixtureAssetName()
	want := updater.Result{
		CurrentVersion:  version.Version,
		LatestVersion:   newerReleaseVersion,
		Tag:             "go-v" + newerReleaseVersion,
		ReleaseName:     "Muguang Studio Go " + newerReleaseVersion,
		ReleaseURL:      fixture.server.URL + "/releases/tag/go-v" + newerReleaseVersion,
		PublishedAt:     "2026-12-01T10:00:00Z",
		Notes:           notes,
		UpdateAvailable: true,
		DownloadURL:     fixture.server.URL + "/download/go-v" + newerReleaseVersion + "/" + assetName,
		AssetName:       assetName,
		AssetSHA256:     fixtureDigest("go-v"+newerReleaseVersion, assetName),
	}
	var got updater.Result
	if err := json.Unmarshal([]byte(stdout), &got); err != nil {
		t.Fatalf("unmarshal check-update JSON: %v; stdout=%q", err, stdout)
	}
	if got != want {
		t.Errorf("result mismatch:\n got: %+v\nwant: %+v", got, want)
	}
	assertFixtureTokenForwarded(t, fixture, "test-token")
}

func TestCheckUpdateTextUpdateAvailable(t *testing.T) {
	notes := longReleaseNotes()
	fixture := newUpdateTestServer(t, []releaseFixture{
		{Tag: "go-v" + newerReleaseVersion, Name: "Muguang Studio Go " + newerReleaseVersion, Notes: notes, PublishedAt: "2026-12-01T10:00:00Z"},
		{Tag: "go-v1.0.0", Name: "Muguang Studio Go 1.0.0", Notes: "Older release notes", PublishedAt: "2026-11-01T10:00:00Z"},
	})
	setUpdateEnv(t, "http://127.0.0.1:1", "owner/repo", "test-token")

	code, stdout, stderr := invoke("check-update", "--api-base", fixture.server.URL)
	if code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
	}
	if stderr != "" {
		t.Errorf("stderr = %q, want empty", stderr)
	}
	if !utf8.ValidString(stdout) {
		t.Fatalf("stdout is not valid UTF-8")
	}

	assetName := runtimeFixtureAssetName()
	for _, want := range []string{
		"Current version: " + version.Version,
		"Latest Go version: " + newerReleaseVersion,
		"Update available: yes",
		"Tag: go-v" + newerReleaseVersion,
		"Release URL: " + fixture.server.URL + "/releases/tag/go-v" + newerReleaseVersion,
		"Release name: Muguang Studio Go " + newerReleaseVersion,
		"Published at: 2026-12-01T10:00:00Z",
		"Asset: " + assetName,
		"Download URL: " + fixture.server.URL + "/download/go-v" + newerReleaseVersion + "/" + assetName,
		"SHA256: " + fixtureDigest("go-v"+newerReleaseVersion, assetName),
		"HEAD-",
		"... [truncated: 110 more characters]",
		"does not download or replace the binary",
	} {
		if !strings.Contains(stdout, want) {
			t.Errorf("stdout does not contain %q:\n%s", want, stdout)
		}
	}
	if strings.Contains(stdout, "-TAIL") {
		t.Errorf("stdout leaked the untruncated notes tail")
	}
	if strings.Contains(stdout, "Up to date:") {
		t.Errorf("stdout claims up to date while an update is available:\n%s", stdout)
	}
	assertFixtureTokenForwarded(t, fixture, "test-token")
}

func TestCheckUpdateTextUpToDate(t *testing.T) {
	fixture := newUpdateTestServer(t, []releaseFixture{
		{Tag: "go-v" + version.Version, Name: "Muguang Studio Go " + version.Version, Notes: "Current release notes", PublishedAt: "2026-11-01T10:00:00Z"},
	})
	setUpdateEnv(t, fixture.server.URL, "owner/repo", "test-token")

	code, stdout, stderr := invoke("check-update")
	if code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
	}
	if stderr != "" {
		t.Errorf("stderr = %q, want empty", stderr)
	}
	for _, want := range []string{
		"Current version: " + version.Version,
		"Latest Go version: " + version.Version,
		"Update available: no",
		"Tag: go-v" + version.Version,
		"Release URL: " + fixture.server.URL + "/releases/tag/go-v" + version.Version,
		"Up to date: Muguang Studio Go " + version.Version + " (latest: " + version.Version + ", go-v" + version.Version + ")",
		"Current release notes",
	} {
		if !strings.Contains(stdout, want) {
			t.Errorf("stdout does not contain %q:\n%s", want, stdout)
		}
	}
	for _, unwanted := range []string{"Update available: yes", "\nAsset: ", "\nDownload URL: ", "\nSHA256: "} {
		if strings.Contains(stdout, unwanted) {
			t.Errorf("stdout should not contain %q:\n%s", unwanted, stdout)
		}
	}
}

func TestCheckUpdateTextNoGoRelease(t *testing.T) {
	fixture := newUpdateTestServer(t, []releaseFixture{
		{Tag: "v2.9.0", Name: "Muguang Studio 2.9.0", Notes: "Node release", PublishedAt: "2026-12-02T10:00:00Z"},
	})
	setUpdateEnv(t, fixture.server.URL, "owner/repo", "test-token")

	code, stdout, stderr := invoke("check-update")
	if code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
	}
	if stderr != "" {
		t.Errorf("stderr = %q, want empty", stderr)
	}
	for _, want := range []string{
		"Current version: " + version.Version,
		"Latest Go version: 无可用 Go 发行版",
		"Update available: no",
		"Tag: (none)",
		"Release URL: (none)",
	} {
		if !strings.Contains(stdout, want) {
			t.Errorf("stdout does not contain %q:\n%s", want, stdout)
		}
	}
	if strings.Contains(stdout, "Up to date:") {
		t.Errorf("stdout should not claim up to date without a Go release:\n%s", stdout)
	}
}

func TestCheckUpdateErrorDoesNotLeakToken(t *testing.T) {
	fixture := newUpdateTestServerWithStatus(t, nil, http.StatusUnauthorized)
	setUpdateEnv(t, fixture.server.URL, "owner/repo", "test-token-secret")

	code, stdout, stderr := invoke("check-update", "--json")
	if code != 1 {
		t.Fatalf("exit code = %d, want 1; stdout=%q stderr=%q", code, stdout, stderr)
	}
	if stdout != "" {
		t.Errorf("stdout = %q, want empty on error", stdout)
	}
	if !strings.HasPrefix(stderr, "muguang: ") {
		t.Errorf("stderr = %q, want muguang: prefix", stderr)
	}
	if strings.Contains(stderr, "test-token-secret") {
		t.Errorf("stderr leaked the token: %q", stderr)
	}
	assertFixtureTokenForwarded(t, fixture, "test-token-secret")
}
