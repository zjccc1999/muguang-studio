package backend

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"testing"
)

// perf20RoundTrip normalises a Go value through encoding/json so canonical
// (map-based) builders and decoded HTTP responses compare as plain data.
func perf20RoundTrip(t *testing.T, v any) any {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	return out
}

func perf20GetJSON(t *testing.T, h *perfHarness, path string) map[string]any {
	t.Helper()
	code, rr := h.do(h.request(http.MethodGet, path, nil))
	if code != http.StatusOK {
		t.Fatalf("GET %s = %d body=%.300s", path, code, rr.Body.String())
	}
	body := rr.Body.Bytes()
	if rr.Header().Get("Content-Encoding") == "gzip" {
		zr, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			t.Fatalf("GET %s: gzip reader: %v", path, err)
		}
		body, err = io.ReadAll(zr)
		if err != nil {
			t.Fatalf("GET %s: gunzip: %v", path, err)
		}
	}
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("GET %s: decode: %v body=%.200s", path, err, rr.Body.String())
	}
	return out
}

func perf20WantEqual(t *testing.T, label string, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		g, _ := json.MarshalIndent(got, "", " ")
		w, _ := json.MarshalIndent(want, "", " ")
		if len(g) > 1800 {
			g = g[:1800]
		}
		if len(w) > 1800 {
			w = w[:1800]
		}
		t.Fatalf("%s mismatch\n got: %s\nwant: %s", label, g, w)
	}
}

