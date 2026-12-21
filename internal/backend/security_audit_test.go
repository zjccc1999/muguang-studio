package backend

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestAuditMediaStaticFileBoundary(t *testing.T) {
	app := newAuditTestApp(t)
	uploadsDir := filepath.Join(app.StorageDir, "uploads")
	outputsDir := filepath.Join(app.StorageDir, "outputs")
	auditWriteFile(t, filepath.Join(uploadsDir, "test.txt"), "upload-body")
	auditWriteFile(t, filepath.Join(outputsDir, "video.mp4"), "video-body")
	auditWriteFile(t, filepath.Join(app.StorageDir, "secret.txt"), "ROOT-SECRET")
	auditWriteFile(t, filepath.Join(app.StorageDir, "other", "other.txt"), "OTHER-SECRET")
	externalDir := filepath.Join(filepath.Dir(app.StorageDir), "outside")
	auditWriteFile(t, filepath.Join(externalDir, "secret.txt"), "OUTSIDE-SECRET")
	if err := os.MkdirAll(filepath.Join(uploadsDir, "nested"), 0o755); err != nil {
		t.Fatalf("create nested uploads dir: %v", err)
	}

	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	cases := []struct {
		name       string
		path       string
		wantStatus int
		wantBody   string
		forbidden  []string
	}{
		{name: "media_root_no_listing", path: "/media/", wantStatus: 404, forbidden: []string{"test.txt", "upload-body"}},
		{name: "uploads_dir_no_listing", path: "/media/uploads/", wantStatus: 404, forbidden: []string{"test.txt", "upload-body"}},
		{name: "disk_subdir_no_listing", path: "/media/uploads/nested", wantStatus: 404},
		{name: "uploads_file_ok", path: "/media/uploads/test.txt", wantStatus: 200, wantBody: "upload-body"},
		{name: "outputs_file_ok", path: "/media/outputs/video.mp4", wantStatus: 200, wantBody: "video-body"},
		{name: "traversal_to_storage_root", path: "/media/uploads/../secret.txt", wantStatus: 404, forbidden: []string{"ROOT-SECRET"}},
		{name: "encoded_traversal_to_storage_root", path: "/media/uploads/%2e%2e/secret.txt", wantStatus: 404, forbidden: []string{"ROOT-SECRET"}},
		{name: "storage_root_file_not_allowed", path: "/media/secret.txt", wantStatus: 404, forbidden: []string{"ROOT-SECRET"}},
		{name: "unlisted_subdir_not_allowed", path: "/media/other/other.txt", wantStatus: 404, forbidden: []string{"OTHER-SECRET"}},
		{name: "missing_upload", path: "/media/uploads/missing.txt", wantStatus: 404},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, ts.URL+tc.path, nil)
			if err != nil {
				t.Fatalf("build request %s: %v", tc.path, err)
			}
			resp, err := ts.Client().Do(req)
			if err != nil {
				t.Fatalf("GET %s: %v", tc.path, err)
			}
			body, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil {
				t.Fatalf("read body for %s: %v", tc.path, err)
			}
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("GET %s status = %d, want %d, body=%q", tc.path, resp.StatusCode, tc.wantStatus, string(body))
			}
			if tc.wantStatus == http.StatusOK && string(body) != tc.wantBody {
				t.Fatalf("GET %s body = %q, want %q", tc.path, string(body), tc.wantBody)
			}
			for _, forbidden := range tc.forbidden {
				if strings.Contains(string(body), forbidden) {
					t.Fatalf("GET %s leaked %q in body", tc.path, forbidden)
				}
			}
		})
	}

	t.Run("symlink_rejected", func(t *testing.T) {
		linkPath := filepath.Join(uploadsDir, "link.txt")
		if err := os.Symlink(filepath.Join(externalDir, "secret.txt"), linkPath); err != nil {
			t.Skipf("symlink unavailable on this host: %v", err)
		}
		resp, err := ts.Client().Get(ts.URL + "/media/uploads/link.txt")
		if err != nil {
			t.Fatalf("GET symlink: %v", err)
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatalf("read symlink response: %v", err)
		}
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET symlink status = %d, want 404, body=%q", resp.StatusCode, string(body))
		}
		if strings.Contains(string(body), "OUTSIDE-SECRET") {
			t.Fatalf("symlink response leaked external file")
		}
	})
}

