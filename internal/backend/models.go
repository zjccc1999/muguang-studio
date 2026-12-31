package backend

import (
	"database/sql"
	"encoding/json"
	"strings"
)

func hasKey(row Row, key string) bool {
	_, ok := row[key]
	return ok
}

func mapUser(row Row, includeSensitive ...bool) map[string]any {
	if row == nil {
		return nil
	}
	u := map[string]any{
		"id": rowInt(row, "id"), "uuid": str(row, "uuid"), "name": str(row, "name"), "email": str(row, "email"),
		"role": str(row, "role"), "status": str(row, "status"), "credits": rowInt(row, "credits"),
		"avatarColor": str(row, "avatar_color"), "createdAt": str(row, "created_at"), "updatedAt": str(row, "updated_at"),
		"lastLoginAt": nullableString(row, "last_login_at"), "lastLoginIp": str(row, "last_login_ip"),
	}
	if len(includeSensitive) > 0 && includeSensitive[0] {
		u["passwordHash"] = str(row, "password_hash")
	}
	return u
}

func nullableString(row Row, key string) any {
	if row == nil || row[key] == nil {
		return nil
	}
	return str(row, key)
}

func nullableInt(row Row, key string) any {
	if row == nil || row[key] == nil {
		return nil
	}
	return rowInt(row, key)
}

func nullableFloat(row Row, key string) any {
	if row == nil || row[key] == nil {
		return nil
	}
	return rowFloat(row, key)
}

func mapChannel(row Row, includeSecrets ...bool) map[string]any {
	if row == nil {
		return nil
	}
	var lastTestOk any
	if row["last_test_ok"] != nil {
		lastTestOk = rowBool(row, "last_test_ok")
	}
	c := map[string]any{
		"id": rowInt(row, "id"), "name": str(row, "name"), "provider": str(row, "provider"),
		"baseUrl": str(row, "base_url"), "hasApiKey": str(row, "api_key_enc") != "", "apiKeyHint": str(row, "api_key_hint"),
		"models": jsonValue(str(row, "models_json"), []any{}), "enabled": rowBool(row, "enabled"),
		"isDefault": rowBool(row, "is_default"), "priority": rowInt(row, "priority"),
		"concurrencyLimit": rowInt(row, "concurrency_limit"), "timeoutSeconds": rowInt(row, "timeout_seconds"),
		"proxyUrl": str(row, "proxy_url"), "notes": str(row, "notes"), "walletBalance": nullableFloat(row, "wallet_balance"),
		"lastTestAt": nullableString(row, "last_test_at"), "lastTestOk": lastTestOk, "lastTestMessage": str(row, "last_test_message"),
		"createdAt": str(row, "created_at"), "updatedAt": str(row, "updated_at"),
	}
	if len(includeSecrets) > 0 && includeSecrets[0] {
		c["apiKeyEnc"] = str(row, "api_key_enc")
	}
	return c
}

func mapProject(row Row) map[string]any {
	if row == nil {
		return nil
	}
	p := map[string]any{
		"id": rowInt(row, "id"), "title": str(row, "title"), "synopsis": str(row, "synopsis"), "genre": str(row, "genre"),
		"style": str(row, "style"), "aspectRatio": str(row, "aspect_ratio"), "coverTheme": str(row, "cover_theme"),
		"coverAsset": str(row, "cover_asset"), "status": str(row, "status"), "ownerId": nullableInt(row, "owner_id"),
		"createdAt": str(row, "created_at"), "updatedAt": str(row, "updated_at"),
	}
	if hasKey(row, "episode_count") {
		p["episodeCount"] = rowInt(row, "episode_count")
	}
	if hasKey(row, "shot_count") {
		p["shotCount"] = rowInt(row, "shot_count")
	}
	if hasKey(row, "ready_count") {
		p["readyCount"] = rowInt(row, "ready_count")
	}
	if hasKey(row, "owner_name") && str(row, "owner_name") != "" {
		p["ownerName"] = str(row, "owner_name")
	}
	return p
}

