package updater_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zjccc1999/muguang-studio/internal/updater"
	"github.com/zjccc1999/muguang-studio/internal/version"
)

const defaultRepo = "zjccc1999/muguang-studio"

type releaseFixture struct {
	TagName     string          `json:"tag_name"`
	Name        string          `json:"name,omitempty"`
	HTMLURL     string          `json:"html_url,omitempty"`
	Body        string          `json:"body,omitempty"`
	PublishedAt string          `json:"published_at,omitempty"`
	Draft       bool            `json:"draft"`
	Prerelease  bool            `json:"prerelease"`
	Assets      []updater.Asset `json:"assets,omitempty"`
}

func newTestServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server
}

func writeJSON(t *testing.T, w http.ResponseWriter, status int, payload any) {
	t.Helper()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		t.Errorf("encode test response: %v", err)
	}
}

func verifyReleasesRequest(t *testing.T, r *http.Request, repository string) {
	t.Helper()
	if r.Method != http.MethodGet {
		t.Errorf("method = %q, want %q", r.Method, http.MethodGet)
	}
	if want := "/repos/" + repository + "/releases"; r.URL.Path != want {
		t.Errorf("path = %q, want %q", r.URL.Path, want)
	}
	if got := r.URL.Query().Get("per_page"); got != "100" {
		t.Errorf("per_page = %q, want %q", got, "100")
	}
}

func TestVersionDefaults(t *testing.T) {
	parts := strings.Split(version.Version, ".")
	if len(parts) != 3 {
		t.Errorf("Version = %q, want semantic x.y.z", version.Version)
	}
	for _, part := range parts {
		if part == "" || strings.Trim(part, "0123456789") != "" {
			t.Errorf("Version = %q, want numeric semantic version", version.Version)
		}
	}
	if version.Edition != "go" {
		t.Errorf("Edition = %q, want %q", version.Edition, "go")
	}
}

