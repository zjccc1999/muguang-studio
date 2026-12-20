// language: Go, file: cmd/muguang/process.go, target: Windows / Linux / macOS
// Runtime layout, port resolution, health probes and process control for the
// embedded Go backend. No Node.js or launcher process is involved.
package main

import (
	"bufio"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/zjccc1999/muguang-studio/internal/version"
)

const (
	defaultPort                = 8787
	portSearchSpan             = 50
	envFileReadLimit     int64 = 256 * 1024
	healthProbeTimeout         = time.Second
	gracefulWaitTimeout        = 5 * time.Second
	forceKillWaitTimeout       = 3 * time.Second
)

// Status describes the Go backend instance recorded under a portable root.
// The JSON field names match the legacy launcher status contract.
type Status struct {
	Running bool   `json:"running"`
	Healthy bool   `json:"healthy"`
	PID     int    `json:"pid,omitempty"`
	Port    int    `json:"port,omitempty"`
	URL     string `json:"url,omitempty"`
	Version string `json:"launcherVersion"`
}

type runtimeLayout struct {
	root       string
	runtimeDir string
	runDir     string
	logsDir    string
	dataDir    string
	storageDir string
	pidFile    string
	portFile   string
	startFile  string
	logFile    string
}

func newRuntimeLayout(root string) runtimeLayout {
	runtimeDir := filepath.Join(root, "runtime")
	runDir := filepath.Join(runtimeDir, "run")
	logsDir := filepath.Join(runtimeDir, "logs")
	return runtimeLayout{
		root:       root,
		runtimeDir: runtimeDir,
		runDir:     runDir,
		logsDir:    logsDir,
		dataDir:    filepath.Join(runtimeDir, "data"),
		storageDir: filepath.Join(runtimeDir, "storage"),
		pidFile:    filepath.Join(runDir, "server.pid"),
		portFile:   filepath.Join(runDir, "server.port"),
		startFile:  filepath.Join(runDir, "server.started"),
		logFile:    filepath.Join(logsDir, "server.log"),
	}
}

func (l runtimeLayout) ensureDirs() error {
	for _, dir := range []string{l.runDir, l.logsDir, l.dataDir, l.storageDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("create directory %s: %w", dir, err)
		}
	}
	return nil
}

func (l runtimeLayout) removeRunFiles(includePort bool) error {
	paths := []string{l.pidFile, l.startFile}
	if includePort {
		paths = append(paths, l.portFile)
	}
	var errs []error
	for _, p := range paths {
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, fmt.Errorf("remove %s: %w", p, err))
		}
	}
	return errors.Join(errs...)
}

func cleanAbs(p string) string {
	if abs, err := filepath.Abs(p); err == nil {
		return filepath.Clean(abs)
	}
	return filepath.Clean(p)
}

// resolveRoot returns flagRoot if non-empty, else MUGUANG_ROOT, else the
// directory containing the current executable, else the working directory.
func resolveRoot(flagRoot string) string {
	if p := strings.TrimSpace(flagRoot); p != "" {
		return cleanAbs(p)
	}
	if p := strings.TrimSpace(os.Getenv("MUGUANG_ROOT")); p != "" {
		return cleanAbs(p)
	}
	if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
		return cleanAbs(filepath.Dir(exe))
	}
	if wd, err := os.Getwd(); err == nil && strings.TrimSpace(wd) != "" {
		return cleanAbs(wd)
	}
	return filepath.Clean(".")
}

func validPort(port int) bool {
	return port >= 1 && port <= 65535
}

// parseDigitsPort accepts only a trimmed, pure ASCII decimal port in 1..65535.
func parseDigitsPort(value string) (int, bool) {
	s := strings.TrimSpace(value)
	if s == "" || len(s) > 5 {
		return 0, false
	}
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int(c-'0')
	}
	if !validPort(n) {
		return 0, false
	}
	return n, true
}

func portBindable(port int) bool {
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		return false
	}
	_ = ln.Close()
	return true
}

// selectPort finds a bindable 127.0.0.1 TCP4 port in preferred..preferred+50.
// An invalid preferred port falls back to 8787, matching the legacy launcher.
func selectPort(preferred int) (int, error) {
	start := preferred
	if !validPort(start) {
		start = defaultPort
	}
	end := start + portSearchSpan
	if end > 65535 {
		end = 65535
	}
	for port := start; port <= end; port++ {
		if portBindable(port) {
			return port, nil
		}
	}
	return 0, fmt.Errorf("no bindable port on 127.0.0.1 in range %d-%d", start, end)
}

func readEnvFilePort(path string) (int, bool) {
	f, err := os.Open(path)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	sc := bufio.NewScanner(io.LimitReader(f, envFileReadLimit))
	sc.Buffer(make([]byte, 0, 4096), 64*1024)
	first := true
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if first {
			line = strings.TrimSpace(strings.TrimPrefix(line, "\ufeff"))
			first = false
		}
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "export ") || strings.HasPrefix(line, "export\t") {
			line = strings.TrimSpace(line[len("export"):])
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok || strings.TrimSpace(key) != "APP_PORT" {
			continue
		}
		if port, ok := parseDigitsPort(value); ok {
			return port, true
		}
	}
	return 0, false
}

