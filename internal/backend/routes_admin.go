// language: Go, file: internal/backend/routes_admin.go, package backend
// Admin management routes, settings, agent API keys and related helpers ported from server/index.js + server/agentAuth.js.
package backend

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---------- admin constants / small helpers ----------

var (
	adminProviders     = []string{"seedance", "ark", "openai_video", "demo"}
	adminResolutions   = []string{"480P", "720P", "1080P", "2K", "4K"}
	adminRatios        = []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"}
	adminModes         = []string{"omniref", "first_last", "text"}
	adminImageRes      = []string{"1K", "1.5K", "2K", "4K", "8K"}
	adminImageRatios   = []string{"auto", "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "1:4", "4:1", "1:8", "8:1"}
	adminImageFormats  = []string{"png", "jpeg", "webp", "gif"}
	adminMaxImagePrice = 1000000.0
	adminMaxVideoRate  = 1000000.0
	adminLLMProtocols  = []string{"openai_responses", "openai", "anthropic"}
	adminAgentScopes   = []string{"read", "write", "generate"}
	adminSkillOutputs  = []string{"image", "costume", "storyboard", "text"}
	adminSkillTones    = []string{"cobalt", "rose", "violet", "green", "amber"}
	adminRetentionDays = map[int]bool{0: true, 7: true, 15: true, 30: true, 90: true, 365: true}
	adminEmailRe       = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)
	adminColorRe       = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	adminHTTPURLRe     = regexp.MustCompile(`(?i)^https?://`)
	adminSkillKeyRe    = regexp.MustCompile(`^[a-z][a-z0-9_]{1,39}$`)
	adminWhitespaceRe  = regexp.MustCompile(`\s+`)
	adminNonIdentRe    = regexp.MustCompile(`[^a-zA-Z0-9_]`)
	adminIdentStartRe  = regexp.MustCompile(`^[a-zA-Z]`)
	adminLLMSplitRe    = regexp.MustCompile(`\r?\n|,`)

	adminChannelMu    sync.Mutex
	adminLlmChannelMu sync.Mutex
)

type adminHTTPError struct {
	status  int
	message string
}

func (e *adminHTTPError) Error() string { return e.message }

func adminErr(status int, message string) *adminHTTPError {
	return &adminHTTPError{status: status, message: message}
}

func (a *App) adminFailError(w http.ResponseWriter, err error) {
	var he *adminHTTPError
	if errors.As(err, &he) {
		a.fail(w, he.status, he.message)
		return
	}
	logf("[admin] %v", err)
	a.fail(w, 500, "服务器内部错误")
}

func (a *App) adminDBFail(w http.ResponseWriter, err error) {
	if err == nil {
		return
	}
	if strings.Contains(strings.ToLower(err.Error()), "constraint") {
		a.fail(w, 400, "数据约束冲突，请检查输入内容")
		return
	}
	logf("[admin] db error: %v", err)
	a.fail(w, 500, "服务器内部错误")
}

func adminContains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

func adminTruthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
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

// adminJSString mirrors JavaScript String(value) for the JSON value types used here.
func adminJSString(v any) string {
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
		if math.IsNaN(x) {
			return "NaN"
		}
		if math.IsInf(x, 1) {
			return "Infinity"
		}
		if math.IsInf(x, -1) {
			return "-Infinity"
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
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
				continue
			}
			parts[i] = adminJSString(item)
		}
		return strings.Join(parts, ",")
	case map[string]any:
		return "[object Object]"
	default:
		return fmt.Sprint(x)
	}
}

// adminOrEmpty mirrors `value || ”`.
func adminOrEmpty(v any) string {
	if !adminTruthy(v) {
		return ""
	}
	return adminJSString(v)
}

// adminStrOr mirrors `String(value ?? fallback)`.
func adminStrOr(v any, fallback string) string {
	if v == nil {
		return fallback
	}
	return adminJSString(v)
}

// adminIntJS mirrors util.toInt (parseInt(value, 10) with fallback).
func adminIntJS(v any, fallback int) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return fallback
		}
		return int(math.Trunc(x))
	case json.Number:
		if n, err := strconv.ParseInt(x.String(), 10, 64); err == nil {
			return int(n)
		}
		if f, err := strconv.ParseFloat(x.String(), 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return int(math.Trunc(f))
		}
		return fallback
	case string:
		s := strings.TrimSpace(x)
		i := 0
		if i < len(s) && (s[i] == '+' || s[i] == '-') {
			i++
		}
		start := i
		for i < len(s) && s[i] >= '0' && s[i] <= '9' {
			i++
		}
		if i == start {
			return fallback
		}
		n, err := strconv.Atoi(s[:i])
		if err != nil {
			return fallback
		}
		return n
	default:
		return fallback
	}
}

func adminNumberStrict(v any) (float64, bool) {
	switch x := v.(type) {
	case nil:
		return 0, true
	case float64:
		return x, !math.IsNaN(x) && !math.IsInf(x, 0)
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0, true
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return 0, false
		}
		return f, !math.IsNaN(f) && !math.IsInf(f, 0)
	case bool:
		if x {
			return 1, true
		}
		return 0, true
	default:
		return 0, false
	}
}

// adminNumberJS mirrors util.toNumber (Number(value) with fallback on non-finite).
func adminNumberJS(v any, fallback float64) float64 {
	f, ok := adminNumberStrict(v)
	if !ok {
		return fallback
	}
	return f
}

func adminRuneLen(s string) int { return len([]rune(s)) }

func adminClampInt(n, low, high int) int {
	if n < low {
		return low
	}
	if n > high {
		return high
	}
	return n
}

func adminClampFloat(n, low, high float64) float64 {
	if n < low {
		return low
	}
	if n > high {
		return high
	}
	return n
}

func adminUniqueStrings(list []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(list))
	for _, item := range list {
		if seen[item] {
			continue
		}
		seen[item] = true
		out = append(out, item)
	}
	return out
}

func adminNormalizeUpdateProxy(raw string) (string, bool) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", true
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Host == "" || parsed.Hostname() == "" || strings.HasSuffix(parsed.Host, ":") {
		return "", false
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https", "socks5", "socks5h":
	default:
		return "", false
	}
	if port := parsed.Port(); port != "" {
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return "", false
			}
		}
		n, convErr := strconv.Atoi(port)
		if convErr != nil || n < 1 || n > 65535 {
			return "", false
		}
	}
	return value, true
}

func adminStringList(v any) ([]string, bool) {
	arr, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		out = append(out, adminJSString(item))
	}
	return out, true
}

func adminMapOf(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

func adminRedact(text, secret string) string {
	if secret == "" || text == "" {
		return text
	}
	return strings.ReplaceAll(text, secret, "••••")
}

func (a *App) adminAuth(w http.ResponseWriter, r *http.Request) (*AuthInfo, bool) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return nil, false
	}
	if !requireAdmin(auth, w) {
		return nil, false
	}
	return auth, true
}

func (a *App) adminBody(w http.ResponseWriter, r *http.Request) (map[string]any, bool) {
	body, err := readJSONMap(r)
	if err != nil {
		a.fail(w, 400, "请求体格式错误")
		return nil, false
	}
	return body, true
}

func adminLogMap(row Row) map[string]any {
	return map[string]any{
		"id":         rowInt(row, "id"),
		"userId":     nullableInt(row, "user_id"),
		"userName":   str(row, "user_name"),
		"action":     str(row, "action"),
		"targetType": str(row, "target_type"),
		"targetId":   str(row, "target_id"),
		"detail":     str(row, "detail"),
		"createdAt":  str(row, "created_at"),
		"ip":         str(row, "ip"),
	}
}

