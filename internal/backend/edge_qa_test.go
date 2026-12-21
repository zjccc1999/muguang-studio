package backend

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// edge_qa_test.go — adversarial QA regression suite (qa-edge / task-13).
// Everything runs against isolated temp-dir httptest apps; no live data is touched.

type eqaApp struct {
	t          *testing.T
	app        *App
	ts         *httptest.Server
	adminID    int64
	creatorID  int64
	otherID    int64
	adminTok   string
	creatorTok string
	otherTok   string
	agentTok   string
	seq        int
	mu         sync.Mutex
}

func eqaNewFixture(t *testing.T) *eqaApp {
	t.Helper()
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	fx := &eqaApp{t: t, app: app, ts: ts}
	fx.adminID = auditInsertUser(t, app, "9101", "eqa-admin@example.test", "admin")
	fx.creatorID = auditInsertUser(t, app, "9102", "eqa-creator@example.test", "creator")
	fx.otherID = auditInsertUser(t, app, "9103", "eqa-other@example.test", "creator")
	if _, err := app.execSQL("UPDATE users SET credits = 100000000 WHERE id IN (?, ?, ?)", fx.adminID, fx.creatorID, fx.otherID); err != nil {
		t.Fatalf("seed credits: %v", err)
	}
	fx.adminTok = boundsToken(t, app, fx.adminID, "eqa-admin@example.test", "admin")
	fx.creatorTok = boundsToken(t, app, fx.creatorID, "eqa-creator@example.test", "creator")
	fx.otherTok = boundsToken(t, app, fx.otherID, "eqa-other@example.test", "creator")

	// All-scope agent key owned by the admin account: the strongest non-JWT path.
	agentID := newID("akeqa")
	fx.agentTok = "mgk_eqa_agent_" + randomHex(12)
	auditInsertAgentKey(t, app, agentID, fx.adminID, fx.agentTok, time.Now().UTC().Add(24*time.Hour).Format(time.RFC3339))
	return fx
}

func (fx *eqaApp) do(method, path, token string, body any) (int, []byte, http.Header) {
	fx.t.Helper()
	return boundsRequest(fx.t, method, fx.ts.URL+path, token, body)
}

func (fx *eqaApp) decode(raw []byte) map[string]any {
	fx.t.Helper()
	var out map[string]any
	if len(raw) > 0 && raw[0] == '{' {
		if err := json.Unmarshal(raw, &out); err != nil {
			fx.t.Fatalf("decode json %q: %v", string(raw), err)
		}
	}
	return out
}

func eqaExec(t *testing.T, app *App, query string, args ...any) int64 {
	t.Helper()
	res, err := app.execSQL(query, args...)
	if err != nil {
		t.Fatalf("execSQL %q: %v", query, err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("LastInsertId: %v", err)
	}
	return id
}

func eqaCount(t *testing.T, app *App, query string, args ...any) int64 {
	t.Helper()
	row, ok, err := app.queryRow(query, args...)
	if err != nil {
		t.Fatalf("queryRow %q: %v", query, err)
	}
	if !ok || row == nil {
		return 0
	}
	return rowInt(row, "n")
}

func eqaRowExists(t *testing.T, app *App, table, id string) bool {
	t.Helper()
	switch table {
	case "projects", "episodes", "shots", "assets", "prompt_templates", "channels", "llm_channels", "skills", "users":
		n, err := strconv.ParseInt(id, 10, 64)
		if err != nil {
			t.Fatalf("bad numeric id %q for %s", id, table)
		}
		return eqaCount(t, app, fmt.Sprintf("SELECT COUNT(*) AS n FROM %s WHERE id = ?", table), n) > 0
	case "generations", "image_generations", "script_runs", "agent_keys":
		return eqaCount(t, app, fmt.Sprintf("SELECT COUNT(*) AS n FROM %s WHERE id = ?", table), id) > 0
	default:
		t.Fatalf("unsupported table %q", table)
		return false
	}
}

func eqaNullID(id int64) any {
	if id <= 0 {
		return nil
	}
	return id
}

func eqaWriteStorage(t *testing.T, app *App, rel, content string) string {
	t.Helper()
	full := filepath.Join(app.StorageDir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(full), err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
	return full
}

func (fx *eqaApp) insertProject(ownerID int64, title string) int64 {
	now := nowISO()
	return eqaExec(fx.t, fx.app, `INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, cover_asset, status, owner_id, created_at, updated_at)
		VALUES (?, '', '剧情', '', '9:16', 'midnight', '', 'in_progress', ?, ?, ?)`, title, ownerID, now, now)
}

func (fx *eqaApp) insertEpisode(projectID int64, number int) int64 {
	now := nowISO()
	return eqaExec(fx.t, fx.app, `INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, ?, ?, ?)`,
		projectID, number, fmt.Sprintf("第%d集", number), now)
}

func (fx *eqaApp) insertShot(episodeID int64, code, title string, sortOrder int) int64 {
	now := nowISO()
	return eqaExec(fx.t, fx.app, `INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
		VALUES (?, ?, ?, 'omniref', '9:16', 5, '720P', ?, 'draft', ?, ?)`, episodeID, code, title, sortOrder, now, now)
}

func (fx *eqaApp) insertAssetRow(name, filePath, thumbPath string, createdBy int64) int64 {
	now := nowISO()
	return eqaExec(fx.t, fx.app, `INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, mime, size, is_system, created_by, created_at, updated_at)
		VALUES (NULL, ?, 'image', 'other', ?, ?, 'image/png', 3, 0, ?, ?, ?)`, name, filePath, thumbPath, createdBy, now, now)
}

func (fx *eqaApp) insertGeneration(id string, userID, projectID, episodeID, shotID, channelID int64, status, localPath string) {
	now := nowISO()
	eqaExec(fx.t, fx.app, `INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, duration, resolution, ratio, status, credits_charged, local_video_path, logs_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, 'eqa', 'demo', 'm', 'm', 'M', 'text', 'eqa matrix', 5, '720P', '9:16', ?, 0, ?, '[]', ?, ?)`,
		id, eqaNullID(projectID), eqaNullID(episodeID), eqaNullID(shotID), userID, eqaNullID(channelID), status, localPath, now, now)
}

func (fx *eqaApp) insertImageGeneration(id string, userID int64, status, localPath string) {
	now := nowISO()
	eqaExec(fx.t, fx.app, `INSERT INTO image_generations (id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, status, credits_charged, local_image_path, logs_json, created_at, updated_at)
		VALUES (?, ?, NULL, 'eqa', 'demo', 'm', 'm', 'M', 'eqa img matrix', '1K', '1:1', 'png', ?, 0, ?, '[]', ?, ?)`,
		id, userID, status, localPath, now, now)
}

func (fx *eqaApp) insertSkillRun(id string, projectID, userID int64, status string) {
	now := nowISO()
	eqaExec(fx.t, fx.app, `INSERT INTO script_runs (id, project_id, user_id, skill_key, title, instruction, script_snapshot, options_json, llm_model, status, stage, output, error_message, finish_reason, logs_json, created_at, updated_at)
		VALUES (?, ?, ?, 'storyboard', 'eqa run', '', '', '{}', '', ?, '完成', 'out', '', '', '[]', ?, ?)`,
		id, projectID, userID, status, now, now)
}

func (fx *eqaApp) insertChannel(name, provider, modelsJSON string) int64 {
	now := nowISO()
	return eqaExec(fx.t, fx.app, `INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		VALUES (?, ?, '', '', '', ?, 1, 0, 100, 2, 600, '', ?, ?)`, name, provider, modelsJSON, now, now)
}

func (fx *eqaApp) insertLlmChannel(name string) int64 {
	now := nowISO()
	return eqaExec(fx.t, fx.app, `INSERT INTO llm_channels (name, protocol, base_url, api_key_enc, api_key_hint, models_json, default_model, enabled, is_default, temperature, max_tokens, reasoning_effort, timeout_seconds, notes, created_at, updated_at)
		VALUES (?, 'openai', 'https://llm.invalid/v1', ?, 'hint', '[{"id":"m1"}]', 'm1', 1, 0, 0.7, 1024, 'low', 60, '', ?, ?)`,
		name, fx.app.encryptSecret("sk-eqa-not-real"), now, now)
}

func (fx *eqaApp) insertTemplate(title, content string) int64 {
	now := nowISO()
	return eqaExec(fx.t, fx.app, `INSERT INTO prompt_templates (title, category, description, content, is_featured, usage_count, created_at, updated_at)
		VALUES (?, '镜头', '', ?, 0, 0, ?, ?)`, title, content, now, now)
}

func (fx *eqaApp) insertSkill(key, name string, builtin int) int64 {
	now := nowISO()
	return eqaExec(fx.t, fx.app, `INSERT INTO skills (key, name, short_name, badge, output_type, tone, description, task_label, task_placeholder, default_instruction, fields_json, content, builtin, enabled, sort_order, created_at, updated_at)
		VALUES (?, ?, '', '', 'text', 'cobalt', '', '', '', '', '[]', 'skill body', ?, 1, 0, ?, ?)`, key, name, builtin, now, now)
}

func eqaFileExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && st.Mode().IsRegular()
}

type eqaDeleteTarget struct {
	apiPath     string
	agentPath   string
	table       string
	id          string
	adminStatus int
	adminGone   func(t *testing.T, fx *eqaApp)
}

type eqaDeleteCase struct {
	name  string
	setup func(t *testing.T, fx *eqaApp) eqaDeleteTarget
}

func eqaDeleteMatrixCases() []eqaDeleteCase {
	return []eqaDeleteCase{
		{name: "project", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			pid := fx.insertProject(fx.creatorID, "eqa delete project")
			id := strconv.FormatInt(pid, 10)
			return eqaDeleteTarget{apiPath: "/api/projects/" + id, agentPath: "/projects/" + id, table: "projects", id: id, adminStatus: 200}
		}},
		{name: "episode", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			pid := fx.insertProject(fx.creatorID, "eqa delete episode project")
			fx.insertEpisode(pid, 1)
			eid := fx.insertEpisode(pid, 2)
			fx.insertShot(eid, "E02-F001", "keep", 1)
			id := strconv.FormatInt(eid, 10)
			return eqaDeleteTarget{apiPath: "/api/episodes/" + id, agentPath: "/episodes/" + id, table: "episodes", id: id, adminStatus: 200}
		}},
		{name: "shot", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			pid := fx.insertProject(fx.creatorID, "eqa delete shot project")
			eid := fx.insertEpisode(pid, 1)
			fx.insertShot(eid, "E01-F001", "keep", 1)
			sid := fx.insertShot(eid, "E01-F002", "delete me", 2)
			id := strconv.FormatInt(sid, 10)
			return eqaDeleteTarget{apiPath: "/api/shots/" + id, agentPath: "/shots/" + id, table: "shots", id: id, adminStatus: 200}
		}},
		{name: "asset", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			tag := randomHex(6)
			fileRel := "uploads/eqa_" + tag + ".png"
			thumbRel := "thumbs/eqa_" + tag + ".jpg"
			fileFull := eqaWriteStorage(t, fx.app, fileRel, "png-bytes")
			thumbFull := eqaWriteStorage(t, fx.app, thumbRel, "jpg-bytes")
			aid := fx.insertAssetRow("eqa asset", "/media/"+fileRel, "/media/"+thumbRel, fx.creatorID)
			id := strconv.FormatInt(aid, 10)
			return eqaDeleteTarget{apiPath: "/api/assets/" + id, agentPath: "/assets/" + id, table: "assets", id: id, adminStatus: 200,
				adminGone: func(t *testing.T, fx *eqaApp) {
					if eqaRowExists(t, fx.app, "assets", id) {
						t.Fatalf("admin delete left asset row %s", id)
					}
					if eqaFileExists(fileFull) || eqaFileExists(thumbFull) {
						t.Fatalf("admin delete left asset files behind: file=%v thumb=%v", eqaFileExists(fileFull), eqaFileExists(thumbFull))
					}
				}}
		}},
		{name: "generation", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			id := "gen_eqa_" + randomHex(6)
			videoFull := eqaWriteStorage(t, fx.app, "outputs/"+id+".mp4", "mp4-bytes")
			thumbFull := eqaWriteStorage(t, fx.app, "thumbs/"+id+".jpg", "thumb-bytes")
			fx.insertGeneration(id, fx.creatorID, 0, 0, 0, 0, "succeeded", "outputs/"+id+".mp4")
			return eqaDeleteTarget{apiPath: "/api/generations/" + id, agentPath: "/generations/" + id, table: "generations", id: id, adminStatus: 200,
				adminGone: func(t *testing.T, fx *eqaApp) {
					if eqaRowExists(t, fx.app, "generations", id) {
						t.Fatalf("admin delete left generation row %s", id)
					}
					if eqaFileExists(videoFull) || eqaFileExists(thumbFull) {
						t.Fatalf("admin delete left generation files behind: video=%v thumb=%v", eqaFileExists(videoFull), eqaFileExists(thumbFull))
					}
				}}
		}},
		{name: "image_generation", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			id := "img_eqa_" + randomHex(6)
			imageFull := eqaWriteStorage(t, fx.app, "outputs/images/"+id+".png", "png-bytes")
			thumbFull := eqaWriteStorage(t, fx.app, "thumbs/img_"+id+".jpg", "thumb-bytes")
			fx.insertImageGeneration(id, fx.creatorID, "succeeded", "outputs/images/"+id+".png")
			return eqaDeleteTarget{apiPath: "/api/image-generations/" + id, agentPath: "/image-generations/" + id, table: "image_generations", id: id, adminStatus: 200,
				adminGone: func(t *testing.T, fx *eqaApp) {
					if eqaRowExists(t, fx.app, "image_generations", id) {
						t.Fatalf("admin delete left image generation row %s", id)
					}
					if eqaFileExists(imageFull) || eqaFileExists(thumbFull) {
						t.Fatalf("admin delete left image generation files behind: image=%v thumb=%v", eqaFileExists(imageFull), eqaFileExists(thumbFull))
					}
				}}
		}},
		{name: "skill_run", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			pid := fx.insertProject(fx.creatorID, "eqa skill run project")
			id := "run_eqa_" + randomHex(6)
			fx.insertSkillRun(id, pid, fx.creatorID, "succeeded")
			return eqaDeleteTarget{apiPath: "/api/skill-runs/" + id, agentPath: "/skill-runs/" + id, table: "script_runs", id: id, adminStatus: 200}
		}},
		{name: "admin_channel", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			fx.insertChannel("eqa ch keep "+randomHex(4), "demo", "[]")
			cid := fx.insertChannel("eqa ch target "+randomHex(4), "demo", "[]")
			id := strconv.FormatInt(cid, 10)
			return eqaDeleteTarget{apiPath: "/api/admin/channels/" + id, agentPath: "/admin/channels/" + id, table: "channels", id: id, adminStatus: 200}
		}},
		{name: "admin_prompt_template", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			tid := fx.insertTemplate("eqa template "+randomHex(4), "content")
			id := strconv.FormatInt(tid, 10)
			return eqaDeleteTarget{apiPath: "/api/admin/prompt-templates/" + id, agentPath: "/admin/prompt-templates/" + id, table: "prompt_templates", id: id, adminStatus: 200}
		}},
		{name: "admin_user", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			uuid := fmt.Sprintf("%d", 9200+int(time.Now().UnixNano()%700))
			email := "eqa-target-" + randomHex(5) + "@example.test"
			uid := auditInsertUser(t, fx.app, uuid, email, "creator")
			id := strconv.FormatInt(uid, 10)
			return eqaDeleteTarget{apiPath: "/api/admin/users/" + id, agentPath: "/admin/users/" + id, table: "users", id: id, adminStatus: 200}
		}},
		{name: "admin_llm_channel", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			fx.insertLlmChannel("eqa llm keep " + randomHex(4))
			lid := fx.insertLlmChannel("eqa llm target " + randomHex(4))
			id := strconv.FormatInt(lid, 10)
			return eqaDeleteTarget{apiPath: "/api/admin/llm-channels/" + id, agentPath: "/admin/llm-channels/" + id, table: "llm_channels", id: id, adminStatus: 200}
		}},
		{name: "admin_skill", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			skid := fx.insertSkill("eqa_skill_"+randomHex(4), "eqa custom skill", 0)
			id := strconv.FormatInt(skid, 10)
			return eqaDeleteTarget{apiPath: "/api/admin/skills/" + id, agentPath: "/admin/skills/" + id, table: "skills", id: id, adminStatus: 200}
		}},
		{name: "admin_agent_key", setup: func(t *testing.T, fx *eqaApp) eqaDeleteTarget {
			keyID := "ak_eqa_target_" + randomHex(6)
			auditInsertAgentKey(t, fx.app, keyID, fx.creatorID, "mgk_eqa_target_"+randomHex(10), time.Now().UTC().Add(time.Hour).Format(time.RFC3339))
			return eqaDeleteTarget{apiPath: "/api/admin/agent-keys/" + keyID, agentPath: "/admin/agent-keys/" + keyID, table: "agent_keys", id: keyID, adminStatus: 200,
				adminGone: func(t *testing.T, fx *eqaApp) {
					row, ok, err := fx.app.queryRow("SELECT revoked_at FROM agent_keys WHERE id = ?", keyID)
					if err != nil || !ok || strings.TrimSpace(str(row, "revoked_at")) == "" {
						t.Fatalf("admin revoke did not set revoked_at for %s (ok=%v err=%v row=%v)", keyID, ok, err, row)
					}
				}}
		}},
	}
}

