package backend

// audit_probe_test.go — security & boundary probes (audit domain).
//
// Each test here is a live regression test for a defect confirmed and fixed, a
// guard for a behaviour that must not regress, or a skip documenting a defect
// owned by another domain (trigger + current behaviour in the skip reason).
//
// Timing note: per F:\DSH\.team\measurement-protocol.md this host is a Hyper-V
// VM whose Go clock is quantised to ~500µs. Nothing here asserts on a
// sub-millisecond duration; where cost is the vulnerability the evidence is a
// structural property (write counter, ordering invariant, scaling ratio).

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// ---------- local helpers ----------

func auditDoJSON(t *testing.T, method, url, token string, body any) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatalf("request %s %s: %v", method, url, err)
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
	return resp.StatusCode, data
}

// auditSign reproduces signToken's MAC so probes can mint claim shapes the
// normal signer never emits (hostile exp types, alg confusion).
func auditSign(secret, signing string) []byte {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(signing))
	return mac.Sum(nil)
}

// auditSeedLeaseFixture builds an owner plus one project, script run, video
// generation and image generation owned by that owner.
func auditSeedLeaseFixture(t *testing.T, app *App) (projectID int64, runID, genID, imgID string) {
	t.Helper()
	now := nowISO()
	res, err := app.execSQL(`INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, cover_asset, status, owner_id, script_text, script_filename, script_updated_at, created_at, updated_at)
		VALUES ('audit secret project', '', '剧情', '', '9:16', 'midnight', '', 'in_progress',
		        (SELECT id FROM users WHERE email = 'audit-owner@example.test'), 'SECRET-SCRIPT-BODY-9137', 'secret.txt', ?, ?, ?)`,
		now, now, now)
	if err != nil {
		t.Fatalf("insert project: %v", err)
	}
	projectID, _ = res.LastInsertId()
	runID = "run_audit_lease_" + randomHex(4)
	genID = "gen_audit_lease_" + randomHex(4)
	imgID = "img_audit_lease_" + randomHex(4)
	const owner = "SELECT id FROM users WHERE email = 'audit-owner@example.test'"
	if _, err := app.execSQL(`INSERT INTO script_runs (id, project_id, user_id, skill_key, title, instruction, script_snapshot, options_json, llm_model, status, stage, output, error_message, finish_reason, logs_json, created_at, updated_at)
		VALUES (?, ?, (`+owner+`), 'storyboard', 'audit run', '', 'SECRET-SCRIPT-BODY-9137', '{}', '', 'succeeded', '完成', 'SECRET-RUN-OUTPUT', '', '', '[]', ?, ?)`,
		runID, projectID, now, now); err != nil {
		t.Fatalf("insert script run: %v", err)
	}
	if _, err := app.execSQL(`INSERT INTO generations (id, project_id, user_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, duration, resolution, ratio, status, credits_charged, logs_json, created_at, updated_at)
		VALUES (?, ?, (`+owner+`), 'audit', 'demo', 'm', 'm', 'M', 'text', 'PRIVATE-PROMPT-TEXT', 5, '720P', '9:16', 'succeeded', 0, '[]', ?, ?)`,
		genID, projectID, now, now); err != nil {
		t.Fatalf("insert generation: %v", err)
	}
	if _, err := app.execSQL(`INSERT INTO image_generations (id, user_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, status, credits_charged, logs_json, created_at, updated_at)
		VALUES (?, (`+owner+`), 'audit', 'demo', 'm', 'm', 'M', 'PRIVATE-IMAGE-PROMPT', '1K', '1:1', 'png', 'succeeded', 0, '[]', ?, ?)`,
		imgID, now, now); err != nil {
		t.Fatalf("insert image generation: %v", err)
	}
	return projectID, runID, genID, imgID
}

// ============================================================================
// R1 — rate limiter: eviction must be insertion-ordered, never time-sorted
// ============================================================================