func mapAsset(row Row) map[string]any {
	if row == nil {
		return nil
	}
	return map[string]any{
		"id": rowInt(row, "id"), "projectId": nullableInt(row, "project_id"), "projectTitle": str(row, "project_title"),
		"name": str(row, "name"), "type": str(row, "type"), "category": str(row, "category"),
		"filePath": str(row, "file_path"), "thumbPath": str(row, "thumb_path"), "mime": str(row, "mime"),
		"size": rowInt(row, "size"), "width": nullableInt(row, "width"), "height": nullableInt(row, "height"),
		"duration": nullableFloat(row, "duration"), "tags": jsonValue(str(row, "tags_json"), []any{}),
		"description": str(row, "description"), "isSystem": rowBool(row, "is_system"), "createdBy": nullableInt(row, "created_by"),
		"createdAt": str(row, "created_at"), "updatedAt": str(row, "updated_at"),
	}
}

func mapShot(row Row) map[string]any {
	if row == nil {
		return nil
	}
	s := map[string]any{
		"id": rowInt(row, "id"), "episodeId": rowInt(row, "episode_id"), "code": str(row, "code"), "title": str(row, "title"),
		"prompt": str(row, "prompt"), "negativePrompt": str(row, "negative_prompt"), "mode": str(row, "mode"),
		"ratio": str(row, "ratio"), "duration": rowInt(row, "duration"), "resolution": str(row, "resolution"),
		"channelId": nullableInt(row, "channel_id"), "modelKey": str(row, "model_id"), "voice": str(row, "voice"),
		"references": jsonValue(str(row, "references_json"), []any{}), "firstRef": jsonValue(str(row, "first_ref_json"), nil),
		"lastRef": jsonValue(str(row, "last_ref_json"), nil), "sortOrder": rowInt(row, "sort_order"), "status": str(row, "status"),
		"createdAt": str(row, "created_at"), "updatedAt": str(row, "updated_at"),
	}
	if hasKey(row, "latest_thumb") {
		s["latestThumb"] = str(row, "latest_thumb")
	}
	if hasKey(row, "generation_count") {
		s["generationCount"] = rowInt(row, "generation_count")
	}
	return s
}

func mapGeneration(row Row) map[string]any {
	if row == nil {
		return nil
	}
	g := map[string]any{
		"id": str(row, "id"), "projectId": nullableInt(row, "project_id"), "episodeId": nullableInt(row, "episode_id"),
		"shotId": nullableInt(row, "shot_id"), "userId": nullableInt(row, "user_id"), "channelId": nullableInt(row, "channel_id"),
		"channelName": str(row, "channel_name"), "provider": str(row, "provider"), "modelId": str(row, "model_id"),
		"modelKey": str(row, "model_key"), "modelName": str(row, "model_name"), "mode": str(row, "mode"),
		"prompt": str(row, "prompt"), "negativePrompt": str(row, "negative_prompt"), "duration": rowInt(row, "duration"),
		"resolution": str(row, "resolution"), "ratio": str(row, "ratio"), "references": jsonValue(str(row, "references_json"), []any{}),
		"voice": str(row, "voice"), "options": jsonValue(str(row, "options_json"), map[string]any{}), "status": str(row, "status"),
		"progress": rowInt(row, "progress"), "stage": str(row, "stage"), "providerTaskId": str(row, "provider_task_id"),
		"videoUrl": str(row, "video_url"), "thumbUrl": str(row, "thumb_url"), "errorMessage": str(row, "error_message"),
		"costEstimate": rowFloat(row, "cost_estimate"), "actualCost": nullableFloat(row, "actual_cost"), "currency": defaultStr(str(row, "currency"), "CNY"),
		"creditsCharged": rowInt(row, "credits_charged"), "refunded": rowBool(row, "refunded"), "elapsedMs": nullableInt(row, "elapsed_ms"),
		"logs": jsonValue(str(row, "logs_json"), []any{}), "createdAt": str(row, "created_at"), "startedAt": nullableString(row, "started_at"),
		"completedAt": nullableString(row, "completed_at"), "updatedAt": str(row, "updated_at"),
	}
	if hasKey(row, "project_title") {
		g["projectTitle"] = str(row, "project_title")
	}
	if hasKey(row, "shot_code") {
		g["shotCode"] = str(row, "shot_code")
	}
	if hasKey(row, "shot_title") {
		g["shotTitle"] = str(row, "shot_title")
	}
	if hasKey(row, "user_name") {
		g["userName"] = str(row, "user_name")
	}
	if hasKey(row, "episode_number") {
		g["episodeNumber"] = nullableInt(row, "episode_number")
	}
	if hasKey(row, "expired_at") {
		g["expiredAt"] = nullableString(row, "expired_at")
	}
	return g
}

