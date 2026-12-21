package backend

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type gsDeleteFixture struct {
	actorToken     string
	actorID        int64
	targetUserID   int64
	projectID      int64
	episode1ID     int64
	episode2ID     int64
	shot1ID        int64
	shot2ID        int64
	shot3ID        int64
	assetID        int64
	templateID     int64
	skillID        int64
	channel1ID     int64
	channel2ID     int64
	llm1ID         int64
	llm2ID         int64
	genID          string
	imageGenID     string
	skillRunID     string
	adminKeyID     string
	adminKeyToken  string
	targetKeyID    string
	assetFile      string
	assetThumb     string
	genVideoFile   string
	genThumbFile   string
	imageFile      string
	imageThumbFile string
}

func gsInsertID(t *testing.T, app *App, query string, args ...any) int64 {
	t.Helper()
	res, err := app.execSQL(query, args...)
	if err != nil {
		t.Fatalf("insert fixture row: %v", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("fixture LastInsertId: %v", err)
	}
	return id
}

func gsWriteFixtureFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir fixture file: %v", err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatalf("write fixture file: %v", err)
	}
}

func gsSeedDeleteFixture(t *testing.T, app *App) gsDeleteFixture {
	t.Helper()
	var fx gsDeleteFixture
	now := nowISO()

	fx.actorID = auditInsertUser(t, app, "8801", "gs-delete-admin@example.test", "admin")
	fx.actorToken = boundsToken(t, app, fx.actorID, "gs-delete-admin@example.test", "admin")
	fx.targetUserID = auditInsertUser(t, app, "8802", "gs-delete-creator@example.test", "creator")

	// E1 has two shots; E2 has one. Every delete guard starts with a valid minimum.
	fx.projectID = gsInsertID(t, app, `INSERT INTO projects (title, status, owner_id, created_at, updated_at) VALUES (?, 'in_progress', ?, ?, ?)`,
		"GS Delete Project", fx.actorID, now, now)
	fx.episode1ID = gsInsertID(t, app, `INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, 1, 'E1', ?)`, fx.projectID, now)
	fx.episode2ID = gsInsertID(t, app, `INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, 2, 'E2', ?)`, fx.projectID, now)
	fx.shot1ID = gsInsertID(t, app, `INSERT INTO shots (episode_id, code, title, sort_order, created_at, updated_at) VALUES (?, 'E01-F001', 'S1', 1, ?, ?)`, fx.episode1ID, now, now)
	fx.shot2ID = gsInsertID(t, app, `INSERT INTO shots (episode_id, code, title, sort_order, created_at, updated_at) VALUES (?, 'E01-F002', 'S2', 2, ?, ?)`, fx.episode1ID, now, now)
	fx.shot3ID = gsInsertID(t, app, `INSERT INTO shots (episode_id, code, title, sort_order, created_at, updated_at) VALUES (?, 'E02-F001', 'S3', 1, ?, ?)`, fx.episode2ID, now, now)

	fx.assetFile = filepath.Join(app.StorageDir, "uploads", "gs-delete-asset.png")
	fx.assetThumb = filepath.Join(app.StorageDir, "thumbs", "gs-delete-asset.jpg")
	gsWriteFixtureFile(t, fx.assetFile, "asset")
	gsWriteFixtureFile(t, fx.assetThumb, "asset-thumb")
	fx.assetID = gsInsertID(t, app, `INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, created_by, created_at, updated_at)
		VALUES (?, 'gs-asset', 'image', 'other', '/media/uploads/gs-delete-asset.png', '/media/thumbs/gs-delete-asset.jpg', ?, ?, ?)`,
		fx.projectID, fx.actorID, now, now)

	fx.genID = "gs_gen_delete"
	fx.genVideoFile = filepath.Join(app.StorageDir, "outputs", fx.genID+".mp4")
	fx.genThumbFile = filepath.Join(app.StorageDir, "thumbs", fx.genID+".jpg")
	gsWriteFixtureFile(t, fx.genVideoFile, "video")
	gsWriteFixtureFile(t, fx.genThumbFile, "video-thumb")
	if _, err := app.execSQL(`INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, status, local_video_path, video_url, thumb_url, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, 'succeeded', ?, '/media/outputs/gs_gen_delete.mp4', '/media/thumbs/gs_gen_delete.jpg', ?, ?)`,
		fx.genID, fx.projectID, fx.episode1ID, fx.shot1ID, fx.targetUserID, "outputs/"+fx.genID+".mp4", now, now); err != nil {
		t.Fatalf("insert generation fixture: %v", err)
	}

	fx.imageGenID = "gs_img_delete"
	fx.imageFile = filepath.Join(app.StorageDir, "outputs", fx.imageGenID+".png")
	fx.imageThumbFile = filepath.Join(app.StorageDir, "thumbs", "img_"+fx.imageGenID+".jpg")
	gsWriteFixtureFile(t, fx.imageFile, "image")
	gsWriteFixtureFile(t, fx.imageThumbFile, "image-thumb")
	if _, err := app.execSQL(`INSERT INTO image_generations (id, user_id, status, local_image_path, image_url, thumb_url, created_at, updated_at)
		VALUES (?, ?, 'succeeded', ?, '/media/outputs/gs_img_delete.png', '/media/thumbs/img_gs_img_delete.jpg', ?, ?)`,
		fx.imageGenID, fx.targetUserID, "outputs/"+fx.imageGenID+".png", now, now); err != nil {
		t.Fatalf("insert image generation fixture: %v", err)
	}

	fx.skillRunID = "gs_run_delete"
	if _, err := app.execSQL(`INSERT INTO script_runs (id, project_id, user_id, skill_key, status, created_at, updated_at)
		VALUES (?, ?, ?, 'gs-skill', 'succeeded', ?, ?)`, fx.skillRunID, fx.projectID, fx.targetUserID, now, now); err != nil {
		t.Fatalf("insert script run fixture: %v", err)
	}

	fx.channel1ID = gsInsertID(t, app, `INSERT INTO channels (name, provider, models_json, enabled, is_default, priority, created_at, updated_at)
		VALUES ('GS Channel 1', 'demo', '[{"id":"m"}]', 1, 1, 1, ?, ?)`, now, now)
	fx.channel2ID = gsInsertID(t, app, `INSERT INTO channels (name, provider, models_json, enabled, is_default, priority, created_at, updated_at)
		VALUES ('GS Channel 2', 'demo', '[{"id":"m"}]', 1, 0, 2, ?, ?)`, now, now)
	if err := app.setSetting("default_channel_id", fmt.Sprintf("%d", fx.channel1ID)); err != nil {
		t.Fatalf("seed default channel setting: %v", err)
	}

	fx.llm1ID = gsInsertID(t, app, `INSERT INTO llm_channels (name, protocol, base_url, models_json, default_model, enabled, is_default, created_at, updated_at)
		VALUES ('GS LLM 1', 'openai', 'https://llm1.invalid/v1', '[{"id":"m"}]', 'm', 1, 1, ?, ?)`, now, now)
	fx.llm2ID = gsInsertID(t, app, `INSERT INTO llm_channels (name, protocol, base_url, models_json, default_model, enabled, is_default, created_at, updated_at)
		VALUES ('GS LLM 2', 'openai', 'https://llm2.invalid/v1', '[{"id":"m"}]', 'm', 1, 0, ?, ?)`, now, now)

	fx.templateID = gsInsertID(t, app, `INSERT INTO prompt_templates (title, content, created_at, updated_at) VALUES ('GS Template', 'template content 123', ?, ?)`, now, now)
	fx.skillID = gsInsertID(t, app, `INSERT INTO skills (key, name, content, builtin, enabled, created_at, updated_at) VALUES ('gs_skill', 'GS Skill', 'custom skill content 123456', 0, 1, ?, ?)`, now, now)

	fx.adminKeyID = "ak_gs_admin_delete"
	fx.adminKeyToken = "mgk_gs_admin_delete_token"
	auditInsertAgentKey(t, app, fx.adminKeyID, fx.actorID, fx.adminKeyToken, "")
	if _, err := app.execSQL("UPDATE agent_keys SET scopes_json = ? WHERE id = ?", `["read","write","generate"]`, fx.adminKeyID); err != nil {
		t.Fatalf("grant admin fixture key all scopes: %v", err)
	}
	fx.targetKeyID = "ak_gs_target_delete"
	auditInsertAgentKey(t, app, fx.targetKeyID, fx.targetUserID, "mgk_gs_target_delete_token", "")
	return fx
}

