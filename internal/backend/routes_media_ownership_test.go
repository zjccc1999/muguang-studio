package backend

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func mediaOwnershipGet(t *testing.T, url, token string) (int, []byte, map[string]any) {
	t.Helper()
	status, body := auditDoJSON(t, http.MethodGet, url, token, nil)
	var decoded map[string]any
	if len(body) > 0 && json.Unmarshal(body, &decoded) != nil {
		decoded = nil
	}
	return status, body, decoded
}

func mediaOwnershipIDs(t *testing.T, payload map[string]any, key string) []string {
	t.Helper()
	items, ok := payload[key].([]any)
	if !ok {
		t.Fatalf("response missing %q array: %#v", key, payload)
	}
	ids := make([]string, 0, len(items))
	for _, item := range items {
		m, ok := item.(map[string]any)
		if !ok {
			t.Fatalf("unexpected %q item: %#v", key, item)
		}
		ids = append(ids, fmt.Sprint(m["id"]))
	}
	return ids
}

// TestMediaGenerationOwnershipIsolation pins the P0 cross-user read fix:
// creators only list and read their own video/image/skill-run records, while
// admins retain full read access (including ?userId= filtering).
func TestMediaGenerationOwnershipIsolation(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	userA := auditInsertUser(t, app, "9811", "media-owner-a@example.test", "creator")
	tokA := boundsToken(t, app, userA, "media-owner-a@example.test", "creator")
	userB := auditInsertUser(t, app, "9812", "media-owner-b@example.test", "creator")
	tokB := boundsToken(t, app, userB, "media-owner-b@example.test", "creator")
	adminID := auditInsertUser(t, app, "9813", "media-admin@example.test", "admin")
	tokAdmin := boundsToken(t, app, adminID, "media-admin@example.test", "admin")

	const (
		secretA      = "PRIVATE-PROMPT-A-7731"
		secretB      = "PRIVATE-PROMPT-B-7732"
		imageSecretA = "PRIVATE-IMAGE-A-8841"
		imageSecretB = "PRIVATE-IMAGE-B-8842"
		runSecretA   = "SECRET-RUN-OUTPUT-A-9951"
		runSecretB   = "SECRET-RUN-OUTPUT-B-9952"
	)
	now := nowISO()

	res, err := app.execSQL(`INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, cover_asset, status, owner_id, created_at, updated_at)
		VALUES ('A private project', '', '剧情', '', '9:16', 'midnight', '', 'in_progress', ?, ?, ?)`, userA, now, now)
	if err != nil {
		t.Fatalf("insert project: %v", err)
	}
	projectID, _ := res.LastInsertId()
	epRes, err := app.execSQL(`INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, 1, '第一集', ?)`, projectID, now)
	if err != nil {
		t.Fatalf("insert episode: %v", err)
	}
	episodeID, _ := epRes.LastInsertId()
	shotRes, err := app.execSQL(`INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
		VALUES (?, 'E01-F001', '片段', 'omniref', '9:16', 5, '720P', 1, 'draft', ?, ?)`, episodeID, now, now)
	if err != nil {
		t.Fatalf("insert shot: %v", err)
	}
	shotID, _ := shotRes.LastInsertId()

	genA := "gen_media_owner_a_" + randomHex(4)
	genB := "gen_media_owner_b_" + randomHex(4)
	for _, g := range []struct {
		id     string
		userID int64
		prompt string
		video  string
	}{
		{genA, userA, secretA, "https://cdn.example.test/a.mp4"},
		{genB, userB, secretB, "https://cdn.example.test/b.mp4"},
	} {
		if _, err := app.execSQL(`INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, duration, resolution, ratio, status, video_url, credits_charged, logs_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, 'audit', 'demo', 'm', 'm', 'M', 'text', ?, 5, '720P', '9:16', 'succeeded', ?, 0, '[]', ?, ?)`,
			g.id, projectID, episodeID, shotID, g.userID, g.prompt, g.video, now, now); err != nil {
			t.Fatalf("insert generation %s: %v", g.id, err)
		}
	}

	imgA := "img_media_owner_a_" + randomHex(4)
	imgB := "img_media_owner_b_" + randomHex(4)
	for _, g := range []struct {
		id     string
		userID int64
		prompt string
		image  string
	}{
		{imgA, userA, imageSecretA, "https://cdn.example.test/a.png"},
		{imgB, userB, imageSecretB, "https://cdn.example.test/b.png"},
	} {
		if _, err := app.execSQL(`INSERT INTO image_generations (id, user_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, status, image_url, credits_charged, logs_json, created_at, updated_at)
			VALUES (?, ?, 'audit', 'demo', 'm', 'm', 'M', ?, '1K', '1:1', 'png', 'succeeded', ?, 0, '[]', ?, ?)`,
			g.id, g.userID, g.prompt, g.image, now, now); err != nil {
			t.Fatalf("insert image generation %s: %v", g.id, err)
		}
	}

	runA := "run_media_owner_a_" + randomHex(4)
	runB := "run_media_owner_b_" + randomHex(4)
	for _, r := range []struct {
		id       string
		userID   int64
		output   string
		snapshot string
	}{
		{runA, userA, runSecretA, "SNAP-A-" + runSecretA},
		{runB, userB, runSecretB, "SNAP-B-" + runSecretB},
	} {
		if _, err := app.execSQL(`INSERT INTO script_runs (id, project_id, user_id, skill_key, title, instruction, script_snapshot, options_json, llm_model, status, stage, output, error_message, finish_reason, logs_json, created_at, updated_at)
			VALUES (?, ?, ?, 'storyboard', 'audit run', '', ?, '{}', '', 'succeeded', '完成', ?, '', '', '[]', ?, ?)`,
			r.id, projectID, r.userID, r.snapshot, r.output, now, now); err != nil {
			t.Fatalf("insert script run %s: %v", r.id, err)
		}
	}

	assertNoSecret := func(label string, body []byte, secrets ...string) {
		t.Helper()
		for _, secret := range secrets {
			if strings.Contains(string(body), secret) {
				t.Errorf("%s leaked %q", label, secret)
			}
		}
	}
	assertStatus := func(label string, got, want int) {
		t.Helper()
		if got != want {
			t.Errorf("%s status = %d, want %d", label, got, want)
		}
	}

	// ---- video generation list ----
	status, body, payload := mediaOwnershipGet(t, ts.URL+"/api/generations?limit=200&includeDetails=true", tokB)
	assertStatus("B list generations", status, http.StatusOK)
	assertNoSecret("B list generations", body, secretA, imageSecretA)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 1 || ids[0] != genB {
		t.Errorf("B list generations ids = %v, want [%s]", ids, genB)
	}

	status, body, payload = mediaOwnershipGet(t, fmt.Sprintf("%s/api/generations?limit=200&includeDetails=true&userId=%d", ts.URL, userA), tokB)
	assertStatus("B list generations with userId=A", status, http.StatusOK)
	assertNoSecret("B list generations with userId=A", body, secretA)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 1 || ids[0] != genB {
		t.Errorf("B list generations userId=A ids = %v, want [%s]", ids, genB)
	}

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/generations/"+genA, tokB)
	assertStatus("B detail A generation", status, http.StatusNotFound)
	assertNoSecret("B detail A generation", body, secretA, "https://cdn.example.test/a.mp4")

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/generations/"+genB, tokB)
	assertStatus("B detail own generation", status, http.StatusOK)
	if !strings.Contains(string(body), secretB) {
		t.Errorf("B detail own generation missing own prompt")
	}

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/generations/"+genA, tokA)
	assertStatus("A detail own generation", status, http.StatusOK)
	if !strings.Contains(string(body), secretA) {
		t.Errorf("A detail own generation missing own prompt")
	}

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/generations/"+genA, tokAdmin)
	assertStatus("admin detail A generation", status, http.StatusOK)
	if !strings.Contains(string(body), secretA) {
		t.Errorf("admin detail A generation missing prompt")
	}

	status, _, payload = mediaOwnershipGet(t, fmt.Sprintf("%s/api/generations?limit=200&userId=%d", ts.URL, userA), tokAdmin)
	assertStatus("admin list userId=A", status, http.StatusOK)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 1 || ids[0] != genA {
		t.Errorf("admin list userId=A ids = %v, want [%s]", ids, genA)
	}

	status, _, payload = mediaOwnershipGet(t, ts.URL+"/api/generations?limit=200", tokAdmin)
	assertStatus("admin list all generations", status, http.StatusOK)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 2 {
		t.Errorf("admin list all generations ids = %v, want both records", ids)
	}

	// ---- image generation list / detail ----
	status, body, payload = mediaOwnershipGet(t, ts.URL+"/api/image-generations?limit=200&includeDetails=true", tokB)
	assertStatus("B list image generations", status, http.StatusOK)
	assertNoSecret("B list image generations", body, imageSecretA)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 1 || ids[0] != imgB {
		t.Errorf("B list image generations ids = %v, want [%s]", ids, imgB)
	}

	status, body, payload = mediaOwnershipGet(t, fmt.Sprintf("%s/api/image-generations?limit=200&includeDetails=true&userId=%d", ts.URL, userA), tokB)
	assertStatus("B list image generations with userId=A", status, http.StatusOK)
	assertNoSecret("B list image generations with userId=A", body, imageSecretA)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 1 || ids[0] != imgB {
		t.Errorf("B list image generations userId=A ids = %v, want [%s]", ids, imgB)
	}

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/image-generations/"+imgA, tokB)
	assertStatus("B detail A image generation", status, http.StatusNotFound)
	assertNoSecret("B detail A image generation", body, imageSecretA, "https://cdn.example.test/a.png")

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/image-generations/"+imgA, tokA)
	assertStatus("A detail own image generation", status, http.StatusOK)
	if !strings.Contains(string(body), imageSecretA) {
		t.Errorf("A detail own image generation missing prompt")
	}

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/image-generations/"+imgA, tokAdmin)
	assertStatus("admin detail A image generation", status, http.StatusOK)
	if !strings.Contains(string(body), imageSecretA) {
		t.Errorf("admin detail A image generation missing prompt")
	}

	status, _, payload = mediaOwnershipGet(t, fmt.Sprintf("%s/api/image-generations?limit=200&userId=%d", ts.URL, userA), tokAdmin)
	assertStatus("admin list image userId=A", status, http.StatusOK)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 1 || ids[0] != imgA {
		t.Errorf("admin list image userId=A ids = %v, want [%s]", ids, imgA)
	}

	// ---- shot generations (same leak pattern) ----
	status, body, payload = mediaOwnershipGet(t, fmt.Sprintf("%s/api/shots/%d/generations", ts.URL, shotID), tokB)
	assertStatus("B list shot generations", status, http.StatusOK)
	assertNoSecret("B list shot generations", body, secretA)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 1 || ids[0] != genB {
		t.Errorf("B list shot generations ids = %v, want [%s]", ids, genB)
	}
	status, _, payload = mediaOwnershipGet(t, fmt.Sprintf("%s/api/shots/%d/generations", ts.URL, shotID), tokAdmin)
	assertStatus("admin list shot generations", status, http.StatusOK)
	if ids := mediaOwnershipIDs(t, payload, "generations"); len(ids) != 2 {
		t.Errorf("admin list shot generations ids = %v, want both records", ids)
	}

	// ---- skill runs (same leak pattern) ----
	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/skill-runs/"+runA, tokB)
	assertStatus("B detail A skill run", status, http.StatusNotFound)
	assertNoSecret("B detail A skill run", body, runSecretA, "SNAP-A-"+runSecretA)

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/skill-runs/"+runA, tokA)
	assertStatus("A detail own skill run", status, http.StatusOK)
	if !strings.Contains(string(body), runSecretA) {
		t.Errorf("A detail own skill run missing output")
	}

	status, body, _ = mediaOwnershipGet(t, ts.URL+"/api/skill-runs/"+runA, tokAdmin)
	assertStatus("admin detail A skill run", status, http.StatusOK)
	if !strings.Contains(string(body), runSecretA) {
		t.Errorf("admin detail A skill run missing output")
	}

	status, body, payload = mediaOwnershipGet(t, fmt.Sprintf("%s/api/projects/%d/skill-runs", ts.URL, projectID), tokB)
	assertStatus("B list project skill runs", status, http.StatusOK)
	assertNoSecret("B list project skill runs", body, runSecretA, "SNAP-A-"+runSecretA)
	if ids := mediaOwnershipIDs(t, payload, "runs"); len(ids) != 1 || ids[0] != runB {
		t.Errorf("B list project skill runs ids = %v, want [%s]", ids, runB)
	}

	status, _, payload = mediaOwnershipGet(t, fmt.Sprintf("%s/api/projects/%d/skill-runs", ts.URL, projectID), tokAdmin)
	assertStatus("admin list project skill runs", status, http.StatusOK)
	if ids := mediaOwnershipIDs(t, payload, "runs"); len(ids) != 2 {
		t.Errorf("admin list project skill runs ids = %v, want both records", ids)
	}
}