func mapImageGeneration(row Row) map[string]any {
	if row == nil {
		return nil
	}
	return map[string]any{
		"id": str(row, "id"), "userId": nullableInt(row, "user_id"), "userName": str(row, "user_name"),
		"channelId": nullableInt(row, "channel_id"), "channelName": str(row, "channel_name"), "provider": str(row, "provider"),
		"modelId": str(row, "model_id"), "modelKey": str(row, "model_key"), "modelName": str(row, "model_name"),
		"prompt": str(row, "prompt"), "resolution": str(row, "resolution"), "ratio": str(row, "ratio"),
		"outputFormat": defaultStr(str(row, "output_format"), "png"), "quality": str(row, "quality"), "transparent": rowBool(row, "transparent"),
		"references": jsonValue(str(row, "references_json"), []any{}), "status": str(row, "status"), "progress": rowInt(row, "progress"),
		"stage": str(row, "stage"), "providerTaskId": str(row, "provider_task_id"), "imageUrl": str(row, "image_url"),
		"thumbUrl": str(row, "thumb_url"), "width": nullableInt(row, "width"), "height": nullableInt(row, "height"),
		"errorMessage": str(row, "error_message"), "costEstimate": rowFloat(row, "cost_estimate"), "actualCost": nullableFloat(row, "actual_cost"),
		"currency": defaultStr(str(row, "currency"), "CNY"), "creditsCharged": rowInt(row, "credits_charged"), "refunded": rowBool(row, "refunded"),
		"elapsedMs": nullableInt(row, "elapsed_ms"), "logs": jsonValue(str(row, "logs_json"), []any{}), "createdAt": str(row, "created_at"),
		"startedAt": nullableString(row, "started_at"), "completedAt": nullableString(row, "completed_at"), "updatedAt": str(row, "updated_at"),
		"expiredAt": nullableString(row, "expired_at"),
	}
}

func mapTemplate(row Row) map[string]any {
	if row == nil {
		return nil
	}
	return map[string]any{
		"id": rowInt(row, "id"), "title": str(row, "title"), "category": str(row, "category"), "description": str(row, "description"),
		"content": str(row, "content"), "isFeatured": rowBool(row, "is_featured"), "usageCount": rowInt(row, "usage_count"),
		"createdAt": str(row, "created_at"), "updatedAt": str(row, "updated_at"),
	}
}

func mapLlmChannel(row Row, includeSecrets ...bool) map[string]any {
	if row == nil {
		return nil
	}
	var lastTestOk any
	if row["last_test_ok"] != nil {
		lastTestOk = rowBool(row, "last_test_ok")
	}
	out := map[string]any{
		"id": rowInt(row, "id"), "name": str(row, "name"), "protocol": str(row, "protocol"), "baseUrl": str(row, "base_url"),
		"hasApiKey": str(row, "api_key_enc") != "", "apiKeyHint": str(row, "api_key_hint"),
		"models": jsonValue(str(row, "models_json"), []any{}), "defaultModel": str(row, "default_model"),
		"enabled": rowBool(row, "enabled"), "isDefault": rowBool(row, "is_default"), "temperature": rowFloat(row, "temperature"),
		"maxTokens": rowInt(row, "max_tokens"), "reasoningEffort": defaultStr(str(row, "reasoning_effort"), "low"),
		"timeoutSeconds": rowInt(row, "timeout_seconds"), "notes": str(row, "notes"), "lastTestAt": nullableString(row, "last_test_at"),
		"lastTestOk": lastTestOk, "lastTestMessage": str(row, "last_test_message"), "createdAt": str(row, "created_at"), "updatedAt": str(row, "updated_at"),
	}
	if len(includeSecrets) > 0 && includeSecrets[0] {
		out["apiKeyEnc"] = str(row, "api_key_enc")
	}
	return out
}

