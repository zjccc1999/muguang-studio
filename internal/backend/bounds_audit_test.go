package backend

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func boundsRequest(t *testing.T, method, url, token string, body any) (int, []byte, http.Header) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			reader = bytes.NewBufferString(v)
		default:
			data, err := json.Marshal(v)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			reader = bytes.NewReader(data)
		}
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, data, resp.Header
}

func boundsToken(t *testing.T, app *App, id int64, email, role string) string {
	t.Helper()
	token, err := app.signToken(Row{"id": id, "role": role, "email": email})
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	return token
}

func TestBoundsAuditVideoAndImagePriceOverflow(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	imageInput := []any{map[string]any{
		"kind": "image", "key": "img_overflow", "id": "img_overflow", "name": "Overflow Image",
		"resolutions": []any{"1K"}, "ratios": []any{"1:1"}, "outputFormats": []any{"png"},
		"price": 1e308, "priceByResolution": map[string]any{"1K": 1e308},
	}}
	if _, herr := adminNormalizeModels(imageInput); herr == nil {
		t.Fatal("image model with overflowing price must be rejected")
	}
	videoInput := []any{map[string]any{
		"kind": "video", "key": "vid_overflow", "id": "vid_overflow", "name": "Overflow Video",
		"durations": []any{5}, "resolutions": []any{"720P"}, "ratios": []any{"9:16"}, "modes": []any{"text"},
		"pricePerSecond": 1e308,
	}}
	if _, verr := adminNormalizeModels(videoInput); verr == nil {
		t.Fatal("video model with overflowing price must be rejected")
	}
	vCost, vCredits := mediaVideoPrice(map[string]any{"pricePerSecond": 1e308}, 5)
	iCost, iCredits := mediaImagePrice(map[string]any{"price": 1e308}, "1K")
	if vCredits <= 0 || iCredits <= 0 || vCredits > 100000000 || iCredits > 100000000 {
		t.Fatalf("defensive price clamp failed: video=(%v,%d) image=(%v,%d)", vCost, vCredits, iCost, iCredits)
	}
	uid := auditInsertUser(t, app, "9301", "bounds-overflow@example.test", "creator")
	if _, err := app.execSQL("UPDATE users SET credits = 0 WHERE id = ?", uid); err != nil {
		t.Fatalf("zero credits: %v", err)
	}
	token := boundsToken(t, app, uid, "bounds-overflow@example.test", "creator")
	// No channel with an overflowing model can be saved through the normal API;
	// even if a legacy row exists, pricing is clamped and never becomes free/negative.
	status, _, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/image-generations", token, map[string]any{"channelId": 999999, "modelKey": "img_overflow", "prompt": "overflow image", "resolution": "1K", "ratio": "1:1", "outputFormat": "png"})
	if status == http.StatusCreated {
		t.Fatal("zero-credit request must not create a free task")
	}
}

func TestBoundsAuditConcurrentLastAdminRemoval(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	client := &http.Client{Timeout: 10 * time.Second}

	for round := 0; round < 30; round++ {
		if _, err := app.execSQL("DELETE FROM users WHERE role = 'admin'"); err != nil {
			t.Fatalf("cleanup admins: %v", err)
		}
		aID := auditInsertUser(t, app, "9401", "admin-a@example.test", "admin")
		bID := auditInsertUser(t, app, "9402", "admin-b@example.test", "admin")
		tokA := boundsToken(t, app, aID, "admin-a@example.test", "admin")
		tokB := boundsToken(t, app, bID, "admin-b@example.test", "admin")
		start := make(chan struct{})
		results := make([]int, 2)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			req, _ := http.NewRequest(http.MethodDelete, fmt.Sprintf("%s/api/admin/users/%d", ts.URL, bID), nil)
			req.Header.Set("Authorization", "Bearer "+tokA)
			resp, err := client.Do(req)
			if err == nil {
				results[0] = resp.StatusCode
				resp.Body.Close()
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			req, _ := http.NewRequest(http.MethodDelete, fmt.Sprintf("%s/api/admin/users/%d", ts.URL, aID), nil)
			req.Header.Set("Authorization", "Bearer "+tokB)
			resp, err := client.Do(req)
			if err == nil {
				results[1] = resp.StatusCode
				resp.Body.Close()
			}
		}()
		close(start)
		wg.Wait()
		countRow, _, _ := app.queryRow("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")
		remaining := rowInt(countRow, "n")
		if remaining == 0 && results[0] < 300 && results[1] < 300 {
			t.Fatalf("BUG: concurrent mutual admin deletion succeeded (statuses %v), active admins=%d", results, remaining)
		}
	}
	// PATCH path: concurrent mutual disable.
	for round := 0; round < 30; round++ {
		if _, err := app.execSQL("DELETE FROM users WHERE role = 'admin'"); err != nil {
			t.Fatalf("cleanup admins: %v", err)
		}
		aID := auditInsertUser(t, app, "9401", "admin-a@example.test", "admin")
		bID := auditInsertUser(t, app, "9402", "admin-b@example.test", "admin")
		tokA := boundsToken(t, app, aID, "admin-a@example.test", "admin")
		tokB := boundsToken(t, app, bID, "admin-b@example.test", "admin")
		start := make(chan struct{})
		results := make([]int, 2)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			req, _ := http.NewRequest(http.MethodPatch, fmt.Sprintf("%s/api/admin/users/%d", ts.URL, bID), bytes.NewBufferString(`{"status":"disabled"}`))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+tokA)
			resp, err := client.Do(req)
			if err == nil {
				results[0] = resp.StatusCode
				resp.Body.Close()
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			req, _ := http.NewRequest(http.MethodPatch, fmt.Sprintf("%s/api/admin/users/%d", ts.URL, aID), bytes.NewBufferString(`{"status":"disabled"}`))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+tokB)
			resp, err := client.Do(req)
			if err == nil {
				results[1] = resp.StatusCode
				resp.Body.Close()
			}
		}()
		close(start)
		wg.Wait()
		countRow, _, _ := app.queryRow("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")
		remaining := rowInt(countRow, "n")
		if remaining == 0 && results[0] < 300 && results[1] < 300 {
			t.Fatalf("BUG: concurrent mutual admin disable succeeded (statuses %v), active admins=%d", results, remaining)
		}
	}
}

