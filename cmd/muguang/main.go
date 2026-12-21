package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/zjccc1999/muguang-studio/internal/backend"
	"github.com/zjccc1999/muguang-studio/internal/desktop"
	"github.com/zjccc1999/muguang-studio/internal/updater"
	"github.com/zjccc1999/muguang-studio/internal/version"
)

const (
	helpSuggestion   = "Run 'muguang help' for usage."
	updateTimeout    = 20 * time.Second
	maxNotesRunes    = 800
	desktopTrayTitle = "幕光工作室"
)

const helpText = `Muguang Studio Go - 内嵌后端、运行控制与版本检查 / embedded backend, status and update check

Go 版已内嵌完整后端，直接运行 muguang 即可提供全部 HTTP 服务，无需 Node.js 或旧 launcher。
The Go edition embeds the backend; no Node.js runtime or launcher is required.

用法 / Usage:
  muguang [command] [flags]
  muguang                      等同 muguang start（默认命令 / default）

命令 / Commands:
  start [--root DIR] [--port N] [--no-browser] [--no-tray] [--tray]
        启动内嵌 Go 后端并阻塞运行，直到收到 Ctrl+C / SIGTERM。Run the embedded Go backend.
        Windows 默认进入桌面托盘模式：系统托盘 + 独立应用窗口 + 右键菜单（打开/隐藏/退出），
        无需再加 --tray。Windows defaults to the desktop tray with a dedicated app window.
        --no-tray 关闭桌面托盘，回退普通前台 + 默认浏览器模式；--tray 仍可显式启用。
        --no-browser 或 MUGUANG_NO_BROWSER=1 不自动打开独立窗口/浏览器；托盘仍常驻。
        --port 未指定时依次读取 MUGUANG_PORT / APP_PORT / .env / 8787。
        环境变量：MUGUANG_TRAY=1 等同 --tray（兼容）；MUGUANG_TRAY=0 或
        MUGUANG_NO_TRAY=1 关闭 Windows 默认托盘。非 Windows 平台默认普通前台，
        显式 --tray / MUGUANG_TRAY=1 会提示并回退普通前台模式。
  stop [--root DIR]
        停止该根目录下由 muguang 启动的 Go 后端进程。Stop the managed Go backend.
  status [--root DIR] [--json]
        显示运行与健康状态；仅 healthy 时退出 0。Show running and health state.
        --json 只输出 JSON，适合脚本调用。
  version
        输出 Go 版版本。Print the Go edition version.
  check-update [--json] [--repo OWNER/REPO] [--api-base URL]
        只检查稳定 Go Release；it does not download or replace files.
  help
        显示本帮助。Show this help.

旧式顶层开关 / Legacy top-level switches:
  --stop  --status  --help  -h  --version  -version

根目录 / Root selection:
  --root DIR 优先于 MUGUANG_ROOT；都未设置时用可执行文件所在目录。
  --root DIR overrides MUGUANG_ROOT; otherwise the executable's directory is used.

运行目录 / Runtime layout:
  runtime/run/server.pid|server.started|server.port  运行状态文件 / run state
  runtime/logs/server.log                             服务日志 / server log
  runtime/data, runtime/storage                       数据库与媒体 / data and media
  runtime/desktop-profile                             Windows 托盘应用窗口配置 / app window profile

Portable install / 便携安装:
  1. 将 muguang-go-windows-amd64.exe（或对应平台二进制）放到任意目录。
  2. 在该目录运行 .\muguang-go-windows-amd64.exe start（Windows 也可直接双击进入托盘桌面模式）
     Linux/macOS: ./muguang-go-linux-amd64 start
  不再需要 node/、app/ 或 launch.exe。No Node.js runtime, app/ tree or launch.exe is needed.

check-update 凭据与环境 / credentials and environment:
  不接受命令行 token 参数，也不会打印 token。A token is never a flag and is never printed.
  凭据顺序：MUGUANG_GITHUB_TOKEN（优先）、GITHUB_TOKEN、GH_TOKEN、gh auth、git credential。
  --repo 覆盖 MUGUANG_UPDATE_REPO；--api-base 覆盖 MUGUANG_GITHUB_API。
  更新代理：MUGUANG_UPDATE_PROXY（支持 http://、https://、socks5://、socks5h://）；未设置时沿用 HTTPS_PROXY / HTTP_PROXY。
  不要把真实 token 写进命令行、源码、共享文档或便携包。

退出码 / Exit codes:
  0  成功、健康或显示帮助 / success, healthy, or help shown
  1  操作失败或状态不健康 / operation failed or unhealthy
  2  未知命令、未知参数或多余位置参数 / invalid command or arguments
`

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		return runStart(nil, stdout, stderr)
	}

	command := args[0]
	rest := args[1:]
	switch command {
	case "start":
		return runStart(rest, stdout, stderr)
	case "stop", "--stop":
		return runStop(rest, stdout, stderr)
	case "status", "--status":
		return runStatus(rest, stdout, stderr)
	case "version", "--version", "-version":
		return runVersion(rest, stdout, stderr)
	case "check-update":
		return runCheckUpdate(rest, stdout, stderr)
	case "help", "--help", "-h":
		return runHelp(rest, stdout, stderr)
	default:
		kind := "unknown command"
		if strings.HasPrefix(command, "-") {
			kind = "unknown option"
		}
		return argumentError(stderr, fmt.Sprintf("%s %q", kind, command))
	}
}

