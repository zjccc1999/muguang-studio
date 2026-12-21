package backend

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func gsDecodeJSON(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode JSON %q: %v", string(body), err)
	}
	return out
}

func TestSecuritySecretCryptoEdgeCases(t *testing.T) {
	app := newAuditTestApp(t)

	for _, plain := range []string{"sk-test-1234567890", "中文密钥-🔐", strings.Repeat("k", 4096)} {
		enc := app.encryptSecret(plain)
		if !strings.HasPrefix(enc, "v1:") {
			t.Fatalf("encryptSecret(%d bytes) did not produce v1 envelope", len(plain))
		}
		if got := app.decryptSecret(enc); got != plain {
			t.Fatalf("decryptSecret roundtrip mismatch: got %d bytes, want %d", len(got), len(plain))
		}
	}
	if got := app.encryptSecret(""); got != "" || app.decryptSecret("") != "" {
		t.Fatal("empty secret must remain empty")
	}
	// Legacy non-enveloped values stay readable for migration compatibility.
	if got := app.decryptSecret("legacy-plain-key"); got != "legacy-plain-key" {
		t.Fatalf("legacy decrypt = %q", got)
	}

	valid := app.encryptSecret("boundary-secret")
	parts := strings.Split(valid, ":")
	if len(parts) != 4 {
		t.Fatalf("unexpected envelope shape: %q", valid)
	}
	malformed := []string{
		"v1:AAAA:AAAA:AAAA",           // decoded nonce/tag/data are too short
		"v1:not-base64:!!!!:also-bad", // invalid base64
		"v1:" + parts[1] + ":" + parts[2] + ":AAAA",
		"v1:!!!!:" + parts[2] + ":" + parts[3],
		"v1:" + parts[1] + ":!!!!:" + parts[3],
		"v1:" + parts[1] + ":" + parts[2] + ":!!!!",
	}
	for _, blob := range malformed {
		if got := app.decryptSecret(blob); got != "" {
			t.Fatalf("malformed blob %q decrypted to %q, want empty", blob, got)
		}
	}
	// Flip one ciphertext byte: AEAD tag must reject it.
	raw := []byte(parts[3])
	if len(raw) > 0 {
		raw[len(raw)-1] ^= 1
	}
	tampered := "v1:" + parts[1] + ":" + parts[2] + ":" + string(raw)
	if got := app.decryptSecret(tampered); got != "" {
		t.Fatalf("tampered ciphertext decrypted to %q", got)
	}

	if keyHint("") != "" || keyHint("a") != "••••" || keyHint("ab") != "••••" {
		t.Fatalf("short key hints leak characters: %q %q", keyHint("a"), keyHint("ab"))
	}
	longKey := "sk-1234567890abcdef"
	hint := keyHint(longKey)
	if hint != "sk-12••••cdef" || strings.Contains(hint, "34567890ab") {
		t.Fatalf("long key hint = %q", hint)
	}
	for _, key := range []string{"a", "ab"} {
		if hint := keyHint(key); strings.Contains(hint, key) {
			t.Fatalf("short key %q leaked through hint %q", key, hint)
		}
	}
}

func TestSecuritySessionPasswordVersionAndStaleRole(t *testing.T) {
	app := newAuditTestApp(t)
	userID := auditInsertUser(t, app, "8811", "gs-session@example.test", "creator")
	adminID := auditInsertUser(t, app, "8812", "gs-session-admin@example.test", "admin")
	adminToken := boundsToken(t, app, adminID, "gs-session-admin@example.test", "admin")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	// Tokens issued without a pwv claim (legacy/test shape) remain accepted.
	legacyToken := boundsToken(t, app, userID, "gs-session@example.test", "creator")
	if status, body, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/auth/me", legacyToken, nil); status != http.StatusOK {
		t.Fatalf("legacy token /auth/me status=%d body=%q", status, string(body))
	}

	status, body, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/auth/login", "", map[string]any{
		"email": "gs-session@example.test", "password": "audit-password-123",
	})
	if status != http.StatusOK {
		t.Fatalf("login status=%d body=%q", status, string(body))
	}
	loginPayload := gsDecodeJSON(t, body)
	loginToken, _ := loginPayload["token"].(string)
	if loginToken == "" {
		t.Fatalf("login returned no token: %q", string(body))
	}
	if status, body, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/auth/me", loginToken, nil); status != http.StatusOK {
		t.Fatalf("fresh login token /auth/me status=%d body=%q", status, string(body))
	}

	// Role claims are advisory only: authorization must come from the DB row.
	staleAdmin := boundsToken(t, app, userID, "gs-session@example.test", "admin")
	if status, body, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/admin/users", staleAdmin, nil); status != http.StatusForbidden {
		t.Fatalf("stale admin role claim status=%d body=%q, want 403", status, string(body))
	}

	// Admin password reset bumps the stored hash version and invalidates the old session.
	status, body, _ = boundsRequest(t, http.MethodPatch, ts.URL+fmt.Sprintf("/api/admin/users/%d", userID), adminToken, map[string]any{
		"password": "gs-new-password-456",
	})
	if status != http.StatusOK {
		t.Fatalf("admin reset password status=%d body=%q", status, string(body))
	}
	if status, body, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/auth/me", loginToken, nil); status != http.StatusUnauthorized {
		t.Fatalf("old session after password reset status=%d body=%q, want 401", status, string(body))
	}
	status, body, _ = boundsRequest(t, http.MethodPost, ts.URL+"/api/auth/login", "", map[string]any{
		"email": "gs-session@example.test", "password": "gs-new-password-456",
	})
	if status != http.StatusOK {
		t.Fatalf("login with new password status=%d body=%q", status, string(body))
	}
	newToken, _ := gsDecodeJSON(t, body)["token"].(string)
	if status, body, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/auth/me", newToken, nil); status != http.StatusOK {
		t.Fatalf("new session /auth/me status=%d body=%q", status, string(body))
	}

	t.Setenv("COOKIE_SECURE", "1")
	rr := httptest.NewRecorder()
	app.clearAuthCookie(rr)
	cookie := rr.Header().Get("Set-Cookie")
	for _, want := range []string{"mg_token=", "Max-Age=0", "HttpOnly", "SameSite=Lax", "Secure"} {
		if !strings.Contains(cookie, want) {
			t.Fatalf("clearAuthCookie header %q missing %q", cookie, want)
		}
	}
}