func TestBoundsAuditCreatorChannelProjectionLeaksProxyCredentials(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	now := nowISO()
	enc := app.encryptSecret("sk-bounds-audit-not-a-real-key-0000")
	hint := keyHint("sk-bounds-audit-not-a-real-key-0000")
	fakeProxySecret := "aud" + "itpw"
	proxyURL := fmt.Sprintf("http://proxyuser:%s@proxy.internal.example:8080", fakeProxySecret)
	_, err := app.execSQL(`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, proxy_url, notes, wallet_balance, created_at, updated_at)
		VALUES ('audit-leak', 'seedance', 'https://upstream.internal.example', ?, ?, '[]', 1, 1, 1, 2, 600, ?, '', 123.45, ?, ?)`, enc, hint, proxyURL, now, now)
	if err != nil {
		t.Fatalf("insert channel: %v", err)
	}
	uid := auditInsertUser(t, app, "9501", "bounds-creator@example.test", "creator")
	token := boundsToken(t, app, uid, "bounds-creator@example.test", "creator")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	status, body, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/channels", token, nil)
	text := string(body)
	t.Logf("GET /api/channels status=%d body=%s", status, text)
	for _, secret := range []string{fakeProxySecret, "proxy.internal.example:8080", "walletBalance", "apiKeyHint"} {
		if bytes.Contains(body, []byte(secret)) {
			t.Fatalf("BUG: creator-facing /api/channels leaks %q", secret)
		}
	}
}

func TestBoundsAuditSVGOutputServedAsActiveDocument(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	svg := `<svg xmlns="http://www.w3.org/2000/svg"><script>document.title='executed'</script></svg>`
	dir := filepath.Join(app.StorageDir, "outputs", "images")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "audit.svg"), []byte(svg), 0o644); err != nil {
		t.Fatalf("write svg: %v", err)
	}
	if _, herr := adminNormalizeModels([]any{map[string]any{
		"kind": "image", "key": "svg_model", "id": "svg_model", "name": "SVG",
		"resolutions": []any{"1K"}, "ratios": []any{"1:1"}, "outputFormats": []any{"svg"},
	}}); herr == nil {
		t.Fatal("SVG output must not be accepted for image models")
	}
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	resp, err := http.Get(ts.URL + "/media/outputs/images/audit.svg")
	if err != nil {
		t.Fatalf("GET svg: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode == 200 && bytes.Contains(body, []byte("<script>")) {
		t.Fatal("SVG must never be served inline as an active document")
	}
	// Defense in depth: an existing HTML/SVG-looking output path stays denied and
	// direct raster media responses carry a restrictive CSP.
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("SVG output status = %d, want 404", resp.StatusCode)
	}
	if err := os.WriteFile(filepath.Join(app.StorageDir, "outputs", "poster.png"), []byte("not-a-real-png"), 0o644); err != nil {
		t.Fatalf("write png: %v", err)
	}
	resp2, err := http.Get(ts.URL + "/media/outputs/poster.png")
	if err != nil {
		t.Fatalf("GET png: %v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK || resp2.Header.Get("Content-Security-Policy") == "" {
		t.Fatalf("raster media response status=%d csp=%q", resp2.StatusCode, resp2.Header.Get("Content-Security-Policy"))
	}
}