func mapScriptRun(row Row) map[string]any {
	if row == nil {
		return nil
	}
	return map[string]any{
		"id": str(row, "id"), "projectId": rowInt(row, "project_id"), "userId": nullableInt(row, "user_id"),
		"userName": str(row, "user_name"), "skillKey": str(row, "skill_key"), "title": str(row, "title"),
		"instruction": str(row, "instruction"), "scriptSnapshot": str(row, "script_snapshot"), "options": jsonValue(str(row, "options_json"), map[string]any{}),
		"llmChannelId": nullableInt(row, "llm_channel_id"), "llmChannelName": str(row, "llm_channel_name"), "llmModel": str(row, "llm_model"),
		"status": str(row, "status"), "stage": str(row, "stage"), "output": str(row, "output"), "errorMessage": str(row, "error_message"),
		"finishReason": str(row, "finish_reason"), "promptTokens": nullableInt(row, "prompt_tokens"), "completionTokens": nullableInt(row, "completion_tokens"),
		"elapsedMs": nullableInt(row, "elapsed_ms"), "logs": jsonValue(str(row, "logs_json"), []any{}), "createdAt": str(row, "created_at"),
		"startedAt": nullableString(row, "started_at"), "completedAt": nullableString(row, "completed_at"), "updatedAt": str(row, "updated_at"),
		"expiredAt": nullableString(row, "expired_at"),
	}
}

func mapSkill(row Row, includeContent ...bool) map[string]any {
	if row == nil {
		return nil
	}
	out := map[string]any{
		"id": rowInt(row, "id"), "key": str(row, "key"), "slug": str(row, "key"), "name": str(row, "name"),
		"shortName": defaultStr(str(row, "short_name"), str(row, "name")), "badge": str(row, "badge"),
		"outputType": defaultStr(str(row, "output_type"), "image"), "tone": defaultStr(str(row, "tone"), "cobalt"),
		"description": str(row, "description"), "taskLabel": defaultStr(str(row, "task_label"), "本次任务"),
		"taskPlaceholder": str(row, "task_placeholder"), "defaultInstruction": str(row, "default_instruction"),
		"fields": jsonValue(str(row, "fields_json"), []any{}), "builtin": rowBool(row, "builtin"), "enabled": rowBool(row, "enabled"),
		"sortOrder": rowInt(row, "sort_order"), "createdAt": str(row, "created_at"), "updatedAt": str(row, "updated_at"),
	}
	if len(includeContent) > 0 && includeContent[0] {
		out["content"] = str(row, "content")
	}
	return out
}

func defaultStr(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func (a *App) settingsPublic() map[string]any {
	s := a.getSettings()
	var defaultChannel any
	if n := toInt(s["default_channel_id"], 0); n > 0 {
		defaultChannel = n
	}
	return map[string]any{
		"siteName": defaultStr(s["site_name"], "幕光 AI"), "siteTagline": defaultStr(s["site_tagline"], "短剧视频工坊"),
		"defaultChannelId": defaultChannel, "defaultVideoModel": defaultStr(s["default_video_model"], "happywan-standard-r2v"),
		"defaultResolution": defaultStr(s["default_resolution"], "1080P"), "defaultRatio": defaultStr(s["default_ratio"], "9:16"),
		"defaultDuration": toInt(s["default_duration"], 5), "allowRegistration": s["allow_registration"] == "true",
	}
}

func (a *App) channelPublicList(onlyEnabled bool) []map[string]any {
	query := "SELECT * FROM channels"
	if onlyEnabled {
		query += " WHERE enabled = 1"
	}
	query += " ORDER BY is_default DESC, priority ASC, id ASC"
	rows, _ := a.queryRows(query)
	out := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		out = append(out, mapChannelPublic(row))
	}
	return out
}