// readConfiguredPort resolves MUGUANG_PORT > APP_PORT > root/app/.env >
// root/.env (APP_PORT=<digits> only) > 8787.
func readConfiguredPort(root string) int {
	if port, ok := parseDigitsPort(os.Getenv("MUGUANG_PORT")); ok {
		return port
	}
	if port, ok := parseDigitsPort(os.Getenv("APP_PORT")); ok {
		return port
	}
	if port, ok := readEnvFilePort(filepath.Join(root, "app", ".env")); ok {
		return port
	}
	if port, ok := readEnvFilePort(filepath.Join(root, ".env")); ok {
		return port
	}
	return defaultPort
}

func readPID(path string) (int, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, false
	}
	s := strings.TrimSpace(string(data))
	if s == "" {
		return 0, false
	}
	pid, err := strconv.Atoi(s)
	if err != nil || pid <= 0 {
		return 0, false
	}
	return pid, true
}

func readPortFile(path string) int {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	port, ok := parseDigitsPort(string(data))
	if !ok {
		return 0
	}
	return port
}

func urlForPort(port int) string {
	return fmt.Sprintf("http://127.0.0.1:%d", port)
}

func shouldOpenBrowser(noBrowser bool) bool {
	if noBrowser {
		return false
	}
	return !strings.EqualFold(strings.TrimSpace(os.Getenv("MUGUANG_NO_BROWSER")), "1")
}

func writeRunFile(path, value string) error {
	return os.WriteFile(path, []byte(value), 0o644)
}