func adminEscapeLike(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r == '\\' || r == '%' || r == '_' {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

func (a *App) adminFreshUser(id int64) map[string]any {
	row, _, _ := a.queryRow("SELECT * FROM users WHERE id = ?", id)
	return mapUser(row, false)
}

// ---------- route registration ----------

func (a *App) registerAdminRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/admin/overview", a.adminOverview)

	// API channels
	mux.HandleFunc("GET /api/admin/channels", a.adminListChannels)
	mux.HandleFunc("POST /api/admin/channels", a.adminCreateChannel)
	mux.HandleFunc("PATCH /api/admin/channels/{id}", a.adminUpdateChannel)
	mux.HandleFunc("DELETE /api/admin/channels/{id}", a.adminDeleteChannel)
	mux.HandleFunc("POST /api/admin/channels/{id}/test", a.adminTestChannelRoute)

	// Prompt templates
	mux.HandleFunc("GET /api/admin/prompt-templates", a.adminListTemplates)
	mux.HandleFunc("POST /api/admin/prompt-templates", a.adminCreateTemplate)
	mux.HandleFunc("PATCH /api/admin/prompt-templates/{id}", a.adminUpdateTemplate)
	mux.HandleFunc("DELETE /api/admin/prompt-templates/{id}", a.adminDeleteTemplate)

	// Users
	mux.HandleFunc("GET /api/admin/users", a.adminListUsers)
	mux.HandleFunc("POST /api/admin/users", a.adminCreateUser)
	mux.HandleFunc("PATCH /api/admin/users/{id}", a.adminUpdateUser)
	mux.HandleFunc("DELETE /api/admin/users/{id}", a.adminDeleteUser)
	mux.HandleFunc("GET /api/admin/users/{id}/activity-retention", a.adminGetUserActivityRetention)
	mux.HandleFunc("PATCH /api/admin/users/{id}/activity-retention", a.adminUpdateUserActivityRetention)

	// Settings / logs
	mux.HandleFunc("GET /api/admin/settings", a.adminGetSettings)
	mux.HandleFunc("PUT /api/admin/settings", a.adminPutSettings)
	mux.HandleFunc("GET /api/admin/logs", a.adminLogs)

	// LLM channels
	mux.HandleFunc("GET /api/admin/llm-channels", a.adminListLlmChannels)
	mux.HandleFunc("POST /api/admin/llm-channels", a.adminCreateLlmChannel)
	mux.HandleFunc("PATCH /api/admin/llm-channels/{id}", a.adminUpdateLlmChannel)
	mux.HandleFunc("DELETE /api/admin/llm-channels/{id}", a.adminDeleteLlmChannel)
	mux.HandleFunc("POST /api/admin/llm-channels/fetch-models", a.adminFetchLlmModels)
	mux.HandleFunc("POST /api/admin/llm-channels/{id}/test", a.adminTestLlmChannelRoute)

	// Skills
	mux.HandleFunc("GET /api/admin/skills", a.adminListSkills)
	mux.HandleFunc("POST /api/admin/skills", a.adminCreateSkill)
	mux.HandleFunc("PATCH /api/admin/skills/{id}", a.adminUpdateSkill)
	mux.HandleFunc("DELETE /api/admin/skills/{id}", a.adminDeleteSkill)

	// IP geolocation
	mux.HandleFunc("GET /api/admin/ip-lookup", a.adminIPLookup)

	// Agent API keys (admin + self-service)
	mux.HandleFunc("GET /api/admin/agent-keys", a.adminListAgentKeys)
	mux.HandleFunc("POST /api/admin/agent-keys", a.adminCreateAgentKey)
	mux.HandleFunc("DELETE /api/admin/agent-keys/{id}", a.adminDeleteAgentKey)
	mux.HandleFunc("GET /api/agent-keys", a.userListAgentKeys)
	mux.HandleFunc("POST /api/agent-keys", a.userCreateAgentKey)
	mux.HandleFunc("DELETE /api/agent-keys/{id}", a.userDeleteAgentKey)
}

// ---------- admin: overview ----------

func (a *App) adminOverview(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	now := time.Now()
	since := now.Add(-13 * 24 * time.Hour).UTC().Format("2006-01-02")
	totals, found, err := a.queryRow(`WITH generation_totals AS (
        SELECT COUNT(*) AS total,
          COALESCE(SUM(status = 'succeeded'), 0) AS succeeded,
          COALESCE(SUM(status = 'failed'), 0) AS failed,
          COALESCE(SUM(status IN ('queued','submitting','processing')), 0) AS active,
          SUM(actual_cost) AS actual, SUM(cost_estimate) AS estimated, AVG(elapsed_ms) AS avg_ms
        FROM generations
      ), image_totals AS (
        SELECT COUNT(*) AS images,
          COALESCE(SUM(status = 'succeeded'), 0) AS images_succeeded,
          COALESCE(SUM(status IN ('queued','submitting','processing')), 0) AS images_active
        FROM image_generations
      ), project_totals AS (SELECT COUNT(*) AS projects FROM projects),
      shot_totals AS (SELECT COUNT(*) AS shots FROM shots),
      user_totals AS (SELECT COUNT(*) AS users FROM users),
      asset_totals AS (SELECT COUNT(*) AS assets FROM assets)
      SELECT gt.*, it.*, pt.projects, st.shots, ut.users, at.assets
      FROM generation_totals gt, image_totals it, project_totals pt,
        shot_totals st, user_totals ut, asset_totals at`)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found || totals == nil {
		totals = Row{}
	}
	succeeded := rowInt(totals, "succeeded")
	failed := rowInt(totals, "failed")
	active := rowInt(totals, "active")
	total := rowInt(totals, "total")
	completedDenominator := succeeded + failed
	successRate := 0.0
	if completedDenominator != 0 {
		successRate = math.Round((float64(succeeded)/float64(completedDenominator))*1000) / 10
	}
	estimatedCost := math.Round(rowFloat(totals, "estimated")*100) / 100
	var actualCost any
	if totals["actual"] != nil {
		actualCost = math.Round(rowFloat(totals, "actual")*100) / 100
	}
	avgElapsed := 0.0
	if avgMS := rowFloat(totals, "avg_ms"); avgMS != 0 {
		avgElapsed = math.Round((avgMS/1000)*10) / 10
	}

	days := make([]map[string]any, 0, 14)
	dayIndex := map[string]int{}
	for i := 13; i >= 0; i-- {
		d := now.Add(-time.Duration(i) * 24 * time.Hour)
		key := d.UTC().Format("2006-01-02")
		dayIndex[key] = len(days)
		days = append(days, map[string]any{
			"day": key, "label": fmt.Sprintf("%d/%d", int(d.Month()), d.Day()),
			"total": int64(0), "succeeded": int64(0), "failed": int64(0), "active": int64(0),
		})
	}
	dayRows, err := a.queryRows(`SELECT substr(created_at,1,10) AS day, COUNT(*) AS total,
        SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status IN ('queued','submitting','processing') THEN 1 ELSE 0 END) AS active
       FROM generations WHERE created_at >= ? GROUP BY substr(created_at,1,10)`, since)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	for _, row := range dayRows {
		if idx, ok := dayIndex[str(row, "day")]; ok {
			days[idx]["total"] = rowInt(row, "total")
			days[idx]["succeeded"] = rowInt(row, "succeeded")
			days[idx]["failed"] = rowInt(row, "failed")
			days[idx]["active"] = rowInt(row, "active")
		}
	}

	usageRows, err := a.queryRows(`SELECT COALESCE(NULLIF(channel_name,''),'未知渠道') AS name, COUNT(*) AS value,
        SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded
       FROM generations GROUP BY COALESCE(NULLIF(channel_name,''),'未知渠道') ORDER BY value DESC`)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	channelUsage := make([]map[string]any, 0, len(usageRows))
	for _, row := range usageRows {
		channelUsage = append(channelUsage, map[string]any{
			"name": str(row, "name"), "value": rowInt(row, "value"), "succeeded": rowInt(row, "succeeded"),
		})
	}

	statusRows, err := a.queryRows("SELECT status, COUNT(*) AS value FROM generations GROUP BY status")
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	statusBreakdown := make([]map[string]any, 0, len(statusRows))
	for _, row := range statusRows {
		statusBreakdown = append(statusBreakdown, map[string]any{"name": str(row, "status"), "value": rowInt(row, "value")})
	}

	channelRows, err := a.queryRows("SELECT * FROM channels ORDER BY is_default DESC, priority ASC, id ASC")
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	channels := make([]map[string]any, 0, len(channelRows))
	enabledChannels := 0
	for _, row := range channelRows {
		mapped := mapChannel(row, false)
		if rowBool(row, "enabled") {
			enabledChannels++
		}
		channels = append(channels, mapped)
	}

	recentGenerations := []map[string]any{}
	genRows, err := a.queryRows(`SELECT g.*, p.title AS project_title, s.code AS shot_code, s.title AS shot_title, u.name AS user_name, e.number AS episode_number
      FROM generations g
      LEFT JOIN projects p ON p.id = g.project_id
      LEFT JOIN shots s ON s.id = g.shot_id
      LEFT JOIN users u ON u.id = g.user_id
      LEFT JOIN episodes e ON e.id = g.episode_id
      ORDER BY g.created_at DESC, g.rowid DESC LIMIT 6`)
	if err == nil {
		for _, row := range genRows {
			recentGenerations = append(recentGenerations, mapGeneration(row))
		}
	}

	recentLogs := []map[string]any{}
	logRows, err := a.queryRows("SELECT * FROM activity_logs ORDER BY id DESC LIMIT 8")
	if err == nil {
		for _, row := range logRows {
			recentLogs = append(recentLogs, adminLogMap(row))
		}
	}

	a.json(w, 200, map[string]any{
		"stats": map[string]any{
			"projects":          rowInt(totals, "projects"),
			"shots":             rowInt(totals, "shots"),
			"users":             rowInt(totals, "users"),
			"assets":            rowInt(totals, "assets"),
			"channels":          len(channels),
			"enabledChannels":   enabledChannels,
			"images":            rowInt(totals, "images"),
			"imagesSucceeded":   rowInt(totals, "images_succeeded"),
			"imagesActive":      rowInt(totals, "images_active"),
			"totalGenerations":  total,
			"succeeded":         succeeded,
			"failed":            failed,
			"active":            active,
			"successRate":       successRate,
			"estimatedCost":     estimatedCost,
			"actualCost":        actualCost,
			"avgElapsedSeconds": avgElapsed,
		},
		"series":            days,
		"channelUsage":      channelUsage,
		"statusBreakdown":   statusBreakdown,
		"channels":          channels,
		"recentGenerations": recentGenerations,
		"recentLogs":        recentLogs,
	})
}

// ---------- admin: channels ----------

type adminChannelInput struct {
	name             string
	provider         string
	baseURL          string
	modelsJSON       string
	enabled          int
	priority         int
	concurrencyLimit int
	timeoutSeconds   int
	proxyURL         string
	notes            string
}

func adminDefaultChannelTx(tx *sql.Tx, id int64) error {
	if _, err := tx.Exec("UPDATE channels SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END", id); err != nil {
		return err
	}
	value := ""
	if id > 0 {
		value = strconv.FormatInt(id, 10)
	}
	_, err := tx.Exec("INSERT INTO settings (key, value) VALUES ('default_channel_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", value)
	return err
}

func (a *App) adminSetDefaultChannelLocked(id int64) {
	if err := a.withTx(func(tx *sql.Tx) error { return adminDefaultChannelTx(tx, id) }); err != nil {
		logf("[admin] set default channel: %v", err)
	}
}

func (a *App) adminSyncDefaultChannelLocked() any {
	if current, ok, _ := a.queryRow("SELECT * FROM channels WHERE is_default = 1 LIMIT 1"); ok && current != nil && rowBool(current, "enabled") {
		id := rowInt(current, "id")
		_ = a.setSetting("default_channel_id", strconv.FormatInt(id, 10))
		return id
	}
	if next, ok, _ := a.queryRow("SELECT * FROM channels WHERE enabled = 1 ORDER BY priority ASC, id ASC LIMIT 1"); ok && next != nil {
		id := rowInt(next, "id")
		a.adminSetDefaultChannelLocked(id)
		return id
	}
	a.adminSetDefaultChannelLocked(0)
	return nil
}

func (a *App) adminChannelInput(body map[string]any, existing Row) (adminChannelInput, *adminHTTPError) {
	var out adminChannelInput
	provider := "seedance"
	if existing != nil {
		provider = str(existing, "provider")
	}
	if v, ok := body["provider"]; ok && v != nil {
		provider = adminJSString(v)
	}
	if !adminContains(adminProviders, provider) {
		return out, adminErr(400, "不支持的渠道协议")
	}
	name := ""
	if existing != nil {
		name = str(existing, "name")
	}
	if v, ok := body["name"]; ok && v != nil {
		name = adminJSString(v)
	}
	name = strings.TrimSpace(name)
	if n := adminRuneLen(name); n < 1 || n > 40 {
		return out, adminErr(400, "渠道名称需为 1–40 个字符")
	}
	baseURL := ""
	if existing != nil {
		baseURL = str(existing, "base_url")
	}
	if v, ok := body["baseUrl"]; ok && v != nil {
		baseURL = adminJSString(v)
	}
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if provider != "demo" && !adminHTTPURLRe.MatchString(baseURL) {
		return out, adminErr(400, "Base URL 需以 http:// 或 https:// 开头")
	}

	var modelsInput any
	if v, ok := body["models"]; ok && v != nil {
		modelsInput = v
	} else if existing != nil {
		modelsInput = jsonValue(str(existing, "models_json"), []any{})
	} else {
		modelsInput = []any{}
	}
	models, mErr := adminNormalizeModels(modelsInput)
	if mErr != nil {
		return out, mErr
	}

	enabled := 1
	if existing != nil {
		if rowBool(existing, "enabled") {
			enabled = 1
		} else {
			enabled = 0
		}
	}
	if v, ok := body["enabled"]; ok {
		if adminTruthy(v) {
			enabled = 1
		} else {
			enabled = 0
		}
	}

	priority := 10
	if existing != nil {
		priority = int(rowInt(existing, "priority"))
	}
	if v, ok := body["priority"]; ok {
		priority = adminIntJS(v, 10)
	}

	concurrency := 2
	if existing != nil {
		concurrency = int(rowInt(existing, "concurrency_limit"))
	}
	if v, ok := body["concurrencyLimit"]; ok && v != nil {
		concurrency = adminIntJS(v, 2)
	}
	concurrency = adminClampInt(concurrency, 1, 20)

	timeout := 1800
	if existing != nil {
		timeout = int(rowInt(existing, "timeout_seconds"))
	}
	if v, ok := body["timeoutSeconds"]; ok && v != nil {
		timeout = adminIntJS(v, 1800)
	}
	timeout = adminClampInt(timeout, 60, 86400)

	proxyURL := ""
	if existing != nil {
		proxyURL = str(existing, "proxy_url")
	}
	if v, ok := body["proxyUrl"]; ok && v != nil {
		proxyURL = adminJSString(v)
	}
	proxyURL = strings.TrimSpace(proxyURL)

	notes := ""
	if existing != nil {
		notes = str(existing, "notes")
	}
	if v, ok := body["notes"]; ok && v != nil {
		notes = adminJSString(v)
	}
	notes = truncateRunes(strings.TrimSpace(notes), 800)

	out = adminChannelInput{
		name: name, provider: provider, baseURL: "", modelsJSON: jsonText(models),
		enabled: enabled, priority: priority, concurrencyLimit: concurrency, timeoutSeconds: timeout,
		proxyURL: proxyURL, notes: notes,
	}
	if provider != "demo" {
		out.baseURL = baseURL
	}
	return out, nil
}

func adminNormalizeModels(input any) ([]map[string]any, *adminHTTPError) {
	list, ok := input.([]any)
	if !ok || len(list) == 0 {
		return nil, adminErr(400, "至少需要配置一个模型")
	}
	seen := map[string]bool{}
	out := make([]map[string]any, 0, len(list))
	for index, raw := range list {
		m := adminMapOf(raw)
		kind := "video"
		if v, ok := m["kind"].(string); ok && v == "image" {
			kind = "image"
		}
		id := strings.TrimSpace(adminOrEmpty(m["id"]))
		if id == "" {
			return nil, adminErr(400, fmt.Sprintf("第 %d 个模型缺少模型 ID", index+1))
		}
		key := strings.TrimSpace(adminOrEmpty(m["key"]))
		if key == "" {
			key = id
		}
		if key == "" {
			key = fmt.Sprintf("model-%d", index+1)
		}
		key = adminWhitespaceRe.ReplaceAllString(key, "-")
		if seen[key] {
			return nil, adminErr(400, "模型标识重复："+key)
		}
		seen[key] = true
		name := strings.TrimSpace(adminOrEmpty(m["name"]))
		if name == "" {
			name = id
		}
		description := strings.TrimSpace(adminOrEmpty(m["description"]))
		if kind == "image" {
			resolutions := []string{}
			if rawList, okList := adminStringList(m["resolutions"]); okList {
				for _, r := range rawList {
					upper := strings.ToUpper(r)
					if adminContains(adminImageRes, upper) {
						resolutions = append(resolutions, upper)
					}
				}
			}
			resolutions = adminUniqueStrings(resolutions)
			if len(resolutions) == 0 {
				resolutions = []string{"1K"}
			}
			ratios := []string{}
			if rawList, okList := adminStringList(m["ratios"]); okList {
				for _, r := range rawList {
					if r == "自适应" {
						r = "auto"
					}
					if adminContains(adminImageRatios, r) {
						ratios = append(ratios, r)
					}
				}
			}
			ratios = adminUniqueStrings(ratios)
			if len(ratios) == 0 {
				ratios = []string{"1:1"}
			}
			outputFormats := []string{}
			rawFormats, hasFormats := adminStringList(m["outputFormats"])
			if !hasFormats {
				rawFormats = []string{"png"}
			}
			for _, f := range rawFormats {
				lower := strings.ToLower(f)
				if !adminContains(adminImageFormats, lower) {
					return nil, adminErr(400, "不支持的图片输出格式："+lower)
				}
				outputFormats = append(outputFormats, lower)
			}
			outputFormats = adminUniqueStrings(outputFormats)
			if len(outputFormats) == 0 {
				outputFormats = []string{"png"}
			}
			rawPriceValue := adminNumberJS(m["price"], 0)
			if math.IsNaN(rawPriceValue) || math.IsInf(rawPriceValue, 0) || rawPriceValue < 0 || rawPriceValue > adminMaxImagePrice {
				return nil, adminErr(400, "图片模型价格必须在 0–1000000 之间")
			}
			price := rawPriceValue
			priceByResolution := map[string]any{}
			if byRes := adminMapOf(m["priceByResolution"]); byRes != nil {
				for _, r := range resolutions {
					if rawPrice, exists := byRes[r]; exists {
						v := adminNumberJS(rawPrice, price)
						if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > adminMaxImagePrice {
							return nil, adminErr(400, "图片模型价格必须在 0–1000000 之间")
						}
						priceByResolution[r] = v
					}
				}
			}
			supportsEdit := adminTruthy(m["supportsEdit"])
			maxRefsFallback := 0
			if supportsEdit {
				maxRefsFallback = 4
			}
			maxRefs := adminClampInt(adminIntJS(m["maxRefs"], maxRefsFallback), 0, 30)
			qualityOptions := []string{}
			if arr, okArr := m["qualityOptions"].([]any); okArr && len(arr) > 0 {
				for _, q := range arr {
					qualityOptions = append(qualityOptions, adminJSString(q))
				}
			} else {
				qualityOptions = []string{"auto", "low", "medium", "high"}
			}
			out = append(out, map[string]any{
				"kind": "image", "key": key, "id": id, "name": name, "description": description,
				"resolutions": resolutions, "ratios": ratios, "supportsEdit": supportsEdit, "maxRefs": maxRefs,
				"outputFormats": outputFormats, "supportsTransparent": adminTruthy(m["supportsTransparent"]),
				"supportsQuality": adminTruthy(m["supportsQuality"]), "qualityOptions": qualityOptions,
				"price": price, "priceByResolution": priceByResolution,
			})
			continue
		}
		durationValues := []int{}
		if arr, okArr := m["durations"].([]any); okArr {
			for _, d := range arr {
				n := adminIntJS(d, 0)
				if n >= mediaMinVideoDuration && n <= 60 {
					durationValues = append(durationValues, n)
				}
			}
		} else {
			for _, part := range strings.Split(adminOrEmpty(m["durations"]), ",") {
				n := adminIntJS(part, 0)
				if n >= mediaMinVideoDuration && n <= 60 {
					durationValues = append(durationValues, n)
				}
			}
		}
		durations := []int{}
		seenDur := map[int]bool{}
		for _, d := range durationValues {
			if !seenDur[d] {
				seenDur[d] = true
				durations = append(durations, d)
			}
		}
		sort.Ints(durations)
		if len(durations) == 0 {
			durations = []int{5, 10}
		}
		resolutions := []string{}
		if rawList, okList := adminStringList(m["resolutions"]); okList {
			for _, r := range rawList {
				upper := strings.ToUpper(r)
				if adminContains(adminResolutions, upper) {
					resolutions = append(resolutions, upper)
				}
			}
		}
		resolutions = adminUniqueStrings(resolutions)
		if len(resolutions) == 0 {
			resolutions = []string{"720P"}
		}
		ratios := []string{}
		if rawList, okList := adminStringList(m["ratios"]); okList {
			for _, r := range rawList {
				if adminContains(adminRatios, r) {
					ratios = append(ratios, r)
				}
			}
		}
		ratios = adminUniqueStrings(ratios)
		if len(ratios) == 0 {
			ratios = []string{"9:16", "16:9", "自适应"}
		}
		modes := []string{}
		if rawList, okList := adminStringList(m["modes"]); okList {
			for _, mode := range rawList {
				if adminContains(adminModes, mode) {
					modes = append(modes, mode)
				}
			}
		}
		modes = adminUniqueStrings(modes)
		if len(modes) == 0 {
			modes = []string{"text"}
		}
		supportsAudio := true
		if b, isBool := m["supportsAudio"].(bool); isBool && !b {
			supportsAudio = false
		}
		rawVideoRate := adminNumberJS(m["pricePerSecond"], 0)
		if math.IsNaN(rawVideoRate) || math.IsInf(rawVideoRate, 0) || rawVideoRate < 0 || rawVideoRate > adminMaxVideoRate {
			return nil, adminErr(400, "视频模型每秒价格必须在 0–1000000 之间")
		}
		out = append(out, map[string]any{
			"kind": "video", "key": key, "id": id, "name": name, "description": description,
			"durations": durations, "resolutions": resolutions, "ratios": ratios, "modes": modes,
			"supportsAudio": supportsAudio, "pricePerSecond": rawVideoRate,
		})
	}
	return out, nil
}

func (a *App) adminListChannels(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	rows, err := a.queryRows("SELECT * FROM channels ORDER BY is_default DESC, priority ASC, id ASC")
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	channels := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		channels = append(channels, mapChannel(row, false))
	}
	var defaultChannelID any
	if id := adminIntJS(a.getSetting("default_channel_id", "0"), 0); id != 0 {
		defaultChannelID = id
	}
	a.json(w, 200, map[string]any{"channels": channels, "defaultChannelId": defaultChannelID})
}