func TestSecurityLoginDisabledAccountNeedsValidPassword(t *testing.T) {
	app := newAuditTestApp(t)
	userID := auditInsertUser(t, app, "8821", "gs-disabled@example.test", "creator")
	if _, err := app.execSQL("UPDATE users SET status = 'disabled' WHERE id = ?", userID); err != nil {
		t.Fatalf("disable user: %v", err)
	}
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	status, body, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/auth/login", "", map[string]any{
		"email": "gs-disabled@example.test", "password": "wrong-password",
	})
	if status != http.StatusUnauthorized || gsDecodeError(t, body) != "邮箱或密码不正确" {
		t.Fatalf("disabled wrong-password login status=%d body=%q, want generic 401", status, string(body))
	}
	status, body, _ = boundsRequest(t, http.MethodPost, ts.URL+"/api/auth/login", "", map[string]any{
		"email": "gs-disabled@example.test", "password": "audit-password-123",
	})
	if status != http.StatusForbidden || !strings.Contains(string(body), "停用") {
		t.Fatalf("disabled correct-password login status=%d body=%q, want 403 disabled", status, string(body))
	}
	status, body, _ = boundsRequest(t, http.MethodPost, ts.URL+"/api/auth/login", "", map[string]any{
		"email": "gs-missing@example.test", "password": "whatever-password",
	})
	if status != http.StatusUnauthorized || gsDecodeError(t, body) != "邮箱或密码不正确" {
		t.Fatalf("unknown email login status=%d body=%q, want same generic 401", status, string(body))
	}
}

func TestCoreConfigHidesStoragePathsFromNonAdmins(t *testing.T) {
	app := newAuditTestApp(t)
	creatorID := auditInsertUser(t, app, "8831", "gs-config-creator@example.test", "creator")
	adminID := auditInsertUser(t, app, "8832", "gs-config-admin@example.test", "admin")
	creatorToken := boundsToken(t, app, creatorID, "gs-config-creator@example.test", "creator")
	adminToken := boundsToken(t, app, adminID, "gs-config-admin@example.test", "admin")
	auditInsertAgentKey(t, app, "ak_gs_config", adminID, "mgk_gs_config_token", "")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	status, body, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/config", creatorToken, nil)
	if status != http.StatusOK {
		t.Fatalf("creator /api/config status=%d body=%q", status, string(body))
	}
	payload := gsDecodeJSON(t, body)
	if _, exposed := payload["storage"]; exposed {
		t.Fatalf("creator /api/config exposed storage: %q", string(body))
	}
	for _, secretPath := range []string{app.StorageDir, app.DataDir} {
		if bytes.Contains(body, []byte(secretPath)) {
			t.Fatalf("creator /api/config leaked filesystem path %q", secretPath)
		}
	}
	if _, ok := payload["resolutions"]; !ok {
		t.Fatal("creator /api/config lost resolutions field")
	}

	status, body, _ = boundsRequest(t, http.MethodGet, ts.URL+"/api/config", adminToken, nil)
	if status != http.StatusOK {
		t.Fatalf("admin /api/config status=%d body=%q", status, string(body))
	}
	adminPayload := gsDecodeJSON(t, body)
	storage, ok := adminPayload["storage"].(map[string]any)
	if !ok || storage["root"] != app.StorageDir || storage["data"] != app.DataDir {
		t.Fatalf("admin /api/config storage = %v, want root/data paths", adminPayload["storage"])
	}

	// Agent auth is never treated as an interactive admin session.
	status, body, _ = boundsRequest(t, http.MethodGet, ts.URL+"/api/agent/v1/config", "mgk_gs_config_token", nil)
	if status != http.StatusOK {
		t.Fatalf("agent config status=%d body=%q", status, string(body))
	}
	agentPayload := gsDecodeJSON(t, body)
	if _, exposed := agentPayload["storage"]; exposed || bytes.Contains(body, []byte(app.StorageDir)) {
		t.Fatalf("agent config exposed storage: %q", string(body))
	}
}

