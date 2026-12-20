package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/zjccc1999/muguang-studio/internal/launcher"
	"github.com/zjccc1999/muguang-studio/internal/updater"
	"github.com/zjccc1999/muguang-studio/internal/version"
)

const (
	helpSuggestion = "Run 'muguang help' for usage."
	updateTimeout  = 20 * time.Second
	maxNotesRunes  = 800
)

const helpText = `Muguang Studio Go Runtime - 启动、守护与版本检查 / launcher, status and update check

用法 / Usage:
  muguang [command] [flags]
  muguang                      等同 muguang start（默认命令 / default）

命令 / Commands:
  start [--root DIR] [--port N] [--no-browser]
        启动并守护 Muguang Studio，等待子进程退出。Start and supervise the app.
        --port 未指定时依次读取 MUGUANG_PORT / APP_PORT / .env / 8787。
        --no-browser 或 MUGUANG_NO_BROWSER=1 禁止自动打开浏览器。
  stop [--root DIR]
        停止该根目录下由启动器管理的服务。Stop the managed service.
  status [--root DIR] [--json]
        显示运行与健康状态；仅 healthy 时退出 0。Show running and health state.
        --json 只输出 JSON，适合脚本调用。
  version
        输出 Go Runtime 版本。Print the Go Runtime version.
  check-update [--json] [--repo OWNER/REPO] [--api-base URL]
        只检查稳定 Go Runtime Release；it does not download or replace files.
  help
        显示本帮助。Show this help.

旧式顶层开关 / Legacy top-level switches:
  --stop  --status  --help  -h  --version  -version

根目录 / Root selection:
  --root DIR 优先于 MUGUANG_ROOT；都未设置时用可执行文件所在目录。
  --root DIR overrides MUGUANG_ROOT; otherwise the executable's directory is used.

Portable install / 便携安装:
  1. 解压现有 Muguang Studio 便携包，保留 node/、app/、runtime/ 不动。
  2. 将 muguang-go-windows-amd64.exe（或对应平台二进制）放到包根目录。
  3. 在该目录运行 .\muguang-go-windows-amd64.exe start
     Linux/macOS: ./muguang-go-linux-amd64 start
  原 Node 启动器 launch.exe 不受影响。The original launch.exe is left untouched.

check-update 凭据与环境 / credentials and environment:
  不接受命令行 token 参数，也不会打印 token。A token is never a flag and is never printed.
  凭据顺序：MUGUANG_GITHUB_TOKEN（优先）、GITHUB_TOKEN、GH_TOKEN、gh auth、git credential。
  --repo 覆盖 MUGUANG_UPDATE_REPO；--api-base 覆盖 MUGUANG_GITHUB_API。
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
	fs := newCommandFlagSet("start", stderr, "muguang start [--root DIR] [--port N] [--no-browser]")
	root := fs.String("root", "", "application root directory")
	port := fs.Int("port", 0, "preferred port")
	noBrowser := fs.Bool("no-browser", os.Getenv("MUGUANG_NO_BROWSER") == "1", "do not open the browser")
	if code, ok := parseCommandFlags(fs, args, stderr); !ok {
		return code
	}

	exitCode, err := launcher.Start(launcher.StartOptions{
		Root:          launcher.ResolveRoot(*root),
		Port:          *port,
		NoBrowser:     *noBrowser,
		HealthTimeout: 30 * time.Second,
		Out:           stdout,
	})
	if err != nil {
		fmt.Fprintf(stderr, "muguang: %v\n", err)
		return 1
	}
	if exitCode < 0 {
		return 1
	}
	return exitCode
}

func runStop(args []string, stdout, stderr io.Writer) int {
	fs := newCommandFlagSet("stop", stderr, "muguang stop [--root DIR]")
	root := fs.String("root", "", "application root directory")
	if code, ok := parseCommandFlags(fs, args, stderr); !ok {
		return code
	}

	stopped, err := launcher.Stop(launcher.ResolveRoot(*root))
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

	status := launcher.GetStatus(launcher.ResolveRoot(*root))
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