func (a *App) adminCreateChannel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	data, inputErr := a.adminChannelInput(body, nil)
	if inputErr != nil {
		a.fail(w, inputErr.status, inputErr.message)
		return
	}
	adminChannelMu.Lock()
	defer adminChannelMu.Unlock()
	apiKey := ""
	if data.provider != "demo" {
		apiKey = strings.TrimSpace(adminOrEmpty(body["apiKey"]))
	}
	now := nowISO()
	countRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM channels")
	count := int(rowInt(countRow, "n"))
	enc, hint := "", ""
	if apiKey != "" {
		enc = a.encryptSecret(apiKey)
		hint = keyHint(apiKey)
	}
	res, err := a.execSQL(`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, proxy_url, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
		data.name, data.provider, data.baseURL, enc, hint, data.modelsJSON, data.enabled, data.priority, data.concurrencyLimit, data.timeoutSeconds, data.proxyURL, data.notes, now, now)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	id, _ := res.LastInsertId()
	if adminTruthy(body["isDefault"]) || count == 0 {
		_, _ = a.execSQL("UPDATE channels SET enabled = 1 WHERE id = ?", id)
		a.adminSetDefaultChannelLocked(id)
	} else if _, found, _ := a.queryRow("SELECT id FROM channels WHERE is_default = 1 AND enabled = 1"); !found {
		a.adminSyncDefaultChannelLocked()
	}
	a.logActivity(auth.UserRow, "新增 API 渠道", "channel", strconv.FormatInt(id, 10), fmt.Sprintf("%s · %s", data.name, data.provider), a.clientIP(r))
	row, _, _ := a.queryRow("SELECT * FROM channels WHERE id = ?", id)
	a.json(w, 201, map[string]any{"channel": mapChannel(row, false)})
}

func (a *App) adminUpdateChannel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	adminChannelMu.Lock()
	defer adminChannelMu.Unlock()
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM channels WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "渠道不存在")
		return
	}
	data, inputErr := a.adminChannelInput(body, existing)
	if inputErr != nil {
		a.fail(w, inputErr.status, inputErr.message)
		return
	}
	apiKeyEnc := str(existing, "api_key_enc")
	hint := str(existing, "api_key_hint")
	if data.provider == "demo" {
		apiKeyEnc, hint = "", ""
	} else if adminTruthy(body["clearApiKey"]) {
		apiKeyEnc, hint = "", ""
	} else if key := strings.TrimSpace(adminOrEmpty(body["apiKey"])); key != "" {
		apiKeyEnc = a.encryptSecret(key)
		hint = keyHint(key)
	}
	enabled := data.enabled
	if adminTruthy(body["isDefault"]) && enabled == 0 {
		enabled = 1
	}
	_, err = a.execSQL(`UPDATE channels SET name = ?, provider = ?, base_url = ?, api_key_enc = ?, api_key_hint = ?, models_json = ?, enabled = ?, priority = ?, concurrency_limit = ?, timeout_seconds = ?, proxy_url = ?, notes = ?, updated_at = ? WHERE id = ?`,
		data.name, data.provider, data.baseURL, apiKeyEnc, hint, data.modelsJSON, enabled, data.priority, data.concurrencyLimit, data.timeoutSeconds, data.proxyURL, data.notes, nowISO(), id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if adminTruthy(body["isDefault"]) {
		a.adminSetDefaultChannelLocked(id)
	} else if rowBool(existing, "is_default") && enabled == 0 {
		a.adminSyncDefaultChannelLocked()
	} else if _, hasDefault, _ := a.queryRow("SELECT id FROM channels WHERE is_default = 1 AND enabled = 1"); !hasDefault {
		a.adminSyncDefaultChannelLocked()
	}
	a.logActivity(auth.UserRow, "编辑 API 渠道", "channel", strconv.FormatInt(id, 10), data.name, a.clientIP(r))
	row, _, _ := a.queryRow("SELECT * FROM channels WHERE id = ?", id)
	a.json(w, 200, map[string]any{"channel": mapChannel(row, false)})
}

func (a *App) adminDeleteChannel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	adminChannelMu.Lock()
	defer adminChannelMu.Unlock()
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM channels WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "渠道不存在")
		return
	}
	activeRow, _, activeErr := a.queryRow(`SELECT
		(SELECT COUNT(*) FROM generations WHERE channel_id = ? AND status IN ('queued','submitting','processing')) +
		(SELECT COUNT(*) FROM image_generations WHERE channel_id = ? AND status IN ('queued','submitting','processing')) AS n`, id, id)
	if activeErr != nil {
		a.adminDBFail(w, activeErr)
		return
	}
	if rowInt(activeRow, "n") > 0 {
		a.fail(w, 400, "该渠道仍有进行中的生成任务，请先取消或等待完成后再删除")
		return
	}
	countRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM channels")
	if rowInt(countRow, "n") <= 1 {
		a.fail(w, 400, "至少保留一个 API 渠道")
		return
	}
	if _, err := a.execSQL("DELETE FROM channels WHERE id = ?", id); err != nil {
		a.adminDBFail(w, err)
		return
	}
	a.adminSyncDefaultChannelLocked()
	a.logActivity(auth.UserRow, "删除 API 渠道", "channel", strconv.FormatInt(id, 10), str(existing, "name"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

func (a *App) adminTestChannelRoute(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	id := int64(pathID(r, "id"))
	row, found, err := a.queryRow("SELECT * FROM channels WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "渠道不存在")
		return
	}
	testOK, message := a.testProviderChannel(row)
	fresh, _, _ := a.queryRow("SELECT * FROM channels WHERE id = ?", id)
	result := map[string]any{"ok": testOK, "message": message}
	if fresh != nil && fresh["wallet_balance"] != nil {
		result["walletBalance"] = rowFloat(fresh, "wallet_balance")
	}
	statusText := "失败"
	if testOK {
		statusText = "成功"
	}
	a.logActivity(auth.UserRow, "测试 API 渠道", "channel", strconv.FormatInt(id, 10), fmt.Sprintf("%s：%s · %s", str(row, "name"), statusText, message), a.clientIP(r))
	result["channel"] = mapChannel(fresh, false)
	a.json(w, 200, result)
}

// ---------- admin: prompt templates ----------

type adminTemplateInput struct {
	title       string
	category    string
	description string
	content     string
	isFeatured  int
}

func adminValidateTemplate(body map[string]any, existing Row) (adminTemplateInput, *adminHTTPError) {
	var out adminTemplateInput
	title := ""
	content := ""
	category := "镜头"
	description := ""
	isFeatured := 0
	if existing != nil {
		title = str(existing, "title")
		content = str(existing, "content")
		category = str(existing, "category")
		description = str(existing, "description")
		if rowBool(existing, "is_featured") {
			isFeatured = 1
		}
	}
	if v, ok := body["title"]; ok && v != nil {
		title = adminJSString(v)
	}
	if v, ok := body["content"]; ok && v != nil {
		content = adminJSString(v)
	}
	if v, ok := body["category"]; ok && v != nil {
		category = adminJSString(v)
	}
	if v, ok := body["description"]; ok && v != nil {
		description = adminJSString(v)
	}
	if v, ok := body["isFeatured"]; ok {
		if adminTruthy(v) {
			isFeatured = 1
		} else {
			isFeatured = 0
		}
	}
	title = strings.TrimSpace(title)
	content = strings.TrimSpace(content)
	if n := adminRuneLen(title); n < 1 || n > 50 {
		return out, adminErr(400, "模板标题需为 1–50 个字符")
	}
	if n := adminRuneLen(content); n < 10 || n > 5000 {
		return out, adminErr(400, "模板内容需为 10–5000 个字符")
	}
	category = truncateRunes(strings.TrimSpace(category), 20)
	if category == "" {
		category = "镜头"
	}
	description = truncateRunes(strings.TrimSpace(description), 200)
	return adminTemplateInput{title: title, content: content, category: category, description: description, isFeatured: isFeatured}, nil
}

func (a *App) adminListTemplates(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	rows, err := a.queryRows("SELECT * FROM prompt_templates ORDER BY is_featured DESC, usage_count DESC, id DESC")
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	templates := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		templates = append(templates, mapTemplate(row))
	}
	a.json(w, 200, map[string]any{"templates": templates})
}

func (a *App) adminCreateTemplate(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	t, inputErr := adminValidateTemplate(body, nil)
	if inputErr != nil {
		a.fail(w, inputErr.status, inputErr.message)
		return
	}
	now := nowISO()
	res, err := a.execSQL("INSERT INTO prompt_templates (title, category, description, content, is_featured, usage_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
		t.title, t.category, t.description, t.content, t.isFeatured, now, now)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	id, _ := res.LastInsertId()
	a.logActivity(auth.UserRow, "新增提示词模板", "prompt", strconv.FormatInt(id, 10), t.title, a.clientIP(r))
	row, _, _ := a.queryRow("SELECT * FROM prompt_templates WHERE id = ?", id)
	a.json(w, 201, map[string]any{"template": mapTemplate(row)})
}

func (a *App) adminUpdateTemplate(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM prompt_templates WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "提示词模板不存在")
		return
	}
	t, inputErr := adminValidateTemplate(body, existing)
	if inputErr != nil {
		a.fail(w, inputErr.status, inputErr.message)
		return
	}
	if _, err := a.execSQL("UPDATE prompt_templates SET title = ?, category = ?, description = ?, content = ?, is_featured = ?, updated_at = ? WHERE id = ?",
		t.title, t.category, t.description, t.content, t.isFeatured, nowISO(), id); err != nil {
		a.adminDBFail(w, err)
		return
	}
	a.logActivity(auth.UserRow, "编辑提示词模板", "prompt", strconv.FormatInt(id, 10), t.title, a.clientIP(r))
	row, _, _ := a.queryRow("SELECT * FROM prompt_templates WHERE id = ?", id)
	a.json(w, 200, map[string]any{"template": mapTemplate(row)})
}

func (a *App) adminDeleteTemplate(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM prompt_templates WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "提示词模板不存在")
		return
	}
	if _, err := a.execSQL("DELETE FROM prompt_templates WHERE id = ?", id); err != nil {
		a.adminDBFail(w, err)
		return
	}
	a.logActivity(auth.UserRow, "删除提示词模板", "prompt", strconv.FormatInt(id, 10), str(existing, "title"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

// ---------- admin: users ----------

func (a *App) adminListUsers(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	rows, err := a.queryRows(`WITH project_counts AS (
        SELECT owner_id AS user_id, COUNT(*) AS project_count FROM projects GROUP BY owner_id
      ), generation_counts AS (
        SELECT user_id, COUNT(*) AS generation_count FROM generations GROUP BY user_id
      )
      SELECT u.id, u.uuid, u.name, u.email, u.role, u.status, u.credits, u.avatar_color,
        u.created_at, u.updated_at, u.last_login_at, u.last_login_ip,
        COALESCE(pc.project_count, 0) AS project_count,
        COALESCE(gc.generation_count, 0) AS generation_count
      FROM users u LEFT JOIN project_counts pc ON pc.user_id = u.id
      LEFT JOIN generation_counts gc ON gc.user_id = u.id ORDER BY u.id ASC`)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	users := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		user := mapUser(row, false)
		user["projectCount"] = rowInt(row, "project_count")
		user["generationCount"] = rowInt(row, "generation_count")
		users = append(users, user)
	}
	a.json(w, 200, map[string]any{"users": users})
}

func (a *App) adminCreateUser(w http.ResponseWriter, r *http.Request) {
	userMutationMu.Lock()
	defer userMutationMu.Unlock()
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	name := strings.TrimSpace(adminOrEmpty(body["name"]))
	email := strings.ToLower(strings.TrimSpace(adminOrEmpty(body["email"])))
	password := adminOrEmpty(body["password"])

	uuid := ""
	rawUUID, hasUUID := body["uuid"]
	if !hasUUID || rawUUID == nil || (func() bool { s, isStr := rawUUID.(string); return isStr && strings.TrimSpace(s) == "" })() {
		generated, err := a.generateUserUUID()
		if err != nil {
			a.adminFailError(w, adminErr(500, err.Error()))
			return
		}
		uuid = generated
	} else {
		s, isStr := rawUUID.(string)
		if !isStr {
			a.fail(w, 400, "用户 ID 需为 4–8 位数字")
			return
		}
		normalized, err := normalizeUserUUID(s)
		if err != nil {
			a.fail(w, 400, err.Error())
			return
		}
		uuid = normalized
	}

	if n := adminRuneLen(name); n < 1 || n > 30 {
		a.fail(w, 400, "姓名需为 1–30 个字符")
		return
	}
	if !adminEmailRe.MatchString(email) {
		a.fail(w, 400, "请输入有效邮箱")
		return
	}
	if adminRuneLen(password) < 8 {
		a.fail(w, 400, "初始密码至少 8 位")
		return
	}
	if _, exists, err := a.queryRow("SELECT id FROM users WHERE lower(email) = ?", email); err != nil {
		a.adminDBFail(w, err)
		return
	} else if exists {
		a.fail(w, 400, "该邮箱已被使用")
		return
	}
	if _, exists, err := a.queryRow("SELECT id FROM users WHERE uuid = ?", uuid); err != nil {
		a.adminDBFail(w, err)
		return
	} else if exists {
		a.fail(w, 409, "用户 ID 已被使用")
		return
	}
	role := "creator"
	if v, isStr := body["role"].(string); isStr && v == "admin" {
		role = "admin"
	}
	credits := adminIntJS(body["credits"], 10000)
	if credits < 0 || credits > 100000000 {
		a.fail(w, 400, "算力值需在 0–100000000 之间")
		return
	}
	color := "#4263ff"
	if v, isStr := body["avatarColor"].(string); isStr && adminColorRe.MatchString(v) {
		color = v
	}
	hash, err := hashPassword(password)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	now := nowISO()
	res, err := a.execSQL(`INSERT INTO users (uuid, name, email, password_hash, role, status, credits, avatar_color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
		uuid, name, email, hash, role, credits, color, now, now)
	if err != nil {
		lowerErr := strings.ToLower(err.Error())
		if strings.Contains(lowerErr, "users.uuid") {
			a.fail(w, 409, "用户 ID 已被使用")
			return
		}
		if strings.Contains(lowerErr, "users.email") || strings.Contains(lowerErr, "unique") {
			a.fail(w, 400, "该邮箱已被使用")
			return
		}
		a.adminDBFail(w, err)
		return
	}
	id, _ := res.LastInsertId()
	a.logActivity(auth.UserRow, "新建成员账号", "user", strconv.FormatInt(id, 10), fmt.Sprintf("%s · %s · 用户 ID %s", name, role, uuid), a.clientIP(r))
	a.json(w, 201, map[string]any{"user": a.adminFreshUser(id)})
}

func (a *App) adminUpdateUser(w http.ResponseWriter, r *http.Request) {
	userMutationMu.Lock()
	defer userMutationMu.Unlock()
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM users WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "用户不存在")
		return
	}
	currentID := rowInt(auth.UserRow, "id")
	sets := []string{}
	args := []any{}
	push := func(col string, val any) {
		sets = append(sets, col+" = ?")
		args = append(args, val)
	}

	if raw, has := body["uuid"]; has {
		s, isStr := raw.(string)
		if !isStr {
			a.fail(w, 400, "用户 ID 需为 4–8 位数字")
			return
		}
		normalized, nErr := normalizeUserUUID(s)
		if nErr != nil {
			a.fail(w, 400, nErr.Error())
			return
		}
		if _, conflict, err := a.queryRow("SELECT id FROM users WHERE uuid = ? AND id != ?", normalized, id); err != nil {
			a.adminDBFail(w, err)
			return
		} else if conflict {
			a.fail(w, 409, "用户 ID 已被使用")
			return
		}
		push("uuid", normalized)
	}
	if raw, has := body["name"]; has {
		name := strings.TrimSpace(adminJSString(raw))
		if n := adminRuneLen(name); n < 1 || n > 30 {
			a.fail(w, 400, "姓名需为 1–30 个字符")
			return
		}
		push("name", name)
	}
	if raw, has := body["role"]; has {
		role, isStr := raw.(string)
		if !isStr || (role != "admin" && role != "creator") {
			a.fail(w, 400, "无效的角色")
			return
		}
		if str(existing, "role") == "admin" && str(existing, "status") == "active" && role != "admin" {
			countRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")
			if rowInt(countRow, "n") <= 1 {
				a.fail(w, 400, "至少保留一个启用的管理员")
				return
			}
		}
		push("role", role)
	}
	if raw, has := body["status"]; has {
		status, isStr := raw.(string)
		if !isStr || (status != "active" && status != "disabled") {
			a.fail(w, 400, "无效的账号状态")
			return
		}
		if id == currentID && status != "active" {
			a.fail(w, 400, "不能停用当前登录的管理员账号")
			return
		}
		if str(existing, "role") == "admin" && str(existing, "status") == "active" && status == "disabled" {
			countRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")
			if rowInt(countRow, "n") <= 1 {
				a.fail(w, 400, "至少保留一个启用的管理员")
				return
			}
		}
		push("status", status)
	}
	if raw, has := body["credits"]; has {
		credits := adminIntJS(raw, 0)
		if credits < 0 || credits > 100000000 {
			a.fail(w, 400, "算力值需在 0–100000000 之间")
			return
		}
		push("credits", credits)
	}
	if raw, has := body["avatarColor"]; has {
		if color, isStr := raw.(string); isStr && adminColorRe.MatchString(color) {
			push("avatar_color", color)
		}
	}
	if raw, has := body["password"]; has && adminTruthy(raw) {
		password := adminJSString(raw)
		if adminRuneLen(password) < 8 {
			a.fail(w, 400, "新密码至少 8 位")
			return
		}
		hash, hErr := hashPassword(password)
		if hErr != nil {
			a.adminDBFail(w, hErr)
			return
		}
		push("password_hash", hash)
	}
	if len(sets) == 0 {
		a.json(w, 200, map[string]any{"user": a.adminFreshUser(id)})
		return
	}
	push("updated_at", nowISO())
	args = append(args, id)
	if _, err := a.execSQL("UPDATE users SET "+strings.Join(sets, ", ")+" WHERE id = ?", args...); err != nil {
		a.adminDBFail(w, err)
		return
	}
	detail := "调整信息"
	for _, key := range []string{"role", "status", "name"} {
		if v, has := body[key]; has && adminTruthy(v) {
			detail = adminJSString(v)
			break
		}
	}
	a.logActivity(auth.UserRow, "编辑成员账号", "user", strconv.FormatInt(id, 10), detail, a.clientIP(r))
	a.json(w, 200, map[string]any{"user": a.adminFreshUser(id)})
}

