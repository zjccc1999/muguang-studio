// language: Go, file: internal/backend/canvas_agent.go, target: muguang studio backend
// Canvas built-in Agent: forwards one chat turn to the enabled default LLM channel
// and returns a Chinese reply plus a sanitized whitelist of canvas actions.
package backend

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	canvasAgentMaxBodyBytes    = 256 << 10 // 256KB request body hard cap
	canvasAgentMaxMessageRunes = 4000
	canvasAgentMaxHistory      = 12
	canvasAgentMaxContextBytes = 65536
	canvasAgentMaxActions      = 8
	canvasAgentMaxPromptLen    = 8000 // MAX_PROMPT_LEN
	canvasAgentMaxTextRunes    = 20000
	canvasAgentMaxTitleRunes   = 80
	canvasAgentMaxIDRunes      = 128
	canvasAgentMaxIDs          = 32
	canvasAgentMaxOptionRunes  = 64
	canvasAgentFallbackRunes   = 2000
	canvasAgentLLMTimeout      = 90 * time.Second
	canvasAgentUnavailableMsg  = "未配置可用的大模型渠道，请到管理后台配置 LLM 渠道"
)

type canvasAgentHistoryItem struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type canvasAgentChatRequest struct {
	Message string                   `json:"message"`
	History []canvasAgentHistoryItem `json:"history"`
	Context json.RawMessage          `json:"context"`
}

type canvasAgentChatResponse struct {
	Reply   string           `json:"reply"`
	Actions []map[string]any `json:"actions"`
	Model   string           `json:"model"`
}

const canvasAgentSystemPrompt = `你是「暮光画布」的内置 Agent，帮用户操作画布（新建节点、修改文字或提示词、连线、运行生成等）。

你只输出一个 JSON 对象，格式严格如下：
{"reply":"给用户看的中文简短答复","actions":[...]}

硬性要求：
1. 只输出这一个 JSON 对象，不要 markdown 代码块标记，不要输出任何多余文字、注释或解释。
2. actions 里每个元素必须是以下白名单动作之一（用 type 区分），只允许出现下面列出的字段，未列出的字段一律不要输出：
- {"type":"add_text","text":"...","title":"可选"}：新建文本节点。
- {"type":"add_image_gen","prompt":"...","ratio":"可选，如 16:9","resolution":"可选","model":"可选","refIds":["节点id"],"run":true|false}：新建图片生成节点，run=true 表示立刻开始生成。
- {"type":"add_video_gen","prompt":"...","mode":"可选，omniref|first_last|text","ratio":"可选","resolution":"可选","duration":数字,"model":"可选","refIds":["节点id"],"run":true|false}：新建视频生成节点。
- {"type":"add_panorama","prompt":"...","model":"可选","run":true|false}：新建全景图（360°）生成节点。
- {"type":"update_node","id":"节点id","prompt":"可选","text":"可选","title":"可选"}：修改已有节点的提示词、文字或标题。
- {"type":"connect","from":"节点id","to":"节点id"}：连线，from 的输出连接到 to 的输入。
- {"type":"disconnect","from":"节点id","to":"节点id"}：删除连线。
- {"type":"delete_nodes","ids":["节点id"]}：删除节点（不要用于分组或敏感操作）。
- {"type":"run_nodes","ids":["节点id"]}：运行生成节点；省略 ids 表示所有可运行节点。
- {"type":"group_nodes","ids":["节点id"],"title":"可选"}：把节点打组。
- {"type":"select_nodes","ids":["节点id"]}：选中节点。
- {"type":"layout"}：自动整理画布布局。
- {"type":"fit"}：适应画布视图。

规则：
- 只能引用 context.nodes 里真实存在的节点 id，不要编造 id，也不要引用不存在的节点。
- 不要编造模型名，model 只能使用 context.models 里给出的名称；没有合适的就省略该字段。
- 一次最多输出 8 个动作，并按执行顺序排列。
- 用户只是闲聊、咨询或询问功能时，actions 给空数组 []，只用 reply 回答。
- reply 用中文，简短、直接、不啰嗦。
- 输出必须是合法 JSON：字符串用双引号，不能有注释或尾随逗号。`

