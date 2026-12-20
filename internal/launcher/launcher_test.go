package launcher

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/zjccc1999/muguang-studio/internal/version"
)

const deadPID = 1<<30 - 1

// TestMain doubles as the fake Node process used by Start integration tests.
func TestMain(m *testing.M) {
	if os.Getenv("GO_WANT_LAUNCHER_HELPER") == "1" {
		os.Exit(runHelperProcess())
	}
	os.Exit(m.Run())
}

func runHelperProcess() int {
	fmt.Fprintf(os.Stdout, "HELPER_PID=%d\n", os.Getpid())
	if os.Getenv("LAUNCHER_HELPER_LOG_ENV") == "1" {
		wd, _ := os.Getwd()
		fmt.Fprintf(os.Stdout, "HELPER_CWD=%s\n", wd)
		for _, key := range []string{
			"APP_HOST", "APP_PORT", "APP_DATA_HOME", "DATA_DIR", "STORAGE_DIR",
			"SEED_DEMO", "LAUNCHER_HELPER_INHERITED",
		} {
			fmt.Fprintf(os.Stdout, "HELPER_ENV_%s=%s\n", key, os.Getenv(key))
		}
	}
	if raw := os.Getenv("LAUNCHER_HELPER_FLOOD"); raw != "" {
		n, _ := strconv.Atoi(raw)
		if n > 0 {
			fmt.Fprint(os.Stderr, strings.Repeat("Z", n))
			fmt.Fprintln(os.Stderr, "TAIL_END_MARKER")
		}
	}
	if raw := os.Getenv("LAUNCHER_HELPER_EXIT_IMMEDIATELY"); raw != "" {
		code, err := strconv.Atoi(raw)
		if err != nil {
			return 93
		}
		return code
	}

	port, ok := parseDigitsPort(os.Getenv("APP_PORT"))
	if !ok {
		fmt.Fprintf(os.Stderr, "HELPER_BAD_APP_PORT=%q\n", os.Getenv("APP_PORT"))
		return 91
	}
	healthy := os.Getenv("LAUNCHER_HELPER_UNHEALTHY") != "1"
	var once sync.Once
	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		if !healthy {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, "unhealthy")
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "ok")
		if raw := os.Getenv("LAUNCHER_HELPER_EXIT_AFTER_HEALTH"); raw != "" {
			code, _ := strconv.Atoi(raw)
			once.Do(func() {
				time.AfterFunc(500*time.Millisecond, func() { os.Exit(code) })
			})
		}
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	})
	ln, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		fmt.Fprintf(os.Stderr, "HELPER_LISTEN_ERROR=%v\n", err)
		return 92
	}
	srv := httptest.NewUnstartedServer(mux)
	srv.Listener = ln
	srv.Start()
	for {
		time.Sleep(time.Hour)
	}
}

type syncBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

type startResult struct {
	code int
	err  error
}

func runStartAsync(opts StartOptions) <-chan startResult {
	ch := make(chan startResult, 1)
	go func() {
		code, err := Start(opts)
		ch <- startResult{code: code, err: err}
	}()
	return ch
}

func awaitStart(t *testing.T, ch <-chan startResult, timeout time.Duration) startResult {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-time.After(timeout):
		t.Fatalf("Start did not return within %s", timeout)
		return startResult{}
	}
}

func waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if cond() {
			return
		}
		if !time.Now().Before(deadline) {
			t.Fatalf("timed out after %s waiting for %s", timeout, what)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve free port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		t.Fatalf("close temporary listener: %v", err)
	}
	return port
}

func portFromURL(t *testing.T, raw string) int {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("parse url %q: %v", raw, err)
	}
	_, portStr, err := net.SplitHostPort(u.Host)
	if err != nil {
		t.Fatalf("split host %q: %v", u.Host, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatalf("parse port %q: %v", portStr, err)
	}
	return port
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func newPortableRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "app", "server", "index.js"), "// fake backend entry for launcher tests\n")
	return root
}

func nodeBinaryName() string {
	if runtime.GOOS == "windows" {
		return "node.exe"
	}
	return "node"
}

func installFakeNode(t *testing.T, root string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatalf("read test executable %s: %v", exe, err)
	}
	dst := filepath.Join(root, "node", nodeBinaryName())
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		t.Fatalf("mkdir node dir: %v", err)
	}
	if err := os.WriteFile(dst, data, 0o755); err != nil {
		t.Fatalf("write fake node %s: %v", dst, err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(dst, 0o755); err != nil {
			t.Fatalf("chmod fake node: %v", err)
		}
	}
	return dst
}

func logValue(logText, key string) string {
	for _, line := range strings.Split(logText, "\n") {
		line = strings.TrimRight(line, "\r")
		prefix := key + "="
		if strings.HasPrefix(line, prefix) {
			return strings.TrimPrefix(line, prefix)
		}
	}
	return ""
}