func (a *App) adminDeleteUser(w http.ResponseWriter, r *http.Request) {
	userMutationMu.Lock()
	defer userMutationMu.Unlock()
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	id := int64(pathID(r, "id"))
	if id == rowInt(auth.UserRow, "id") {
		a.fail(w, 400, "不能删除当前登录账号")
		return
	}
	existing, found, err := a.queryRow("SELECT * FROM users WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "用户不存在")
		return
	}
	if str(existing, "role") == "admin" && str(existing, "status") == "active" {
		countRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")
		if rowInt(countRow, "n") <= 1 {
			a.fail(w, 400, "至少保留一个启用的管理员账号")
			return
		}
	}
	if _, err := a.execSQL("DELETE FROM users WHERE id = ?", id); err != nil {
		a.adminDBFail(w, err)
		return
	}
	a.logActivity(auth.UserRow, "删除成员账号", "user", strconv.FormatInt(id, 10), str(existing, "email"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

// ---------- admin: activity retention / settings / logs ----------

func (a *App) adminEnsureUserActivitySchema() error {
	rows, err := a.queryRows("PRAGMA table_info(users)")
	if err != nil {
		return err
	}
	hasDays, hasNotBefore := false, false
	for _, row := range rows {
		switch str(row, "name") {
		case "activity_retention_days":
			hasDays = true
		case "activity_retention_not_before":
			hasNotBefore = true
		}
	}
	if !hasDays {
		if _, err := a.execSQL("ALTER TABLE users ADD COLUMN activity_retention_days INTEGER DEFAULT NULL"); err != nil && !strings.Contains(strings.ToLower(err.Error()), "duplicate") {
			return err
		}
	}
	if !hasNotBefore {
		if _, err := a.execSQL("ALTER TABLE users ADD COLUMN activity_retention_not_before TEXT"); err != nil && !strings.Contains(strings.ToLower(err.Error()), "duplicate") {
			return err
		}
	}
	return nil
}

func adminRetentionDaysFrom(v any) (int, bool) {
	switch x := v.(type) {
	case nil:
		return 0, false
	case int:
		if adminRetentionDays[x] {
			return x, true
		}
	case int64:
		n := int(x)
		if int64(n) == x && adminRetentionDays[n] {
			return n, true
		}
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) || x != math.Trunc(x) {
			return 0, false
		}
		n := int(x)
		if adminRetentionDays[n] {
			return n, true
		}
	case json.Number:
		if n, err := x.Int64(); err == nil {
			if adminRetentionDays[int(n)] {
				return int(n), true
			}
		}
	case string:
		switch strings.TrimSpace(x) {
		case "0":
			return 0, true
		case "7":
			return 7, true
		case "15":
			return 15, true
		case "30":
			return 30, true
		case "90":
			return 90, true
		case "365":
			return 365, true
		}
	}
	return 0, false
}

func adminAsDays(v any, fallback int) int {
	if v == nil {
		return fallback
	}
	if s, ok := v.(string); ok && s == "" {
		return fallback
	}
	if n, ok := adminRetentionDaysFrom(v); ok {
		return n
	}
	return fallback
}

func (a *App) adminReadRetentionSettings(s map[string]string) map[string]any {
	outputEnv := adminAsDays(os.Getenv("OUTPUT_RETENTION_DAYS"), 30)
	logEnv := adminAsDays(os.Getenv("LOG_RETENTION_DAYS"), 30)
	generated := adminAsDays(s["generated_retention_days"], outputEnv)
	logDays := adminAsDays(s["log_retention_days"], logEnv)
	return map[string]any{"generatedRetentionDays": generated, "logRetentionDays": logDays}
}

func adminFormatISO(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func adminParseISO(v string) int64 {
	s := strings.TrimSpace(v)
	if s == "" {
		return 0
	}
	layouts := []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.000Z0700", "2006-01-02 15:04:05", "2006-01-02T15:04:05", "2006-01-02"}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UnixMilli()
		}
	}
	return 0
}

func (a *App) adminRetentionSettingSnapshot() map[string]string {
	out := map[string]string{}
	rows, err := a.queryRows("SELECT key, value FROM settings WHERE key IN ('generated_retention_days', 'log_retention_days', 'retention_outputs_not_before', 'retention_logs_not_before', 'retention_initialized_at')")
	if err != nil {
		return out
	}
	for _, row := range rows {
		out[str(row, "key")] = str(row, "value")
	}
	return out
}

func (a *App) adminGetRetentionState() map[string]any {
	settings := a.adminRetentionSettingSnapshot()
	retSettings := a.adminReadRetentionSettings(settings)
	nullableSetting := func(key string) any {
		if v := settings[key]; v != "" {
			return v
		}
		return nil
	}
	lastRun := a.getSetting("retention_last_run_at", "")
	var lastRunValue any
	if lastRun != "" {
		lastRunValue = lastRun
	}
	enabledRaw, hasEnabled := os.LookupEnv("RETENTION_ENABLED")
	if !hasEnabled {
		enabledRaw = "1"
	}
	disabledRaw, hasDisabled := os.LookupEnv("RETENTION_DISABLED")
	if !hasDisabled {
		disabledRaw = "0"
	}
	enabledNorm := strings.ToLower(strings.TrimSpace(enabledRaw))
	disabledNorm := strings.ToLower(strings.TrimSpace(disabledRaw))
	autoCleanup := !adminContains([]string{"0", "false", "off"}, enabledNorm) && !adminContains([]string{"1", "true", "on"}, disabledNorm)
	return map[string]any{
		"generatedRetentionDays": retSettings["generatedRetentionDays"],
		"logRetentionDays":       retSettings["logRetentionDays"],
		"outputsNotBefore":       nullableSetting("retention_outputs_not_before"),
		"logsNotBefore":          nullableSetting("retention_logs_not_before"),
		"initializedAt":          nullableSetting("retention_initialized_at"),
		"lastRunAt":              lastRunValue,
		"autoCleanupEnabled":     autoCleanup,
		"intervalHours":          24,
		"graceHours":             24,
	}
}

func adminSettingTx(tx *sql.Tx, key string) (string, error) {
	var value string
	if err := tx.QueryRow("SELECT value FROM settings WHERE key = ?", key).Scan(&value); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		return "", err
	}
	return value, nil
}

func adminWriteSettingTx(tx *sql.Tx, key, value string) error {
	_, err := tx.Exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
	return err
}

func (a *App) adminReadRetentionSettingsTx(tx *sql.Tx) (int, int, error) {
	genRaw, err := adminSettingTx(tx, "generated_retention_days")
	if err != nil {
		return 0, 0, err
	}
	logRaw, err := adminSettingTx(tx, "log_retention_days")
	if err != nil {
		return 0, 0, err
	}
	policy := a.adminReadRetentionSettings(map[string]string{
		"generated_retention_days": genRaw,
		"log_retention_days":       logRaw,
	})
	return adminAsDays(policy["generatedRetentionDays"], 30), adminAsDays(policy["logRetentionDays"], 30), nil
}

func (a *App) adminInitRetentionTx(tx *sql.Tx, now time.Time) error {
	initialized, err := adminSettingTx(tx, "retention_initialized_at")
	if err != nil || initialized != "" {
		return err
	}
	genDays, logDays, err := a.adminReadRetentionSettingsTx(tx)
	if err != nil {
		return err
	}
	grace := adminFormatISO(now.Add(24 * time.Hour))
	for _, item := range []struct{ key, value string }{
		{"generated_retention_days", strconv.Itoa(genDays)},
		{"log_retention_days", strconv.Itoa(logDays)},
		{"retention_initialized_at", adminFormatISO(now)},
		{"retention_outputs_not_before", grace},
		{"retention_logs_not_before", grace},
	} {
		if err := adminWriteSettingTx(tx, item.key, item.value); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) adminApplyRetentionUpdatesTx(tx *sql.Tx, updates map[string]int, now time.Time) error {
	if len(updates) == 0 {
		return nil
	}
	beforeGen, beforeLog, err := a.adminReadRetentionSettingsTx(tx)
	if err != nil {
		return err
	}
	for _, field := range []string{"generatedRetentionDays", "logRetentionDays"} {
		days, ok := updates[field]
		if !ok {
			continue
		}
		outputs := field == "generatedRetentionDays"
		beforeDays := beforeLog
		settingKey, notBeforeKey := "log_retention_days", "retention_logs_not_before"
		if outputs {
			beforeDays = beforeGen
			settingKey, notBeforeKey = "generated_retention_days", "retention_outputs_not_before"
		}
		if err := adminWriteSettingTx(tx, settingKey, strconv.Itoa(days)); err != nil {
			return err
		}
		if days != 0 && (beforeDays == 0 || days < beforeDays) {
			prevRaw, err := adminSettingTx(tx, notBeforeKey)
			if err != nil {
				return err
			}
			prev := adminParseISO(prevRaw)
			next := now.Add(24 * time.Hour).UnixMilli()
			if prev > next {
				next = prev
			}
			if err := adminWriteSettingTx(tx, notBeforeKey, adminFormatISO(time.UnixMilli(next))); err != nil {
				return err
			}
		}
	}
	return nil
}

func (a *App) adminInitializeRetention(now time.Time) (map[string]any, error) {
	if err := a.adminEnsureUserActivitySchema(); err != nil {
		logf("[admin] ensure user activity schema: %v", err)
	}
	if err := a.withTx(func(tx *sql.Tx) error { return a.adminInitRetentionTx(tx, now) }); err != nil {
		return nil, err
	}
	return a.adminGetRetentionState(), nil
}

func (a *App) adminReadUserActivityRetention(userID int64) (map[string]any, *adminHTTPError) {
	if err := a.adminEnsureUserActivitySchema(); err != nil {
		logf("[admin] ensure user activity schema: %v", err)
		return nil, adminErr(500, "服务器内部错误")
	}
	row, found, err := a.queryRow("SELECT activity_retention_days, activity_retention_not_before FROM users WHERE id = ?", userID)
	if err != nil {
		logf("[admin] read user activity retention: %v", err)
		return nil, adminErr(500, "服务器内部错误")
	}
	if !found {
		return nil, adminErr(404, "用户不存在")
	}
	var activityDays any
	parsedActivity, hasActivity := adminRetentionDaysFrom(row["activity_retention_days"])
	if hasActivity {
		activityDays = parsedActivity
	}
	globalDays := adminAsDays(a.getSetting("log_retention_days", ""), adminAsDays(os.Getenv("LOG_RETENTION_DAYS"), 30))
	effective := globalDays
	if hasActivity {
		effective = parsedActivity
	}
	var notBefore any
	if v := str(row, "activity_retention_not_before"); v != "" {
		notBefore = v
	}
	return map[string]any{
		"activityRetentionDays":          activityDays,
		"effectiveActivityRetentionDays": effective,
		"activityRetentionNotBefore":     notBefore,
		"inheritsGlobal":                 !hasActivity,
		"globalLogRetentionDays":         globalDays,
	}, nil
}

func (a *App) adminApplyUserActivityRetention(userID int64, raw any, isNull bool, now time.Time) (map[string]any, *adminHTTPError) {
	var days any
	var daysValue int
	hasDays := false
	if !isNull {
		parsed, ok := adminRetentionDaysFrom(raw)
		if !ok {
			return nil, adminErr(400, "用户操作记录保存期限只支持 7、15、30、90、365 天或永久（0）")
		}
		days = parsed
		daysValue = parsed
		hasDays = true
	}
	before, rErr := a.adminReadUserActivityRetention(userID)
	if rErr != nil {
		return nil, rErr
	}
	if _, err := a.adminInitializeRetention(now); err != nil {
		logf("[admin] initialize retention: %v", err)
		return nil, adminErr(500, "服务器内部错误")
	}
	beforeEffective := adminAsDays(before["effectiveActivityRetentionDays"], 30)
	effective := beforeEffective
	if hasDays {
		effective = daysValue
	}
	var notBefore any
	if v, ok := before["activityRetentionNotBefore"].(string); ok && v != "" {
		notBefore = v
	}
	if effective != 0 && (beforeEffective == 0 || effective < beforeEffective) {
		prev := int64(0)
		if s, ok := notBefore.(string); ok {
			prev = adminParseISO(s)
		}
		next := now.Add(24 * time.Hour).UnixMilli()
		if prev > next {
			next = prev
		}
		notBefore = adminFormatISO(time.UnixMilli(next))
	} else if effective == 0 || effective > beforeEffective {
		notBefore = nil
	}
	if _, err := a.execSQL("UPDATE users SET activity_retention_days = ?, activity_retention_not_before = ? WHERE id = ?", days, notBefore, userID); err != nil {
		logf("[admin] update user activity retention: %v", err)
		return nil, adminErr(500, "服务器内部错误")
	}
	return a.adminReadUserActivityRetention(userID)
}

func (a *App) adminGetUserActivityRetention(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	retention, rErr := a.adminReadUserActivityRetention(int64(pathID(r, "id")))
	if rErr != nil {
		a.fail(w, rErr.status, rErr.message)
		return
	}
	a.json(w, 200, map[string]any{"retention": retention})
}

func (a *App) adminUpdateUserActivityRetention(w http.ResponseWriter, r *http.Request) {
	userMutationMu.Lock()
	defer userMutationMu.Unlock()
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	raw, has := body["activityRetentionDays"]
	if !has {
		a.fail(w, 400, "请设置操作记录保存期限")
		return
	}
	id := int64(pathID(r, "id"))
	retention, rErr := a.adminApplyUserActivityRetention(id, raw, raw == nil, time.Now())
	if rErr != nil {
		a.fail(w, rErr.status, rErr.message)
		return
	}
	detail := "跟随全局日志期限"
	if raw != nil {
		if days, okDays := adminRetentionDaysFrom(raw); okDays {
			if days == 0 {
				detail = "永久保存"
			} else {
				detail = fmt.Sprintf("保存 %d 天", days)
			}
		}
	}
	a.logActivity(auth.UserRow, "修改用户操作记录保存期限", "user", r.PathValue("id"), detail, a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true, "retention": retention})
}

