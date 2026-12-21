// Package updater checks GitHub Releases for stable Go-edition builds.
package updater

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/zjccc1999/muguang-studio/internal/version"
)

const (
	defaultRepository        = "zjccc1999/muguang-studio"
	defaultAPIBase           = "https://api.github.com"
	gitHubAPIVersion         = "2022-11-28"
	maxResponseBytes         = 8 << 20
	defaultHTTPTimeout       = 15 * time.Second
	credentialCommandTimeout = 5 * time.Second
)

var (
	goReleaseTagPattern = regexp.MustCompile(`^go-v([0-9]+)\.([0-9]+)\.([0-9]+)$`)
	versionPattern      = regexp.MustCompile(`^v?([0-9]+)\.([0-9]+)\.([0-9]+)$`)
	repositoryPattern   = regexp.MustCompile(`^[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?/[A-Za-z0-9._-]+$`)
	sha256DigestPattern = regexp.MustCompile(`(?i)^sha256:([0-9a-f]{64})$`)
)

var tokenEnvironmentVariables = [...]string{
	"MUGUANG_GITHUB_TOKEN",
	"GITHUB_TOKEN",
	"GH_TOKEN",
}

// ErrNoStableRelease means the repository has no published stable Go Runtime release yet.
var ErrNoStableRelease = errors.New("no stable Go edition release")

// Asset is a downloadable file attached to a GitHub release.
type Asset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Size               int64  `json:"size"`
	Digest             string `json:"digest"`
}

// Result is the outcome of an update check.
type Result struct {
	CurrentVersion  string `json:"currentVersion"`
	LatestVersion   string `json:"latestVersion"`
	Tag             string `json:"tag"`
	ReleaseName     string `json:"releaseName,omitempty"`
	ReleaseURL      string `json:"releaseUrl,omitempty"`
	PublishedAt     string `json:"publishedAt,omitempty"`
	Notes           string `json:"notes,omitempty"`
	UpdateAvailable bool   `json:"updateAvailable"`
	DownloadURL     string `json:"downloadUrl,omitempty"`
	AssetName       string `json:"assetName,omitempty"`
	AssetSHA256     string `json:"assetSha256,omitempty"`
}

// Options configures Check. Zero values select the production defaults.
type Options struct {
	CurrentVersion string
	Repository     string
	APIBase        string
	Token          string
	GOOS           string
	GOARCH         string
	Channel        string // "stable" (default) or "beta"
	Client         *http.Client
	ProxyURL       string // optional http/https/socks5/socks5h proxy for release checks
}

// ParseProxyURL validates an operator-supplied update proxy address. Only
// explicit HTTP(S) and SOCKS5 proxy URLs are accepted; an empty value means
// "no explicit proxy" and is handled by the caller.
func ParseProxyURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("proxy URL is empty")
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy URL: %w", err)
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, fmt.Errorf("invalid proxy URL %q: only http, https, socks5 and socks5h proxies are supported", raw)
	}
	if parsed.Hostname() == "" {
		return nil, fmt.Errorf("invalid proxy URL %q: host is required", raw)
	}
	if port := parsed.Port(); port != "" {
		n, convErr := strconv.Atoi(port)
		if convErr != nil || n < 1 || n > 65535 {
			return nil, fmt.Errorf("invalid proxy URL %q: invalid port", raw)
		}
	}
	return parsed, nil
}

// NewProxyTransport builds an HTTP transport that routes through proxyURL when
// provided, or keeps Go's environment-proxy behavior (HTTP_PROXY / HTTPS_PROXY /
// NO_PROXY) when proxyURL is empty.
func NewProxyTransport(proxyURL string) (*http.Transport, error) {
	base, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		base = &http.Transport{}
	}
	transport := base.Clone()
	proxyURL = strings.TrimSpace(proxyURL)
	if proxyURL == "" {
		transport.Proxy = http.ProxyFromEnvironment
		return transport, nil
	}
	parsed, err := ParseProxyURL(proxyURL)
	if err != nil {
		return nil, err
	}
	transport.Proxy = http.ProxyURL(parsed)
	return transport, nil
}

// NewHTTPClient builds an HTTP client with the requested timeout and proxy
// configuration.
func NewHTTPClient(proxyURL string, timeout time.Duration) (*http.Client, error) {
	transport, err := NewProxyTransport(proxyURL)
	if err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = defaultHTTPTimeout
	}
	return &http.Client{Timeout: timeout, Transport: transport}, nil
}