func TestResolveRoot(t *testing.T) {
	flagDir := filepath.Join(t.TempDir(), "flagroot")
	envDir := filepath.Join(t.TempDir(), "envroot")
	t.Setenv("MUGUANG_ROOT", envDir)

	unclean := flagDir + string(os.PathSeparator) + "sub" + string(os.PathSeparator) + ".." + string(os.PathSeparator)
	if got := ResolveRoot(unclean); got != filepath.Clean(flagDir) {
		t.Fatalf("flag root: got %q, want %q", got, filepath.Clean(flagDir))
	}
	if got := ResolveRoot(""); got != filepath.Clean(envDir) {
		t.Fatalf("env root: got %q, want %q", got, filepath.Clean(envDir))
	}

	t.Setenv("MUGUANG_ROOT", "")
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	want := cleanAbs(filepath.Dir(exe))
	if got := ResolveRoot(""); got != want {
		t.Fatalf("executable root: got %q, want %q", got, want)
	}
}

func TestSelectPort(t *testing.T) {
	for _, preferred := range []int{0, -1, 65536, 999999} {
		port, err := SelectPort(preferred)
		if err != nil {
			t.Fatalf("SelectPort(%d): %v", preferred, err)
		}
		if port < defaultPort || port > defaultPort+portSearchSpan {
			t.Fatalf("SelectPort(%d) = %d, want within %d..%d", preferred, port, defaultPort, defaultPort+portSearchSpan)
		}
	}

	port, err := SelectPort(18500)
	if err != nil {
		t.Fatalf("SelectPort(18500): %v", err)
	}
	if port < 18500 || port > 18550 {
		t.Fatalf("SelectPort(18500) = %d, out of range", port)
	}
	ln, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		t.Fatalf("SelectPort returned non-bindable port %d: %v", port, err)
	}
	_ = ln.Close()

	// Hold a real listener and make sure SelectPort moves past it.
	var held net.Listener
	var heldPort int
	for i := 0; i < 100; i++ {
		candidate, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen ephemeral: %v", err)
		}
		p := candidate.Addr().(*net.TCPAddr).Port
		if p <= 65535-portSearchSpan-2 {
			held = candidate
			heldPort = p
			break
		}
		_ = candidate.Close()
	}
	if held == nil {
		t.Skip("ephemeral port range is too close to 65535")
	}
	defer held.Close()
	got, err := SelectPort(heldPort)
	if err != nil {
		t.Fatalf("SelectPort(%d) with occupied port: %v", heldPort, err)
	}
	if got == heldPort {
		t.Fatalf("SelectPort returned occupied port %d", heldPort)
	}
	if got < heldPort+1 || got > heldPort+portSearchSpan {
		t.Fatalf("SelectPort(%d) = %d, want %d..%d", heldPort, got, heldPort+1, heldPort+portSearchSpan)
	}
	probe, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(got)))
	if err != nil {
		t.Fatalf("selected port %d is not bindable: %v", got, err)
	}
	_ = probe.Close()
}

func TestIsHealthy(t *testing.T) {
	var mu sync.Mutex
	var seenPath string
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenPath = r.URL.Path
		mu.Unlock()
		if r.URL.Path != "/api/health" {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "ok")
	}))
	defer okSrv.Close()
	if !IsHealthy(portFromURL(t, okSrv.URL), 2*time.Second) {
		t.Fatal("expected healthy 200 server")
	}
	mu.Lock()
	if seenPath != "/api/health" {
		t.Fatalf("requested path %q, want /api/health", seenPath)
	}
	mu.Unlock()

	noContent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer noContent.Close()
	if !IsHealthy(portFromURL(t, noContent.URL), 2*time.Second) {
		t.Fatal("expected 204 to count as healthy")
	}

	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer failSrv.Close()
	if IsHealthy(portFromURL(t, failSrv.URL), 2*time.Second) {
		t.Fatal("expected 500 to be unhealthy")
	}

	notFound := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer notFound.Close()
	if IsHealthy(portFromURL(t, notFound.URL), 2*time.Second) {
		t.Fatal("expected 404 to be unhealthy")
	}

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	closedPort := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	if IsHealthy(closedPort, 500*time.Millisecond) {
		t.Fatal("expected closed port to be unhealthy")
	}
	if IsHealthy(0, time.Second) || IsHealthy(70000, time.Second) {
		t.Fatal("expected invalid ports to be unhealthy")
	}

	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(500 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer slow.Close()
	start := time.Now()
	if IsHealthy(portFromURL(t, slow.URL), 100*time.Millisecond) {
		t.Fatal("expected timeout to be unhealthy")
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("IsHealthy timeout took too long: %s", elapsed)
	}
}