func TestEdgeQADeletePermissionMatrix(t *testing.T) {
	fx := eqaNewFixture(t)
	for _, tc := range eqaDeleteMatrixCases() {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			tgt := tc.setup(t, fx)

			// 1) creator JWT: 403 and target untouched.
			status, raw, _ := fx.do(http.MethodDelete, tgt.apiPath, fx.creatorTok, nil)
			if status != http.StatusForbidden {
				t.Fatalf("creator DELETE %s: status=%d body=%s, want 403", tgt.apiPath, status, string(raw))
			}
			// 2) all-scope agent key owned by admin: 403 through the agent API.
			status, raw, _ = fx.do(http.MethodDelete, "/api/agent/v1"+tgt.agentPath, fx.agentTok, nil)
			if status != http.StatusForbidden {
				t.Fatalf("agent DELETE /api/agent/v1%s: status=%d body=%s, want 403", tgt.agentPath, status, string(raw))
			}
			// 3) unauthenticated: 401.
			status, raw, _ = fx.do(http.MethodDelete, tgt.apiPath, "", nil)
			if status != http.StatusUnauthorized {
				t.Fatalf("anonymous DELETE %s: status=%d body=%s, want 401", tgt.apiPath, status, string(raw))
			}
			if !eqaRowExists(t, fx.app, tgt.table, tgt.id) {
				t.Fatalf("denied DELETE calls still removed %s row %s", tgt.table, tgt.id)
			}
			// 4) admin succeeds and actually removes the resource.
			status, raw, _ = fx.do(http.MethodDelete, tgt.apiPath, fx.adminTok, nil)
			if status != tgt.adminStatus {
				t.Fatalf("admin DELETE %s: status=%d body=%s, want %d", tgt.apiPath, status, string(raw), tgt.adminStatus)
			}
			if tgt.adminGone != nil {
				tgt.adminGone(t, fx)
			} else if eqaRowExists(t, fx.app, tgt.table, tgt.id) {
				t.Fatalf("admin DELETE %s returned %d but row %s still exists", tgt.apiPath, status, tgt.id)
			}
		})
	}
}

func TestEdgeQASelfServiceAgentKeyRevocation(t *testing.T) {
	fx := eqaNewFixture(t)
	ownID := "ak_eqa_own_" + randomHex(6)
	otherID := "ak_eqa_other_" + randomHex(6)
	ownToken := "mgk_eqa_own_" + randomHex(12)
	otherToken := "mgk_eqa_other_" + randomHex(12)
	expires := time.Now().UTC().Add(time.Hour).Format(time.RFC3339)
	auditInsertAgentKey(t, fx.app, ownID, fx.creatorID, ownToken, expires)
	auditInsertAgentKey(t, fx.app, otherID, fx.otherID, otherToken, expires)

	revokedAt := func(keyID string) string {
		row, ok, err := fx.app.queryRow("SELECT revoked_at FROM agent_keys WHERE id = ?", keyID)
		if err != nil || !ok {
			t.Fatalf("read agent key %s: ok=%v err=%v", keyID, ok, err)
		}
		return strings.TrimSpace(str(row, "revoked_at"))
	}

	// Anonymous is rejected.
	if status, raw, _ := fx.do(http.MethodDelete, "/api/agent-keys/"+ownID, "", nil); status != http.StatusUnauthorized {
		t.Fatalf("anonymous self-revoke status=%d body=%s, want 401", status, string(raw))
	}
	// Another creator cannot revoke someone else's key; it looks like a missing key.
	if status, raw, _ := fx.do(http.MethodDelete, "/api/agent-keys/"+otherID, fx.creatorTok, nil); status != http.StatusNotFound {
		t.Fatalf("cross-user key revoke status=%d body=%s, want 404", status, string(raw))
	}
	if revokedAt(otherID) != "" {
		t.Fatalf("cross-user revoke changed other user's key")
	}
	// Creator cannot use the admin revoke endpoint.
	if status, raw, _ := fx.do(http.MethodDelete, "/api/admin/agent-keys/"+otherID, fx.creatorTok, nil); status != http.StatusForbidden {
		t.Fatalf("creator admin-key revoke status=%d body=%s, want 403", status, string(raw))
	}
	if revokedAt(otherID) != "" {
		t.Fatalf("forbidden admin revoke changed other user's key")
	}
	// Own key: 200 and immediately unusable.
	if status, raw, _ := fx.do(http.MethodDelete, "/api/agent-keys/"+ownID, fx.creatorTok, nil); status != http.StatusOK {
		t.Fatalf("own key revoke status=%d body=%s, want 200", status, string(raw))
	}
	if revokedAt(ownID) == "" {
		t.Fatalf("own key revoke did not set revoked_at")
	}
	if status, _ := auditAgentCapabilities(t, fx.ts.URL, ownToken); status != http.StatusUnauthorized {
		t.Fatalf("revoked own key still accepted: capabilities status=%d, want 401", status)
	}
	// Admin can revoke any user's key.
	if status, raw, _ := fx.do(http.MethodDelete, "/api/admin/agent-keys/"+otherID, fx.adminTok, nil); status != http.StatusOK {
		t.Fatalf("admin revoke status=%d body=%s, want 200", status, string(raw))
	}
	if revokedAt(otherID) == "" {
		t.Fatalf("admin revoke did not set revoked_at")
	}
	if status, _ := auditAgentCapabilities(t, fx.ts.URL, otherToken); status != http.StatusUnauthorized {
		t.Fatalf("admin-revoked key still accepted: capabilities status=%d, want 401", status)
	}
}

func TestEdgeQADeleteInvariants(t *testing.T) {
	fx := eqaNewFixture(t)

	pid := fx.insertProject(fx.creatorID, "eqa invariants")
	eid := fx.insertEpisode(pid, 1)
	sid := fx.insertShot(eid, "E01-F001", "only shot", 1)

	// Last episode cannot be deleted.
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/episodes/%d", eid), fx.adminTok, nil); status != http.StatusBadRequest {
		t.Fatalf("delete last episode status=%d body=%s, want 400", status, string(raw))
	}
	// The last shot may be deleted: an episode is allowed to have zero shots.
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/shots/%d", sid), fx.adminTok, nil); status != http.StatusOK {
		t.Fatalf("delete last shot status=%d body=%s, want 200", status, string(raw))
	}
	if !eqaRowExists(t, fx.app, "episodes", strconv.FormatInt(eid, 10)) || eqaRowExists(t, fx.app, "shots", strconv.FormatInt(sid, 10)) {
		t.Fatalf("last shot delete should remove only the shot and keep its episode")
	}

	// At least one channel / LLM channel must remain.
	c1 := fx.insertChannel("eqa only channel", "demo", "[]")
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/admin/channels/%d", c1), fx.adminTok, nil); status != http.StatusBadRequest {
		t.Fatalf("delete last channel status=%d body=%s, want 400", status, string(raw))
	}
	if !eqaRowExists(t, fx.app, "channels", strconv.FormatInt(c1, 10)) {
		t.Fatalf("rejected last channel delete removed row")
	}
	l1 := fx.insertLlmChannel("eqa only llm")
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/admin/llm-channels/%d", l1), fx.adminTok, nil); status != http.StatusBadRequest {
		t.Fatalf("delete last llm channel status=%d body=%s, want 400", status, string(raw))
	}
	if !eqaRowExists(t, fx.app, "llm_channels", strconv.FormatInt(l1, 10)) {
		t.Fatalf("rejected last llm channel delete removed row")
	}

	// Built-in skill cannot be deleted.
	builtin := fx.insertSkill("eqa_builtin", "eqa builtin", 1)
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/admin/skills/%d", builtin), fx.adminTok, nil); status != http.StatusBadRequest {
		t.Fatalf("delete builtin skill status=%d body=%s, want 400", status, string(raw))
	}
	if !eqaRowExists(t, fx.app, "skills", strconv.FormatInt(builtin, 10)) {
		t.Fatalf("rejected builtin skill delete removed row")
	}

	// Admin cannot delete their own account.
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/admin/users/%d", fx.adminID), fx.adminTok, nil); status != http.StatusBadRequest {
		t.Fatalf("self-delete status=%d body=%s, want 400", status, string(raw))
	}
	if !eqaRowExists(t, fx.app, "users", strconv.FormatInt(fx.adminID, 10)) {
		t.Fatalf("self-delete removed admin")
	}

	// A second admin cannot delete the last remaining *active* admin.
	if _, err := fx.app.execSQL("UPDATE users SET role = 'admin' WHERE id = ?", fx.otherID); err != nil {
		t.Fatalf("promote other admin: %v", err)
	}
	otherAdminTok := boundsToken(t, fx.app, fx.otherID, "eqa-other@example.test", "admin")
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/admin/users/%d", fx.adminID), otherAdminTok, nil); status != http.StatusOK {
		t.Fatalf("second admin deleting first admin status=%d body=%s, want 200", status, string(raw))
	}
	// Now otherID is the only admin and cannot self-delete, and a creator cannot delete them.
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/admin/users/%d", fx.otherID), fx.creatorTok, nil); status != http.StatusForbidden {
		t.Fatalf("creator deleting remaining admin status=%d body=%s, want 403", status, string(raw))
	}
	if !eqaRowExists(t, fx.app, "users", strconv.FormatInt(fx.otherID, 10)) {
		t.Fatalf("protected last admin was removed")
	}
	// Missing IDs return 404 for admin, never 200.
	for _, path := range []string{"/api/projects/99999999", "/api/episodes/99999999", "/api/shots/99999999", "/api/assets/99999999", "/api/generations/nope", "/api/image-generations/nope", "/api/skill-runs/nope", "/api/admin/channels/99999999", "/api/admin/prompt-templates/99999999", "/api/admin/users/99999999", "/api/admin/llm-channels/99999999", "/api/admin/skills/99999999", "/api/admin/agent-keys/nope"} {
		if status, raw, _ := fx.do(http.MethodDelete, path, otherAdminTok, nil); status != http.StatusNotFound {
			t.Errorf("DELETE missing %s status=%d body=%s, want 404", path, status, string(raw))
		}
	}
}