func runStart(args []string, stdout, stderr io.Writer) int {
	parsed, code, ok := parseStartFlags(args, stderr)
	if !ok {
		return code
	}

	plan := resolveStartPlan(parsed.inputs)
	if plan.trayWarning != "" {
		fmt.Fprintf(stderr, "muguang: %s\n", plan.trayWarning)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := startBackendWithTray(ctx, parsed.root, parsed.port, !plan.autoOpen, plan.trayMode, stdout, stderr); err != nil {
		fmt.Fprintf(stderr, "muguang: %v\n", err)
		return 1
	}
	return 0
}

type parsedStart struct {
	root   string
	port   int
	inputs startInputs
}

func parseStartFlags(args []string, stderr io.Writer) (parsedStart, int, bool) {
	fs := newCommandFlagSet("start", stderr, "muguang start [--root DIR] [--port N] [--no-browser] [--no-tray] [--tray]")
	root := fs.String("root", "", "application root directory")
	port := fs.Int("port", 0, "preferred port")
	noBrowser := fs.Bool("no-browser", false, "do not open the browser or app window automatically")
	trayFlag := fs.Bool("tray", false, "explicitly enable Windows desktop tray mode (default on Windows)")
	noTrayFlag := fs.Bool("no-tray", false, "disable Windows desktop tray mode and use foreground browser mode")
	if code, ok := parseCommandFlags(fs, args, stderr); !ok {
		return parsedStart{}, code, false
	}

	return parsedStart{
		root: *root,
		port: *port,
		inputs: startInputs{
			goos:         runtime.GOOS,
			traySet:      flagWasSet(fs, "tray"),
			tray:         *trayFlag,
			noTraySet:    flagWasSet(fs, "no-tray"),
			noTray:       *noTrayFlag,
			noBrowser:    *noBrowser,
			trayEnv:      os.Getenv("MUGUANG_TRAY"),
			noTrayEnv:    os.Getenv("MUGUANG_NO_TRAY"),
			noBrowserEnv: os.Getenv("MUGUANG_NO_BROWSER"),
		},
	}, 0, true
}

func trayEnvEnabled() bool {
	return envFlagEnabled(os.Getenv("MUGUANG_TRAY"))
}

func envFlagEnabled(value string) bool {
	return strings.TrimSpace(value) == "1"
}

func trayEnvDisabledValue(value string) bool {
	trimmed := strings.TrimSpace(value)
	return trimmed == "0" || strings.EqualFold(trimmed, "false")
}

// resolveTrayMode resolves an explicit tray request. Tray is only supported on
// Windows; on other platforms an explicit --tray/MUGUANG_TRAY=1 falls back to
// normal foreground mode with a clear warning on stderr.
func resolveTrayMode(requested bool, goos string) (bool, string) {
	if !requested {
		return false, ""
	}
	if goos != "windows" {
		return false, "--tray is only supported on Windows; falling back to foreground mode"
	}
	return true, ""
}

type trayFlagSelection struct {
	traySet   bool
	tray      bool
	noTraySet bool
	noTray    bool
}

// resolveStartTrayMode decides whether start enters the Windows desktop tray.
// Windows defaults to tray; --no-tray, --tray=false, MUGUANG_TRAY=0 and
// MUGUANG_NO_TRAY=1 opt out. CLI flags outrank environment variables, and an
// explicit opt-out outranks an explicit opt-in. Non-Windows keeps foreground
// mode by default; explicit --tray/MUGUANG_TRAY=1 warns and falls back.
func resolveStartTrayMode(goos string, flags trayFlagSelection, trayEnv, noTrayEnv string) (bool, string) {
	if (flags.noTraySet && flags.noTray) || (flags.traySet && !flags.tray) {
		return false, ""
	}
	if flags.traySet && flags.tray {
		return resolveTrayMode(true, goos)
	}
	if trayEnvDisabledValue(trayEnv) || envFlagEnabled(noTrayEnv) {
		return false, ""
	}
	if envFlagEnabled(trayEnv) {
		return resolveTrayMode(true, goos)
	}
	return resolveTrayMode(goos == "windows", goos)
}

type startInputs struct {
	goos         string
	traySet      bool
	tray         bool
	noTraySet    bool
	noTray       bool
	noBrowser    bool
	trayEnv      string
	noTrayEnv    string
	noBrowserEnv string
}

type startPlan struct {
	trayMode    bool
	trayWarning string
	autoOpen    bool
}

// resolveStartPlan keeps the start-mode decisions pure so tests can cover
// Windows default tray, opt-outs and --no-browser without touching the desktop.
func resolveStartPlan(in startInputs) startPlan {
	trayMode, warning := resolveStartTrayMode(in.goos, trayFlagSelection{
		traySet:   in.traySet,
		tray:      in.tray,
		noTraySet: in.noTraySet,
		noTray:    in.noTray,
	}, in.trayEnv, in.noTrayEnv)
	return startPlan{
		trayMode:    trayMode,
		trayWarning: warning,
		autoOpen:    !in.noBrowser && !envFlagEnabled(in.noBrowserEnv),
	}
}

// startBackend runs the embedded Go backend in-process until ctx is cancelled
// or the backend fails. Runtime state lives under root/runtime.
func backendHost() string {
	if host := strings.TrimSpace(os.Getenv("APP_HOST")); host != "" {
		return host
	}
	if host := strings.TrimSpace(os.Getenv("HOST")); host != "" {
		return host
	}
	return "127.0.0.1"
}

func backendDataDir(root string, l runtimeLayout) string {
	if dir := strings.TrimSpace(os.Getenv("DATA_DIR")); dir != "" {
		return absCleanPath(dir)
	}
	if home := strings.TrimSpace(os.Getenv("APP_DATA_HOME")); home != "" {
		return absCleanPath(filepath.Join(home, "data"))
	}
	return l.dataDir
}

func backendStorageDir(root string, l runtimeLayout) string {
	if dir := strings.TrimSpace(os.Getenv("STORAGE_DIR")); dir != "" {
		return absCleanPath(dir)
	}
	if home := strings.TrimSpace(os.Getenv("APP_DATA_HOME")); home != "" {
		return absCleanPath(filepath.Join(home, "storage"))
	}
	return l.storageDir
}

func absCleanPath(path string) string {
	if abs, err := filepath.Abs(path); err == nil {
		return filepath.Clean(abs)
	}
	return filepath.Clean(path)
}

func startBackend(ctx context.Context, flagRoot string, flagPort int, noBrowser bool, stdout, stderr io.Writer) error {
	return startBackendWithTray(ctx, flagRoot, flagPort, noBrowser, false, stdout, stderr)
}

func startBackendWithTray(ctx context.Context, flagRoot string, flagPort int, noBrowser, trayMode bool, stdout, stderr io.Writer) error {
	root := resolveRoot(flagRoot)
	l := newRuntimeLayout(root)
	if err := l.ensureDirs(); err != nil {
		return err
	}

	// Reuse a live instance recorded under the same root instead of racing it.
	// This also applies to Windows default tray mode: report the running
	// address, return 0, and (when auto-open is allowed) open the default
	// browser rather than taking over the existing tray or opening a second
	// dedicated app window.
	if pid, ok := readPID(l.pidFile); ok {
		recordedPort := readPortFile(l.portFile)
		mine, err := muguangProcess(pid, recordedPort)
		if err != nil {
			return fmt.Errorf("inspect recorded PID %d: %w", pid, err)
		}
		if mine {
			if recordedPort > 0 && probeHealth(recordedPort, 2*time.Second) {
				fmt.Fprintf(stdout, "Muguang Studio already running: %s (PID %d)\n", urlForPort(recordedPort), pid)
				if shouldOpenBrowser(noBrowser) {
					go openBrowser(urlForPort(recordedPort) + "/")
				}
				return nil
			}
			return fmt.Errorf("existing process (PID %d) is alive but not healthy on port %d; refusing to start another instance", pid, recordedPort)
		}
	}
	if err := l.removeRunFiles(true); err != nil {
		return fmt.Errorf("cleanup stale run files: %w", err)
	}

	preferred := flagPort
	if preferred == 0 {
		preferred = readConfiguredPort(root)
	}
	port, err := selectPort(preferred)
	if err != nil {
		return err
	}

	// Tee backend logs to stdout and runtime/logs/server.log.
	logOut := stdout
	logFile, logErr := os.OpenFile(l.logFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if logErr == nil {
		logOut = io.MultiWriter(stdout, logFile)
		defer logFile.Close()
	}
	prevLogOut := log.Writer()
	log.SetOutput(logOut)
	defer log.SetOutput(prevLogOut)

	app, err := backend.New(backend.Options{
		Root:       root,
		DataDir:    backendDataDir(root, l),
		StorageDir: backendStorageDir(root, l),
		DBFile:     filepath.Join(backendDataDir(root, l), "muguang.db"),
		Host:       backendHost(),
		Port:       port,
		Version:    version.Version,
		NoBrowser:  noBrowser,
	})
	if err != nil {
		return fmt.Errorf("initialize backend: %w", err)
	}

	cleanup := func() {
		_ = app.Close()
		_ = l.removeRunFiles(true)
	}
	if err := writeRunFile(l.portFile, strconv.Itoa(port)); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", l.portFile, err)
	}
	if err := writeRunFile(l.startFile, strconv.FormatInt(time.Now().UnixNano(), 10)); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", l.startFile, err)
	}
	if err := writeRunFile(l.pidFile, strconv.Itoa(os.Getpid())); err != nil {
		cleanup()
		return fmt.Errorf("write %s: %w", l.pidFile, err)
	}

	fmt.Fprintf(stdout, "Muguang Studio Go backend starting: %s (PID %d)\n", urlForPort(port), os.Getpid())
	var runErr error
	if trayMode && desktop.Supported() {
		runCtx, cancelRun := context.WithCancel(ctx)
		runErr = runBackendWithTray(runCtx, cancelRun, app, root, port, noBrowser, stdout, stderr)
		cancelRun()
	} else {
		if shouldOpenBrowser(noBrowser) {
			go func() {
				if waitHealthy(ctx, port, 15*time.Second) {
					openBrowser(urlForPort(port) + "/")
				}
			}()
		}
		runErr = app.Run(ctx)
	}
	closeErr := app.Close()
	removeErr := l.removeRunFiles(true)
	if runErr != nil {
		return fmt.Errorf("backend: %w", runErr)
	}
	if closeErr != nil {
		return fmt.Errorf("close backend: %w", closeErr)
	}
	if removeErr != nil {
		return fmt.Errorf("cleanup run files: %w", removeErr)
	}
	return nil
}