func TestReadConfiguredPort(t *testing.T) {
	t.Run("environment priority", func(t *testing.T) {
		t.Setenv("MUGUANG_PORT", "9123")
		t.Setenv("APP_PORT", "9456")
		root := t.TempDir()
		if got := ReadConfiguredPort(root); got != 9123 {
			t.Fatalf("got %d, want 9123", got)
		}
		if got := ReadConfiguredPort(root); got == 0 {
			t.Fatal("port must be positive")
		}
	})

	t.Run("invalid MUGUANG_PORT falls through", func(t *testing.T) {
		t.Setenv("MUGUANG_PORT", "not-a-port")
		t.Setenv("APP_PORT", "9456")
		if got := ReadConfiguredPort(t.TempDir()); got != 9456 {
			t.Fatalf("got %d, want 9456", got)
		}
	})

	t.Run("default when env invalid or out of range", func(t *testing.T) {
		for _, pair := range [][2]string{{"0", "70000"}, {"-1", "abc"}, {"8787x", "  "}, {"+9000", "65536"}} {
			t.Setenv("MUGUANG_PORT", pair[0])
			t.Setenv("APP_PORT", pair[1])
			if got := ReadConfiguredPort(t.TempDir()); got != defaultPort {
				t.Fatalf("env (%q,%q): got %d, want %d", pair[0], pair[1], got, defaultPort)
			}
		}
	})

	t.Run("env overrides dotenv", func(t *testing.T) {
		t.Setenv("MUGUANG_PORT", "")
		t.Setenv("APP_PORT", "9246")
		root := t.TempDir()
		writeTestFile(t, filepath.Join(root, "app", ".env"), "APP_PORT=9555\n")
		if got := ReadConfiguredPort(root); got != 9246 {
			t.Fatalf("got %d, want env 9246", got)
		}
	})

	t.Run("dotenv order and parsing", func(t *testing.T) {
		t.Setenv("MUGUANG_PORT", "")
		t.Setenv("APP_PORT", "")
		root := t.TempDir()
		writeTestFile(t, filepath.Join(root, ".env"), "HOST=0.0.0.0\nAPP_PORT=9666\n")
		writeTestFile(t, filepath.Join(root, "app", ".env"), strings.Join([]string{
			"# APP_PORT=1111",
			"OTHER=APP_PORT=2222",
			"APP_PORT=notaport",
			"APP_PORT=0",
			"APP_PORT=70000",
			`APP_PORT="9777"`,
			"APP_PORT=9555",
		}, "\n"))
		if got := ReadConfiguredPort(root); got != 9555 {
			t.Fatalf("got %d, want 9555 from app/.env", got)
		}

		// app/.env has no valid value: fall back to Root/.env.
		writeTestFile(t, filepath.Join(root, "app", ".env"), "APP_PORT=abc\nAPP_PORT=99999\n")
		if got := ReadConfiguredPort(root); got != 9666 {
			t.Fatalf("got %d, want 9666 from root .env", got)
		}

		// Root/.env with malformed values falls back to 8787.
		writeTestFile(t, filepath.Join(root, ".env"), "APP_PORT=12abc\nAPP_PORT=\n# APP_PORT=9777\n")
		if got := ReadConfiguredPort(root); got != defaultPort {
			t.Fatalf("got %d, want default %d", got, defaultPort)
		}
	})

	t.Run("dotenv whitespace export and BOM", func(t *testing.T) {
		t.Setenv("MUGUANG_PORT", "")
		t.Setenv("APP_PORT", "")
		root := t.TempDir()
		writeTestFile(t, filepath.Join(root, "app", ".env"), "\ufeff  export APP_PORT = 9388 \r\nOTHER=x\r\n")
		if got := ReadConfiguredPort(root); got != 9388 {
			t.Fatalf("got %d, want 9388", got)
		}
	})

	t.Run("missing dotenv", func(t *testing.T) {
		t.Setenv("MUGUANG_PORT", "")
		t.Setenv("APP_PORT", "")
		if got := ReadConfiguredPort(t.TempDir()); got != defaultPort {
			t.Fatalf("got %d, want %d", got, defaultPort)
		}
	})
}

func TestLayoutAndAppResolution(t *testing.T) {
	root := t.TempDir()
	l := newLayout(root)
	checks := map[string]string{
		l.runtimeDir: filepath.Join(root, "runtime"),
		l.runDir:     filepath.Join(root, "runtime", "run"),
		l.logsDir:    filepath.Join(root, "runtime", "logs"),
		l.dataDir:    filepath.Join(root, "runtime", "data"),
		l.storageDir: filepath.Join(root, "runtime", "storage"),
		l.pidFile:    filepath.Join(root, "runtime", "run", "server.pid"),
		l.portFile:   filepath.Join(root, "runtime", "run", "server.port"),
		l.startFile:  filepath.Join(root, "runtime", "run", "server.started"),
		l.logFile:    filepath.Join(root, "runtime", "logs", "server.log"),
	}
	for got, want := range checks {
		if got != want {
			t.Fatalf("layout path %q, want %q", got, want)
		}
	}

	// Missing entry.
	if _, _, err := resolveApp(root); err == nil {
		t.Fatal("expected error for missing backend entry")
	}

	// Root/server/index.js fallback.
	writeTestFile(t, filepath.Join(root, "server", "index.js"), "// root layout\n")
	appRoot, entry, err := resolveApp(root)
	if err != nil {
		t.Fatalf("resolveApp fallback: %v", err)
	}
	if appRoot != root || entry != filepath.Join(root, "server", "index.js") {
		t.Fatalf("fallback got (%q,%q)", appRoot, entry)
	}

	// Root/app/server/index.js wins over Root/server/index.js.
	writeTestFile(t, filepath.Join(root, "app", "server", "index.js"), "// app layout\n")
	appRoot, entry, err = resolveApp(root)
	if err != nil {
		t.Fatalf("resolveApp app: %v", err)
	}
	if appRoot != filepath.Join(root, "app") || entry != filepath.Join(root, "app", "server", "index.js") {
		t.Fatalf("app layout got (%q,%q)", appRoot, entry)
	}
}