// probeHealth reports whether GET /api/health answers with a 2xx status.
func probeHealth(port int, timeout time.Duration) bool {
	if !validPort(port) {
		return false
	}
	if timeout <= 0 {
		timeout = healthProbeTimeout
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Get(fmt.Sprintf("%s/api/health", urlForPort(port)))
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

// probeMuguangHealth verifies the health payload identifies the Muguang
// backend, used only to confirm a recorded PID before stopping it.
func probeMuguangHealth(port int, timeout time.Duration) bool {
	if !validPort(port) {
		return false
	}
	if timeout <= 0 {
		timeout = healthProbeTimeout
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Get(fmt.Sprintf("%s/api/health", urlForPort(port)))
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return false
	}
	var payload struct {
		OK   bool   `json:"ok"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return false
	}
	return payload.OK && strings.Contains(strings.ToLower(payload.Name), "muguang")
}

// waitHealthy polls the health endpoint until it answers, the timeout elapses
// or ctx is cancelled.
func waitHealthy(ctx context.Context, port int, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		if probeHealth(port, 500*time.Millisecond) {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(200 * time.Millisecond):
		}
	}
}

func systemTool(name string) string {
	if runtime.GOOS != "windows" {
		return name
	}
	if root := os.Getenv("SystemRoot"); root != "" {
		p := filepath.Join(root, "System32", name+".exe")
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	return name
}

// inspectProcess returns the image name and liveness of pid. A missing process
// yields ("", false, nil). Windows uses tasklist CSV output; Unix uses
// signal 0 plus /proc or ps for the name.
func inspectProcess(pid int) (string, bool, error) {
	if pid <= 0 {
		return "", false, nil
	}
	if runtime.GOOS == "windows" {
		return inspectWindowsProcess(pid)
	}
	return inspectUnixProcess(pid)
}

func inspectWindowsProcess(pid int) (string, bool, error) {
	cmd := exec.Command(systemTool("tasklist"), "/FI", fmt.Sprintf("PID eq %d", pid), "/NH", "/FO", "CSV")
	out, err := cmd.Output()
	if err != nil {
		return "", false, fmt.Errorf("tasklist: %w", err)
	}
	r := csv.NewReader(strings.NewReader(string(out)))
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	records, err := r.ReadAll()
	if err != nil {
		return "", false, fmt.Errorf("parse tasklist output: %w", err)
	}
	want := strconv.Itoa(pid)
	for _, rec := range records {
		if len(rec) >= 2 && strings.TrimSpace(rec[1]) == want {
			return strings.TrimSpace(rec[0]), true, nil
		}
	}
	return "", false, nil
}

func linuxProcessZombie(pid int) bool {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	s := string(data)
	idx := strings.LastIndexByte(s, ')')
	if idx < 0 || idx+1 >= len(s) {
		return false
	}
	rest := strings.TrimLeft(s[idx+1:], " ")
	if rest == "" {
		return false
	}
	return rest[0] == 'Z' || rest[0] == 'X'
}

func inspectUnixProcess(pid int) (string, bool, error) {
	p, err := os.FindProcess(pid)
	if err != nil {
		return "", false, nil
	}
	if err := p.Signal(syscall.Signal(0)); err != nil {
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, os.ErrProcessDone) {
			return "", false, nil
		}
		if !errors.Is(err, syscall.EPERM) && !errors.Is(err, os.ErrPermission) {
			return "", false, err
		}
	}
	if runtime.GOOS == "linux" && linuxProcessZombie(pid) {
		return "", false, nil
	}
	name := ""
	if runtime.GOOS == "linux" {
		if data, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err == nil {
			name = strings.TrimSpace(string(data))
		}
	}
	if name == "" {
		if out, err := exec.Command("ps", "-p", strconv.Itoa(pid), "-o", "comm=").Output(); err == nil {
			name = strings.TrimSpace(string(out))
		}
	}
	return name, true, nil
}

func processLooksLikeMuguang(name string) bool {
	return strings.Contains(strings.ToLower(name), "muguang")
}

// muguangProcess reports whether pid is alive and belongs to this project:
// the image name contains "muguang", the health endpoint identifies the
// backend, or the name could not be read and the PID record is trusted.
func muguangProcess(pid, port int) (bool, error) {
	name, alive, err := inspectProcess(pid)
	if err != nil {
		return false, err
	}
	if !alive {
		return false, nil
	}
	if processLooksLikeMuguang(name) {
		return true, nil
	}
	if port > 0 && probeMuguangHealth(port, healthProbeTimeout) {
		return true, nil
	}
	return name == "", nil
}

func waitProcessGone(pid int, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		_, alive, err := inspectProcess(pid)
		if err != nil || !alive {
			return true
		}
		if !time.Now().Before(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// terminateProcess stops pid. Windows kills via os.Process.Kill with a
// taskkill /T /F fallback; Unix sends SIGTERM, waits, then SIGKILL.
func terminateProcess(pid int) error {
	if pid <= 0 {
		return fmt.Errorf("invalid pid %d", pid)
	}
	if runtime.GOOS == "windows" {
		if p, err := os.FindProcess(pid); err == nil {
			_ = p.Kill()
		}
		if waitProcessGone(pid, forceKillWaitTimeout) {
			return nil
		}
		killTree := exec.Command(systemTool("taskkill"), "/PID", strconv.Itoa(pid), "/T", "/F")
		_ = killTree.Run()
		if waitProcessGone(pid, forceKillWaitTimeout) {
			return nil
		}
		return fmt.Errorf("process %d is still alive after kill attempts", pid)
	}
	p, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	if err := p.Signal(syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) && !errors.Is(err, os.ErrProcessDone) {
		return fmt.Errorf("send SIGTERM to PID %d: %w", pid, err)
	}
	if waitProcessGone(pid, gracefulWaitTimeout) {
		return nil
	}
	if err := p.Signal(syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) && !errors.Is(err, os.ErrProcessDone) {
		return fmt.Errorf("send SIGKILL to PID %d: %w", pid, err)
	}
	if waitProcessGone(pid, forceKillWaitTimeout) {
		return nil
	}
	return fmt.Errorf("process %d did not exit after SIGKILL", pid)
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command(systemTool("rundll32"), "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	if err := cmd.Start(); err != nil {
		return
	}
	go func() { _ = cmd.Wait() }()
}

// getStatus reports the recorded process and backend health without exposing
// filesystem or platform errors.
func getStatus(root string) Status {
	root = resolveRoot(root)
	l := newRuntimeLayout(root)
	st := Status{Version: version.Version}
	pid, hasPID := readPID(l.pidFile)
	alive := false
	if hasPID {
		_, isAlive, err := inspectProcess(pid)
		if err == nil {
			alive = isAlive
		}
	}
	port := readPortFile(l.portFile)
	st.Running = alive
	if alive {
		st.PID = pid
	}
	if port > 0 {
		st.Port = port
		st.URL = urlForPort(port)
	}
	if alive && port > 0 {
		st.Healthy = probeHealth(port, healthProbeTimeout)
	}
	return st
}

// stopInstance terminates the Go backend recorded under root. A stale or
// unrelated PID record is cleaned up and reported as not running.
func stopInstance(root string) (bool, error) {
	root = resolveRoot(root)
	l := newRuntimeLayout(root)
	pid, ok := readPID(l.pidFile)
	if !ok {
		if err := l.removeRunFiles(true); err != nil {
			return false, fmt.Errorf("cleanup stale run files: %w", err)
		}
		return false, nil
	}
	port := readPortFile(l.portFile)
	mine, err := muguangProcess(pid, port)
	if err != nil {
		return false, fmt.Errorf("inspect PID %d: %w", pid, err)
	}
	if !mine {
		if err := l.removeRunFiles(true); err != nil {
			return false, fmt.Errorf("cleanup stale run files: %w", err)
		}
		return false, nil
	}
	if err := terminateProcess(pid); err != nil {
		return false, fmt.Errorf("stop PID %d: %w", pid, err)
	}
	if err := l.removeRunFiles(true); err != nil {
		return true, fmt.Errorf("stopped PID %d but failed to clean run files: %w", pid, err)
	}
	return true, nil
}
