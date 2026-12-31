// language: Go, file: internal/backend/routes_core.go, target: Muguang Studio Go backend
package backend

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

const coreScriptMaxBytes = 8 * 1024 * 1024
const coreScriptMaxParts = 16

// Valid scrypt-shaped hash used to equalize login work for unknown emails.
const coreDummyPasswordHash = "scrypt$00000000000000000000000000000000$" +
	"0000000000000000000000000000000000000000000000000000000000000000" +
	"0000000000000000000000000000000000000000000000000000000000000000"

var (
	coreResolutions     = []string{"480P", "720P", "1080P", "2K", "4K"}
	coreRatios          = []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"}
	coreModes           = []string{"omniref", "first_last", "text"}
	coreCategories      = []string{"character", "scene", "prop", "voice", "other"}
	coreCoverThemes     = []string{"midnight", "ember", "jade", "plum", "cobalt", "sand"}
	coreProjectStatuses = []string{"draft", "in_progress", "completed", "archived"}

	coreHexColorPattern = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	coreURLPattern      = regexp.MustCompile(`(?i)^https?://`)
	coreShotCodePattern = regexp.MustCompile(`^(E\d+-F\d+)(?:-\d+)*$`)

	coreGBOnce  sync.Once
	coreGBTable []uint16

	// coreStructureMu serializes project/episode/shot metadata mutations so
	// min-one invariants and generated episode/shot codes cannot race.
	coreStructureMu sync.Mutex
)

const coreProjectColumns = `
  p.id, p.title, p.synopsis, p.genre, p.style, p.aspect_ratio, p.cover_theme, p.cover_asset,
  p.status, p.owner_id, p.created_at, p.updated_at`

type coreGBRange struct {
	Start int
	CP    int
}

func (a *App) registerCoreRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/health", a.handleCoreHealth)
	mux.HandleFunc("GET /api/public/config", a.handleCorePublicConfig)

	mux.HandleFunc("POST /api/auth/login", a.handleCoreLogin)
	mux.HandleFunc("POST /api/auth/logout", a.handleCoreLogout)
	mux.HandleFunc("GET /api/auth/me", a.handleCoreMe)
	mux.HandleFunc("PATCH /api/auth/profile", a.handleCoreProfile)
	mux.HandleFunc("POST /api/auth/password", a.handleCorePassword)

	mux.HandleFunc("GET /api/config", a.handleCoreConfig)
	mux.HandleFunc("GET /api/channels", a.handleCoreChannels)
	mux.HandleFunc("GET /api/dashboard", a.handleCoreDashboard)

	mux.HandleFunc("GET /api/projects", a.handleCoreListProjects)
	mux.HandleFunc("POST /api/projects", a.handleCoreCreateProject)
	mux.HandleFunc("GET /api/projects/{id}", a.handleCoreGetProject)
	mux.HandleFunc("PATCH /api/projects/{id}", a.handleCoreUpdateProject)
	mux.HandleFunc("DELETE /api/projects/{id}", a.handleCoreDeleteProject)

	mux.HandleFunc("POST /api/projects/{id}/episodes", a.handleCoreCreateEpisode)
	mux.HandleFunc("PATCH /api/episodes/{id}", a.handleCoreUpdateEpisode)
	mux.HandleFunc("DELETE /api/episodes/{id}", a.handleCoreDeleteEpisode)

	mux.HandleFunc("POST /api/episodes/{id}/shots", a.handleCoreCreateShot)
	mux.HandleFunc("PATCH /api/shots/{id}", a.handleCoreUpdateShot)
	mux.HandleFunc("DELETE /api/shots/{id}", a.handleCoreDeleteShot)
	mux.HandleFunc("POST /api/shots/{id}/duplicate", a.handleCoreDuplicateShot)

	mux.HandleFunc("GET /api/projects/{id}/script", a.handleCoreGetScript)
	mux.HandleFunc("PUT /api/projects/{id}/script", a.handleCorePutScript)
	mux.HandleFunc("POST /api/projects/{id}/script/upload", a.handleCoreUploadScript)

	mux.HandleFunc("GET /api/prompt-templates", a.handleCoreListPromptTemplates)
	mux.HandleFunc("POST /api/prompt-templates/{id}/use", a.handleCoreUsePromptTemplate)
}

// ---------- core value helpers ----------

func coreContains(list []string, value string) bool { return strInSlice(list, value) }

func coreTruthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0
	case float32:
		return x != 0
	case int:
		return x != 0
	case int64:
		return x != 0
	case json.Number:
		f, err := x.Float64()
		return err == nil && f != 0
	default:
		return true
	}
}

func coreJSString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		if x == 0 {
			return "0"
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case float32:
		if x == 0 {
			return "0"
		}
		return strconv.FormatFloat(float64(x), 'f', -1, 32)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case json.Number:
		return x.String()
	case []any:
		parts := make([]string, len(x))
		for i, item := range x {
			if item == nil {
				parts[i] = ""
			} else {
				parts[i] = coreJSString(item)
			}
		}
		return strings.Join(parts, ",")
	case []string:
		return strings.Join(x, ",")
	case map[string]any:
		return "[object Object]"
	default:
		return fmt.Sprint(x)
	}
}

// coreString mirrors String(value || ”).
func coreString(v any) string {
	if !coreTruthy(v) {
		return ""
	}
	return coreJSString(v)
}

// coreStringOr mirrors String(value || fallback).
func coreStringOr(v any, fallback string) string {
	if !coreTruthy(v) {
		return fallback
	}
	return coreJSString(v)
}

// coreStringNullish mirrors String(value ?? fallback).
func coreStringNullish(v any, fallback string) string {
	if v == nil {
		return fallback
	}
	return coreJSString(v)
}

func coreValueOr(v, fallback any) any {
	if coreTruthy(v) {
		return v
	}
	return fallback
}

func coreParseIntString(s string, fallback int) int {
	s = strings.TrimLeft(s, " \t\n\r\v\f")
	i := 0
	sign := ""
	if i < len(s) && (s[i] == '+' || s[i] == '-') {
		sign = s[i : i+1]
		i++
	}
	start := i
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	if i == start {
		return fallback
	}
	n, err := strconv.Atoi(sign + s[start:i])
	if err != nil {
		return fallback
	}
	return n
}

func coreToInt(v any, fallback int) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		return int(x)
	case json.Number:
		if n, err := strconv.Atoi(x.String()); err == nil {
			return n
		}
		return coreParseIntString(x.String(), fallback)
	case string:
		return coreParseIntString(x, fallback)
	default:
		return fallback
	}
}

func coreRuneLen(s string) int {
	return utf8.RuneCountInString(s)
}

func coreEscapeLike(s string) string { return escapeLike(s) }

func coreFormatThousands(n int) string {
	negative := n < 0
	if negative {
		n = -n
	}
	raw := strconv.Itoa(n)
	var parts []string
	for len(raw) > 3 {
		parts = append([]string{raw[len(raw)-3:]}, parts...)
		raw = raw[:len(raw)-3]
	}
	parts = append([]string{raw}, parts...)
	out := strings.Join(parts, ",")
	if negative {
		out = "-" + out
	}
	return out
}

func coreReadBody(a *App, w http.ResponseWriter, r *http.Request) (map[string]any, bool) {
	body, err := readJSONMap(r)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "too large") {
			a.fail(w, http.StatusRequestEntityTooLarge, "请求内容过大")
		} else {
			a.fail(w, http.StatusBadRequest, "请求格式不正确")
		}
		return nil, false
	}
	return body, true
}

func coreFailErr(a *App, w http.ResponseWriter, err error) {
	if err == nil {
		return
	}
	logf("[core] %v", err)
	if strings.Contains(strings.ToLower(err.Error()), "constraint") {
		a.fail(w, http.StatusBadRequest, "数据约束冲突，请检查输入内容")
		return
	}
	a.fail(w, http.StatusInternalServerError, "服务器内部错误")
}