// waitDesktopReady polls /api/health until the backend answers, the backend
// exits, ctx is cancelled, or timeout elapses.
func waitDesktopReady(ctx context.Context, port int, backendDone <-chan struct{}, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		if probeHealth(port, 500*time.Millisecond) {
			return true
		}
		select {
		case <-backendDone:
			return false
		case <-ctx.Done():
			return false
		default:
		}
		if !time.Now().Before(deadline) {
			return false
		}
		select {
		case <-backendDone:
			return false
		case <-ctx.Done():
			return false
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// runBackendWithTray owns the backend goroutine plus the tray message loop.
// Quit flow: close our app window -> cancel backend context -> wait for
// app.Run/app.Close in the caller -> return 0 from runStart.
func runBackendWithTray(ctx context.Context, cancel context.CancelFunc, app *backend.App, root string, port int, noBrowser bool, stdout, stderr io.Writer) error {
	backendDone := make(chan struct{})
	var backendErr error
	go func() {
		backendErr = app.Run(ctx)
		close(backendDone)
	}()

	if !waitDesktopReady(ctx, port, backendDone, 15*time.Second) {
		select {
		case <-backendDone:
			if backendErr != nil {
				return fmt.Errorf("backend: %w", backendErr)
			}
			if ctx.Err() != nil {
				return nil
			}
			return errors.New("backend exited before becoming healthy")
		default:
		}
		wasCancelled := ctx.Err() != nil
		cancel()
		<-backendDone
		if backendErr != nil {
			return fmt.Errorf("backend: %w", backendErr)
		}
		if wasCancelled {
			return nil
		}
		return fmt.Errorf("backend did not become healthy on port %d within 15s", port)
	}

	appURL := urlForPort(port) + "/"
	var (
		windowMu sync.Mutex
		appWin   *desktop.AppWindow
	)

	openWindow := func() error {
		windowMu.Lock()
		defer windowMu.Unlock()
		if appWin != nil {
			if err := appWin.Show(); err == nil {
				return nil
			}
			_ = appWin.Close()
			appWin = nil
		}
		w, err := desktop.OpenAppWindow(appURL, root, desktopTrayTitle)
		if err != nil {
			fmt.Fprintf(stderr, "muguang: desktop app window unavailable (%v); falling back to default browser\n", err)
			openBrowser(appURL)
			return nil
		}
		appWin = w
		return nil
	}
	hideWindow := func() error {
		windowMu.Lock()
		defer windowMu.Unlock()
		if appWin == nil {
			return nil
		}
		return appWin.Hide()
	}
	closeWindow := func() {
		windowMu.Lock()
		defer windowMu.Unlock()
		if appWin != nil {
			_ = appWin.Close()
			appWin = nil
		}
	}

	// Exit the tray loop on Ctrl+C/SIGTERM or if the backend exits on its own.
	stopTray := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
		case <-backendDone:
		}
		close(stopTray)
	}()

	trayErr := desktop.Run(desktop.Options{
		Title: desktopTrayTitle,
		URL:   appURL,
		Root:  root,
		Done:  stopTray,
		OnReady: func() {
			fmt.Fprintf(stdout, "Muguang Studio desktop tray ready: %s\n", appURL)
			if shouldOpenBrowser(noBrowser) {
				_ = openWindow()
			}
		},
		OnOpen: openWindow,
		OnHide: hideWindow,
		OnQuit: func() {
			closeWindow()
			cancel()
		},
	})

	// Idempotent cleanup for both tray-menu quit and external cancellation.
	closeWindow()
	cancel()
	<-backendDone
	if trayErr != nil {
		return fmt.Errorf("desktop tray: %w", trayErr)
	}
	if backendErr != nil {
		return fmt.Errorf("backend: %w", backendErr)
	}
	return nil
}