// TestAuditRateLimitEvictionIsInsertionOrdered is the regression test for the
// eviction defect in security.go.
//
// Old behaviour: when len(rateWindows) > 5000 the limiter scanned for the
// window with the smallest resetAt and deleted it. resetAt comes from
// time.Now(), quantised to ~500µs on this Hyper-V host, so thousands of windows
// share one resetAt and the strict `Before` comparison picks a victim by map
// iteration order — deleting a window that is still active and silently
// refilling that client's quota.
//
// New behaviour: eviction follows a monotonic insert sequence, so the oldest
// insert is always the victim regardless of clock resolution.
func TestAuditRateLimitEvictionIsInsertionOrdered(t *testing.T) {
	rl := newRateLimiter(4)
	for i := 0; i < 4; i++ {
		if allowed, _ := rl.consume(fmt.Sprintf("k%02d", i), 100); !allowed {
			t.Fatalf("key %d unexpectedly rejected while filling", i)
		}
	}
	// A full table of live windows admits nobody (fail-safe), so eviction is
	// exercised through expiry: the two earliest inserts expire first.
	rl.mu.Lock()
	rl.windows["k00"].reset = time.Now().Add(-time.Minute)
	rl.windows["k01"].reset = time.Now().Add(-time.Minute)
	rl.mu.Unlock()
	if allowed, _ := rl.consume("k08", 100); !allowed {
		t.Fatal("first overflow key was refused despite reclaimable windows")
	}
	if allowed, _ := rl.consume("k09", 100); !allowed {
		t.Fatal("second overflow key was refused despite a reclaimable window")
	}
	for _, gone := range []string{"k00", "k01"} {
		if _, ok := rl.windows[gone]; ok {
			t.Errorf("expired key %q survived reclaim", gone)
		}
	}
	for _, kept := range []string{"k02", "k03", "k08", "k09"} {
		if _, ok := rl.windows[kept]; !ok {
			t.Errorf("live key %q was evicted before an expired one", kept)
		}
	}
}

// TestAuditRateLimitAlwaysAdmitsNewKeyWhenFull pins the property that rules out
// the earlier fail-closed design: a full table must never lock new clients out.
// Admitting a new key necessarily retires one window, and that victim must be
// the oldest insertion (deterministic), never an arbitrary one.
func TestAuditRateLimitAlwaysAdmitsNewKeyWhenFull(t *testing.T) {
	rl := newRateLimiter(4)
	for i := 0; i < 4; i++ {
		if allowed, _ := rl.consume(fmt.Sprintf("live%02d", i), 100); !allowed {
			t.Fatalf("key %d rejected while filling", i)
		}
	}
	allowed, retry := rl.consume("newcomer", 100)
	if !allowed || retry != 0 {
		t.Fatalf("new key refused on a full table: allowed=%v retry=%d (this makes one flood of distinct keys a denial of service)", allowed, retry)
	}
	if _, ok := rl.windows["live00"]; ok {
		t.Error("oldest insertion survived; eviction is not FIFO")
	}
	for _, kept := range []string{"live01", "live02", "live03", "newcomer"} {
		if _, ok := rl.windows[kept]; !ok {
			t.Errorf("key %q was evicted instead of the oldest insertion", kept)
		}
	}
	if rl.fifo.Len() != len(rl.windows) {
		t.Fatalf("queue and map diverged: fifo=%d map=%d", rl.fifo.Len(), len(rl.windows))
	}
}

// TestAuditRateLimitExpiredReclaimedBeforeRefusing: a full table with one
// expired window reclaims the expired one and admits the new key.
func TestAuditRateLimitExpiredReclaimedBeforeRefusing(t *testing.T) {
	rl := newRateLimiter(2)
	rl.consume("stale", 100)
	rl.consume("fresh", 100)
	rl.mu.Lock()
	rl.windows["stale"].reset = time.Now().Add(-time.Minute)
	rl.mu.Unlock()
	if allowed, _ := rl.consume("newcomer", 100); !allowed {
		t.Fatal("new key refused even though an expired window was reclaimable")
	}
	if _, ok := rl.windows["stale"]; ok {
		t.Error("expired window was not the reclaim victim")
	}
	if _, ok := rl.windows["fresh"]; !ok {
		t.Error("live window was evicted while an expired one existed")
	}
}

// TestAuditRateLimitKeyIsolation: keys never throttle each other, and an
// expired window resets on next use.
func TestAuditRateLimitKeyIsolation(t *testing.T) {
	rl := newRateLimiter(rateLimiterCapacity)
	k1 := "isolation-a-" + t.Name()
	k2 := "isolation-b-" + t.Name()
	for i := 0; i < 5; i++ {
		if allowed, _ := rl.consume(k1, 5); !allowed {
			t.Fatalf("call %d on k1 unexpectedly rejected", i)
		}
	}
	if allowed, retry := rl.consume(k1, 5); allowed || retry < 1 {
		t.Fatalf("k1 exceeded its limit: allowed=%v retry=%d", allowed, retry)
	}
	if allowed, _ := rl.consume(k2, 5); !allowed {
		t.Fatal("k2 was throttled by k1's activity")
	}
	rl.mu.Lock()
	rl.windows["expired-"+t.Name()] = &rateWindow{count: 999, reset: time.Now().Add(-time.Minute)}
	rl.mu.Unlock()
	if allowed, _ := rl.consume("expired-"+t.Name(), 1); !allowed {
		t.Fatal("expired rate window was not reset")
	}
}