func TestFindNodePrecedenceAndFallback(t *testing.T) {
	root := t.TempDir()
	emptyBin := t.TempDir()
	t.Setenv("PATH", emptyBin)

	if _, err := findNode(root); err == nil || !strings.Contains(err.Error(), "Node.js executable not found") {
		t.Fatalf("expected clear missing-node error, got %v", err)
	}

	name := nodeBinaryName()
	paths := []string{
		filepath.Join(root, "runtime", "node", "bin", name),
		filepath.Join(root, ".runtime", "node", "bin", name),
		filepath.Join(root, "node", "bin", name),
		filepath.Join(root, "node", name),
	}
	for i, p := range paths {
		writeTestFile(t, p, "stub")
		got, err := findNode(root)
		if err != nil {
			t.Fatalf("findNode with candidate %d: %v", i, err)
		}
		if got != p {
			t.Fatalf("candidate %d: got %q, want %q", i, got, p)
		}
	}

	// PATH fallback when no bundled runtime exists.
	root2 := t.TempDir()
	pathDir := t.TempDir()
	pathNode := filepath.Join(pathDir, name)
	writeTestFile(t, pathNode, "stub")
	if runtime.GOOS != "windows" {
		if err := os.Chmod(pathNode, 0o755); err != nil {
			t.Fatalf("chmod: %v", err)
		}
	}
	t.Setenv("PATH", pathDir)
	got, err := findNode(root2)
	if err != nil {
		t.Fatalf("findNode PATH fallback: %v", err)
	}
	if got != pathNode {
		t.Fatalf("PATH fallback: got %q, want %q", got, pathNode)
	}
}

func TestBuildChildEnv(t *testing.T) {
	root := t.TempDir()
	l := newLayout(root)
	base := []string{
		"PATH=/usr/bin",
		"KEEP_ME=yes",
		"APP_HOST=0.0.0.0",
		"APP_PORT=1111",
		"APP_DATA_HOME=/old/runtime",
		"DATA_DIR=/old/data",
		"STORAGE_DIR=/old/storage",
		"SEED_DEMO=",
		"LAUNCHER_HELPER_INHERITED=inherited-value",
	}
	if runtime.GOOS == "windows" {
		base = append(base, "=C:=C:\\work", "app_port=2222")
	} else {
		base = append(base, "app_port=keep-on-unix")
	}
	env := buildChildEnv(base, l, 9311)
	counts := map[string]int{}
	values := map[string]string{}
	for _, kv := range env {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		key := kv[:idx]
		counts[key]++
		values[key] = kv[idx+1:]
	}
	for key, want := range map[string]string{
		"APP_HOST":                  "127.0.0.1",
		"APP_PORT":                  "9311",
		"APP_DATA_HOME":             l.runtimeDir,
		"DATA_DIR":                  l.dataDir,
		"STORAGE_DIR":               l.storageDir,
		"SEED_DEMO":                 "0",
		"KEEP_ME":                   "yes",
		"PATH":                      "/usr/bin",
		"LAUNCHER_HELPER_INHERITED": "inherited-value",
	} {
		if values[key] != want {
			t.Fatalf("env %s = %q, want %q", key, values[key], want)
		}
		if counts[key] != 1 {
			t.Fatalf("env %s appears %d times, want 1", key, counts[key])
		}
	}
	if runtime.GOOS == "windows" {
		if _, ok := values["app_port"]; ok {
			t.Fatal("windows env should deduplicate case-insensitive APP_PORT")
		}
	} else if values["app_port"] != "keep-on-unix" {
		t.Fatalf("unix case-sensitive env was altered: %q", values["app_port"])
	}

	// Existing non-empty SEED_DEMO is preserved, and empty it only once.
	base2 := []string{"SEED_DEMO=1"}
	env2 := buildChildEnv(base2, l, 9311)
	seedCount := 0
	seedVal := ""
	for _, kv := range env2 {
		if strings.HasPrefix(kv, "SEED_DEMO=") {
			seedCount++
			seedVal = strings.TrimPrefix(kv, "SEED_DEMO=")
		}
	}
	if seedCount != 1 || seedVal != "1" {
		t.Fatalf("SEED_DEMO preservation: count=%d val=%q", seedCount, seedVal)
	}
}

func TestReadLogTail(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "server.log")
	if got := readLogTail(filepath.Join(dir, "missing.log"), logTailLimit); got != "" {
		t.Fatalf("missing log tail = %q, want empty", got)
	}
	content := strings.Repeat("A", 3500) + "TAIL_MARK"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	tail := readLogTail(path, logTailLimit)
	if len(tail) > logTailLimit {
		t.Fatalf("tail length %d exceeds %d", len(tail), logTailLimit)
	}
	if !strings.HasSuffix(tail, "TAIL_MARK") {
		t.Fatalf("tail missing marker: %q", tail[len(tail)-20:])
	}
	wantA := logTailLimit - len("TAIL_MARK") + strings.Count("TAIL_MARK", "A")
	if strings.Count(tail, "A") != wantA {
		t.Fatalf("tail A count = %d, want %d", strings.Count(tail, "A"), wantA)
	}

	// Cut inside a multibyte rune at the window boundary.
	utf8Content := strings.Repeat("x", 99) + "中" + strings.Repeat("y", 1998)
	if err := os.WriteFile(path, []byte(utf8Content), 0o644); err != nil {
		t.Fatalf("write utf8: %v", err)
	}
	tail = readLogTail(path, logTailLimit)
	if !utf8.ValidString(tail) {
		t.Fatalf("tail is not valid UTF-8: %q", tail)
	}
	if len(tail) != 1998 || strings.Trim(tail, "y") != "" {
		t.Fatalf("unexpected UTF-8 boundary tail length=%d", len(tail))
	}
}