func (a *App) adminGetSettings(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	s := a.getSettings()
	networkInfo := a.settingsNetworkInfo()
	lanEnabled := false
	if v, ok := networkInfo["lanEnabled"].(bool); ok {
		lanEnabled = v
	}
	retSettings := a.adminReadRetentionSettings(s)
	var defaultChannelID any
	if id := adminIntJS(s["default_channel_id"], 0); id != 0 {
		defaultChannelID = id
	}
	settings := map[string]any{
		"siteName":               defaultStr(s["site_name"], "幕光 AI"),
		"siteTagline":            defaultStr(s["site_tagline"], "短剧视频工坊"),
		"defaultVideoModel":      defaultStr(s["default_video_model"], "happywan-standard-r2v"),
		"defaultResolution":      defaultStr(s["default_resolution"], "1080P"),
		"defaultRatio":           defaultStr(s["default_ratio"], "9:16"),
		"defaultDuration":        adminIntJS(s["default_duration"], 5),
		"defaultChannelId":       defaultChannelID,
		"allowRegistration":      s["allow_registration"] == "true",
		"defaultCredits":         adminIntJS(s["default_credits"], 20000),
		"publicBaseUrl":          s["public_base_url"],
		"outboundProxy":          s["outbound_proxy"],
		"storageNote":            s["storage_note"],
		"lanEnabled":             lanEnabled,
		"generatedRetentionDays": retSettings["generatedRetentionDays"],
		"logRetentionDays":       retSettings["logRetentionDays"],
	}
	for k, v := range a.updateSettings(s) {
		settings[k] = v
	}
	channelRows, err := a.queryRows("SELECT id, name, provider, enabled FROM channels ORDER BY is_default DESC, priority ASC, id ASC")
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	channels := make([]map[string]any, 0, len(channelRows))
	for _, row := range channelRows {
		channels = append(channels, map[string]any{
			"id": rowInt(row, "id"), "name": str(row, "name"), "provider": str(row, "provider"), "enabled": rowBool(row, "enabled"),
		})
	}
	outputsCount := int64(0)
	if row, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM generations WHERE local_video_path IS NOT NULL AND local_video_path != ''"); row != nil {
		outputsCount = rowInt(row, "n")
	}
	imageOutputsCount := int64(0)
	if row, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM image_generations WHERE local_image_path IS NOT NULL AND local_image_path != ''"); row != nil {
		imageOutputsCount = rowInt(row, "n")
	}
	assetsCount := int64(0)
	if row, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM assets"); row != nil {
		assetsCount = rowInt(row, "n")
	}
	dbFile := strings.TrimSpace(os.Getenv("DB_FILE"))
	if dbFile == "" {
		dbFile = filepath.Join(a.DataDir, "muguang.db")
	}
	a.json(w, 200, map[string]any{
		"settings":  settings,
		"retention": a.adminGetRetentionState(),
		"network":   networkInfo,
		"channels":  channels,
		"runtime":   a.runtimeInfo(),
		"storage": map[string]any{
			"configDir":         a.DataDir,
			"storageDir":        a.StorageDir,
			"dataDir":           a.DataDir,
			"dbFile":            absClean(dbFile),
			"outputsCount":      outputsCount,
			"imageOutputsCount": imageOutputsCount,
			"assetsCount":       assetsCount,
		},
	})
}

func (a *App) adminPutSettings(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	adminChannelMu.Lock()
	defer adminChannelMu.Unlock()
	// Validate retention input first so invalid requests never partially apply.
	retentionUpdates := map[string]int{}
	for _, field := range []string{"generatedRetentionDays", "logRetentionDays"} {
		if raw, has := body[field]; has {
			days, valid := adminRetentionDaysFrom(raw)
			if !valid {
				label := "日志保存期限"
				if field == "generatedRetentionDays" {
					label = "生成产物保存期限"
				}
				a.fail(w, 400, label+"只支持 7、15、30、90、365 天或永久（0）")
				return
			}
			retentionUpdates[field] = days
		}
	}
	lanPresent := false
	lanValue := false
	if raw, has := body["lanEnabled"]; has {
		b, isBool := raw.(bool)
		if !isBool {
			a.fail(w, 400, "局域网开关必须是布尔值")
			return
		}
		lanPresent = true
		lanValue = b
	}

	type pendingWrite struct {
		key   string
		value string
	}
	writes := []pendingWrite{}
	channelAction := -1 // -1 none, 0 clear, >0 set default
	defaultChannelID := 0
	orderedKeys := []string{
		"siteName", "siteTagline", "defaultVideoModel", "defaultResolution", "defaultRatio", "defaultDuration",
		"defaultChannelId", "allowRegistration", "defaultCredits", "publicBaseUrl", "outboundProxy", "updateProxy", "storageNote",
		"generatedRetentionDays", "logRetentionDays", "lanEnabled",
		"updateChannel", "updateNotesMode", "updateButtonEnabled", "autoCheckUpdates", "updateCheckIntervalMinutes",
		"autoDownloadUpdates", "autoRestartAfterUpdate",
	}
	keyMap := map[string]string{
		"siteName": "site_name", "siteTagline": "site_tagline", "defaultVideoModel": "default_video_model",
		"defaultResolution": "default_resolution", "defaultRatio": "default_ratio", "defaultDuration": "default_duration",
		"defaultChannelId": "default_channel_id", "allowRegistration": "allow_registration", "defaultCredits": "default_credits",
		"publicBaseUrl": "public_base_url", "outboundProxy": "outbound_proxy", "storageNote": "storage_note",
		"updateProxy":            "update_proxy",
		"generatedRetentionDays": "generated_retention_days", "logRetentionDays": "log_retention_days", "lanEnabled": "lan_enabled",
		"updateChannel": "update_channel", "updateNotesMode": "update_notes_mode", "updateButtonEnabled": "update_button_enabled",
		"autoCheckUpdates": "auto_check_updates", "updateCheckIntervalMinutes": "update_check_interval_minutes",
		"autoDownloadUpdates": "auto_download_updates", "autoRestartAfterUpdate": "auto_restart_after_update",
	}
	loggedKeys := []string{}
	for _, key := range orderedKeys {
		raw, has := body[key]
		if !has {
			continue
		}
		loggedKeys = append(loggedKeys, key)
		switch key {
		case "generatedRetentionDays", "logRetentionDays", "lanEnabled":
			continue
		case "updateChannel":
			v, isStr := raw.(string)
			if !isStr || (v != "stable" && v != "beta") {
				a.fail(w, 400, "无效的更新渠道")
				return
			}
			writes = append(writes, pendingWrite{"update_channel", v})
		case "updateNotesMode":
			v, isStr := raw.(string)
			if !isStr || (v != "before" && v != "always" && v != "never") {
				a.fail(w, 400, "无效的更新内容显示方式")
				return
			}
			writes = append(writes, pendingWrite{"update_notes_mode", v})
		case "updateButtonEnabled", "autoCheckUpdates", "autoDownloadUpdates", "autoRestartAfterUpdate":
			b, isBool := raw.(bool)
			if !isBool {
				a.fail(w, 400, "更新开关必须是布尔值")
				return
			}
			writes = append(writes, pendingWrite{keyMap[key], strconv.FormatBool(b)})
		case "updateCheckIntervalMinutes":
			n := adminIntJS(raw, 360)
			if n != 30 && n != 60 && n != 360 && n != 1440 {
				a.fail(w, 400, "检查更新间隔只支持 30 分钟、1 小时、6 小时或 24 小时")
				return
			}
			writes = append(writes, pendingWrite{"update_check_interval_minutes", strconv.Itoa(n)})
		case "defaultResolution":
			res, isStr := raw.(string)
			if !isStr || !adminContains(adminResolutions, res) {
				a.fail(w, 400, "无效的默认分辨率")
				return
			}
			writes = append(writes, pendingWrite{"default_resolution", res})
		case "defaultRatio":
			ratio, isStr := raw.(string)
			if !isStr || !adminContains(adminRatios, ratio) {
				a.fail(w, 400, "无效的默认画幅")
				return
			}
			writes = append(writes, pendingWrite{"default_ratio", ratio})
		case "defaultDuration":
			d := adminIntJS(raw, 5)
			if d < mediaMinVideoDuration || d > 60 {
				a.fail(w, 400, "默认时长需在 4–60 秒之间")
				return
			}
			writes = append(writes, pendingWrite{"default_duration", strconv.Itoa(d)})
		case "allowRegistration":
			value := "false"
			if adminTruthy(raw) {
				value = "true"
			}
			writes = append(writes, pendingWrite{"allow_registration", value})
		case "defaultChannelId":
			id := 0
			if adminTruthy(raw) {
				id = adminIntJS(raw, 0)
			}
			if id != 0 {
				if _, exists, err := a.queryRow("SELECT id FROM channels WHERE id = ?", id); err != nil {
					a.adminDBFail(w, err)
					return
				} else if !exists {
					a.fail(w, 400, "默认渠道不存在")
					return
				}
				channelAction = 1
				defaultChannelID = id
			} else {
				channelAction = 0
			}
		case "publicBaseUrl", "outboundProxy":
			v := strings.TrimSpace(adminOrEmpty(raw))
			if v != "" && !adminHTTPURLRe.MatchString(v) {
				a.fail(w, 400, "请输入以 http:// 或 https:// 开头的地址")
				return
			}
			writes = append(writes, pendingWrite{keyMap[key], strings.TrimRight(v, "/")})
		case "updateProxy":
			v, isStr := raw.(string)
			if !isStr {
				a.fail(w, 400, "请输入有效的代理地址（支持 http://、https://、socks5://、socks5h://）")
				return
			}
			normalized, valid := adminNormalizeUpdateProxy(v)
			if !valid {
				a.fail(w, 400, "请输入有效的代理地址（支持 http://、https://、socks5://、socks5h://）")
				return
			}
			writes = append(writes, pendingWrite{"update_proxy", normalized})
		case "defaultCredits":
			n := adminIntJS(raw, 20000)
			if n < 0 {
				n = 0
			}
			writes = append(writes, pendingWrite{"default_credits", strconv.Itoa(n)})
		default:
			writes = append(writes, pendingWrite{keyMap[key], adminStrOr(raw, "")})
		}
	}

	now := time.Now()
	err := a.withTx(func(tx *sql.Tx) error {
		if err := a.adminInitRetentionTx(tx, now); err != nil {
			return err
		}
		if err := a.adminApplyRetentionUpdatesTx(tx, retentionUpdates, now); err != nil {
			return err
		}
		for _, item := range writes {
			if err := adminWriteSettingTx(tx, item.key, item.value); err != nil {
				return err
			}
		}
		if channelAction == 1 {
			return adminDefaultChannelTx(tx, int64(defaultChannelID))
		}
		if channelAction == 0 {
			return adminDefaultChannelTx(tx, 0)
		}
		return nil
	})
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	retention := a.adminGetRetentionState()

	networkChange := false
	networkBefore := a.settingsNetworkInfo()
	currentLan := false
	if v, ok := networkBefore["lanEnabled"].(bool); ok {
		currentLan = v
	}
	if lanPresent {
		targetSetting := "false"
		if lanValue {
			targetSetting = "true"
		}
		if err := a.setSetting("lan_enabled", targetSetting); err != nil {
			a.adminDBFail(w, err)
			return
		}
		networkChange = lanValue != currentLan
		if networkChange {
			if err := a.rebindNetwork(lanValue); err != nil {
				previous := "false"
				if currentLan {
					previous = "true"
				}
				_ = a.setSetting("lan_enabled", previous)
				logf("[network] 切换监听地址失败，已恢复原地址: %v", err)
			}
		}
	}
	a.logActivity(auth.UserRow, "更新系统设置", "settings", "", strings.Join(loggedKeys, ", "), a.clientIP(r))
	a.json(w, 200, map[string]any{
		"ok": true, "settings": a.getSettings(), "retention": retention,
		"network": networkBefore, "networkChanging": networkChange,
	})
}

