package backend

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func newAuditTestApp(t *testing.T) *App {
	t.Helper()
	root := t.TempDir()
	for _, key := range []string{
		"APP_ROOT", "APP_ENV_FILE", "APP_DATA_HOME", "DATA_DIR", "STORAGE_DIR", "DB_FILE",
		"APP_SECRET", "APP_HOST", "HOST", "APP_PORT", "PORT", "TRUST_PROXY", "PUBLIC_BASE_URL",
		"COOKIE_SECURE", "MUGUANG_GITHUB_API", "MUGUANG_UPDATE_REPO",
		"MUGUANG_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN",
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
	} {
		t.Setenv(key, "")
	}
	t.Setenv("APP_ENV_FILE", filepath.Join(root, "missing.env"))

	dataDir := filepath.Join(root, "data")
	storageDir := filepath.Join(root, "storage")
	dbFile := filepath.Join(dataDir, "audit.db")
	app, err := New(Options{
		Root:       root,
		DataDir:    dataDir,
		StorageDir: storageDir,
		DBFile:     dbFile,
		Host:       "127.0.0.1",
		Port:       0,
		Version:    "1.0.0",
		NoBrowser:  true,
	})
	if err != nil {
		t.Fatalf("New with isolated temp dirs: %v", err)
	}
	t.Cleanup(func() {
		_ = app.Close()
	})
	if app.Root != absClean(root) || app.DataDir != absClean(dataDir) || app.StorageDir != absClean(storageDir) {
		t.Fatalf("app escaped temp root: root=%q data=%q storage=%q wantRoot=%q", app.Root, app.DataDir, app.StorageDir, root)
	}
	return app
}

func auditWriteFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("WriteFile(%s): %v", path, err)
	}
}

func auditInsertUser(t *testing.T, app *App, uuid, email, role string) int64 {
	t.Helper()
	hash, err := hashPassword("audit-password-123")
	if err != nil {
		t.Fatalf("hashPassword: %v", err)
	}
	now := nowISO()
	res, err := app.execSQL(
		`INSERT INTO users (uuid, name, email, password_hash, role, status, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
		uuid, "Audit "+role, email, hash, role, now, now,
	)
	if err != nil {
		t.Fatalf("insert audit user: %v", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("audit user LastInsertId: %v", err)
	}
	return id
}

func auditSHA256Hex(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func auditInsertAgentKey(t *testing.T, app *App, id string, userID int64, token, expiresAt string) {
	t.Helper()
	prefix := token
	if len(prefix) > 12 {
		prefix = prefix[:12]
	}
	_, err := app.execSQL(
		`INSERT INTO agent_keys (id, user_id, name, token_hash, prefix, scopes_json, created_at, expires_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		id, userID, "audit key", auditSHA256Hex(token), prefix, `["read"]`, nowISO(), expiresAt,
	)
	if err != nil {
		t.Fatalf("insert agent key %s: %v", id, err)
	}
}

func auditAgentCapabilities(t *testing.T, baseURL, token string) (int, map[string]any) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, baseURL+"/api/agent/v1/capabilities", nil)
	if err != nil {
		t.Fatalf("build capabilities request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("capabilities request: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read capabilities response: %v", err)
	}
	var payload map[string]any
	if len(body) > 0 {
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Fatalf("decode capabilities response %q: %v", string(body), err)
		}
	}
	return resp.StatusCode, payload
}

func auditStringListContains(value any, want string) bool {
	items, ok := value.([]any)
	if !ok {
		return false
	}
	for _, item := range items {
		if s, ok := item.(string); ok && s == want {
			return true
		}
	}
	return false
}