func TestGetStatusStaleAndLive(t *testing.T) {
	root := t.TempDir()
	l := newLayout(root)

	st := GetStatus(root)
	if st.Running || st.Healthy || st.PID != 0 || st.Port != 0 || st.URL != "" || st.Version != version.Version {
		t.Fatalf("missing files status = %+v", st)
	}

	writeTestFile(t, l.pidFile, strconv.Itoa(deadPID))
	writeTestFile(t, l.portFile, "8799\n")
	writeTestFile(t, l.startFile, "123456789")
	st = GetStatus(root)
	if st.Running || st.Healthy || st.PID != 0 {
		t.Fatalf("stale pid status = %+v", st)
	}
	if st.Port != 8799 || st.URL != "http://127.0.0.1:8799" || st.Version != version.Version {
		t.Fatalf("stale pid port/url/version = %+v", st)
	}

	writeTestFile(t, l.pidFile, "not-a-pid")
	writeTestFile(t, l.portFile, "70000")
	st = GetStatus(root)
	if st.Running || st.Healthy || st.PID != 0 || st.Port != 0 || st.URL != "" || st.Version != version.Version {
		t.Fatalf("malformed files status = %+v", st)
	}

	// Live PID (this test process) with a dead port: Running true, Healthy false.
	root2 := t.TempDir()
	l2 := newLayout(root2)
	writeTestFile(t, l2.pidFile, strconv.Itoa(os.Getpid()))
	closedPort := freePort(t)
	writeTestFile(t, l2.portFile, strconv.Itoa(closedPort))
	st = GetStatus(root2)
	if !st.Running || st.Healthy || st.PID != os.Getpid() || st.Port != closedPort {
		t.Fatalf("live unhealthy status = %+v", st)
	}
	if st.URL != fmt.Sprintf("http://127.0.0.1:%d", closedPort) || st.Version != version.Version {
		t.Fatalf("live unhealthy url/version = %+v", st)
	}
}