func runStop(args []string, stdout, stderr io.Writer) int {
	fs := newCommandFlagSet("stop", stderr, "muguang stop [--root DIR]")
	root := fs.String("root", "", "application root directory")
	if code, ok := parseCommandFlags(fs, args, stderr); !ok {
		return code
	}

	stopped, err := stopInstance(*root)
	if err != nil {
		fmt.Fprintf(stderr, "muguang: %v\n", err)
		return 1
	}
	if stopped {
		fmt.Fprintln(stdout, "Muguang Studio stopped")
	} else {
		fmt.Fprintln(stdout, "Muguang Studio is not running")
	}
	return 0
}

func runStatus(args []string, stdout, stderr io.Writer) int {
	fs := newCommandFlagSet("status", stderr, "muguang status [--root DIR] [--json]")
	root := fs.String("root", "", "application root directory")
	asJSON := fs.Bool("json", false, "output JSON")
	if code, ok := parseCommandFlags(fs, args, stderr); !ok {
		return code
	}

	status := getStatus(*root)
	if *asJSON {
		data, err := json.MarshalIndent(status, "", "  ")
		if err != nil {
			fmt.Fprintf(stderr, "muguang: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "%s\n", data)
	} else {
		fmt.Fprintf(stdout, "running=%t\n", status.Running)
		fmt.Fprintf(stdout, "healthy=%t\n", status.Healthy)
		fmt.Fprintf(stdout, "pid=%s\n", optionalPositiveInt(status.PID))
		fmt.Fprintf(stdout, "port=%s\n", optionalPositiveInt(status.Port))
		fmt.Fprintf(stdout, "url=%s\n", status.URL)
		fmt.Fprintf(stdout, "version=%s\n", status.Version)
	}

	if status.Healthy {
		return 0
	}
	return 1
}

func runVersion(args []string, stdout, stderr io.Writer) int {
	fs := newCommandFlagSet("version", stderr, "muguang version")
	if code, ok := parseCommandFlags(fs, args, stderr); !ok {
		return code
	}
	fmt.Fprintf(stdout, "Muguang Studio Go %s\n", version.Version)
	return 0
}

func runCheckUpdate(args []string, stdout, stderr io.Writer) int {
	fs := newCommandFlagSet("check-update", stderr, "muguang check-update [--json] [--repo OWNER/REPO] [--api-base URL]")
	asJSON := fs.Bool("json", false, "output JSON")
	repo := fs.String("repo", "", "GitHub repository (OWNER/REPO)")
	apiBase := fs.String("api-base", "", "GitHub API base URL")
	if code, ok := parseCommandFlags(fs, args, stderr); !ok {
		return code
	}

	repository := *repo
	if repository == "" {
		repository = os.Getenv("MUGUANG_UPDATE_REPO")
	}
	baseURL := *apiBase
	if baseURL == "" {
		baseURL = os.Getenv("MUGUANG_GITHUB_API")
	}
	token := updater.ResolveToken()

	ctx, cancel := context.WithTimeout(context.Background(), updateTimeout)
	defer cancel()

	result, err := updater.Check(ctx, updater.Options{
		CurrentVersion: version.Version,
		Repository:     repository,
		APIBase:        baseURL,
		Token:          token,
		ProxyURL:       strings.TrimSpace(os.Getenv("MUGUANG_UPDATE_PROXY")),
	})
	if errors.Is(err, updater.ErrNoStableRelease) {
		result = updater.Result{
			CurrentVersion:  version.Version,
			UpdateAvailable: false,
		}
		err = nil
	}
	if err != nil {
		fmt.Fprintf(stderr, "muguang: %s\n", redactToken(err.Error(), token))
		return 1
	}

	if *asJSON {
		data, err := json.MarshalIndent(result, "", "  ")
		if err != nil {
			fmt.Fprintf(stderr, "muguang: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "%s\n", data)
		return 0
	}

	writeUpdateSummary(stdout, result)
	return 0
}

func runHelp(args []string, stdout, stderr io.Writer) int {
	fs := newCommandFlagSet("help", stderr, "muguang help")
	if code, ok := parseCommandFlags(fs, args, stderr); !ok {
		return code
	}
	fmt.Fprint(stdout, helpText)
	return 0
}

func newCommandFlagSet(name string, stderr io.Writer, synopsis string) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(prefixedWriter{w: stderr, prefix: "muguang: "})
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage: %s\n", synopsis)
		fmt.Fprintln(stderr, helpSuggestion)
	}
	return fs
}

func parseCommandFlags(fs *flag.FlagSet, args []string, stderr io.Writer) (int, bool) {
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0, false
		}
		return 2, false
	}
	if fs.NArg() > 0 {
		return argumentError(stderr, fmt.Sprintf("unexpected argument %q", fs.Arg(0))), false
	}
	return 0, true
}