// mapChannelPublic exposes only the fields a creator needs to select a model.
// Upstream URLs, proxy credentials, key hints and wallet data stay admin-only.
func mapChannelPublic(row Row) map[string]any {
	if row == nil {
		return nil
	}
	var lastTestOk any
	if row["last_test_ok"] != nil {
		lastTestOk = rowBool(row, "last_test_ok")
	}
	return map[string]any{
		"id": rowInt(row, "id"), "name": str(row, "name"), "provider": str(row, "provider"),
		"enabled": rowBool(row, "enabled"), "isDefault": rowBool(row, "is_default"),
		"priority": rowInt(row, "priority"), "models": jsonValue(str(row, "models_json"), []any{}),
		"lastTestAt": nullableString(row, "last_test_at"), "lastTestOk": lastTestOk,
	}
}

// ---------- typed fast-path rows (perf 2.0) ----------
//
// Hot list endpoints used to materialise every row as map[string]any (one map
// bucket, one interface box per value and a JSON decode/encode round-trip per
// JSON column) before the encoder reflected over the maps. The structs below
// are scanned straight from *sql.Rows and encoded by goccy's compiled struct
// encoder; JSON columns pass through as json.RawMessage. Each DTO mirrors the
// matching mapXxx() field-for-field (pinned by TestPerf20FastPathParity).

// rawJSONOr returns text as raw JSON, or fallback when it is blank or invalid —
// the same contract as jsonValue(text, fallback) without the decode/re-encode.
func rawJSONOr(text, fallback string) json.RawMessage {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" || !json.Valid([]byte(trimmed)) {
		return json.RawMessage(fallback)
	}
	return json.RawMessage(trimmed)
}