func TestStatusJSONTags(t *testing.T) {
	full, err := json.Marshal(Status{
		Running: true,
		Healthy: true,
		PID:     4321,
		Port:    8787,
		URL:     "http://127.0.0.1:8787",
		Version: "1.0.0",
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	s := string(full)
	for _, want := range []string{
		`"running":true`, `"healthy":true`, `"pid":4321`, `"port":8787`,
		`"url":"http://127.0.0.1:8787"`, `"launcherVersion":"1.0.0"`,
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("status JSON %s missing %s", s, want)
		}
	}
	empty, err := json.Marshal(Status{Version: "1.0.0"})
	if err != nil {
		t.Fatalf("marshal empty: %v", err)
	}
	es := string(empty)
	for _, absent := range []string{`"pid"`, `"port"`, `"url"`} {
		if strings.Contains(es, absent) {
			t.Fatalf("status JSON %s unexpectedly contains %s", es, absent)
		}
	}
	if !strings.Contains(es, `"launcherVersion":"1.0.0"`) {
		t.Fatalf("status JSON %s missing launcherVersion", es)
	}
}

func TestStopStaleAndNonNode(t *testing.T) {
	root := t.TempDir()
	l := newLayout(root)
	stopped, err := Stop(root)
	if stopped || err != nil {
		t.Fatalf("Stop on empty root = (%v,%v), want (false,nil)", stopped, err)
	}

	writeTestFile(t, l.pidFile, strconv.Itoa(deadPID))
	writeTestFile(t, l.startFile, "started")
	writeTestFile(t, l.portFile, "8787")
	stopped, err = Stop(root)
	if stopped || err != nil {
		t.Fatalf("Stop on stale files = (%v,%v), want (false,nil)", stopped, err)
	}
	for _, p := range []string{l.pidFile, l.startFile, l.portFile} {
		if _, statErr := os.Stat(p); !os.IsNotExist(statErr) {
			t.Fatalf("stale file %s was not removed (err=%v)", p, statErr)
		}
	}

	// Malformed pid file is stale state and gets cleaned.
	writeTestFile(t, l.pidFile, "garbage")
	writeTestFile(t, l.startFile, "started")
	writeTestFile(t, l.portFile, "8787")
	stopped, err = Stop(root)
	if stopped || err != nil {
		t.Fatalf("Stop on malformed pid = (%v,%v), want (false,nil)", stopped, err)
	}
	for _, p := range []string{l.pidFile, l.startFile, l.portFile} {
		if _, statErr := os.Stat(p); !os.IsNotExist(statErr) {
			t.Fatalf("malformed-state file %s was not removed", p)
		}
	}

	// A live non-node process must never be killed and its record stays intact.
	root2 := t.TempDir()
	l2 := newLayout(root2)
	myPID := os.Getpid()
	writeTestFile(t, l2.pidFile, strconv.Itoa(myPID))
	writeTestFile(t, l2.startFile, "started")
	writeTestFile(t, l2.portFile, strconv.Itoa(freePort(t)))
	stopped, err = Stop(root2)
	if stopped || err == nil {
		t.Fatalf("Stop on live non-node process = (%v,%v), want error", stopped, err)
	}
	if !strings.Contains(err.Error(), "stale PID") || !strings.Contains(err.Error(), "node") {
		t.Fatalf("non-node error not descriptive: %v", err)
	}
	if pid, ok := readPID(l2.pidFile); !ok || pid != myPID {
		t.Fatal("Stop modified PID file after refusing non-node process")
	}
	if !processAlive(myPID) {
		t.Fatal("test process should still be alive")
	}
}

func TestStartErrorsForMissingEntryAndNode(t *testing.T) {
	t.Setenv("MUGUANG_NO_BROWSER", "1")

	// Missing backend entry (no existing PID record).
	root := t.TempDir()
	code, err := Start(StartOptions{Root: root, Port: freePort(t), NoBrowser: true, HealthTimeout: 100 * time.Millisecond})
	if code != 1 || err == nil || !strings.Contains(err.Error(), "backend entry not found") {
		t.Fatalf("missing entry: code=%d err=%v", code, err)
	}

	// Entry present, no bundled Node and empty PATH.
	root2 := newPortableRoot(t)
	t.Setenv("PATH", t.TempDir())
	code, err = Start(StartOptions{Root: root2, Port: freePort(t), NoBrowser: true, HealthTimeout: 100 * time.Millisecond})
	if code != 1 || err == nil || !strings.Contains(err.Error(), "Node.js executable not found") {
		t.Fatalf("missing node: code=%d err=%v", code, err)
	}
}

func TestStartRefusesLiveUnhealthyInstance(t *testing.T) {
	t.Setenv("MUGUANG_NO_BROWSER", "1")
	root := t.TempDir()
	l := newLayout(root)
	myPID := os.Getpid()
	writeTestFile(t, l.pidFile, strconv.Itoa(myPID))
	writeTestFile(t, l.portFile, strconv.Itoa(freePort(t)))
	writeTestFile(t, l.startFile, "keep-me")

	var out syncBuffer
	code, err := Start(StartOptions{
		Root:          root,
		Port:          freePort(t),
		NoBrowser:     true,
		HealthTimeout: 300 * time.Millisecond,
		Out:           &out,
	})
	if code != 1 || err == nil || !strings.Contains(err.Error(), "not healthy") {
		t.Fatalf("Start with live unhealthy instance: code=%d err=%v", code, err)
	}
	if out.String() != "" {
		t.Fatalf("unexpected output: %q", out.String())
	}
	if pid, ok := readPID(l.pidFile); !ok || pid != myPID {
		t.Fatal("Start altered live PID record")
	}
	if raw, readErr := os.ReadFile(l.startFile); readErr != nil || string(raw) != "keep-me" {
		t.Fatalf("Start altered start file: %q err=%v", string(raw), readErr)
	}
	if !processAlive(myPID) {
		t.Fatal("Start must not kill the live recorded process")
	}
}

func TestStartFailureIncludesLogTail(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test skipped in -short")
	}
	t.Setenv("MUGUANG_NO_BROWSER", "1")
	root := newPortableRoot(t)
	installFakeNode(t, root)
	t.Setenv("GO_WANT_LAUNCHER_HELPER", "1")
	t.Setenv("LAUNCHER_HELPER_EXIT_IMMEDIATELY", "9")
	t.Setenv("LAUNCHER_HELPER_FLOOD", "2500")

	port := freePort(t)
	begin := time.Now()
	code, err := Start(StartOptions{Root: root, Port: port, NoBrowser: true, HealthTimeout: 8 * time.Second})
	elapsed := time.Since(begin)
	if code != 1 || err == nil {
		t.Fatalf("early-exit backend: code=%d err=%v", code, err)
	}
	if elapsed > 6*time.Second {
		t.Fatalf("early child exit was not detected promptly: %s", elapsed)
	}
	msg := err.Error()
	if !strings.Contains(msg, "TAIL_END_MARKER") {
		t.Fatalf("error missing log tail marker: %s", msg)
	}
	if !strings.Contains(msg, "server.log") {
		t.Fatalf("error missing log path: %s", msg)
	}
	if count := strings.Count(msg, "Z"); count == 0 || count > logTailLimit {
		t.Fatalf("log tail not bounded to ~%d bytes: Z count=%d", logTailLimit, count)
	}
	l := newLayout(root)
	for _, p := range []string{l.pidFile, l.startFile} {
		if _, statErr := os.Stat(p); !os.IsNotExist(statErr) {
			t.Fatalf("run file %s was not cleaned after startup failure (err=%v)", p, statErr)
		}
	}
}