func (a *App) adminLogs(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	q := r.URL.Query()
	limit := adminClampInt(adminIntJS(q.Get("limit"), 120), 1, 300)
	search := q.Get("search")
	action := strings.TrimSpace(q.Get("action"))
	userIDRaw := strings.TrimSpace(q.Get("userId"))
	where := []string{}
	params := []any{}
	if search != "" {
		like := "%" + adminEscapeLike(search) + "%"
		where = append(where, "(action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR user_name LIKE ? ESCAPE '\\')")
		params = append(params, like, like, like)
	}
	if action != "" {
		where = append(where, "action = ?")
		params = append(params, action)
	}
	if userIDRaw != "" {
		where = append(where, "user_id = ?")
		params = append(params, adminIntJS(userIDRaw, 0))
	}
	clause := ""
	if len(where) > 0 {
		clause = "WHERE " + strings.Join(where, " AND ")
	}
	now := time.Now().UTC()
	from := adminFormatISO(now.Add(-24 * time.Hour))
	to := adminFormatISO(now)
	summaryRow, _, err := a.queryRow(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END) AS last24h,
        SUM(CASE WHEN target_type IN ('generation','image_generation','script_run') THEN 1 ELSE 0 END) AS task_count
       FROM activity_logs `+clause, append([]any{from, to}, params...)...)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	summary := map[string]any{
		"total":     rowInt(summaryRow, "total"),
		"last24h":   rowInt(summaryRow, "last24h"),
		"taskCount": rowInt(summaryRow, "task_count"),
	}

	cursorRaw := q.Get("cursor")
	if cursorRaw == "" {
		cursorRaw = q.Get("beforeId")
	}
	cursor := adminIntJS(cursorRaw, 0)
	hasCursor := cursor > 0
	offset := 0
	offsetRaw := strings.TrimSpace(q.Get("offset"))
	if offsetRaw != "" {
		offset = adminIntJS(offsetRaw, 0)
		if offset < 0 {
			offset = 0
		}
	}
	pageClause := clause
	pageParams := append([]any{}, params...)
	if hasCursor {
		if pageClause == "" {
			pageClause = "WHERE id < ?"
		} else {
			pageClause += " AND id < ?"
		}
		pageParams = append(pageParams, cursor)
	}
	pageParams = append(pageParams, limit+1)
	if offset > 0 {
		pageParams = append(pageParams, offset)
	}
	pageSQL := `SELECT id, user_id, user_name, action, target_type, target_id, detail, ip, created_at
       FROM activity_logs ` + pageClause + ` ORDER BY id DESC LIMIT ?`
	if offset > 0 {
		pageSQL += " OFFSET ?"
	}
	pageRows, err := a.queryRows(pageSQL, pageParams...)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	hasMore := len(pageRows) > limit
	if hasMore {
		pageRows = pageRows[:limit]
	}
	logs := make([]map[string]any, 0, len(pageRows))
	for _, row := range pageRows {
		logs = append(logs, adminLogMap(row))
	}
	var nextCursor any
	if hasMore && len(pageRows) > 0 {
		nextCursor = rowInt(pageRows[len(pageRows)-1], "id")
	}
	a.json(w, 200, map[string]any{
		"logs": logs, "total": summary["total"], "summary": summary,
		"nextCursor": nextCursor, "hasMore": hasMore,
	})
}

// ---------- admin: LLM channels ----------

type adminLlmInput struct {
	name            string
	protocol        string
	baseURL         string
	modelsJSON      string
	defaultModel    string
	enabled         int
	temperature     float64
	maxTokens       int
	reasoningEffort string
	timeoutSeconds  int
	notes           string
}

func adminNormalizeLlmModels(input any) ([]map[string]any, *adminHTTPError) {
	var list []any
	if s, isStr := input.(string); isStr {
		for _, part := range adminLLMSplitRe.Split(s, -1) {
			line := strings.TrimSpace(part)
			if line == "" {
				continue
			}
			pieces := strings.Split(line, "|")
			id := strings.TrimSpace(pieces[0])
			name := strings.TrimSpace(strings.Join(pieces[1:], "|"))
			if name == "" {
				name = id
			}
			list = append(list, map[string]any{"id": id, "name": name})
		}
	} else if arr, ok := input.([]any); ok {
		list = arr
	} else {
		list = nil
	}
	if len(list) == 0 {
		return nil, adminErr(400, "至少配置一个模型 ID")
	}
	seen := map[string]bool{}
	out := make([]map[string]any, 0, len(list))
	for _, item := range list {
		var id, name string
		switch x := item.(type) {
		case string:
			id = strings.TrimSpace(x)
			name = id
		case map[string]any:
			id = strings.TrimSpace(adminOrEmpty(x["id"]))
			name = strings.TrimSpace(adminOrEmpty(x["name"]))
			if name == "" {
				name = id
			}
		default:
			continue
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		name = truncateRunes(name, 80)
		if name == "" {
			name = id
		}
		out = append(out, map[string]any{"id": id, "name": name})
	}
	if len(out) == 0 {
		return nil, adminErr(400, "模型 ID 不能为空")
	}
	return out, nil
}

func (a *App) adminSyncDefaultLlmChannelLocked() any {
	if current, found, _ := a.queryRow("SELECT * FROM llm_channels WHERE is_default = 1 AND enabled = 1 LIMIT 1"); found && current != nil {
		return rowInt(current, "id")
	}
	var nextID int64
	if next, found, _ := a.queryRow("SELECT * FROM llm_channels WHERE enabled = 1 ORDER BY id ASC LIMIT 1"); found && next != nil {
		nextID = rowInt(next, "id")
	}
	_, _ = a.execSQL("UPDATE llm_channels SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END", nextID)
	if nextID > 0 {
		return nextID
	}
	return nil
}

func (a *App) adminLlmInput(body map[string]any, existing Row) (adminLlmInput, *adminHTTPError) {
	var out adminLlmInput
	name := ""
	if existing != nil {
		name = str(existing, "name")
	}
	if v, ok := body["name"]; ok && v != nil {
		name = adminJSString(v)
	}
	name = strings.TrimSpace(name)
	if n := adminRuneLen(name); n < 1 || n > 50 {
		return out, adminErr(400, "渠道名称需为 1–50 个字符")
	}
	protocol := "openai"
	if existing != nil {
		protocol = str(existing, "protocol")
	}
	if v, ok := body["protocol"]; ok && v != nil {
		protocol = adminJSString(v)
	}
	if !adminContains(adminLLMProtocols, protocol) {
		return out, adminErr(400, "不支持的大语言协议")
	}
	baseURL := ""
	if existing != nil {
		baseURL = str(existing, "base_url")
	}
	if v, ok := body["baseUrl"]; ok && v != nil {
		baseURL = adminJSString(v)
	}
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if !adminHTTPURLRe.MatchString(baseURL) {
		return out, adminErr(400, "Base URL 需以 http:// 或 https:// 开头")
	}
	var modelsInput any
	if v, ok := body["models"]; ok && v != nil {
		modelsInput = v
	} else if existing != nil {
		modelsInput = jsonValue(str(existing, "models_json"), []any{})
	} else {
		modelsInput = []any{}
	}
	models, mErr := adminNormalizeLlmModels(modelsInput)
	if mErr != nil {
		return out, mErr
	}
	defaultModel := ""
	if existing != nil {
		defaultModel = str(existing, "default_model")
	}
	if v, ok := body["defaultModel"]; ok && v != nil {
		defaultModel = adminJSString(v)
	}
	defaultModel = strings.TrimSpace(defaultModel)
	foundModel := false
	for _, m := range models {
		if adminJSString(m["id"]) == defaultModel {
			foundModel = true
			break
		}
	}
	if !foundModel {
		defaultModel = adminJSString(models[0]["id"])
	}

	temperature := 0.7
	if existing != nil {
		temperature = rowFloat(existing, "temperature")
	}
	if v, ok := body["temperature"]; ok && v != nil {
		temperature = adminNumberJS(v, 0.7)
	}
	temperature = adminClampFloat(temperature, 0, 2)

	maxTokens := 32000
	if existing != nil {
		maxTokens = int(rowInt(existing, "max_tokens"))
	}
	if v, ok := body["maxTokens"]; ok && v != nil {
		maxTokens = adminIntJS(v, 32000)
	}
	maxTokens = adminClampInt(maxTokens, 256, 128000)

	effort := "low"
	if existing != nil {
		effort = str(existing, "reasoning_effort")
	}
	if v, ok := body["reasoningEffort"]; ok && v != nil {
		effort = adminJSString(v)
	}
	reasoningEffort := "low"
	if adminContains([]string{"off", "low", "medium", "high"}, effort) {
		reasoningEffort = effort
	}

	timeout := 600
	if existing != nil {
		timeout = int(rowInt(existing, "timeout_seconds"))
	}
	if v, ok := body["timeoutSeconds"]; ok && v != nil {
		timeout = adminIntJS(v, 600)
	}
	timeout = adminClampInt(timeout, 30, 3600)

	enabled := 1
	if existing != nil {
		if rowBool(existing, "enabled") {
			enabled = 1
		} else {
			enabled = 0
		}
	}
	if v, ok := body["enabled"]; ok {
		if adminTruthy(v) {
			enabled = 1
		} else {
			enabled = 0
		}
	}
	notes := ""
	if existing != nil {
		notes = str(existing, "notes")
	}
	if v, ok := body["notes"]; ok && v != nil {
		notes = adminJSString(v)
	}
	notes = truncateRunes(strings.TrimSpace(notes), 800)
	return adminLlmInput{
		name: name, protocol: protocol, baseURL: baseURL, modelsJSON: jsonText(models), defaultModel: defaultModel,
		enabled: enabled, temperature: temperature, maxTokens: maxTokens, reasoningEffort: reasoningEffort,
		timeoutSeconds: timeout, notes: notes,
	}, nil
}

func (a *App) adminListLlmChannels(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	rows, err := a.queryRows("SELECT * FROM llm_channels ORDER BY is_default DESC, id ASC")
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	channels := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		channels = append(channels, mapLlmChannel(row, false))
	}
	a.json(w, 200, map[string]any{"channels": channels})
}

func (a *App) adminCreateLlmChannel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	data, inputErr := a.adminLlmInput(body, nil)
	if inputErr != nil {
		a.fail(w, inputErr.status, inputErr.message)
		return
	}
	adminLlmChannelMu.Lock()
	defer adminLlmChannelMu.Unlock()
	apiKey := strings.TrimSpace(adminOrEmpty(body["apiKey"]))
	enc, hint := "", ""
	if apiKey != "" {
		enc = a.encryptSecret(apiKey)
		hint = keyHint(apiKey)
	}
	now := nowISO()
	countRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM llm_channels")
	count := int(rowInt(countRow, "n"))
	res, err := a.execSQL(`INSERT INTO llm_channels (name, protocol, base_url, api_key_enc, api_key_hint, models_json, default_model, enabled, is_default, temperature, max_tokens, reasoning_effort, timeout_seconds, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
		data.name, data.protocol, data.baseURL, enc, hint, data.modelsJSON, data.defaultModel, data.enabled,
		data.temperature, data.maxTokens, data.reasoningEffort, data.timeoutSeconds, data.notes, now, now)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	id, _ := res.LastInsertId()
	if adminTruthy(body["isDefault"]) || count == 0 {
		_, _ = a.execSQL("UPDATE llm_channels SET enabled = 1, is_default = CASE WHEN id = ? THEN 1 ELSE 0 END", id)
	} else if _, found, _ := a.queryRow("SELECT id FROM llm_channels WHERE is_default = 1 AND enabled = 1"); !found {
		a.adminSyncDefaultLlmChannelLocked()
	}
	a.logActivity(auth.UserRow, "新增大语言 API 渠道", "llm_channel", strconv.FormatInt(id, 10), fmt.Sprintf("%s · %s", data.name, data.protocol), a.clientIP(r))
	row, _, _ := a.queryRow("SELECT * FROM llm_channels WHERE id = ?", id)
	a.json(w, 201, map[string]any{"channel": mapLlmChannel(row, false)})
}

func (a *App) adminUpdateLlmChannel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	adminLlmChannelMu.Lock()
	defer adminLlmChannelMu.Unlock()
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM llm_channels WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "大语言渠道不存在")
		return
	}
	data, inputErr := a.adminLlmInput(body, existing)
	if inputErr != nil {
		a.fail(w, inputErr.status, inputErr.message)
		return
	}
	apiKeyEnc := str(existing, "api_key_enc")
	hint := str(existing, "api_key_hint")
	if adminTruthy(body["clearApiKey"]) {
		apiKeyEnc, hint = "", ""
	} else if key := strings.TrimSpace(adminOrEmpty(body["apiKey"])); key != "" {
		apiKeyEnc = a.encryptSecret(key)
		hint = keyHint(key)
	}
	enabled := data.enabled
	if adminTruthy(body["isDefault"]) && enabled == 0 {
		enabled = 1
	}
	_, err = a.execSQL(`UPDATE llm_channels SET name = ?, protocol = ?, base_url = ?, api_key_enc = ?, api_key_hint = ?, models_json = ?, default_model = ?, enabled = ?, temperature = ?, max_tokens = ?, reasoning_effort = ?, timeout_seconds = ?, notes = ?, updated_at = ? WHERE id = ?`,
		data.name, data.protocol, data.baseURL, apiKeyEnc, hint, data.modelsJSON, data.defaultModel, enabled,
		data.temperature, data.maxTokens, data.reasoningEffort, data.timeoutSeconds, data.notes, nowISO(), id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if adminTruthy(body["isDefault"]) {
		_, _ = a.execSQL("UPDATE llm_channels SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END", id)
	} else if rowBool(existing, "is_default") && enabled == 0 {
		a.adminSyncDefaultLlmChannelLocked()
	} else if _, hasDefault, _ := a.queryRow("SELECT id FROM llm_channels WHERE is_default = 1 AND enabled = 1"); !hasDefault {
		a.adminSyncDefaultLlmChannelLocked()
	}
	a.logActivity(auth.UserRow, "编辑大语言 API 渠道", "llm_channel", strconv.FormatInt(id, 10), data.name, a.clientIP(r))
	row, _, _ := a.queryRow("SELECT * FROM llm_channels WHERE id = ?", id)
	a.json(w, 200, map[string]any{"channel": mapLlmChannel(row, false)})
}

