//go:build windows

package desktop

import (
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unsafe"
)

func TestNotifyIconDataLayout(t *testing.T) {
	got := unsafe.Sizeof(notifyIconDataW{})
	want := uintptr(976)
	if runtime.GOARCH == "386" {
		want = 956
	}
	if got != want {
		t.Fatalf("sizeof(NOTIFYICONDATAW) = %d, want %d on %s", got, want, runtime.GOARCH)
	}
	if unsafe.Sizeof(wndClassExW{}) != map[string]uintptr{"amd64": 80, "arm64": 80, "386": 48}[runtime.GOARCH] {
		t.Fatalf("unexpected WNDCLASSEXW size %d on %s", unsafe.Sizeof(wndClassExW{}), runtime.GOARCH)
	}
	if unsafe.Sizeof(winMsg{}) != map[string]uintptr{"amd64": 48, "arm64": 48, "386": 32}[runtime.GOARCH] {
		t.Fatalf("unexpected MSG size %d on %s", unsafe.Sizeof(winMsg{}), runtime.GOARCH)
	}
}

func TestBuildBrowserArgs(t *testing.T) {
	profile := filepath.Join("C:\\data", "runtime", "desktop-profile")
	args := buildBrowserArgs("http://127.0.0.1:18080/", profile)
	want := []string{
		"--app=http://127.0.0.1:18080/",
		"--user-data-dir=" + profile,
		"--no-first-run",
		"--no-default-browser-check",
		"--window-size=1440,900",
		"--disable-background-mode",
	}
	if len(args) != len(want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
	for i := range want {
		if args[i] != want[i] {
			t.Errorf("args[%d] = %q, want %q", i, args[i], want[i])
		}
	}
}

func TestDesktopProfileDir(t *testing.T) {
	root := t.TempDir()
	got := desktopProfileDir(root)
	want := filepath.Join(root, "runtime", "desktop-profile")
	if !filepath.IsAbs(got) {
		t.Errorf("profile dir %q is not absolute", got)
	}
	if !strings.EqualFold(filepath.Clean(got), filepath.Clean(want)) {
		t.Errorf("profile dir = %q, want %q", got, want)
	}
}

func TestBrowserExecutableCandidates(t *testing.T) {
	t.Setenv("ProgramFiles(x86)", `C:\Program Files (x86)`)
	t.Setenv("ProgramFiles", `C:\Program Files`)
	t.Setenv("ProgramW6432", "")
	t.Setenv("LOCALAPPDATA", `C:\Users\tester\AppData\Local`)
	t.Setenv("PATH", "")
	candidates := browserExecutableCandidates()
	if len(candidates) == 0 {
		t.Fatal("expected browser candidates")
	}
	seen := make(map[string]bool)
	for _, c := range candidates {
		key := strings.ToLower(c)
		if seen[key] {
			t.Fatalf("duplicate candidate %q", c)
		}
		seen[key] = true
	}
	if !strings.HasSuffix(strings.ToLower(candidates[0]), `microsoft\edge\application\msedge.exe`) {
		t.Errorf("first candidate = %q, want Edge first", candidates[0])
	}
	foundChrome := false
	for _, c := range candidates {
		if strings.HasSuffix(strings.ToLower(c), `google\chrome\application\chrome.exe`) {
			foundChrome = true
		}
	}
	if !foundChrome {
		t.Errorf("Chrome candidate missing: %#v", candidates)
	}
}

func TestChooseAppWindow(t *testing.T) {
	wins := []windowInfo{
		{hwnd: 1, title: "New Tab"},
		{hwnd: 2, title: "幕光 Studio - 登录"},
		{hwnd: 3, title: "幕光工作室 首页"},
	}
	if got := chooseAppWindow(wins, "幕光工作室"); got != 3 {
		t.Errorf("preferred title match = %v, want 3", got)
	}
	if got := chooseAppWindow(wins, "Muguang Studio"); got != 2 {
		t.Errorf("fallback 幕光 match = %v, want 2", got)
	}
	if got := chooseAppWindow(wins[:1], "Muguang Studio"); got != 1 {
		t.Errorf("first titled fallback = %v, want 1", got)
	}
	if got := chooseAppWindow(nil, "x"); got != 0 {
		t.Errorf("nil windows = %v, want 0", got)
	}
}

func TestSetFixedUTF16(t *testing.T) {
	var buf [8]uint16
	setFixedUTF16(buf[:], "幕光 Studio 已在托盘运行")
	if buf[len(buf)-1] != 0 {
		t.Errorf("buffer not NUL terminated: %v", buf)
	}
	joined := string(runeSlice(buf[:]))
	if !strings.HasPrefix(joined, "幕光") {
		t.Errorf("prefix lost: %q", joined)
	}
	var small [1]uint16
	small[0] = 'x'
	setFixedUTF16(small[:], "abc")
	if small[0] != 0 {
		t.Errorf("one-cell buffer should be NUL only, got %v", small)
	}
}

func runeSlice(units []uint16) []rune {
	out := make([]rune, 0, len(units))
	for _, u := range units {
		if u == 0 {
			break
		}
		out = append(out, rune(u))
	}
	return out
}