func (a *App) coreFreshUser(id any) (map[string]any, error) {
	row, found, err := a.queryRow("SELECT * FROM users WHERE id = ?", id)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, nil
	}
	return mapUser(row), nil
}

func (a *App) coreDefaults() (int, string) {
	settings := a.settingsPublic()
	duration := toInt(settings["defaultDuration"], 5)
	if duration < mediaMinVideoDuration {
		duration = mediaMinVideoDuration
	}
	if duration > 60 {
		duration = 60
	}
	resolution := coreStringOr(settings["defaultResolution"], "720P")
	if !coreContains(coreResolutions, resolution) {
		resolution = "720P"
	}
	return duration, resolution
}

func coreTxRows(tx *sql.Tx, query string, args ...any) ([]Row, error) {
	rows, err := tx.Query(query, args...)
	if err != nil {
		return nil, err
	}
	return scanRows(rows)
}

// ---------- project queries ----------

func coreProjectRowsSQL(clause, ordering string, limited bool) string {
	var base, selected string
	if limited {
		base = "recent_projects AS (SELECT " + coreProjectColumns + " FROM projects p " + clause + " " + ordering + " LIMIT ?)"
		selected = "recent_projects"
	} else {
		base = "selected_projects AS (SELECT " + coreProjectColumns + " FROM projects p " + clause + ")"
		selected = "selected_projects"
	}
	episodeFilter := "WHERE project_id IN (SELECT id FROM " + selected + ")"
	shotFilter := "WHERE e.project_id IN (SELECT id FROM " + selected + ")"
	return `WITH ` + base + `,
    episode_counts AS (
      SELECT project_id, COUNT(*) AS episode_count FROM episodes ` + episodeFilter + ` GROUP BY project_id
    ),
    shot_counts AS (
      SELECT e.project_id, COUNT(*) AS shot_count,
        SUM(CASE WHEN s.status = 'ready' THEN 1 ELSE 0 END) AS ready_count
      FROM episodes e JOIN shots s ON s.episode_id = e.id ` + shotFilter + ` GROUP BY e.project_id
    )
    SELECT selected.*, u.name AS owner_name,
      COALESCE(ec.episode_count, 0) AS episode_count,
      COALESCE(sc.shot_count, 0) AS shot_count,
      COALESCE(sc.ready_count, 0) AS ready_count
    FROM ` + selected + ` selected
    LEFT JOIN users u ON u.id = selected.owner_id
    LEFT JOIN episode_counts ec ON ec.project_id = selected.id
    LEFT JOIN shot_counts sc ON sc.project_id = selected.id
    ` + strings.ReplaceAll(ordering, "p.", "selected.")
}

func (a *App) coreProjectSummary(id int) (Row, bool, error) {
	return a.queryRow(`SELECT p.*, u.name AS owner_name,
        (SELECT COUNT(*) FROM episodes e WHERE e.project_id = p.id) AS episode_count,
        (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id) AS shot_count,
        (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id AND s.status = 'ready') AS ready_count
       FROM projects p LEFT JOIN users u ON u.id = p.owner_id WHERE p.id = ?`, id)
}

func (a *App) coreGetProjectDetail(id int) (map[string]any, error) {
	projectRow, found, err := a.coreProjectSummary(id)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, nil
	}
	episodeRows, err := a.queryRows(
		"SELECT id, project_id, number, title, created_at FROM episodes WHERE project_id = ? ORDER BY number ASC, id ASC",
		id,
	)
	if err != nil {
		return nil, err
	}
	shotRows, err := a.queryRows(`SELECT s.*,
        (SELECT COUNT(*) FROM generations g WHERE g.shot_id = s.id) AS generation_count,
        (SELECT g.thumb_url FROM generations g
          WHERE g.shot_id = s.id AND g.status = 'succeeded' AND g.thumb_url != ''
          ORDER BY g.created_at DESC LIMIT 1) AS latest_thumb
       FROM shots s JOIN episodes e ON e.id = s.episode_id
       WHERE e.project_id = ? ORDER BY e.number ASC, s.sort_order ASC, s.id ASC`, id)
	if err != nil {
		return nil, err
	}

	shotsByEpisode := make(map[int64][]map[string]any, len(episodeRows))
	for _, ep := range episodeRows {
		shotsByEpisode[rowInt(ep, "id")] = make([]map[string]any, 0)
	}
	for _, shotRow := range shotRows {
		eid := rowInt(shotRow, "episode_id")
		shotsByEpisode[eid] = append(shotsByEpisode[eid], mapShot(shotRow))
	}

	project := mapProject(projectRow)
	project["scriptText"] = str(projectRow, "script_text")
	project["scriptFilename"] = str(projectRow, "script_filename")
	var scriptUpdatedAt any
	if value := str(projectRow, "script_updated_at"); value != "" {
		scriptUpdatedAt = value
	}
	project["scriptUpdatedAt"] = scriptUpdatedAt

	episodes := make([]map[string]any, 0, len(episodeRows))
	for _, ep := range episodeRows {
		eid := rowInt(ep, "id")
		shots := shotsByEpisode[eid]
		if shots == nil {
			shots = make([]map[string]any, 0)
		}
		episodes = append(episodes, map[string]any{
			"id":        eid,
			"projectId": rowInt(ep, "project_id"),
			"number":    rowInt(ep, "number"),
			"title":     str(ep, "title"),
			"createdAt": str(ep, "created_at"),
			"shots":     shots,
		})
	}
	return map[string]any{"project": project, "episodes": episodes}, nil
}