func (a *App) adminDeleteLlmChannel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	adminLlmChannelMu.Lock()
	defer adminLlmChannelMu.Unlock()
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM llm_channels WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "大语言渠道不存在")
		return
	}
	activeRow, _, activeErr := a.queryRow("SELECT COUNT(*) AS n FROM script_runs WHERE llm_channel_id = ? AND status IN ('queued','submitting','processing')", id)
	if activeErr != nil {
		a.adminDBFail(w, activeErr)
		return
	}
	if rowInt(activeRow, "n") > 0 {
		a.fail(w, 400, "该大语言渠道仍有进行中的技能任务，请先取消或等待完成后再删除")
		return
	}
	countRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM llm_channels")
	if rowInt(countRow, "n") <= 1 {
		a.fail(w, 400, "至少保留一个大语言 API 渠道；如需替换，请先新增另一个渠道")
		return
	}
	if _, err := a.execSQL("DELETE FROM llm_channels WHERE id = ?", id); err != nil {
		a.adminDBFail(w, err)
		return
	}
	a.adminSyncDefaultLlmChannelLocked()
	a.logActivity(auth.UserRow, "删除大语言 API 渠道", "llm_channel", strconv.FormatInt(id, 10), str(existing, "name"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

func (a *App) adminFetchLlmModels(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	var row Row
	if adminTruthy(body["channelId"]) {
		var qErr error
		row, _, qErr = a.queryRow("SELECT * FROM llm_channels WHERE id = ?", adminIntJS(body["channelId"], 0))
		if qErr != nil {
			a.adminDBFail(w, qErr)
			return
		}
	}
	protocol := ""
	if v, isStr := body["protocol"].(string); isStr && adminContains(adminLLMProtocols, v) {
		protocol = v
	} else if row != nil && str(row, "protocol") != "" {
		protocol = str(row, "protocol")
	} else {
		protocol = "openai"
	}
	rawBaseURL := strings.TrimSpace(adminOrEmpty(body["baseUrl"]))
	storedBaseURL := ""
	if row != nil {
		storedBaseURL = strings.TrimSpace(str(row, "base_url"))
	}
	apiKey := strings.TrimSpace(adminOrEmpty(body["apiKey"]))
	baseURL := rawBaseURL
	if row != nil {
		// A saved key is bound to its saved endpoint. Moving a request to a
		// different base URL must present an explicit key instead of silently
		// forwarding the stored credential to an attacker-controlled host.
		if rawBaseURL == "" || rawBaseURL == storedBaseURL {
			baseURL = storedBaseURL
		} else if apiKey == "" {
			a.fail(w, 400, "修改 Base URL 时必须重新填写 API Key，不能复用已保存的密钥")
			return
		}
	}
	if !adminHTTPURLRe.MatchString(baseURL) {
		a.fail(w, 400, "请先填写合法的 Base URL（以 http:// 或 https:// 开头）")
		return
	}
	if apiKey == "" && row != nil && !adminTruthy(body["clearApiKey"]) {
		apiKey = a.decryptSecret(str(row, "api_key_enc"))
	}
	if apiKey == "" {
		a.fail(w, 400, "请先填写 API Key，再获取可用模型")
		return
	}
	models, err := a.fetchLlmModels(baseURL, apiKey, protocol)
	if err != nil {
		var le *provLlmError
		if errors.As(err, &le) {
			status := le.Status
			if status < 400 || status > 599 {
				status = 502
			}
			a.fail(w, status, adminRedact(le.Message, apiKey))
			return
		}
		a.fail(w, 502, adminRedact(err.Error(), apiKey))
		return
	}
	endpoint, _ := provModelsEndpoint(baseURL, protocol)
	result := map[string]any{
		"models": models, "endpoint": endpoint, "count": len(models), "fetchedAt": nowISO(),
	}
	targetID := ""
	label := strings.TrimSpace(adminOrEmpty(body["name"]))
	if row != nil {
		targetID = strconv.FormatInt(rowInt(row, "id"), 10)
		if n := str(row, "name"); n != "" {
			label = n
		}
	}
	if label == "" {
		label = baseURL
	}
	a.logActivity(auth.UserRow, "获取可用模型", "llm_channel", targetID, fmt.Sprintf("%s：获取到 %d 个模型", label, len(models)), a.clientIP(r))
	a.json(w, 200, result)
}

func (a *App) adminTestLlmChannel(channel map[string]any, apiKey string) map[string]any {
	baseURL := strings.TrimSpace(adminJSStringOrEmpty(channel["baseUrl"]))
	if baseURL == "" {
		return map[string]any{"ok": false, "message": "请先填写 Base URL"}
	}
	if apiKey == "" {
		return map[string]any{"ok": false, "message": "请先填写 API Key"}
	}
	usedModel := strings.TrimSpace(adminJSStringOrEmpty(channel["defaultModel"]))
	if usedModel == "" {
		usedModel = adminFirstModelID(channel["models"])
	}
	if usedModel == "" {
		return map[string]any{"ok": false, "message": "请先配置至少一个模型"}
	}
	protocol := adminJSStringOrEmpty(channel["protocol"])
	if protocol == "" {
		protocol = "openai"
	}
	started := time.Now()
	if _, err := a.fetchLlmModels(baseURL, apiKey, protocol); err != nil {
		message := adminRedact(err.Error(), apiKey)
		var le *provLlmError
		if errors.As(err, &le) && le.Message != "" {
			message = adminRedact(le.Message, apiKey)
		}
		return map[string]any{"ok": false, "message": message}
	}
	return map[string]any{"ok": true, "message": fmt.Sprintf("连接成功 · 模型 %s · %.1fs", usedModel, time.Since(started).Seconds())}
}

func (a *App) adminTestLlmChannelRoute(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	id := int64(pathID(r, "id"))
	row, found, err := a.queryRow("SELECT * FROM llm_channels WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "大语言渠道不存在")
		return
	}
	channel := mapLlmChannel(row, false)
	apiKey := a.decryptSecret(str(row, "api_key_enc"))
	result := a.adminTestLlmChannel(channel, apiKey)
	testOK := adminTruthy(result["ok"])
	message := adminJSStringOrEmpty(result["message"])
	okInt := 0
	if testOK {
		okInt = 1
	}
	now := nowISO()
	_, _ = a.execSQL("UPDATE llm_channels SET last_test_at = ?, last_test_ok = ?, last_test_message = ?, updated_at = ? WHERE id = ?",
		now, okInt, message, now, id)
	statusText := "失败"
	if testOK {
		statusText = "成功"
	}
	a.logActivity(auth.UserRow, "测试大语言 API 渠道", "llm_channel", strconv.FormatInt(id, 10), fmt.Sprintf("%s：%s · %s", str(row, "name"), statusText, message), a.clientIP(r))
	fresh, _, _ := a.queryRow("SELECT * FROM llm_channels WHERE id = ?", id)
	result["channel"] = mapLlmChannel(fresh, false)
	a.json(w, 200, result)
}

func adminFirstModelID(models any) string {
	switch list := models.(type) {
	case []any:
		for _, item := range list {
			if m, ok := item.(map[string]any); ok {
				if id := strings.TrimSpace(adminOrEmpty(m["id"])); id != "" {
					return id
				}
			}
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	case []map[string]any:
		for _, m := range list {
			if id := strings.TrimSpace(adminOrEmpty(m["id"])); id != "" {
				return id
			}
		}
	}
	return ""
}

// adminJSStringOrEmpty mirrors String(value || ”) with null-safe nil handling.
func adminJSStringOrEmpty(v any) string {
	if v == nil {
		return ""
	}
	return adminOrEmpty(v)
}

// ---------- admin: skills ----------

func (a *App) adminListSkills(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	rows, err := a.queryRows("SELECT * FROM skills ORDER BY sort_order ASC, id ASC")
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	skills := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		skills = append(skills, mapSkill(row, true))
	}
	a.json(w, 200, map[string]any{"skills": skills})
}

func adminNormalizeSkillFields(input any) []map[string]any {
	arr, ok := input.([]any)
	if !ok {
		return []map[string]any{}
	}
	out := make([]map[string]any, 0, len(arr))
	used := map[string]bool{}
	for i := 0; i < len(arr) && len(out) < 10; i++ {
		raw := adminMapOf(arr[i])
		label := truncateRunes(strings.TrimSpace(adminOrEmpty(raw["label"])), 40)
		if label == "" {
			continue
		}
		key := adminOrEmpty(raw["key"])
		if key == "" {
			key = fmt.Sprintf("field_%d", i+1)
		} else {
			key = strings.TrimSpace(key)
		}
		key = adminNonIdentRe.ReplaceAllString(key, "_")
		if !adminIdentStartRe.MatchString(key) {
			key = "f_" + key
		}
		for used[key] {
			key = fmt.Sprintf("%s_%d", key, i+1)
		}
		used[key] = true
		fieldType := "text"
		if v, isStr := raw["type"].(string); isStr && v == "select" {
			fieldType = "select"
		}
		options := []map[string]any{}
		if fieldType == "select" {
			if optArr, okArr := raw["options"].([]any); okArr {
				for _, opt := range optArr {
					value := ""
					labelOpt := ""
					if om, okMap := opt.(map[string]any); okMap {
						if v, has := om["value"]; has && v != nil {
							value = strings.TrimSpace(adminJSString(v))
						} else if opt != nil {
							value = strings.TrimSpace(adminJSString(opt))
						}
						if v, has := om["label"]; has && v != nil {
							labelOpt = strings.TrimSpace(adminJSString(v))
						} else if v, has := om["value"]; has && v != nil {
							labelOpt = strings.TrimSpace(adminJSString(v))
						} else if opt != nil {
							labelOpt = strings.TrimSpace(adminJSString(opt))
						}
					} else if opt != nil {
						value = strings.TrimSpace(adminJSString(opt))
						labelOpt = value
					}
					if value == "" {
						continue
					}
					options = append(options, map[string]any{"value": value, "label": labelOpt})
					if len(options) >= 20 {
						break
					}
				}
			}
		}
		if len(options) == 0 && fieldType == "select" {
			options = []map[string]any{{"value": "auto", "label": "自动"}}
		}
		out = append(out, map[string]any{
			"key": key, "label": label, "type": fieldType,
			"defaultValue": truncateRunes(adminStrOr(raw["defaultValue"], ""), 200),
			"placeholder":  truncateRunes(adminStrOr(raw["placeholder"], ""), 200),
			"options":      options,
		})
	}
	return out
}

type adminSkillInput struct {
	name               string
	shortName          string
	badge              string
	outputType         string
	tone               string
	description        string
	taskLabel          string
	taskPlaceholder    string
	defaultInstruction string
	fieldsJSON         string
	content            string
	enabled            int
}

func (a *App) adminNormalizeSkillInput(body map[string]any, existing Row) (adminSkillInput, *adminHTTPError) {
	var out adminSkillInput
	name := ""
	if existing != nil {
		name = str(existing, "name")
	}
	if v, ok := body["name"]; ok && v != nil {
		name = adminJSString(v)
	}
	name = strings.TrimSpace(name)
	if n := adminRuneLen(name); n < 1 || n > 50 {
		return out, adminErr(400, "技能名称需为 1–50 个字符")
	}
	shortName := name
	if existing != nil {
		shortName = str(existing, "short_name")
	}
	if v, ok := body["shortName"]; ok && v != nil {
		shortName = adminJSString(v)
	}
	shortName = truncateRunes(strings.TrimSpace(shortName), 16)
	if shortName == "" {
		shortName = truncateRunes(name, 16)
	}
	description := ""
	if existing != nil {
		description = str(existing, "description")
	}
	if v, ok := body["description"]; ok && v != nil {
		description = adminJSString(v)
	}
	description = truncateRunes(strings.TrimSpace(description), 300)
	content := ""
	if existing != nil {
		content = str(existing, "content")
	}
	if v, ok := body["content"]; ok && v != nil {
		content = adminJSString(v)
	}
	content = strings.TrimSpace(content)
	if n := adminRuneLen(content); n < 20 {
		return out, adminErr(400, "技能规范内容至少需要 20 个字符")
	}
	if adminRuneLen(content) > 400000 {
		return out, adminErr(400, "技能规范内容不能超过 400,000 个字符")
	}
	outputRaw := any(nil)
	if existing != nil {
		outputRaw = str(existing, "output_type")
	}
	if v, ok := body["outputType"]; ok && v != nil {
		outputRaw = v
	}
	outputType := "image"
	if s, isStr := outputRaw.(string); isStr && adminContains(adminSkillOutputs, s) {
		outputType = s
	}
	toneRaw := any(nil)
	if existing != nil {
		toneRaw = str(existing, "tone")
	}
	if v, ok := body["tone"]; ok && v != nil {
		toneRaw = v
	}
	tone := "cobalt"
	if s, isStr := toneRaw.(string); isStr && adminContains(adminSkillTones, s) {
		tone = s
	}
	var fieldsRaw any = []any{}
	if v, ok := body["fields"]; ok && v != nil {
		fieldsRaw = v
	} else if existing != nil {
		fieldsRaw = jsonValue(str(existing, "fields_json"), []any{})
	}
	fields := adminNormalizeSkillFields(fieldsRaw)

	badge := "自定义技能"
	if existing != nil {
		badge = str(existing, "badge")
	}
	if v, ok := body["badge"]; ok && v != nil {
		badge = adminJSString(v)
	}
	badge = truncateRunes(strings.TrimSpace(badge), 30)
	if badge == "" {
		badge = "自定义技能"
	}
	taskLabel := "本次任务"
	if existing != nil {
		taskLabel = str(existing, "task_label")
	}
	if v, ok := body["taskLabel"]; ok && v != nil {
		taskLabel = adminJSString(v)
	}
	taskLabel = truncateRunes(strings.TrimSpace(taskLabel), 40)
	if taskLabel == "" {
		taskLabel = "本次任务"
	}
	taskPlaceholder := ""
	if existing != nil {
		taskPlaceholder = str(existing, "task_placeholder")
	}
	if v, ok := body["taskPlaceholder"]; ok && v != nil {
		taskPlaceholder = adminJSString(v)
	}
	taskPlaceholder = truncateRunes(strings.TrimSpace(taskPlaceholder), 300)
	defaultInstruction := ""
	if existing != nil {
		defaultInstruction = str(existing, "default_instruction")
	}
	if v, ok := body["defaultInstruction"]; ok && v != nil {
		defaultInstruction = adminJSString(v)
	}
	defaultInstruction = truncateRunes(strings.TrimSpace(defaultInstruction), 1000)
	enabled := 1
	if existing != nil {
		if rowBool(existing, "enabled") {
			enabled = 1
		} else {
			enabled = 0
		}
	}
	if v, ok := body["enabled"]; ok {
		if adminTruthy(v) {
			enabled = 1
		} else {
			enabled = 0
		}
	}
	return adminSkillInput{
		name: name, shortName: shortName, badge: badge, outputType: outputType, tone: tone,
		description: description, taskLabel: taskLabel, taskPlaceholder: taskPlaceholder,
		defaultInstruction: defaultInstruction, fieldsJSON: jsonText(fields), content: content, enabled: enabled,
	}, nil
}

func (a *App) adminGetSkillByKey(key string) map[string]any {
	row, found, err := a.queryRow("SELECT * FROM skills WHERE key = ?", key)
	if err != nil || !found {
		return nil
	}
	return mapSkill(row, true)
}

func (a *App) adminCreateSkill(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	key := strings.ToLower(strings.TrimSpace(adminOrEmpty(body["key"])))
	if !adminSkillKeyRe.MatchString(key) {
		a.fail(w, 400, "技能标识需为 2–40 位小写字母、数字或下划线，并以字母开头")
		return
	}
	if _, exists, err := a.queryRow("SELECT id FROM skills WHERE key = ?", key); err != nil {
		a.adminDBFail(w, err)
		return
	} else if exists {
		a.fail(w, 400, "技能标识已存在，请换一个")
		return
	}
	data, inputErr := a.adminNormalizeSkillInput(body, nil)
	if inputErr != nil {
		a.fail(w, inputErr.status, inputErr.message)
		return
	}
	maxRow, _, _ := a.queryRow("SELECT MAX(sort_order) AS n FROM skills")
	maxOrder := int(rowInt(maxRow, "n"))
	now := nowISO()
	res, err := a.execSQL(`INSERT INTO skills (key, name, short_name, badge, output_type, tone, description, task_label, task_placeholder, default_instruction, fields_json, content, builtin, enabled, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
		key, data.name, data.shortName, data.badge, data.outputType, data.tone, data.description, data.taskLabel,
		data.taskPlaceholder, data.defaultInstruction, data.fieldsJSON, data.content, data.enabled, maxOrder+10, now, now)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	id, _ := res.LastInsertId()
	a.logActivity(auth.UserRow, "新增技能", "skill", strconv.FormatInt(id, 10), fmt.Sprintf("%s（%s）", data.name, key), a.clientIP(r))
	a.json(w, 201, map[string]any{"skill": a.adminGetSkillByKey(key)})
}

func (a *App) adminUpdateSkill(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM skills WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "技能不存在")
		return
	}
	data, inputErr := a.adminNormalizeSkillInput(body, existing)
	if inputErr != nil {
		a.fail(w, inputErr.status, inputErr.message)
		return
	}
	sortOrder := int(rowInt(existing, "sort_order"))
	if raw, has := body["sortOrder"]; has {
		sortOrder = adminIntJS(raw, sortOrder)
	}
	if _, err := a.execSQL(`UPDATE skills SET name = ?, short_name = ?, badge = ?, output_type = ?, tone = ?, description = ?, task_label = ?, task_placeholder = ?, default_instruction = ?, fields_json = ?, content = ?, enabled = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
		data.name, data.shortName, data.badge, data.outputType, data.tone, data.description, data.taskLabel, data.taskPlaceholder,
		data.defaultInstruction, data.fieldsJSON, data.content, data.enabled, sortOrder, nowISO(), id); err != nil {
		a.adminDBFail(w, err)
		return
	}
	a.logActivity(auth.UserRow, "编辑技能", "skill", strconv.FormatInt(id, 10), data.name, a.clientIP(r))
	a.json(w, 200, map[string]any{"skill": a.adminGetSkillByKey(str(existing, "key"))})
}

func (a *App) adminDeleteSkill(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	id := int64(pathID(r, "id"))
	existing, found, err := a.queryRow("SELECT * FROM skills WHERE id = ?", id)
	if err != nil {
		a.adminDBFail(w, err)
		return
	}
	if !found {
		a.fail(w, 404, "技能不存在")
		return
	}
	if rowBool(existing, "builtin") {
		a.fail(w, 400, "内置技能不可删除，可以停用或直接修改内容")
		return
	}
	if _, err := a.execSQL("DELETE FROM skills WHERE id = ?", id); err != nil {
		a.adminDBFail(w, err)
		return
	}
	a.logActivity(auth.UserRow, "删除技能", "skill", strconv.FormatInt(id, 10), str(existing, "name"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

// ---------- admin: IP geolocation ----------

type adminIPCacheEntry struct {
	at    time.Time
	value map[string]any
}

var (
	adminIPCacheMu         sync.Mutex
	adminIPCache           = map[string]adminIPCacheEntry{}
	adminIPIPDisabledUntil time.Time
)

func adminNormalizeIP(raw string) string {
	out := strings.TrimSpace(raw)
	out = strings.TrimPrefix(out, "::ffff:")
	if parsed := net.ParseIP(out); parsed != nil {
		if v4 := parsed.To4(); v4 != nil {
			return v4.String()
		}
		return parsed.String()
	}
	return out
}

func adminIsPrivateIP(ip string) bool {
	clean := adminNormalizeIP(ip)
	parsed := net.ParseIP(clean)
	if parsed == nil {
		return true
	}
	if parsed.IsLoopback() || parsed.IsPrivate() || parsed.IsUnspecified() || parsed.IsMulticast() ||
		parsed.IsLinkLocalUnicast() || parsed.IsLinkLocalMulticast() || parsed.IsInterfaceLocalMulticast() {
		return true
	}
	if v4 := parsed.To4(); v4 != nil {
		// Carrier-grade NAT (100.64.0.0/10) and "this network" (0.0.0.0/8).
		if v4[0] == 0 || (v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127) {
			return true
		}
	}
	return false
}

func adminUniqJoin(parts ...string) string {
	seen := map[string]bool{}
	out := []string{}
	for _, part := range parts {
		s := strings.TrimSpace(part)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return strings.Join(out, " ")
}

func (a *App) adminFetchExternalJSON(target string, headers map[string]string, timeout time.Duration) (any, int, string, error) {
	client := provClient(provProxyFor(a, nil), timeout+2*time.Second)
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	status, body, _, err := provRequest(ctx, client, http.MethodGet, target, headers, nil, "")
	if err != nil {
		return nil, 0, "", err
	}
	return provParseJSON(body), status, string(body), nil
}

func (a *App) adminLookupIpSb(ip string) map[string]any {
	headers := map[string]string{"User-Agent": "MuguangStudio/1.0 (+local-admin-ip-lookup)", "Accept": "application/json"}
	data, status, _, err := a.adminFetchExternalJSON("https://api.ip.sb/geoip/"+url.PathEscape(ip), headers, 6500*time.Millisecond)
	if err != nil {
		msg := err.Error()
		if errors.Is(err, context.DeadlineExceeded) {
			msg = "timeout"
		}
		return map[string]any{"ok": false, "source": "ip.sb", "error": msg}
	}
	if status < 200 || status >= 300 {
		return map[string]any{"ok": false, "source": "ip.sb", "error": fmt.Sprintf("HTTP %d", status)}
	}
	m := adminMapOf(data)
	if m == nil {
		return map[string]any{"ok": false, "source": "ip.sb", "error": "empty response"}
	}
	if adminTruthy(m["error"]) {
		reason := provText(m["reason"])
		if reason == "" {
			reason = provText(m["error"])
		}
		if reason == "" {
			reason = "lookup failed"
		}
		return map[string]any{"ok": false, "source": "ip.sb", "error": reason}
	}
	country := provText(m["country"])
	region := provText(m["region"])
	city := provText(m["city"])
	isp := provText(m["isp"])
	if isp == "" {
		isp = provText(m["organization"])
	}
	org := provText(m["asn_organization"])
	if org == "" {
		org = provText(m["organization"])
	}
	var asn any
	if m["asn"] != nil {
		asn = m["asn"]
	}
	location := adminUniqJoin(country, region, city)
	if location == "" {
		location = "未知位置"
	}
	return map[string]any{
		"ok": true, "source": "ip.sb", "country": country, "region": region, "city": city,
		"isp": isp, "org": org, "asn": asn, "location": location,
	}
}

func (a *App) adminLookupIpip(ip string) map[string]any {
	parsed := net.ParseIP(ip)
	if parsed == nil || parsed.To4() == nil || strings.Contains(ip, ":") {
		return map[string]any{"ok": false, "source": "ipip.net", "error": "免费接口仅支持 IPv4"}
	}
	adminIPCacheMu.Lock()
	disabledUntil := adminIPIPDisabledUntil
	adminIPCacheMu.Unlock()
	if time.Now().Before(disabledUntil) {
		return map[string]any{"ok": false, "source": "ipip.net", "error": "免费接口暂时不可用，冷却中"}
	}
	if token := strings.TrimSpace(os.Getenv("IPIP_TOKEN")); token != "" {
		headers := map[string]string{"User-Agent": "MuguangStudio/1.0 (+local-admin-ip-lookup)", "Accept": "application/json", "Token": token}
		data, status, _, err := a.adminFetchExternalJSON("https://ipapi.ipip.net/query/"+url.PathEscape(ip), headers, 6500*time.Millisecond)
		if err == nil && status >= 200 && status < 300 {
			if m := adminMapOf(data); m != nil && provText(m["ret"]) == "ok" {
				if loc := adminMapOf(provNested(m, "data", "location")); loc != nil {
					country := provText(loc["country_name"])
					region := provText(loc["region_name"])
					city := provText(loc["city_name"])
					isp := provText(loc["isp_domain"])
					if isp == "" {
						isp = provText(loc["line"])
					}
					location := adminUniqJoin(country, region, city)
					if location == "" {
						location = "未知位置"
					}
					return map[string]any{
						"ok": true, "source": "ipip.net", "country": country, "region": region, "city": city,
						"isp": isp, "org": provText(loc["owner_domain"]), "location": location,
					}
				}
			}
		}
	}
	lastError := "unavailable"
	for _, target := range []string{"http://freeapi.ipip.net/" + url.PathEscape(ip), "https://freeapi.ipip.net/" + url.PathEscape(ip)} {
		headers := map[string]string{"User-Agent": "MuguangStudio/1.0 (+local-admin-ip-lookup)", "Accept": "application/json"}
		data, status, _, err := a.adminFetchExternalJSON(target, headers, 4500*time.Millisecond)
		if err != nil {
			lastError = err.Error()
			continue
		}
		if status >= 200 && status < 300 {
			if arr, okArr := data.([]any); okArr {
				at := func(i int) string {
					if i < len(arr) {
						return provText(arr[i])
					}
					return ""
				}
				country, region, city, district, isp := at(0), at(1), at(2), at(3), at(4)
				districtPart := district
				if district == city {
					districtPart = ""
				}
				location := adminUniqJoin(country, region, city, districtPart)
				if location != "" {
					return map[string]any{
						"ok": true, "source": "ipip.net", "country": country, "region": region, "city": city,
						"isp": isp, "org": "", "location": location,
					}
				}
				lastError = "empty response"
				continue
			}
		}
		if m := adminMapOf(data); m != nil && provText(m["msg"]) != "" {
			lastError = provText(m["msg"])
		} else {
			lastError = fmt.Sprintf("HTTP %d", status)
		}
	}
	adminIPCacheMu.Lock()
	adminIPIPDisabledUntil = time.Now().Add(10 * time.Minute)
	adminIPCacheMu.Unlock()
	return map[string]any{"ok": false, "source": "ipip.net", "error": lastError}
}

func (a *App) adminLookupIP(ip string) map[string]any {
	ip = adminNormalizeIP(ip)
	if ip == "" {
		return map[string]any{"ip": "", "private": true, "location": "未知", "isp": "", "sources": map[string]any{}}
	}
	if adminIsPrivateIP(ip) {
		parsed := net.ParseIP(ip)
		local := parsed != nil && parsed.IsLoopback()
		location := "局域网内网地址"
		isp := "局域网"
		if local {
			location = "本机回环地址"
			isp = "本机"
		}
		return map[string]any{
			"ip": ip, "private": true, "location": location, "country": "", "region": "", "city": "",
			"isp": isp, "sources": map[string]any{},
		}
	}
	adminIPCacheMu.Lock()
	cached, hasCached := adminIPCache[ip]
	adminIPCacheMu.Unlock()
	if hasCached && time.Since(cached.at) < 24*time.Hour {
		return cached.value
	}
	var ipSb, ipip map[string]any
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); ipSb = a.adminLookupIpSb(ip) }()
	go func() { defer wg.Done(); ipip = a.adminLookupIpip(ip) }()
	wg.Wait()
	if ipSb == nil {
		ipSb = map[string]any{"ok": false, "source": "ip.sb", "error": "network error"}
	}
	if ipip == nil {
		ipip = map[string]any{"ok": false, "source": "ipip.net", "error": "network error"}
	}
	ipSbOK := adminTruthy(ipSb["ok"])
	ipipOK := adminTruthy(ipip["ok"])
	primary := map[string]any(nil)
	if ipipOK {
		primary = ipip
	} else if ipSbOK {
		primary = ipSb
	}
	location := "归属地查询暂不可用"
	country, region, city, isp, org := "", "", "", "", ""
	if primary != nil {
		if v := provText(primary["location"]); v != "" {
			location = v
		}
		country, region, city = provText(primary["country"]), provText(primary["region"]), provText(primary["city"])
		isp, org = provText(primary["isp"]), provText(primary["org"])
	}
	if isp == "" {
		isp = provText(ipSb["isp"])
	}
	if org == "" {
		org = provText(ipSb["org"])
	}
	var asn any
	if ipSb["asn"] != nil {
		asn = ipSb["asn"]
	}
	sourceInfo := func(m map[string]any) map[string]any {
		okVal := adminTruthy(m["ok"])
		loc := ""
		if okVal {
			loc = provText(m["location"])
		}
		return map[string]any{"ok": okVal, "location": loc, "error": provText(m["error"])}
	}
	value := map[string]any{
		"ip": ip, "private": false, "location": location, "country": country, "region": region, "city": city,
		"isp": isp, "org": org, "asn": asn,
		"sources": map[string]any{"ipSb": sourceInfo(ipSb), "ipip": sourceInfo(ipip)},
	}
	if ipSbOK || ipipOK {
		adminIPCacheMu.Lock()
		if len(adminIPCache) >= 500 {
			adminIPCache = map[string]adminIPCacheEntry{}
		}
		adminIPCache[ip] = adminIPCacheEntry{at: time.Now(), value: value}
		adminIPCacheMu.Unlock()
	}
	return value
}

func (a *App) adminSafeLookupIP(ip string) (result map[string]any) {
	defer func() {
		if rec := recover(); rec != nil {
			result = map[string]any{"ip": ip, "location": "查询失败", "error": fmt.Sprint(rec), "sources": map[string]any{}}
		}
	}()
	return a.adminLookupIP(ip)
}

func (a *App) adminLookupIPs(ips []string) map[string]any {
	seen := map[string]bool{}
	unique := []string{}
	for _, raw := range ips {
		ip := adminNormalizeIP(raw)
		if ip == "" || seen[ip] {
			continue
		}
		seen[ip] = true
		unique = append(unique, ip)
		if len(unique) >= 60 {
			break
		}
	}
	results := make([]map[string]any, len(unique))
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for i, ip := range unique {
		wg.Add(1)
		go func(index int, addr string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[index] = a.adminSafeLookupIP(addr)
		}(i, ip)
	}
	wg.Wait()
	out := make(map[string]any, len(unique))
	for i, ip := range unique {
		out[ip] = results[i]
	}
	return out
}

func (a *App) adminIPLookup(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	raw := r.URL.Query().Get("ips")
	ips := []string{}
	for _, part := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			ips = append(ips, trimmed)
		}
	}
	if len(ips) > 60 {
		a.fail(w, 400, "单次最多查询 60 个 IP")
		return
	}
	a.json(w, 200, map[string]any{"results": a.adminLookupIPs(ips)})
}

// ---------- agent API keys ----------

func adminParseScopesText(text string) []string {
	out := []string{}
	var parsed any
	if err := json.Unmarshal([]byte(text), &parsed); err != nil {
		return out
	}
	arr, ok := parsed.([]any)
	if !ok {
		return out
	}
	seen := map[string]bool{}
	for _, item := range arr {
		if s, isStr := item.(string); isStr && adminContains(adminAgentScopes, s) && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func adminPublicAgentKey(row Row) map[string]any {
	if row == nil {
		return nil
	}
	return map[string]any{
		"id":         str(row, "id"),
		"userId":     rowInt(row, "user_id"),
		"userUuid":   str(row, "user_uuid"),
		"name":       str(row, "name"),
		"prefix":     str(row, "prefix"),
		"scopes":     adminParseScopesText(str(row, "scopes_json")),
		"createdAt":  str(row, "created_at"),
		"expiresAt":  nullableString(row, "expires_at"),
		"revokedAt":  nullableString(row, "revoked_at"),
		"lastUsedAt": nullableString(row, "last_used_at"),
	}
}

func (a *App) listAgentKeys(userID int64) []map[string]any {
	rows, err := a.queryRows(`SELECT k.*, u.uuid AS user_uuid FROM agent_keys k
    LEFT JOIN users u ON u.id = k.user_id
    WHERE k.user_id = ? ORDER BY k.created_at DESC`, userID)
	out := []map[string]any{}
	if err != nil {
		return out
	}
	for _, row := range rows {
		out = append(out, adminPublicAgentKey(row))
	}
	return out
}

func adminParseDate(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.000Z0700", "2006-01-02 15:04:05", "2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func adminUniqueScopes(scopes any) ([]string, *adminHTTPError) {
	var items []any
	switch x := scopes.(type) {
	case []any:
		items = x
	case []string:
		for _, s := range x {
			items = append(items, s)
		}
	default:
		return nil, adminErr(400, "权限必须是数组")
	}
	seen := map[string]bool{}
	out := []string{}
	for _, item := range items {
		s, isStr := item.(string)
		if !isStr || !adminContains(adminAgentScopes, s) || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	if len(out) == 0 {
		return nil, adminErr(400, "至少需要一个有效权限")
	}
	return out, nil
}

func (a *App) createAgentKey(userID int64, name any, scopes any, expiresAt any) (map[string]any, error) {
	if _, found, err := a.queryRow("SELECT id FROM users WHERE id = ? AND status = 'active'", userID); err != nil {
		return nil, err
	} else if !found {
		return nil, adminErr(400, "API Key 所属账号不存在或已停用")
	}
	uniqueScopes, sErr := adminUniqueScopes(scopes)
	if sErr != nil {
		return nil, sErr
	}
	var expiresValue any
	if expiresAt != nil && adminTruthy(expiresAt) {
		raw := adminJSString(expiresAt)
		parsed, ok := adminParseDate(raw)
		if !ok || !parsed.After(time.Now()) {
			return nil, adminErr(400, "过期时间必须晚于当前时间")
		}
		expiresValue = parsed.UTC().Format(time.RFC3339)
	}
	nameValue := "Agent integration"
	if name != nil {
		nameValue = truncateRunes(strings.TrimSpace(adminJSString(name)), 80)
		if nameValue == "" {
			nameValue = "Agent"
		}
	}
	idBytes := make([]byte, 12)
	if _, err := rand.Read(idBytes); err != nil {
		return nil, err
	}
	id := "ak_" + hex.EncodeToString(idBytes)
	tokenBytes := make([]byte, 32)
	if _, err := rand.Read(tokenBytes); err != nil {
		return nil, err
	}
	token := "mgk_" + base64.RawURLEncoding.EncodeToString(tokenBytes)
	digest := sha256.Sum256([]byte(token))
	createdAt := nowISO()
	_, err := a.execSQL(`INSERT INTO agent_keys (id, user_id, name, token_hash, prefix, scopes_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		id, userID, nameValue, hex.EncodeToString(digest[:]), token[:12], jsonText(uniqueScopes), createdAt, expiresValue)
	if err != nil {
		return nil, err
	}
	row, found, err := a.queryRow(`SELECT k.*, u.uuid AS user_uuid FROM agent_keys k
      LEFT JOIN users u ON u.id = k.user_id WHERE k.id = ?`, id)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, adminErr(500, "服务器内部错误")
	}
	return map[string]any{"key": adminPublicAgentKey(row), "token": token}, nil
}

func (a *App) revokeAgentKey(id string) (bool, error) {
	res, err := a.execSQL("UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", nowISO(), id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func adminScopesFromBody(body map[string]any) any {
	v, has := body["scopes"]
	if !has || !adminTruthy(v) {
		return []any{"read", "write"}
	}
	return v
}

func adminExpiresFromBody(body map[string]any) any {
	v, has := body["expiresAt"]
	if !has || !adminTruthy(v) {
		return nil
	}
	return v
}

func (a *App) adminParseOwnerID(body map[string]any, fallback int64) (int64, bool) {
	raw, has := body["userId"]
	if !has {
		return fallback, true
	}
	if s, isStr := raw.(string); isStr && s == "" {
		return fallback, true
	}
	num, ok := adminNumberStrict(raw)
	if !ok || math.IsNaN(num) || math.IsInf(num, 0) || num != math.Trunc(num) || num <= 0 || num > 9007199254740991 {
		return 0, false
	}
	return int64(num), true
}

func (a *App) adminRespondAgentKeyCreated(w http.ResponseWriter, r *http.Request, auth *AuthInfo, ownerID int64, body map[string]any) {
	result, err := a.createAgentKey(ownerID, body["name"], adminScopesFromBody(body), adminExpiresFromBody(body))
	if err != nil {
		var he *adminHTTPError
		if errors.As(err, &he) {
			a.fail(w, he.status, he.message)
			return
		}
		a.adminDBFail(w, err)
		return
	}
	key, _ := result["key"].(map[string]any)
	keyID := ""
	keyName := ""
	scopeParts := []string{}
	if key != nil {
		keyID = adminJSStringOrEmpty(key["id"])
		keyName = adminJSStringOrEmpty(key["name"])
		if arr, ok := key["scopes"].([]string); ok {
			scopeParts = arr
		}
	}
	a.logActivity(auth.UserRow, "创建 Agent API Key", "agent_key", keyID, fmt.Sprintf("%s · %s", keyName, strings.Join(scopeParts, ",")), a.clientIP(r))
	a.json(w, 201, result)
}

func (a *App) adminListAgentKeys(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	a.json(w, 200, map[string]any{"keys": a.listAgentKeys(rowInt(auth.UserRow, "id")), "scopes": adminAgentScopes})
}

func (a *App) adminCreateAgentKey(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	ownerID, valid := a.adminParseOwnerID(body, rowInt(auth.UserRow, "id"))
	if !valid {
		a.fail(w, 400, "无效的用户 ID")
		return
	}
	a.adminRespondAgentKeyCreated(w, r, auth, ownerID, body)
}

func (a *App) adminDeleteAgentKey(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.adminAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	if _, found, err := a.queryRow("SELECT id FROM agent_keys WHERE id = ?", id); err != nil {
		a.adminDBFail(w, err)
		return
	} else if !found {
		a.fail(w, 404, "API Key 不存在")
		return
	}
	if revoked, rErr := a.revokeAgentKey(id); rErr != nil {
		a.adminDBFail(w, rErr)
		return
	} else if revoked {
		a.logActivity(auth.UserRow, "撤销 Agent API Key", "agent_key", id, "", a.clientIP(r))
	}
	a.json(w, 200, map[string]any{"ok": true})
}

func (a *App) userListAgentKeys(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	a.json(w, 200, map[string]any{
		"keys": a.listAgentKeys(rowInt(auth.UserRow, "id")), "userUuid": str(auth.UserRow, "uuid"), "scopes": adminAgentScopes,
	})
}

func (a *App) userCreateAgentKey(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	body, ok := a.adminBody(w, r)
	if !ok {
		return
	}
	a.adminRespondAgentKeyCreated(w, r, auth, rowInt(auth.UserRow, "id"), body)
}

func (a *App) userDeleteAgentKey(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.requireUser(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	userID := rowInt(auth.UserRow, "id")
	if _, found, err := a.queryRow("SELECT id FROM agent_keys WHERE id = ? AND user_id = ?", id, userID); err != nil {
		a.adminDBFail(w, err)
		return
	} else if !found {
		a.fail(w, 404, "API Key 不存在")
		return
	}
	if revoked, rErr := a.revokeAgentKey(id); rErr != nil {
		a.adminDBFail(w, rErr)
		return
	} else if revoked {
		a.logActivity(auth.UserRow, "撤销 Agent API Key", "agent_key", id, "", a.clientIP(r))
	}
	a.json(w, 200, map[string]any{"ok": true})
}