func TestEdgeQADeleteCascadeAndPathContainment(t *testing.T) {
	fx := eqaNewFixture(t)

	// Cascade fixture: project -> episode -> shot, plus script run, asset folder link,
	// and two generations (one linked to all three, one project-only).
	pid := fx.insertProject(fx.creatorID, "eqa cascade")
	eid := fx.insertEpisode(pid, 1)
	sid := fx.insertShot(eid, "E01-F001", "cascade shot", 1)
	runID := "run_eqa_cascade_" + randomHex(4)
	fx.insertSkillRun(runID, pid, fx.creatorID, "succeeded")
	assetFile := eqaWriteStorage(t, fx.app, "uploads/eqa_cascade_"+randomHex(4)+".png", "img")
	assetThumb := eqaWriteStorage(t, fx.app, "thumbs/eqa_cascade_"+randomHex(4)+".jpg", "thumb")
	aid := eqaExec(t, fx.app, `INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, mime, size, created_at, updated_at)
		VALUES (?, 'cascade asset', 'image', 'other', '/media/uploads/'+?, '/media/thumbs/'+?, 'image/png', 3, ?, ?)`,
		pid, filepath.Base(assetFile), filepath.Base(assetThumb), nowISO(), nowISO())
	genID := "gen_eqa_cascade_" + randomHex(4)
	genVideo := eqaWriteStorage(t, fx.app, "outputs/"+genID+".mp4", "mp4")
	fx.insertGeneration(genID, fx.creatorID, pid, eid, sid, 0, "succeeded", "outputs/"+genID+".mp4")
	gen2 := "gen_eqa_cascade2_" + randomHex(4)
	fx.insertGeneration(gen2, fx.creatorID, pid, 0, 0, 0, "succeeded", "")

	// Creator cannot delete.
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/projects/%d", pid), fx.creatorTok, nil); status != http.StatusForbidden {
		t.Fatalf("creator delete cascade project status=%d body=%s, want 403", status, string(raw))
	}
	if !eqaRowExists(t, fx.app, "projects", strconv.FormatInt(pid, 10)) {
		t.Fatalf("creator delete removed project")
	}

	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/projects/%d", pid), fx.adminTok, nil); status != http.StatusOK {
		t.Fatalf("admin delete cascade project status=%d body=%s, want 200", status, string(raw))
	}
	for table, id := range map[string]string{"projects": strconv.FormatInt(pid, 10), "episodes": strconv.FormatInt(eid, 10), "shots": strconv.FormatInt(sid, 10), "script_runs": runID} {
		if eqaRowExists(t, fx.app, table, id) {
			t.Fatalf("project cascade left %s row %s", table, id)
		}
	}
	// Assets survive but are detached from the deleted folder.
	arow, ok, _ := fx.app.queryRow("SELECT project_id FROM assets WHERE id = ?", aid)
	if !ok || arow["project_id"] != nil {
		t.Fatalf("asset after project delete: ok=%v project_id=%v, want NULL", ok, arow["project_id"])
	}
	// Generations survive, detached from project/episode/shot, with their files intact.
	for _, gid := range []string{genID, gen2} {
		grow, ok, _ := fx.app.queryRow("SELECT project_id, episode_id, shot_id FROM generations WHERE id = ?", gid)
		if !ok {
			t.Fatalf("generation %s disappeared with project delete", gid)
		}
		if grow["project_id"] != nil || grow["episode_id"] != nil || grow["shot_id"] != nil {
			t.Fatalf("generation %s not detached: project=%v episode=%v shot=%v", gid, grow["project_id"], grow["episode_id"], grow["shot_id"])
		}
	}
	if !eqaFileExists(genVideo) {
		t.Fatalf("project delete removed generation file %s", genVideo)
	}
	if !eqaFileExists(assetFile) || !eqaFileExists(assetThumb) {
		t.Fatalf("project delete removed asset files")
	}

	// Asset delete refuses traversal-style DB paths and leaves outside files intact.
	outside := filepath.Join(filepath.Dir(fx.app.StorageDir), "outside-eqa-"+randomHex(4)+".txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	rootSecret := filepath.Join(fx.app.StorageDir, "secret-eqa-"+randomHex(4)+".txt")
	if err := os.WriteFile(rootSecret, []byte("root"), 0o644); err != nil {
		t.Fatalf("write storage-root file: %v", err)
	}
	traversalID := eqaExec(t, fx.app, `INSERT INTO assets (name, type, category, file_path, thumb_path, mime, size, created_at, updated_at)
		VALUES ('traversal', 'image', 'other', '/media/uploads/../../'+?, '/media/../'+?, 'image/png', 3, ?, ?)`,
		filepath.Base(outside), filepath.Base(rootSecret), nowISO(), nowISO())
	if status, raw, _ := fx.do(http.MethodDelete, fmt.Sprintf("/api/assets/%d", traversalID), fx.adminTok, nil); status != http.StatusOK {
		t.Fatalf("delete traversal-path asset status=%d body=%s, want 200", status, string(raw))
	}
	if !eqaFileExists(outside) || !eqaFileExists(rootSecret) {
		t.Fatalf("asset delete escaped storage dir: outside=%v rootSecret=%v", eqaFileExists(outside), eqaFileExists(rootSecret))
	}
}

// ---------- uploads / assets / thumbnails ----------

func eqaPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, color.RGBA{R: 30, G: uint8(x % 256), B: uint8(y % 256), A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png %dx%d: %v", w, h, err)
	}
	return buf.Bytes()
}

// eqaPNGHeaderOnly builds a structurally valid PNG header (signature + IHDR + IEND)
// that declares w×h without carrying any pixel data. DecodeConfig accepts it; a full
// decode must be refused by a dimension guard before allocation.
func eqaPNGHeaderOnly(w, h uint32) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], w)
	binary.BigEndian.PutUint32(ihdr[4:8], h)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // truecolor
	chunk := func(typ string, data []byte) {
		var length [4]byte
		binary.BigEndian.PutUint32(length[:], uint32(len(data)))
		buf.Write(length[:])
		buf.WriteString(typ)
		buf.Write(data)
		crc := crc32.NewIEEE()
		_, _ = crc.Write([]byte(typ))
		_, _ = crc.Write(data)
		var sum [4]byte
		binary.BigEndian.PutUint32(sum[:], crc.Sum32())
		buf.Write(sum[:])
	}
	chunk("IHDR", ihdr)
	chunk("IEND", nil)
	return buf.Bytes()
}