func gsRowCount(t *testing.T, app *App, table, column string, id any) int {
	t.Helper()
	row, _, err := app.queryRow("SELECT COUNT(*) AS n FROM "+table+" WHERE "+column+" = ?", id)
	if err != nil {
		t.Fatalf("count %s.%s: %v", table, column, err)
	}
	return int(rowInt(row, "n"))
}

func gsAssertFileState(t *testing.T, path string, wantExists bool) {
	t.Helper()
	_, err := os.Stat(path)
	exists := err == nil
	if wantExists && !exists {
		t.Fatalf("expected file to survive: %s (%v)", path, err)
	}
	if !wantExists && exists {
		t.Fatalf("expected file to be removed: %s", path)
	}
}

func gsDecodeError(t *testing.T, body []byte) string {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("decode error JSON %q: %v", string(body), err)
	}
	msg, _ := payload["error"].(string)
	return msg
}

func TestAdminOnlyDeleteCreatorForbiddenNoSideEffects(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	fx := gsSeedDeleteFixture(t, app)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	creatorToken := boundsToken(t, app, fx.targetUserID, "gs-delete-creator@example.test", "creator")

	cases := []struct {
		name      string
		path      string
		table     string
		id        any
		files     []string
		agentOnly bool
	}{
		{name: "project", path: fmt.Sprintf("/api/projects/%d", fx.projectID), table: "projects", id: fx.projectID},
		{name: "episode", path: fmt.Sprintf("/api/episodes/%d", fx.episode1ID), table: "episodes", id: fx.episode1ID},
		{name: "shot", path: fmt.Sprintf("/api/shots/%d", fx.shot1ID), table: "shots", id: fx.shot1ID},
		{name: "asset", path: fmt.Sprintf("/api/assets/%d", fx.assetID), table: "assets", id: fx.assetID, files: []string{fx.assetFile, fx.assetThumb}},
		{name: "generation", path: fmt.Sprintf("/api/generations/%s", fx.genID), table: "generations", id: fx.genID, files: []string{fx.genVideoFile, fx.genThumbFile}},
		{name: "image_generation", path: fmt.Sprintf("/api/image-generations/%s", fx.imageGenID), table: "image_generations", id: fx.imageGenID, files: []string{fx.imageFile, fx.imageThumbFile}},
		{name: "skill_run", path: fmt.Sprintf("/api/skill-runs/%s", fx.skillRunID), table: "script_runs", id: fx.skillRunID},
		{name: "admin_channel", path: fmt.Sprintf("/api/admin/channels/%d", fx.channel1ID), table: "channels", id: fx.channel1ID},
		{name: "admin_template", path: fmt.Sprintf("/api/admin/prompt-templates/%d", fx.templateID), table: "prompt_templates", id: fx.templateID},
		{name: "admin_user", path: fmt.Sprintf("/api/admin/users/%d", fx.targetUserID), table: "users", id: fx.targetUserID},
		{name: "admin_llm_channel", path: fmt.Sprintf("/api/admin/llm-channels/%d", fx.llm1ID), table: "llm_channels", id: fx.llm1ID},
		{name: "admin_skill", path: fmt.Sprintf("/api/admin/skills/%d", fx.skillID), table: "skills", id: fx.skillID},
		{name: "admin_agent_key", path: fmt.Sprintf("/api/admin/agent-keys/%s", fx.targetKeyID), table: "agent_keys", id: fx.targetKeyID, agentOnly: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, attempt := range []struct {
				name       string
				token      string
				wantStatus int
			}{
				{name: "anonymous", token: "", wantStatus: http.StatusUnauthorized},
				{name: "creator", token: creatorToken, wantStatus: http.StatusForbidden},
			} {
				status, body, header := boundsRequest(t, http.MethodDelete, ts.URL+tc.path, attempt.token, nil)
				if status != attempt.wantStatus {
					t.Fatalf("%s DELETE %s status=%d body=%q, want %d", attempt.name, tc.path, status, string(body), attempt.wantStatus)
				}
				if attempt.wantStatus == http.StatusForbidden {
					if ct := header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
						t.Fatalf("403 Content-Type=%q, want application/json", ct)
					}
					if got := gsDecodeError(t, body); got != "需要管理员权限" {
						t.Fatalf("403 error=%q, want 需要管理员权限", got)
					}
				}
			}

			// Admin-owned agent key with all scopes is still not an admin.
			status, body, _ := boundsRequest(t, http.MethodDelete, ts.URL+"/api/agent/v1"+tc.path, fx.adminKeyToken, nil)
			if status != http.StatusForbidden {
				t.Fatalf("agent DELETE %s status=%d body=%q, want 403", tc.path, status, string(body))
			}
			var agentErr map[string]any
			if err := json.Unmarshal(body, &agentErr); err != nil {
				t.Fatalf("decode agent error %q: %v", string(body), err)
			}
			if agentErr["code"] != "agent_route_forbidden" {
				t.Fatalf("agent error code=%v, want agent_route_forbidden (body=%q)", agentErr["code"], string(body))
			}

			// Raw agent token on the regular API is never a valid JWT session.
			status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+tc.path, fx.adminKeyToken, nil)
			if status != http.StatusUnauthorized {
				t.Fatalf("raw agent token DELETE %s status=%d body=%q, want 401", tc.path, status, string(body))
			}

			if gsRowCount(t, app, tc.table, "id", tc.id) != 1 {
				t.Fatalf("non-admin delete changed row in %s id=%v", tc.table, tc.id)
			}
			if tc.agentOnly {
				row, _, _ := app.queryRow("SELECT revoked_at FROM agent_keys WHERE id = ?", tc.id)
				if row["revoked_at"] != nil {
					t.Fatalf("agent key was revoked by non-admin: %v", row["revoked_at"])
				}
			}
			for _, file := range tc.files {
				gsAssertFileState(t, file, true)
			}
		})
	}
}

