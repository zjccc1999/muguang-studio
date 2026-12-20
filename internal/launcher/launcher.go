// Package launcher implements the portable Muguang Studio supervisor and
// process manager using only the Go standard library.
package launcher

import (
	"bufio"
	"context"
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
	"time"

	"github.com/zjccc1999/muguang-studio/internal/version"
)

const (
	defaultPort                  = 8787
	portSearchSpan               = 50
	defaultHealthTimeout         = 30 * time.Second
	existingHealthProbeCap       = 2 * time.Second
	healthPollInterval           = 250 * time.Millisecond
	healthProbeTimeout           = 1 * time.Second
	logTailLimit                 = 2000
	envFileReadLimit       int64 = 256 * 1024
)

// StartOptions controls Start.
type StartOptions struct {
	Root          string
	Port          int
	NoBrowser     bool
	HealthTimeout time.Duration
	Out           io.Writer
}

// Status describes the managed instance recorded under a portable root.
type Status struct {
	Running bool   `json:"running"`
	Healthy bool   `json:"healthy"`
	PID     int    `json:"pid,omitempty"`
	Port    int    `json:"port,omitempty"`
	URL     string `json:"url,omitempty"`
	Version string `json:"launcherVersion"`
}

type layout struct {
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

func newLayout(root string) layout {
	runtimeDir := filepath.Join(root, "runtime")
	runDir := filepath.Join(runtimeDir, "run")
	logsDir := filepath.Join(runtimeDir, "logs")
	return layout{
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

func (l layout) ensureDirs() error {
	for _, dir := range []string{l.runDir, l.logsDir, l.dataDir, l.storageDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("muguang launcher: create directory %s: %w", dir, err)
		}
	}
	return nil
}

// removeRunFiles deletes the runtime state files. Missing files are ignored;
// other failures are joined and returned.
func (l layout) removeRunFiles(includePort bool) error {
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

// ResolveRoot returns the portable root: flagRoot if non-empty, else
// MUGUANG_ROOT, else the directory containing the current executable.
func ResolveRoot(flagRoot string) string {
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

// SelectPort finds a bindable 127.0.0.1 TCP4 port in preferred..preferred+50.
// An invalid preferred port falls back to 8787.
func SelectPort(preferred int) (int, error) {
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
	return 0, fmt.Errorf("muguang launcher: no bindable port on 127.0.0.1 in range %d-%d", start, end)
}

// IsHealthy reports whether GET http://127.0.0.1:<port>/api/health returns 2xx.
func IsHealthy(port int, timeout time.Duration) bool {
	if !validPort(port) {
		return false
	}
	if timeout <= 0 {
		timeout = time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	url := fmt.Sprintf("http://127.0.0.1:%d/api/health", port)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return false
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.StatusCode >= 200 && resp.StatusCode < 300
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
			line = strings.TrimPrefix(line, "\ufeff")
			line = strings.TrimSpace(line)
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

// ReadConfiguredPort resolves the preferred port from MUGUANG_PORT, APP_PORT,
// Root/app/.env, Root/.env (APP_PORT=<digits> only), then 8787.
// File contents are never logged or exposed.
func ReadConfiguredPort(root string) int {
	if port, ok := parseDigitsPort(os.Getenv("MUGUANG_PORT")); ok {
		return port
	}
	if port, ok := parseDigitsPort(os.Getenv("APP_PORT")); ok {
		return port
	}
	root = ResolveRoot(root)
	if port, ok := readEnvFilePort(filepath.Join(root, "app", ".env")); ok {
		return port
	}
	if port, ok := readEnvFilePort(filepath.Join(root, ".env")); ok {
		return port
	}
	return defaultPort
}

func isRegularFile(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.Mode().IsRegular()
}

func resolveApp(root string) (string, string, error) {
	appRoot := filepath.Join(root, "app")
	entry := filepath.Join(appRoot, "server", "index.js")
	if isRegularFile(entry) {
		return appRoot, entry, nil
	}
	altEntry := filepath.Join(root, "server", "index.js")
	if isRegularFile(altEntry) {
		return root, altEntry, nil
	}
	return "", "", fmt.Errorf("muguang launcher: backend entry not found; checked %s and %s", entry, altEntry)
}

func nodeCandidates(root string) []string {
	if runtime.GOOS == "windows" {
		dirs := [][2]string{
			{"node", ""},
			{"node", "bin"},
			{".runtime", filepath.Join("node", "bin")},
			{"runtime", filepath.Join("node", "bin")},
		}
		out := make([]string, 0, len(dirs)*2)
		for _, d := range dirs {
			base := filepath.Join(root, d[0], d[1])
			// Prefer the native .exe name, but also probe the literal
			// extensionless path from the portable layout contract.
			out = append(out, filepath.Join(base, "node.exe"), filepath.Join(base, "node"))
		}
		return out
	}
	dirs := [][2]string{
		{"node", ""},
		{"node", "bin"},
		{".runtime", filepath.Join("node", "bin")},
		{"runtime", filepath.Join("node", "bin")},
	}
	out := make([]string, 0, len(dirs))
	for _, d := range dirs {
		out = append(out, filepath.Join(root, d[0], d[1], "node"))
	}
	return out
}

func findNode(root string) (string, error) {
	for _, candidate := range nodeCandidates(root) {
		if isRegularFile(candidate) {
			return candidate, nil
		}
	}
	if path, err := exec.LookPath("node"); err == nil {
		return path, nil
	}
	if runtime.GOOS == "windows" {
		return "", fmt.Errorf("muguang launcher: Node.js executable not found; checked node\\node.exe, node\\bin\\node.exe, .runtime\\node\\bin\\node.exe, runtime\\node\\bin\\node.exe under %s and node in PATH", root)
	}
	return "", fmt.Errorf("muguang launcher: Node.js executable not found; checked node/node, node/bin/node, .runtime/node/bin/node, runtime/node/bin/node under %s and node in PATH", root)
}

func envKeyEqual(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func buildChildEnv(base []string, l layout, port int) []string {
	overrides := map[string]string{
		"APP_HOST":      "127.0.0.1",
		"APP_PORT":      strconv.Itoa(port),
		"APP_DATA_HOME": l.runtimeDir,
		"DATA_DIR":      l.dataDir,
		"STORAGE_DIR":   l.storageDir,
	}
	out := make([]string, 0, len(base)+6)
	hasSeedDemo := false
	for _, kv := range base {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			// Preserve Windows drive pseudo-variables such as "=C:=C:\...".
			out = append(out, kv)
			continue
		}
		key := kv[:idx]
		skip := false
		for name := range overrides {
			if envKeyEqual(key, name) {
				skip = true
				break
			}
		}
		if skip {
			continue
		}
		if envKeyEqual(key, "SEED_DEMO") {
			if strings.TrimSpace(kv[idx+1:]) == "" {
				continue
			}
			hasSeedDemo = true
		}
		out = append(out, kv)
	}
	if !hasSeedDemo {
		out = append(out, "SEED_DEMO=0")
	}
	out = append(out,
		"APP_HOST="+overrides["APP_HOST"],
		"APP_PORT="+overrides["APP_PORT"],
		"APP_DATA_HOME="+overrides["APP_DATA_HOME"],
		"DATA_DIR="+overrides["DATA_DIR"],
		"STORAGE_DIR="+overrides["STORAGE_DIR"],
	)
	return out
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
	v := strings.TrimSpace(os.Getenv("MUGUANG_NO_BROWSER"))
	return !strings.EqualFold(v, "1")
}

// GetStatus reports the recorded process and backend health without exposing
// filesystem or platform errors.
func GetStatus(root string) Status {
	root = ResolveRoot(root)
	l := newLayout(root)
	st := Status{Version: version.Version}
	pid, hasPID := readPID(l.pidFile)
	alive := hasPID && processAlive(pid)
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
		st.Healthy = IsHealthy(port, time.Second)
	}
	return st
}

func waitProcessExit(pid int, timeout time.Duration) bool {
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

// Stop terminates the launcher-managed Node instance recorded under root.
func Stop(root string) (bool, error) {
	root = ResolveRoot(root)
	l := newLayout(root)
	pid, ok := readPID(l.pidFile)
	if !ok || !processAlive(pid) {
		if err := l.removeRunFiles(true); err != nil {
			return false, fmt.Errorf("muguang launcher: cleanup stale run files: %w", err)
		}
		return false, nil
	}
	if !processLooksLikeNode(pid) {
		if !processAlive(pid) {
			if err := l.removeRunFiles(true); err != nil {
				return false, fmt.Errorf("muguang launcher: cleanup stale run files: %w", err)
			}
			return false, nil
		}
		return false, fmt.Errorf("muguang launcher: PID %d is alive but its process name does not contain \"node\" (stale PID file %s); refusing to stop it", pid, l.pidFile)
	}
	if err := terminateProcess(pid, false); err != nil {
		return false, fmt.Errorf("muguang launcher: stop PID %d: %w", pid, err)
	}
	if err := l.removeRunFiles(true); err != nil {
		return true, fmt.Errorf("muguang launcher: stopped PID %d but failed to clean run files: %w", pid, err)
	}
	return true, nil
}

func readLogTail(path string, limit int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		return ""
	}
	size := info.Size()
	offset := int64(0)
	if size > limit {
		offset = size - limit
	}
	buf := make([]byte, size-offset)
	n, err := f.ReadAt(buf, offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return ""
	}
	buf = buf[:n]
	if offset > 0 {
		// Avoid starting in the middle of a UTF-8 rune.
		for len(buf) > 0 && buf[0]&0xC0 == 0x80 {
			buf = buf[1:]
		}
	}
	return strings.TrimRight(string(buf), "\r\n")
}

func waitForHealthy(port int, timeout time.Duration, waitCh <-chan error) (healthy bool, exited bool, waitErr error) {
	deadline := time.Now().Add(timeout)
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return false, false, nil
		}
		probe := healthProbeTimeout
		if probe > remaining {
			probe = remaining
		}
		if probe > 0 && IsHealthy(port, probe) {
			return true, false, nil
		}
		remaining = time.Until(deadline)
		if remaining <= 0 {
			return false, false, nil
		}
		sleep := healthPollInterval
		if sleep > remaining {
			sleep = remaining
		}
		timer := time.NewTimer(sleep)
		select {
		case err := <-waitCh:
			timer.Stop()
			return false, true, err
		case <-timer.C:
		}
	}
}

func startupFailureError(port int, pid int, timeout time.Duration, exited bool, waitErr error, logPath string, tail string) error {
	var b strings.Builder
	fmt.Fprintf(&b, "muguang launcher: backend did not become healthy at %s/api/health within %s (PID %d)", urlForPort(port), timeout, pid)
	if exited && waitErr != nil {
		fmt.Fprintf(&b, "; process exited: %v", waitErr)
	}
	if tail != "" {
		fmt.Fprintf(&b, "; log tail from %s:\n%s", logPath, tail)
	} else {
		fmt.Fprintf(&b, "; log is empty: %s", logPath)
	}
	return errors.New(b.String())
}

// Start launches the bundled Node backend and blocks until that child exits.
// If a recorded live, healthy instance already exists, Start returns 0 at once.
func Start(opts StartOptions) (int, error) {
	root := ResolveRoot(opts.Root)
	l := newLayout(root)
	if err := l.ensureDirs(); err != nil {
		return 1, err
	}
	timeout := opts.HealthTimeout
	if timeout <= 0 {
		timeout = defaultHealthTimeout
	}

	// Existing instance check: never kill a live process we did not just start.
	if pid, ok := readPID(l.pidFile); ok && processAlive(pid) {
		port := readPortFile(l.portFile)
		probe := timeout
		if probe > existingHealthProbeCap {
			probe = existingHealthProbeCap
		}
		if port > 0 && IsHealthy(port, probe) {
			if opts.Out != nil {
				fmt.Fprintf(opts.Out, "Muguang Studio already running: %s (PID %d)\n", urlForPort(port), pid)
			}
			if shouldOpenBrowser(opts.NoBrowser) {
				openBrowser(urlForPort(port) + "/")
			}
			return 0, nil
		}
		return 1, fmt.Errorf("muguang launcher: existing process (PID %d) is alive but not healthy on port %d; refusing to start another instance", pid, port)
	}

	if err := l.removeRunFiles(true); err != nil {
		return 1, fmt.Errorf("muguang launcher: cleanup stale run files: %w", err)
	}

	appRoot, entry, err := resolveApp(root)
	if err != nil {
		return 1, err
	}
	node, err := findNode(root)
	if err != nil {
		return 1, err
	}

	preferred := opts.Port
	if preferred == 0 {
		preferred = ReadConfiguredPort(root)
	}
	port, err := SelectPort(preferred)
	if err != nil {
		return 1, err
	}
	if err := os.WriteFile(l.portFile, []byte(strconv.Itoa(port)), 0o644); err != nil {
		return 1, fmt.Errorf("muguang launcher: write %s: %w", l.portFile, err)
	}

	logFile, err := os.OpenFile(l.logFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return 1, fmt.Errorf("muguang launcher: open log %s: %w", l.logFile, err)
	}

	cmd := exec.Command(node, entry)
	cmd.Dir = appRoot
	cmd.Env = buildChildEnv(os.Environ(), l, port)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	configureCommand(cmd)

	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		_ = l.removeRunFiles(false)
		return 1, fmt.Errorf("muguang launcher: start %s %s: %w", node, entry, err)
	}
	_ = logFile.Close()
	pid := cmd.Process.Pid

	abort := func(cause error) (int, error) {
		_ = terminateProcess(pid, true)
		_ = cmd.Wait()
		_ = l.removeRunFiles(false)
		return 1, cause
	}
	if err := os.WriteFile(l.pidFile, []byte(strconv.Itoa(pid)), 0o644); err != nil {
		return abort(fmt.Errorf("muguang launcher: write %s: %w", l.pidFile, err))
	}
	started := strconv.FormatInt(time.Now().UnixNano(), 10)
	if err := os.WriteFile(l.startFile, []byte(started), 0o644); err != nil {
		return abort(fmt.Errorf("muguang launcher: write %s: %w", l.startFile, err))
	}

	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	healthy, exited, waitErr := waitForHealthy(port, timeout, waitCh)
	if !healthy {
		if !exited {
			_ = terminateProcess(pid, true)
			select {
			case waitErr = <-waitCh:
				exited = true
			case <-time.After(3 * time.Second):
			}
		}
		_ = l.removeRunFiles(false)
		tail := readLogTail(l.logFile, logTailLimit)
		return 1, startupFailureError(port, pid, timeout, exited, waitErr, l.logFile, tail)
	}

	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "Muguang Studio started: %s (PID %d)\n", urlForPort(port), pid)
	}
	if shouldOpenBrowser(opts.NoBrowser) {
		openBrowser(urlForPort(port) + "/")
	}

	// The health goroutine still owns the single cmd.Wait call.
	waitErr = <-waitCh
	// Normal exit: remove pid/start, keep server.port like the legacy launcher.
	_ = l.removeRunFiles(false)
	if waitErr == nil {
		return 0, nil
	}
	var exitErr *exec.ExitError
	if errors.As(waitErr, &exitErr) {
		return exitErr.ExitCode(), nil
	}
	return 1, waitErr
}