// canvasAgentDefaultChannel loads the enabled default LLM channel and resolves its
// decrypted API key and model name. A nil channel means no enabled channel exists.
func (a *App) canvasAgentDefaultChannel() (Row, string, string, error) {
	channel, found, err := a.queryRow("SELECT * FROM llm_channels WHERE enabled = 1 ORDER BY is_default DESC, id ASC LIMIT 1")
	if err != nil {
		return nil, "", "", err
	}
	if !found || channel == nil {
		return nil, "", "", nil
	}
	apiKey := strings.TrimSpace(a.decryptSecret(str(channel, "api_key_enc")))
	model := strings.TrimSpace(mediaLLMDefaultModel(channel))
	return channel, apiKey, model, nil
}

func (a *App) handleCanvasAgentStatus(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.mediaAuth(w, r); !ok {
		return
	}
	channel, apiKey, model, err := a.canvasAgentDefaultChannel()
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if channel == nil {
		a.json(w, http.StatusOK, map[string]any{
			"available":   false,
			"model":       "",
			"protocol":    "",
			"channelName": "",
		})
		return
	}
	a.json(w, http.StatusOK, map[string]any{
		"available":   apiKey != "" && model != "",
		"model":       model,
		"protocol":    defaultStr(str(channel, "protocol"), "openai"),
		"channelName": str(channel, "name"),
	})
}

func (a *App) handleCanvasAgentChat(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.mediaAuth(w, r); !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, canvasAgentMaxBodyBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.fail(w, http.StatusBadRequest, "请求体过大，超过 256KB 上限")
		} else {
			a.fail(w, http.StatusBadRequest, "请求体读取失败")
		}
		return
	}
	var req canvasAgentChatRequest
	if err := json.Unmarshal(body, &req); err != nil {
		a.fail(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	message := strings.TrimSpace(req.Message)
	if message == "" {
		a.fail(w, http.StatusBadRequest, "message 不能为空")
		return
	}
	if utf8.RuneCountInString(message) > canvasAgentMaxMessageRunes {
		a.fail(w, http.StatusBadRequest, fmt.Sprintf("message 过长，最多 %d 字", canvasAgentMaxMessageRunes))
		return
	}
	contextJSON, err := normalizeCanvasAgentContext(req.Context)
	if err != nil {
		a.fail(w, http.StatusBadRequest, err.Error())
		return
	}
	history := normalizeCanvasAgentHistory(req.History)

	channel, apiKey, model, err := a.canvasAgentDefaultChannel()
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if channel == nil {
		a.fail(w, http.StatusServiceUnavailable, canvasAgentUnavailableMsg)
		return
	}
	if apiKey == "" {
		a.fail(w, http.StatusServiceUnavailable, "大语言渠道尚未配置 API Key，请到管理后台配置 LLM 渠道")
		return
	}
	if model == "" {
		a.fail(w, http.StatusServiceUnavailable, "大语言渠道尚未配置模型，请到管理后台配置 LLM 渠道")
		return
	}

	maxTokens := int(rowInt(channel, "max_tokens"))
	if maxTokens <= 0 {
		maxTokens = 4096
	}
	temperature := rowFloat(channel, "temperature")
	userPrompt := buildCanvasAgentUserPrompt(contextJSON, history, message)
	result, callErr := provCallLlm(r.Context(), a, channel, apiKey, model, canvasAgentSystemPrompt, userPrompt, maxTokens, temperature, canvasAgentLLMTimeout)
	if callErr != nil {
		if r.Context().Err() != nil {
			return
		}
		a.fail(w, http.StatusBadGateway, "调用大模型失败："+callErr.Error())
		return
	}
	reply, actions := parseAgentReply(result.Text)
	a.json(w, http.StatusOK, canvasAgentChatResponse{Reply: reply, Actions: actions, Model: model})
}

// normalizeCanvasAgentContext validates that context is a JSON object and returns
// its compact encoding, rejecting payloads over canvasAgentMaxContextBytes.
func normalizeCanvasAgentContext(raw json.RawMessage) (string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return "{}", nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return "", errors.New("context 必须是合法的 JSON 对象")
	}
	obj, ok := value.(map[string]any)
	if !ok || obj == nil {
		return "", errors.New("context 必须是 JSON 对象")
	}
	encoded, err := json.Marshal(obj)
	if err != nil {
		return "", errors.New("context 无法序列化")
	}
	if len(encoded) > canvasAgentMaxContextBytes {
		return "", fmt.Errorf("context 序列化后为 %d 字节，超过 %d 字节上限，请精简画布内容后重试", len(encoded), canvasAgentMaxContextBytes)
	}
	return string(encoded), nil
}

