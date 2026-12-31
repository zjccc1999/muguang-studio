// language: Go, file: internal/backend/canvas_test.go, target: Muguang Studio Go backend
//
// Canvas workspace CRUD, ownership isolation and payload validation.
package backend

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

type canvasTestFixture struct {
	app     *App
	baseURL string
	tokenA  string
	tokenB  string
	userA   int64
	userB   int64
}

func newCanvasTestFixture(t *testing.T) *canvasTestFixture {
	t.Helper()
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)

	const (
		emailA = "canvas-owner@example.test"
		emailB = "canvas-other@example.test"
	)
	uidA := auditInsertUser(t, app, "8101", emailA, "creator")
	uidB := auditInsertUser(t, app, "8102", emailB, "creator")
	tokenA := boundsToken(t, app, uidA, emailA, "creator")
	tokenB := boundsToken(t, app, uidB, emailB, "creator")
	ts := newCanvasServer(t, app)

	return &canvasTestFixture{app: app, baseURL: ts, tokenA: tokenA, tokenB: tokenB, userA: uidA, userB: uidB}
}

func newCanvasServer(t *testing.T, app *App) string {
	t.Helper()
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	return ts.URL
}

func canvasDecode(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode response %q: %v", string(raw), err)
	}
	return out
}

func canvasCreate(t *testing.T, fx *canvasTestFixture, token string, payload map[string]any) (int, map[string]any) {
	t.Helper()
	status, body, _ := boundsRequest(t, http.MethodPost, fx.baseURL+"/api/canvases", token, payload)
	return status, canvasDecode(t, body)
}

func canvasCanvasField(t *testing.T, resp map[string]any) map[string]any {
	t.Helper()
	c, ok := resp["canvas"].(map[string]any)
	if !ok {
		t.Fatalf("response missing canvas object: %v", resp)
	}
	return c
}

func TestCanvasCRUDLifecycle(t *testing.T) {
	fx := newCanvasTestFixture(t)

	// Empty list for a fresh user.
	status, body, _ := boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases", fx.tokenA, nil)
	if status != 200 {
		t.Fatalf("list status = %d body=%s", status, body)
	}
	if list, _ := canvasDecode(t, body)["canvases"].([]any); len(list) != 0 {
		t.Fatalf("fresh user should have 0 canvases, got %d", len(list))
	}

	// Create with document.
	doc := map[string]any{
		"version": 1,
		"nodes": []any{
			map[string]any{"id": "n1", "type": "text", "x": 10, "y": 20, "text": "开场镜头"},
			map[string]any{"id": "n2", "type": "image_gen", "x": 400, "y": 20},
		},
		"edges":    []any{map[string]any{"id": "e1", "from": "n1", "to": "n2"}},
		"viewport": map[string]any{"x": 0, "y": 0, "zoom": 1},
	}
	status, resp := canvasCreate(t, fx, fx.tokenA, map[string]any{"title": "  我的分镜画布 \n", "data": doc})
	if status != 201 {
		t.Fatalf("create status = %d resp=%v", status, resp)
	}
	created := canvasCanvasField(t, resp)
	id, _ := created["id"].(string)
	if !strings.HasPrefix(id, "cv_") {
		t.Fatalf("canvas id = %q, want cv_ prefix", id)
	}
	if created["title"] != "我的分镜画布" {
		t.Fatalf("title not trimmed/cleaned: %q", created["title"])
	}
	if int(created["nodeCount"].(float64)) != 2 || int(created["edgeCount"].(float64)) != 1 {
		t.Fatalf("counts wrong on create: %v", created)
	}

	// Get returns the full document.
	status, body, _ = boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases/"+id, fx.tokenA, nil)
	if status != 200 {
		t.Fatalf("get status = %d body=%s", status, body)
	}
	got := canvasCanvasField(t, canvasDecode(t, body))
	data, _ := got["data"].(map[string]any)
	if data == nil || len(data["nodes"].([]any)) != 2 {
		t.Fatalf("get data nodes wrong: %v", got["data"])
	}

	// Patch title + data (add a third node, drop the edge).
	doc["nodes"] = append(doc["nodes"].([]any), map[string]any{"id": "n3", "type": "video_gen", "x": 800, "y": 20})
	doc["edges"] = []any{}
	status, body, _ = boundsRequest(t, http.MethodPatch, fx.baseURL+"/api/canvases/"+id, fx.tokenA, map[string]any{"title": "改名后的画布", "data": doc})
	if status != 200 {
		t.Fatalf("patch status = %d body=%s", status, body)
	}
	patched := canvasCanvasField(t, canvasDecode(t, body))
	if patched["title"] != "改名后的画布" || int(patched["nodeCount"].(float64)) != 3 || int(patched["edgeCount"].(float64)) != 0 {
		t.Fatalf("patch result wrong: %v", patched)
	}
	if _, hasData := patched["data"]; hasData {
		t.Fatalf("patch summary should not echo full data")
	}

	// Title-only patch keeps data intact.
	status, body, _ = boundsRequest(t, http.MethodPatch, fx.baseURL+"/api/canvases/"+id, fx.tokenA, map[string]any{"title": "只改标题"})
	if status != 200 {
		t.Fatalf("title-only patch status = %d body=%s", status, body)
	}
	status, body, _ = boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases/"+id, fx.tokenA, nil)
	if status != 200 {
		t.Fatalf("get after title patch status = %d", status)
	}
	if n := len(canvasCanvasField(t, canvasDecode(t, body))["data"].(map[string]any)["nodes"].([]any)); n != 3 {
		t.Fatalf("title-only patch lost nodes: %d", n)
	}

	// Duplicate copies data under a new id and title suffix.
	status, body, _ = boundsRequest(t, http.MethodPost, fx.baseURL+"/api/canvases/"+id+"/duplicate", fx.tokenA, nil)
	if status != 201 {
		t.Fatalf("duplicate status = %d body=%s", status, body)
	}
	dup := canvasCanvasField(t, canvasDecode(t, body))
	dupID, _ := dup["id"].(string)
	if dupID == id || dupID == "" {
		t.Fatalf("duplicate id not fresh: %q", dupID)
	}
	if dup["title"] != "只改标题 副本" {
		t.Fatalf("duplicate title = %q", dup["title"])
	}
	if n := len(dup["data"].(map[string]any)["nodes"].([]any)); n != 3 {
		t.Fatalf("duplicate lost nodes: %d", n)
	}

	// List shows both, newest first.
	status, body, _ = boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases", fx.tokenA, nil)
	if status != 200 {
		t.Fatalf("list status = %d", status)
	}
	list := canvasDecode(t, body)["canvases"].([]any)
	if len(list) != 2 {
		t.Fatalf("list len = %d, want 2", len(list))
	}

	// Delete both.
	for _, target := range []string{id, dupID} {
		status, body, _ = boundsRequest(t, http.MethodDelete, fx.baseURL+"/api/canvases/"+target, fx.tokenA, nil)
		if status != 200 || !strings.Contains(string(body), `"ok":true`) {
			t.Fatalf("delete %s status = %d body=%s", target, status, body)
		}
	}
	status, _, _ = boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases/"+id, fx.tokenA, nil)
	if status != 404 {
		t.Fatalf("get after delete status = %d, want 404", status)
	}
	status, _, _ = boundsRequest(t, http.MethodDelete, fx.baseURL+"/api/canvases/"+id, fx.tokenA, nil)
	if status != 404 {
		t.Fatalf("second delete status = %d, want 404", status)
	}
}