func TestAdminDeleteSuccessAndCascades(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")

	cases := []struct {
		name  string
		path  func(gsDeleteFixture) string
		table string
		id    func(gsDeleteFixture) any
		files func(gsDeleteFixture) []string
		check func(t *testing.T, app *App, fx gsDeleteFixture, baseURL string)
	}{
		{
			name: "project", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/projects/%d", fx.projectID) },
			table: "projects", id: func(fx gsDeleteFixture) any { return fx.projectID },
			check: func(t *testing.T, app *App, fx gsDeleteFixture, baseURL string) {
				if gsRowCount(t, app, "episodes", "project_id", fx.projectID) != 0 || gsRowCount(t, app, "shots", "episode_id", fx.episode1ID) != 0 || gsRowCount(t, app, "shots", "episode_id", fx.episode2ID) != 0 {
					t.Fatal("project delete did not cascade episodes/shots")
				}
			},
		},
		{
			name: "episode", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/episodes/%d", fx.episode2ID) },
			table: "episodes", id: func(fx gsDeleteFixture) any { return fx.episode2ID },
			check: func(t *testing.T, app *App, fx gsDeleteFixture, baseURL string) {
				if gsRowCount(t, app, "shots", "episode_id", fx.episode2ID) != 0 || gsRowCount(t, app, "episodes", "id", fx.episode1ID) != 1 {
					t.Fatal("episode delete cascade or isolation failed")
				}
				status, body, _ := boundsRequest(t, http.MethodDelete, baseURL+fmt.Sprintf("/api/episodes/%d", fx.episode1ID), fx.actorToken, nil)
				if status != http.StatusBadRequest {
					t.Fatalf("deleting last episode status=%d body=%q, want 400", status, string(body))
				}
				if gsRowCount(t, app, "episodes", "id", fx.episode1ID) != 1 {
					t.Fatal("last episode was deleted")
				}
			},
		},
		{
			name: "shot", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/shots/%d", fx.shot1ID) },
			table: "shots", id: func(fx gsDeleteFixture) any { return fx.shot1ID },
			check: func(t *testing.T, app *App, fx gsDeleteFixture, baseURL string) {
				if gsRowCount(t, app, "shots", "id", fx.shot2ID) != 1 {
					t.Fatal("shot delete touched sibling")
				}
				status, body, _ := boundsRequest(t, http.MethodDelete, baseURL+fmt.Sprintf("/api/shots/%d", fx.shot2ID), fx.actorToken, nil)
				if status != http.StatusOK {
					t.Fatalf("deleting last shot status=%d body=%q, want 200 (episodes may be empty)", status, string(body))
				}
				if gsRowCount(t, app, "shots", "id", fx.shot2ID) != 0 {
					t.Fatal("last shot was not deleted")
				}
				if gsRowCount(t, app, "episodes", "id", fx.episode1ID) != 1 {
					t.Fatal("deleting the last shot must keep its episode")
				}
			},
		},
		{
			name: "asset", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/assets/%d", fx.assetID) },
			table: "assets", id: func(fx gsDeleteFixture) any { return fx.assetID },
			files: func(fx gsDeleteFixture) []string { return []string{fx.assetFile, fx.assetThumb} },
		},
		{
			name: "generation", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/generations/%s", fx.genID) },
			table: "generations", id: func(fx gsDeleteFixture) any { return fx.genID },
			files: func(fx gsDeleteFixture) []string { return []string{fx.genVideoFile, fx.genThumbFile} },
		},
		{
			name: "image_generation", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/image-generations/%s", fx.imageGenID) },
			table: "image_generations", id: func(fx gsDeleteFixture) any { return fx.imageGenID },
			files: func(fx gsDeleteFixture) []string { return []string{fx.imageFile, fx.imageThumbFile} },
		},
		{
			name: "skill_run", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/skill-runs/%s", fx.skillRunID) },
			table: "script_runs", id: func(fx gsDeleteFixture) any { return fx.skillRunID },
		},
		{
			name: "channel", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/admin/channels/%d", fx.channel1ID) },
			table: "channels", id: func(fx gsDeleteFixture) any { return fx.channel1ID },
			check: func(t *testing.T, app *App, fx gsDeleteFixture, baseURL string) {
				row, _, _ := app.queryRow("SELECT is_default FROM channels WHERE id = ?", fx.channel2ID)
				if !rowBool(row, "is_default") || app.getSetting("default_channel_id", "") != fmt.Sprintf("%d", fx.channel2ID) {
					t.Fatalf("default channel not synchronized: row=%v setting=%q", row, app.getSetting("default_channel_id", ""))
				}
				status, body, _ := boundsRequest(t, http.MethodDelete, baseURL+fmt.Sprintf("/api/admin/channels/%d", fx.channel2ID), fx.actorToken, nil)
				if status != http.StatusBadRequest {
					t.Fatalf("deleting last channel status=%d body=%q, want 400", status, string(body))
				}
			},
		},
		{
			name: "prompt_template", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/admin/prompt-templates/%d", fx.templateID) },
			table: "prompt_templates", id: func(fx gsDeleteFixture) any { return fx.templateID },
		},
		{
			name: "user", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/admin/users/%d", fx.targetUserID) },
			table: "users", id: func(fx gsDeleteFixture) any { return fx.targetUserID },
			check: func(t *testing.T, app *App, fx gsDeleteFixture, baseURL string) {
				if gsRowCount(t, app, "agent_keys", "user_id", fx.targetUserID) != 0 {
					t.Fatal("user delete did not cascade owned agent keys")
				}
			},
		},
		{
			name: "llm_channel", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/admin/llm-channels/%d", fx.llm1ID) },
			table: "llm_channels", id: func(fx gsDeleteFixture) any { return fx.llm1ID },
			check: func(t *testing.T, app *App, fx gsDeleteFixture, baseURL string) {
				row, _, _ := app.queryRow("SELECT is_default FROM llm_channels WHERE id = ?", fx.llm2ID)
				if !rowBool(row, "is_default") {
					t.Fatal("LLM default channel not synchronized")
				}
				status, body, _ := boundsRequest(t, http.MethodDelete, baseURL+fmt.Sprintf("/api/admin/llm-channels/%d", fx.llm2ID), fx.actorToken, nil)
				if status != http.StatusBadRequest {
					t.Fatalf("deleting last LLM channel status=%d body=%q, want 400", status, string(body))
				}
			},
		},
		{
			name: "skill", path: func(fx gsDeleteFixture) string { return fmt.Sprintf("/api/admin/skills/%d", fx.skillID) },
			table: "skills", id: func(fx gsDeleteFixture) any { return fx.skillID },
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			app := newAuditTestApp(t)
			fx := gsSeedDeleteFixture(t, app)
			ts := httptest.NewServer(app.Handler())
			t.Cleanup(ts.Close)
			path := tc.path(fx)
			var files []string
			if tc.files != nil {
				files = tc.files(fx)
				for _, file := range files {
					gsAssertFileState(t, file, true)
				}
			}
			status, body, _ := boundsRequest(t, http.MethodDelete, ts.URL+path, fx.actorToken, nil)
			if status != http.StatusOK {
				t.Fatalf("admin DELETE %s status=%d body=%q, want 200", path, status, string(body))
			}
			if gsRowCount(t, app, tc.table, "id", tc.id(fx)) != 0 {
				t.Fatalf("admin DELETE %s left row behind", path)
			}
			for _, file := range files {
				gsAssertFileState(t, file, false)
			}
			if tc.check != nil {
				tc.check(t, app, fx, ts.URL)
			}
		})
	}

	t.Run("admin_agent_key_revoked", func(t *testing.T) {
		app := newAuditTestApp(t)
		fx := gsSeedDeleteFixture(t, app)
		ts := httptest.NewServer(app.Handler())
		t.Cleanup(ts.Close)
		path := fmt.Sprintf("/api/admin/agent-keys/%s", fx.targetKeyID)
		status, body, _ := boundsRequest(t, http.MethodDelete, ts.URL+path, fx.actorToken, nil)
		if status != http.StatusOK {
			t.Fatalf("admin revoke agent key status=%d body=%q", status, string(body))
		}
		if str(mustAgentKeyRow(t, app, fx.targetKeyID), "revoked_at") == "" {
			t.Fatal("admin agent key delete did not set revoked_at")
		}
		status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+path, fx.actorToken, nil)
		if status != http.StatusOK {
			t.Fatalf("idempotent revoke status=%d body=%q, want 200", status, string(body))
		}
	})
}