func TestCheckSelectsHighestStableGoReleaseNumerically(t *testing.T) {
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		verifyReleasesRequest(t, r, defaultRepo)
		releases := []releaseFixture{
			{TagName: "v2.0.9", Name: "Node edition"},
			{TagName: "v9.9.9", Name: "Future Node edition"},
			{
				TagName:     "go-v1.10.0",
				Name:        "Go 1.10.0",
				HTMLURL:     "https://example.test/go-v1.10.0",
				PublishedAt: "2026-01-02T03:04:05Z",
				Body:        "\n  Stable Go release notes.  \n",
				Assets: []updater.Asset{
					{
						Name:               "muguang-go-windows-amd64.exe",
						BrowserDownloadURL: "https://example.test/download/go-v1.10.0-windows-amd64.exe",
						Size:               12345,
						Digest:             "sha256:" + strings.Repeat("AB", 32),
					},
					{
						Name:               "muguang-go-linux-amd64",
						BrowserDownloadURL: "https://example.test/download/go-v1.10.0-linux-amd64",
						Size:               12000,
						Digest:             "sha256:" + strings.Repeat("cd", 32),
					},
				},
			},
			{
				TagName: "go-v1.2.0",
				Name:    "Older Go release with decoy assets",
				Assets: []updater.Asset{{
					Name:               "muguang-go-windows-amd64.exe",
					BrowserDownloadURL: "https://example.test/download/go-v1.2.0-windows-amd64.exe",
					Digest:             "sha256:" + strings.Repeat("ee", 32),
				}},
			},
			{TagName: "go-v1.9.0", Name: "Older than 1.10.0"},
			{TagName: "go-v8.0.0", Name: "Go prerelease", Prerelease: true},
			{TagName: "go-v9.0.0", Name: "Go draft", Draft: true},
			{TagName: "go-v1.11.0", Name: "Newer draft", Draft: true},
			{TagName: "go-v1.12.0", Name: "Newer prerelease", Prerelease: true},
			{TagName: "go-v1.13.0-rc.1", Name: "Suffixed tag"},
			{TagName: "go-v1.14", Name: "Missing patch component"},
			{TagName: "release-go-v1.15.0", Name: "Unanchored prefix"},
			{TagName: "go-vx.y.z", Name: "Non-numeric tag"},
		}
		writeJSON(t, w, http.StatusOK, releases)
	})

	result, err := updater.Check(context.Background(), updater.Options{
		CurrentVersion: "1.0.0",
		Repository:     defaultRepo,
		APIBase:        server.URL + "/",
		GOOS:           "windows",
		GOARCH:         "amd64",
		Client:         server.Client(),
	})
	if err != nil {
		t.Fatalf("Check returned error: %v", err)
	}
	if result.CurrentVersion != "1.0.0" {
		t.Errorf("CurrentVersion = %q, want %q", result.CurrentVersion, "1.0.0")
	}
	if result.LatestVersion != "1.10.0" {
		t.Errorf("LatestVersion = %q, want %q", result.LatestVersion, "1.10.0")
	}
	if result.Tag != "go-v1.10.0" {
		t.Errorf("Tag = %q, want %q", result.Tag, "go-v1.10.0")
	}
	if !result.UpdateAvailable {
		t.Error("UpdateAvailable = false, want true")
	}
	if result.ReleaseName != "Go 1.10.0" {
		t.Errorf("ReleaseName = %q, want %q", result.ReleaseName, "Go 1.10.0")
	}
	if result.ReleaseURL != "https://example.test/go-v1.10.0" {
		t.Errorf("ReleaseURL = %q", result.ReleaseURL)
	}
	if result.PublishedAt != "2026-01-02T03:04:05Z" {
		t.Errorf("PublishedAt = %q", result.PublishedAt)
	}
	if result.Notes != "Stable Go release notes." {
		t.Errorf("Notes = %q, want trimmed release notes", result.Notes)
	}
	if result.AssetName != "muguang-go-windows-amd64.exe" {
		t.Errorf("AssetName = %q, want %q", result.AssetName, "muguang-go-windows-amd64.exe")
	}
	if result.DownloadURL != "https://example.test/download/go-v1.10.0-windows-amd64.exe" {
		t.Errorf("DownloadURL = %q", result.DownloadURL)
	}
	if result.AssetSHA256 != strings.Repeat("ab", 32) {
		t.Errorf("AssetSHA256 = %q, want lower-case digest without prefix", result.AssetSHA256)
	}
}

func TestCheckReportsNoUpdateWhenCurrentIsLatestOrNewer(t *testing.T) {
	release := releaseFixture{
		TagName: "go-v1.10.0",
		Assets: []updater.Asset{{
			Name:               "muguang-go-darwin-arm64",
			BrowserDownloadURL: "https://example.test/assets/muguang-go-darwin-arm64",
			Digest:             "sha256:" + strings.Repeat("0a", 32),
		}},
	}
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		verifyReleasesRequest(t, r, defaultRepo)
		writeJSON(t, w, http.StatusOK, []releaseFixture{release})
	})

	cases := []struct {
		name        string
		current     string
		wantCurrent string
	}{
		{name: "plain current equals latest", current: "1.10.0", wantCurrent: "1.10.0"},
		{name: "v prefix equals latest", current: "v1.10.0", wantCurrent: "1.10.0"},
		{name: "go-v prefix equals latest", current: "go-v1.10.0", wantCurrent: "1.10.0"},
		{name: "newer current", current: "1.11.0", wantCurrent: "1.11.0"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result, err := updater.Check(context.Background(), updater.Options{
				CurrentVersion: tc.current,
				APIBase:        server.URL,
				GOOS:           "darwin",
				GOARCH:         "arm64",
				Client:         server.Client(),
			})
			if err != nil {
				t.Fatalf("Check returned error: %v", err)
			}
			if result.UpdateAvailable {
				t.Error("UpdateAvailable = true, want false")
			}
			if result.CurrentVersion != tc.wantCurrent {
				t.Errorf("CurrentVersion = %q, want %q", result.CurrentVersion, tc.wantCurrent)
			}
			if result.LatestVersion != "1.10.0" {
				t.Errorf("LatestVersion = %q, want %q", result.LatestVersion, "1.10.0")
			}
			if result.Tag != "go-v1.10.0" {
				t.Errorf("Tag = %q, want %q", result.Tag, "go-v1.10.0")
			}
			if result.AssetName != "muguang-go-darwin-arm64" {
				t.Errorf("AssetName = %q, want %q", result.AssetName, "muguang-go-darwin-arm64")
			}
			if result.DownloadURL != "https://example.test/assets/muguang-go-darwin-arm64" {
				t.Errorf("DownloadURL = %q", result.DownloadURL)
			}
			if result.AssetSHA256 != strings.Repeat("0a", 32) {
				t.Errorf("AssetSHA256 = %q", result.AssetSHA256)
			}
		})
	}
}