func TestCanvasOwnershipIsolation(t *testing.T) {
	fx := newCanvasTestFixture(t)
	status, resp := canvasCreate(t, fx, fx.tokenA, map[string]any{"title": "A 的画布", "data": map[string]any{"nodes": []any{}, "edges": []any{}}})
	if status != 201 {
		t.Fatalf("create status = %d resp=%v", status, resp)
	}
	id := canvasCanvasField(t, resp)["id"].(string)

	// User B must not see, read, modify, duplicate or delete A's canvas.
	status, body, _ := boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases", fx.tokenB, nil)
	if status != 200 || len(canvasDecode(t, body)["canvases"].([]any)) != 0 {
		t.Fatalf("B list leaked A canvas: status=%d body=%s", status, body)
	}
	cases := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/canvases/" + id, nil},
		{http.MethodPatch, "/api/canvases/" + id, map[string]any{"title": "hijacked"}},
		{http.MethodDelete, "/api/canvases/" + id, nil},
		{http.MethodPost, "/api/canvases/" + id + "/duplicate", nil},
	}
	for _, tc := range cases {
		status, body, _ := boundsRequest(t, tc.method, fx.baseURL+tc.path, fx.tokenB, tc.body)
		if status != 404 {
			t.Errorf("B %s %s status = %d, want 404 (body=%s)", tc.method, tc.path, status, body)
		}
	}

	// A's canvas is untouched.
	status, body, _ = boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases/"+id, fx.tokenA, nil)
	if status != 200 {
		t.Fatalf("A get status = %d", status)
	}
	if title := canvasCanvasField(t, canvasDecode(t, body))["title"]; title != "A 的画布" {
		t.Fatalf("A canvas title changed by B: %v", title)
	}

	// Anonymous requests are rejected.
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		target := fx.baseURL + "/api/canvases"
		if method == http.MethodGet {
			target += "/" + id
		}
		status, _, _ := boundsRequest(t, method, target, "", map[string]any{"title": "anon"})
		if status != 401 && status != 403 {
			t.Errorf("anonymous %s %s status = %d, want 401/403", method, target, status)
		}
	}
}