// normalizeCanvasAgentHistory keeps only valid user/assistant entries and the most recent 12.
func normalizeCanvasAgentHistory(raw []canvasAgentHistoryItem) []canvasAgentHistoryItem {
	out := make([]canvasAgentHistoryItem, 0, len(raw))
	for _, item := range raw {
		role := strings.TrimSpace(item.Role)
		if role != "user" && role != "assistant" {
			continue
		}
		content := strings.TrimSpace(item.Content)
		if content == "" {
			continue
		}
		out = append(out, canvasAgentHistoryItem{Role: role, Content: truncateRunes(content, canvasAgentMaxMessageRunes)})
	}
	if len(out) > canvasAgentMaxHistory {
		out = out[len(out)-canvasAgentMaxHistory:]
	}
	return out
}

func buildCanvasAgentUserPrompt(contextJSON string, history []canvasAgentHistoryItem, message string) string {
	var sb strings.Builder
	sb.WriteString("【画布上下文】\n")
	sb.WriteString(contextJSON)
	sb.WriteString("\n")
	if len(history) > 0 {
		sb.WriteString("\n【历史对话】\n")
		for _, item := range history {
			if item.Role == "assistant" {
				sb.WriteString("助手：")
			} else {
				sb.WriteString("用户：")
			}
			sb.WriteString(item.Content)
			sb.WriteString("\n")
		}
	}
	sb.WriteString("\n【当前用户消息】\n")
	sb.WriteString(message)
	return sb.String()
}

// parseAgentReply extracts the first balanced JSON object from the model output,
// normalizes its actions and falls back to the raw text (truncated) when parsing fails.
func parseAgentReply(raw string) (string, []map[string]any) {
	trimmed := strings.TrimSpace(raw)
	fallback := func() (string, []map[string]any) {
		reply := truncateRunes(trimmed, canvasAgentFallbackRunes)
		if reply == "" {
			reply = "大模型返回了空内容，请稍后重试。"
		}
		return reply, []map[string]any{}
	}
	candidate := agentStripCodeFence(trimmed)
	objectText, ok := agentExtractJSONObject(candidate)
	if !ok {
		return fallback()
	}
	var keys map[string]json.RawMessage
	if err := json.Unmarshal([]byte(objectText), &keys); err != nil || keys == nil {
		return fallback()
	}
	_, hasReply := keys["reply"]
	_, hasActions := keys["actions"]
	if !hasReply && !hasActions {
		// A stray balanced object (e.g. the tail of a truncated reply) is not an agent reply.
		return fallback()
	}
	var parsed struct {
		Reply   string            `json:"reply"`
		Actions []json.RawMessage `json:"actions"`
	}
	if err := json.Unmarshal([]byte(objectText), &parsed); err != nil {
		return fallback()
	}
	actions := sanitizeAgentActions(parsed.Actions)
	reply := strings.TrimSpace(parsed.Reply)
	if reply == "" {
		if len(actions) > 0 {
			reply = "好的，已为你安排画布操作。"
		} else {
			reply = "好的。"
		}
	}
	return reply, actions
}

// agentStripCodeFence unwraps a markdown code fence (```json ... ``` or ``` ... ```) if present.
func agentStripCodeFence(text string) string {
	trimmed := strings.TrimSpace(text)
	idx := strings.Index(trimmed, "```")
	if idx < 0 {
		return trimmed
	}
	rest := trimmed[idx+3:]
	if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
		first := strings.TrimSpace(rest[:nl])
		if !strings.ContainsAny(first, "{}") {
			rest = rest[nl+1:]
		}
	}
	if end := strings.Index(rest, "```"); end >= 0 {
		rest = rest[:end]
	}
	return strings.TrimSpace(rest)
}