func flagWasSet(fs *flag.FlagSet, name string) bool {
	set := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == name {
			set = true
		}
	})
	return set
}

func argumentError(stderr io.Writer, message string) int {
	fmt.Fprintf(stderr, "muguang: %s\n", message)
	fmt.Fprintln(stderr, helpSuggestion)
	return 2
}

type prefixedWriter struct {
	w      io.Writer
	prefix string
}

func (p prefixedWriter) Write(b []byte) (int, error) {
	if _, err := fmt.Fprintf(p.w, "%s%s", p.prefix, b); err != nil {
		return 0, err
	}
	return len(b), nil
}

func optionalPositiveInt(value int) string {
	if value <= 0 {
		return ""
	}
	return strconv.Itoa(value)
}

func redactToken(message, token string) string {
	token = strings.TrimSpace(token)
	if token == "" {
		return message
	}
	return strings.ReplaceAll(message, token, "[REDACTED]")
}

func writeUpdateSummary(w io.Writer, result updater.Result) {
	releaseFound := strings.TrimSpace(result.Tag) != ""
	fmt.Fprintf(w, "Current version: %s\n", result.CurrentVersion)
	if !releaseFound || result.LatestVersion == "" {
		fmt.Fprintln(w, "Latest Go version: 无可用 Go 发行版")
	} else {
		fmt.Fprintf(w, "Latest Go version: %s\n", result.LatestVersion)
	}
	if result.UpdateAvailable {
		fmt.Fprintln(w, "Update available: yes")
	} else {
		fmt.Fprintln(w, "Update available: no")
	}
	fmt.Fprintf(w, "Tag: %s\n", displayOrNone(result.Tag))
	fmt.Fprintf(w, "Release URL: %s\n", displayOrNone(result.ReleaseURL))
	if result.ReleaseName != "" {
		fmt.Fprintf(w, "Release name: %s\n", result.ReleaseName)
	}
	if result.PublishedAt != "" {
		fmt.Fprintf(w, "Published at: %s\n", result.PublishedAt)
	}

	if releaseFound && result.UpdateAvailable {
		hasAsset := false
		if result.AssetName != "" {
			fmt.Fprintf(w, "Asset: %s\n", result.AssetName)
			hasAsset = true
		}
		if result.DownloadURL != "" {
			fmt.Fprintf(w, "Download URL: %s\n", result.DownloadURL)
			hasAsset = true
		}
		if result.AssetSHA256 != "" {
			fmt.Fprintf(w, "SHA256: %s\n", result.AssetSHA256)
			hasAsset = true
		}
		if !hasAsset {
			fmt.Fprintln(w, "Matching asset: none published for this platform")
		}
	} else if releaseFound && result.LatestVersion != "" {
		fmt.Fprintf(w, "Up to date: Muguang Studio Go %s (latest: %s, %s)\n",
			result.CurrentVersion, result.LatestVersion, displayOrNone(result.Tag))
	}

	if result.Notes != "" {
		fmt.Fprintf(w, "Notes:\n%s\n", truncateNotes(result.Notes, maxNotesRunes))
	}

	if releaseFound && result.UpdateAvailable {
		fmt.Fprintln(w, "Note: check-update only checks for updates. It does not download or replace the binary. To upgrade, download and verify the asset yourself, stop the service, then replace the binary manually.")
	}
}

func displayOrNone(value string) string {
	if value == "" {
		return "(none)"
	}
	return value
}

func truncateNotes(notes string, limit int) string {
	runes := []rune(notes)
	if len(runes) <= limit {
		return notes
	}
	return string(runes[:limit]) + fmt.Sprintf("... [truncated: %d more characters]", len(runes)-limit)
}