func TestAuditAgentKeyExpiryAndCapabilities(t *testing.T) {
	app := newAuditTestApp(t)
	adminID := auditInsertUser(t, app, "9101", "audit-agent@example.test", "admin")
	now := time.Now().UTC()

	expiredToken := "mgk_audit_expired_key"
	malformedToken := "mgk_audit_malformed_key"
	validToken := "mgk_audit_valid_future_key"
	auditInsertAgentKey(t, app, "ak_audit_expired", adminID, expiredToken, now.Add(-time.Minute).Format(time.RFC3339))
	auditInsertAgentKey(t, app, "ak_audit_malformed", adminID, malformedToken, "2999-01-01 00:00:00")
	auditInsertAgentKey(t, app, "ak_audit_future", adminID, validToken, now.Add(time.Hour).Format(time.RFC3339))

	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	cases := []struct {
		name       string
		token      string
		wantStatus int
		wantCode   string
	}{
		{name: "expired_rfc3339", token: expiredToken, wantStatus: 401, wantCode: "agent_unauthorized"},
		{name: "nonempty_non_rfc3339_fails_closed", token: malformedToken, wantStatus: 401, wantCode: "agent_unauthorized"},
		{name: "future_rfc3339_allowed", token: validToken, wantStatus: 200},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			status, payload := auditAgentCapabilities(t, ts.URL, tc.token)
			if status != tc.wantStatus {
				t.Fatalf("capabilities status = %d, want %d, payload=%v", status, tc.wantStatus, payload)
			}
			if tc.wantStatus != 200 {
				if got := payload["code"]; got != tc.wantCode {
					t.Fatalf("capabilities error code = %v, want %q", got, tc.wantCode)
				}
				return
			}
			if got := payload["userUuid"]; got != "9101" {
				t.Fatalf("capabilities userUuid = %v, want 9101", got)
			}
			if got := payload["workspace"]; got != "shared" {
				t.Fatalf("capabilities workspace = %v, want shared", got)
			}
			if !auditStringListContains(payload["scopes"], "read") {
				t.Fatalf("capabilities scopes = %v, want read", payload["scopes"])
			}
		})
	}
}

func TestAuditAgentKeyCreateNormalizesExpiry(t *testing.T) {
	app := newAuditTestApp(t)
	adminID := auditInsertUser(t, app, "9103", "audit-create-key@example.test", "admin")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	future := time.Now().UTC().Add(3 * time.Hour).Truncate(time.Second)
	offsetInput := future.In(time.FixedZone("UTC+8", 8*3600)).Format(time.RFC3339)
	expected := future.UTC().Format(time.RFC3339)

	created, err := app.createAgentKey(adminID, "audit normalized", []any{"read", "read", "bogus"}, offsetInput)
	if err != nil {
		t.Fatalf("createAgentKey valid expiry: %v", err)
	}
	keyInfo, ok := created["key"].(map[string]any)
	if !ok {
		t.Fatalf("createAgentKey missing key info: %#v", created)
	}
	keyID, _ := keyInfo["id"].(string)
	token, _ := created["token"].(string)
	if keyID == "" || !strings.HasPrefix(token, "mgk_") {
		t.Fatalf("createAgentKey returned invalid key/token: id=%q tokenPrefix=%q", keyID, token)
	}
	row, found, err := app.queryRow("SELECT expires_at, scopes_json FROM agent_keys WHERE id = ?", keyID)
	if err != nil || !found {
		t.Fatalf("query created agent key: found=%v err=%v", found, err)
	}
	stored := str(row, "expires_at")
	if stored != expected {
		t.Fatalf("stored expires_at = %q, want UTC RFC3339 %q", stored, expected)
	}
	parsed, err := time.Parse(time.RFC3339, stored)
	if err != nil {
		t.Fatalf("stored expires_at %q is not strict RFC3339: %v", stored, err)
	}
	if !parsed.Equal(future) {
		t.Fatalf("stored expires_at instant = %s, want %s", parsed, future)
	}
	if got := str(row, "scopes_json"); got != `["read"]` {
		t.Fatalf("stored scopes_json = %q, want [\"read\"]", got)
	}

	status, payload := auditAgentCapabilities(t, ts.URL, token)
	if status != 200 || !auditStringListContains(payload["scopes"], "read") {
		t.Fatalf("created key capabilities status=%d payload=%v", status, payload)
	}

	if _, err := app.createAgentKey(adminID, "past", []string{"read"}, time.Now().UTC().Add(-time.Minute).Format(time.RFC3339)); err == nil {
		t.Fatalf("createAgentKey accepted past expiry")
	}
	if _, err := app.createAgentKey(adminID, "invalid", []string{"read"}, "not-a-date"); err == nil {
		t.Fatalf("createAgentKey accepted unparsable expiry")
	}
	countRow, found, err := app.queryRow("SELECT COUNT(*) AS n FROM agent_keys WHERE user_id = ?", adminID)
	if err != nil || !found {
		t.Fatalf("count agent keys: found=%v err=%v", found, err)
	}
	if rowInt(countRow, "n") != 1 {
		t.Fatalf("rejected createAgentKey calls left rows behind: count=%d", rowInt(countRow, "n"))
	}
}