func TestDeleteEdgeGuards(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	fx := gsSeedDeleteFixture(t, app)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	status, body, _ := boundsRequest(t, http.MethodDelete, ts.URL+fmt.Sprintf("/api/admin/users/%d", fx.actorID), fx.actorToken, nil)
	if status != http.StatusBadRequest || gsRowCount(t, app, "users", "id", fx.actorID) != 1 {
		t.Fatalf("self delete status=%d body=%q, want 400 and row intact", status, string(body))
	}

	builtinID := gsInsertID(t, app, `INSERT INTO skills (key, name, content, builtin, created_at, updated_at) VALUES ('gs_builtin', 'Builtin', 'builtin content 123456789', 1, ?, ?)`, nowISO(), nowISO())
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+fmt.Sprintf("/api/admin/skills/%d", builtinID), fx.actorToken, nil)
	if status != http.StatusBadRequest || gsRowCount(t, app, "skills", "id", builtinID) != 1 {
		t.Fatalf("builtin skill delete status=%d body=%q, want 400 and row intact", status, string(body))
	}

	creatorToken := boundsToken(t, app, fx.targetUserID, "gs-delete-creator@example.test", "creator")
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/agent-keys/"+fx.adminKeyID, creatorToken, nil)
	if status != http.StatusNotFound || str(mustAgentKeyRow(t, app, fx.adminKeyID), "revoked_at") != "" {
		t.Fatalf("foreign agent key revoke status=%d body=%q row=%v", status, string(body), mustAgentKeyRow(t, app, fx.adminKeyID))
	}
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/agent-keys/"+fx.targetKeyID, creatorToken, nil)
	if status != http.StatusOK || str(mustAgentKeyRow(t, app, fx.targetKeyID), "revoked_at") == "" {
		t.Fatalf("own agent key revoke status=%d body=%q row=%v", status, string(body), mustAgentKeyRow(t, app, fx.targetKeyID))
	}
}

func mustAgentKeyRow(t *testing.T, app *App, id string) Row {
	t.Helper()
	row, found, err := app.queryRow("SELECT * FROM agent_keys WHERE id = ?", id)
	if err != nil || !found {
		t.Fatalf("agent key %s missing: found=%v err=%v", id, found, err)
	}
	return row
}