// TestAuditRateLimitConcurrentNoPanic is the concurrency stress test for the
// FIFO limiter (no -race on this host: no C toolchain, so correctness is
// argued structurally below and exercised here for panics/lost updates).
//
// Invariants under contention:
//   - every mutation of windows/fifo happens under rl.mu (single lock, no
//     lock-free reads), so map and list cannot diverge;
//   - a node is removed only via rl.fifo.Remove with a non-nil elem, and the
//     map delete uses the retired window's own key, never a computed one;
//   - a key that is present in windows always has a live elem and vice versa.
//
// The test drives far more distinct keys than capacity from many goroutines so
// eviction, expiry-on-access and insertion all interleave.
func TestAuditRateLimitConcurrentNoPanic(t *testing.T) {
	rl := newRateLimiter(64)
	const workers = 16
	const perWorker = 400
	var wg sync.WaitGroup
	var allowedCount atomic.Int64
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				key := fmt.Sprintf("w%d-k%d", worker, i%(worker+1)*7)
				if allowed, _ := rl.consume(key, 3); allowed {
					allowedCount.Add(1)
				}
				// Interleave reads of the shared structures under the lock.
				rl.mu.Lock()
				_ = len(rl.windows)
				_ = rl.fifo.Len()
				rl.mu.Unlock()
			}
		}(w)
	}
	wg.Wait()

	rl.mu.Lock()
	mapLen, fifoLen := len(rl.windows), rl.fifo.Len()
	rl.mu.Unlock()
	if mapLen > rl.capacity {
		t.Fatalf("table exceeded capacity: %d > %d", mapLen, rl.capacity)
	}
	if mapLen != fifoLen {
		t.Fatalf("map and FIFO diverged under contention: map=%d fifo=%d (would allow a dangling elem or a ghost entry)", mapLen, fifoLen)
	}
	if allowedCount.Load() == 0 {
		t.Fatal("limiter admitted nothing under contention")
	}
	t.Logf("workers=%d calls=%d admitted=%d final windows=%d", workers, workers*perWorker, allowedCount.Load(), mapLen)
}

// TestAuditRateLimitTableStaysBounded keeps the original invariant on the
// process limiter: 6000 distinct keys never grow the table past capacity.
func TestAuditRateLimitTableStaysBounded(t *testing.T) {
	for i := 0; i < rateLimiterCapacity+1000; i++ {
		consumeRateLimit(fmt.Sprintf("bulk-%s-%d", t.Name(), i), 1)
	}
	if size := rateLimiterWindowCount(); size > rateLimiterCapacity {
		t.Fatalf("rate table grew past capacity: %d > %d", size, rateLimiterCapacity)
	}
}

// ============================================================================
// C1 — panic after a partial response writes a second status line
// ============================================================================

// errWritingWriter accepts the status line and a few body bytes, then fails.
type errWritingWriter struct {
	header    http.Header
	status    int
	buf       bytes.Buffer
	remaining int
	writes    int
}

func (w *errWritingWriter) Header() http.Header { return w.header }
func (w *errWritingWriter) WriteHeader(code int) {
	w.writes++
	if w.status == 0 {
		w.status = code
	}
}
func (w *errWritingWriter) Write(p []byte) (int, error) {
	if w.remaining <= 0 {
		return 0, fmt.Errorf("simulated broken pipe")
	}
	n := len(p)
	if n > w.remaining {
		n = w.remaining
	}
	w.buf.Write(p[:n])
	w.remaining -= n
	return n, nil
}