func TestAdminUserGuardsDisabledAdminAndCreditsBounds(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	adminID := auditInsertUser(t, app, "8841", "gs-guard-admin@example.test", "admin")
	adminToken := boundsToken(t, app, adminID, "gs-guard-admin@example.test", "admin")

	// Credits bounds match admin update (0..100000000); invalid values never insert.
	before := gsRowCount(t, app, "users", "id", adminID)
	for _, credits := range []any{float64(100000001), float64(-1), "100000001"} {
		status, body, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/admin/users", adminToken, map[string]any{
			"uuid": "99001122", "name": "Bad Credits", "email": "gs-bad-credits@example.test",
			"password": "valid-password-123", "role": "creator", "credits": credits,
		})
		if status != http.StatusBadRequest {
			t.Fatalf("create user credits=%v status=%d body=%q, want 400", credits, status, string(body))
		}
	}
	if gsRowCount(t, app, "users", "id", adminID) != before {
		t.Fatal("invalid credit user was inserted")
	}

	// A disabled admin is not part of the active-admin invariant: delete/demote/disable must succeed.
	disabledAdminID := auditInsertUser(t, app, "8842", "gs-disabled-admin@example.test", "admin")
	if _, err := app.execSQL("UPDATE users SET status = 'disabled' WHERE id = ?", disabledAdminID); err != nil {
		t.Fatalf("disable admin fixture: %v", err)
	}
	status, body, _ := boundsRequest(t, http.MethodPatch, ts.URL+fmt.Sprintf("/api/admin/users/%d", disabledAdminID), adminToken, map[string]any{"role": "creator"})
	if status != http.StatusOK {
		t.Fatalf("demote disabled admin status=%d body=%q, want 200", status, string(body))
	}
	status, body, _ = boundsRequest(t, http.MethodPatch, ts.URL+fmt.Sprintf("/api/admin/users/%d", disabledAdminID), adminToken, map[string]any{"status": "disabled"})
	if status != http.StatusOK {
		t.Fatalf("disable already-disabled admin status=%d body=%q, want 200", status, string(body))
	}
	if _, err := app.execSQL("UPDATE users SET role = 'admin' WHERE id = ?", disabledAdminID); err != nil {
		t.Fatalf("restore disabled admin role: %v", err)
	}
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+fmt.Sprintf("/api/admin/users/%d", disabledAdminID), adminToken, nil)
	if status != http.StatusOK {
		t.Fatalf("delete disabled admin status=%d body=%q, want 200", status, string(body))
	}

	// Last active admin still cannot demote or disable itself.
	status, body, _ = boundsRequest(t, http.MethodPatch, ts.URL+fmt.Sprintf("/api/admin/users/%d", adminID), adminToken, map[string]any{"role": "creator"})
	if status != http.StatusBadRequest {
		t.Fatalf("last active admin self-demote status=%d body=%q, want 400", status, string(body))
	}
	status, body, _ = boundsRequest(t, http.MethodPatch, ts.URL+fmt.Sprintf("/api/admin/users/%d", adminID), adminToken, map[string]any{"status": "disabled"})
	if status != http.StatusBadRequest {
		t.Fatalf("last active admin self-disable status=%d body=%q, want 400", status, string(body))
	}
	// With a second active admin, self-demotion succeeds and the old admin token stops working.
	secondID := auditInsertUser(t, app, "8843", "gs-second-admin@example.test", "admin")
	status, body, _ = boundsRequest(t, http.MethodPatch, ts.URL+fmt.Sprintf("/api/admin/users/%d", adminID), adminToken, map[string]any{"role": "creator"})
	if status != http.StatusOK {
		t.Fatalf("self-demote with second admin status=%d body=%q, want 200", status, string(body))
	}
	status, body, _ = boundsRequest(t, http.MethodGet, ts.URL+"/api/admin/users", adminToken, nil)
	if status != http.StatusForbidden {
		t.Fatalf("demoted admin old token status=%d body=%q, want 403", status, string(body))
	}
	secondToken := boundsToken(t, app, secondID, "gs-second-admin@example.test", "admin")
	if status, body, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/admin/users", secondToken, nil); status != http.StatusOK {
		t.Fatalf("second admin token status=%d body=%q, want 200", status, string(body))
	}
}

func TestAdminSkillUpdatePreservesFields(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	adminID := auditInsertUser(t, app, "8851", "gs-skill-admin@example.test", "admin")
	token := boundsToken(t, app, adminID, "gs-skill-admin@example.test", "admin")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	status, body, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/admin/skills", token, map[string]any{
		"key": "gs_keep_fields", "name": "Keep Fields", "content": "custom skill instructions 1234567890",
		"fields": []any{map[string]any{"key": "style", "label": "风格", "type": "text", "placeholder": "输入风格"}},
	})
	if status != http.StatusCreated {
		t.Fatalf("create skill status=%d body=%q", status, string(body))
	}
	skill := gsDecodeJSON(t, body)["skill"].(map[string]any)
	id := int64(skill["id"].(float64))
	if arr, _ := skill["fields"].([]any); len(arr) != 1 {
		t.Fatalf("created skill fields=%v", skill["fields"])
	}
	status, body, _ = boundsRequest(t, http.MethodPatch, ts.URL+fmt.Sprintf("/api/admin/skills/%d", id), token, map[string]any{"name": "Renamed"})
	if status != http.StatusOK {
		t.Fatalf("rename skill status=%d body=%q", status, string(body))
	}
	renamed := gsDecodeJSON(t, body)["skill"].(map[string]any)
	fields, _ := renamed["fields"].([]any)
	if len(fields) != 1 {
		t.Fatalf("renaming skill wiped fields: %v", renamed["fields"])
	}
	field := fields[0].(map[string]any)
	if field["key"] != "style" || field["label"] != "风格" {
		t.Fatalf("renamed skill field=%v", field)
	}
	if renamed["content"] != "custom skill instructions 1234567890" {
		t.Fatalf("renamed skill content changed: %v", renamed["content"])
	}
}