func (a *App) coreWriteProjectDetail(w http.ResponseWriter, status, id int) {
	detail, err := a.coreGetProjectDetail(id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if detail == nil {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	a.json(w, status, detail)
}

func (a *App) coreListRecentGenerations(limit int) ([]map[string]any, error) {
	rows, err := a.queryRows(`SELECT g.*, p.title AS project_title, s.code AS shot_code, s.title AS shot_title, u.name AS user_name, e.number AS episode_number
  FROM generations g
  LEFT JOIN projects p ON p.id = g.project_id
  LEFT JOIN shots s ON s.id = g.shot_id
  LEFT JOIN users u ON u.id = g.user_id
  LEFT JOIN episodes e ON e.id = g.episode_id
  ORDER BY g.created_at DESC, g.rowid DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		mapped := mapGeneration(row)
		var expiredAt any
		if value := str(row, "expired_at"); value != "" {
			expiredAt = value
		}
		mapped["expiredAt"] = expiredAt
		out = append(out, mapped)
	}
	return out, nil
}

// coreListRecentGenerationsFast is the typed twin of coreListRecentGenerations
// (same join, same order, same expiredAt handling; pinned by
// TestPerf20FastPathParity) without the map + JSON round-trip per row.
func (a *App) coreListRecentGenerationsFast(limit int) ([]perfGenerationDTO, error) {
	return perfQueryFast(a, "SELECT "+perfGenerationDetailCols+perfGenerationFrom+" ORDER BY g.created_at DESC, g.rowid DESC LIMIT ?", scanPerfGeneration, limit)
}

// ---------- references / shot naming ----------

func (a *App) coreCleanRefs(rawRefs []any, requireAssets bool) ([]any, error) {
	limit := len(rawRefs)
	if limit > 60 {
		limit = 60
	}

	// Collect the distinct asset IDs referenced in the capped window, keeping first-seen order.
	ids := make([]int, 0, limit)
	seen := make(map[int]struct{}, limit)
	for i := 0; i < limit; i++ {
		raw, ok := rawRefs[i].(map[string]any)
		if !ok || raw == nil {
			continue
		}
		assetID := raw["assetId"]
		if !coreTruthy(assetID) {
			continue
		}
		id := coreToInt(assetID, 0)
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}

	// One batched lookup replaces up to 60 per-asset SELECTs.
	assets := make(map[int64]Row, len(ids))
	if len(ids) > 0 {
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
		args := make([]any, len(ids))
		for i, id := range ids {
			args[i] = id
		}
		rows, err := a.queryRows("SELECT * FROM assets WHERE id IN ("+placeholders+")", args...)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			assets[rowInt(row, "id")] = row
		}
	}

	out := make([]any, 0)
	for i := 0; i < limit; i++ {
		raw, ok := rawRefs[i].(map[string]any)
		if !ok || raw == nil {
			continue
		}
		if assetID := raw["assetId"]; coreTruthy(assetID) {
			if asset, found := assets[int64(coreToInt(assetID, 0))]; found {
				ref := map[string]any{
					"assetId":   rowInt(asset, "id"),
					"name":      str(asset, "name"),
					"mediaType": str(asset, "type"),
					"category":  str(asset, "category"),
					"filePath":  str(asset, "file_path"),
					"url":       str(asset, "file_path"),
					"mime":      str(asset, "mime"),
					"size":      rowInt(asset, "size"),
				}
				if slot, ok := raw["slot"].(string); ok && (slot == "last" || slot == "first") {
					ref["slot"] = slot
				}
				out = append(out, ref)
				continue
			}
		}
		if !requireAssets {
			urlText := coreString(raw["url"])
			if coreURLPattern.MatchString(urlText) {
				mediaType := "image"
				if mt, ok := raw["mediaType"].(string); ok && (mt == "image" || mt == "video" || mt == "audio") {
					mediaType = mt
				}
				ref := map[string]any{
					"name":      coreValueOr(raw["name"], "远程参考素材"),
					"mediaType": mediaType,
					"url":       raw["url"],
					"mime":      coreValueOr(raw["mime"], ""),
				}
				if slot, exists := raw["slot"]; exists {
					ref["slot"] = slot
				}
				out = append(out, ref)
			}
		}
	}
	return out, nil
}

func (a *App) coreSingleRefJSON(v any) (string, error) {
	if !coreTruthy(v) {
		return "", nil
	}
	refs, err := a.coreCleanRefs([]any{v}, false)
	if err != nil {
		return "", err
	}
	if len(refs) == 0 {
		return jsonText(""), nil
	}
	return jsonText(refs[0]), nil
}

func coreNextDuplicateCode(sourceCode string, existingCodes []string) string {
	base := sourceCode
	if match := coreShotCodePattern.FindStringSubmatch(sourceCode); len(match) > 1 {
		base = match[1]
	}
	used := make(map[string]bool, len(existingCodes))
	for _, code := range existingCodes {
		used[code] = true
	}
	suffix := 1
	for used[base+"-"+strconv.Itoa(suffix)] {
		suffix++
	}
	return base + "-" + strconv.Itoa(suffix)
}

func coreShotNumberFromCode(code string) int {
	idx := strings.Index(code, "-F")
	if idx < 0 {
		return 0
	}
	return coreToInt(code[idx+2:], 0)
}

// ---------- auth / public ----------

func (a *App) handleCoreHealth(w http.ResponseWriter, r *http.Request) {
	a.json(w, http.StatusOK, map[string]any{
		"ok":      true,
		"name":    "muguang-studio",
		"version": a.Version,
		"time":    nowISO(),
	})
}

func (a *App) handleCorePublicConfig(w http.ResponseWriter, r *http.Request) {
	a.json(w, http.StatusOK, a.settingsPublic())
}

func (a *App) handleCoreLogin(w http.ResponseWriter, r *http.Request) {
	ip := a.clientIP(r)
	allowed, retryAfter := a.consumeRateLimit("login:"+ip, 20)
	if !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
		a.fail(w, http.StatusTooManyRequests, "登录请求过于频繁，请稍后重试")
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	email := strings.ToLower(strings.TrimSpace(coreString(body["email"])))
	password := coreString(body["password"])
	if email == "" || password == "" {
		a.fail(w, http.StatusBadRequest, "请输入邮箱和密码")
		return
	}
	row, found, err := a.queryRow("SELECT * FROM users WHERE lower(email) = ?", email)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		// Burn equivalent scrypt work for unknown emails to avoid an account-
		// existence timing oracle; still answer with the same generic error.
		verifyPassword(password, coreDummyPasswordHash)
		a.fail(w, http.StatusUnauthorized, "邮箱或密码不正确")
		return
	}
	if !verifyPassword(password, str(row, "password_hash")) {
		a.fail(w, http.StatusUnauthorized, "邮箱或密码不正确")
		return
	}
	if str(row, "status") != "active" {
		a.fail(w, http.StatusForbidden, "账号已被停用，请联系管理员")
		return
	}
	now := nowISO()
	if _, err := a.execSQL("UPDATE users SET last_login_at = ?, last_login_ip = ?, updated_at = ? WHERE id = ?", now, ip, now, row["id"]); err != nil {
		coreFailErr(a, w, err)
		return
	}
	user := mapUser(row)
	token, err := a.signToken(row)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.setAuthCookie(w, token)
	a.logActivity(row, "登录工作台", "user", strconv.FormatInt(rowInt(row, "id"), 10), "", ip)
	a.json(w, http.StatusOK, map[string]any{"user": user, "token": token})
}

func (a *App) handleCoreLogout(w http.ResponseWriter, r *http.Request) {
	a.clearAuthCookie(w)
	a.json(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleCoreMe(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	user, err := a.coreFreshUser(rowInt(auth.UserRow, "id"))
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.json(w, http.StatusOK, map[string]any{"user": user})
}

func (a *App) handleCoreProfile(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	name := strings.TrimSpace(coreStringNullish(body["name"], str(auth.UserRow, "name")))
	if coreRuneLen(name) < 1 || coreRuneLen(name) > 30 {
		a.fail(w, http.StatusBadRequest, "昵称需为 1–30 个字符")
		return
	}
	color := str(auth.UserRow, "avatar_color")
	if raw, ok := body["avatarColor"].(string); ok && coreHexColorPattern.MatchString(raw) {
		color = raw
	}
	now := nowISO()
	if _, err := a.execSQL("UPDATE users SET name = ?, avatar_color = ?, updated_at = ? WHERE id = ?", name, color, now, rowInt(auth.UserRow, "id")); err != nil {
		coreFailErr(a, w, err)
		return
	}
	user, err := a.coreFreshUser(rowInt(auth.UserRow, "id"))
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.json(w, http.StatusOK, map[string]any{"user": user})
}

func (a *App) handleCorePassword(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	userID := rowInt(auth.UserRow, "id")
	if allowed, retryAfter := a.consumeRateLimit("password:"+strconv.FormatInt(userID, 10), 10); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
		a.fail(w, http.StatusTooManyRequests, "密码修改请求过于频繁，请稍后重试")
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	current := coreString(body["currentPassword"])
	next := coreString(body["newPassword"])
	if coreRuneLen(next) < 8 {
		a.fail(w, http.StatusBadRequest, "新密码至少 8 位")
		return
	}
	if !verifyPassword(current, str(auth.UserRow, "password_hash")) {
		a.fail(w, http.StatusBadRequest, "当前密码不正确")
		return
	}
	hashed, err := hashPassword(next)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	now := nowISO()
	if _, err := a.execSQL("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", hashed, now, rowInt(auth.UserRow, "id")); err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.logActivity(auth.UserRow, "修改登录密码", "user", strconv.FormatInt(userID, 10), "", a.clientIP(r))
	a.json(w, http.StatusOK, map[string]any{"ok": true})
}

// ---------- meta / channels / dashboard ----------

func (a *App) handleCoreConfig(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	payload := a.settingsPublic()
	payload["resolutions"] = coreResolutions
	payload["ratios"] = coreRatios
	payload["modes"] = coreModes
	payload["categories"] = coreCategories
	if !auth.Agent && str(auth.UserRow, "role") == "admin" {
		payload["storage"] = map[string]any{
			"root": a.StorageDir,
			"data": filepath.Join(a.Root, "data"),
		}
	}
	a.json(w, http.StatusOK, payload)
}

func (a *App) handleCoreChannels(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	var defaultChannel any
	if n := coreToInt(a.getSetting("default_channel_id", "0"), 0); n > 0 {
		defaultChannel = n
	}
	a.json(w, http.StatusOK, map[string]any{
		"channels":         a.channelPublicList(true),
		"defaultChannelId": defaultChannel,
	})
}

func (a *App) handleCoreDashboard(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	totalRow, _, err := a.queryRow("SELECT COUNT(*) AS n FROM projects")
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	projects, err := perfQueryFast(a, coreProjectRowsSQL("", "ORDER BY p.updated_at DESC", true), scanPerfProject, 3)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}

	genStats, _, err := a.queryRow(`SELECT
      COALESCE(SUM(status = 'succeeded'), 0) AS videos,
      COALESCE(SUM(status IN ('queued','submitting','processing')), 0) AS active,
      COALESCE(SUM(status = 'failed'), 0) AS failed,
      COALESCE(SUM(CASE WHEN status = 'succeeded' THEN duration ELSE 0 END), 0) AS total_duration
      FROM generations`)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	shotStats, _, err := a.queryRow(`SELECT COUNT(*) AS shots,
      COALESCE(SUM(status = 'ready'), 0) AS ready_shots FROM shots`)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	stats := map[string]any{
		"projects":      rowInt(totalRow, "n"),
		"videos":        rowInt(genStats, "videos"),
		"active":        rowInt(genStats, "active"),
		"failed":        rowInt(genStats, "failed"),
		"totalDuration": rowFloat(genStats, "total_duration"),
		"shots":         rowInt(shotStats, "shots"),
		"readyShots":    rowInt(shotStats, "ready_shots"),
	}

	templateRows, err := a.queryRows("SELECT * FROM prompt_templates ORDER BY is_featured DESC, usage_count DESC LIMIT 4")
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	templates := make([]map[string]any, 0, len(templateRows))
	for _, row := range templateRows {
		templates = append(templates, mapTemplate(row))
	}
	recent, err := a.coreListRecentGenerationsFast(5)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	user, err := a.coreFreshUser(rowInt(auth.UserRow, "id"))
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	defaultChannelID := coreToInt(a.getSetting("default_channel_id", "0"), 0)
	a.json(w, http.StatusOK, map[string]any{
		"user":              user,
		"stats":             stats,
		"projects":          projects,
		"recentGenerations": recent,
		"channels":          a.channelPublicList(true),
		"defaultChannelId":  defaultChannelID,
		"templates":         templates,
	})
}

// ---------- projects / episodes / shots ----------

func (a *App) handleCoreListProjects(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	search := r.URL.Query().Get("search")
	status := r.URL.Query().Get("status")
	var where []string
	var params []any
	if search != "" {
		pattern := "%" + coreEscapeLike(search) + "%"
		where = append(where, `(p.title LIKE ? ESCAPE '\' OR p.synopsis LIKE ? ESCAPE '\' OR p.genre LIKE ? ESCAPE '\')`)
		params = append(params, pattern, pattern, pattern)
	}
	if status != "" && status != "all" {
		where = append(where, "p.status = ?")
		params = append(params, status)
	}
	clause := ""
	if len(where) > 0 {
		clause = "WHERE " + strings.Join(where, " AND ")
	}
	projects, err := perfQueryFast(a, coreProjectRowsSQL(clause, "ORDER BY p.updated_at DESC, p.id DESC", false), scanPerfProject, params...)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	countRows, err := a.queryRows("SELECT status, COUNT(*) AS n FROM projects GROUP BY status")
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	counts := map[string]any{}
	for _, row := range countRows {
		counts[str(row, "status")] = rowInt(row, "n")
	}
	a.json(w, http.StatusOK, map[string]any{"projects": projects, "counts": counts})
}

func (a *App) handleCoreCreateProject(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	title := strings.TrimSpace(coreString(body["title"]))
	if coreRuneLen(title) < 1 || coreRuneLen(title) > 40 {
		a.fail(w, http.StatusBadRequest, "项目名称需为 1–40 个字符")
		return
	}
	synopsis := truncateRunes(strings.TrimSpace(coreString(body["synopsis"])), 1000)
	genre := truncateRunes(strings.TrimSpace(coreStringOr(body["genre"], "剧情")), 20)
	style := truncateRunes(strings.TrimSpace(coreStringOr(body["style"], "电影感 · 自然光影 · 细腻颗粒")), 80)
	aspect := "9:16"
	if value, ok := body["aspectRatio"].(string); ok && coreContains(coreRatios, value) && value != "自适应" {
		aspect = value
	}
	theme := "midnight"
	if value, ok := body["coverTheme"].(string); ok && coreContains(coreCoverThemes, value) {
		theme = value
	}
	duration, resolution := a.coreDefaults()
	now := nowISO()
	ownerID := rowInt(auth.UserRow, "id")
	var projectID int64
	err := a.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec(`INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, status, owner_id, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?)`,
			title, synopsis, genre, style, aspect, theme, ownerID, now, now)
		if err != nil {
			return err
		}
		projectID, err = res.LastInsertId()
		if err != nil {
			return err
		}
		res, err = tx.Exec("INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, 1, ?, ?)", projectID, "第一集 · 初见", now)
		if err != nil {
			return err
		}
		episodeID, err := res.LastInsertId()
		if err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
			VALUES (?, 'E01-F001', '新片段', 'omniref', ?, ?, ?, 1, 'draft', ?, ?)`,
			episodeID, aspect, duration, resolution, now, now)
		return err
	})
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.logActivity(auth.UserRow, "新建短剧项目", "project", strconv.FormatInt(projectID, 10), title, a.clientIP(r))
	a.coreWriteProjectDetail(w, http.StatusCreated, int(projectID))
}

func (a *App) handleCoreGetProject(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	id := pathID(r, "id")
	detail, err := a.coreGetProjectDetail(id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if detail == nil {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	a.json(w, http.StatusOK, detail)
}

func (a *App) handleCoreUpdateProject(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM projects WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	var fields []string
	var params []any
	push := func(column string, value any) {
		fields = append(fields, column+" = ?")
		params = append(params, value)
	}
	if _, exists := body["title"]; exists {
		title := strings.TrimSpace(coreJSString(body["title"]))
		if title == "" || coreRuneLen(title) > 40 {
			a.fail(w, http.StatusBadRequest, "项目名称需为 1–40 个字符")
			return
		}
		push("title", title)
	}
	if _, exists := body["synopsis"]; exists {
		push("synopsis", truncateRunes(strings.TrimSpace(coreJSString(body["synopsis"])), 1000))
	}
	if _, exists := body["genre"]; exists {
		genre := truncateRunes(strings.TrimSpace(coreJSString(body["genre"])), 20)
		if genre == "" {
			genre = "剧情"
		}
		push("genre", genre)
	}
	if _, exists := body["style"]; exists {
		push("style", truncateRunes(strings.TrimSpace(coreJSString(body["style"])), 80))
	}
	if _, exists := body["aspectRatio"]; exists {
		value, isString := body["aspectRatio"].(string)
		if !isString || !coreContains(coreRatios, value) || value == "自适应" {
			a.fail(w, http.StatusBadRequest, "无效的画面比例")
			return
		}
		push("aspect_ratio", value)
	}
	if value, exists := body["coverTheme"]; exists {
		if theme, isString := value.(string); isString && coreContains(coreCoverThemes, theme) {
			push("cover_theme", theme)
		}
	}
	if value, exists := body["status"]; exists {
		if status, isString := value.(string); isString && coreContains(coreProjectStatuses, status) {
			push("status", status)
		}
	}
	if value, exists := body["coverAsset"]; exists {
		push("cover_asset", coreString(value))
	}
	if len(fields) == 0 {
		a.coreWriteProjectDetail(w, http.StatusOK, id)
		return
	}
	push("updated_at", nowISO())
	params = append(params, id)
	if _, err := a.execSQL("UPDATE projects SET "+strings.Join(fields, ", ")+" WHERE id = ?", params...); err != nil {
		coreFailErr(a, w, err)
		return
	}
	detailTitle := coreStringOr(body["title"], str(row, "title"))
	a.logActivity(auth.UserRow, "编辑短剧项目", "project", strconv.Itoa(id), detailTitle, a.clientIP(r))
	a.coreWriteProjectDetail(w, http.StatusOK, id)
}

func (a *App) handleCoreDeleteProject(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	if !requireAdmin(auth, w) {
		return
	}
	coreStructureMu.Lock()
	defer coreStructureMu.Unlock()
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM projects WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	if _, err := a.execSQL("DELETE FROM projects WHERE id = ?", id); err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.logActivity(auth.UserRow, "删除短剧项目", "project", strconv.Itoa(id), str(row, "title"), a.clientIP(r))
	a.json(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleCoreCreateEpisode(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	coreStructureMu.Lock()
	defer coreStructureMu.Unlock()
	pid := pathID(r, "id")
	_, found, err := a.queryRow("SELECT id FROM projects WHERE id = ?", pid)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	maxRow, maxFound, err := a.queryRow("SELECT MAX(number) AS n FROM episodes WHERE project_id = ?", pid)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	maxNumber := 0
	if maxFound {
		maxNumber = int(rowInt(maxRow, "n"))
	}
	number := maxNumber + 1
	title := truncateRunes(strings.TrimSpace(coreStringOr(body["title"], fmt.Sprintf("第%d集 · 新篇章", number))), 40)
	now := nowISO()
	var episodeID int64
	err = a.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec("INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, ?, ?, ?)", pid, number, title, now)
		if err != nil {
			return err
		}
		episodeID, err = res.LastInsertId()
		if err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE projects SET updated_at = ? WHERE id = ?", now, pid)
		return err
	})
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.logActivity(auth.UserRow, "新增分集", "episode", strconv.FormatInt(episodeID, 10), title, a.clientIP(r))
	a.coreWriteProjectDetail(w, http.StatusCreated, pid)
}

func (a *App) handleCoreUpdateEpisode(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	coreStructureMu.Lock()
	defer coreStructureMu.Unlock()
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM episodes WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "分集不存在")
		return
	}
	title := strings.TrimSpace(coreString(body["title"]))
	if title == "" || coreRuneLen(title) > 50 {
		a.fail(w, http.StatusBadRequest, "分集标题需为 1–50 个字符")
		return
	}
	now := nowISO()
	err = a.withTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec("UPDATE episodes SET title = ? WHERE id = ?", title, id); err != nil {
			return err
		}
		_, err := tx.Exec("UPDATE projects SET updated_at = ? WHERE id = ?", now, row["project_id"])
		return err
	})
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.json(w, http.StatusOK, map[string]any{
		"id":        rowInt(row, "id"),
		"projectId": rowInt(row, "project_id"),
		"number":    rowInt(row, "number"),
		"title":     title,
		"createdAt": str(row, "created_at"),
	})
}

func (a *App) handleCoreDeleteEpisode(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	if !requireAdmin(auth, w) {
		return
	}
	coreStructureMu.Lock()
	defer coreStructureMu.Unlock()
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM episodes WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "分集不存在")
		return
	}
	countRow, _, err := a.queryRow("SELECT COUNT(*) AS n FROM episodes WHERE project_id = ?", row["project_id"])
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if rowInt(countRow, "n") <= 1 {
		a.fail(w, http.StatusBadRequest, "每个项目至少保留一个分集")
		return
	}
	now := nowISO()
	err = a.withTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec("DELETE FROM episodes WHERE id = ?", id); err != nil {
			return err
		}
		_, err := tx.Exec("UPDATE projects SET updated_at = ? WHERE id = ?", now, row["project_id"])
		return err
	})
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.logActivity(auth.UserRow, "删除分集", "episode", strconv.Itoa(id), str(row, "title"), a.clientIP(r))
	projectID := int(rowInt(row, "project_id"))
	detail, err := a.coreGetProjectDetail(projectID)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.json(w, http.StatusOK, map[string]any{"ok": true, "project": detail})
}

func (a *App) handleCoreCreateShot(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	coreStructureMu.Lock()
	defer coreStructureMu.Unlock()
	eid := pathID(r, "id")
	ep, found, err := a.queryRow("SELECT e.*, p.aspect_ratio FROM episodes e JOIN projects p ON p.id = e.project_id WHERE e.id = ?", eid)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "分集不存在")
		return
	}
	codeRows, err := a.queryRows("SELECT code FROM shots WHERE episode_id = ?", eid)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	maxNumber := 0
	for _, codeRow := range codeRows {
		if n := coreShotNumberFromCode(str(codeRow, "code")); n > maxNumber {
			maxNumber = n
		}
	}
	code := fmt.Sprintf("E%02d-F%03d", rowInt(ep, "number"), maxNumber+1)
	title := truncateRunes(strings.TrimSpace(coreStringOr(body["title"], "新片段")), 40)
	if title == "" {
		title = "新片段"
	}
	duration, resolution := a.coreDefaults()
	ratio := str(ep, "aspect_ratio")
	if ratio == "" {
		ratio = "9:16"
	}
	now := nowISO()
	var shotID int64
	err = a.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec(`INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
			VALUES (?, ?, ?, 'omniref', ?, ?, ?, ?, 'draft', ?, ?)`,
			eid, code, title, ratio, duration, resolution, maxNumber+1, now, now)
		if err != nil {
			return err
		}
		shotID, err = res.LastInsertId()
		if err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE projects SET updated_at = ? WHERE id = ?", now, ep["project_id"])
		return err
	})
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	shotRow, found, err := a.queryRow("SELECT * FROM shots WHERE id = ?", shotID)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusInternalServerError, "服务器内部错误")
		return
	}
	a.json(w, http.StatusCreated, map[string]any{
		"shot":      mapShot(shotRow),
		"projectId": rowInt(ep, "project_id"),
	})
}

func (a *App) handleCoreUpdateShot(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM shots WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "片段不存在")
		return
	}
	var fields []string
	var params []any
	push := func(column string, value any) {
		fields = append(fields, column+" = ?")
		params = append(params, value)
	}
	if value, exists := body["title"]; exists {
		title := strings.TrimSpace(coreJSString(value))
		if title == "" || coreRuneLen(title) > 50 {
			a.fail(w, http.StatusBadRequest, "片段标题需为 1–50 个字符")
			return
		}
		push("title", title)
	}
	if value, exists := body["prompt"]; exists {
		push("prompt", truncateRunes(coreString(value), 8000))
	}
	if value, exists := body["negativePrompt"]; exists {
		push("negative_prompt", truncateRunes(coreString(value), 2000))
	}
	if value, exists := body["mode"]; exists {
		mode, isString := value.(string)
		if !isString || !coreContains(coreModes, mode) {
			a.fail(w, http.StatusBadRequest, "无效的创作模式")
			return
		}
		push("mode", mode)
	}
	if value, exists := body["ratio"]; exists {
		ratio, isString := value.(string)
		if !isString || !coreContains(coreRatios, ratio) {
			a.fail(w, http.StatusBadRequest, "无效的画面比例")
			return
		}
		push("ratio", ratio)
	}
	if value, exists := body["duration"]; exists {
		duration := coreToInt(value, 0)
		if duration < mediaMinVideoDuration || duration > 60 {
			a.fail(w, http.StatusBadRequest, "无效的视频时长")
			return
		}
		push("duration", duration)
	}
	if value, exists := body["resolution"]; exists {
		resolution, isString := value.(string)
		if !isString || !coreContains(coreResolutions, resolution) {
			a.fail(w, http.StatusBadRequest, "无效的分辨率")
			return
		}
		push("resolution", resolution)
	}
	if value, exists := body["channelId"]; exists {
		if coreTruthy(value) {
			push("channel_id", coreToInt(value, 0))
		} else {
			push("channel_id", nil)
		}
	}
	if value, exists := body["modelKey"]; exists {
		push("model_id", truncateRunes(coreString(value), 100))
	}
	if value, exists := body["voice"]; exists {
		push("voice", truncateRunes(coreString(value), 80))
	}
	if value, exists := body["references"]; exists {
		refs, isArray := value.([]any)
		if !isArray {
			a.fail(w, http.StatusBadRequest, "references 必须是数组")
			return
		}
		cleaned, err := a.coreCleanRefs(refs, false)
		if err != nil {
			coreFailErr(a, w, err)
			return
		}
		if len(cleaned) > 40 {
			cleaned = cleaned[:40]
		}
		push("references_json", jsonText(cleaned))
	}
	if value, exists := body["firstRef"]; exists {
		encoded, err := a.coreSingleRefJSON(value)
		if err != nil {
			coreFailErr(a, w, err)
			return
		}
		push("first_ref_json", encoded)
	}
	if value, exists := body["lastRef"]; exists {
		encoded, err := a.coreSingleRefJSON(value)
		if err != nil {
			coreFailErr(a, w, err)
			return
		}
		push("last_ref_json", encoded)
	}
	if len(fields) == 0 {
		a.json(w, http.StatusOK, map[string]any{"shot": mapShot(row)})
		return
	}
	push("updated_at", nowISO())
	params = append(params, id)
	if _, err := a.execSQL("UPDATE shots SET "+strings.Join(fields, ", ")+" WHERE id = ?", params...); err != nil {
		coreFailErr(a, w, err)
		return
	}
	epRow, epFound, err := a.queryRow("SELECT project_id FROM episodes WHERE id = ?", row["episode_id"])
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if epFound {
		if _, err := a.execSQL("UPDATE projects SET updated_at = ? WHERE id = ?", nowISO(), epRow["project_id"]); err != nil {
			coreFailErr(a, w, err)
			return
		}
	}
	fresh, found, err := a.queryRow("SELECT * FROM shots WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "片段不存在")
		return
	}
	a.json(w, http.StatusOK, map[string]any{"shot": mapShot(fresh)})
}

func (a *App) handleCoreDeleteShot(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	if !requireAdmin(auth, w) {
		return
	}
	coreStructureMu.Lock()
	defer coreStructureMu.Unlock()
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM shots WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "片段不存在")
		return
	}
	if _, err := a.execSQL("DELETE FROM shots WHERE id = ?", id); err != nil {
		coreFailErr(a, w, err)
		return
	}
	detail := str(row, "code") + " " + str(row, "title")
	a.logActivity(auth.UserRow, "删除片段", "shot", strconv.Itoa(id), detail, a.clientIP(r))
	a.json(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleCoreDuplicateShot(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	coreStructureMu.Lock()
	defer coreStructureMu.Unlock()
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM shots WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "片段不存在")
		return
	}
	ep, epFound, err := a.queryRow("SELECT e.*, p.aspect_ratio FROM episodes e JOIN projects p ON p.id = e.project_id WHERE e.id = ?", row["episode_id"])
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !epFound {
		a.fail(w, http.StatusInternalServerError, "服务器内部错误")
		return
	}
	now := nowISO()
	var shotID int64
	var finalCode string
	err = a.withTx(func(tx *sql.Tx) error {
		maxRows, err := coreTxRows(tx, "SELECT MAX(sort_order) AS n FROM shots WHERE episode_id = ?", row["episode_id"])
		if err != nil {
			return err
		}
		maxOrder := int64(0)
		if len(maxRows) > 0 {
			maxOrder = rowInt(maxRows[0], "n")
		}
		codeRows, err := coreTxRows(tx, "SELECT code FROM shots WHERE episode_id = ?", row["episode_id"])
		if err != nil {
			return err
		}
		existing := make([]string, 0, len(codeRows))
		for _, codeRow := range codeRows {
			existing = append(existing, str(codeRow, "code"))
		}
		finalCode = coreNextDuplicateCode(str(row, "code"), existing)
		res, err := tx.Exec(`INSERT INTO shots (episode_id, code, title, prompt, negative_prompt, mode, ratio, duration, resolution, channel_id, model_id, voice, references_json, first_ref_json, last_ref_json, sort_order, status, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
			row["episode_id"], finalCode, row["title"], row["prompt"], row["negative_prompt"], row["mode"], row["ratio"],
			row["duration"], row["resolution"], row["channel_id"], row["model_id"], row["voice"],
			row["references_json"], row["first_ref_json"], row["last_ref_json"], maxOrder+1, now, now)
		if err != nil {
			return err
		}
		shotID, err = res.LastInsertId()
		if err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE projects SET updated_at = ? WHERE id = ?", now, ep["project_id"])
		return err
	})
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	detail := str(row, "code") + " → " + finalCode
	a.logActivity(auth.UserRow, "复制片段", "shot", strconv.FormatInt(shotID, 10), detail, a.clientIP(r))
	fresh, found, err := a.queryRow("SELECT * FROM shots WHERE id = ?", shotID)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusInternalServerError, "服务器内部错误")
		return
	}
	a.json(w, http.StatusCreated, map[string]any{
		"shot":      mapShot(fresh),
		"projectId": rowInt(ep, "project_id"),
	})
}