func TestStartHealthTimeoutKillsChild(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test skipped in -short")
	}
	t.Setenv("MUGUANG_NO_BROWSER", "1")
	root := newPortableRoot(t)
	installFakeNode(t, root)
	l := newLayout(root)
	t.Setenv("GO_WANT_LAUNCHER_HELPER", "1")
	t.Setenv("LAUNCHER_HELPER_UNHEALTHY", "1")
	t.Cleanup(func() { _, _ = Stop(root) })

	port := freePort(t)
	begin := time.Now()
	code, err := Start(StartOptions{Root: root, Port: port, NoBrowser: true, HealthTimeout: 700 * time.Millisecond})
	elapsed := time.Since(begin)
	if code != 1 || err == nil {
		t.Fatalf("unhealthy backend: code=%d err=%v", code, err)
	}
	if !strings.Contains(err.Error(), "did not become healthy") {
		t.Fatalf("error missing health timeout context: %v", err)
	}
	if !strings.Contains(err.Error(), "HELPER_PID=") {
		t.Fatalf("error missing log tail with helper output: %v", err)
	}
	if elapsed > 12*time.Second {
		t.Fatalf("health failure cleanup took too long: %s", elapsed)
	}
	logRaw, readErr := os.ReadFile(l.logFile)
	if readErr != nil {
		t.Fatalf("read server log: %v", readErr)
	}
	helperPIDStr := logValue(string(logRaw), "HELPER_PID")
	helperPID, convErr := strconv.Atoi(helperPIDStr)
	if convErr != nil || helperPID <= 0 {
		t.Fatalf("helper PID not found in log: %q (%v)", helperPIDStr, convErr)
	}
	waitFor(t, 2*time.Second, "helper process exit", func() bool { return !processAlive(helperPID) })
	for _, p := range []string{l.pidFile, l.startFile} {
		if _, statErr := os.Stat(p); !os.IsNotExist(statErr) {
			t.Fatalf("run file %s was not cleaned after health failure (err=%v)", p, statErr)
		}
	}
}

func TestStartReturnsChildExitCodeAfterHealthy(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test skipped in -short")
	}
	t.Setenv("MUGUANG_NO_BROWSER", "1")
	root := newPortableRoot(t)
	installFakeNode(t, root)
	l := newLayout(root)
	t.Setenv("GO_WANT_LAUNCHER_HELPER", "1")
	t.Setenv("LAUNCHER_HELPER_EXIT_AFTER_HEALTH", "7")

	port := freePort(t)
	var out syncBuffer
	ch := runStartAsync(StartOptions{Root: root, Port: port, NoBrowser: true, HealthTimeout: 8 * time.Second, Out: &out})
	r := awaitStart(t, ch, 12*time.Second)
	if r.err != nil || r.code != 7 {
		t.Fatalf("Start after healthy child exit = (%d,%v), want (7,nil)", r.code, r.err)
	}
	wantLine := fmt.Sprintf("Muguang Studio started: http://127.0.0.1:%d (PID ", port)
	if !strings.Contains(out.String(), wantLine) {
		t.Fatalf("output %q missing %q", out.String(), wantLine)
	}
	for _, p := range []string{l.pidFile, l.startFile} {
		if _, statErr := os.Stat(p); !os.IsNotExist(statErr) {
			t.Fatalf("run file %s was not removed after normal child exit (err=%v)", p, statErr)
		}
	}
	if raw, readErr := os.ReadFile(l.portFile); readErr != nil || strings.TrimSpace(string(raw)) != strconv.Itoa(port) {
		t.Fatalf("port file should be retained after normal exit: %q err=%v", string(raw), readErr)
	}
	st := GetStatus(root)
	if st.Running || st.Healthy || st.PID != 0 {
		t.Fatalf("status after exit = %+v", st)
	}
	if st.Port != port || st.URL != fmt.Sprintf("http://127.0.0.1:%d", port) || st.Version != version.Version {
		t.Fatalf("status port/url/version after exit = %+v", st)
	}
}