func eqaUpload(t *testing.T, fx *eqaApp, token, field, filename, contentType string, data []byte, fields map[string]string) (int, []byte) {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	if filename != "" || field != "" {
		h := make(map[string][]string)
		h["Content-Disposition"] = []string{fmt.Sprintf(`form-data; name=%q; filename=%q`, field, filename)}
		if contentType != "" {
			h["Content-Type"] = []string{contentType}
		}
		part, err := mw.CreatePart(h)
		if err != nil {
			t.Fatalf("create multipart part: %v", err)
		}
		if _, err := part.Write(data); err != nil {
			t.Fatalf("write multipart part: %v", err)
		}
	}
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("write form field %s: %v", k, err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, fx.ts.URL+"/api/assets", &body)
	if err != nil {
		t.Fatalf("new upload request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("upload request: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func TestEdgeQAUploadHardening(t *testing.T) {
	fx := eqaNewFixture(t)

	// Small valid PNG still works and gets dimension metadata + thumbnail.
	valid := eqaPNG(t, 48, 32)
	status, raw := eqaUpload(t, fx, fx.creatorTok, "file", "ok.png", "image/png", valid, map[string]string{"category": "scene"})
	if status != http.StatusCreated {
		t.Fatalf("valid png upload status=%d body=%s, want 201", status, string(raw))
	}
	created := fx.decode(raw)
	assetObj, _ := created["asset"].(map[string]any)
	if assetObj == nil {
		t.Fatalf("valid png upload missing asset: %s", string(raw))
	}
	if w, _ := assetObj["width"].(float64); int(w) != 48 {
		t.Fatalf("valid png width=%v, want 48", assetObj["width"])
	}
	if h, _ := assetObj["height"].(float64); int(h) != 32 {
		t.Fatalf("valid png height=%v, want 32", assetObj["height"])
	}

	rejects := []struct {
		name        string
		field       string
		filename    string
		contentType string
		data        []byte
	}{
		{"zero_byte_png", "file", "empty.png", "image/png", nil},
		{"zero_byte_jpeg", "file", "empty.jpg", "image/jpeg", []byte{}},
		{"svg_file", "file", "x.svg", "image/svg+xml", []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)},
		{"html_disguised_as_svg", "file", "x.svg", "text/html", []byte(`<html><script>alert(1)</script></html>`)},
		{"html_file", "file", "x.html", "text/html", []byte(`<html><script>alert(1)</script></html>`)},
		{"exe_file", "file", "x.exe", "application/octet-stream", []byte("MZ fake")},
		{"corrupt_png", "file", "broken.png", "image/png", []byte("this is not a png")},
		{"corrupt_jpeg", "file", "broken.jpg", "image/jpeg", []byte("this is not a jpeg")},
		{"wrong_field_name", "files", "ok.png", "image/png", valid},
		{"pixel_bomb_over_cap", "file", "bomb.png", "image/png", eqaPNGHeaderOnly(9000, 9000)},
		{"pixel_bomb_long_side", "file", "long.png", "image/png", eqaPNGHeaderOnly(17000, 1000)},
	}
	assetCountBefore := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM assets")
	uploadsBefore, _ := os.ReadDir(filepath.Join(fx.app.StorageDir, "uploads"))
	for _, tc := range rejects {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			status, raw := eqaUpload(t, fx, fx.creatorTok, tc.field, tc.filename, tc.contentType, tc.data, nil)
			if status != http.StatusBadRequest {
				t.Fatalf("upload %s status=%d body=%s, want 400", tc.name, status, string(raw))
			}
		})
	}
	afterCount := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM assets")
	if afterCount != assetCountBefore {
		t.Fatalf("rejected uploads created asset rows: before=%d after=%d", assetCountBefore, afterCount)
	}
	uploadsAfter, _ := os.ReadDir(filepath.Join(fx.app.StorageDir, "uploads"))
	if len(uploadsAfter) != len(uploadsBefore) {
		t.Fatalf("rejected uploads left temp files: before=%d after=%d", len(uploadsBefore), len(uploadsAfter))
	}

	// An HTML filename paired with a real image MIME is stored under a canonical raster
	// extension, never as an HTML document.
	t.Run("html_filename_png_mime_canonicalized", func(t *testing.T) {
		status, raw := eqaUpload(t, fx, fx.creatorTok, "file", "evil.html", "image/png", valid, nil)
		if status != http.StatusCreated {
			t.Fatalf("png disguised with .html name status=%d body=%s, want 201 canonicalized", status, string(raw))
		}
		obj, _ := fx.decode(raw)["asset"].(map[string]any)
		if obj == nil {
			t.Fatalf("missing asset in %s", string(raw))
		}
		fp, _ := obj["filePath"].(string)
		if !strings.HasPrefix(fp, "/media/uploads/") || !strings.HasSuffix(strings.ToLower(fp), ".png") || strings.Contains(strings.ToLower(fp), ".html") {
			t.Fatalf("canonicalized asset filePath=%q, want /media/uploads/*.png", fp)
		}
		resp, err := http.Get(fx.ts.URL + fp)
		if err != nil {
			t.Fatalf("GET uploaded: %v", err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET uploaded asset status=%d", resp.StatusCode)
		}
		if ct := strings.ToLower(resp.Header.Get("Content-Type")); !strings.HasPrefix(ct, "image/png") {
			t.Fatalf("uploaded asset content-type=%q, want image/png", ct)
		}
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("uploaded asset missing nosniff header")
		}
		if strings.Contains(string(body), "/api/assets") && !bytes.Equal(body, valid) {
			t.Fatalf("uploaded HTML was served instead of the image bytes")
		}
	})

	// Traversal filename is reduced to a generated basename inside uploads/.
	t.Run("traversal_filename", func(t *testing.T) {
		tag := randomHex(5)
		status, raw := eqaUpload(t, fx, fx.creatorTok, "file", `..\..\..\eqa_escape_`+tag+`.png`, "image/png", valid, nil)
		if status != http.StatusCreated {
			t.Fatalf("traversal filename upload status=%d body=%s, want 201", status, string(raw))
		}
		obj, _ := fx.decode(raw)["asset"].(map[string]any)
		fp, _ := obj["filePath"].(string)
		if !strings.HasPrefix(fp, "/media/uploads/") || strings.Contains(fp, "..") || strings.Contains(fp, `\`) {
			t.Fatalf("traversal upload filePath=%q", fp)
		}
		escape := filepath.Join(filepath.Dir(fx.app.StorageDir), "eqa_escape_"+tag+".png")
		if _, err := os.Stat(escape); err == nil {
			t.Fatalf("traversal upload wrote outside storage: %s", escape)
		}
	})

	// System assets: creators cannot modify them; admin can rename non-system assets.
	t.Run("asset_patch_guards", func(t *testing.T) {
		sysID := eqaExec(t, fx.app, `INSERT INTO assets (name, type, category, file_path, thumb_path, mime, size, is_system, created_at, updated_at)
			VALUES ('sys voice', 'audio', 'voice', '/seed/voice/eva.mp3', '', 'audio/mpeg', 1, 1, ?, ?)`, nowISO(), nowISO())
		if status, raw, _ := fx.do(http.MethodPatch, fmt.Sprintf("/api/assets/%d", sysID), fx.creatorTok, map[string]any{"name": "hijacked"}); status != http.StatusForbidden {
			t.Fatalf("creator PATCH system asset status=%d body=%s, want 403", status, string(raw))
		}
		if status, raw, _ := fx.do(http.MethodPatch, fmt.Sprintf("/api/assets/%d", sysID), fx.adminTok, map[string]any{"name": "renamed voice"}); status != http.StatusOK {
			t.Fatalf("admin PATCH system asset status=%d body=%s, want 200", status, string(raw))
		}
		if status, raw, _ := fx.do(http.MethodPatch, fmt.Sprintf("/api/assets/%d", sysID), fx.creatorTok, map[string]any{"name": "   "}); status != http.StatusForbidden {
			t.Fatalf("creator blank-name PATCH system asset status=%d body=%s, want 403", status, string(raw))
		}
		if status, raw, _ := fx.do(http.MethodPatch, "/api/assets/99999999", fx.creatorTok, map[string]any{"name": "x"}); status != http.StatusNotFound {
			t.Fatalf("PATCH missing asset status=%d body=%s, want 404", status, string(raw))
		}
		id := int64(assetObj["id"].(float64))
		if status, raw, _ := fx.do(http.MethodPatch, fmt.Sprintf("/api/assets/%d", id), fx.creatorTok, map[string]any{"name": ""}); status != http.StatusBadRequest {
			t.Fatalf("PATCH asset blank name status=%d body=%s, want 400", status, string(raw))
		}
		if status, raw, _ := fx.do(http.MethodPatch, fmt.Sprintf("/api/assets/%d", id), fx.creatorTok, map[string]any{"projectId": 99999999}); status != http.StatusNotFound {
			t.Fatalf("PATCH asset unknown project status=%d body=%s, want 404", status, string(raw))
		}
	})
}

// ---------- generation input validation ----------

type eqaMediaFixture struct {
	*eqaApp
	channelID     int64
	sdChannelID   int64
	videoModel    string
	textOnlyModel string
	imageModel    string
	imageTextOnly string
	seedreamModel string
}

func eqaNewMediaFixture(t *testing.T) *eqaMediaFixture {
	t.Helper()
	fx := eqaNewFixture(t)
	videoModels := []map[string]any{
		{
			"kind": "video", "key": "eqa-video", "id": "eqa-video-{task}", "name": "EQA Video",
			"durations": []int{4, 5, 10}, "resolutions": []string{"720P", "1080P"},
			"ratios": []string{"9:16", "16:9"}, "modes": []string{"omniref", "first_last", "text"},
			"supportsAudio": true, "pricePerSecond": 0.5,
		},
		{
			"kind": "video", "key": "eqa-textonly", "id": "eqa-textonly-{task}", "name": "EQA Text Only",
			"durations": []int{5}, "resolutions": []string{"720P"}, "ratios": []string{"9:16"},
			"modes": []string{"text"}, "supportsAudio": false, "pricePerSecond": 0.1,
		},
	}
	imageModels := []map[string]any{
		{
			"kind": "image", "key": "eqa-image", "id": "eqa-image", "name": "EQA Image",
			"resolutions": []string{"1K"}, "ratios": []string{"1:1", "16:9"},
			"supportsEdit": true, "maxRefs": 2, "outputFormats": []string{"png", "jpeg"},
			"supportsTransparent": false, "supportsQuality": false, "price": 0.1,
		},
		{
			"kind": "image", "key": "eqa-image-textonly", "id": "eqa-image-textonly", "name": "EQA Image T2I",
			"resolutions": []string{"1K"}, "ratios": []string{"1:1"},
			"supportsEdit": false, "maxRefs": 0, "outputFormats": []string{"png"},
			"supportsTransparent": false, "supportsQuality": false, "price": 0.1,
		},
		{
			"kind": "image", "key": "seedream-5.5-i2i", "id": "seedream-v5.5-i2i", "name": "Seedream 5.5 图生图",
			"resolutions": []string{"1K", "1.5K", "2K"}, "ratios": []string{"1:1"},
			"supportsEdit": true, "maxRefs": 10, "outputFormats": []string{"png", "jpeg"},
			"supportsTransparent": true, "supportsQuality": false, "price": 0.18,
		},
	}
	channelID := fx.insertChannel("eqa demo channel "+randomHex(4), "demo", jsonText(videoModels))
	// Add image models to the same channel payload.
	allModels := append(append([]any{}, videoModels[0], videoModels[1]), imageModels[0], imageModels[1], imageModels[2])
	if _, err := fx.app.execSQL("UPDATE channels SET models_json = ? WHERE id = ?", jsonText(allModels), channelID); err != nil {
		t.Fatalf("update channel models: %v", err)
	}

	sdModels := []map[string]any{
		{
			"kind": "video", "key": "sd20", "id": "seedance-2.0-pro-{task}", "name": "Seedance 2.0 Pro",
			"durations": []int{4, 5, 10}, "resolutions": []string{"720P"},
			"ratios": []string{"9:16"}, "modes": []string{"omniref"},
			"supportsAudio": true, "pricePerSecond": 0.2,
		},
	}
	now := nowISO()
	sdChannelID := eqaExec(t, fx.app, `INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		VALUES (?, 'seedance', 'http://127.0.0.1:1', ?, 'hint', ?, 1, 0, 100, 2, 30, '', ?, ?)`,
		"eqa seedance channel "+randomHex(4), fx.app.encryptSecret("sk-eqa-seedance"), jsonText(sdModels), now, now)

	return &eqaMediaFixture{
		eqaApp: fx, channelID: channelID, sdChannelID: sdChannelID,
		videoModel: "eqa-video", textOnlyModel: "eqa-textonly",
		imageModel: "eqa-image", imageTextOnly: "eqa-image-textonly", seedreamModel: "seedream-5.5-i2i",
	}
}

func (mf *eqaMediaFixture) createVideo(token string, extra map[string]any) (int, []byte) {
	payload := map[string]any{
		"channelId": mf.channelID, "modelKey": mf.videoModel, "mode": "text",
		"prompt": "海边日落长镜头", "resolution": "720P", "ratio": "9:16", "duration": 5,
		"references": []any{},
	}
	for k, v := range extra {
		payload[k] = v
	}
	status, raw, _ := mf.do(http.MethodPost, "/api/generations", token, payload)
	return status, raw
}

func (mf *eqaMediaFixture) createImage(token string, extra map[string]any) (int, []byte) {
	payload := map[string]any{
		"channelId": mf.channelID, "modelKey": mf.imageModel,
		"prompt": "一只坐在窗台上的橘猫", "resolution": "1K", "ratio": "1:1",
		"outputFormat": "png", "references": []any{},
	}
	for k, v := range extra {
		payload[k] = v
	}
	status, raw, _ := mf.do(http.MethodPost, "/api/image-generations", token, payload)
	return status, raw
}

func eqaRemoteRefs(kind string, n int) []any {
	out := make([]any, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, map[string]any{
			"url":       fmt.Sprintf("https://refs.example.test/%s-%d.png", kind, i),
			"mediaType": kind,
			"name":      fmt.Sprintf("%s-%d", kind, i),
		})
	}
	return out
}

func TestEdgeQAVideoInputValidationEdges(t *testing.T) {
	mf := eqaNewMediaFixture(t)
	fx := mf.eqaApp

	genCount := func() int64 { return eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM generations") }

	base, baseRaw := mf.createVideo(fx.creatorTok, nil)
	if base != http.StatusCreated {
		t.Fatalf("baseline video create status=%d body=%s, want 201", base, string(baseRaw))
	}
	if n := genCount(); n != 1 {
		t.Fatalf("baseline created %d generations, want 1", n)
	}

	t.Run("malformed_and_extreme_bodies", func(t *testing.T) {
		before := genCount()
		cases := []struct {
			name string
			body string
		}{
			{"truncated_json", `{"channelId":`},
			{"json_array_body", `[]`},
			{"nan_literal", `{"channelId":1,"duration":NaN}`},
			{"huge_exponent_duration", fmt.Sprintf(`{"channelId":%d,"modelKey":"eqa-video","mode":"text","prompt":"测试","resolution":"720P","ratio":"9:16","duration":1e309}`, mf.channelID)},
			{"duration_bool", fmt.Sprintf(`{"channelId":%d,"modelKey":"eqa-video","mode":"text","prompt":"测试","resolution":"720P","ratio":"9:16","duration":true}`, mf.channelID)},
			{"duration_null", fmt.Sprintf(`{"channelId":%d,"modelKey":"eqa-video","mode":"text","prompt":"测试","resolution":"720P","ratio":"9:16","duration":null}`, mf.channelID)},
			{"duration_huge_string", fmt.Sprintf(`{"channelId":%d,"modelKey":"eqa-video","mode":"text","prompt":"测试","resolution":"720P","ratio":"9:16","duration":"999999999999999999999999"}`, mf.channelID)},
		}
		for _, tc := range cases {
			status, raw, _ := fx.do(http.MethodPost, "/api/generations", fx.creatorTok, tc.body)
			if status != http.StatusBadRequest {
				t.Fatalf("%s: status=%d body=%s, want 400", tc.name, status, string(raw))
			}
		}
		if genCount() != before {
			t.Fatalf("malformed calls created generations")
		}
	})

	t.Run("duration_matrix", func(t *testing.T) {
		// string "5" is accepted; lowercase resolution normalizes to upper case.
		status, raw := mf.createVideo(fx.creatorTok, map[string]any{"duration": "5", "resolution": "720p"})
		if status != http.StatusCreated {
			t.Fatalf("duration string 5 / lowercase resolution: status=%d body=%s, want 201", status, string(raw))
		}
		gen, _ := fx.decode(raw)["generation"].(map[string]any)
		if gen == nil || int(gen["duration"].(float64)) != 5 || gen["resolution"] != "720P" {
			t.Fatalf("duration string normalized wrong: %v", gen)
		}
		for _, d := range []any{3, 0, -1, 11, 4.5, "4.0", "abc", "  "} {
			status, raw := mf.createVideo(fx.creatorTok, map[string]any{"duration": d})
			if status != http.StatusBadRequest {
				t.Fatalf("duration=%#v: status=%d body=%s, want 400", d, status, string(raw))
			}
		}
		// Boundary 4 and 10 accepted.
		for _, d := range []any{4, 10, "4", "10"} {
			status, raw := mf.createVideo(fx.creatorTok, map[string]any{"duration": d})
			if status != http.StatusCreated {
				t.Fatalf("duration=%#v: status=%d body=%s, want 201", d, status, string(raw))
			}
		}
	})

	t.Run("field_validation", func(t *testing.T) {
		type tc struct {
			name   string
			extra  map[string]any
			status int
		}
		cases := []tc{
			{"invalid_resolution", map[string]any{"resolution": "4K"}, 400},
			{"invalid_ratio", map[string]any{"ratio": "3:4"}, 400},
			{"invalid_mode", map[string]any{"mode": "bogus"}, 400},
			{"model_mode_mismatch", map[string]any{"modelKey": mf.textOnlyModel, "mode": "omniref", "references": eqaRemoteRefs("image", 1)}, 400},
			{"short_prompt", map[string]any{"prompt": "a"}, 400},
			{"whitespace_prompt", map[string]any{"prompt": "   "}, 400},
			{"prompt_too_long", map[string]any{"prompt": strings.Repeat("长", 8001)}, 400},
			{"missing_model", map[string]any{"modelKey": "no-such-model"}, 400},
			{"missing_channel", map[string]any{"channelId": 999999}, 400},
			{"omniref_no_refs", map[string]any{"mode": "omniref", "references": []any{}}, 400},
			{"omniref_refs_missing", map[string]any{"mode": "omniref", "references": nil}, 400},
			{"omniref_refs_not_array", map[string]any{"mode": "omniref", "references": "https://example.test/a.png"}, 400},
			{"omniref_refs_without_asset_or_url", map[string]any{"mode": "omniref", "references": []any{map[string]any{"assetId": 999999, "mediaType": "image"}}}, 400},
			{"first_last_no_refs", map[string]any{"mode": "first_last", "references": []any{}}, 400},
			{"first_last_video_only", map[string]any{"mode": "first_last", "references": eqaRemoteRefs("video", 1)}, 400},
			{"first_last_three_images", map[string]any{"mode": "first_last", "references": eqaRemoteRefs("image", 3)}, 400},
			{"first_last_two_images_ok", map[string]any{"mode": "first_last", "references": eqaRemoteRefs("image", 2)}, 201},
			{"omniref_remote_image_ok", map[string]any{"mode": "omniref", "references": eqaRemoteRefs("image", 1)}, 201},
			{"omniref_ftp_ref_rejected", map[string]any{"mode": "omniref", "references": []any{map[string]any{"url": "ftp://example.test/a.png", "mediaType": "image"}}}, 400},
			{"text_mode_ignores_refs", map[string]any{"mode": "text", "references": "garbage"}, 201},
		}
		for _, c := range cases {
			status, raw := mf.createVideo(fx.creatorTok, c.extra)
			if status != c.status {
				t.Fatalf("%s: status=%d body=%s, want %d", c.name, status, string(raw), c.status)
			}
		}
	})

	t.Run("seedance20_reference_limits", func(t *testing.T) {
		sdBase := map[string]any{"channelId": mf.sdChannelID, "modelKey": "sd20", "mode": "omniref", "resolution": "720P", "ratio": "9:16", "duration": 5, "prompt": "多模态参考测试"}
		call := func(refs []any) (int, []byte) {
			payload := map[string]any{}
			for k, v := range sdBase {
				payload[k] = v
			}
			payload["references"] = refs
			status, raw, _ := fx.do(http.MethodPost, "/api/generations", fx.creatorTok, payload)
			return status, raw
		}
		if status, raw := call(eqaRemoteRefs("image", 10)); status != http.StatusBadRequest {
			t.Fatalf("Seedance 2.0 with 10 images: status=%d body=%s, want 400", status, string(raw))
		}
		if status, raw := call(eqaRemoteRefs("image", 9)); status != http.StatusCreated {
			t.Fatalf("Seedance 2.0 with 9 images: status=%d body=%s, want 201", status, string(raw))
		}
		if status, raw := call(eqaRemoteRefs("video", 4)); status != http.StatusBadRequest {
			t.Fatalf("Seedance 2.0 with 4 videos: status=%d body=%s, want 400", status, string(raw))
		}
		if status, raw := call(eqaRemoteRefs("audio", 4)); status != http.StatusBadRequest {
			t.Fatalf("Seedance 2.0 with 4 audios: status=%d body=%s, want 400", status, string(raw))
		}
		combo := append(append(eqaRemoteRefs("image", 9), eqaRemoteRefs("video", 3)...), eqaRemoteRefs("audio", 3)...)
		if status, raw := call(combo); status != http.StatusCreated {
			t.Fatalf("Seedance 2.0 with 9 images + 3 videos + 3 audios: status=%d body=%s, want 201", status, string(raw))
		}
	})

	t.Run("pricing_and_credits", func(t *testing.T) {
		// Zero-credit creator cannot create a paid task or go negative.
		poorID := auditInsertUser(t, fx.app, "9104", "eqa-poor@example.test", "creator")
		if _, err := fx.app.execSQL("UPDATE users SET credits = 0 WHERE id = ?", poorID); err != nil {
			t.Fatalf("zero credits: %v", err)
		}
		poorTok := boundsToken(t, fx.app, poorID, "eqa-poor@example.test", "creator")
		before := genCount()
		if status, raw := mf.createVideo(poorTok, nil); status != http.StatusPaymentRequired {
			t.Fatalf("zero-credit create status=%d body=%s, want 402", status, string(raw))
		}
		if genCount() != before {
			t.Fatalf("zero-credit create still inserted generation")
		}
		row, _, _ := fx.app.queryRow("SELECT credits FROM users WHERE id = ?", poorID)
		if rowInt(row, "credits") != 0 {
			t.Fatalf("poor user credits = %d, want 0", rowInt(row, "credits"))
		}
	})
}

func TestEdgeQAImageInputValidationEdges(t *testing.T) {
	mf := eqaNewMediaFixture(t)
	fx := mf.eqaApp

	base, baseRaw := mf.createImage(fx.creatorTok, nil)
	if base != http.StatusCreated {
		t.Fatalf("baseline image create status=%d body=%s, want 201", base, string(baseRaw))
	}

	type imgCase struct {
		name   string
		extra  map[string]any
		status int
	}
	cases := []imgCase{
		{"invalid_output_format", map[string]any{"outputFormat": "bmp"}, 400},
		{"invalid_resolution", map[string]any{"resolution": "4K"}, 400},
		{"invalid_ratio", map[string]any{"ratio": "3:4"}, 400},
		{"short_prompt", map[string]any{"prompt": "猫"}, 400},
		{"prompt_too_long", map[string]any{"prompt": strings.Repeat("画", 8001)}, 400},
		{"missing_model", map[string]any{"modelKey": "no-such-image-model"}, 400},
		{"missing_channel", map[string]any{"channelId": 999999}, 400},
		{"over_max_refs", map[string]any{"references": eqaRemoteRefs("image", 3)}, 400},
		{"at_max_refs_ok", map[string]any{"references": eqaRemoteRefs("image", 2)}, 201},
		{"refs_on_text_only_model", map[string]any{"modelKey": mf.imageTextOnly, "references": eqaRemoteRefs("image", 1)}, 400},
		{"jpg_alias_normalizes_to_jpeg", map[string]any{"outputFormat": "JPG"}, 201},
		{"transparent_ignored_when_unsupported", map[string]any{"transparent": true}, 201},
		{"seedream_transparent_png_ok", map[string]any{"modelKey": mf.seedreamModel, "resolution": "1.5k", "outputFormat": "png", "transparent": true}, 201},
		{"seedream_eleven_refs_rejected", map[string]any{"modelKey": mf.seedreamModel, "references": eqaRemoteRefs("image", 11)}, 400},
		{"seedream_ten_refs_ok", map[string]any{"modelKey": mf.seedreamModel, "references": eqaRemoteRefs("image", 10)}, 201},
	}
	for _, c := range cases {
		status, raw := mf.createImage(fx.creatorTok, c.extra)
		if status != c.status {
			t.Fatalf("%s: status=%d body=%s, want %d", c.name, status, string(raw), c.status)
		}
		if c.name == "jpg_alias_normalizes_to_jpeg" && status == 201 {
			gen, _ := fx.decode(raw)["generation"].(map[string]any)
			if gen == nil || gen["outputFormat"] != "jpeg" {
				t.Fatalf("jpg alias stored outputFormat=%v, want jpeg", gen)
			}
		}
		if c.name == "transparent_ignored_when_unsupported" && status == 201 {
			gen, _ := fx.decode(raw)["generation"].(map[string]any)
			if gen == nil || gen["transparent"] != false {
				t.Fatalf("transparent on unsupported model stored %v, want false", gen["transparent"])
			}
		}
		if c.name == "seedream_transparent_png_ok" && status == 201 {
			gen, _ := fx.decode(raw)["generation"].(map[string]any)
			if gen == nil || gen["transparent"] != true || gen["resolution"] != "1.5K" || gen["outputFormat"] != "png" {
				t.Fatalf("seedream transparent generation wrong: %v", gen)
			}
		}
	}

	t.Run("malformed_image_json", func(t *testing.T) {
		for _, body := range []string{`{"prompt":`, `[]`, `{"channelId":"x","prompt":"测试"}`, `{"channelId":1,"prompt":"测试","references":"not-array"}`} {
			status, raw, _ := fx.do(http.MethodPost, "/api/image-generations", fx.creatorTok, body)
			if status != http.StatusBadRequest {
				t.Fatalf("image malformed body %s: status=%d body=%s, want 400", body, status, string(raw))
			}
		}
	})

	t.Run("zero_credit_image_task", func(t *testing.T) {
		poorID := auditInsertUser(t, fx.app, "9105", "eqa-poor-img@example.test", "creator")
		if _, err := fx.app.execSQL("UPDATE users SET credits = 0 WHERE id = ?", poorID); err != nil {
			t.Fatalf("zero credits: %v", err)
		}
		poorTok := boundsToken(t, fx.app, poorID, "eqa-poor-img@example.test", "creator")
		before := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM image_generations")
		if status, raw := mf.createImage(poorTok, nil); status != http.StatusPaymentRequired {
			t.Fatalf("zero-credit image status=%d body=%s, want 402", status, string(raw))
		}
		if after := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM image_generations"); after != before {
			t.Fatalf("zero-credit image create inserted a row: %d -> %d", before, after)
		}
	})
}

// ---------- agent API scope boundaries & cross-user actions ----------

func eqaInsertAgentKeyScopes(t *testing.T, app *App, id string, userID int64, token, scopesJSON string) {
	t.Helper()
	prefix := token
	if len(prefix) > 12 {
		prefix = prefix[:12]
	}
	if _, err := app.execSQL(`INSERT INTO agent_keys (id, user_id, name, token_hash, prefix, scopes_json, created_at, expires_at)
		VALUES (?, ?, 'eqa scoped key', ?, ?, ?, ?, ?)`,
		id, userID, auditSHA256Hex(token), prefix, scopesJSON, nowISO(), time.Now().UTC().Add(time.Hour).Format(time.RFC3339)); err != nil {
		t.Fatalf("insert scoped agent key %s: %v", id, err)
	}
}

func eqaRawRequest(client *http.Client, method, rawURL, token string, body any, headers map[string]string) (int, []byte, http.Header, error) {
	var reader io.Reader
	switch v := body.(type) {
	case nil:
	case string:
		reader = strings.NewReader(v)
	case []byte:
		reader = bytes.NewReader(v)
	default:
		data, err := json.Marshal(v)
		if err != nil {
			return 0, nil, nil, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, rawURL, reader)
	if err != nil {
		return 0, nil, nil, err
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw, resp.Header, nil
}

func TestEdgeQAAgentScopesAndIdempotency(t *testing.T) {
	mf := eqaNewMediaFixture(t)
	fx := mf.eqaApp

	readTok := "mgk_eqa_read_" + randomHex(12)
	writeTok := "mgk_eqa_write_" + randomHex(12)
	genTok := "mgk_eqa_gen_" + randomHex(12)
	allTok := "mgk_eqa_all_" + randomHex(12)
	otherGenTok := "mgk_eqa_othergen_" + randomHex(12)
	eqaInsertAgentKeyScopes(t, fx.app, newID("akr"), fx.creatorID, readTok, `["read"]`)
	eqaInsertAgentKeyScopes(t, fx.app, newID("akw"), fx.creatorID, writeTok, `["write"]`)
	eqaInsertAgentKeyScopes(t, fx.app, newID("akg"), fx.creatorID, genTok, `["generate"]`)
	eqaInsertAgentKeyScopes(t, fx.app, newID("aka"), fx.adminID, allTok, `["read","write","generate"]`)
	eqaInsertAgentKeyScopes(t, fx.app, newID("ako"), fx.otherID, otherGenTok, `["generate"]`)

	call := func(method, path, token string, body any, headers map[string]string) (int, []byte, http.Header) {
		t.Helper()
		status, raw, hdr, err := eqaRawRequest(http.DefaultClient, method, fx.ts.URL+path, token, body, headers)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return status, raw, hdr
	}

	// Scope enforcement on capabilities and reads.
	if status, raw, _ := call(http.MethodGet, "/api/agent/v1/capabilities", writeTok, nil, nil); status != http.StatusForbidden {
		t.Fatalf("write-only key capabilities status=%d body=%s, want 403", status, string(raw))
	}
	status, raw, _ := call(http.MethodGet, "/api/agent/v1/capabilities", readTok, nil, nil)
	if status != http.StatusOK {
		t.Fatalf("read-only key capabilities status=%d body=%s, want 200", status, string(raw))
	}
	if caps := fx.decode(raw); caps["deletion"] != false {
		t.Fatalf("agent capabilities deletion=%v, want false", caps["deletion"])
	}
	if status, raw, _ := call(http.MethodPost, "/api/agent/v1/projects", readTok, map[string]any{"title": "nope"}, nil); status != http.StatusForbidden {
		t.Fatalf("read-only key project create status=%d body=%s, want 403", status, string(raw))
	}
	if status, raw, _ := call(http.MethodGet, "/api/agent/v1/projects", writeTok, nil, nil); status != http.StatusForbidden {
		t.Fatalf("write-only key project list status=%d body=%s, want 403", status, string(raw))
	}
	if status, raw, _ := call(http.MethodPost, "/api/agent/v1/generations", writeTok, map[string]any{}, nil); status != http.StatusForbidden {
		t.Fatalf("write-only key generation POST status=%d body=%s, want 403", status, string(raw))
	}

	// Write scope creates a project and episode; generate scope cannot mutate it.
	if status, raw, _ := call(http.MethodPost, "/api/agent/v1/projects", writeTok, map[string]any{"title": "agent-made project"}, nil); status != http.StatusCreated {
		t.Fatalf("write key project create status=%d body=%s, want 201", status, string(raw))
	}
	var pid int64
	if row, ok, _ := fx.app.queryRow("SELECT id, owner_id FROM projects WHERE title = 'agent-made project'"); !ok {
		t.Fatalf("agent-created project missing")
	} else {
		pid = rowInt(row, "id")
		if rowInt(row, "owner_id") != fx.creatorID {
			t.Fatalf("agent-created project owner=%d, want key owner %d", rowInt(row, "owner_id"), fx.creatorID)
		}
	}
	if status, raw, _ := call(http.MethodPost, fmt.Sprintf("/api/agent/v1/projects/%d/episodes", pid), writeTok, map[string]any{"title": "agent episode"}, nil); status != http.StatusCreated {
		t.Fatalf("write key episode create status=%d body=%s, want 201", status, string(raw))
	}
	if status, raw, _ := call(http.MethodPatch, fmt.Sprintf("/api/agent/v1/projects/%d", pid), genTok, map[string]any{"title": "hijacked"}, nil); status != http.StatusForbidden {
		t.Fatalf("generate-only key project patch status=%d body=%s, want 403", status, string(raw))
	}
	if row, _, _ := fx.app.queryRow("SELECT title FROM projects WHERE id = ?", pid); str(row, "title") != "agent-made project" {
		t.Fatalf("forbidden generate-key patch changed project title to %q", str(row, "title"))
	}

	// Generate scope: Idempotency-Key is mandatory, replays are deduplicated.
	genBody := map[string]any{
		"channelId": mf.channelID, "modelKey": mf.videoModel, "mode": "text",
		"prompt": "agent 幂等测试镜头", "resolution": "720P", "ratio": "9:16", "duration": 5,
	}
	if status, raw, _ := call(http.MethodPost, "/api/agent/v1/generations", genTok, genBody, nil); status != http.StatusBadRequest {
		t.Fatalf("agent generation without Idempotency-Key status=%d body=%s, want 400", status, string(raw))
	}
	creditsBeforeRow, _, _ := fx.app.queryRow("SELECT credits FROM users WHERE id = ?", fx.creatorID)
	creditsBefore := rowInt(creditsBeforeRow, "credits")
	idemHeaders := map[string]string{"Idempotency-Key": "eqa-idem-" + randomHex(8)}
	status, raw, hdr := call(http.MethodPost, "/api/agent/v1/generations", genTok, genBody, idemHeaders)
	if status != http.StatusCreated {
		t.Fatalf("agent generation status=%d body=%s, want 201", status, string(raw))
	}
	firstGen, _ := fx.decode(raw)["generation"].(map[string]any)
	if firstGen == nil || strAny(firstGen["id"]) == "" {
		t.Fatalf("agent generation missing id: %s", string(raw))
	}
	genID := strAny(firstGen["id"])
	if hdr.Get("Idempotency-Replayed") != "" {
		t.Fatalf("first response unexpectedly marked replayed")
	}
	status, raw, hdr = call(http.MethodPost, "/api/agent/v1/generations", genTok, genBody, idemHeaders)
	if status != http.StatusCreated || hdr.Get("Idempotency-Replayed") != "true" {
		t.Fatalf("idempotent replay status=%d header=%q body=%s, want 201 + replayed", status, hdr.Get("Idempotency-Replayed"), string(raw))
	}
	replayGen, _ := fx.decode(raw)["generation"].(map[string]any)
	if replayGen == nil || strAny(replayGen["id"]) != genID {
		t.Fatalf("idempotent replay returned different generation: %v vs %s", replayGen, genID)
	}
	changed := map[string]any{}
	for k, v := range genBody {
		changed[k] = v
	}
	changed["prompt"] = "不同的提示词内容"
	if status, raw, _ := call(http.MethodPost, "/api/agent/v1/generations", genTok, changed, idemHeaders); status != http.StatusConflict {
		t.Fatalf("idempotency key reuse with different body status=%d body=%s, want 409", status, string(raw))
	}
	if n := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM generations WHERE user_id = ?", fx.creatorID); n != 1 {
		t.Fatalf("idempotent agent flow created %d generations, want 1", n)
	}
	creditsAfterRow, _, _ := fx.app.queryRow("SELECT credits FROM users WHERE id = ?", fx.creatorID)
	if got := rowInt(creditsAfterRow, "credits"); got != creditsBefore-250 {
		t.Fatalf("agent idempotent generation charged credits %d -> %d, want delta -250", creditsBefore, got)
	}

	// Agent key is not a JWT and cannot be used on the cookie/JWT API or admin API.
	if status, _, _ := call(http.MethodGet, "/api/projects", allTok, nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("agent key on JWT API status=%d, want 401", status)
	}
	if status, raw, _ := call(http.MethodGet, "/api/agent/v1/admin/overview", allTok, nil, nil); status != http.StatusForbidden {
		t.Fatalf("agent key on admin overview status=%d body=%s, want 403", status, string(raw))
	}
	if status, _, _ := call(http.MethodDelete, fmt.Sprintf("/api/agent/v1/projects/%d", pid), allTok, nil, nil); status != http.StatusForbidden {
		t.Fatalf("all-scope agent DELETE project status=%d, want 403", status)
	}
	if !eqaRowExists(t, fx.app, "projects", strconv.FormatInt(pid, 10)) {
		t.Fatalf("agent DELETE removed project")
	}

	// Path-confusion attempts must never reach admin handlers or the agent-key routes.
	t.Run("agent_path_confusion", func(t *testing.T) {
		noRedirect := &http.Client{
			Timeout:       15 * time.Second,
			CheckRedirect: func(req *http.Request, via []*http.Request) error { return http.ErrUseLastResponse },
		}
		targetUser := fx.otherID
		otherKeyID := "ak_eqa_confuse_" + randomHex(5)
		otherKeyTok := "mgk_eqa_confuse_" + randomHex(10)
		eqaInsertAgentKeyScopes(t, fx.app, otherKeyID, fx.otherID, otherKeyTok, `["read"]`)
		attempts := []struct {
			method string
			path   string
			body   any
		}{
			{http.MethodDelete, fmt.Sprintf("/api/agent/v1/projects/1/..%%2f..%%2fadmin/users/%d", targetUser), nil},
			{http.MethodDelete, fmt.Sprintf("/api/agent/v1/projects/1/../../admin/users/%d", targetUser), nil},
			{http.MethodDelete, fmt.Sprintf("/api/agent/v1/..%%2fadmin/users/%d", targetUser), nil},
			{http.MethodPost, "/api/agent/v1/projects/1/episodes/../../admin/users", map[string]any{"email": "x@example.test"}},
			{http.MethodPatch, fmt.Sprintf("/api/agent/v1/projects/1/../../admin/users/%d", targetUser), map[string]any{"role": "admin"}},
			{http.MethodPatch, fmt.Sprintf("/api/agent/v1/../../admin/users/%d", targetUser), map[string]any{"role": "admin"}},
			{http.MethodDelete, "/api/agent/v1/agent-keys/" + otherKeyID, nil},
			{http.MethodPost, "/api/agent/v1/agent-keys/" + otherKeyID, map[string]any{}},
		}
		for _, a := range attempts {
			status, raw, _, err := eqaRawRequest(noRedirect, a.method, fx.ts.URL+a.path, allTok, a.body, nil)
			if err != nil {
				t.Fatalf("path-confusion %s %s: %v", a.method, a.path, err)
			}
			if status < 300 && status >= 200 {
				t.Fatalf("path-confusion %s %s unexpectedly succeeded: %d %s", a.method, a.path, status, string(raw))
			}
			if status != http.StatusForbidden {
				t.Logf("path-confusion %s %s -> %d %s", a.method, a.path, status, string(raw))
			}
		}
		urow, ok, _ := fx.app.queryRow("SELECT role, status FROM users WHERE id = ?", targetUser)
		if !ok || str(urow, "role") != "creator" || str(urow, "status") != "active" {
			t.Fatalf("path-confusion mutated target user: ok=%v row=%v", ok, urow)
		}
		krow, ok, _ := fx.app.queryRow("SELECT revoked_at FROM agent_keys WHERE id = ?", otherKeyID)
		if !ok || strings.TrimSpace(str(krow, "revoked_at")) != "" {
			t.Fatalf("path-confusion touched other agent key: ok=%v row=%v", ok, krow)
		}
		// Method override headers are not honored.
		status, raw, _ := call(http.MethodPost, fmt.Sprintf("/api/agent/v1/projects/%d", pid), allTok, map[string]any{"title": "override"}, map[string]string{"X-HTTP-Method-Override": "DELETE"})
		if status == http.StatusOK {
			if !eqaRowExists(t, fx.app, "projects", strconv.FormatInt(pid, 10)) {
				t.Fatalf("method-override deleted project: %s", string(raw))
			}
		}
	})
}

func strAny(v any) string {
	s, _ := v.(string)
	return s
}

func TestEdgeQACrossUserTaskBoundaries(t *testing.T) {
	mf := eqaNewMediaFixture(t)
	fx := mf.eqaApp

	// Cross-user cancel / retry on a video generation.
	status, raw := mf.createVideo(fx.creatorTok, nil)
	if status != http.StatusCreated {
		t.Fatalf("create generation status=%d body=%s", status, string(raw))
	}
	gen, _ := fx.decode(raw)["generation"].(map[string]any)
	genID := strAny(gen["id"])
	if genID == "" {
		t.Fatalf("missing generation id: %s", string(raw))
	}
	if status, raw, _ := fx.do(http.MethodPost, "/api/generations/"+genID+"/cancel", fx.otherTok, map[string]any{}); status != http.StatusForbidden {
		t.Fatalf("other creator cancel status=%d body=%s, want 403", status, string(raw))
	}
	if status, raw, _ := fx.do(http.MethodPost, "/api/generations/"+genID+"/retry", fx.otherTok, map[string]any{}); status != http.StatusForbidden {
		t.Fatalf("other creator retry status=%d body=%s, want 403", status, string(raw))
	}
	otherGenTok := "mgk_eqa_othergen2_" + randomHex(12)
	eqaInsertAgentKeyScopes(t, fx.app, newID("ako"), fx.otherID, otherGenTok, `["generate"]`)
	if status, raw, _, err := eqaRawRequest(http.DefaultClient, http.MethodPost, fx.ts.URL+"/api/agent/v1/generations/"+genID+"/cancel", otherGenTok, nil, nil); err != nil || status != http.StatusForbidden {
		t.Fatalf("other user's agent cancel status=%d err=%v body=%s, want 403", status, err, string(raw))
	}
	row, _, _ := fx.app.queryRow("SELECT status FROM generations WHERE id = ?", genID)
	if str(row, "status") != "queued" {
		t.Fatalf("generation status after denied cancels = %q, want queued", str(row, "status"))
	}
	// Owner can cancel and is refunded.
	beforeRow, _, _ := fx.app.queryRow("SELECT credits FROM users WHERE id = ?", fx.creatorID)
	creditsAfterCreate := rowInt(beforeRow, "credits")
	if status, raw, _ := fx.do(http.MethodPost, "/api/generations/"+genID+"/cancel", fx.creatorTok, map[string]any{}); status != http.StatusOK {
		t.Fatalf("owner cancel status=%d body=%s, want 200", status, string(raw))
	}
	row, _, _ = fx.app.queryRow("SELECT status, refunded FROM generations WHERE id = ?", genID)
	if str(row, "status") != "canceled" || !rowBool(row, "refunded") {
		t.Fatalf("owner cancel result status=%q refunded=%v, want canceled/true", str(row, "status"), rowBool(row, "refunded"))
	}
	afterRow, _, _ := fx.app.queryRow("SELECT credits FROM users WHERE id = ?", fx.creatorID)
	if got := rowInt(afterRow, "credits"); got != creditsAfterCreate+250 {
		t.Fatalf("owner cancel refund credits %d -> %d, want +250", creditsAfterCreate, got)
	}

	// Cross-user image-generation cancel/retry.
	status, raw = mf.createImage(fx.creatorTok, nil)
	if status != http.StatusCreated {
		t.Fatalf("create image generation status=%d body=%s", status, string(raw))
	}
	imgGen, _ := fx.decode(raw)["generation"].(map[string]any)
	imgID := strAny(imgGen["id"])
	if imgID == "" {
		t.Fatalf("missing image generation id: %s", string(raw))
	}
	if status, raw, _ := fx.do(http.MethodPost, "/api/image-generations/"+imgID+"/cancel", fx.otherTok, map[string]any{}); status != http.StatusForbidden {
		t.Fatalf("other creator image cancel status=%d body=%s, want 403", status, string(raw))
	}
	if status, raw, _ := fx.do(http.MethodPost, "/api/image-generations/"+imgID+"/retry", fx.otherTok, map[string]any{}); status != http.StatusForbidden {
		t.Fatalf("other creator image retry status=%d body=%s, want 403", status, string(raw))
	}

	// save-asset on someone else's finished image generation.
	saveID := "img_eqa_save_" + randomHex(5)
	eqaWriteStorage(t, fx.app, "outputs/images/"+saveID+".png", string(eqaPNG(t, 24, 24)))
	fx.insertImageGeneration(saveID, fx.creatorID, "succeeded", "outputs/images/"+saveID+".png")
	assetsBefore := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM assets")
	if status, raw, _ := fx.do(http.MethodPost, "/api/image-generations/"+saveID+"/save-asset", fx.otherTok, map[string]any{"category": "other", "name": "stolen"}); status != http.StatusForbidden {
		t.Fatalf("other creator save-asset status=%d body=%s, want 403", status, string(raw))
	}
	if n := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM assets"); n != assetsBefore {
		t.Fatalf("denied save-asset created asset row: %d -> %d", assetsBefore, n)
	}
	if status, raw, _ := fx.do(http.MethodPost, "/api/image-generations/"+saveID+"/save-asset", fx.creatorTok, map[string]any{"category": "scene", "name": "owner copy"}); status != http.StatusCreated {
		t.Fatalf("owner save-asset status=%d body=%s, want 201", status, string(raw))
	}
	if status, raw, _ := fx.do(http.MethodPost, "/api/image-generations/"+saveID+"/save-asset", fx.adminTok, map[string]any{"category": "prop", "name": "admin copy"}); status != http.StatusCreated {
		t.Fatalf("admin save-asset status=%d body=%s, want 201", status, string(raw))
	}
	if n := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM assets"); n != assetsBefore+2 {
		t.Fatalf("save-asset asset count = %d, want %d", n, assetsBefore+2)
	}
	// Missing generation id: 404, no 500.
	if status, raw, _ := fx.do(http.MethodPost, "/api/image-generations/nope/save-asset", fx.creatorTok, map[string]any{"category": "other"}); status != http.StatusNotFound {
		t.Fatalf("save-asset missing generation status=%d body=%s, want 404", status, string(raw))
	}

	// Disabling a user invalidates both JWT and agent keys immediately.
	disabledTok := "mgk_eqa_disabled_" + randomHex(12)
	eqaInsertAgentKeyScopes(t, fx.app, newID("akd"), fx.otherID, disabledTok, `["read"]`)
	if _, err := fx.app.execSQL("UPDATE users SET status = 'disabled' WHERE id = ?", fx.otherID); err != nil {
		t.Fatalf("disable other user: %v", err)
	}
	if status, raw, _ := fx.do(http.MethodGet, "/api/projects", fx.otherTok, nil); status != http.StatusUnauthorized {
		t.Fatalf("disabled user JWT status=%d body=%s, want 401", status, string(raw))
	}
	if status, _ := auditAgentCapabilities(t, fx.ts.URL, disabledTok); status != http.StatusUnauthorized {
		t.Fatalf("disabled user's agent key status=%d, want 401", status)
	}
}

// ---------- concurrency / idempotency / seed ----------

func eqaConcurrentDelete(fx *eqaApp, paths [2]string) [2]int {
	client := &http.Client{Timeout: 20 * time.Second}
	start := make(chan struct{})
	out := [2]int{}
	var wg sync.WaitGroup
	for i, p := range paths {
		wg.Add(1)
		go func(i int, p string) {
			defer wg.Done()
			<-start
			req, err := http.NewRequest(http.MethodDelete, fx.ts.URL+p, nil)
			if err != nil {
				out[i] = -1
				return
			}
			req.Header.Set("Authorization", "Bearer "+fx.adminTok)
			resp, err := client.Do(req)
			if err != nil {
				out[i] = -1
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			out[i] = resp.StatusCode
		}(i, p)
	}
	close(start)
	wg.Wait()
	return out
}

func TestEdgeQAConcurrentLastResourceDelete(t *testing.T) {
	fx := eqaNewFixture(t)
	const rounds = 15

	t.Run("channels", func(t *testing.T) {
		for round := 0; round < rounds; round++ {
			if _, err := fx.app.execSQL("DELETE FROM channels"); err != nil {
				t.Fatalf("clear channels: %v", err)
			}
			c1 := fx.insertChannel("race-ch-a-"+randomHex(4), "demo", "[]")
			c2 := fx.insertChannel("race-ch-b-"+randomHex(4), "demo", "[]")
			statuses := eqaConcurrentDelete(fx, [2]string{
				fmt.Sprintf("/api/admin/channels/%d", c1),
				fmt.Sprintf("/api/admin/channels/%d", c2),
			})
			remaining := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM channels")
			if remaining < 1 {
				t.Fatalf("round %d: concurrent delete of the last two channels left %d rows (statuses %v)", round, remaining, statuses)
			}
			if statuses[0] == http.StatusOK && statuses[1] == http.StatusOK {
				t.Fatalf("round %d: both last-channel deletes succeeded (statuses %v, remaining %d)", round, statuses, remaining)
			}
		}
	})

	t.Run("llm_channels", func(t *testing.T) {
		for round := 0; round < rounds; round++ {
			if _, err := fx.app.execSQL("DELETE FROM llm_channels"); err != nil {
				t.Fatalf("clear llm channels: %v", err)
			}
			l1 := fx.insertLlmChannel("race-llm-a-" + randomHex(4))
			l2 := fx.insertLlmChannel("race-llm-b-" + randomHex(4))
			statuses := eqaConcurrentDelete(fx, [2]string{
				fmt.Sprintf("/api/admin/llm-channels/%d", l1),
				fmt.Sprintf("/api/admin/llm-channels/%d", l2),
			})
			remaining := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM llm_channels")
			if remaining < 1 {
				t.Fatalf("round %d: concurrent delete of the last two llm channels left %d rows (statuses %v)", round, remaining, statuses)
			}
			if statuses[0] == http.StatusOK && statuses[1] == http.StatusOK {
				t.Fatalf("round %d: both last-llm-channel deletes succeeded (statuses %v, remaining %d)", round, statuses, remaining)
			}
		}
	})

	t.Run("episodes", func(t *testing.T) {
		for round := 0; round < rounds; round++ {
			pid := fx.insertProject(fx.creatorID, "race project ep "+randomHex(4))
			e1 := fx.insertEpisode(pid, 1)
			e2 := fx.insertEpisode(pid, 2)
			fx.insertShot(e1, "E01-F001", "s", 1)
			fx.insertShot(e2, "E02-F001", "s", 1)
			statuses := eqaConcurrentDelete(fx, [2]string{
				fmt.Sprintf("/api/episodes/%d", e1),
				fmt.Sprintf("/api/episodes/%d", e2),
			})
			remaining := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM episodes WHERE project_id = ?", pid)
			if remaining < 1 {
				t.Fatalf("round %d: concurrent delete of the last two episodes left %d rows (statuses %v)", round, remaining, statuses)
			}
			if statuses[0] == http.StatusOK && statuses[1] == http.StatusOK {
				t.Fatalf("round %d: both last-episode deletes succeeded (statuses %v, remaining %d)", round, statuses, remaining)
			}
		}
	})

	t.Run("shots", func(t *testing.T) {
		for round := 0; round < rounds; round++ {
			pid := fx.insertProject(fx.creatorID, "race project shot "+randomHex(4))
			eid := fx.insertEpisode(pid, 1)
			s1 := fx.insertShot(eid, "E01-F001", "a", 1)
			s2 := fx.insertShot(eid, "E01-F002", "b", 2)
			statuses := eqaConcurrentDelete(fx, [2]string{
				fmt.Sprintf("/api/shots/%d", s1),
				fmt.Sprintf("/api/shots/%d", s2),
			})
			remaining := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM shots WHERE episode_id = ?", eid)
			// Deleting the last shot is allowed, so both concurrent deletes succeed and the episode stays with zero shots.
			if remaining != 0 || statuses[0] != http.StatusOK || statuses[1] != http.StatusOK {
				t.Fatalf("round %d: shot deletes statuses %v remaining %d, want both 200 and zero shots", round, statuses, remaining)
			}
			if !eqaRowExists(t, fx.app, "episodes", strconv.FormatInt(eid, 10)) {
				t.Fatalf("round %d: deleting all shots removed the episode", round)
			}
		}
	})
}

func TestEdgeQACoreEpisodeStructureEdges(t *testing.T) {
	fx := eqaNewFixture(t)
	status, raw, _ := fx.do(http.MethodPost, "/api/projects", fx.creatorTok, map[string]any{"title": "eqa structure project"})
	if status != http.StatusCreated {
		t.Fatalf("create project status=%d body=%s, want 201", status, string(raw))
	}
	row, ok, _ := fx.app.queryRow("SELECT id FROM projects WHERE title = 'eqa structure project'")
	if !ok {
		t.Fatalf("created project missing")
	}
	pid := rowInt(row, "id")

	// Duplicate episode titles are allowed with distinct numbers (documents current contract).
	for i := 0; i < 2; i++ {
		if status, raw, _ := fx.do(http.MethodPost, fmt.Sprintf("/api/projects/%d/episodes", pid), fx.creatorTok, map[string]any{"title": "同名分集"}); status != http.StatusCreated {
			t.Fatalf("duplicate-title episode create #%d status=%d body=%s, want 201", i, status, string(raw))
		}
	}
	if n := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM episodes WHERE project_id = ? AND title = '同名分集'", pid); n != 2 {
		t.Fatalf("duplicate-title episodes count=%d, want 2", n)
	}
	// Creating an episode must not auto-create any shot; shots are added explicitly.
	if n := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = ? AND e.title = '同名分集'", pid); n != 0 {
		t.Fatalf("new episodes auto-created %d shot(s), want 0", n)
	}
	// Empty/omitted title falls back; overlong title truncates to 40 runes.
	if status, raw, _ := fx.do(http.MethodPost, fmt.Sprintf("/api/projects/%d/episodes", pid), fx.creatorTok, map[string]any{}); status != http.StatusCreated {
		t.Fatalf("episode create without title status=%d body=%s, want 201", status, string(raw))
	}
	longTitle := strings.Repeat("集", 60)
	if status, raw, _ := fx.do(http.MethodPost, fmt.Sprintf("/api/projects/%d/episodes", pid), fx.creatorTok, map[string]any{"title": longTitle}); status != http.StatusCreated {
		t.Fatalf("episode create with long title status=%d body=%s, want 201 (truncated)", status, string(raw))
	}
	row, _, _ = fx.app.queryRow("SELECT title, LENGTH(title) AS n FROM episodes WHERE project_id = ? ORDER BY id DESC LIMIT 1", pid)
	if got := coreRuneLen(str(row, "title")); got != 40 {
		t.Fatalf("long episode title stored rune length=%d, want 40", got)
	}
	// Rename validation: blank and >50 runes rejected; 50 runes accepted.
	var eid int64
	if er, ok, _ := fx.app.queryRow("SELECT id FROM episodes WHERE project_id = ? ORDER BY id LIMIT 1", pid); ok {
		eid = rowInt(er, "id")
	}
	for _, bad := range []string{"", "   ", strings.Repeat("改", 51)} {
		if status, raw, _ := fx.do(http.MethodPatch, fmt.Sprintf("/api/episodes/%d", eid), fx.creatorTok, map[string]any{"title": bad}); status != http.StatusBadRequest {
			t.Fatalf("episode rename invalid title len=%d status=%d body=%s, want 400", coreRuneLen(bad), status, string(raw))
		}
	}
	if status, raw, _ := fx.do(http.MethodPatch, fmt.Sprintf("/api/episodes/%d", eid), fx.creatorTok, map[string]any{"title": strings.Repeat("改", 50)}); status != http.StatusOK {
		t.Fatalf("episode rename 50-rune title status=%d body=%s, want 200", status, string(raw))
	}

	// Concurrent episode creation must never lose updates or fail spuriously.
	const workers = 6
	start := make(chan struct{})
	statuses := make([]int, workers)
	bodies := make([]string, workers)
	var wg sync.WaitGroup
	client := &http.Client{Timeout: 20 * time.Second}
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			payload, _ := json.Marshal(map[string]any{"title": fmt.Sprintf("并发分集-%d", i)})
			req, err := http.NewRequest(http.MethodPost, fmt.Sprintf("%s/api/projects/%d/episodes", fx.ts.URL, pid), bytes.NewReader(payload))
			if err != nil {
				statuses[i] = -1
				return
			}
			req.Header.Set("Authorization", "Bearer "+fx.creatorTok)
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				statuses[i] = -1
				return
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			statuses[i] = resp.StatusCode
			bodies[i] = string(body)
		}(i)
	}
	close(start)
	wg.Wait()
	for i, st := range statuses {
		if st != http.StatusCreated {
			t.Fatalf("concurrent episode create #%d status=%d body=%s, want 201 (all statuses=%v)", i, st, bodies[i], statuses)
		}
	}
	total := eqaCount(t, fx.app, "SELECT COUNT(*) AS n FROM episodes WHERE project_id = ?", pid)
	distinct := eqaCount(t, fx.app, "SELECT COUNT(DISTINCT number) AS n FROM episodes WHERE project_id = ?", pid)
	if total != distinct || total != 11 {
		t.Fatalf("concurrent episode creation left total=%d distinct-numbers=%d, want 11/11", total, distinct)
	}
}

func TestEdgeQASeedAndMigrationRepeatable(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("first seedDatabase: %v", err)
	}
	tables := []string{"users", "channels", "llm_channels", "prompt_templates", "skills", "assets", "settings"}
	countsAfterFirst := map[string]int64{}
	for _, table := range tables {
		countsAfterFirst[table] = eqaCount(t, app, "SELECT COUNT(*) AS n FROM "+table)
	}
	if countsAfterFirst["users"] < 1 || countsAfterFirst["channels"] < 1 || countsAfterFirst["skills"] < 1 {
		t.Fatalf("seed produced unexpectedly empty core tables: %v", countsAfterFirst)
	}
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("second seedDatabase: %v", err)
	}
	for _, table := range tables {
		if got := eqaCount(t, app, "SELECT COUNT(*) AS n FROM "+table); got != countsAfterFirst[table] {
			t.Fatalf("second seed changed %s count: %d -> %d", table, countsAfterFirst[table], got)
		}
	}
	if dupSkills := eqaCount(t, app, "SELECT COUNT(*) AS n FROM (SELECT key FROM skills GROUP BY key HAVING COUNT(*) > 1)"); dupSkills != 0 {
		t.Fatalf("seed produced %d duplicate skill keys", dupSkills)
	}
	if admins := eqaCount(t, app, "SELECT COUNT(*) AS n FROM users WHERE role = 'admin'"); admins != 1 {
		t.Fatalf("seeded admin count=%d, want 1", admins)
	}
	// Repeated migrations must be a no-op.
	for i := 0; i < 2; i++ {
		if err := app.migrate(); err != nil {
			t.Fatalf("repeat migrate #%d: %v", i+1, err)
		}
	}
	// Demo channel's model catalog still round-trips after repeated seed.
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("third seedDatabase: %v", err)
	}
	for _, table := range tables {
		if got := eqaCount(t, app, "SELECT COUNT(*) AS n FROM "+table); got != countsAfterFirst[table] {
			t.Fatalf("third seed changed %s count: %d -> %d", table, countsAfterFirst[table], got)
		}
	}
}

// ---------- provider mock-HTTP edge cases & pricing ----------

type eqaMockRoute struct {
	status int
	body   string
}

type eqaMockServer struct {
	*httptest.Server
	mu     sync.Mutex
	paths  []string
	bodies []map[string]any
}

func eqaNewMockServer(t *testing.T, routes map[string]eqaMockRoute) *eqaMockServer {
	t.Helper()
	m := &eqaMockServer{}
	m.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var decoded map[string]any
		if r.Body != nil {
			raw, _ := io.ReadAll(io.LimitReader(r.Body, 4<<20))
			_ = json.Unmarshal(raw, &decoded)
		}
		m.mu.Lock()
		m.paths = append(m.paths, r.URL.Path)
		m.bodies = append(m.bodies, decoded)
		m.mu.Unlock()
		route, ok := routes[r.URL.Path]
		if !ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"eqa route not found"}`))
			return
		}
		status := route.status
		if status == 0 {
			status = http.StatusOK
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(route.body))
	}))
	t.Cleanup(m.Close)
	return m
}