// ---------- prompt templates ----------

func (a *App) handleCoreListPromptTemplates(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	rows, err := a.queryRows("SELECT * FROM prompt_templates ORDER BY is_featured DESC, usage_count DESC, id ASC")
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	templates := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		templates = append(templates, mapTemplate(row))
	}
	a.json(w, http.StatusOK, map[string]any{"templates": templates})
}

func (a *App) handleCoreUsePromptTemplate(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM prompt_templates WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "提示词模板不存在")
		return
	}
	if _, err := a.execSQL("UPDATE prompt_templates SET usage_count = usage_count + 1 WHERE id = ?", row["id"]); err != nil {
		coreFailErr(a, w, err)
		return
	}
	fresh, found, err := a.queryRow("SELECT * FROM prompt_templates WHERE id = ?", row["id"])
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "提示词模板不存在")
		return
	}
	a.json(w, http.StatusOK, map[string]any{"template": mapTemplate(fresh)})
}

// ---------- project script ----------

func (a *App) handleCoreGetScript(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT script_text, script_filename, script_updated_at FROM projects WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	var updatedAt any
	if value := str(row, "script_updated_at"); value != "" {
		updatedAt = value
	}
	a.json(w, http.StatusOK, map[string]any{
		"scriptText":      str(row, "script_text"),
		"scriptFilename":  str(row, "script_filename"),
		"scriptUpdatedAt": updatedAt,
	})
}