// TestPerf20FastPathParity pins the typed fast-path list endpoints to the
// canonical mapXxx()-based builders: same rows, same order, same JSON values,
// including NULL columns, empty/invalid JSON text, HTML characters in JSON
// columns and empty tables.
func TestPerf20FastPathParity(t *testing.T) {
	h := newPerfHarness(t)
	app := h.app
	// Handler() runs mediaEnsureSchema lazily on first request; run it before
	// seeding so edge rows can populate expired_at.
	app.mediaEnsureSchema()
	ids := perfSeedProjects(t, app, h.uid, 2)
	pid := ids[0]
	epid := perf20ScalarID(t, app, "SELECT id FROM episodes WHERE project_id = ? ORDER BY id LIMIT 1", pid)
	shotID := perf20ScalarID(t, app, "SELECT id FROM shots WHERE episode_id = ? ORDER BY id LIMIT 1", epid)
	perfSeedAssets(t, app, 6)
	perf20SeedGenerations(t, app, h.uid, pid, epid, shotID, 7)
	perf20SeedImageGenerations(t, app, h.uid, 7)

	mustExec := func(query string, args ...any) {
		t.Helper()
		if _, err := app.execSQL(query, args...); err != nil {
			t.Fatalf("seed edge row: %v", err)
		}
	}

	// Project without owner so owner_id/owner_name take their NULL/'' branches.
	mustExec(`INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, cover_asset, status, owner_id, created_at, updated_at)
		VALUES ('无主项目 <归档>', '', '悬疑', '', '16:9', 'ember', '', 'archived', NULL, '2026-10-01T00:00:00.000Z', '2026-12-30T00:00:00.000Z')`)

	// Assets: full row, invalid tags, HTML tags, blank tags, zero width/duration.
	mustExec(`INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, mime, size, width, height, duration, tags_json, description, is_system, created_by, created_at, updated_at)
		VALUES (?, '林夏 · 角色定妆', 'image', 'character', 'uploads/a-full.png', 'thumbs/a-full.jpg', 'image/png', 204800, 1024, 768, 3.5, '[{"tag":"主角","weight":1}]', '雨夜天台定妆照', 1, ?, '2026-12-20T10:00:00.000Z', '2026-12-20T10:00:00.000Z')`, pid, h.uid)
	mustExec(`INSERT INTO assets (name, type, category, file_path, width, height, duration, tags_json, is_system, created_at, updated_at)
		VALUES ('坏标签素材', 'video', 'scene', 'uploads/a-invalid.mp4', NULL, NULL, NULL, 'not-json', 0, '2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z')`)
	mustExec(`INSERT INTO assets (name, type, category, file_path, tags_json, created_at, updated_at)
		VALUES ('HTML 标签素材', 'image', 'prop', 'uploads/a-html.png', '["<script>&"]', '2026-12-18T10:00:00.000Z', '2026-12-18T10:00:00.000Z')`)
	mustExec(`INSERT INTO assets (name, type, category, file_path, tags_json, created_at, updated_at)
		VALUES ('空标签素材', 'audio', 'voice', 'uploads/a-empty.wav', '', '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z')`)
	mustExec(`INSERT INTO assets (name, type, category, file_path, width, height, duration, tags_json, created_at, updated_at)
		VALUES ('零值素材', 'image', 'other', 'uploads/a-zero.png', 0, 0, 0, '  ', '2026-12-16T10:00:00.000Z', '2026-12-16T10:00:00.000Z')`)

	// Generations: a fully populated row with no project/shot/user, and one with
	// invalid/blank JSON columns that must fall back exactly like jsonValue().
	mustExec(`INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, negative_prompt, duration, resolution, ratio, references_json, voice, options_json, status, progress, stage, provider_task_id, remote_video_url, video_url, local_video_path, thumb_url, error_message, cost_estimate, actual_cost, currency, credits_charged, refunded, elapsed_ms, logs_json, created_at, started_at, completed_at, updated_at, expired_at)
		VALUES ('perf20-edge-full', NULL, NULL, NULL, NULL, NULL, '', '', '', '', '', 'text', '边缘 prompt <b>&</b>', '低饱和', 10, '720P', '16:9', '[{"name":"a<b","n":1}]', 'zh-CN', '{"k":"v","n":2}', 'succeeded', 100, '完成', 'task-42', 'https://remote.test/x.mp4', 'outputs/x.mp4', '/tmp/x.mp4', 'thumbs/x.jpg', 'boom & bust', 0.75, 0.5, '', 88, 1, 1234, 'null', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:01.000Z', '2026-11-01T00:00:09.000Z', '2026-11-01T00:00:09.000Z', '2026-12-01T00:00:00.000Z')`)
	mustExec(`INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, prompt, references_json, options_json, status, logs_json, created_at, updated_at)
		VALUES ('perf20-edge-invalid', ?, ?, ?, ?, '非法 JSON 列', 'not-json', '', 'failed', '   ', '2026-10-15T00:00:00.000Z', '2026-10-15T00:00:00.000Z')`, pid, epid, shotID, h.uid)

	// Image generations: full row with NULL channel/height, plus invalid JSON row.
	mustExec(`INSERT INTO image_generations (id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, quality, transparent, references_json, status, progress, stage, provider_task_id, image_url, thumb_url, width, height, error_message, cost_estimate, actual_cost, currency, credits_charged, refunded, elapsed_ms, logs_json, created_at, started_at, completed_at, updated_at, expired_at)
		VALUES ('perf20-edge-img-full', ?, NULL, '', '', '', '', '', '边缘出图 <b>&</b>', '2K', '16:9', '', 'hd', 1, '[{"name":"x","n":1}]', 'succeeded', 100, '完成', 'img-task-1', 'outputs/i.png', NULL, 512, NULL, NULL, 0.4, 0.25, '', 40, 1, 800, 'null', '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:01.000Z', '2026-11-02T00:00:05.000Z', '2026-11-02T00:00:05.000Z', '2026-12-02T00:00:00.000Z')`, h.uid)
	mustExec(`INSERT INTO image_generations (id, user_id, prompt, output_format, references_json, status, logs_json, currency, created_at, updated_at)
		VALUES ('perf20-edge-img-invalid', NULL, '非法 JSON 出图', 'webp', 'bad', 'failed', '', 'USD', '2026-10-16T00:00:00.000Z', '2026-10-16T00:00:00.000Z')`)

	// ---- GET /api/assets ----
	assetRows, err := app.queryRows("SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id ORDER BY a.is_system DESC, a.created_at DESC LIMIT 400")
	if err != nil {
		t.Fatalf("canonical assets: %v", err)
	}
	wantAssets := make([]map[string]any, 0, len(assetRows))
	for _, row := range assetRows {
		wantAssets = append(wantAssets, mapAsset(row))
	}
	countRows, err := app.queryRows("SELECT category, COUNT(*) AS n FROM assets GROUP BY category")
	if err != nil {
		t.Fatalf("canonical asset counts: %v", err)
	}
	wantCounts := map[string]any{}
	for _, row := range countRows {
		wantCounts[str(row, "category")] = rowInt(row, "n")
	}
	gotAssets := perf20GetJSON(t, h, "/api/assets")
	perf20WantEqual(t, "assets", gotAssets["assets"], perf20RoundTrip(t, wantAssets))
	perf20WantEqual(t, "asset counts", gotAssets["counts"], perf20RoundTrip(t, wantCounts))

	// ---- GET /api/projects ----
	projRows, err := app.queryRows(coreProjectRowsSQL("", "ORDER BY p.updated_at DESC, p.id DESC", false))
	if err != nil {
		t.Fatalf("canonical projects: %v", err)
	}
	wantProjects := make([]map[string]any, 0, len(projRows))
	for _, row := range projRows {
		wantProjects = append(wantProjects, mapProject(row))
	}
	gotProjects := perf20GetJSON(t, h, "/api/projects")
	perf20WantEqual(t, "projects", gotProjects["projects"], perf20RoundTrip(t, wantProjects))

	// ---- GET /api/generations (details + slim + filters) ----
	for _, tc := range []struct {
		name   string
		path   string
		filter mediaGenerationFilter
	}{
		{"generations details", "/api/generations?limit=60", mediaGenerationFilter{UserID: int(h.uid), Limit: 60, IncludeDetails: true}},
		{"generations slim", "/api/generations?limit=60&includeDetails=false", mediaGenerationFilter{UserID: int(h.uid), Limit: 60}},
		{"generations status", "/api/generations?limit=3&status=active", mediaGenerationFilter{UserID: int(h.uid), Limit: 3, Status: "active", IncludeDetails: true}},
		{"generations search", "/api/generations?limit=5&search=" + "%E5%BC%82%E5%B8%B8", mediaGenerationFilter{UserID: int(h.uid), Limit: 5, Search: "异常", IncludeDetails: true}},
		{"generations project", fmt.Sprintf("/api/generations?limit=200&projectId=%d", pid), mediaGenerationFilter{UserID: int(h.uid), Limit: 200, ProjectID: int(pid), IncludeDetails: true}},
	} {
		want, err := app.mediaListGenerations(tc.filter)
		if err != nil {
			t.Fatalf("%s canonical: %v", tc.name, err)
		}
		got := perf20GetJSON(t, h, tc.path)
		perf20WantEqual(t, tc.name, got["generations"], perf20RoundTrip(t, want))
	}

	// ---- GET /api/shots/{id}/generations ----
	wantShot, err := app.mediaListGenerations(mediaGenerationFilter{UserID: int(h.uid), ShotID: int(shotID), Limit: 40, IncludeDetails: true})
	if err != nil {
		t.Fatalf("canonical shot generations: %v", err)
	}
	gotShot := perf20GetJSON(t, h, fmt.Sprintf("/api/shots/%d/generations", shotID))
	perf20WantEqual(t, "shot generations", gotShot["generations"], perf20RoundTrip(t, wantShot))

	// ---- GET /api/image-generations (details + slim + filters) ----
	for _, tc := range []struct {
		name    string
		path    string
		status  string
		search  string
		limit   int
		details bool
	}{
		{"image generations details", "/api/image-generations?limit=80", "", "", 80, true},
		{"image generations slim", "/api/image-generations?limit=80&includeDetails=false", "", "", 80, false},
		{"image generations status", "/api/image-generations?limit=4&status=failed", "failed", "", 4, true},
		{"image generations search", "/api/image-generations?limit=6&search=" + "%E5%BC%82%E5%B8%B8", "", "异常", 6, true},
	} {
		want, err := app.mediaListImageGenerations(tc.status, tc.search, int(h.uid), tc.limit, tc.details)
		if err != nil {
			t.Fatalf("%s canonical: %v", tc.name, err)
		}
		got := perf20GetJSON(t, h, tc.path)
		perf20WantEqual(t, tc.name, got["generations"], perf20RoundTrip(t, want))
	}

	// ---- GET /api/dashboard (projects + recentGenerations slices) ----
	wantDashProjects, err := app.queryRows(coreProjectRowsSQL("", "ORDER BY p.updated_at DESC", true), 3)
	if err != nil {
		t.Fatalf("canonical dashboard projects: %v", err)
	}
	wantDP := make([]map[string]any, 0, len(wantDashProjects))
	for _, row := range wantDashProjects {
		wantDP = append(wantDP, mapProject(row))
	}
	wantRecent, err := app.coreListRecentGenerations(5)
	if err != nil {
		t.Fatalf("canonical dashboard recent: %v", err)
	}
	gotDash := perf20GetJSON(t, h, "/api/dashboard")
	perf20WantEqual(t, "dashboard projects", gotDash["projects"], perf20RoundTrip(t, wantDP))
	perf20WantEqual(t, "dashboard recentGenerations", gotDash["recentGenerations"], perf20RoundTrip(t, wantRecent))
}

// TestPerf20FastPathEmptyLists makes sure the typed fast path encodes empty
// result sets as [] (never null), matching make([]map[string]any, 0).
func TestPerf20FastPathEmptyLists(t *testing.T) {
	h := newPerfHarness(t)
	for _, tc := range []struct{ path, key string }{
		{"/api/assets", "assets"},
		{"/api/projects", "projects"},
		{"/api/generations", "generations"},
		{"/api/generations?includeDetails=false", "generations"},
		{"/api/image-generations", "generations"},
		{"/api/image-generations?includeDetails=false", "generations"},
	} {
		got := perf20GetJSON(t, h, tc.path)
		list, ok := got[tc.key].([]any)
		if !ok || len(list) != 0 {
			t.Fatalf("GET %s: %s = %#v, want empty array", tc.path, tc.key, got[tc.key])
		}
	}
}
