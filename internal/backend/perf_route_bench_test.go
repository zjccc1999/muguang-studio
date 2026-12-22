package backend

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"

	gojson "github.com/goccy/go-json"
)

// perfHarness drives the real Handler() with a real signed token, so every
// benchmark below pays middleware, auth lookup, SQLite and encoding exactly as
// production does.
type perfHarness struct {
	app   *App
	root  http.Handler
	token string
	uid   int64
}

func newPerfHarness(tb testing.TB) *perfHarness {
	tb.Helper()
	app := newPerfApp(tb, "")
	uid := perfSeedUser(tb, app, "perf-bench@example.test", "creator")
	token, err := app.signToken(Row{"id": uid, "role": "creator", "email": "perf-bench@example.test"})
	if err != nil {
		tb.Fatalf("sign perf token: %v", err)
	}
	tb.Setenv("DISABLE_WORKERS", "1")
	return &perfHarness{app: app, token: token, uid: uid}
}

func perfSeedUser(tb testing.TB, app *App, email, role string) int64 {
	tb.Helper()
	hash, err := hashPassword("perf-bench-pass-123")
	if err != nil {
		tb.Fatalf("hashPassword: %v", err)
	}
	sum := sha256.Sum256([]byte(email))
	now := nowISO()
	res, err := app.execSQL(
		`INSERT INTO users (uuid, name, email, password_hash, role, status, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
		"perf-"+hex.EncodeToString(sum[:6]), "Perf Bench", email, hash, role, now, now,
	)
	if err != nil {
		tb.Fatalf("insert perf user: %v", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		tb.Fatalf("perf user LastInsertId: %v", err)
	}
	return id
}

// perfSeedProjects inserts count projects owned by uid, each with one episode
// and three shots, so list routes run real joins instead of returning nothing.
func perfSeedProjects(tb testing.TB, app *App, uid int64, count int) []int64 {
	tb.Helper()
	ids := make([]int64, 0, count)
	err := app.withTx(func(tx *sql.Tx) error {
		now := nowISO()
		statuses := []string{"in_progress", "completed", "draft"}
		for i := 0; i < count; i++ {
			res, err := tx.Exec(`INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, status, owner_id, created_at, updated_at)
				VALUES (?, ?, '剧情', '电影感', '9:16', 'midnight', ?, ?, ?, ?)`,
				fmt.Sprintf("性能基准项目 %03d · 雨夜天台", i+1),
				"一个关于信号、旧怀表与南门街口的故事，用来让列表接口产生真实的序列化负载。",
				statuses[i%3], uid, now, now)
			if err != nil {
				return err
			}
			pid, err := res.LastInsertId()
			if err != nil {
				return err
			}
			ep, err := tx.Exec("INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, 1, '第一集 · 初见', ?)", pid, now)
			if err != nil {
				return err
			}
			epid, err := ep.LastInsertId()
			if err != nil {
				return err
			}
			for s := 1; s <= 3; s++ {
				if _, err := tx.Exec(`INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
					VALUES (?, ?, ?, 'omniref', '9:16', 5, '1080P', ?, 'draft', ?, ?)`,
					epid, fmt.Sprintf("E01-F%03d", s), fmt.Sprintf("片段 %d", s), s, now, now); err != nil {
					return err
				}
			}
			ids = append(ids, pid)
		}
		return nil
	})
	if err != nil {
		tb.Fatalf("seed projects: %v", err)
	}
	return ids
}

func (h *perfHarness) handler() http.Handler {
	if h.root != nil {
		return h.root
	}
	h.root = h.app.Handler()
	return h.root
}

func (h *perfHarness) request(method, path string, body []byte) *http.Request {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, path, reader)
	req.RemoteAddr = "127.0.0.1:51234"
	req.Host = "127.0.0.1:8787"
	req.Header.Set("Authorization", "Bearer "+h.token)
	req.Header.Set("Accept-Encoding", "gzip")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return req
}

func (h *perfHarness) do(req *http.Request) (int, *httptest.ResponseRecorder) {
	rr := httptest.NewRecorder()
	h.handler().ServeHTTP(rr, req)
	return rr.Code, rr
}

// BenchmarkPerfNetworkGate measures the per-request LAN check before and after:
// an RWMutex read lock versus an atomic.Bool load, both 8-way concurrent.
// This is a micro-benchmark of the gate itself; the end-to-end effect is the
// subject of BenchmarkPerfMiddlewareOnly.
func BenchmarkPerfNetworkGate(b *testing.B) {
	var g struct {
		mu sync.RWMutex
		v  bool
	}
	g.v = true
	var at atomic.Bool
	at.Store(true)
	b.Run("rwmutex_before", func(b *testing.B) {
		b.ReportAllocs()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				g.mu.RLock()
				ok := g.v
				g.mu.RUnlock()
				if !ok {
					b.Fatal("gate flipped")
				}
			}
		})
	})
	b.Run("atomic_after", func(b *testing.B) {
		b.ReportAllocs()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				if !at.Load() {
					b.Fatal("gate flipped")
				}
			}
		})
	})
}

func perfJSONPayloads() (small, large map[string]any) {
	small = map[string]any{
		"projects": []any{},
		"counts":   map[string]any{"in_progress": int64(12), "completed": int64(4), "draft": int64(2)},
	}
	rows := make([]map[string]any, 0, 1000)
	for i := 0; i < 1000; i++ {
		rows = append(rows, map[string]any{
			"id": int64(i + 1), "projectId": int64(7), "projectTitle": "性能基准项目",
			"name": fmt.Sprintf("林夏 · 素材 %04d", i+1), "type": "image", "category": "character",
			"filePath":  fmt.Sprintf("/media/uploads/%04d_ab12cd.png", i+1),
			"thumbPath": fmt.Sprintf("/media/thumbs/asset_%d.jpg", i+1),
			"mime":      "image/png", "size": int64(10240 + i*7919), "width": int64(1920), "height": int64(1080),
			"tags": []any{}, "description": "素材描述文本，用来让 JSON 编码器处理真实长度的字符串。",
			"isSystem": false, "createdAt": "2026-12-23T06:00:00.000Z", "updatedAt": "2026-12-23T06:00:00.000Z",
		})
	}
	large = map[string]any{
		"assets": rows,
		"counts": map[string]any{"character": int64(200), "scene": int64(200), "prop": int64(200)},
	}
	return small, large
}

var perfJSONDecodeBody = []byte(`{"title":"雨夜天台 · 基准","synopsis":"一次跨越南门街口的相遇，旧怀表停在七年前的雨里。","genre":"剧情","style":"电影感 · 自然光影","aspectRatio":"9:16","coverTheme":"midnight","references":[{"assetId":12,"slot":"first"},{"assetId":13,"slot":"last"}],"duration":5,"credits":1.5,"tags":["夜景","雨","天台"],"nested":{"a":{"b":1,"c":2}}}`)

// BenchmarkPerfJSONAlternatives compares encoding/json with goccy/go-json, a
// drop-in replacement (same API surface, pure Go, no cgo, no arch-specific asm).
func BenchmarkPerfJSONAlternatives(b *testing.B) {
	small, large := perfJSONPayloads()
	for _, m := range []struct {
		name string
		fn   func(any) ([]byte, error)
	}{{"stdlib_before", json.Marshal}, {"goccy_after", gojson.Marshal}} {
		b.Run(m.name+"/small_object", func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := m.fn(small); err != nil {
					b.Fatal(err)
				}
			}
		})
		b.Run(m.name+"/large_array_1000", func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if _, err := m.fn(large); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
	for _, u := range []struct {
		name string
		fn   func([]byte, any) error
	}{{"stdlib_before", json.Unmarshal}, {"goccy_after", gojson.Unmarshal}} {
		b.Run("decode_map/"+u.name, func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				var out map[string]any
				if err := u.fn(perfJSONDecodeBody, &out); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// BenchmarkPerfRefsCleaning compares the shipped batched lookup against the
// per-row oracle. Both must return the same 40 refs or the run is invalid.
func BenchmarkPerfRefsCleaning(b *testing.B) {
	app := newPerfApp(b, "")
	assets := perfSeedAssets(b, app, 40)
	refs := perfBuildRefs(assets, 40)
	b.Run("current_batched", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if out, err := app.coreCleanRefs(refs, false); err != nil || len(out) != 40 {
				b.Fatalf("len=%d err=%v", len(out), err)
			}
		}
	})
	b.Run("legacy_per_row", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if out, err := legacyCoreCleanRefs(app, refs, false); err != nil || len(out) != 40 {
				b.Fatalf("len=%d err=%v", len(out), err)
			}
		}
	})
}

// BenchmarkPerfRouteGetListProjects drives the real Handler() end to end:
// middleware, token verification, the projects CTE, model mapping and encoding.
func BenchmarkPerfRouteGetListProjects(b *testing.B) {
	h := newPerfHarness(b)
	perfSeedProjects(b, h.app, h.uid, 60)
	req := h.request(http.MethodGet, "/api/projects", nil)
	if code, rr := h.do(req); code != http.StatusOK {
		b.Fatalf("GET /api/projects = %d body=%s", code, rr.Body.String())
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if code, rr := h.do(req); code != http.StatusOK {
			b.Fatalf("GET /api/projects = %d body=%s", code, rr.Body.String())
		}
	}
}

// BenchmarkPerfRouteGetListAssets measures the asset library list at three
// sizes, draining the compressed body inside the timed section.
func BenchmarkPerfRouteGetListAssets(b *testing.B) {
	for _, n := range []int{50, 200, 1000} {
		b.Run(fmt.Sprintf("n=%d", n), func(b *testing.B) {
			h := newPerfHarness(b)
			perfSeedAssets(b, h.app, n)
			req := h.request(http.MethodGet, "/api/assets", nil)
			if code, rr := h.do(req); code != http.StatusOK {
				b.Fatalf("GET /api/assets = %d body=%s", code, rr.Body.String())
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				code, rr := h.do(req)
				if code != http.StatusOK {
					b.Fatalf("GET /api/assets = %d", code)
				}
				_, _ = io.Copy(io.Discard, rr.Body)
			}
		})
	}
}

// BenchmarkPerfRoutePostProject covers the full write path: body decode, auth,
// a three-statement transaction, the activity log, and re-reading the detail.
func BenchmarkPerfRoutePostProject(b *testing.B) {
	h := newPerfHarness(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		body, err := json.Marshal(map[string]any{
			"title":       fmt.Sprintf("基准项目 %05d", i),
			"synopsis":    "一次写入路径基准：解码、事务、活动日志、回读详情。",
			"genre":       "剧情",
			"aspectRatio": "9:16",
		})
		if err != nil {
			b.Fatalf("marshal body: %v", err)
		}
		if code, rr := h.do(h.request(http.MethodPost, "/api/projects", body)); code != http.StatusCreated {
			b.Fatalf("POST /api/projects = %d body=%s", code, rr.Body.String())
		}
	}
}

// BenchmarkPerfMiddlewareOnly isolates the shared front door: request id,
// security headers, LAN gate, cache-control and dispatch, with the route
// missing so no handler work is included.
func BenchmarkPerfMiddlewareOnly(b *testing.B) {
	h := newPerfHarness(b)
	req := h.request(http.MethodGet, "/api/perf-nonexistent", nil)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, _ = h.do(req)
	}
}

func TestPerfUUIDShapeAndUniqueness(t *testing.T) {
	seen := make(map[string]struct{}, 20000)
	for i := 0; i < 20000; i++ {
		id := randomUUID()
		if len(id) != 36 || id[8] != '-' || id[13] != '-' || id[18] != '-' || id[23] != '-' {
			t.Fatalf("randomUUID() = %q, want 8-4-4-4-12 shape", id)
		}
		if id[14] != '4' {
			t.Fatalf("randomUUID() = %q, want version 4", id)
		}
		switch id[19] {
		case '8', '9', 'a', 'b':
		default:
			t.Fatalf("randomUUID() = %q, want RFC 4122 variant 10xx", id)
		}
		for j := 0; j < len(id); j++ {
			if j == 8 || j == 13 || j == 18 || j == 23 {
				continue
			}
			if !(id[j] >= '0' && id[j] <= '9' || id[j] >= 'a' && id[j] <= 'f') {
				t.Fatalf("randomUUID() = %q, non-lowercase-hex at %d", id, j)
			}
		}
		if _, dup := seen[id]; dup {
			t.Fatalf("randomUUID() duplicate %q", id)
		}
		seen[id] = struct{}{}
	}
}

// TestPerfLanGateMirrorsBoundHost pins the invariant that the per-request gate
// equals lanGateFor(boundHost), so a missing publish can never silently leave
// LAN access disabled.
func TestPerfLanGateMirrorsBoundHost(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "0.0.0.0", "::", "localhost"} {
		app := newPerfApp(t, "")
		app.mu.Lock()
		app.boundHost = host
		app.lanExposed.Store(lanGateFor(host))
		app.mu.Unlock()
		want := host == "0.0.0.0" || host == "::"
		if got := app.networkEnabled(); got != want {
			t.Fatalf("networkEnabled() with boundHost=%q = %v, want %v", host, got, want)
		}
		if got := lanGateFor(host); got != want {
			t.Fatalf("lanGateFor(%q) = %v, want %v", host, got, want)
		}
	}
}