func TestCheckSelectsPlatformAssetAndNormalizesDigest(t *testing.T) {
	hexBlock := func(pair string) string { return strings.Repeat(pair, 32) }
	assetURL := func(name string) string { return "https://example.test/assets/" + name }

	assets := []updater.Asset{
		{Name: "muguang-go-windows-amd64.exe.sha256", BrowserDownloadURL: "https://example.test/assets/decoy", Digest: "sha256:" + hexBlock("ff")},
		{Name: "muguang-go-windows-amd64.exe", BrowserDownloadURL: assetURL("muguang-go-windows-amd64.exe"), Size: 101, Digest: "sha256:" + hexBlock("11")},
		{Name: "muguang-go-windows-arm64.exe", BrowserDownloadURL: assetURL("muguang-go-windows-arm64.exe"), Size: 102, Digest: "sha256:" + hexBlock("22")},
		{Name: "muguang-go-linux-amd64.sig", BrowserDownloadURL: "https://example.test/assets/decoy", Digest: "sha256:" + hexBlock("ff")},
		{Name: "muguang-go-linux-amd64", BrowserDownloadURL: assetURL("muguang-go-linux-amd64"), Size: 103, Digest: "sha256:" + hexBlock("Aa")},
		{Name: "muguang-go-linux-arm64", BrowserDownloadURL: assetURL("muguang-go-linux-arm64"), Size: 104, Digest: "sha256:" + hexBlock("44")},
		{Name: "muguang-go-darwin-amd64", BrowserDownloadURL: assetURL("muguang-go-darwin-amd64"), Size: 105, Digest: "md5:deadbeef"},
		{Name: "muguang-go-darwin-arm64", BrowserDownloadURL: assetURL("muguang-go-darwin-arm64"), Size: 106, Digest: "sha256:" + hexBlock("66")},
		{Name: "muguang-v1.10.0-linux-arm64", BrowserDownloadURL: "https://example.test/assets/legacy-decoy"},
	}
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		verifyReleasesRequest(t, r, defaultRepo)
		writeJSON(t, w, http.StatusOK, []releaseFixture{{
			TagName: "go-v1.10.0",
			Assets:  assets,
		}})
	})

	cases := []struct {
		name         string
		goos, goarch string
		wantAsset    string
		wantURL      string
		wantSHA      string
	}{
		{name: "windows amd64", goos: "windows", goarch: "amd64", wantAsset: "muguang-go-windows-amd64.exe", wantURL: assetURL("muguang-go-windows-amd64.exe"), wantSHA: hexBlock("11")},
		{name: "windows arm64", goos: "windows", goarch: "arm64", wantAsset: "muguang-go-windows-arm64.exe", wantURL: assetURL("muguang-go-windows-arm64.exe"), wantSHA: hexBlock("22")},
		{name: "linux amd64 lowercases digest", goos: "linux", goarch: "amd64", wantAsset: "muguang-go-linux-amd64", wantURL: assetURL("muguang-go-linux-amd64"), wantSHA: hexBlock("aa")},
		{name: "linux arm64", goos: "linux", goarch: "arm64", wantAsset: "muguang-go-linux-arm64", wantURL: assetURL("muguang-go-linux-arm64"), wantSHA: hexBlock("44")},
		{name: "darwin amd64 ignores non-sha256 digest", goos: "darwin", goarch: "amd64", wantAsset: "muguang-go-darwin-amd64", wantURL: assetURL("muguang-go-darwin-amd64"), wantSHA: ""},
		{name: "darwin arm64", goos: "darwin", goarch: "arm64", wantAsset: "muguang-go-darwin-arm64", wantURL: assetURL("muguang-go-darwin-arm64"), wantSHA: hexBlock("66")},
		{name: "missing asset is not an error", goos: "linux", goarch: "riscv64", wantAsset: "", wantURL: "", wantSHA: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result, err := updater.Check(context.Background(), updater.Options{
				CurrentVersion: "1.0.0",
				APIBase:        server.URL,
				GOOS:           tc.goos,
				GOARCH:         tc.goarch,
				Client:         server.Client(),
			})
			if err != nil {
				t.Fatalf("Check returned error: %v", err)
			}
			if result.AssetName != tc.wantAsset {
				t.Errorf("AssetName = %q, want %q", result.AssetName, tc.wantAsset)
			}
			if result.DownloadURL != tc.wantURL {
				t.Errorf("DownloadURL = %q, want %q", result.DownloadURL, tc.wantURL)
			}
			if result.AssetSHA256 != tc.wantSHA {
				t.Errorf("AssetSHA256 = %q, want %q", result.AssetSHA256, tc.wantSHA)
			}
		})
	}
}