func TestAdminPutSettingsAtomicValidationAndRetention(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	fx := gsSeedDeleteFixture(t, app)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	// Invalid retention must reject the entire request before any settings write.
	status, body, _ := boundsRequest(t, http.MethodPut, ts.URL+"/api/admin/settings", fx.actorToken, map[string]any{
		"siteName": "Must Not Apply", "generatedRetentionDays": 12,
	})
	if status != http.StatusBadRequest {
		t.Fatalf("invalid settings status=%d body=%q, want 400", status, string(body))
	}
	if got := app.getSetting("site_name", ""); got != "" {
		t.Fatalf("rejected settings partially wrote site_name=%q", got)
	}
	if got := app.getSetting("retention_initialized_at", ""); got != "" {
		t.Fatalf("rejected settings initialized retention=%q", got)
	}

	status, body, _ = boundsRequest(t, http.MethodPut, ts.URL+"/api/admin/settings", fx.actorToken, map[string]any{
		"siteName": "GS Site", "defaultChannelId": fx.channel2ID,
		"generatedRetentionDays": 7, "logRetentionDays": 30,
	})
	if status != http.StatusOK {
		t.Fatalf("valid settings status=%d body=%q", status, string(body))
	}
	if got := app.getSetting("site_name", ""); got != "GS Site" {
		t.Fatalf("site_name=%q, want GS Site", got)
	}
	if got := app.getSetting("default_channel_id", ""); got != fmt.Sprintf("%d", fx.channel2ID) {
		t.Fatalf("default_channel_id=%q, want %d", got, fx.channel2ID)
	}
	row, _, _ := app.queryRow("SELECT is_default FROM channels WHERE id = ?", fx.channel2ID)
	if !rowBool(row, "is_default") {
		t.Fatal("selected default channel was not marked default")
	}
	row, _, _ = app.queryRow("SELECT is_default FROM channels WHERE id = ?", fx.channel1ID)
	if rowBool(row, "is_default") {
		t.Fatal("previous default channel still marked default")
	}
	if got := app.getSetting("generated_retention_days", ""); got != "7" {
		t.Fatalf("generated_retention_days=%q, want 7", got)
	}
	if got := app.getSetting("log_retention_days", ""); got != "30" {
		t.Fatalf("log_retention_days=%q, want 30", got)
	}
	if got := app.getSetting("retention_outputs_not_before", ""); got == "" {
		t.Fatal("shortening generated retention did not set a grace not-before timestamp")
	}
	if got := app.getSetting("retention_initialized_at", ""); got == "" {
		t.Fatal("retention settings were not initialized transactionally")
	}
}

func TestAdminUpdateProxySettingValidationAndPersistence(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	adminID := auditInsertUser(t, app, "8891", "gs-proxy-admin@example.test", "admin")
	creatorID := auditInsertUser(t, app, "8892", "gs-proxy-creator@example.test", "creator")
	adminToken := boundsToken(t, app, adminID, "gs-proxy-admin@example.test", "admin")
	creatorToken := boundsToken(t, app, creatorID, "gs-proxy-creator@example.test", "creator")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	const invalidProxyMsg = "请输入有效的代理地址（支持 http://、https://、socks5://、socks5h://）"

	// Creators cannot change admin settings.
	status, body, _ := boundsRequest(t, http.MethodPut, ts.URL+"/api/admin/settings", creatorToken, map[string]any{
		"updateProxy": "http://127.0.0.1:7890",
	})
	if status != http.StatusForbidden || gsDecodeError(t, body) != "需要管理员权限" {
		t.Fatalf("creator PUT settings status=%d body=%q, want 403", status, string(body))
	}
	if got := app.getSetting("update_proxy", ""); got != "" {
		t.Fatalf("creator PUT settings wrote update_proxy=%q", got)
	}

	for _, raw := range []any{
		"ftp://proxy.example.test:21",
		"http://",
		"http://:8080",
		"http://proxy.example.test:0",
		"http://proxy.example.test:65536",
		"http://proxy.example.test:notaport",
		"http://proxy.example.test:+8080",
		"socks5://:1080",
		"proxy.example.test:8080",
		"not a url",
		123,
		[]string{"http://proxy.example.test:8080"},
	} {
		status, body, _ := boundsRequest(t, http.MethodPut, ts.URL+"/api/admin/settings", adminToken, map[string]any{"updateProxy": raw})
		if status != http.StatusBadRequest || gsDecodeError(t, body) != invalidProxyMsg {
			t.Fatalf("invalid updateProxy %v status=%d body=%q, want 400", raw, status, string(body))
		}
		if got := app.getSetting("update_proxy", ""); got != "" {
			t.Fatalf("invalid updateProxy %v persisted %q", raw, got)
		}
	}

	for _, tc := range []struct {
		raw  string
		want string
	}{
		{"  http://127.0.0.1:7890  ", "http://127.0.0.1:7890"},
		{"https://proxy.example.test", "https://proxy.example.test"},
		{"socks5://user:pass@proxy.example.test:1080", "socks5://user:pass@proxy.example.test:1080"},
		{"socks5h://[::1]:1080/", "socks5h://[::1]:1080/"},
		{"http://proxy.example.test:65535", "http://proxy.example.test:65535"},
	} {
		status, body, _ := boundsRequest(t, http.MethodPut, ts.URL+"/api/admin/settings", adminToken, map[string]any{"updateProxy": tc.raw})
		if status != http.StatusOK {
			t.Fatalf("valid updateProxy %q status=%d body=%q, want 200", tc.raw, status, string(body))
		}
		if got := app.getSetting("update_proxy", ""); got != tc.want {
			t.Fatalf("update_proxy=%q, want %q", got, tc.want)
		}
	}
	// Empty string clears the setting.
	status, body, _ = boundsRequest(t, http.MethodPut, ts.URL+"/api/admin/settings", adminToken, map[string]any{"updateProxy": ""})
	if status != http.StatusOK || app.getSetting("update_proxy", "missing") != "" {
		t.Fatalf("clear updateProxy status=%d body=%q stored=%q", status, string(body), app.getSetting("update_proxy", "missing"))
	}

	// LAN switch still persists through the same settings transaction/path.
	status, body, _ = boundsRequest(t, http.MethodPut, ts.URL+"/api/admin/settings", adminToken, map[string]any{"lanEnabled": false})
	if status != http.StatusOK || app.getSetting("lan_enabled", "") != "false" {
		t.Fatalf("PUT lanEnabled=false status=%d body=%q stored=%q", status, string(body), app.getSetting("lan_enabled", ""))
	}
	status, body, _ = boundsRequest(t, http.MethodPut, ts.URL+"/api/admin/settings", adminToken, map[string]any{"lanEnabled": "false"})
	if status != http.StatusBadRequest || app.getSetting("lan_enabled", "") != "false" {
		t.Fatalf("PUT non-bool lanEnabled status=%d body=%q stored=%q, want 400", status, string(body), app.getSetting("lan_enabled", ""))
	}
}