func (m *eqaMockServer) taken() ([]string, []map[string]any) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string{}, m.paths...), append([]map[string]any{}, m.bodies...)
}

func eqaProviderErr(t *testing.T, err error) *ProviderError {
	t.Helper()
	if err == nil {
		t.Fatalf("expected provider error, got nil")
	}
	var pe *ProviderError
	if !errors.As(err, &pe) {
		t.Fatalf("expected *ProviderError, got %T: %v", err, err)
	}
	return pe
}

func TestEdgeQAProviderMockHTTPEdgeCases(t *testing.T) {
	t.Setenv("OUTBOUND_PROXY", "")
	app := newAuditTestApp(t)
	ctx := context.Background()
	client := provClient("", 5*time.Second)
	payload := func() map[string]any {
		return map[string]any{"mode": "text", "prompt": "eqa provider test", "duration": 5, "resolution": "720P", "ratio": "9:16"}
	}

	t.Run("submit_malformed_and_missing_task_id", func(t *testing.T) {
		cases := []struct {
			name      string
			route     eqaMockRoute
			wantText  string
			wantRetry bool
		}{
			{"html_200", eqaMockRoute{200, "<html><body>gateway</body></html>"}, "非 JSON", false},
			{"empty_200", eqaMockRoute{200, ""}, "非 JSON", false},
			{"json_missing_task_id", eqaMockRoute{200, `{"ok":true}`}, "未返回任务 ID", false},
			{"json_null_task_id", eqaMockRoute{200, `{"task_id":null,"data":{}}`}, "未返回任务 ID", false},
			{"json_array_body", eqaMockRoute{200, `[]`}, "未返回任务 ID", false},
			{"bad_gateway_error_object", eqaMockRoute{502, `{"error":{"message":"upstream overloaded"}}`}, "upstream overloaded", true},
			{"rate_limited_retryable", eqaMockRoute{429, `{"error":"too many requests"}`}, "too many requests", true},
			{"client_error_not_retryable", eqaMockRoute{400, `{"error":{"message":"bad model"}}`}, "bad model", false},
		}
		for _, tc := range cases {
			srv := eqaNewMockServer(t, map[string]eqaMockRoute{"/v1/videos": tc.route})
			channel := Row{"provider": "seedance", "base_url": srv.URL}
			model := map[string]any{"key": "eqa-sd", "id": "eqa-sd-{task}"}
			_, err := provSubmitSeedance(ctx, client, app, channel, "sk-eqa", model, payload())
			pe := eqaProviderErr(t, err)
			if !strings.Contains(pe.Message, tc.wantText) {
				t.Fatalf("%s: error %q does not contain %q", tc.name, pe.Message, tc.wantText)
			}
			if pe.Retryable != tc.wantRetry {
				t.Fatalf("%s: retryable=%v, want %v (message %q)", tc.name, pe.Retryable, tc.wantRetry, pe.Message)
			}
		}
	})

	t.Run("submit_queued_and_task_id_shapes", func(t *testing.T) {
		cases := []struct {
			name       string
			body       string
			wantTaskID string
			wantStatus string
		}{
			{"nested_data_task_id_queued", `{"data":{"task_id":"nested_1","status":"QUEUED"}}`, "nested_1", "queued"},
			{"top_level_id_processing", `{"id":"top_1","status":"running"}`, "top_1", "processing"},
			{"numeric_task_id_coerced", `{"task_id":12345}`, "12345", "processing"},
		}
		for _, tc := range cases {
			srv := eqaNewMockServer(t, map[string]eqaMockRoute{"/v1/videos": {200, tc.body}})
			channel := Row{"provider": "seedance", "base_url": srv.URL}
			model := map[string]any{"key": "eqa-sd", "id": "eqa-sd-{task}"}
			res, err := provSubmitSeedance(ctx, client, app, channel, "sk-eqa", model, payload())
			if err != nil {
				t.Fatalf("%s: unexpected error: %v", tc.name, err)
			}
			if res.ProviderTaskID != tc.wantTaskID || res.Status != tc.wantStatus {
				t.Fatalf("%s: got task=%q status=%q, want %q/%q", tc.name, res.ProviderTaskID, res.Status, tc.wantTaskID, tc.wantStatus)
			}
		}
	})

	t.Run("muse2_near_miss_ids_do_not_use_v2_contract", func(t *testing.T) {
		for _, id := range []string{"zhenzhen-video-muse2x", "zhenzhen-video-muse20", "zhenzhen-video-muse-2"} {
			srv := eqaNewMockServer(t, map[string]eqaMockRoute{
				"/v1/videos":            {200, `{"id":"generic_task"}`},
				"/v1/video/generations": {200, `{"task_id":"wrong_route"}`},
			})
			channel := Row{"provider": "seedance", "base_url": srv.URL}
			model := map[string]any{"id": id}
			res, err := provSubmitSeedance(ctx, client, app, channel, "sk-eqa", model, payload())
			if err != nil {
				t.Fatalf("near-miss id %q: unexpected error: %v", id, err)
			}
			paths, bodies := srv.taken()
			if len(paths) != 1 || paths[0] != "/v1/videos" || res.ProviderTaskID != "generic_task" {
				t.Fatalf("near-miss id %q routed to %v (task %q), want only /v1/videos", id, paths, res.ProviderTaskID)
			}
			if len(bodies) == 1 && bodies[0]["generation_type"] != nil {
				t.Fatalf("near-miss id %q sent Muse2 generation_type: %v", id, bodies[0])
			}
		}
	})
}