// perfQueryFast streams rows straight into typed structs using the prepared
// statement cache, skipping the generic Row (map) materialisation of queryRows.
func perfQueryFast[T any](a *App, query string, scan func(*sql.Rows, *T) error, args ...any) ([]T, error) {
	st, err := a.stmts.prepare(a.DB, query)
	if err != nil {
		return nil, err
	}
	var rows *sql.Rows
	if st != nil {
		rows, err = st.Query(args...)
	} else {
		rows, err = a.DB.Query(query, args...)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]T, 0, 32)
	for rows.Next() {
		var d T
		if err := scan(rows, &d); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

type perfAssetDTO struct {
	ID           int64           `json:"id"`
	ProjectID    *int64          `json:"projectId"`
	ProjectTitle string          `json:"projectTitle"`
	Name         string          `json:"name"`
	Type         string          `json:"type"`
	Category     string          `json:"category"`
	FilePath     string          `json:"filePath"`
	ThumbPath    string          `json:"thumbPath"`
	Mime         string          `json:"mime"`
	Size         int64           `json:"size"`
	Width        *int64          `json:"width"`
	Height       *int64          `json:"height"`
	Duration     *float64        `json:"duration"`
	Tags         json.RawMessage `json:"tags"`
	Description  string          `json:"description"`
	IsSystem     bool            `json:"isSystem"`
	CreatedBy    *int64          `json:"createdBy"`
	CreatedAt    string          `json:"createdAt"`
	UpdatedAt    string          `json:"updatedAt"`
}

func scanPerfAsset(rows *sql.Rows, d *perfAssetDTO) error {
	var tags string
	if err := rows.Scan(&d.ID, &d.ProjectID, &d.ProjectTitle, &d.Name, &d.Type, &d.Category, &d.FilePath, &d.ThumbPath,
		&d.Mime, &d.Size, &d.Width, &d.Height, &d.Duration, &tags, &d.Description, &d.IsSystem, &d.CreatedBy,
		&d.CreatedAt, &d.UpdatedAt); err != nil {
		return err
	}
	d.Tags = rawJSONOr(tags, "[]")
	return nil
}

type perfProjectDTO struct {
	ID           int64  `json:"id"`
	Title        string `json:"title"`
	Synopsis     string `json:"synopsis"`
	Genre        string `json:"genre"`
	Style        string `json:"style"`
	AspectRatio  string `json:"aspectRatio"`
	CoverTheme   string `json:"coverTheme"`
	CoverAsset   string `json:"coverAsset"`
	Status       string `json:"status"`
	OwnerID      *int64 `json:"ownerId"`
	CreatedAt    string `json:"createdAt"`
	UpdatedAt    string `json:"updatedAt"`
	EpisodeCount int64  `json:"episodeCount"`
	ShotCount    int64  `json:"shotCount"`
	ReadyCount   int64  `json:"readyCount"`
	OwnerName    string `json:"ownerName,omitempty"`
}

func scanPerfProject(rows *sql.Rows, d *perfProjectDTO) error {
	var ownerName *string // NULL when the project has no (existing) owner
	if err := rows.Scan(&d.ID, &d.Title, &d.Synopsis, &d.Genre, &d.Style, &d.AspectRatio, &d.CoverTheme, &d.CoverAsset,
		&d.Status, &d.OwnerID, &d.CreatedAt, &d.UpdatedAt, &ownerName, &d.EpisodeCount, &d.ShotCount, &d.ReadyCount); err != nil {
		return err
	}
	if ownerName != nil {
		d.OwnerName = *ownerName
	}
	return nil
}

type perfGenerationDTO struct {
	ID             string          `json:"id"`
	ProjectID      *int64          `json:"projectId"`
	EpisodeID      *int64          `json:"episodeId"`
	ShotID         *int64          `json:"shotId"`
	UserID         *int64          `json:"userId"`
	ChannelID      *int64          `json:"channelId"`
	ChannelName    string          `json:"channelName"`
	Provider       string          `json:"provider"`
	ModelID        string          `json:"modelId"`
	ModelKey       string          `json:"modelKey"`
	ModelName      string          `json:"modelName"`
	Mode           string          `json:"mode"`
	Prompt         string          `json:"prompt"`
	NegativePrompt string          `json:"negativePrompt"`
	Duration       int64           `json:"duration"`
	Resolution     string          `json:"resolution"`
	Ratio          string          `json:"ratio"`
	References     json.RawMessage `json:"references"`
	Voice          string          `json:"voice"`
	Options        json.RawMessage `json:"options"`
	Status         string          `json:"status"`
	Progress       int64           `json:"progress"`
	Stage          string          `json:"stage"`
	ProviderTaskID string          `json:"providerTaskId"`
	VideoURL       string          `json:"videoUrl"`
	ThumbURL       string          `json:"thumbUrl"`
	ErrorMessage   string          `json:"errorMessage"`
	CostEstimate   float64         `json:"costEstimate"`
	ActualCost     *float64        `json:"actualCost"`
	Currency       string          `json:"currency"`
	CreditsCharged int64           `json:"creditsCharged"`
	Refunded       bool            `json:"refunded"`
	ElapsedMs      *int64          `json:"elapsedMs"`
	Logs           json.RawMessage `json:"logs"`
	CreatedAt      string          `json:"createdAt"`
	StartedAt      *string         `json:"startedAt"`
	CompletedAt    *string         `json:"completedAt"`
	UpdatedAt      string          `json:"updatedAt"`
	ProjectTitle   string          `json:"projectTitle"`
	ShotCode       string          `json:"shotCode"`
	ShotTitle      string          `json:"shotTitle"`
	UserName       string          `json:"userName"`
	EpisodeNumber  *int64          `json:"episodeNumber"`
	ExpiredAt      *string         `json:"expiredAt"`
}

// perfGenerationFrom mirrors mediaGenJoin with explicit columns so nullable
// text is COALESCEd to ” (str() semantics) and NULLs scan into pointers.
const perfGenerationFrom = ` FROM generations g
  LEFT JOIN projects p ON p.id = g.project_id
  LEFT JOIN shots s ON s.id = g.shot_id
  LEFT JOIN users u ON u.id = g.user_id
  LEFT JOIN episodes e ON e.id = g.episode_id`

const perfGenerationDetailCols = `g.id, g.project_id, g.episode_id, g.shot_id, g.user_id, g.channel_id,
  g.channel_name, g.provider, g.model_id, g.model_key, g.model_name, g.mode, g.prompt, g.negative_prompt, g.duration,
  g.resolution, g.ratio, g.references_json, g.voice, g.options_json, g.status, g.progress, g.stage,
  COALESCE(g.provider_task_id, ''), COALESCE(g.video_url, ''), COALESCE(g.thumb_url, ''), COALESCE(g.error_message, ''),
  g.cost_estimate, g.actual_cost, g.currency, g.credits_charged, g.refunded, g.elapsed_ms, g.logs_json, g.created_at,
  g.started_at, g.completed_at, g.updated_at, g.expired_at,
  COALESCE(p.title, ''), COALESCE(s.code, ''), COALESCE(s.title, ''), COALESCE(u.name, ''), e.number`

// perfGenerationSlimCols skips the heavy JSON/prompt-side columns entirely so
// SQLite never copies them out of the record; the literals match the defaults
// jsonValue()/str() produce when the column is absent from the row.
const perfGenerationSlimCols = `g.id, g.project_id, g.episode_id, g.shot_id, g.user_id, g.channel_id,
  g.channel_name, g.provider, g.model_id, g.model_key, g.model_name, g.mode, g.prompt, '' AS negative_prompt, g.duration,
  g.resolution, g.ratio, '[]' AS references_json, '' AS voice, '{}' AS options_json, g.status, g.progress, g.stage,
  COALESCE(g.provider_task_id, ''), COALESCE(g.video_url, ''), COALESCE(g.thumb_url, ''), COALESCE(g.error_message, ''),
  g.cost_estimate, g.actual_cost, g.currency, g.credits_charged, g.refunded, g.elapsed_ms, '[]' AS logs_json, g.created_at,
  g.started_at, g.completed_at, g.updated_at, g.expired_at,
  COALESCE(p.title, ''), COALESCE(s.code, ''), COALESCE(s.title, ''), COALESCE(u.name, ''), e.number`

func scanPerfGeneration(rows *sql.Rows, d *perfGenerationDTO) error {
	var refs, opts, logs string
	if err := rows.Scan(&d.ID, &d.ProjectID, &d.EpisodeID, &d.ShotID, &d.UserID, &d.ChannelID,
		&d.ChannelName, &d.Provider, &d.ModelID, &d.ModelKey, &d.ModelName, &d.Mode, &d.Prompt, &d.NegativePrompt, &d.Duration,
		&d.Resolution, &d.Ratio, &refs, &d.Voice, &opts, &d.Status, &d.Progress, &d.Stage,
		&d.ProviderTaskID, &d.VideoURL, &d.ThumbURL, &d.ErrorMessage,
		&d.CostEstimate, &d.ActualCost, &d.Currency, &d.CreditsCharged, &d.Refunded, &d.ElapsedMs, &logs, &d.CreatedAt,
		&d.StartedAt, &d.CompletedAt, &d.UpdatedAt, &d.ExpiredAt,
		&d.ProjectTitle, &d.ShotCode, &d.ShotTitle, &d.UserName, &d.EpisodeNumber); err != nil {
		return err
	}
	d.References = rawJSONOr(refs, "[]")
	d.Options = rawJSONOr(opts, "{}")
	d.Logs = rawJSONOr(logs, "[]")
	if d.Currency == "" {
		d.Currency = "CNY"
	}
	return nil
}

type perfImageGenerationDTO struct {
	ID             string          `json:"id"`
	UserID         *int64          `json:"userId"`
	UserName       string          `json:"userName"`
	ChannelID      *int64          `json:"channelId"`
	ChannelName    string          `json:"channelName"`
	Provider       string          `json:"provider"`
	ModelID        string          `json:"modelId"`
	ModelKey       string          `json:"modelKey"`
	ModelName      string          `json:"modelName"`
	Prompt         string          `json:"prompt"`
	Resolution     string          `json:"resolution"`
	Ratio          string          `json:"ratio"`
	OutputFormat   string          `json:"outputFormat"`
	Quality        string          `json:"quality"`
	Transparent    bool            `json:"transparent"`
	References     json.RawMessage `json:"references"`
	Status         string          `json:"status"`
	Progress       int64           `json:"progress"`
	Stage          string          `json:"stage"`
	ProviderTaskID string          `json:"providerTaskId"`
	ImageURL       string          `json:"imageUrl"`
	ThumbURL       string          `json:"thumbUrl"`
	Width          *int64          `json:"width"`
	Height         *int64          `json:"height"`
	ErrorMessage   string          `json:"errorMessage"`
	CostEstimate   float64         `json:"costEstimate"`
	ActualCost     *float64        `json:"actualCost"`
	Currency       string          `json:"currency"`
	CreditsCharged int64           `json:"creditsCharged"`
	Refunded       bool            `json:"refunded"`
	ElapsedMs      *int64          `json:"elapsedMs"`
	Logs           json.RawMessage `json:"logs"`
	CreatedAt      string          `json:"createdAt"`
	StartedAt      *string         `json:"startedAt"`
	CompletedAt    *string         `json:"completedAt"`
	UpdatedAt      string          `json:"updatedAt"`
	ExpiredAt      *string         `json:"expiredAt"`
}

const perfImageFrom = ` FROM image_generations ig
  LEFT JOIN users u ON u.id = ig.user_id`

const perfImageDetailCols = `ig.id, ig.user_id, COALESCE(u.name, ''), ig.channel_id, ig.channel_name, ig.provider,
  ig.model_id, ig.model_key, ig.model_name, ig.prompt, ig.resolution, ig.ratio, ig.output_format, ig.quality, ig.transparent,
  ig.references_json, ig.status, ig.progress, ig.stage, COALESCE(ig.provider_task_id, ''), COALESCE(ig.image_url, ''),
  COALESCE(ig.thumb_url, ''), ig.width, ig.height, COALESCE(ig.error_message, ''), ig.cost_estimate, ig.actual_cost,
  ig.currency, ig.credits_charged, ig.refunded, ig.elapsed_ms, ig.logs_json, ig.created_at, ig.started_at,
  ig.completed_at, ig.updated_at, ig.expired_at`

const perfImageSlimCols = `ig.id, ig.user_id, COALESCE(u.name, ''), ig.channel_id, ig.channel_name, ig.provider,
  ig.model_id, ig.model_key, ig.model_name, ig.prompt, ig.resolution, ig.ratio, ig.output_format, ig.quality, ig.transparent,
  '[]' AS references_json, ig.status, ig.progress, ig.stage, COALESCE(ig.provider_task_id, ''), COALESCE(ig.image_url, ''),
  COALESCE(ig.thumb_url, ''), ig.width, ig.height, COALESCE(ig.error_message, ''), ig.cost_estimate, ig.actual_cost,
  ig.currency, ig.credits_charged, ig.refunded, ig.elapsed_ms, '[]' AS logs_json, ig.created_at, ig.started_at,
  ig.completed_at, ig.updated_at, ig.expired_at`

func scanPerfImageGeneration(rows *sql.Rows, d *perfImageGenerationDTO) error {
	var refs, logs string
	if err := rows.Scan(&d.ID, &d.UserID, &d.UserName, &d.ChannelID, &d.ChannelName, &d.Provider,
		&d.ModelID, &d.ModelKey, &d.ModelName, &d.Prompt, &d.Resolution, &d.Ratio, &d.OutputFormat, &d.Quality, &d.Transparent,
		&refs, &d.Status, &d.Progress, &d.Stage, &d.ProviderTaskID, &d.ImageURL,
		&d.ThumbURL, &d.Width, &d.Height, &d.ErrorMessage, &d.CostEstimate, &d.ActualCost,
		&d.Currency, &d.CreditsCharged, &d.Refunded, &d.ElapsedMs, &logs, &d.CreatedAt, &d.StartedAt,
		&d.CompletedAt, &d.UpdatedAt, &d.ExpiredAt); err != nil {
		return err
	}
	d.References = rawJSONOr(refs, "[]")
	d.Logs = rawJSONOr(logs, "[]")
	if d.OutputFormat == "" {
		d.OutputFormat = "png"
	}
	if d.Currency == "" {
		d.Currency = "CNY"
	}
	return nil
}