func (a *App) handleCorePutScript(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	body, ok := coreReadBody(a, w, r)
	if !ok {
		return
	}
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM projects WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	text := coreNormalizeNewlines(coreStringNullish(body["scriptText"], ""))
	if coreRuneLen(text) > 200000 {
		a.fail(w, http.StatusBadRequest, "剧本内容过长（最多 200,000 字符），建议先按单集拆分")
		return
	}
	filenameRaw := str(row, "script_filename")
	if value, exists := body["scriptFilename"]; exists && value != nil {
		filenameRaw = coreJSString(value)
	}
	filename := truncateRunes(strings.TrimSpace(filenameRaw), 160)
	now := nowISO()
	if _, err := a.execSQL("UPDATE projects SET script_text = ?, script_filename = ?, script_updated_at = ?, updated_at = ? WHERE id = ?",
		text, filename, now, now, id); err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.logActivity(auth.UserRow, "保存项目剧本", "project", strconv.Itoa(id), fmt.Sprintf("%d 字符", coreRuneLen(text)), a.clientIP(r))
	a.json(w, http.StatusOK, map[string]any{
		"ok":              true,
		"scriptText":      text,
		"scriptFilename":  filename,
		"scriptUpdatedAt": now,
	})
}

type coreScriptUpload struct {
	Filename string
	Data     []byte
}