func TestConcurrentDeleteLastRowGuards(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")

	parallelDelete := func(t *testing.T, app *App, token string, paths ...string) []int {
		t.Helper()
		ts := httptest.NewServer(app.Handler())
		t.Cleanup(ts.Close)
		client := &http.Client{Timeout: 10 * time.Second}
		start := make(chan struct{})
		statuses := make([]int, len(paths))
		var wg sync.WaitGroup
		for i, path := range paths {
			wg.Add(1)
			go func(index int, target string) {
				defer wg.Done()
				<-start
				req, err := http.NewRequest(http.MethodDelete, ts.URL+target, nil)
				if err != nil {
					return
				}
				req.Header.Set("Authorization", "Bearer "+token)
				resp, err := client.Do(req)
				if err != nil {
					statuses[index] = -1
					return
				}
				_, _ = io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
				statuses[index] = resp.StatusCode
			}(i, path)
		}
		close(start)
		wg.Wait()
		return statuses
	}
	countStatus := func(statuses []int, code int) int {
		n := 0
		for _, s := range statuses {
			if s == code {
				n++
			}
		}
		return n
	}

	t.Run("episodes", func(t *testing.T) {
		app := newAuditTestApp(t)
		fx := gsSeedDeleteFixture(t, app)
		statuses := parallelDelete(t, app, fx.actorToken, fmt.Sprintf("/api/episodes/%d", fx.episode1ID), fmt.Sprintf("/api/episodes/%d", fx.episode2ID))
		if countStatus(statuses, 200) != 1 || countStatus(statuses, 400) != 1 || gsRowCount(t, app, "episodes", "project_id", fx.projectID) != 1 {
			t.Fatalf("concurrent episode delete statuses=%v remaining=%d", statuses, gsRowCount(t, app, "episodes", "project_id", fx.projectID))
		}
	})
	t.Run("shots", func(t *testing.T) {
		app := newAuditTestApp(t)
		fx := gsSeedDeleteFixture(t, app)
		statuses := parallelDelete(t, app, fx.actorToken, fmt.Sprintf("/api/shots/%d", fx.shot1ID), fmt.Sprintf("/api/shots/%d", fx.shot2ID))
		if countStatus(statuses, 200) != 2 || gsRowCount(t, app, "shots", "episode_id", fx.episode1ID) != 0 || gsRowCount(t, app, "episodes", "id", fx.episode1ID) != 1 {
			t.Fatalf("concurrent shot delete statuses=%v remaining=%d", statuses, gsRowCount(t, app, "shots", "episode_id", fx.episode1ID))
		}
	})
	t.Run("channels", func(t *testing.T) {
		app := newAuditTestApp(t)
		fx := gsSeedDeleteFixture(t, app)
		statuses := parallelDelete(t, app, fx.actorToken, fmt.Sprintf("/api/admin/channels/%d", fx.channel1ID), fmt.Sprintf("/api/admin/channels/%d", fx.channel2ID))
		row, _, _ := app.queryRow("SELECT COUNT(*) AS n FROM channels")
		if countStatus(statuses, 200) != 1 || countStatus(statuses, 400) != 1 || rowInt(row, "n") != 1 {
			t.Fatalf("concurrent channel delete statuses=%v remaining=%d", statuses, rowInt(row, "n"))
		}
	})
	t.Run("llm_channels", func(t *testing.T) {
		app := newAuditTestApp(t)
		fx := gsSeedDeleteFixture(t, app)
		statuses := parallelDelete(t, app, fx.actorToken, fmt.Sprintf("/api/admin/llm-channels/%d", fx.llm1ID), fmt.Sprintf("/api/admin/llm-channels/%d", fx.llm2ID))
		row, _, _ := app.queryRow("SELECT COUNT(*) AS n FROM llm_channels")
		if countStatus(statuses, 200) != 1 || countStatus(statuses, 400) != 1 || rowInt(row, "n") != 1 {
			t.Fatalf("concurrent LLM delete statuses=%v remaining=%d", statuses, rowInt(row, "n"))
		}
	})
}