func TestCheckSendsGitHubHeadersAndAuthorizationWhenTokenSet(t *testing.T) {
	const repository = "acme/widgets"
	cases := []struct {
		name    string
		token   string
		hasAuth bool
	}{
		{name: "without token", token: "", hasAuth: false},
		{name: "with token", token: "fake-token-value", hasAuth: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet {
					t.Errorf("method = %q, want %q", r.Method, http.MethodGet)
				}
				if want := "/api/v3/repos/" + repository + "/releases"; r.URL.Path != want {
					t.Errorf("path = %q, want %q", r.URL.Path, want)
				}
				if got := r.URL.RawQuery; got != "per_page=100" {
					t.Errorf("raw query = %q, want %q", got, "per_page=100")
				}
				wantHeaders := map[string]string{
					"Accept":               "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
					"User-Agent":           "muguang-go/" + version.Version,
				}
				for name, want := range wantHeaders {
					if got := r.Header.Get(name); got != want {
						t.Errorf("header %s = %q, want %q", name, got, want)
					}
				}
				_, present := r.Header["Authorization"]
				if tc.hasAuth {
					if got, want := r.Header.Get("Authorization"), "Bearer "+tc.token; got != want {
						t.Errorf("Authorization header mismatch: got %q, want %q", got, want)
					}
				} else if present {
					t.Error("Authorization header present without a token")
				}
				writeJSON(t, w, http.StatusOK, []releaseFixture{{TagName: "go-v1.0.0"}})
			})
			_, err := updater.Check(context.Background(), updater.Options{
				CurrentVersion: "0.9.0",
				Repository:     repository,
				APIBase:        server.URL + "/api/v3///",
				Token:          tc.token,
				GOOS:           "linux",
				GOARCH:         "amd64",
				Client:         server.Client(),
			})
			if err != nil {
				t.Fatalf("Check returned error: %v", err)
			}
		})
	}
}