func coreReadScriptUpload(r *http.Request) (*coreScriptUpload, int, string) {
	if r.Body == nil {
		return nil, http.StatusBadRequest, "请选择剧本文件"
	}
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, http.StatusBadRequest, "请选择剧本文件"
	}
	var uploaded *coreScriptUpload
	parts := 0
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, http.StatusBadRequest, "请求格式不正确"
		}
		parts++
		if parts > coreScriptMaxParts {
			_ = part.Close()
			return nil, http.StatusBadRequest, "表单字段过多"
		}
		name := part.FormName()
		filename := part.FileName()
		if filename == "" {
			_, _ = io.Copy(io.Discard, io.LimitReader(part, 1<<20))
			_ = part.Close()
			continue
		}
		if name != "file" || uploaded != nil {
			_ = part.Close()
			return nil, http.StatusBadRequest, "一次只能上传一个文件"
		}
		data, readErr := io.ReadAll(io.LimitReader(part, coreScriptMaxBytes+1))
		_ = part.Close()
		if readErr != nil {
			return nil, http.StatusBadRequest, "请求格式不正确"
		}
		if len(data) > coreScriptMaxBytes {
			return nil, http.StatusRequestEntityTooLarge, fmt.Sprintf("文件不能超过 %dMB", coreScriptMaxBytes>>20)
		}
		uploaded = &coreScriptUpload{Filename: filename, Data: data}
	}
	if uploaded == nil {
		return nil, http.StatusBadRequest, "请选择剧本文件"
	}
	return uploaded, 0, ""
}