func TestAgentIdempotencyFailClosedAndFingerprint(t *testing.T) {
	app := newAuditTestApp(t)
	adminID := auditInsertUser(t, app, "8861", "gs-idem@example.test", "admin")
	token := "mgk_gs_idempotency_token"
	auditInsertAgentKey(t, app, "ak_gs_idempotency", adminID, token, "")
	if _, err := app.execSQL("UPDATE agent_keys SET scopes_json = ? WHERE id = ?", `["read","write","generate"]`, "ak_gs_idempotency"); err != nil {
		t.Fatalf("grant scopes: %v", err)
	}

	var handlerHits atomic.Int32
	var handlerStatus atomic.Int32
	handlerStatus.Store(http.StatusCreated)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/projects/{id}/skill-runs", func(w http.ResponseWriter, r *http.Request) {
		handlerHits.Add(1)
		info := authInfoFromContext(r)
		if info == nil || !info.Agent {
			http.Error(w, "missing agent auth context", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		status := int(handlerStatus.Load())
		w.WriteHeader(status)
		_, _ = w.Write([]byte(fmt.Sprintf(`{"handler":true,"status":%d}`, status)))
	})
	call := func(key, body string) (*httptest.ResponseRecorder, map[string]any) {
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/projects/1/skill-runs", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		if key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
		rr := httptest.NewRecorder()
		app.serveAgent(rr, req, mux)
		var payload map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &payload)
		return rr, payload
	}

	// Missing / malformed Idempotency-Key is rejected before the handler.
	rr, payload := call("", `{}`)
	if rr.Code != http.StatusBadRequest || payload["code"] != "idempotency_key_required" || handlerHits.Load() != 0 {
		t.Fatalf("missing idempotency key status=%d payload=%v hits=%d", rr.Code, payload, handlerHits.Load())
	}
	rr, payload = call("short", `{}`)
	if rr.Code != http.StatusBadRequest || payload["code"] != "idempotency_key_required" || handlerHits.Load() != 0 {
		t.Fatalf("short idempotency key status=%d payload=%v hits=%d", rr.Code, payload, handlerHits.Load())
	}

	// 5xx after a handler ran is ambiguous: keep pending and refuse retries.
	handlerStatus.Store(http.StatusInternalServerError)
	rr, _ = call("gs-idem-fail-key-01", `{"n":1}`)
	if rr.Code != http.StatusInternalServerError {
		t.Fatalf("first 500 idempotent call status=%d body=%q", rr.Code, rr.Body.String())
	}
	row, found, err := app.queryRow("SELECT state FROM agent_requests WHERE key_id = ? AND request_key = ?", "ak_gs_idempotency", "gs-idem-fail-key-01")
	if err != nil || !found || str(row, "state") != "pending" {
		t.Fatalf("ambiguous 500 idempotency row state=%v found=%v err=%v, want pending", row, found, err)
	}
	rr, payload = call("gs-idem-fail-key-01", `{"n":1}`)
	if rr.Code != http.StatusConflict || payload["code"] != "request_in_progress" || handlerHits.Load() != 1 {
		t.Fatalf("retry of ambiguous 5xx status=%d payload=%v hits=%d", rr.Code, payload, handlerHits.Load())
	}

	// 4xx validation failures are not ambiguous and release the key.
	handlerStatus.Store(http.StatusBadRequest)
	rr, _ = call("gs-idem-4xx-key-01", `{"n":2}`)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("first 400 idempotent call status=%d", rr.Code)
	}
	rr, _ = call("gs-idem-4xx-key-01", `{"n":2}`)
	if rr.Code != http.StatusBadRequest || handlerHits.Load() != 3 {
		t.Fatalf("retry after 4xx status=%d hits=%d, want handler rerun", rr.Code, handlerHits.Load())
	}

	// 2xx is replayed byte-for-byte without invoking the handler again.
	handlerStatus.Store(http.StatusCreated)
	rr, _ = call("gs-idem-ok-key-01", `{"n":3}`)
	if rr.Code != http.StatusCreated || handlerHits.Load() != 4 {
		t.Fatalf("first 201 call status=%d hits=%d", rr.Code, handlerHits.Load())
	}
	firstBody := rr.Body.String()
	rr, _ = call("gs-idem-ok-key-01", `{"n":3}`)
	if rr.Code != http.StatusCreated || rr.Body.String() != firstBody || rr.Header().Get("Idempotency-Replayed") != "true" || handlerHits.Load() != 4 {
		t.Fatalf("replay status=%d replayed=%q body=%q hits=%d", rr.Code, rr.Header().Get("Idempotency-Replayed"), rr.Body.String(), handlerHits.Load())
	}

	// JSON numbers beyond float64 precision must still distinguish payloads.
	rr, _ = call("gs-idem-int-key-01", `{"n":9007199254740992}`)
	if rr.Code != http.StatusCreated || handlerHits.Load() != 5 {
		t.Fatalf("first big-int call status=%d hits=%d", rr.Code, handlerHits.Load())
	}
	rr, payload = call("gs-idem-int-key-01", `{"n":9007199254740993}`)
	if rr.Code != http.StatusConflict || payload["code"] != "idempotency_conflict" || handlerHits.Load() != 5 {
		t.Fatalf("big-int collision status=%d payload=%v hits=%d, want 409 idempotency_conflict", rr.Code, payload, handlerHits.Load())
	}
}