func TestAuditClientIPProxyTrust(t *testing.T) {
	app := &App{}
	req := httptest.NewRequest(http.MethodGet, "http://example.test/", nil)
	req.RemoteAddr = "203.0.113.9:54321"
	req.Header.Set("X-Forwarded-For", " 198.51.100.7 , 10.0.0.1")

	t.Setenv("TRUST_PROXY", "")
	if got := app.clientIP(req); got != "203.0.113.9" {
		t.Fatalf("untrusted clientIP = %q, want RemoteAddr host 203.0.113.9", got)
	}

	t.Setenv("TRUST_PROXY", "   ")
	if got := app.clientIP(req); got != "203.0.113.9" {
		t.Fatalf("whitespace TRUST_PROXY clientIP = %q, want 203.0.113.9", got)
	}

	t.Setenv("TRUST_PROXY", "1")
	if got := app.clientIP(req); got != "198.51.100.7" {
		t.Fatalf("trusted clientIP = %q, want first XFF entry 198.51.100.7", got)
	}

	req.Header.Del("X-Forwarded-For")
	if got := app.clientIP(req); got != "203.0.113.9" {
		t.Fatalf("trusted without XFF clientIP = %q, want 203.0.113.9", got)
	}
	req.RemoteAddr = "198.51.100.20"
	if got := app.clientIP(req); got != "198.51.100.20" {
		t.Fatalf("clientIP without port = %q, want 198.51.100.20", got)
	}
}

func TestAuditRateLimitManyDistinctKeysBounded(t *testing.T) {
	singleKey := "audit-rl-single-" + t.Name()
	if allowed, retry := consumeRateLimit(singleKey, 1); !allowed || retry != 0 {
		t.Fatalf("first rate limit call = (%v, %d), want (true, 0)", allowed, retry)
	}
	if allowed, retry := consumeRateLimit(singleKey, 1); allowed || retry < 1 {
		t.Fatalf("second rate limit call = (%v, %d), want (false, >=1)", allowed, retry)
	}

	for i := 0; i < 6000; i++ {
		consumeRateLimit(fmt.Sprintf("audit-rl-bulk-%s-%d", t.Name(), i), 1)
	}

	rateMu.Lock()
	size := len(rateWindows)
	rateMu.Unlock()
	if size > 5001 {
		t.Fatalf("rateWindows grew unbounded: size=%d", size)
	}
	if allowed, retry := consumeRateLimit("audit-rl-after-"+t.Name(), 1); !allowed || retry != 0 {
		t.Fatalf("rate limiter unusable after bulk keys = (%v, %d)", allowed, retry)
	}
}

