//go:build windows

package launcher

import (
	"encoding/csv"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	createNoWindow        = 0x08000000
	createNewProcessGroup = 0x00000200
	processQueryLimited   = 0x1000
	stillActive           = 259
)

func configureCommand(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= createNoWindow | createNewProcessGroup
}

func openBrowser(url string) {
	cmd := exec.Command(systemTool("rundll32"), "url.dll,FileProtocolHandler", url)
	configureCommand(cmd)
	if err := cmd.Start(); err != nil {
		return
	}
	go func() { _ = cmd.Wait() }()
}

func processLooksLikeNode(pid int) bool {
	name, err := processName(pid)
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(name), "node")
}

func systemTool(name string) string {
	if root := os.Getenv("SystemRoot"); root != "" {
		p := filepath.Join(root, "System32", name+".exe")
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	return name
}

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := syscall.OpenProcess(processQueryLimited, false, uint32(pid))
	if err != nil {
		// Access denied still proves the process exists.
		return errors.Is(err, syscall.ERROR_ACCESS_DENIED)
	}
	defer syscall.CloseHandle(h)
	var code uint32
	if err := syscall.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == stillActive
}

func processName(pid int) (string, error) {
	if pid <= 0 {
		return "", fmt.Errorf("invalid pid %d", pid)
	}
	cmd := exec.Command(systemTool("tasklist"), "/FI", fmt.Sprintf("PID eq %d", pid), "/NH", "/FO", "CSV")
	configureCommand(cmd)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("tasklist: %w", err)
	}
	r := csv.NewReader(strings.NewReader(string(out)))
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	records, err := r.ReadAll()
	if err != nil {
		return "", fmt.Errorf("parse tasklist output: %w", err)
	}
	want := strconv.Itoa(pid)
	for _, rec := range records {
		if len(rec) < 2 {
			continue
		}
		if strings.TrimSpace(rec[1]) == want {
			return strings.TrimSpace(rec[0]), nil
		}
	}
	return "", fmt.Errorf("PID %d not found in tasklist output", pid)
}

func waitGone(pid int, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		if !processAlive(pid) {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func runTaskkillTree(pid int) {
	cmd := exec.Command(systemTool("taskkill"), "/PID", strconv.Itoa(pid), "/T", "/F")
	configureCommand(cmd)
	_ = cmd.Run()
}

// terminateProcess terminates the process. With preferTree (startup health
// failure) it asks taskkill to take down the whole tree first; for Stop it
// kills the root with os.Process.Kill and falls back to taskkill /T /F.
func terminateProcess(pid int, preferTree bool) error {
	if pid <= 0 {
		return fmt.Errorf("invalid pid %d", pid)
	}
	if preferTree {
		runTaskkillTree(pid)
		if waitGone(pid, 3*time.Second) {
			return nil
		}
	}
	if p, err := os.FindProcess(pid); err == nil {
		_ = p.Kill()
	}
	if waitGone(pid, 3*time.Second) {
		return nil
	}
	if !preferTree {
		runTaskkillTree(pid)
		if waitGone(pid, 3*time.Second) {
			return nil
		}
	}
	if !processAlive(pid) {
		return nil
	}
	return fmt.Errorf("process %d is still alive after kill attempts", pid)
}