type githubRelease struct {
	TagName     string  `json:"tag_name"`
	Name        string  `json:"name"`
	HTMLURL     string  `json:"html_url"`
	Body        string  `json:"body"`
	PublishedAt string  `json:"published_at"`
	Draft       bool    `json:"draft"`
	Prerelease  bool    `json:"prerelease"`
	Assets      []Asset `json:"assets"`
}

type parsedVersion struct {
	parts     [3]*big.Int
	canonical string
}

// Check queries GitHub Releases and selects the highest stable Go-edition tag.
func Check(ctx context.Context, opts Options) (Result, error) {
	repository := opts.Repository
	if repository == "" {
		repository = defaultRepository
	}
	if err := validateRepository(repository); err != nil {
		return Result{}, err
	}

	apiBase := strings.TrimSpace(opts.APIBase)
	if apiBase == "" {
		apiBase = defaultAPIBase
	}
	apiBase = strings.TrimRight(apiBase, "/")
	if apiBase == "" {
		return Result{}, errors.New("invalid API base URL")
	}

	rawCurrent := strings.TrimSpace(opts.CurrentVersion)
	if rawCurrent == "" {
		rawCurrent = version.Version
	}
	rawCurrent = strings.TrimSpace(rawCurrent)
	if strings.HasPrefix(rawCurrent, "go-v") {
		rawCurrent = strings.TrimPrefix(rawCurrent, "go-")
	}
	current, err := parseVersion(rawCurrent)
	if err != nil {
		return Result{}, fmt.Errorf("invalid current version: %w", err)
	}

	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := opts.GOARCH
	if goarch == "" {
		goarch = runtime.GOARCH
	}

	if ctx == nil {
		ctx = context.Background()
	}
	endpoint := apiBase + "/repos/" + repository + "/releases?per_page=100"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return Result{}, fmt.Errorf("create GitHub releases request: %w", err)
	}

	token := strings.TrimSpace(opts.Token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", gitHubAPIVersion)
	req.Header.Set("User-Agent", "muguang-go/"+version.Version)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	client := opts.Client
	if client == nil {
		var clientErr error
		client, clientErr = NewHTTPClient(opts.ProxyURL, defaultHTTPTimeout)
		if clientErr != nil {
			return Result{}, clientErr
		}
	}

	resp, err := client.Do(req)
	if err != nil {
		return Result{}, wrapRequestError("fetch GitHub releases", err, token)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return Result{}, wrapRequestError("read GitHub releases response", err, token)
	}
	if len(body) > maxResponseBytes {
		return Result{}, errors.New("GitHub API response exceeds 8 MiB limit")
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return Result{}, githubStatusError(resp, body, token)
	}

	var releases []githubRelease
	if err := json.Unmarshal(body, &releases); err != nil {
		return Result{}, fmt.Errorf("decode GitHub releases: %w", err)
	}

	var (
		best   *githubRelease
		latest parsedVersion
	)
	for i := range releases {
		release := &releases[i]
		if release.Draft {
			continue
		}
		if release.Prerelease && !strings.EqualFold(strings.TrimSpace(opts.Channel), "beta") {
			continue
		}
		parsed, ok := parseGoReleaseTag(release.TagName)
		if !ok {
			continue
		}
		if best == nil || compareParsed(parsed, latest) > 0 {
			best = release
			latest = parsed
		}
	}
	if best == nil {
		return Result{}, fmt.Errorf("%w found for %s", ErrNoStableRelease, repository)
	}

	result := Result{
		CurrentVersion:  current.canonical,
		LatestVersion:   latest.canonical,
		Tag:             best.TagName,
		ReleaseName:     best.Name,
		ReleaseURL:      best.HTMLURL,
		PublishedAt:     best.PublishedAt,
		Notes:           strings.TrimSpace(best.Body),
		UpdateAvailable: compareParsed(latest, current) > 0,
	}
	result.AssetName, result.DownloadURL, result.AssetSHA256 = selectAsset(best.Assets, latest.canonical, goos, goarch)
	return result, nil
}

// ResolveToken returns a GitHub token from the environment or local credential
// helpers, in priority order. Failures return an empty string without logging.
func ResolveToken() string {
	for _, name := range tokenEnvironmentVariables {
		if token := strings.TrimSpace(os.Getenv(name)); token != "" {
			return token
		}
	}
	if token := ghAuthToken(); token != "" {
		return token
	}
	return gitCredentialToken()
}

// CompareVersions compares two MAJOR.MINOR.PATCH versions numerically.
func CompareVersions(a, b string) (int, error) {
	av, err := parseVersion(a)
	if err != nil {
		return 0, err
	}
	bv, err := parseVersion(b)
	if err != nil {
		return 0, err
	}
	return compareParsed(av, bv), nil
}

