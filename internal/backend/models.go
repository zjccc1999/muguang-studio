package backend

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