func TestCanvasPayloadValidation(t *testing.T) {
	fx := newCanvasTestFixture(t)

	badCreate := []struct {
		name    string
		payload map[string]any
	}{
		{"data is array", map[string]any{"title": "x", "data": []any{1, 2}}},
		{"data is string", map[string]any{"title": "x", "data": "not-an-object"}},
		{"data is number", map[string]any{"title": "x", "data": 42}},
		{"data too large", map[string]any{"title": "x", "data": map[string]any{"blob": strings.Repeat("x", canvasMaxDocBytes+16)}}},
	}
	for _, tc := range badCreate {
		status, resp := canvasCreate(t, fx, fx.tokenA, tc.payload)
		if status != 400 {
			t.Errorf("create %s: status = %d, want 400 (resp=%v)", tc.name, status, resp)
		}
	}

	// Oversized title is truncated, blank title falls back.
	longTitle := strings.Repeat("长", canvasMaxTitleRunes+20)
	status, resp := canvasCreate(t, fx, fx.tokenA, map[string]any{"title": longTitle})
	if status != 201 {
		t.Fatalf("long-title create status = %d resp=%v", status, resp)
	}
	created := canvasCanvasField(t, resp)
	if runes := []rune(created["title"].(string)); len(runes) != canvasMaxTitleRunes {
		t.Errorf("long title runes = %d, want %d", len(runes), canvasMaxTitleRunes)
	}
	if n, ok := created["data"].(map[string]any); !ok || len(n) != 0 {
		t.Errorf("default data should be empty object, got %v", created["data"])
	}
	id := created["id"].(string)

	status, resp = canvasCreate(t, fx, fx.tokenA, map[string]any{"title": "   "})
	if status != 201 {
		t.Fatalf("blank-title create status = %d resp=%v", status, resp)
	}
	if canvasCanvasField(t, resp)["title"] != "未命名画布" {
		t.Errorf("blank title fallback wrong: %v", canvasCanvasField(t, resp)["title"])
	}

	// PATCH validation: empty body, invalid data, oversized data.
	status, body, _ := boundsRequest(t, http.MethodPatch, fx.baseURL+"/api/canvases/"+id, fx.tokenA, map[string]any{})
	if status != 400 {
		t.Errorf("empty patch status = %d, want 400 (body=%s)", status, body)
	}
	status, body, _ = boundsRequest(t, http.MethodPatch, fx.baseURL+"/api/canvases/"+id, fx.tokenA, map[string]any{"data": []any{"bad"}})
	if status != 400 {
		t.Errorf("array-data patch status = %d, want 400 (body=%s)", status, body)
	}
	status, body, _ = boundsRequest(t, http.MethodPatch, fx.baseURL+"/api/canvases/"+id, fx.tokenA, map[string]any{"data": map[string]any{"blob": strings.Repeat("y", canvasMaxDocBytes+16)}})
	if status != 400 {
		t.Errorf("oversized patch status = %d, want 400 (body=%s)", status, body)
	}

	// Malformed JSON body.
	req, _ := http.NewRequest(http.MethodPatch, fx.baseURL+"/api/canvases/"+id, strings.NewReader("{not json"))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+fx.tokenA)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("malformed patch request: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != 400 {
		t.Errorf("malformed JSON patch status = %d, want 400", res.StatusCode)
	}

	// Unknown canvas id.
	status, _, _ = boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases/cv_missing", fx.tokenA, nil)
	if status != 404 {
		t.Errorf("missing canvas status = %d, want 404", status)
	}
	// Path tricks stay scoped to the user's rows.
	status, _, _ = boundsRequest(t, http.MethodGet, fx.baseURL+"/api/canvases/"+url.PathEscape("cv_x' OR '1'='1"), fx.tokenA, nil)
	if status != 404 {
		t.Errorf("injection-style id status = %d, want 404", status)
	}
}

func TestCanvasPerUserLimit(t *testing.T) {
	fx := newCanvasTestFixture(t)
	now := nowISO()
	for i := 0; i < canvasMaxPerUser; i++ {
		if _, err := fx.app.execSQL("INSERT INTO canvases (id, user_id, title, data_json, created_at, updated_at) VALUES (?, ?, ?, '{}', ?, ?)",
			fmt.Sprintf("cv_seed_%d", i), fx.userA, fmt.Sprintf("画布 %d", i), now, now); err != nil {
			t.Fatalf("seed canvas %d: %v", i, err)
		}
	}
	status, resp := canvasCreate(t, fx, fx.tokenA, map[string]any{"title": "超额"})
	if status != 400 {
		t.Fatalf("over-limit create status = %d, want 400 (resp=%v)", status, resp)
	}
	status, body, _ := boundsRequest(t, http.MethodPost, fx.baseURL+"/api/canvases/cv_seed_0/duplicate", fx.tokenA, nil)
	if status != 400 {
		t.Fatalf("over-limit duplicate status = %d, want 400 (body=%s)", status, body)
	}
	// Another user is unaffected by A's quota.
	status, resp = canvasCreate(t, fx, fx.tokenB, map[string]any{"title": "B 的画布"})
	if status != 201 {
		t.Fatalf("B create status = %d, want 201 (resp=%v)", status, resp)
	}
}