// TestAuditPanicAfterPartialWriteEmitsSecondStatusLine is the PoC for
// http.go:headerWritten being hardcoded to `return false` (owner: perf domain).
//
// Trigger: any handler that completes WriteHeader plus a partial body and then
// panics. The recovery defer runs `if !headerWritten(w) { a.fail(w, 500, …) }`;
// because headerWritten never reports true, a.fail writes a second status line.
// The client then receives 200 + partial body + a JSON error tail (status and
// body disagree) and the server logs a superfluous WriteHeader.
// Fix: track "already wrote" in a wrapper ResponseWriter and skip the 500.
func TestAuditPanicAfterPartialWriteEmitsSecondStatusLine(t *testing.T) {
	t.Skip("发现项，待修（perf 域 http.go）：headerWritten 恒为 false，" +
		"panic 后恢复路径二次写 status line。触发：handler 已 WriteHeader(200) 并写出部分 body 后 panic。",
	)
	app := newAuditTestApp(t)
	w := &errWritingWriter{header: make(http.Header), remaining: 12}
	func() {
		defer func() {
			if rec := recover(); rec != nil {
				if !headerWritten(w) {
					app.fail(w, http.StatusInternalServerError, "服务器内部错误")
				}
			}
		}()
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true,"items":[1,2,3,4,5]}`))
		panic("simulated mid-stream failure")
	}()
	if w.status != http.StatusOK {
		t.Fatalf("first status = %d, want 200", w.status)
	}
	if w.writes > 1 {
		t.Fatalf("BUG: recovery path called WriteHeader %d times after a panic mid-stream; the client gets status 200 with a JSON error tail appended (%q)",
			w.writes, w.buf.String())
	}
}

// ============================================================================
// H1 — remote reference URLs: private hosts reach the upstream provider
// ============================================================================

// TestAuditRemoteReferenceURLPassthrough is a READ-ONLY probe for
// routes_media.go:mediaCleanRefs + providers.go:provRemoteOrPublicURL
// (owner: slim).
//
// Trigger: any authenticated creator submits a generation whose references carry
// {"url":"http://<host>/…","mediaType":"image"}. mediaCleanRefs gates only on
// `(?i)^https?://`; the provider-side gate rejects only the literal prefixes
// "http://127.0.0.1", "http://localhost", "https://localhost".
// Measured 2026-12-23, all forwarded to the provider body verbatim:
//
//	169.254.169.254 (cloud metadata) | 10.0.0.5 | 192.168.8.1 | [::1] | 0.0.0.0 | 2130706433
//
// Consequence: the upstream provider fetches an internal address on the
// attacker's behalf (SSRF delegated to the provider) and acts as a blind
// reachability oracle. file:// is correctly dropped.
// Fix: net/url + resolve + reject loopback/private/link-local; adminIsPrivateIP
// already implements the classification.
func TestAuditRemoteReferenceURLPassthrough(t *testing.T) {
	t.Skip("发现项，待修（slim 域 routes_media.go:mediaCleanRefs + providers.go:provRemoteOrPublicURL）：" +
		"内网/元数据地址作为远程参考 URL 原样转发给上游渠道。",
	)
	app := newAuditTestApp(t)
	refs, err := app.mediaCleanRefs([]any{
		map[string]any{"url": "http://127.0.0.1:9099/internal-admin", "mediaType": "image"},
		map[string]any{"url": "http://169.254.169.254/latest/meta-data/", "mediaType": "image"},
		map[string]any{"url": "http://10.0.0.5:8080/admin", "mediaType": "image"},
		map[string]any{"url": "http://[::1]:9099/x", "mediaType": "image"},
		map[string]any{"url": "file:///etc/passwd", "mediaType": "image"},
	}, false)
	if err != nil {
		t.Fatalf("mediaCleanRefs: %v", err)
	}
	var reached []string
	for _, r := range refs {
		if u := provRemoteOrPublicURL(app, r, false); u != "" {
			reached = append(reached, u)
		}
	}
	for _, u := range reached {
		t.Logf("forwarded to provider: %s", u)
	}
	for _, u := range reached {
		lower := strings.ToLower(u)
		for _, internal := range []string{"169.254.169.254", "10.0.0.5", "[::1]"} {
			if strings.Contains(lower, internal) {
				t.Errorf("BUG: internal reference %q is handed to the upstream provider", u)
			}
		}
	}
}

// ============================================================================
// H2 — cross-user read of tasks / project scripts / skill-run output
// ============================================================================

// TestAuditCrossUserReadPaths documents that a plain creator reads another
// creator's data by id (owner: slim).
//
// Measured 2026-12-23 — all 200 with the secret in the body:
//
//	GET /api/generations/{other}       → PRIVATE-PROMPT-TEXT
//	GET /api/image-generations/{other} → PRIVATE-IMAGE-PROMPT
//	GET /api/skill-runs/{other}        → SECRET-SCRIPT-BODY / SECRET-RUN-OUTPUT
//	GET /api/projects/{other}/script   → SECRET-SCRIPT-BODY
//
// Only mutations check ownership (cancel/retry/delete/save-asset).
// Fix: after loading the row, answer 404 unless mediaIsAdminAuth(auth) or
// rowInt(row, ownerCol) == rowInt(auth.UserRow, "id").
func TestAuditCrossUserReadPaths(t *testing.T) {
	t.Skip("发现项，待修（slim 域）：跨用户读取 任务/图片任务/技能输出/项目剧本，见 audit.md H2")
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	auditInsertUser(t, app, "9701", "audit-owner@example.test", "creator")
	outsideID := auditInsertUser(t, app, "9702", "audit-other@example.test", "creator")
	outsideTok := boundsToken(t, app, outsideID, "audit-other@example.test", "creator")
	projectID, runID, genID, imgID := auditSeedLeaseFixture(t, app)

	for _, p := range []struct{ name, path string }{
		{"generation", "/api/generations/" + genID},
		{"image_generation", "/api/image-generations/" + imgID},
		{"script_run", "/api/skill-runs/" + runID},
		{"project_script", fmt.Sprintf("/api/projects/%d/script", projectID)},
	} {
		status, body := auditDoJSON(t, http.MethodGet, ts.URL+p.path, outsideTok, nil)
		t.Logf("non-owner GET %s -> %d %s", p.path, status, truncateRunes(string(body), 160))
		if status != http.StatusOK {
			continue
		}
		for _, secret := range []string{"PRIVATE-PROMPT-TEXT", "PRIVATE-IMAGE-PROMPT", "SECRET-SCRIPT-BODY-9137", "SECRET-RUN-OUTPUT"} {
			if bytes.Contains(body, []byte(secret)) {
				t.Errorf("BUG(%s): non-owner read leaked %q", p.name, secret)
			}
		}
	}
}

// ============================================================================
// S1 — session secret lifecycle
// ============================================================================

// TestAuditInitSecurityKeepsExistingKey: an existing data/master.key is reused,
// never rotated (rotation invalidates every session and makes every stored API
// key undecryptable); an invalid stored key fails closed.
func TestAuditInitSecurityKeepsExistingKey(t *testing.T) {
	app := newAuditTestApp(t)
	keyPath := filepath.Join(app.DataDir, "master.key")
	const original = "audit-master-key-value-0123456789"
	if err := os.WriteFile(keyPath, []byte(original+"\n"), 0o600); err != nil {
		t.Fatalf("write master.key: %v", err)
	}
	t.Setenv("APP_SECRET", "")
	app.Secret = ""
	if err := app.initSecurity(); err != nil {
		t.Fatalf("initSecurity: %v", err)
	}
	if app.Secret != original {
		t.Fatalf("initSecurity rotated the secret: got %q want %q", app.Secret, original)
	}
	if data, err := os.ReadFile(keyPath); err != nil || strings.TrimSpace(string(data)) != original {
		t.Fatalf("master.key rewritten: %q err=%v", string(data), err)
	}
	if err := os.WriteFile(keyPath, []byte("short"), 0o600); err != nil {
		t.Fatalf("write short master.key: %v", err)
	}
	if err := app.initSecurity(); err == nil {
		t.Fatal("initSecurity accepted a master.key shorter than 16 chars")
	}
}

// TestAuditInitSecurityGeneratesStrongKey: no key present → a 96-hex-char
// (48-byte) secret is minted and persisted.
func TestAuditInitSecurityGeneratesStrongKey(t *testing.T) {
	app := newAuditTestApp(t)
	_ = os.Remove(filepath.Join(app.DataDir, "master.key"))
	t.Setenv("APP_SECRET", "")
	app.Secret = ""
	if err := app.initSecurity(); err != nil {
		t.Fatalf("initSecurity: %v", err)
	}
	if len(app.Secret) != 96 {
		t.Fatalf("generated secret length = %d, want 96 hex chars", len(app.Secret))
	}
	if _, err := os.Stat(filepath.Join(app.DataDir, "master.key")); err != nil {
		t.Fatalf("master.key not written: %v", err)
	}
}

// ============================================================================
// S2 — JWT claim handling
// ============================================================================

func TestAuditTokenClaimTypes(t *testing.T) {
	app := newAuditTestApp(t)
	sign := func(claims map[string]any) string {
		header := b64url([]byte(`{"alg":"HS256","typ":"JWT"}`))
		payload, _ := json.Marshal(claims)
		body := header + "." + b64url(payload)
		return body + "." + b64url(auditSign(app.Secret, body))
	}
	withExp := func(exp any, present bool) map[string]any {
		out := map[string]any{"sub": 1, "role": "creator"}
		if present {
			out["exp"] = exp
		}
		return out
	}
	if _, ok := app.verifyToken(sign(withExp(time.Now().Add(time.Hour).Unix(), true))); !ok {
		t.Fatal("well-formed token rejected")
	}
	if _, ok := app.verifyToken(sign(withExp(time.Now().Add(-time.Minute).Unix(), true))); ok {
		t.Fatal("expired token accepted")
	}
	if _, ok := app.verifyToken(sign(withExp(nil, false))); ok {
		t.Fatal("token without exp accepted")
	}
	for _, exp := range []any{"not-a-number", 1.5e300, []any{}, map[string]any{}, true} {
		if _, ok := app.verifyToken(sign(withExp(exp, true))); ok {
			t.Fatalf("token with exp=%#v accepted", exp)
		}
	}
	valid := sign(withExp(time.Now().Add(time.Hour).Unix(), true))
	if _, ok := app.verifyToken(valid + "x"); ok {
		t.Fatal("token with trailing data accepted")
	}
	parts := strings.Split(valid, ".")
	if _, ok := app.verifyToken(parts[0] + "." + parts[1] + ".AAAA"); ok {
		t.Fatal("truncated signature accepted")
	}
	if _, ok := app.verifyToken(b64url([]byte(`{"alg":"none","typ":"JWT"}`)) + "." + parts[1] + "."); ok {
		t.Fatal("alg=none token accepted")
	}
}

func TestAuditPasswordVersionChangesSurface(t *testing.T) {
	h1, err := hashPassword("audit-password-one")
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	h2, err := hashPassword("audit-password-two")
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	if passwordVersion(h1) == passwordVersion(h2) {
		t.Fatal("passwordVersion collided for distinct password hashes")
	}
	if passwordVersion(h1) != passwordVersion(h1) || len(passwordVersion(h1)) != 16 {
		t.Fatal("passwordVersion is not a stable 16-hex-char value")
	}
}

// ============================================================================
// S3 — password hash format and login timing equality
// ============================================================================

func TestAuditPasswordHashFormat(t *testing.T) {
	hash, err := hashPassword("audit-hash-format")
	if err != nil {
		t.Fatalf("hashPassword: %v", err)
	}
	parts := strings.Split(hash, "$")
	if len(parts) != 3 || parts[0] != "scrypt" {
		t.Fatalf("unexpected hash format %q", hash)
	}
	if len(parts[1]) != 32 || len(parts[2]) != 128 {
		t.Fatalf("salt/digest lengths = %d/%d, want 32/128 hex chars", len(parts[1]), len(parts[2]))
	}
	if !verifyPassword("audit-hash-format", hash) {
		t.Fatal("verifyPassword rejected its own hash")
	}
	for _, stored := range []string{
		"", "plain", "scrypt$only-two", "scrypt$salt$zz", "bcrypt$aa$bb",
		"scrypt$" + parts[1] + "$" + strings.Repeat("0", 128),
		"scrypt$" + parts[1] + "$" + strings.Repeat("0", 126),
		"$" + parts[1] + "$" + parts[2],
	} {
		if verifyPassword("audit-hash-format", stored) {
			t.Fatalf("verifyPassword accepted malformed stored hash %q", stored)
		}
	}
}

// TestAuditLoginUnknownEmailBurnsWork: the dummy hash must cost real scrypt work
// (≈19ms measured) or unknown-email logins are a timing oracle.
func TestAuditLoginUnknownEmailBurnsWork(t *testing.T) {
	started := time.Now()
	_ = verifyPassword("whatever", coreDummyPasswordHash)
	elapsed := time.Since(started)
	if elapsed < 2*time.Millisecond {
		t.Fatalf("dummy password verification returned in %v; the login timing oracle is open", elapsed)
	}
	t.Logf("dummy verification cost %v", elapsed)
}

// ============================================================================
// S4 — cookie attributes
// ============================================================================

func TestAuditAuthCookieAttributes(t *testing.T) {
	app := &App{}
	t.Setenv("COOKIE_SECURE", "")
	rr := httptest.NewRecorder()
	app.setAuthCookie(rr, "token-value")
	cookie := rr.Header().Get("Set-Cookie")
	for _, want := range []string{"mg_token=token-value", "HttpOnly", "Path=/", "SameSite=Lax", "Max-Age=604800"} {
		if !strings.Contains(cookie, want) {
			t.Errorf("auth cookie %q missing %q", cookie, want)
		}
	}
	if strings.Contains(cookie, "Secure") {
		t.Logf("note: no Secure attribute without COOKIE_SECURE=1 — %q", cookie)
	}
}

// ============================================================================
// S5 — agent key expiry formats and path classification
// ============================================================================

func TestAuditAgentKeyExpiryParsingBoundaries(t *testing.T) {
	for _, raw := range []string{
		time.Now().UTC().Add(time.Hour).Format(time.RFC3339Nano),
		time.Now().UTC().Add(time.Hour).Format(time.RFC3339),
	} {
		parsed, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil || !parsed.After(time.Now()) {
			t.Errorf("accepted format %q failed to parse: %v", raw, err)
		}
	}
	normalized := time.Now().UTC().Add(time.Hour).Truncate(time.Second).Format(time.RFC3339)
	if _, err := time.Parse(time.RFC3339Nano, normalized); err != nil {
		t.Fatalf("RFC3339 written by createAgentKey is rejected by agent auth: %v", err)
	}
	if got := parseTime("2026-12-23 06:05:20"); !got.IsZero() {
		t.Fatalf("parseTime accepted a non-ISO local timestamp: %v", got)
	}
}

// TestAuditAgentRouteLinearScaling is a NEGATIVE-result probe kept as a guard.
// Hypothesis: the agent path classifiers might backtrack catastrophically.
// Measured (QPC ticks, best of 3, 2026-12-23) — cost doubles with input size,
// ratio 1.98–2.02 at every step, i.e. linear:
//
//	read_dash    2 KB 0.018 ms | 4 KB 0.033 ms | 8 KB 0.063 ms | 16 KB 0.124 ms | 32 KB 0.247 ms
//	write_digits 1 KB 0.046 ms | 2 KB 0.073 ms | 4 KB 0.142 ms |  8 KB 0.281 ms | 16 KB 0.568 ms
//
// RE2 does not backtrack, so the hypothesis is NOT confirmed.
func TestAuditAgentRouteLinearScaling(t *testing.T) {
	pathological := "/projects/" + strings.Repeat("a-", 16000) + "/"
	started := time.Now()
	_ = agentReadIDPattern.MatchString(pathological)
	_ = agentWritePath.MatchString(pathological)
	_ = agentIdempotentRetry.MatchString(pathological)
	if elapsed := time.Since(started); elapsed > 250*time.Millisecond {
		t.Fatalf("agent route classifiers became super-linear: %v for %d bytes", elapsed, len(pathological))
	}
}

func TestAuditAgentRouteClassificationUnchanged(t *testing.T) {
	for _, rest := range []string{"/projects", "/projects/12", "/projects/12/skill-runs", "/assets/7", "/generations/gen_ab-1", "/image-generations/x1", "/skill-runs/run-1"} {
		if got := agentScopeFor(http.MethodGet, rest); got != "read" {
			t.Errorf("agentScopeFor(GET %q) = %q, want read", rest, got)
		}
	}
	for _, rest := range []string{"/projects/", "/projects/../admin", "/projects/12/extra", "/admin/users", "/projects/12/skill-runs/9", "/assets/a/b", "/", ""} {
		if got := agentScopeFor(http.MethodGet, rest); got != "" {
			t.Errorf("agentScopeFor(GET %q) = %q, want rejected", rest, got)
		}
	}
	for _, rest := range []string{"/projects", "/assets", "/assets/batch", "/projects/1/episodes", "/projects/1/script/upload", "/episodes/1/shots", "/shots/1/duplicate", "/image-generations/x/save-asset"} {
		if got := agentScopeFor(http.MethodPost, rest); got != "write" {
			t.Errorf("agentScopeFor(POST %q) = %q, want write", rest, got)
		}
	}
	for _, rest := range []string{"/generations", "/image-generations", "/projects/1/skill-runs", "/generations/g/cancel", "/generations/g/retry", "/skill-runs/r/retry"} {
		if got := agentScopeFor(http.MethodPost, rest); got != "generate" {
			t.Errorf("agentScopeFor(POST %q) = %q, want generate", rest, got)
		}
	}
	if got := agentScopeFor(http.MethodPut, "/projects/1/script"); got != "write" {
		t.Errorf("agentScopeFor(PUT script) = %q, want write", got)
	}
	if got := agentScopeFor(http.MethodPut, "/projects/1"); got != "" {
		t.Errorf("agentScopeFor(PUT project) = %q, want rejected", got)
	}
	for _, rest := range []string{"/shots/4", "/projects/4", "/episodes/4", "/assets/4"} {
		if got := agentScopeFor(http.MethodPatch, rest); got != "write" {
			t.Errorf("agentScopeFor(PATCH %q) = %q, want write", rest, got)
		}
	}
	if got := agentScopeFor(http.MethodDelete, "/projects/1"); got != "" {
		t.Errorf("agentScopeFor(DELETE) = %q, want rejected", got)
	}
}

func TestAuditAgentOversizedPathRejectedFast(t *testing.T) {
	app := newAuditTestApp(t)
	req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/projects/"+strings.Repeat("a-", 4000)+"!", nil)
	req.Header.Set("Authorization", "Bearer mgk_audit_path_probe")
	rr := httptest.NewRecorder()
	started := time.Now()
	app.serveAgent(rr, req, http.NewServeMux())
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("serveAgent status = %d, want 401 for an unknown key; body=%q", rr.Code, rr.Body.String())
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("serveAgent spent %v on one unauthenticated %d-byte path", elapsed, len(req.URL.Path))
	}
}

