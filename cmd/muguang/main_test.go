package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"github.com/zjccc1999/muguang-studio/internal/launcher"
	"github.com/zjccc1999/muguang-studio/internal/updater"
)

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
			const want = "Muguang Studio Go 1.0.0\n"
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
				"MUGUANG_NO_BROWSER",
				"MUGUANG_GITHUB_TOKEN",
				"MUGUANG_UPDATE_REPO",
				"MUGUANG_GITHUB_API",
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
	code, stdout, stderr := invoke("start", "--help")
	if code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
	}
	if stdout != "" {
		t.Errorf("stdout = %q, want empty", stdout)
	}
	if !strings.Contains(stderr, "Usage: muguang start") || !strings.Contains(stderr, "muguang help") {
		t.Errorf("stderr = %q, want concise start usage", stderr)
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

	var status launcher.Status
	if err := json.Unmarshal([]byte(stdout), &status); err != nil {
		t.Fatalf("unmarshal status: %v; stdout=%q", err, stdout)
	}
	if status.Running || status.Healthy || status.PID != 0 || status.Port != 0 || status.URL != "" {
		t.Errorf("status = %+v, want a stopped, empty status", status)
	}
	if status.Version != "1.0.0" {
		t.Errorf("launcherVersion = %q, want 1.0.0", status.Version)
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
	if got := raw["launcherVersion"]; got != "1.0.0" {
		t.Errorf("launcherVersion = %#v, want 1.0.0", got)
	}
	for _, key := range []string{"pid", "port", "url"} {
		if _, exists := raw[key]; exists {
			t.Errorf("empty field %q should be omitted, got %#v", key, raw[key])
		}
	}
	for _, want := range []string{"  \"running\": false", "  \"healthy\": false", "  \"launcherVersion\": \"1.0.0\""} {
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
	const want = "running=false\nhealthy=false\npid=\nport=\nurl=\nversion=1.0.0\n"
	if stdout != want {
		t.Errorf("stdout = %q, want %q", stdout, want)
	}
	if stderr != "" {
		t.Errorf("stderr = %q, want empty", stderr)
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
		{Tag: "go-v1.1.0", Name: "Muguang Studio Go 1.1.0", Notes: notes, PublishedAt: "2026-12-01T10:00:00Z"},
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
		CurrentVersion:  "1.0.0",
		LatestVersion:   "1.1.0",
		Tag:             "go-v1.1.0",
		ReleaseName:     "Muguang Studio Go 1.1.0",
		ReleaseURL:      fixture.server.URL + "/releases/tag/go-v1.1.0",
		PublishedAt:     "2026-12-01T10:00:00Z",
		Notes:           notes,
		UpdateAvailable: true,
		DownloadURL:     fixture.server.URL + "/download/go-v1.1.0/" + assetName,
		AssetName:       assetName,
		AssetSHA256:     fixtureDigest("go-v1.1.0", assetName),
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
		{Tag: "go-v1.1.0", Name: "Muguang Studio Go 1.1.0", Notes: notes, PublishedAt: "2026-12-01T10:00:00Z"},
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
		"Current version: 1.0.0",
		"Latest Go version: 1.1.0",
		"Update available: yes",
		"Tag: go-v1.1.0",
		"Release URL: " + fixture.server.URL + "/releases/tag/go-v1.1.0",
		"Release name: Muguang Studio Go 1.1.0",
		"Published at: 2026-12-01T10:00:00Z",
		"Asset: " + assetName,
		"Download URL: " + fixture.server.URL + "/download/go-v1.1.0/" + assetName,
		"SHA256: " + fixtureDigest("go-v1.1.0", assetName),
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
		{Tag: "go-v1.0.0", Name: "Muguang Studio Go 1.0.0", Notes: "Current release notes", PublishedAt: "2026-11-01T10:00:00Z"},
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
		"Current version: 1.0.0",
		"Latest Go version: 1.0.0",
		"Update available: no",
		"Tag: go-v1.0.0",
		"Release URL: " + fixture.server.URL + "/releases/tag/go-v1.0.0",
		"Up to date: Muguang Studio Go 1.0.0 (latest: 1.0.0, go-v1.0.0)",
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
		"Current version: 1.0.0",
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