func coreDecodeScriptFilename(raw string) string {
	if raw == "" {
		return "script.txt"
	}
	if !utf8.ValidString(raw) {
		runes := make([]rune, len(raw))
		for i := 0; i < len(raw); i++ {
			runes[i] = rune(raw[i])
		}
		return string(runes)
	}
	allLatin1 := true
	for _, r := range raw {
		if r > 0xFF {
			allLatin1 = false
			break
		}
	}
	if allLatin1 {
		rawBytes := make([]byte, 0, len(raw))
		for _, r := range raw {
			rawBytes = append(rawBytes, byte(r))
		}
		if utf8.Valid(rawBytes) {
			decoded := string(rawBytes)
			for _, r := range decoded {
				if r > 0x7F {
					return decoded
				}
			}
		}
	}
	return raw
}

func coreNormalizeNewlines(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.ReplaceAll(s, "\r", "\n")
}

func coreDecodeUTF8Replacing(data []byte) string {
	var b strings.Builder
	for len(data) > 0 {
		r, size := utf8.DecodeRune(data)
		if r == utf8.RuneError && size == 1 {
			b.WriteRune(utf8.RuneError)
			data = data[1:]
			continue
		}
		b.Write(data[:size])
		data = data[size:]
	}
	return b.String()
}

func coreDecodeScriptBuffer(data []byte) string {
	text := strings.TrimPrefix(coreDecodeUTF8Replacing(data), "\ufeff")
	bad := strings.Count(text, "\ufffd")
	threshold := float64(coreRuneLen(text)) * 0.01
	if threshold < 3 {
		threshold = 3
	}
	if float64(bad) > threshold {
		text = coreDecodeGB18030(data)
	}
	text = coreNormalizeNewlines(text)
	text = strings.ReplaceAll(text, "\x00", "")
	return strings.TrimSpace(text)
}

func coreExtractDocxText(data []byte) (string, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return "", err
	}
	var document *zip.File
	for _, file := range zr.File {
		if strings.EqualFold(file.Name, "word/document.xml") {
			document = file
			break
		}
	}
	if document == nil {
		return "", errors.New("missing word/document.xml")
	}
	rc, err := document.Open()
	if err != nil {
		return "", err
	}
	defer rc.Close()
	decoder := xml.NewDecoder(io.LimitReader(rc, 64<<20))
	var out strings.Builder
	var paragraph strings.Builder
	inText := false
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", err
		}
		switch t := token.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "p":
				paragraph.Reset()
			case "t":
				inText = true
			case "tab":
				paragraph.WriteByte('\t')
			case "noBreakHyphen":
				paragraph.WriteString("\u2011")
			case "softHyphen":
				paragraph.WriteString("\u00AD")
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "t":
				inText = false
			case "p":
				out.WriteString(paragraph.String())
				out.WriteString("\n\n")
			}
		case xml.CharData:
			if inText {
				paragraph.Write([]byte(t))
			}
		}
	}
	return coreNormalizeNewlines(out.String()), nil
}

