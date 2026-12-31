package backend

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"testing"
)

// perf20SeedGenerations inserts count video generations spread over the given
// shot/project so list, shot-history and dashboard routes run against real rows.
func perf20SeedGenerations(tb testing.TB, app *App, uid int64, projectID, episodeID, shotID int64, count int) {
	tb.Helper()
	statuses := []string{"succeeded", "succeeded", "failed", "queued", "canceled"}
	err := app.withTx(func(tx *sql.Tx) error {
		for i := 0; i < count; i++ {
			now := fmt.Sprintf("2026-12-%02dT%02d:%02d:00.000Z", 1+i%28, i%24, i%60)
			status := statuses[i%len(statuses)]
			refs := `[{"assetId":` + fmt.Sprint(i+1) + `,"name":"林夏 · 角色参考","mediaType":"image","category":"character","filePath":"uploads/ref.png","url":"uploads/ref.png","mime":"image/png","size":20480}]`
			options := `{"seed":12345,"cameraFixed":true,"watermark":false}`
			logs := `[{"at":"` + now + `","stage":"提交","message":"已提交到上游通道"},{"at":"` + now + `","stage":"完成","message":"生成成功，已保存到本地"}]`
			if _, err := tx.Exec(`INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, duration, resolution, ratio, references_json, options_json, status, progress, stage, video_url, thumb_url, cost_estimate, credits_charged, logs_json, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, '默认通道', 'seedance', 'seedance-2.0', 'seedance-2.0', 'Seedance 2.0', 'omniref', ?, 5, '1080P', '9:16', ?, ?, ?, ?, '完成', ?, ?, 1.25, 125, ?, ?, ?)`,
				fmt.Sprintf("perf20-gen-%05d", i), projectID, episodeID, shotID, uid,
				fmt.Sprintf("雨夜天台，林夏握着旧怀表回头，霓虹在积水里碎成一片红色 —— 镜头 %03d", i),
				refs, options, status, i%100, fmt.Sprintf("outputs/perf20-%05d.mp4", i), fmt.Sprintf("thumbs/perf20-%05d.jpg", i), logs, now, now); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		tb.Fatalf("seed generations: %v", err)
	}
}

func perf20SeedImageGenerations(tb testing.TB, app *App, uid int64, count int) {
	tb.Helper()
	statuses := []string{"succeeded", "succeeded", "failed", "queued"}
	err := app.withTx(func(tx *sql.Tx) error {
		for i := 0; i < count; i++ {
			now := fmt.Sprintf("2026-12-%02dT%02d:%02d:00.000Z", 1+i%28, i%24, i%60)
			refs := `[{"name":"南门街口","url":"uploads/street.png","mediaType":"image"}]`
			logs := `[{"at":"` + now + `","stage":"完成","message":"出图完成"}]`
			if _, err := tx.Exec(`INSERT INTO image_generations (id, user_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, references_json, status, progress, stage, image_url, thumb_url, width, height, cost_estimate, credits_charged, logs_json, created_at, updated_at)
				VALUES (?, ?, '默认通道', 'seedream', 'seedream-4', 'seedream-4', 'Seedream 4.0', ?, '1K', '1:1', 'png', ?, ?, ?, '完成', ?, ?, 1024, 1024, 0.3, 30, ?, ?, ?)`,
				fmt.Sprintf("perf20-img-%05d", i), uid,
				fmt.Sprintf("南门街口雨夜，霓虹倒影，电影感颗粒 —— 分镜 %03d", i),
				refs, statuses[i%len(statuses)], i%100, fmt.Sprintf("outputs/perf20-img-%05d.png", i), fmt.Sprintf("thumbs/perf20-img-%05d.jpg", i), logs, now, now); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		tb.Fatalf("seed image generations: %v", err)
	}
}

func perf20Run(b *testing.B, h *perfHarness, method, path string, want int) {
	b.Helper()
	req := h.request(method, path, nil)
	if code, rr := h.do(req); code != want {
		b.Fatalf("%s %s = %d body=%.400s", method, path, code, rr.Body.String())
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		code, rr := h.do(req)
		if code != want {
			b.Fatalf("%s %s = %d body=%.400s", method, path, code, rr.Body.String())
		}
		_, _ = io.Copy(io.Discard, rr.Body)
	}
}

// BenchmarkPerf20ProjectsList is the pass-2 view of GET /api/projects with 60
// projects (3 shots each) behind the real Handler().
func BenchmarkPerf20ProjectsList(b *testing.B) {
	h := newPerfHarness(b)
	perfSeedProjects(b, h.app, h.uid, 60)
	perf20Run(b, h, http.MethodGet, "/api/projects", http.StatusOK)
}

// BenchmarkPerf20AssetsList is the pass-2 view of GET /api/assets at 1000 rows.
func BenchmarkPerf20AssetsList(b *testing.B) {
	h := newPerfHarness(b)
	perfSeedAssets(b, h.app, 1000)
	perf20Run(b, h, http.MethodGet, "/api/assets", http.StatusOK)
}

// BenchmarkPerf20ProjectDetail covers GET /api/projects/{id} for a project with
// 6 episodes x 10 shots and 4 generations per shot.
func BenchmarkPerf20ProjectDetail(b *testing.B) {
	h := newPerfHarness(b)
	ids := perfSeedProjects(b, h.app, h.uid, 1)
	pid := ids[0]
	epid := perf20ScalarID(b, h.app, "SELECT id FROM episodes WHERE project_id = ? ORDER BY id LIMIT 1", pid)
	shotID := perf20ScalarID(b, h.app, "SELECT id FROM shots WHERE episode_id = ? ORDER BY id LIMIT 1", epid)
	err := h.app.withTx(func(tx *sql.Tx) error {
		now := nowISO()
		for e := 2; e <= 6; e++ {
			res, err := tx.Exec("INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, ?, ?, ?)", pid, e, fmt.Sprintf("第%d集 · 雨夜", e), now)
			if err != nil {
				return err
			}
			eid, _ := res.LastInsertId()
			for s := 1; s <= 10; s++ {
				if _, err := tx.Exec(`INSERT INTO shots (episode_id, code, title, prompt, mode, ratio, duration, resolution, sort_order, status, references_json, created_at, updated_at)
					VALUES (?, ?, ?, '雨夜天台，林夏握着旧怀表回头', 'omniref', '9:16', 5, '1080P', ?, 'ready', '[{"assetId":1,"name":"林夏"}]', ?, ?)`,
					eid, fmt.Sprintf("E%02d-F%03d", e, s), fmt.Sprintf("片段 %d-%d", e, s), s, now, now); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		b.Fatalf("seed detail project: %v", err)
	}
	perf20SeedGenerations(b, h.app, h.uid, pid, epid, shotID, 240)
	perf20Run(b, h, http.MethodGet, fmt.Sprintf("/api/projects/%d", pid), http.StatusOK)
}

// BenchmarkPerf20Dashboard covers GET /api/dashboard with 60 projects, 180
// shots, 240 generations and 240 image generations.
func BenchmarkPerf20Dashboard(b *testing.B) {
	h := newPerfHarness(b)
	ids := perfSeedProjects(b, h.app, h.uid, 60)
	epid := perf20ScalarID(b, h.app, "SELECT id FROM episodes WHERE project_id = ? ORDER BY id LIMIT 1", ids[0])
	shotID := perf20ScalarID(b, h.app, "SELECT id FROM shots WHERE episode_id = ? ORDER BY id LIMIT 1", epid)
	perf20SeedGenerations(b, h.app, h.uid, ids[0], epid, shotID, 240)
	perf20SeedImageGenerations(b, h.app, h.uid, 240)
	perf20Run(b, h, http.MethodGet, "/api/dashboard", http.StatusOK)
}

// BenchmarkPerf20GenerationsList covers GET /api/generations in both detail
// modes against 240 rows.
func BenchmarkPerf20GenerationsList(b *testing.B) {
	h := newPerfHarness(b)
	ids := perfSeedProjects(b, h.app, h.uid, 1)
	epid := perf20ScalarID(b, h.app, "SELECT id FROM episodes WHERE project_id = ? ORDER BY id LIMIT 1", ids[0])
	shotID := perf20ScalarID(b, h.app, "SELECT id FROM shots WHERE episode_id = ? ORDER BY id LIMIT 1", epid)
	perf20SeedGenerations(b, h.app, h.uid, ids[0], epid, shotID, 240)
	for _, tc := range []struct{ name, path string }{
		{"details", "/api/generations?limit=60"},
		{"slim", "/api/generations?limit=60&includeDetails=false"},
	} {
		b.Run(tc.name, func(b *testing.B) { perf20Run(b, h, http.MethodGet, tc.path, http.StatusOK) })
	}
}

// BenchmarkPerf20ImageGenerationsList covers GET /api/image-generations against
// 240 rows.
func BenchmarkPerf20ImageGenerationsList(b *testing.B) {
	h := newPerfHarness(b)
	perf20SeedImageGenerations(b, h.app, h.uid, 240)
	perf20Run(b, h, http.MethodGet, "/api/image-generations?limit=80", http.StatusOK)
}

// BenchmarkPerf20ShotGenerations covers GET /api/shots/{id}/generations with 40
// generations on one shot.
func BenchmarkPerf20ShotGenerations(b *testing.B) {
	h := newPerfHarness(b)
	ids := perfSeedProjects(b, h.app, h.uid, 1)
	epid := perf20ScalarID(b, h.app, "SELECT id FROM episodes WHERE project_id = ? ORDER BY id LIMIT 1", ids[0])
	shotID := perf20ScalarID(b, h.app, "SELECT id FROM shots WHERE episode_id = ? ORDER BY id LIMIT 1", epid)
	perf20SeedGenerations(b, h.app, h.uid, ids[0], epid, shotID, 40)
	perf20Run(b, h, http.MethodGet, fmt.Sprintf("/api/shots/%d/generations", shotID), http.StatusOK)
}

// BenchmarkPerf20AuthMe covers the light authenticated route GET /api/auth/me.
func BenchmarkPerf20AuthMe(b *testing.B) {
	h := newPerfHarness(b)
	perf20Run(b, h, http.MethodGet, "/api/auth/me", http.StatusOK)
}

// BenchmarkPerf20Channels covers GET /api/channels with 3 channels seeded.
func BenchmarkPerf20Channels(b *testing.B) {
	h := newPerfHarness(b)
	for i := 0; i < 3; i++ {
		if _, err := h.app.execSQL(`INSERT INTO channels (name, provider, base_url, api_key_enc, models_json, enabled, is_default, priority, created_at, updated_at) VALUES (?, 'seedance', 'https://api.example.test', '', '[{"id":"seedance-2.0","name":"Seedance 2.0","kind":"video"}]', 1, ?, ?, ?, ?)`,
			fmt.Sprintf("通道 %d", i+1), i == 0, i, nowISO(), nowISO()); err != nil {
			b.Fatalf("seed channel: %v", err)
		}
	}
	perf20Run(b, h, http.MethodGet, "/api/channels", http.StatusOK)
}

// perf20ScalarID returns the first column of a single-row lookup.
func perf20ScalarID(tb testing.TB, app *App, query string, args ...any) int64 {
	tb.Helper()
	row, ok, err := app.queryRow(query, args...)
	if err != nil || !ok {
		tb.Fatalf("scalar lookup %q: ok=%v err=%v", query, ok, err)
	}
	return rowInt(row, "id")
}

// perf20Decode decodes JSON preserving numbers as json.Number so parity tests
// compare exact numeric text.
func perf20Decode(t *testing.T, raw []byte) any {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var out any
	if err := dec.Decode(&out); err != nil {
		t.Fatalf("decode: %v raw=%.300s", err, raw)
	}
	return out
}