func TestBoundsAuditCancelVsSuccessRefundRace(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	now := nowISO()
	uid := auditInsertUser(t, app, "9601", "bounds-race@example.test", "creator")
	if _, err := app.execSQL("UPDATE users SET credits = 1000 WHERE id = ?", uid); err != nil {
		t.Fatalf("set credits: %v", err)
	}
	id := "gen_bounds_race"
	if _, err := app.execSQL(`INSERT INTO generations (id, user_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, duration, resolution, ratio, status, credits_charged, refunded, logs_json, created_at, updated_at)
		VALUES (?, ?, 'audit', 'demo', 'm', 'm', 'M', 'text', 'race', 5, '720P', '9:16', 'processing', 100, 0, '[]', ?, ?)`, id, uid, now, now); err != nil {
		t.Fatalf("insert generation: %v", err)
	}
	for trial := 0; trial < 400; trial++ {
		_, _ = app.execSQL("UPDATE generations SET status = 'processing', refunded = 0, credits_charged = 100, video_url = '', local_video_path = '' WHERE id = ?", id)
		_, _ = app.execSQL("UPDATE users SET credits = 1000 WHERE id = ?", uid)
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			app.cancelGeneration(id)
		}()
		go func() {
			defer wg.Done()
			<-start
			app.wkPatchGeneration(id, map[string]any{"status": "succeeded", "progress": 100, "stage": "生成完成", "video_url": "/media/outputs/" + id + ".mp4", "local_video_path": "outputs/" + id + ".mp4", "completed_at": nowISO()}, "done", "info")
		}()
		close(start)
		wg.Wait()
		row, _, _ := app.queryRow("SELECT status, refunded FROM generations WHERE id = ?", id)
		urow, _, _ := app.queryRow("SELECT credits FROM users WHERE id = ?", uid)
		if str(row, "status") == "succeeded" && rowBool(row, "refunded") && rowInt(urow, "credits") == 1100 {
			t.Fatalf("BUG: trial %d ended succeeded + refunded (credits=%d, charged task fully refunded)", trial, rowInt(urow, "credits"))
		}
	}
	t.Log("race not observed in 400 trials")
}

func TestBoundsAuditMethodNotAllowedReporting(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	for _, tc := range []struct{ method, path string }{
		{http.MethodDelete, "/api/health"},
		{http.MethodPost, "/api/config"},
		{http.MethodPut, "/api/projects/1"},
	} {
		status, body, header := boundsRequest(t, tc.method, ts.URL+tc.path, "", nil)
		t.Logf("%s %s -> status=%d allow=%q body=%q", tc.method, tc.path, status, header.Get("Allow"), string(body))
		if status != http.StatusMethodNotAllowed {
			t.Errorf("BUG: %s %s returned %d, want 405 Method Not Allowed (Allow=%q, body=%q)", tc.method, tc.path, status, header.Get("Allow"), string(body))
		}
	}
}

func TestBoundsAuditLlmFetchModelsSendsStoredKeyToOverriddenBaseURL(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	storedKey := "sk-audit-llm-stored-key"
	now := nowISO()
	res, err := app.execSQL(`INSERT INTO llm_channels (name, protocol, base_url, api_key_enc, api_key_hint, models_json, default_model, enabled, is_default, temperature, max_tokens, reasoning_effort, timeout_seconds, notes, created_at, updated_at)
		VALUES ('audit-llm', 'openai', 'https://original-llm.invalid/v1', ?, 'hint', '[{"id":"m1"}]', 'm1', 1, 1, 0.7, 1024, 'low', 60, '', ?, ?)`, app.encryptSecret(storedKey), now, now)
	if err != nil {
		t.Fatalf("insert llm channel: %v", err)
	}
	channelID, _ := res.LastInsertId()
	var gotAuth string
	var mu sync.Mutex
	canary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotAuth = r.Header.Get("Authorization")
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"probe-model"}]}`))
	}))
	t.Cleanup(canary.Close)
	adminID := auditInsertUser(t, app, "9701", "bounds-llm-admin@example.test", "admin")
	token := boundsToken(t, app, adminID, "bounds-llm-admin@example.test", "admin")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	status, body, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/admin/llm-channels/fetch-models", token, map[string]any{
		"channelId": channelID, "baseUrl": canary.URL + "/v1",
	})
	mu.Lock()
	auth := gotAuth
	mu.Unlock()
	t.Logf("status=%d body=%q canaryAuthorizationSent=%v", status, string(body), auth != "")
	if status == 200 && auth == "Bearer "+storedKey {
		t.Fatalf("BUG: fetch-models forwarded stored LLM API key to caller-supplied baseUrl")
	}
}