func (a *App) handleCoreUploadScript(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	uploaded, status, message := coreReadScriptUpload(r)
	if status != 0 {
		a.fail(w, status, message)
		return
	}
	id := pathID(r, "id")
	if _, found, err := a.queryRow("SELECT id FROM projects WHERE id = ?", id); err != nil {
		coreFailErr(a, w, err)
		return
	} else if !found {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	safeName := coreDecodeScriptFilename(uploaded.Filename)
	ext := strings.ToLower(filepath.Ext(safeName))
	switch ext {
	case ".txt", ".md", ".markdown", ".fountain", ".docx":
	default:
		a.fail(w, http.StatusBadRequest, "仅支持 TXT / MD / Fountain / DOCX 剧本文件")
		return
	}
	var text string
	if ext == ".docx" {
		extracted, err := coreExtractDocxText(uploaded.Data)
		if err != nil {
			a.fail(w, http.StatusBadRequest, "DOCX 读取失败，请确认文件未损坏，或另存为 TXT 后上传")
			return
		}
		text = strings.TrimSpace(coreNormalizeNewlines(extracted))
	} else {
		text = coreDecodeScriptBuffer(uploaded.Data)
	}
	charCount := coreRuneLen(text)
	if charCount < 10 {
		a.fail(w, http.StatusBadRequest, "剧本内容为空或过短，请检查文件后重试")
		return
	}
	if charCount > 200000 {
		msg := fmt.Sprintf("剧本内容过长（%s 字符，最多 200,000 字符），请先按单集拆分", coreFormatThousands(charCount))
		a.fail(w, http.StatusBadRequest, msg)
		return
	}
	now := nowISO()
	storedName := truncateRunes(safeName, 160)
	if _, err := a.execSQL("UPDATE projects SET script_text = ?, script_filename = ?, script_updated_at = ?, updated_at = ? WHERE id = ?",
		text, storedName, now, now, id); err != nil {
		coreFailErr(a, w, err)
		return
	}
	a.logActivity(auth.UserRow, "上传项目剧本", "project", strconv.Itoa(id), fmt.Sprintf("%s · %d 字符", safeName, charCount), a.clientIP(r))
	fresh, found, err := a.queryRow("SELECT * FROM projects WHERE id = ?", id)
	if err != nil {
		coreFailErr(a, w, err)
		return
	}
	if !found {
		a.fail(w, http.StatusNotFound, "项目不存在")
		return
	}
	a.json(w, http.StatusOK, map[string]any{
		"ok":              true,
		"scriptText":      text,
		"scriptFilename":  str(fresh, "script_filename"),
		"scriptUpdatedAt": now,
	})
}

// ---------- GB18030 decoding (WHATWG-style, non-fatal) ----------

const coreGB18030Compressed = "" +
	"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"

var coreGB18030Ranges = []coreGBRange{
	{0, 128}, {36, 165}, {38, 169}, {45, 178}, {50, 184}, {81, 216},
	{89, 226}, {95, 235}, {96, 238}, {100, 244}, {103, 248}, {104, 251},
	{105, 253}, {109, 258}, {126, 276}, {133, 284}, {148, 300}, {172, 325},
	{175, 329}, {179, 334}, {208, 364}, {306, 463}, {307, 465}, {308, 467},
	{309, 469}, {310, 471}, {311, 473}, {312, 475}, {313, 477}, {341, 506},
	{428, 594}, {443, 610}, {544, 712}, {545, 716}, {558, 730}, {741, 930},
	{742, 938}, {749, 962}, {750, 970}, {805, 1026}, {819, 1104}, {820, 1106},
	{7922, 8209}, {7924, 8215}, {7925, 8218}, {7927, 8222}, {7934, 8231}, {7943, 8241},
	{7944, 8244}, {7945, 8246}, {7950, 8252}, {8062, 8365}, {8148, 8452}, {8149, 8454},
	{8152, 8458}, {8164, 8471}, {8174, 8482}, {8236, 8556}, {8240, 8570}, {8262, 8596},
	{8264, 8602}, {8374, 8713}, {8380, 8720}, {8381, 8722}, {8384, 8726}, {8388, 8731},
	{8390, 8737}, {8392, 8740}, {8393, 8742}, {8394, 8748}, {8396, 8751}, {8401, 8760},
	{8406, 8766}, {8416, 8777}, {8419, 8781}, {8424, 8787}, {8437, 8802}, {8439, 8808},
	{8445, 8816}, {8482, 8854}, {8485, 8858}, {8496, 8870}, {8521, 8896}, {8603, 8979},
	{8936, 9322}, {8946, 9372}, {9046, 9548}, {9050, 9588}, {9063, 9616}, {9066, 9622},
	{9076, 9634}, {9092, 9652}, {9100, 9662}, {9108, 9672}, {9111, 9676}, {9113, 9680},
	{9131, 9702}, {9162, 9735}, {9164, 9738}, {9218, 9793}, {9219, 9795}, {11329, 11906},
	{11331, 11909}, {11334, 11913}, {11336, 11917}, {11346, 11928}, {11361, 11944}, {11363, 11947},
	{11366, 11951}, {11370, 11956}, {11372, 11960}, {11375, 11964}, {11389, 11979}, {11682, 12284},
	{11686, 12292}, {11687, 12312}, {11692, 12319}, {11694, 12330}, {11714, 12351}, {11716, 12436},
	{11723, 12447}, {11725, 12535}, {11730, 12543}, {11736, 12586}, {11982, 12842}, {11989, 12850},
	{12102, 12964}, {12336, 13200}, {12348, 13215}, {12350, 13218}, {12384, 13253}, {12393, 13263},
	{12395, 13267}, {12397, 13270}, {12510, 13384}, {12553, 13428}, {12851, 13727}, {12962, 13839},
	{12973, 13851}, {13738, 14617}, {13823, 14703}, {13919, 14801}, {13933, 14816}, {14080, 14964},
	{14298, 15183}, {14585, 15471}, {14698, 15585}, {15583, 16471}, {15847, 16736}, {16318, 17208},
	{16434, 17325}, {16438, 17330}, {16481, 17374}, {16729, 17623}, {17102, 17997}, {17122, 18018},
	{17315, 18212}, {17320, 18218}, {17402, 18301}, {17418, 18318}, {17859, 18760}, {17909, 18811},
	{17911, 18814}, {17915, 18820}, {17916, 18823}, {17936, 18844}, {17939, 18848}, {17961, 18872},
	{18664, 19576}, {18703, 19620}, {18814, 19738}, {18962, 19887}, {19043, 40870}, {33469, 59244},
	{33470, 59336}, {33471, 59367}, {33484, 59413}, {33485, 59417}, {33490, 59423}, {33497, 59431},
	{33501, 59437}, {33505, 59443}, {33513, 59452}, {33520, 59460}, {33536, 59478}, {33550, 59493},
	{37845, 63789}, {37921, 63866}, {37948, 63894}, {38029, 63976}, {38038, 63986}, {38064, 64016},
	{38065, 64018}, {38066, 64021}, {38069, 64025}, {38075, 64034}, {38076, 64037}, {38078, 64042},
	{39108, 65074}, {39109, 65093}, {39113, 65107}, {39114, 65112}, {39115, 65127}, {39116, 65132},
	{39265, 65375}, {39394, 65510},
}

func coreGB18030TableData() []uint16 {
	coreGBOnce.Do(func() {
		table := make([]uint16, 0, 23940)
		compressed, err := base64.StdEncoding.DecodeString(coreGB18030Compressed)
		if err != nil {
			coreGBTable = table
			return
		}
		zr, err := zlib.NewReader(bytes.NewReader(compressed))
		if err != nil {
			coreGBTable = table
			return
		}
		raw, err := io.ReadAll(zr)
		_ = zr.Close()
		if err != nil {
			coreGBTable = table
			return
		}
		prev := 0
		for i := 0; i < len(raw); {
			var ux uint64
			var shift uint
			for i < len(raw) {
				b := raw[i]
				i++
				ux |= uint64(b&0x7F) << shift
				if b&0x80 == 0 {
					break
				}
				shift += 7
			}
			delta := int64(ux>>1) ^ -int64(ux&1)
			cp := prev + int(delta)
			prev = cp
			if cp < 0 || cp > 0xFFFF {
				cp = 0
			}
			table = append(table, uint16(cp))
		}
		coreGBTable = table
	})
	return coreGBTable
}

func coreGB18030PointerToCP(pointer int) int {
	if pointer < 0 || pointer > 39419 {
		return -1
	}
	lo, hi := 0, len(coreGB18030Ranges)-1
	best := -1
	for lo <= hi {
		mid := (lo + hi) / 2
		if coreGB18030Ranges[mid].Start <= pointer {
			best = mid
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	if best < 0 {
		return -1
	}
	item := coreGB18030Ranges[best]
	cp := item.CP + (pointer - item.Start)
	if cp < 0 || cp > 0xFFFF {
		return -1
	}
	return cp
}

func coreDecodeGB18030(data []byte) string {
	table := coreGB18030TableData()
	var out strings.Builder
	i := 0
	for i < len(data) {
		b0 := data[i]
		if b0 < 0x80 {
			out.WriteByte(b0)
			i++
			continue
		}
		if b0 == 0x80 {
			out.WriteRune('\u20AC')
			i++
			continue
		}
		if b0 == 0xFF {
			out.WriteRune(utf8.RuneError)
			i++
			continue
		}
		if i+1 >= len(data) {
			out.WriteRune(utf8.RuneError)
			i++
			continue
		}
		b1 := data[i+1]
		if (b1 >= 0x40 && b1 <= 0x7E) || (b1 >= 0x80 && b1 <= 0xFE) {
			trailIndex := int(b1 - 0x40)
			if b1 > 0x7F {
				trailIndex = int(b1 - 0x41)
			}
			tableIndex := int(b0-0x81)*190 + trailIndex
			if tableIndex >= 0 && tableIndex < len(table) && table[tableIndex] != 0 {
				out.WriteRune(rune(table[tableIndex]))
			} else {
				out.WriteRune(utf8.RuneError)
			}
			i += 2
			continue
		}
		if b1 >= 0x30 && b1 <= 0x39 {
			if i+2 >= len(data) {
				out.WriteRune(utf8.RuneError)
				i += 2
				continue
			}
			b2 := data[i+2]
			if b2 < 0x81 || b2 > 0xFE {
				out.WriteRune(utf8.RuneError)
				i += 2
				continue
			}
			if i+3 >= len(data) {
				out.WriteRune(utf8.RuneError)
				i += 3
				continue
			}
			b3 := data[i+3]
			if b3 < 0x30 || b3 > 0x39 {
				out.WriteRune(utf8.RuneError)
				i += 3
				continue
			}
			pointer := (((int(b0-0x81)*10+int(b1-0x30))*126+int(b2-0x81))*10 + int(b3-0x30))
			cp := -1
			if pointer >= 189000 {
				if pointer <= 1237575 {
					cp = 0x10000 + (pointer - 189000)
				}
			} else {
				cp = coreGB18030PointerToCP(pointer)
			}
			if cp >= 0 {
				out.WriteRune(rune(cp))
			} else {
				out.WriteRune(utf8.RuneError)
			}
			i += 4
			continue
		}
		out.WriteRune(utf8.RuneError)
		i++
	}
	return strings.TrimPrefix(out.String(), "\ufeff")
}