// agentExtractJSONObject returns the first balanced {...} block, honoring JSON string escapes.
func agentExtractJSONObject(text string) (string, bool) {
	for start := strings.IndexByte(text, '{'); start >= 0; {
		depth := 0
		inString := false
		escaped := false
		for i := start; i < len(text); i++ {
			c := text[i]
			if inString {
				switch {
				case escaped:
					escaped = false
				case c == '\\':
					escaped = true
				case c == '"':
					inString = false
				}
				continue
			}
			switch c {
			case '"':
				inString = true
			case '{':
				depth++
			case '}':
				depth--
				if depth == 0 {
					return text[start : i+1], true
				}
			}
		}
		next := strings.IndexByte(text[start+1:], '{')
		if next < 0 {
			break
		}
		start += 1 + next
	}
	return "", false
}

// sanitizeAgentActions validates actions one by one, drops invalid ones and keeps at most 8.
func sanitizeAgentActions(rawActions []json.RawMessage) []map[string]any {
	out := make([]map[string]any, 0, canvasAgentMaxActions)
	for _, raw := range rawActions {
		if len(out) >= canvasAgentMaxActions {
			break
		}
		act, ok := sanitizeCanvasAgentAction(raw)
		if !ok {
			continue
		}
		out = append(out, act)
	}
	return out
}

func sanitizeCanvasAgentAction(raw json.RawMessage) (map[string]any, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil || m == nil {
		return nil, false
	}
	kind, ok := m["type"].(string)
	if !ok {
		return nil, false
	}
	kind = strings.TrimSpace(kind)
	switch kind {
	case "add_text":
		text, ok := agentRequiredString(m, "text", canvasAgentMaxTextRunes)
		if !ok {
			return nil, false
		}
		act := map[string]any{"type": kind, "text": text}
		agentCopyOptionalString(act, m, "title", canvasAgentMaxTitleRunes)
		return act, true
	case "add_image_gen":
		prompt, ok := agentRequiredString(m, "prompt", canvasAgentMaxPromptLen)
		if !ok {
			return nil, false
		}
		act := map[string]any{"type": kind, "prompt": prompt}
		agentCopyOptionalString(act, m, "ratio", canvasAgentMaxOptionRunes)
		agentCopyOptionalString(act, m, "resolution", canvasAgentMaxOptionRunes)
		agentCopyOptionalString(act, m, "model", canvasAgentMaxIDRunes)
		agentCopyOptionalIDList(act, m, "refIds")
		agentCopyOptionalBool(act, m, "run")
		return act, true
	case "add_video_gen":
		prompt, ok := agentRequiredString(m, "prompt", canvasAgentMaxPromptLen)
		if !ok {
			return nil, false
		}
		act := map[string]any{"type": kind, "prompt": prompt}
		if mode, ok := agentOptionalString(m, "mode", canvasAgentMaxOptionRunes); ok {
			switch mode {
			case "omniref", "first_last", "text":
				act["mode"] = mode
			}
		}
		agentCopyOptionalString(act, m, "ratio", canvasAgentMaxOptionRunes)
		agentCopyOptionalString(act, m, "resolution", canvasAgentMaxOptionRunes)
		agentCopyOptionalDuration(act, m, "duration")
		agentCopyOptionalString(act, m, "model", canvasAgentMaxIDRunes)
		agentCopyOptionalIDList(act, m, "refIds")
		agentCopyOptionalBool(act, m, "run")
		return act, true
	case "add_panorama":
		prompt, ok := agentRequiredString(m, "prompt", canvasAgentMaxPromptLen)
		if !ok {
			return nil, false
		}
		act := map[string]any{"type": kind, "prompt": prompt}
		agentCopyOptionalString(act, m, "model", canvasAgentMaxIDRunes)
		agentCopyOptionalBool(act, m, "run")
		return act, true
	case "update_node":
		id, ok := agentRequiredString(m, "id", canvasAgentMaxIDRunes)
		if !ok {
			return nil, false
		}
		act := map[string]any{"type": kind, "id": id}
		changed := false
		if prompt, ok := agentOptionalString(m, "prompt", canvasAgentMaxPromptLen); ok {
			act["prompt"] = prompt
			changed = true
		}
		if text, ok := agentOptionalString(m, "text", canvasAgentMaxTextRunes); ok {
			act["text"] = text
			changed = true
		}
		if title, ok := agentOptionalString(m, "title", canvasAgentMaxTitleRunes); ok {
			act["title"] = title
			changed = true
		}
		if !changed {
			return nil, false
		}
		return act, true
	case "connect", "disconnect":
		from, ok := agentRequiredString(m, "from", canvasAgentMaxIDRunes)
		if !ok {
			return nil, false
		}
		to, ok := agentRequiredString(m, "to", canvasAgentMaxIDRunes)
		if !ok {
			return nil, false
		}
		return map[string]any{"type": kind, "from": from, "to": to}, true
	case "delete_nodes":
		ids, ok := agentRequiredIDList(m, "ids")
		if !ok {
			return nil, false
		}
		return map[string]any{"type": kind, "ids": ids}, true
	case "run_nodes":
		act := map[string]any{"type": kind}
		rawIDs, exists := m["ids"]
		if !exists || rawIDs == nil {
			return act, true
		}
		ids, ok := agentSanitizeIDList(rawIDs)
		if !ok {
			return nil, false
		}
		act["ids"] = ids
		return act, true
	case "group_nodes":
		ids, ok := agentRequiredIDList(m, "ids")
		if !ok {
			return nil, false
		}
		act := map[string]any{"type": kind, "ids": ids}
		agentCopyOptionalString(act, m, "title", canvasAgentMaxTitleRunes)
		return act, true
	case "select_nodes":
		ids, ok := agentRequiredIDList(m, "ids")
		if !ok {
			return nil, false
		}
		return map[string]any{"type": kind, "ids": ids}, true
	case "layout", "fit":
		return map[string]any{"type": kind}, true
	}
	return nil, false
}