func TestEdgeQAPollMockHTTPEdgeCases(t *testing.T) {
	t.Setenv("OUTBOUND_PROXY", "")
	app := newAuditTestApp(t)
	ctx := context.Background()
	const genericModel = "seedance-2.5-standard-multi"
	const legacyModel = "seedance-2.6-flash-multi"
	const museModel = "zhenzhen-video-muse"

	t.Run("both_routes_404_normal_model", func(t *testing.T) {
		srv := eqaNewMockServer(t, map[string]eqaMockRoute{})
		channel := Row{"provider": "seedance", "base_url": srv.URL}
		_, err := provPollVideo(ctx, app, channel, "sk-eqa", "task_missing", genericModel)
		pe := eqaProviderErr(t, err)
		if pe.Retryable {
			t.Fatalf("404 on both poll routes must not be retryable: %+v", pe)
		}
		paths, _ := srv.taken()
		want := []string{"/v1/videos/task_missing", "/v1/video/generations/task_missing"}
		if len(paths) != len(want) || paths[0] != want[0] || paths[1] != want[1] {
			t.Fatalf("normal poll fallback order = %v, want %v", paths, want)
		}
	})

	t.Run("both_routes_404_legacy_first_model", func(t *testing.T) {
		srv := eqaNewMockServer(t, map[string]eqaMockRoute{})
		channel := Row{"provider": "seedance", "base_url": srv.URL}
		_, err := provPollVideo(ctx, app, channel, "sk-eqa", "task_missing", legacyModel)
		_ = eqaProviderErr(t, err)
		paths, _ := srv.taken()
		want := []string{"/v1/video/generations/task_missing", "/v1/videos/task_missing"}
		if len(paths) != len(want) || paths[0] != want[0] || paths[1] != want[1] {
			t.Fatalf("legacy poll fallback order = %v, want %v", paths, want)
		}
	})

	t.Run("poll_retryable_statuses_and_non_retryable_garbage", func(t *testing.T) {
		cases := []struct {
			name      string
			route     eqaMockRoute
			wantRetry bool
			wantText  string
		}{
			{"503_retryable", eqaMockRoute{503, `{"error":"upstream busy"}`}, true, "upstream busy"},
			{"429_retryable", eqaMockRoute{429, `{"message":"slow down"}`}, true, "slow down"},
			{"401_not_retryable", eqaMockRoute{401, `{"error":"invalid api key"}`}, false, "invalid api key"},
			{"html_200_garbage", eqaMockRoute{200, "<html>bad gateway</html>"}, false, "非 JSON"},
			{"empty_200", eqaMockRoute{200, ""}, false, "非 JSON"},
		}
		for _, tc := range cases {
			srv := eqaNewMockServer(t, map[string]eqaMockRoute{"/v1/videos/task_x": tc.route})
			channel := Row{"provider": "seedance", "base_url": srv.URL}
			_, err := provPollVideo(ctx, app, channel, "sk-eqa", "task_x", genericModel)
			pe := eqaProviderErr(t, err)
			if pe.Retryable != tc.wantRetry || !strings.Contains(pe.Message, tc.wantText) {
				t.Fatalf("%s: got retryable=%v message=%q, want retryable=%v containing %q", tc.name, pe.Retryable, pe.Message, tc.wantRetry, tc.wantText)
			}
		}
	})

	t.Run("legacy_status_mapping", func(t *testing.T) {
		cases := []struct {
			name       string
			body       string
			wantStatus string
			wantError  string
			minProg    int
			maxProg    int
		}{
			{"queued", `{"status":"QUEUED","progress":2}`, "queued", "", 5, 5},
			{"submitted", `{"status":"SUBMITTED"}`, "queued", "", 5, 95},
			{"processing_clamped_low", `{"status":"PROCESSING","progress":0}`, "processing", "", 5, 95},
			{"processing_clamped_high", `{"status":"PROCESSING","progress":150}`, "processing", "", 5, 95},
			{"processing_fractional", `{"status":"PROCESSING","progress":42.6}`, "processing", "", 5, 95},
			{"failed_with_reason", `{"status":"FAILURE","fail_reason":"content blocked by vendor"}`, "failed", "content blocked by vendor", 0, 100},
			{"failed_without_reason_uses_default", `{"status":"ERROR"}`, "failed", "", 0, 100},
			{"expired_maps_failed", `{"status":"EXPIRED"}`, "failed", "", 0, 100},
		}
		for _, tc := range cases {
			srv := eqaNewMockServer(t, map[string]eqaMockRoute{"/v1/video/generations/t_m": {200, tc.body}})
			channel := Row{"provider": "seedance", "base_url": srv.URL}
			res, err := provPollVideo(ctx, app, channel, "sk-eqa", "t_m", museModel)
			if err != nil {
				t.Fatalf("%s: unexpected poll error: %v", tc.name, err)
			}
			if res.Status != tc.wantStatus {
				t.Fatalf("%s: status=%q, want %q", tc.name, res.Status, tc.wantStatus)
			}
			if tc.wantError != "" && res.Error != tc.wantError {
				t.Fatalf("%s: error=%q, want %q", tc.name, res.Error, tc.wantError)
			}
			if tc.wantStatus == "failed" && strings.TrimSpace(res.Error) == "" {
				t.Fatalf("%s: failed poll result must carry a non-empty error message", tc.name)
			}
			if res.Progress < tc.minProg || res.Progress > tc.maxProg {
				t.Fatalf("%s: progress=%d, want within [%d,%d]", tc.name, res.Progress, tc.minProg, tc.maxProg)
			}
		}
	})

	t.Run("openai_shape_404_fallback_success", func(t *testing.T) {
		srv := eqaNewMockServer(t, map[string]eqaMockRoute{
			"/v1/videos/task_fb":            {404, `{"error":"not found"}`},
			"/v1/video/generations/task_fb": {200, `{"status":"SUCCESS","result_url":"https://cdn.example.test/fallback.mp4","usage":{"amount":0.75}}`},
		})
		channel := Row{"provider": "seedance", "base_url": srv.URL}
		res, err := provPollVideo(ctx, app, channel, "sk-eqa", "task_fb", genericModel)
		if err != nil {
			t.Fatalf("fallback poll failed: %v", err)
		}
		if res.Status != "succeeded" || res.VideoURL != "https://cdn.example.test/fallback.mp4" {
			t.Fatalf("fallback poll result = %+v", res)
		}
		if !res.HasActual || res.ActualCost == nil || *res.ActualCost != 0.75 {
			t.Fatalf("fallback poll actual cost = %v (has=%v), want 0.75", res.ActualCost, res.HasActual)
		}
	})

	t.Run("success_without_video_url_surfaces_empty_url", func(t *testing.T) {
		srv := eqaNewMockServer(t, map[string]eqaMockRoute{
			"/v1/videos/task_nourl": {200, `{"status":"completed","data":{}}`},
		})
		channel := Row{"provider": "seedance", "base_url": srv.URL}
		res, err := provPollVideo(ctx, app, channel, "sk-eqa", "task_nourl", genericModel)
		// A completed response without any downloadable URL must be surfaced as a
		// failed terminal state (worker then refunds), never as an empty success.
		if err != nil {
			t.Fatalf("completed-without-URL returned unexpected error: %v", err)
		}
		if res.Status != "failed" || res.VideoURL != "" || !strings.Contains(res.Error, "未返回可下载的视频地址") {
			t.Fatalf("completed-without-URL = status %q url %q error %q, want failed with missing-url error", res.Status, res.VideoURL, res.Error)
		}
	})
}

