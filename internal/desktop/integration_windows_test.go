//go:build windows

package desktop

import (
	"os"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// These tests exercise real browser windows and the shell tray icon. They are
// opt-in so the normal test suite never pops a window or blocks on desktop UI:
// set MUGUANG_DESKTOP_INTEGRATION=1 to run them.
func requireDesktopIntegration(t *testing.T) {
	t.Helper()
	if os.Getenv("MUGUANG_DESKTOP_INTEGRATION") != "1" {
		t.Skip("set MUGUANG_DESKTOP_INTEGRATION=1 to run desktop integration tests")
	}
}

func TestIntegrationTrayQuitMenuPath(t *testing.T) {
	requireDesktopIntegration(t)
	quitCalls := 0
	err := Run(Options{
		Title: "幕光工作室 集成测试",
		OnReady: func() {
			tr := activeTray.Load()
			if tr == nil {
				t.Error("tray not active in OnReady")
				return
			}
			// Same path as the "退出并停止服务" menu item.
			tr.requestQuit(true)
		},
		OnQuit: func() { quitCalls++ },
	})
	if err != nil {
		t.Fatalf("Run returned %v", err)
	}
	if quitCalls != 1 {
		t.Errorf("OnQuit calls = %d, want 1", quitCalls)
	}
	if activeTray.Load() != nil {
		t.Errorf("active tray not cleared after Run")
	}
	if trayRunning.Load() {
		t.Errorf("trayRunning still set after Run")
	}
}

func TestIntegrationTrayExternalDone(t *testing.T) {
	requireDesktopIntegration(t)
	ready := make(chan struct{})
	done := make(chan struct{})
	result := make(chan error, 1)
	quitCalls := 0
	go func() {
		result <- Run(Options{
			Title: "幕光工作室 集成测试",
			Done:  done,
			OnReady: func() {
				close(ready)
			},
			OnQuit: func() { quitCalls++ },
		})
	}()
	select {
	case <-ready:
	case err := <-result:
		t.Fatalf("Run ended before ready: %v", err)
	case <-time.After(8 * time.Second):
		t.Fatal("tray did not become ready")
	}
	close(done)
	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("Run returned %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("tray did not exit after Done closed")
	}
	if quitCalls != 0 {
		t.Errorf("OnQuit calls = %d, want 0 for external cancellation", quitCalls)
	}
}

func TestIntegrationAppWindowLifecycle(t *testing.T) {
	requireDesktopIntegration(t)
	root := t.TempDir()
	w, err := OpenAppWindow("about:blank", root, "幕光工作室 集成测试")
	if err != nil {
		t.Fatalf("OpenAppWindow: %v", err)
	}
	defer func() { _ = w.Close() }()
	if w.hwnd == 0 {
		t.Fatalf("no app window handle found for launched process %d", w.proc.pid)
	}
	if len(w.tracked) == 0 {
		t.Fatalf("launched process tree was not recorded")
	}
	t.Logf("app window hwnd=0x%X pid=%d tracked=%d", uintptr(w.hwnd), w.proc.pid, len(w.tracked))
	if !windows.IsWindowVisible(w.hwnd) {
		t.Errorf("app window is not visible right after launch")
	}
	if err := w.Hide(); err != nil {
		t.Fatalf("Hide: %v", err)
	}
	if windows.IsWindowVisible(w.hwnd) {
		t.Errorf("app window still visible after Hide")
	}
	if err := w.Show(); err != nil {
		t.Fatalf("Show: %v", err)
	}
	if !windows.IsWindowVisible(w.hwnd) {
		t.Errorf("app window not visible after Show")
	}
	if err := w.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if w.hwnd != 0 || w.proc != nil || len(w.tracked) != 0 {
		t.Errorf("Close did not clear window state: hwnd=%v proc=%v tracked=%d", w.hwnd, w.proc, len(w.tracked))
	}
}