func TestCheckUsesDefaultsForRepositoryVersionPlatformAndClient(t *testing.T) {
	assetName := updater.ExpectedAssetName(version.Version, runtime.GOOS, runtime.GOARCH)
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		verifyReleasesRequest(t, r, defaultRepo)
		writeJSON(t, w, http.StatusOK, []releaseFixture{{
			TagName: "go-v" + version.Version,
			Name:    "Go release",
			Assets: []updater.Asset{{
				Name:               assetName,
				BrowserDownloadURL: "https://example.test/default-platform-asset",
				Digest:             "sha256:" + strings.Repeat("ab", 32),
			}},
		}})
	})

	// Client is intentionally nil: the default 15-second client talks to the
	// local httptest listener only.
	result, err := updater.Check(context.Background(), updater.Options{APIBase: server.URL})
	if err != nil {
		t.Fatalf("Check returned error: %v", err)
	}
	if result.CurrentVersion != version.Version {
		t.Errorf("CurrentVersion = %q, want %q", result.CurrentVersion, version.Version)
	}
	if result.LatestVersion != version.Version {
		t.Errorf("LatestVersion = %q, want %q", result.LatestVersion, version.Version)
	}
	if result.Tag != "go-v"+version.Version {
		t.Errorf("Tag = %q, want %q", result.Tag, "go-v"+version.Version)
	}
	if result.UpdateAvailable {
		t.Error("UpdateAvailable = true, want false for equal versions")
	}
	if result.AssetName != assetName {
		t.Errorf("AssetName = %q, want %q", result.AssetName, assetName)
	}
	if result.DownloadURL != "https://example.test/default-platform-asset" {
		t.Errorf("DownloadURL = %q", result.DownloadURL)
	}
	if result.AssetSHA256 != strings.Repeat("ab", 32) {
		t.Errorf("AssetSHA256 = %q", result.AssetSHA256)
	}
}

func TestCheckRejectsInvalidVersionsRepositoriesAndAPIBaseBeforeRequest(t *testing.T) {
	var requests atomic.Int32
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		writeJSON(t, w, http.StatusOK, []releaseFixture{{TagName: "go-v1.0.0"}})
	})

	invalidVersions := []string{
		"1", "1.2", "1.2.3.4", "v1.2", "go-1.2.3", "go-v1.2.3-rc1",
		"1.2.3-beta", "1.2.x", "V1.2.3", "1.2.3+build", "v", "1..2",
	}
	for _, current := range invalidVersions {
		t.Run(fmt.Sprintf("invalid version %q", current), func(t *testing.T) {
			_, err := updater.Check(context.Background(), updater.Options{
				CurrentVersion: current,
				Repository:     defaultRepo,
				APIBase:        server.URL,
				Client:         server.Client(),
			})
			if err == nil {
				t.Fatalf("Check accepted invalid current version %q", current)
			}
			if !strings.Contains(err.Error(), "version") {
				t.Errorf("error = %q, want it to mention version", err)
			}
		})
	}

	invalidRepositories := []string{
		"invalid", "owner/repo/extra", "/repo", "owner/", "owner /repo",
		"owner/repo with space", "owner/..", "owner/.", "https://github.com/owner/repo",
		"-owner/repo", "owner/repo?ref=main", "owner/repo#frag",
	}
	for _, repository := range invalidRepositories {
		t.Run(fmt.Sprintf("invalid repository %q", repository), func(t *testing.T) {
			_, err := updater.Check(context.Background(), updater.Options{
				CurrentVersion: "1.0.0",
				Repository:     repository,
				APIBase:        server.URL,
				Client:         server.Client(),
			})
			if err == nil {
				t.Fatalf("Check accepted invalid repository %q", repository)
			}
			if !strings.Contains(err.Error(), "repository") {
				t.Errorf("error = %q, want it to mention repository", err)
			}
		})
	}

	t.Run("invalid API base", func(t *testing.T) {
		_, err := updater.Check(context.Background(), updater.Options{
			CurrentVersion: "1.0.0",
			Repository:     defaultRepo,
			APIBase:        "://bad",
			Client:         server.Client(),
		})
		if err == nil {
			t.Fatal("Check accepted an invalid API base URL")
		}
	})

	if got := requests.Load(); got != 0 {
		t.Errorf("validation performed %d HTTP requests, want 0", got)
	}
}