// ExpectedAssetName returns the release asset name for a platform.
func ExpectedAssetName(version, goos, goarch string) string {
	_ = version // Asset names are stable across release versions.
	goos = strings.ToLower(strings.TrimSpace(goos))
	goarch = strings.ToLower(strings.TrimSpace(goarch))
	if goos == "" || goarch == "" {
		return ""
	}
	name := "muguang-go-" + goos + "-" + goarch
	if goos == "windows" {
		name += ".exe"
	}
	return name
}

func validateRepository(repository string) error {
	if !repositoryPattern.MatchString(repository) {
		return fmt.Errorf("invalid repository %q: expected owner/repo", repository)
	}
	owner, name, _ := strings.Cut(repository, "/")
	if name == "." || name == ".." || len(owner) > 39 || len(name) > 100 {
		return fmt.Errorf("invalid repository %q: expected owner/repo", repository)
	}
	return nil
}

func parseVersion(raw string) (parsedVersion, error) {
	matches := versionPattern.FindStringSubmatch(raw)
	if matches == nil {
		return parsedVersion{}, fmt.Errorf("invalid version %q: expected MAJOR.MINOR.PATCH with optional v prefix", raw)
	}
	var parts [3]*big.Int
	for i := range parts {
		n, ok := new(big.Int).SetString(matches[i+1], 10)
		if !ok {
			return parsedVersion{}, fmt.Errorf("invalid version %q", raw)
		}
		parts[i] = n
	}
	canonical := parts[0].String() + "." + parts[1].String() + "." + parts[2].String()
	return parsedVersion{parts: parts, canonical: canonical}, nil
}

func parseGoReleaseTag(tag string) (parsedVersion, bool) {
	if !goReleaseTagPattern.MatchString(tag) {
		return parsedVersion{}, false
	}
	parsed, err := parseVersion(tag[len("go-"):])
	if err != nil {
		return parsedVersion{}, false
	}
	return parsed, true
}

func compareParsed(a, b parsedVersion) int {
	for i := range a.parts {
		if cmp := a.parts[i].Cmp(b.parts[i]); cmp != 0 {
			return cmp
		}
	}
	return 0
}

func selectAsset(assets []Asset, releaseVersion, goos, goarch string) (name, downloadURL, sha256 string) {
	expected := ExpectedAssetName(releaseVersion, goos, goarch)
	if expected == "" {
		return "", "", ""
	}
	for _, asset := range assets {
		if asset.Name != expected {
			continue
		}
		return asset.Name, asset.BrowserDownloadURL, normalizeSHA256(asset.Digest)
	}
	return "", "", ""
}

func normalizeSHA256(digest string) string {
	matches := sha256DigestPattern.FindStringSubmatch(strings.TrimSpace(digest))
	if matches == nil {
		return ""
	}
	return strings.ToLower(matches[1])
}

func wrapRequestError(action string, err error, token string) error {
	if token == "" || !strings.Contains(err.Error(), token) {
		return fmt.Errorf("%s: %w", action, err)
	}
	return fmt.Errorf("%s: %s", action, strings.ReplaceAll(err.Error(), token, "[REDACTED]"))
}

func githubStatusError(resp *http.Response, body []byte, token string) error {
	message := ""
	var payload struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(body, &payload); err == nil {
		message = strings.TrimSpace(payload.Message)
	}
	status := fmt.Sprintf("HTTP %d", resp.StatusCode)
	if text := http.StatusText(resp.StatusCode); text != "" {
		status += " " + text
	}
	msg := "GitHub API request failed: " + status
	if message != "" {
		msg += ": " + message
	}
	if token != "" {
		msg = strings.ReplaceAll(msg, token, "[REDACTED]")
	}
	return errors.New(msg)
}

func ghAuthToken() string {
	ctx, cancel := context.WithTimeout(context.Background(), credentialCommandTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", "auth", "token")
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_COLOR=1")
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(out), "\n") {
		if token := strings.TrimSpace(line); token != "" {
			return token
		}
	}
	return ""
}

func gitCredentialToken() string {
	ctx, cancel := context.WithTimeout(context.Background(), credentialCommandTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "credential", "fill")
	cmd.Stdin = strings.NewReader("protocol=https\nhost=github.com\n\n")
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(out), "\n") {
		key, value, ok := strings.Cut(strings.TrimSuffix(line, "\r"), "=")
		if !ok || key != "password" {
			continue
		}
		if token := strings.TrimSpace(value); token != "" {
			return token
		}
	}
	return ""
}