func TestEdgeQAProviderImageRequestEdges(t *testing.T) {
	refs := func(n int) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = fmt.Sprintf("https://cdn.example.test/ref-%d.png", i)
		}
		return out
	}
	payload := map[string]any{"prompt": "eqa image", "resolution": "2K", "ratio": "16:9", "outputFormat": "png"}

	t.Run("seedream_i2i_reference_limits", func(t *testing.T) {
		model := map[string]any{"id": "seedream-v5.5-i2i"}
		if _, err := provBuildImageRequest(model, payload, nil); eqaProviderErr(t, err).Status != 400 {
			t.Fatalf("seedream i2i without refs must be 400")
		}
		if _, err := provBuildImageRequest(model, payload, refs(11)); eqaProviderErr(t, err).Status != 400 {
			t.Fatalf("seedream i2i with 11 refs must be 400")
		}
		for _, n := range []int{1, 10} {
			body, err := provBuildImageRequest(model, payload, refs(n))
			if err != nil {
				t.Fatalf("seedream i2i with %d refs: unexpected error %v", n, err)
			}
			imgs, _ := body["images"].([]string)
			if len(imgs) != n {
				t.Fatalf("seedream i2i with %d refs sent %d images", n, len(imgs))
			}
			if body["model"] != "seedream-v5.5-i2i" {
				t.Fatalf("seedream body model = %v", body["model"])
			}
			meta, _ := body["metadata"].(map[string]any)
			if meta == nil || meta["output_format"] != "png" || meta["background"] != "opaque" || meta["resolution"] != "2k" {
				t.Fatalf("seedream metadata = %v", meta)
			}
			w, _ := meta["width"].(int)
			h, _ := meta["height"].(int)
			if w <= 0 || h <= 0 || w%8 != 0 || h%8 != 0 {
				t.Fatalf("seedream dims = %dx%d, want positive multiples of 8", w, h)
			}
		}
		transparent := map[string]any{"prompt": "eqa", "resolution": "1K", "ratio": "1:1", "outputFormat": "jpeg", "transparent": true}
		body, err := provBuildImageRequest(model, transparent, refs(1))
		if err != nil {
			t.Fatalf("seedream transparent: %v", err)
		}
		meta, _ := body["metadata"].(map[string]any)
		if meta["output_format"] != "png" || meta["background"] != "transparent" {
			t.Fatalf("transparent seedream must force png background: %v", meta)
		}
	})

	t.Run("seedream_t2i_rejects_references", func(t *testing.T) {
		model := map[string]any{"id": "seedream-v5.5-t2i"}
		if _, err := provBuildImageRequest(model, payload, refs(1)); eqaProviderErr(t, err).Status != 400 {
			t.Fatalf("seedream t2i with a reference must be rejected with 400")
		}
		body, err := provBuildImageRequest(model, payload, nil)
		if err != nil {
			t.Fatalf("seedream t2i without refs: %v", err)
		}
		if _, has := body["images"]; has {
			t.Fatalf("seedream t2i body must not carry images: %v", body)
		}
	})

	t.Run("kling_v4_reference_and_resolution_mapping", func(t *testing.T) {
		model := map[string]any{"id": "kling-v4-image"}
		if _, err := provBuildImageRequest(model, payload, refs(11)); eqaProviderErr(t, err).Status != 400 {
			t.Fatalf("kling with 11 refs must be 400")
		}
		body, err := provBuildImageRequest(model, payload, refs(10))
		if err != nil {
			t.Fatalf("kling with 10 refs: %v", err)
		}
		if imgs, _ := body["images"].([]string); len(imgs) != 10 {
			t.Fatalf("kling sent %d refs, want 10", len(imgs))
		}
		if body["resolution"] != "2k" || body["size"] != "16:9" {
			t.Fatalf("kling 2K body resolution/size = %v/%v, want 2k/16:9", body["resolution"], body["size"])
		}
		if n, _ := body["n"].(int); n != 1 {
			t.Fatalf("kling n = %v, want 1", body["n"])
		}
		for _, tc := range []struct {
			resolution string
			ratio      string
			wantRes    string
			wantSize   string
		}{
			{"4K", "auto", "4k", "auto"},
			{"4k", "自适应", "4k", "auto"},
			{"4K", "adaptive", "4k", "auto"},
			{"2K", "9:16", "2k", "9:16"},
			{"1K", "4:3", "2k", "4:3"},
		} {
			p := map[string]any{"prompt": "eqa", "resolution": tc.resolution, "ratio": tc.ratio, "outputFormat": "png"}
			b, err := provBuildImageRequest(model, p, nil)
			if err != nil {
				t.Fatalf("kling %s/%s: %v", tc.resolution, tc.ratio, err)
			}
			if b["resolution"] != tc.wantRes || b["size"] != tc.wantSize {
				t.Fatalf("kling %s/%s -> resolution=%v size=%v, want %s/%s", tc.resolution, tc.ratio, b["resolution"], b["size"], tc.wantRes, tc.wantSize)
			}
			if _, has := b["images"]; has {
				t.Fatalf("kling text-only request must omit images: %v", b)
			}
		}
	})
}