func TestCheckReturnsClearErrorsForGitHubHTTPStatuses(t *testing.T) {
	const token = "fake-secret-token"
	cases := []struct {
		name           string
		status         int
		body           string
		wantSubstrings []string
		forbid         []string
	}{
		{
			name:           "404 not found",
			status:         http.StatusNotFound,
			body:           `{"message":"Not Found","documentation_url":"https://docs.github.com/rest"}`,
			wantSubstrings: []string{"404", "Not Found"},
			forbid:         []string{token},
		},
		{
			name:           "403 forbidden rate limit",
			status:         http.StatusForbidden,
			body:           `{"message":"API rate limit exceeded for 203.0.113.10"}`,
			wantSubstrings: []string{"403", "API rate limit exceeded"},
			forbid:         []string{token},
		},
		{
			name:           "403 response echoing token is redacted",
			status:         http.StatusForbidden,
			body:           `{"message":"rejected credential fake-secret-token"}`,
			wantSubstrings: []string{"403", "[REDACTED]"},
			forbid:         []string{token},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			})
			result, err := updater.Check(context.Background(), updater.Options{
				CurrentVersion: "1.0.0",
				Repository:     defaultRepo,
				APIBase:        server.URL,
				Token:          token,
				Client:         server.Client(),
			})
			if err == nil {
				t.Fatalf("Check succeeded with HTTP %d, want an error", tc.status)
			}
			if result != (updater.Result{}) {
				t.Errorf("result = %+v, want zero value", result)
			}
			for _, want := range tc.wantSubstrings {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error = %q, want substring %q", err, want)
				}
			}
			for _, secret := range tc.forbid {
				if strings.Contains(err.Error(), secret) {
					t.Errorf("error leaked the request token: %q", err)
				}
			}
		})
	}
}

func TestCheckErrorsWhenNoStableGoReleaseExists(t *testing.T) {
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, http.StatusOK, []releaseFixture{
			{TagName: "v2.0.9", Name: "Node edition"},
			{TagName: "go-v1.2.0", Draft: true},
			{TagName: "go-v1.3.0", Prerelease: true},
			{TagName: "go-v1.4.0-beta.1"},
		})
	})
	result, err := updater.Check(context.Background(), updater.Options{
		CurrentVersion: "1.0.0",
		APIBase:        server.URL,
		Client:         server.Client(),
	})
	if err == nil {
		t.Fatal("Check succeeded without a stable Go edition release")
	}
	if result != (updater.Result{}) {
		t.Errorf("result = %+v, want zero value", result)
	}
	if !strings.Contains(err.Error(), "no stable Go edition release") {
		t.Errorf("error = %q, want missing-release explanation", err)
	}
}

func TestCheckPropagatesContextCancellation(t *testing.T) {
	started := make(chan struct{}, 1)
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-r.Context().Done()
	})
	client := server.Client()
	client.Timeout = 3 * time.Second

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-started
		cancel()
	}()

	_, err := updater.Check(ctx, updater.Options{
		CurrentVersion: "1.0.0",
		Repository:     defaultRepo,
		APIBase:        server.URL,
		Client:         client,
	})
	if err == nil {
		t.Fatal("Check succeeded after context cancellation")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("error = %v, want context.Canceled in the error chain", err)
	}
}