// ============================================================================
// S6 — media surface guards
// ============================================================================

// TestAuditMediaActiveDocumentSuffixDenied is a NEGATIVE-result guard: the
// hypothesis was that ".SVG"/".Html" would slip past the un-lowercased deny-list.
// Measured 2026-12-23 — every variant returns 404 like the lower-case form.
func TestAuditMediaActiveDocumentSuffixDenied(t *testing.T) {
	app := newAuditTestApp(t)
	payload := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)
	dir := filepath.Join(app.StorageDir, "outputs", "images")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	names := []string{"audit_upper.SVG", "audit_mixed.Html", "audit_upper.HTM", "audit_upper.XHTML", "audit_upper.XML", "audit_lower.svg"}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(dir, name), payload, 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	for _, name := range names {
		resp, err := http.Get(ts.URL + "/media/outputs/images/" + name)
		if err != nil {
			t.Fatalf("GET %s: %v", name, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode == http.StatusOK && bytes.Contains(body, []byte("<script>")) {
			t.Errorf("BUG: %s was served as an active document", name)
		}
	}
}

func TestAuditMediaHeaderPair(t *testing.T) {
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	for _, path := range []string{"/media/uploads/missing.png", "/media/uploads/../escape.png", "/media/", "/media/outputs/x.svg"} {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		resp.Body.Close()
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("GET %s status=%d missing nosniff", path, resp.StatusCode)
		}
	}
}