func TestAgentScopeRejectsTraversalAndReadOnlyWrites(t *testing.T) {
	app := newAuditTestApp(t)
	userID := auditInsertUser(t, app, "8871", "gs-agent-scope@example.test", "creator")
	token := "mgk_gs_readonly_scope_token"
	auditInsertAgentKey(t, app, "ak_gs_readonly", userID, token, "")

	var hits atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/projects/{id}/skill-runs", func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	mux.HandleFunc("POST /api/projects", func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":1}`))
	})
	call := func(method, path string) (int, map[string]any) {
		req := httptest.NewRequest(method, path, strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+token)
		rr := httptest.NewRecorder()
		app.serveAgent(rr, req, mux)
		var payload map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &payload)
		return rr.Code, payload
	}

	// Valid read route works.
	if status, payload := call(http.MethodGet, "/api/agent/v1/projects/1/skill-runs"); status != http.StatusOK || hits.Load() != 1 {
		t.Fatalf("valid agent read status=%d payload=%v hits=%d", status, payload, hits.Load())
	}
	// Read scope cannot write.
	if status, payload := call(http.MethodPost, "/api/agent/v1/projects"); status != http.StatusForbidden || payload["code"] != "insufficient_scope" || hits.Load() != 1 {
		t.Fatalf("read-only agent write status=%d payload=%v hits=%d", status, payload, hits.Load())
	}
	// Traversal, admin, extra segments and trailing slashes never reach the mux.
	for _, path := range []string{
		"/api/agent/v1/admin/users",
		"/api/agent/v1/projects/../admin/users",
		"/api/agent/v1/projects/1/../admin/users",
		"/api/agent/v1/projects/1/skill-runs/extra",
		"/api/agent/v1/projects/1/",
		"/api/agent/v1/projects/1//skill-runs",
	} {
		if status, payload := call(http.MethodGet, path); status != http.StatusForbidden || payload["code"] != "agent_route_forbidden" {
			t.Fatalf("agent path %q status=%d payload=%v, want 403 agent_route_forbidden", path, status, payload)
		}
	}
	if hits.Load() != 1 {
		t.Fatalf("forbidden agent paths reached the mux: hits=%d", hits.Load())
	}

	// Capabilities never advertise deletion for agent keys.
	req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/capabilities", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rr := httptest.NewRecorder()
	app.serveAgent(rr, req, mux)
	if rr.Code != http.StatusOK {
		t.Fatalf("capabilities status=%d body=%q", rr.Code, rr.Body.String())
	}
	if caps := gsDecodeJSON(t, rr.Body.Bytes()); caps["deletion"] != false {
		t.Fatalf("capabilities deletion=%v, want false", caps["deletion"])
	}
}

func TestAdminIPClassificationCanonical(t *testing.T) {
	cases := []struct {
		ip   string
		want bool
	}{
		{"127.0.0.1", true}, {"127.0.0.2", true}, {"0.1.2.3", true}, {"0.0.0.0", true},
		{"100.64.0.1", true}, {"100.127.255.254", true}, {"100.128.0.1", false},
		{"10.1.2.3", true}, {"172.16.0.1", true}, {"172.31.255.1", true}, {"172.32.0.1", false},
		{"192.168.1.1", true}, {"169.254.10.1", true}, {"8.8.8.8", false},
		{"::1", true}, {"0:0:0:0:0:0:0:1", true}, {"::ffff:127.0.0.2", true},
		{"fc00::1", true}, {"fd12::1", true}, {"fe80::1", true},
		{"2001:4860:4860::8888", false}, {"not-an-ip", true},
	}
	for _, tc := range cases {
		if got := adminIsPrivateIP(tc.ip); got != tc.want {
			t.Errorf("adminIsPrivateIP(%q) = %v, want %v", tc.ip, got, tc.want)
		}
	}
	normalized := map[string]string{
		"::ffff:8.8.8.8":           "8.8.8.8",
		"0:0:0:0:0:ffff:7f00:1":    "127.0.0.1",
		"0:0:0:0:0:0:0:1":          "::1",
		" ::ffff:192.168.010.001 ": "",
	}
	for in, want := range normalized {
		if want == "" {
			continue
		}
		if got := adminNormalizeIP(in); got != want {
			t.Errorf("adminNormalizeIP(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAdminDeleteChannelBlocksActiveTasks(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	fx := gsSeedDeleteFixture(t, app)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	now := nowISO()

	if _, err := app.execSQL(`INSERT INTO generations (id, channel_id, status, created_at, updated_at)
		VALUES ('gs_gen_active', ?, 'queued', ?, ?)`, fx.channel1ID, now, now); err != nil {
		t.Fatalf("insert queued generation: %v", err)
	}
	channelPath := fmt.Sprintf("/api/admin/channels/%d", fx.channel1ID)
	status, body, _ := boundsRequest(t, http.MethodDelete, ts.URL+channelPath, fx.actorToken, nil)
	if status != http.StatusBadRequest || !strings.Contains(string(body), "进行中") || gsRowCount(t, app, "channels", "id", fx.channel1ID) != 1 {
		t.Fatalf("delete channel with queued task status=%d body=%q, want 400 and channel intact", status, string(body))
	}
	if _, err := app.execSQL("UPDATE generations SET channel_id = NULL, status = 'succeeded' WHERE id = 'gs_gen_active'"); err != nil {
		t.Fatalf("finish active generation fixture: %v", err)
	}
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+channelPath, fx.actorToken, nil)
	if status != http.StatusOK || gsRowCount(t, app, "channels", "id", fx.channel1ID) != 0 {
		t.Fatalf("delete idle channel status=%d body=%q, want 200", status, string(body))
	}

	if _, err := app.execSQL(`INSERT INTO script_runs (id, project_id, llm_channel_id, skill_key, status, created_at, updated_at)
		VALUES ('gs_run_active', ?, ?, 'gs-skill', 'processing', ?, ?)`, fx.projectID, fx.llm1ID, now, now); err != nil {
		t.Fatalf("insert processing script run: %v", err)
	}
	llmPath := fmt.Sprintf("/api/admin/llm-channels/%d", fx.llm1ID)
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+llmPath, fx.actorToken, nil)
	if status != http.StatusBadRequest || !strings.Contains(string(body), "进行中") || gsRowCount(t, app, "llm_channels", "id", fx.llm1ID) != 1 {
		t.Fatalf("delete LLM channel with processing run status=%d body=%q, want 400 and channel intact", status, string(body))
	}
	if _, err := app.execSQL("UPDATE script_runs SET llm_channel_id = NULL, status = 'succeeded' WHERE id = 'gs_run_active'"); err != nil {
		t.Fatalf("finish active script run fixture: %v", err)
	}
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+llmPath, fx.actorToken, nil)
	if status != http.StatusOK || gsRowCount(t, app, "llm_channels", "id", fx.llm1ID) != 0 {
		t.Fatalf("delete idle LLM channel status=%d body=%q, want 200", status, string(body))
	}
}

func TestAgentRequestTTLPrunesOnlyCompleted(t *testing.T) {
	app := newAuditTestApp(t)
	adminID := auditInsertUser(t, app, "8881", "gs-prune@example.test", "admin")
	auditInsertAgentKey(t, app, "ak_gs_prune", adminID, "mgk_gs_prune_token", "")
	now := time.Now()
	format := func(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
	old := format(now.Add(-agentRequestRetention - time.Hour))
	fresh := format(now.Add(-time.Hour))
	for _, row := range []struct {
		key, state, created string
	}{
		{"gs_prune_old_done", "completed", old},
		{"gs_prune_old_pending", "pending", old},
		{"gs_prune_fresh_done", "completed", fresh},
	} {
		if _, err := app.execSQL(`INSERT INTO agent_requests (key_id, request_key, fingerprint, state, response_status, response_json, created_at)
			VALUES ('ak_gs_prune', ?, 'fp', ?, 201, '{}', ?)`, row.key, row.state, row.created); err != nil {
			t.Fatalf("insert prune fixture %s: %v", row.key, err)
		}
	}
	agentRequestPruneAt.Store(0)
	app.maybePruneAgentRequests(now)
	count := func(key string) int {
		row, _, err := app.queryRow("SELECT COUNT(*) AS n FROM agent_requests WHERE key_id = 'ak_gs_prune' AND request_key = ?", key)
		if err != nil {
			t.Fatalf("count prune row %s: %v", key, err)
		}
		return int(rowInt(row, "n"))
	}
	if count("gs_prune_old_done") != 0 {
		t.Fatal("expired completed idempotency row was not pruned")
	}
	if count("gs_prune_old_pending") != 1 {
		t.Fatal("pending ambiguous request was pruned instead of kept fail-closed")
	}
	if count("gs_prune_fresh_done") != 1 {
		t.Fatal("fresh completed idempotency row was pruned")
	}
}

func TestCoreScriptUploadBounds(t *testing.T) {
	var tooMany bytes.Buffer
	mw := multipart.NewWriter(&tooMany)
	for i := 0; i < coreScriptMaxParts+1; i++ {
		if err := mw.WriteField(fmt.Sprintf("field%d", i), "v"); err != nil {
			t.Fatal(err)
		}
	}
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/projects/1/script/upload", &tooMany)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if _, status, msg := coreReadScriptUpload(req); status != http.StatusBadRequest || msg != "表单字段过多" {
		t.Fatalf("too many parts status=%d msg=%q", status, msg)
	}

	var oversized bytes.Buffer
	mw = multipart.NewWriter(&oversized)
	part, err := mw.CreateFormFile("file", "script.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(bytes.Repeat([]byte("a"), coreScriptMaxBytes+1)); err != nil {
		t.Fatal(err)
	}
	_ = mw.Close()
	req = httptest.NewRequest(http.MethodPost, "/api/projects/1/script/upload", &oversized)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if _, status, msg := coreReadScriptUpload(req); status != http.StatusRequestEntityTooLarge || !strings.Contains(msg, "8MB") || strings.Contains(msg, "250") {
		t.Fatalf("oversized script status=%d msg=%q, want 413 with accurate 8MB limit", status, msg)
	}
}