func TestCheckRejectsResponsesLargerThanEightMiB(t *testing.T) {
	const maxBody = 8 << 20
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("[" + strings.Repeat(" ", maxBody-1) + "]"))
	})
	_, err := updater.Check(context.Background(), updater.Options{
		CurrentVersion: "1.0.0",
		Repository:     defaultRepo,
		APIBase:        server.URL,
		Client:         server.Client(),
	})
	if err == nil {
		t.Fatal("Check accepted a response larger than 8 MiB")
	}
	if !strings.Contains(err.Error(), "8 MiB") {
		t.Fatalf("error = %v, want an 8 MiB limit message", err)
	}
}

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		name string
		a, b string
		want int
	}{
		{name: "equal plain", a: "1.0.0", b: "1.0.0", want: 0},
		{name: "equal v left", a: "v1.0.0", b: "1.0.0", want: 0},
		{name: "equal v right", a: "1.0.0", b: "v1.0.0", want: 0},
		{name: "equal both v", a: "v1.0.0", b: "v1.0.0", want: 0},
		{name: "patch less", a: "1.0.0", b: "1.0.1", want: -1},
		{name: "patch greater", a: "1.0.1", b: "1.0.0", want: 1},
		{name: "minor numeric less", a: "1.2.0", b: "1.10.0", want: -1},
		{name: "minor numeric greater", a: "1.10.0", b: "1.2.0", want: 1},
		{name: "major dominates", a: "2.0.0", b: "1.99.99", want: 1},
		{name: "v prefix numeric comparison", a: "v2.0.0", b: "v10.0.0", want: -1},
		{name: "leading zero equivalent", a: "1.02.0", b: "v1.2.0", want: 0},
		{name: "leading zero numeric", a: "1.02.0", b: "1.10.0", want: -1},
		{name: "zero versions equal", a: "v0.0.0", b: "0.0.0", want: 0},
		{name: "large numeric components", a: "999999999999999999999999999999.0.0", b: "1.0.0", want: 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := updater.CompareVersions(tc.a, tc.b)
			if err != nil {
				t.Fatalf("CompareVersions(%q, %q) returned error: %v", tc.a, tc.b, err)
			}
			if got != tc.want {
				t.Errorf("CompareVersions(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
			}
		})
	}

	invalid := []string{
		"", "1", "1.2", "1.2.3.4", "v", "vv1.0.0", "go-v1.0.0",
		"1.2.x", "1.2.3-rc.1", "1.2.3+build", " 1.2.3", "1.2.3 ",
		"-1.0.0", "v1.2", "1..2", "1.2.", ".1.2", "V1.0.0",
	}
	for _, input := range invalid {
		t.Run(fmt.Sprintf("invalid %q", input), func(t *testing.T) {
			if got, err := updater.CompareVersions(input, "1.0.0"); err == nil || got != 0 {
				t.Errorf("CompareVersions(%q, %q) = (%d, %v), want (0, error)", input, "1.0.0", got, err)
			}
			if got, err := updater.CompareVersions("1.0.0", input); err == nil || got != 0 {
				t.Errorf("CompareVersions(%q, %q) = (%d, %v), want (0, error)", "1.0.0", input, got, err)
			}
		})
	}
}

func TestExpectedAssetName(t *testing.T) {
	cases := []struct {
		name                string
		version, goos, arch string
		want                string
	}{
		{name: "windows amd64", version: "1.0.0", goos: "windows", arch: "amd64", want: "muguang-go-windows-amd64.exe"},
		{name: "windows arm64", version: "1.0.0", goos: "windows", arch: "arm64", want: "muguang-go-windows-arm64.exe"},
		{name: "linux amd64", version: "go-v1.2.0", goos: "linux", arch: "amd64", want: "muguang-go-linux-amd64"},
		{name: "linux arm64", version: "1.0.0", goos: "linux", arch: "arm64", want: "muguang-go-linux-arm64"},
		{name: "darwin amd64", version: "1.0.0", goos: "darwin", arch: "amd64", want: "muguang-go-darwin-amd64"},
		{name: "darwin arm64", version: "1.0.0", goos: "darwin", arch: "arm64", want: "muguang-go-darwin-arm64"},
		{name: "case and whitespace normalized", version: "1.0.0", goos: " Windows ", arch: " AMD64 ", want: "muguang-go-windows-amd64.exe"},
		{name: "version does not alter name", version: "9.9.9", goos: "linux", arch: "arm64", want: "muguang-go-linux-arm64"},
		{name: "missing platform", version: "1.0.0", goos: "", arch: "amd64", want: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := updater.ExpectedAssetName(tc.version, tc.goos, tc.arch); got != tc.want {
				t.Errorf("ExpectedAssetName(%q, %q, %q) = %q, want %q", tc.version, tc.goos, tc.arch, got, tc.want)
			}
		})
	}
}