func TestAuditWithTxPanicRollsBackAndReleasesConnection(t *testing.T) {
	app := newAuditTestApp(t)

	if err := app.withTx(func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO settings (key, value) VALUES ('audit_tx_keep', 'committed')`)
		return err
	}); err != nil {
		t.Fatalf("withTx baseline commit: %v", err)
	}

	func() {
		defer func() {
			rec := recover()
			if rec == nil {
				t.Fatalf("withTx did not propagate panic")
			}
			if rec != "boom" {
				t.Fatalf("recovered panic = %v, want boom", rec)
			}
		}()
		_ = app.withTx(func(tx *sql.Tx) error {
			if _, err := tx.Exec(`INSERT INTO settings (key, value) VALUES ('audit_tx_panic', 'rolled-back')`); err != nil {
				return err
			}
			panic("boom")
		})
	}()

	row, ok, err := app.queryRow("SELECT 1 AS v")
	if err != nil || !ok || rowInt(row, "v") != 1 {
		t.Fatalf("queryRow after panic = (%v, %v, %v), want value 1", row, ok, err)
	}
	if inUse := app.DB.Stats().InUse; inUse != 0 {
		t.Fatalf("DB connections still in use after panic rollback: %d", inUse)
	}

	if row, ok, err = app.queryRow("SELECT value FROM settings WHERE key = 'audit_tx_keep'"); err != nil || !ok || str(row, "value") != "committed" {
		t.Fatalf("baseline commit missing after panic: row=%v ok=%v err=%v", row, ok, err)
	}
	if row, ok, err = app.queryRow("SELECT value FROM settings WHERE key = 'audit_tx_panic'"); err != nil {
		t.Fatalf("query rolled-back row: %v", err)
	} else if ok {
		t.Fatalf("panicking transaction was not rolled back: row=%v", row)
	}
}

func TestAuditUpdateDownloadRejectsUnverifiedAssets(t *testing.T) {
	app := newAuditTestApp(t)
	t.Setenv("MUGUANG_UPDATE_REPO", "audit/muguang-test")
	t.Setenv("MUGUANG_GITHUB_TOKEN", "audit-token")

	adminID := auditInsertUser(t, app, "9102", "audit-update@example.test", "admin")
	adminToken, err := app.signToken(Row{"id": adminID, "role": "admin", "email": "audit-update@example.test"})
	if err != nil {
		t.Fatalf("sign admin token: %v", err)
	}

	var canaryHits atomic.Int32
	canary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		canaryHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("untrusted update payload"))
	}))
	t.Cleanup(canary.Close)

	assetName := "muguang-go-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		assetName += ".exe"
	}
	untrustedURL := canary.URL + "/" + assetName

	cases := []struct {
		name         string
		digest       string
		wantContains string
	}{
		{name: "missing_sha256", digest: "", wantContains: "SHA-256"},
		{name: "malformed_sha256", digest: "sha256:" + strings.Repeat("z", 64), wantContains: "SHA-256"},
		{name: "untrusted_download_url", digest: "sha256:" + strings.Repeat("a", 64), wantContains: "不受信任"},
	}

	appServer := httptest.NewServer(app.Handler())
	t.Cleanup(appServer.Close)

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			var apiHits atomic.Int32
			fakeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				apiHits.Add(1)
				if !strings.HasSuffix(r.URL.Path, "/repos/audit/muguang-test/releases") {
					http.NotFound(w, r)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode([]any{
					map[string]any{
						"tag_name":     "go-v9.9.9",
						"name":         "Go Runtime 9.9.9",
						"html_url":     "https://github.com/audit/muguang-test/releases/tag/go-v9.9.9",
						"body":         "audit release",
						"published_at": "2026-12-01T00:00:00Z",
						"draft":        false,
						"prerelease":   false,
						"assets": []any{
							map[string]any{
								"name":                 assetName,
								"browser_download_url": untrustedURL,
								"size":                 4,
								"digest":               tc.digest,
							},
						},
					},
				})
			}))
			t.Cleanup(fakeAPI.Close)
			t.Setenv("MUGUANG_GITHUB_API", fakeAPI.URL)

			req, err := http.NewRequest(http.MethodPost, appServer.URL+"/api/admin/updates/download", strings.NewReader(`{"token":"audit-token"}`))
			if err != nil {
				t.Fatalf("build download request: %v", err)
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+adminToken)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("download request: %v", err)
			}
			body, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil {
				t.Fatalf("read download response: %v", err)
			}
			if resp.StatusCode != http.StatusBadGateway {
				t.Fatalf("download status = %d, want 502, body=%q", resp.StatusCode, string(body))
			}
			if !strings.Contains(string(body), tc.wantContains) {
				t.Fatalf("download error body = %q, want it to contain %q", string(body), tc.wantContains)
			}
			if apiHits.Load() == 0 {
				t.Fatalf("fake release API was never queried")
			}
			if canaryHits.Load() != 0 {
				t.Fatalf("untrusted asset URL was requested %d times", canaryHits.Load())
			}
			updatesDir := app.dataPath("updates")
			entries, err := os.ReadDir(updatesDir)
			if err == nil && len(entries) != 0 {
				t.Fatalf("rejected download left files in %s: %d entries", updatesDir, len(entries))
			}
			if err != nil && !os.IsNotExist(err) {
				t.Fatalf("inspect updates dir: %v", err)
			}
		})
	}
}