func agentRequiredString(m map[string]any, key string, maxRunes int) (string, bool) {
	v, ok := m[key]
	if !ok {
		return "", false
	}
	s, ok := v.(string)
	if !ok {
		return "", false
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return "", false
	}
	return truncateRunes(s, maxRunes), true
}

func agentOptionalString(m map[string]any, key string, maxRunes int) (string, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return "", false
	}
	s, ok := v.(string)
	if !ok {
		return "", false
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return "", false
	}
	return truncateRunes(s, maxRunes), true
}

func agentCopyOptionalString(act, m map[string]any, key string, maxRunes int) {
	if s, ok := agentOptionalString(m, key, maxRunes); ok {
		act[key] = s
	}
}

func agentCopyOptionalBool(act, m map[string]any, key string) {
	v, ok := m[key]
	if !ok || v == nil {
		return
	}
	if b, ok := v.(bool); ok {
		act[key] = b
	}
}

func agentCopyOptionalDuration(act, m map[string]any, key string) {
	v, ok := m[key]
	if !ok || v == nil {
		return
	}
	n, ok := v.(json.Number)
	if !ok {
		return
	}
	f, err := strconv.ParseFloat(n.String(), 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 {
		return
	}
	act[key] = f
}

func agentCopyOptionalIDList(act, m map[string]any, key string) {
	raw, exists := m[key]
	if !exists || raw == nil {
		return
	}
	if ids, ok := agentSanitizeIDList(raw); ok {
		act[key] = ids
	}
}

func agentRequiredIDList(m map[string]any, key string) ([]string, bool) {
	raw, exists := m[key]
	if !exists || raw == nil {
		return nil, false
	}
	return agentSanitizeIDList(raw)
}

// agentSanitizeIDList keeps string ids only, trims, truncates each id to 128 runes,
// dedupes and caps the list at 32 entries. Any non-string element invalidates the list.
func agentSanitizeIDList(raw any) ([]string, bool) {
	arr, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(arr))
	seen := make(map[string]struct{}, len(arr))
	for _, item := range arr {
		s, ok := item.(string)
		if !ok {
			return nil, false
		}
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		s = truncateRunes(s, canvasAgentMaxIDRunes)
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
		if len(out) >= canvasAgentMaxIDs {
			break
		}
	}
	if len(out) == 0 {
		return nil, false
	}
	return out, true
}