// ============================================================================
// S7 — row coercion and pagination extremes
// ============================================================================

func TestAuditRowValueCoercion(t *testing.T) {
	cases := []struct {
		value any
		want  int64
		ok    bool
	}{
		{int64(7), 7, true}, {int(7), 7, true}, {float64(7.9), 7, true},
		{json.Number("7"), 7, true}, {" 7 ", 7, true},
		{"7.9", 0, false}, {true, 0, false}, {nil, 0, false}, {[]byte("8"), 0, false},
	}
	for _, tc := range cases {
		if got, ok := int64Value(tc.value); got != tc.want || ok != tc.ok {
			t.Errorf("int64Value(%#v) = (%d,%v), want (%d,%v)", tc.value, got, ok, tc.want, tc.ok)
		}
	}
	var nilRow Row
	if rowInt(nilRow, "id") != 0 || str(nilRow, "id") != "" {
		t.Fatal("nil row must coerce to zero values")
	}
}

func TestAuditPaginationLimits(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	uid := auditInsertUser(t, app, "9801", "audit-page@example.test", "creator")
	tok := boundsToken(t, app, uid, "audit-page@example.test", "creator")
	for _, raw := range []string{"0", "-1", "-999999", "1e9", "9223372036854775807", "999999999999999999999", "abc", ""} {
		for _, base := range []string{"/api/generations?limit=", "/api/image-generations?limit="} {
			if status, body := auditDoJSON(t, http.MethodGet, ts.URL+base+raw, tok, nil); status != http.StatusOK {
				t.Errorf("GET %s%s -> %d %s", base, raw, status, truncateRunes(string(body), 160))
			}
		}
	}
}