func TestEdgeQAPriceBoundaries(t *testing.T) {
	// Image pricing: per-resolution override, fallback, poison values, clamp.
	imgCases := []struct {
		name        string
		model       map[string]any
		resolution  string
		wantCost    float64
		wantCredits int64
	}{
		{"per_resolution_override", map[string]any{"price": 0.5, "priceByResolution": map[string]any{"1K": 0.044, "2K": 0.18}}, "1K", 0.044, 5},
		{"falls_back_to_base_price", map[string]any{"price": 0.3, "priceByResolution": map[string]any{"4K": 0.9}}, "1K", 0.3, 30},
		{"nil_override_falls_back", map[string]any{"price": 0.25, "priceByResolution": map[string]any{"1K": nil}}, "1K", 0.25, 25},
		{"negative_clamped_to_zero", map[string]any{"price": -5}, "1K", 0, 0},
		{"override_negative_falls_to_zero", map[string]any{"price": 0.5, "priceByResolution": map[string]any{"1K": -0.1}}, "1K", 0, 0},
		{"nan_clamped_to_zero", map[string]any{"price": math.NaN()}, "1K", 0, 0},
		{"positive_inf_clamped_to_zero", map[string]any{"price": math.Inf(1)}, "1K", 0, 0},
		{"negative_inf_clamped_to_zero", map[string]any{"price": math.Inf(-1)}, "1K", 0, 0},
		{"overflow_clamped_to_cap", map[string]any{"price": 1e308}, "1K", 1000000, 100000000},
		{"string_price_parsed", map[string]any{"price": "0.25"}, "1K", 0.25, 25},
		{"missing_price_is_free", map[string]any{}, "1K", 0, 0},
	}
	for _, tc := range imgCases {
		cost, credits := mediaImagePrice(tc.model, tc.resolution)
		if cost != tc.wantCost || credits != tc.wantCredits {
			t.Errorf("image %s: got (%v, %d), want (%v, %d)", tc.name, cost, credits, tc.wantCost, tc.wantCredits)
		}
		if cost < 0 || credits < 0 || credits > 100000000 || cost > 1000000 {
			t.Errorf("image %s: price out of safe bounds: cost=%v credits=%d", tc.name, cost, credits)
		}
	}

	// Video pricing: duration clamping to model bounds and poison values.
	vidCases := []struct {
		name        string
		model       map[string]any
		duration    int
		wantCost    float64
		wantCredits int64
	}{
		{"exact", map[string]any{"pricePerSecond": 0.5}, 10, 5, 500},
		{"below_min_clamps_to_4", map[string]any{"pricePerSecond": 0.5}, 1, 2, 200},
		{"zero_clamps_to_4", map[string]any{"pricePerSecond": 0.5}, 0, 2, 200},
		{"negative_clamps_to_4", map[string]any{"pricePerSecond": 0.5}, -10, 2, 200},
		{"above_model_max_clamps", map[string]any{"pricePerSecond": 0.5, "durations": []any{float64(5), float64(10)}}, 100, 5, 500},
		{"default_max_60", map[string]any{"pricePerSecond": 0.5}, 999, 30, 3000},
		{"fractional_seconds_never_requested", map[string]any{"pricePerSecond": 0.5}, 5, 2.5, 250},
		{"negative_rate_is_free", map[string]any{"pricePerSecond": -1}, 5, 0, 0},
		{"nan_rate_is_free", map[string]any{"pricePerSecond": math.NaN()}, 5, 0, 0},
		{"inf_rate_is_free", map[string]any{"pricePerSecond": math.Inf(1)}, 5, 0, 0},
		{"overflow_rate_clamped", map[string]any{"pricePerSecond": 1e308}, 5, 1000000, 100000000},
		{"string_rate_parsed", map[string]any{"pricePerSecond": "0.40"}, 5, 2, 200},
	}
	for _, tc := range vidCases {
		cost, credits := mediaVideoPrice(tc.model, tc.duration)
		if cost != tc.wantCost || credits != tc.wantCredits {
			t.Errorf("video %s: got (%v, %d), want (%v, %d)", tc.name, cost, credits, tc.wantCost, tc.wantCredits)
		}
		if cost < 0 || credits < 0 || credits > 100000000 || cost > 1000000 {
			t.Errorf("video %s: price out of safe bounds: cost=%v credits=%d", tc.name, cost, credits)
		}
	}

	// Duration bounds: fractional/poison entries never widen the range.
	weird := map[string]any{"durations": []any{math.NaN(), math.Inf(1), "bad", nil, float64(3.9), float64(12.7), true}}
	if minSec, maxSec := mediaDurationBounds(weird); minSec != 4 || maxSec != 12 {
		t.Errorf("duration bounds with poison entries = [%d,%d], want [4,12]", minSec, maxSec)
	}
	if minSec, maxSec := mediaDurationBounds(map[string]any{"durations": []any{float64(2)}}); minSec != 4 || maxSec != 60 {
		t.Errorf("below-min durations list = [%d,%d], want fallback [4,60]", minSec, maxSec)
	}
	if got, ok := mediaRequestDuration(float64(4)); !ok || got != 4 {
		t.Errorf("mediaRequestDuration(4) = (%d,%v), want (4,true)", got, ok)
	}
	// Parsing only enforces whole seconds; numeric range enforcement is a separate
	// step (mediaDurationAllowed) covered below and by the HTTP-level tests.
	for _, bad := range []any{float64(3.999), float64(4.5), math.NaN(), math.Inf(1), true, nil, "四", "4s", map[string]any{}} {
		if got, ok := mediaRequestDuration(bad); ok {
			t.Errorf("mediaRequestDuration(%#v) = (%d,true), want rejected", bad, got)
		}
	}
	threeSecModel := map[string]any{"durations": []any{10}}
	for _, bad := range []int{3, 0, -4, 11} {
		if mediaDurationAllowed(threeSecModel, bad) {
			t.Errorf("mediaDurationAllowed(%d) = true for a 4–10s model, want false", bad)
		}
	}
	if !mediaDurationAllowed(threeSecModel, 4) || !mediaDurationAllowed(threeSecModel, 10) {
		t.Errorf("mediaDurationAllowed must accept both inclusive bounds 4 and 10")
	}
}