func TestStartIntegrationLifecycle(t *testing.T) {
	if testing.Short() {
		t.Skip("integration test skipped in -short")
	}
	t.Setenv("MUGUANG_NO_BROWSER", "1")
	root := newPortableRoot(t)
	installFakeNode(t, root)
	l := newLayout(root)
	preexisting := "PREEXISTING_LOG_LINE\n"
	writeTestFile(t, l.logFile, preexisting)

	t.Setenv("GO_WANT_LAUNCHER_HELPER", "1")
	t.Setenv("LAUNCHER_HELPER_LOG_ENV", "1")
	t.Setenv("LAUNCHER_HELPER_INHERITED", "inherited-value")
	t.Setenv("SEED_DEMO", "")
	t.Setenv("APP_PORT", "1111")
	t.Setenv("APP_HOST", "0.0.0.0")
	t.Setenv("APP_DATA_HOME", "/old/runtime")
	t.Setenv("DATA_DIR", "/old/data")
	t.Setenv("STORAGE_DIR", "/old/storage")

	port := freePort(t)
	var out syncBuffer
	ch := runStartAsync(StartOptions{
		Root:          root,
		Port:          port,
		NoBrowser:     true,
		HealthTimeout: 10 * time.Second,
		Out:           &out,
	})
	t.Cleanup(func() { _, _ = Stop(root) })

	waitFor(t, 8*time.Second, "healthy instance", func() bool {
		st := GetStatus(root)
		return st.Running && st.Healthy
	})
	wantStarted := fmt.Sprintf("Muguang Studio started: http://127.0.0.1:%d (PID ", port)
	waitFor(t, 3*time.Second, "started line", func() bool {
		return strings.Contains(out.String(), wantStarted)
	})

	pid, ok := readPID(l.pidFile)
	if !ok || pid <= 0 {
		t.Fatalf("invalid pid file (ok=%v pid=%d)", ok, pid)
	}
	portRaw, err := os.ReadFile(l.portFile)
	if err != nil || strings.TrimSpace(string(portRaw)) != strconv.Itoa(port) {
		t.Fatalf("port file = %q err=%v, want %d", string(portRaw), err, port)
	}
	startedRaw, err := os.ReadFile(l.startFile)
	if err != nil || strings.TrimSpace(string(startedRaw)) == "" {
		t.Fatalf("start file empty or missing: %q err=%v", string(startedRaw), err)
	}
	st := GetStatus(root)
	if !st.Running || !st.Healthy || st.PID != pid || st.Port != port {
		t.Fatalf("status = %+v, want running healthy pid=%d port=%d", st, pid, port)
	}
	if st.URL != fmt.Sprintf("http://127.0.0.1:%d", port) || st.Version != version.Version {
		t.Fatalf("status url/version = %+v", st)
	}

	// Shutdown triggered by the helper once health has been observed.
	select {
	case r := <-ch:
		t.Fatalf("Start returned while child should still be running: %+v", r)
	default:
	}

	var logText string
	waitFor(t, 3*time.Second, "helper log markers", func() bool {
		raw, readErr := os.ReadFile(l.logFile)
		if readErr != nil {
			return false
		}
		logText = string(raw)
		return strings.Contains(logText, "HELPER_ENV_STORAGE_DIR=")
	})
	if !strings.HasPrefix(logText, preexisting) {
		t.Fatal("server.log was truncated instead of appended")
	}
	if !utf8.ValidString(logText) {
		t.Fatal("server.log is not valid UTF-8")
	}
	for key, want := range map[string]string{
		"HELPER_ENV_APP_HOST":                  "127.0.0.1",
		"HELPER_ENV_APP_PORT":                  strconv.Itoa(port),
		"HELPER_ENV_APP_DATA_HOME":             l.runtimeDir,
		"HELPER_ENV_DATA_DIR":                  l.dataDir,
		"HELPER_ENV_STORAGE_DIR":               l.storageDir,
		"HELPER_ENV_SEED_DEMO":                 "0",
		"HELPER_ENV_LAUNCHER_HELPER_INHERITED": "inherited-value",
	} {
		if got := logValue(logText, key); got != want {
			t.Fatalf("child %s = %q, want %q", key, got, want)
		}
	}
	gotCWD := logValue(logText, "HELPER_CWD")
	wantCWD, err := os.Stat(filepath.Join(root, "app"))
	if err != nil {
		t.Fatalf("stat app dir: %v", err)
	}
	gotCWDInfo, err := os.Stat(gotCWD)
	if err != nil || !os.SameFile(wantCWD, gotCWDInfo) {
		t.Fatalf("child cwd = %q (err=%v), want %q", gotCWD, err, filepath.Join(root, "app"))
	}

	for _, dir := range []string{l.runDir, l.logsDir, l.dataDir, l.storageDir} {
		info, statErr := os.Stat(dir)
		if statErr != nil || !info.IsDir() {
			t.Fatalf("runtime dir %s missing or not a directory (err=%v)", dir, statErr)
		}
	}

	// A second Start detects the healthy instance and returns 0 immediately.
	var out2 syncBuffer
	ch2 := runStartAsync(StartOptions{
		Root:          root,
		Port:          freePort(t),
		NoBrowser:     true,
		HealthTimeout: 3 * time.Second,
		Out:           &out2,
	})
	r2 := awaitStart(t, ch2, 5*time.Second)
	if r2.code != 0 || r2.err != nil {
		t.Fatalf("second Start = (%d,%v), want (0,nil)", r2.code, r2.err)
	}
	if !strings.Contains(out2.String(), "already running") || !strings.Contains(out2.String(), strconv.Itoa(pid)) {
		t.Fatalf("second Start output = %q", out2.String())
	}
	if st2 := GetStatus(root); st2.PID != pid || !st2.Running {
		t.Fatalf("second Start changed instance: %+v", st2)
	}

	// Stop kills the managed helper; Start unblocks with a non-zero code and no error.
	stopped, err := Stop(root)
	if err != nil || !stopped {
		t.Fatalf("Stop = (%v,%v), want (true,nil)", stopped, err)
	}
	r := awaitStart(t, ch, 8*time.Second)
	if r.err != nil {
		t.Fatalf("Start returned error after Stop: %v", r.err)
	}
	if r.code == 0 {
		t.Fatalf("Start returned exit code 0 after Stop killed child, want non-zero")
	}
	for _, p := range []string{l.pidFile, l.startFile, l.portFile} {
		if _, statErr := os.Stat(p); !os.IsNotExist(statErr) {
			t.Fatalf("run file %s not removed by Stop (err=%v)", p, statErr)
		}
	}
	st3 := GetStatus(root)
	if st3.Running || st3.Healthy || st3.PID != 0 || st3.Port != 0 || st3.URL != "" {
		t.Fatalf("status after Stop = %+v", st3)
	}
	stopped, err = Stop(root)
	if stopped || err != nil {
		t.Fatalf("second Stop = (%v,%v), want (false,nil)", stopped, err)
	}
}