func TestResolveTokenPrefersEnvironmentVariablesInOrder(t *testing.T) {
	const (
		envMuguang = "MUGUANG_GITHUB_TOKEN"
		envGitHub  = "GITHUB_TOKEN"
		envGH      = "GH_TOKEN"
	)
	t.Setenv(envMuguang, "muguang-fake-token")
	t.Setenv(envGitHub, "github-fake-token")
	t.Setenv(envGH, "gh-fake-token")

	if got := updater.ResolveToken(); got != "muguang-fake-token" {
		t.Fatal("ResolveToken did not prefer MUGUANG_GITHUB_TOKEN")
	}
	t.Setenv(envMuguang, "")
	if got := updater.ResolveToken(); got != "github-fake-token" {
		t.Fatal("ResolveToken did not fall back to GITHUB_TOKEN")
	}
	t.Setenv(envGitHub, "   ")
	if got := updater.ResolveToken(); got != "gh-fake-token" {
		t.Fatal("ResolveToken did not fall back to GH_TOKEN")
	}
	t.Setenv(envMuguang, "  trimmed-fake-token  ")
	if got := updater.ResolveToken(); got != "trimmed-fake-token" {
		t.Fatal("ResolveToken did not trim the environment token")
	}
}

func TestParseProxyURL(t *testing.T) {
	valid := []string{
		"http://127.0.0.1:7890",
		"https://proxy.example.test:8443",
		"socks5://127.0.0.1:1080",
		"socks5h://user:pass@proxy.example.test:1080",
		"  HTTP://127.0.0.1:7890  ",
	}
	for _, raw := range valid {
		parsed, err := updater.ParseProxyURL(raw)
		if err != nil || parsed == nil || parsed.Hostname() == "" {
			t.Errorf("ParseProxyURL(%q) = (%v, %v), want valid URL", raw, parsed, err)
		}
	}
	invalid := []string{
		"",
		"   ",
		"127.0.0.1:7890",
		"ftp://127.0.0.1:21",
		"http://",
		"http://:7890",
		"socks4://127.0.0.1:1080",
		"http://127.0.0.1:99999",
		"://bad",
	}
	for _, raw := range invalid {
		if parsed, err := updater.ParseProxyURL(raw); err == nil {
			t.Errorf("ParseProxyURL(%q) = %v, want error", raw, parsed)
		}
	}
}

func TestCheckRoutesThroughExplicitProxy(t *testing.T) {
	var proxied atomic.Int32
	proxy := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		proxied.Add(1)
		if r.Method != http.MethodGet {
			t.Errorf("proxy method = %q, want GET", r.Method)
		}
		if r.URL.Host != "api.example.invalid" {
			t.Errorf("proxy request host = %q, want api.example.invalid (absolute proxy request)", r.URL.Host)
		}
		if !strings.HasPrefix(r.URL.Path, "/repos/zjccc1999/muguang-studio/releases") {
			t.Errorf("proxy request path = %q", r.URL.Path)
		}
		writeJSON(t, w, http.StatusOK, []releaseFixture{
			{TagName: "go-v1.0.3", Name: "Muguang Studio Go 1.0.3", PublishedAt: "2026-12-22T00:00:00Z"},
		})
	})

	result, err := updater.Check(context.Background(), updater.Options{
		CurrentVersion: "1.0.2",
		APIBase:        "http://api.example.invalid",
		ProxyURL:       proxy.URL,
		GOOS:           "windows",
		GOARCH:         "amd64",
	})
	if err != nil {
		t.Fatalf("Check via proxy: %v", err)
	}
	if proxied.Load() == 0 {
		t.Fatal("explicit update proxy was not used")
	}
	if result.LatestVersion != "1.0.3" || result.Tag != "go-v1.0.3" || !result.UpdateAvailable {
		t.Errorf("unexpected result via proxy: %+v", result)
	}
}

func TestCheckRejectsInvalidExplicitProxy(t *testing.T) {
	var requests atomic.Int32
	server := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		writeJSON(t, w, http.StatusOK, []releaseFixture{})
	})
	_, err := updater.Check(context.Background(), updater.Options{
		CurrentVersion: "1.0.2",
		APIBase:        server.URL,
		ProxyURL:       "ftp://127.0.0.1:21",
	})
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "proxy") {
		t.Fatalf("Check with invalid proxy error = %v, want proxy validation error", err)
	}
	if requests.Load() != 0 {
		t.Fatal("invalid proxy must fail before issuing any request")
	}
}
