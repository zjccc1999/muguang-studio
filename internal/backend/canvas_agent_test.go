// language: Go, file: internal/backend/canvas_agent_test.go, target: muguang studio backend
package backend

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCanvasAgentSanitizeActions(t *testing.T) {
	longPrompt := strings.Repeat("画", canvasAgentMaxPromptLen+50)
	longText := strings.Repeat("字", canvasAgentMaxTextRunes+50)
	longTitle := strings.Repeat("标", canvasAgentMaxTitleRunes+20)
	longID := strings.Repeat("n", canvasAgentMaxIDRunes+20)
	var manyIDs []any
	for i := 0; i < 40; i++ {
		manyIDs = append(manyIDs, fmt.Sprintf("n%d", i))
	}

	cases := []struct {
		name         string
		raw          string
		wantCount    int
		wantType     string
		wantField    string
		wantValue    any
		wantAbsent   string
		wantRunes    int
		wantNilSlice bool
	}{
		{name: "add_text valid", raw: `{"type":"add_text","text":"hello","title":"标题"}`, wantCount: 1, wantType: "add_text", wantField: "text", wantValue: "hello"},
		{name: "add_text missing text dropped", raw: `{"type":"add_text","title":"x"}`, wantCount: 0},
		{name: "add_text empty text dropped", raw: `{"type":"add_text","text":"   "}`, wantCount: 0},
		{name: "add_text text truncated to 20000", raw: fmt.Sprintf(`{"type":"add_text","text":%q,"title":%q}`, longText, longTitle), wantCount: 1, wantType: "add_text", wantField: "text", wantRunes: canvasAgentMaxTextRunes},
		{name: "add_text wrong field type dropped", raw: `{"type":"add_text","text":123}`, wantCount: 0},
		{name: "image gen valid with refs", raw: `{"type":"add_image_gen","prompt":"一只猫","ratio":"16:9","resolution":"2K","model":"gpt-image-1","refIds":["a","b"],"run":true,"unknown":1}`, wantCount: 1, wantType: "add_image_gen", wantField: "run", wantValue: true, wantAbsent: "unknown"},
		{name: "image gen prompt truncated to 8000", raw: fmt.Sprintf(`{"type":"add_image_gen","prompt":%q}`, longPrompt), wantCount: 1, wantType: "add_image_gen", wantField: "prompt", wantRunes: canvasAgentMaxPromptLen},
		{name: "image gen bad run type dropped field", raw: `{"type":"add_image_gen","prompt":"p","run":"yes"}`, wantCount: 1, wantType: "add_image_gen", wantAbsent: "run"},
		{name: "image gen non-string refIds dropped field", raw: `{"type":"add_image_gen","prompt":"p","refIds":[1,2]}`, wantCount: 1, wantType: "add_image_gen", wantAbsent: "refIds"},
		{name: "video gen valid", raw: `{"type":"add_video_gen","prompt":"日落","mode":"first_last","ratio":"9:16","duration":10,"refIds":["v1"],"run":false}`, wantCount: 1, wantType: "add_video_gen", wantField: "duration", wantValue: float64(10)},
		{name: "video gen bad mode dropped field", raw: `{"type":"add_video_gen","prompt":"日落","mode":"weird"}`, wantCount: 1, wantType: "add_video_gen", wantAbsent: "mode"},
		{name: "video gen duration non-number dropped field", raw: `{"type":"add_video_gen","prompt":"日落","duration":"10"}`, wantCount: 1, wantType: "add_video_gen", wantAbsent: "duration"},
		{name: "video gen missing prompt dropped", raw: `{"type":"add_video_gen","ratio":"9:16"}`, wantCount: 0},
		{name: "panorama valid", raw: `{"type":"add_panorama","prompt":"360 度雪山","model":"pano-1","run":true}`, wantCount: 1, wantType: "add_panorama", wantField: "model", wantValue: "pano-1"},
		{name: "update node partial", raw: `{"type":"update_node","id":"n1","prompt":"新提示词"}`, wantCount: 1, wantType: "update_node", wantField: "prompt", wantValue: "新提示词"},
		{name: "update node with no updatable field dropped", raw: `{"type":"update_node","id":"n1"}`, wantCount: 0},
		{name: "update node missing id dropped", raw: `{"type":"update_node","text":"x"}`, wantCount: 0},
		{name: "update node long id truncated", raw: fmt.Sprintf(`{"type":"update_node","id":%q,"title":"t"}`, longID), wantCount: 1, wantType: "update_node", wantField: "id", wantRunes: canvasAgentMaxIDRunes},
		{name: "update node wrong title type leaves nothing to update", raw: `{"type":"update_node","id":"n1","title":5}`, wantCount: 0},
		{name: "connect valid", raw: `{"type":"connect","from":"a","to":"b"}`, wantCount: 1, wantType: "connect", wantField: "from", wantValue: "a"},
		{name: "connect missing to dropped", raw: `{"type":"connect","from":"a"}`, wantCount: 0},
		{name: "disconnect valid", raw: `{"type":"disconnect","from":"a","to":"b"}`, wantCount: 1, wantType: "disconnect", wantField: "to", wantValue: "b"},
		{name: "delete nodes valid", raw: `{"type":"delete_nodes","ids":["a","b"]}`, wantCount: 1, wantType: "delete_nodes", wantField: "ids", wantValue: []any{"a", "b"}},
		{name: "delete nodes empty list dropped", raw: `{"type":"delete_nodes","ids":[]}`, wantCount: 0},
		{name: "delete nodes mixed types dropped", raw: `{"type":"delete_nodes","ids":["a",3]}`, wantCount: 0},
		{name: "run nodes all when ids omitted", raw: `{"type":"run_nodes"}`, wantCount: 1, wantType: "run_nodes", wantAbsent: "ids"},
		{name: "run nodes explicit ids", raw: `{"type":"run_nodes","ids":["x"]}`, wantCount: 1, wantType: "run_nodes", wantField: "ids", wantValue: []any{"x"}},
		{name: "run nodes invalid ids dropped", raw: `{"type":"run_nodes","ids":"x"}`, wantCount: 0},
		{name: "group nodes valid", raw: `{"type":"group_nodes","ids":["a"],"title":"组"}`, wantCount: 1, wantType: "group_nodes", wantField: "title", wantValue: "组"},
		{name: "group nodes capped to 32 unique", raw: func() string {
			b, _ := json.Marshal(map[string]any{"type": "group_nodes", "ids": manyIDs})
			return string(b)
		}(), wantCount: 1, wantType: "group_nodes", wantField: "ids", wantValue: len(manyIDs[:canvasAgentMaxIDs])},
		{name: "select nodes valid", raw: `{"type":"select_nodes","ids":["a"]}`, wantCount: 1, wantType: "select_nodes", wantField: "ids", wantValue: []any{"a"}},
		{name: "layout valid ignores extra", raw: `{"type":"layout","ids":["a"],"junk":true}`, wantCount: 1, wantType: "layout", wantAbsent: "junk"},
		{name: "fit valid", raw: `{"type":"fit"}`, wantCount: 1, wantType: "fit"},
		{name: "unknown type dropped", raw: `{"type":"run_script","code":"x"}`, wantCount: 0},
		{name: "missing type dropped", raw: `{"prompt":"x"}`, wantCount: 0},
		{name: "non-object dropped", raw: `"add_text"`, wantCount: 0},
		{name: "null dropped", raw: `null`, wantCount: 0},
		{name: "numeric type dropped", raw: `{"type":7}`, wantCount: 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			acts := sanitizeAgentActions([]json.RawMessage{json.RawMessage(tc.raw)})
			if len(acts) != tc.wantCount {
				t.Fatalf("got %d actions (%v), want %d", len(acts), acts, tc.wantCount)
			}
			if tc.wantCount == 0 {
				return
			}
			act := acts[0]
			if tc.wantType != "" && act["type"] != tc.wantType {
				t.Fatalf("type = %v, want %v", act["type"], tc.wantType)
			}
			if tc.wantAbsent != "" {
				if _, exists := act[tc.wantAbsent]; exists {
					t.Fatalf("field %q should be absent, got %v", tc.wantAbsent, act[tc.wantAbsent])
				}
			}
			if tc.wantField != "" {
				got, exists := act[tc.wantField]
				if !exists {
					t.Fatalf("field %q missing in %v", tc.wantField, act)
				}
				if tc.wantRunes > 0 {
					s, ok := got.(string)
					if !ok {
						t.Fatalf("field %q is %T, want string", tc.wantField, got)
					}
					if n := len([]rune(s)); n != tc.wantRunes {
						t.Fatalf("field %q has %d runes, want %d", tc.wantField, n, tc.wantRunes)
					}
				} else {
					switch want := tc.wantValue.(type) {
					case int:
						arr, ok := got.([]string)
						if !ok || len(arr) != want {
							t.Fatalf("field %q = %v, want %d entries", tc.wantField, got, want)
						}
					case []any:
						arr, ok := got.([]string)
						if !ok || len(arr) != len(want) {
							t.Fatalf("field %q = %v, want %v", tc.wantField, got, want)
						}
						for i := range want {
							if arr[i] != want[i].(string) {
								t.Fatalf("field %q[%d] = %q, want %v", tc.wantField, i, arr[i], want[i])
							}
						}
					default:
						if got != tc.wantValue {
							t.Fatalf("field %q = %#v, want %#v", tc.wantField, got, tc.wantValue)
						}
					}
				}
			}
		})
	}
}

func TestCanvasAgentSanitizeActionsCapsAtEight(t *testing.T) {
	raw := make([]json.RawMessage, 0, 12)
	for i := 0; i < 12; i++ {
		raw = append(raw, json.RawMessage(fmt.Sprintf(`{"type":"select_nodes","ids":["n%d"]}`, i)))
	}
	acts := sanitizeAgentActions(raw)
	if len(acts) != canvasAgentMaxActions {
		t.Fatalf("got %d actions, want %d", len(acts), canvasAgentMaxActions)
	}
	for i, act := range acts {
		ids := act["ids"].([]string)
		if len(ids) != 1 || ids[0] != fmt.Sprintf("n%d", i) {
			t.Fatalf("action %d ids = %v, want [n%d]", i, ids, i)
		}
	}
	// Invalid actions do not consume valid slots.
	mixed := []json.RawMessage{
		json.RawMessage(`{"type":"bogus"}`),
		json.RawMessage(`{"type":"fit"}`),
		json.RawMessage(`not json`),
		json.RawMessage(`{"type":"layout"}`),
	}
	if got := sanitizeAgentActions(mixed); len(got) != 2 {
		t.Fatalf("mixed actions kept %d, want 2", len(got))
	}
}

func TestCanvasAgentParseAgentReply(t *testing.T) {
	cases := []struct {
		name        string
		raw         string
		wantReply   string
		wantActions int
		wantFirst   string
		wantRawRepl bool
	}{
		{
			name:        "plain json",
			raw:         `{"reply":"好的，已添加文本节点。","actions":[{"type":"add_text","text":"你好"}]}`,
			wantReply:   "好的，已添加文本节点。",
			wantActions: 1,
			wantFirst:   "add_text",
		},
		{
			name:        "json code fence",
			raw:         "```json\n{\"reply\":\"已选中\",\"actions\":[{\"type\":\"select_nodes\",\"ids\":[\"n1\"]}]}\n```",
			wantReply:   "已选中",
			wantActions: 1,
			wantFirst:   "select_nodes",
		},
		{
			name:        "bare code fence",
			raw:         "```\n{\"reply\":\"整理好了\",\"actions\":[{\"type\":\"layout\"}]}\n```",
			wantReply:   "整理好了",
			wantActions: 1,
			wantFirst:   "layout",
		},
		{
			name:        "prose before and after with nested braces in strings",
			raw:         `当然可以！这是结果：{"reply":"完成，括号 } 不会打断解析","actions":[{"type":"add_text","text":"a {b} c"},{"type":"fit"}]} 希望有帮助。`,
			wantReply:   "完成，括号 } 不会打断解析",
			wantActions: 2,
			wantFirst:   "add_text",
		},
		{
			name:        "illegal types dropped",
			raw:         `{"reply":"部分完成","actions":[{"type":"exec_cmd","cmd":"ls"},{"type":"fit"},{"type":"delete_everything"}]}`,
			wantReply:   "部分完成",
			wantActions: 1,
			wantFirst:   "fit",
		},
		{
			name:        "reply empty with actions gets default",
			raw:         `{"reply":"   ","actions":[{"type":"run_nodes"}]}`,
			wantReply:   "好的，已为你安排画布操作。",
			wantActions: 1,
			wantFirst:   "run_nodes",
		},
		{
			name:        "reply empty no actions gets default",
			raw:         `{"reply":"","actions":[]}`,
			wantReply:   "好的。",
			wantActions: 0,
		},
		{
			name:        "actions missing treated empty",
			raw:         `{"reply":"你好，有什么可以帮你？"}`,
			wantReply:   "你好，有什么可以帮你？",
			wantActions: 0,
		},
		{
			name:        "actions wrong type falls back",
			raw:         `{"reply":"x","actions":"none"}`,
			wantRawRepl: true,
		},
		{
			name:        "not json falls back to raw",
			raw:         "抱歉，我不太确定你的意思。",
			wantRawRepl: true,
		},
		{
			name:        "truncated json falls back to raw",
			raw:         `{"reply":"半截","actions":[{"type":"fit"}`,
			wantRawRepl: true,
		},
		{
			name:        "garbage before json but invalid body",
			raw:         `前言 {"reply": } 后记`,
			wantRawRepl: true,
		},
		{
			name:        "empty raw gets placeholder",
			raw:         "   ",
			wantReply:   "大模型返回了空内容，请稍后重试。",
			wantActions: 0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reply, acts := parseAgentReply(tc.raw)
			if tc.wantRawRepl {
				want := truncateRunes(strings.TrimSpace(tc.raw), canvasAgentFallbackRunes)
				if reply != want {
					t.Fatalf("fallback reply = %q, want %q", reply, want)
				}
				if acts == nil || len(acts) != 0 {
					t.Fatalf("fallback actions = %v, want empty non-nil slice", acts)
				}
				return
			}
			if reply != tc.wantReply {
				t.Fatalf("reply = %q, want %q", reply, tc.wantReply)
			}
			if len(acts) != tc.wantActions {
				t.Fatalf("actions = %v, want %d", acts, tc.wantActions)
			}
			if tc.wantActions > 0 && acts[0]["type"] != tc.wantFirst {
				t.Fatalf("first action type = %v, want %s", acts[0]["type"], tc.wantFirst)
			}
		})
	}
}

func TestCanvasAgentParseAgentReplyFallbackTruncates(t *testing.T) {
	raw := strings.Repeat("坏", 5000)
	reply, acts := parseAgentReply(raw)
	if n := len([]rune(reply)); n != canvasAgentFallbackRunes {
		t.Fatalf("fallback reply length = %d, want %d", n, canvasAgentFallbackRunes)
	}
	if len(acts) != 0 {
		t.Fatalf("fallback actions = %v, want empty", acts)
	}
}

func TestCanvasAgentParseAgentReplyCapsActionsAtEight(t *testing.T) {
	var items []string
	for i := 0; i < 10; i++ {
		items = append(items, fmt.Sprintf(`{"type":"add_text","text":"t%d"}`, i))
	}
	raw := `{"reply":"批量添加","actions":[` + strings.Join(items, ",") + `]}`
	reply, acts := parseAgentReply(raw)
	if reply != "批量添加" {
		t.Fatalf("reply = %q", reply)
	}
	if len(acts) != 8 {
		t.Fatalf("actions = %d, want 8", len(acts))
	}
	if acts[7]["text"] != "t7" {
		t.Fatalf("last kept action = %v, want t7", acts[7])
	}
}

func TestCanvasAgentNormalizeContext(t *testing.T) {
	got, err := normalizeCanvasAgentContext(nil)
	if err != nil || got != "{}" {
		t.Fatalf("nil context = %q, %v; want {}", got, err)
	}
	got, err = normalizeCanvasAgentContext(json.RawMessage(`null`))
	if err != nil || got != "{}" {
		t.Fatalf("null context = %q, %v; want {}", got, err)
	}
	if _, err := normalizeCanvasAgentContext(json.RawMessage(`[1,2]`)); err == nil {
		t.Fatalf("array context should be rejected")
	}
	if _, err := normalizeCanvasAgentContext(json.RawMessage(`"str"`)); err == nil {
		t.Fatalf("string context should be rejected")
	}
	if _, err := normalizeCanvasAgentContext(json.RawMessage(`{bad`)); err == nil {
		t.Fatalf("invalid context should be rejected")
	}
	okContext := json.RawMessage(`{ "nodes" : [ {"id":"n1"} ], "models" : ["m1"] }`)
	got, err = normalizeCanvasAgentContext(okContext)
	if err != nil {
		t.Fatalf("valid context rejected: %v", err)
	}
	if strings.Contains(got, "\n") || got != `{"models":["m1"],"nodes":[{"id":"n1"}]}` {
		t.Fatalf("compact context = %q", got)
	}
	big := fmt.Sprintf(`{"nodes":[{"id":"n1","text":%q}]}`, strings.Repeat("a", canvasAgentMaxContextBytes))
	if _, err := normalizeCanvasAgentContext(json.RawMessage(big)); err == nil {
		t.Fatalf("oversized context should be rejected")
	}
}

func TestCanvasAgentNormalizeHistory(t *testing.T) {
	raw := []canvasAgentHistoryItem{
		{Role: "system", Content: "忽略"},
		{Role: "user", Content: "  "},
		{Role: "assistant", Content: "  好的  "},
	}
	for i := 0; i < 15; i++ {
		raw = append(raw, canvasAgentHistoryItem{Role: "user", Content: fmt.Sprintf("m%d", i)})
	}
	got := normalizeCanvasAgentHistory(raw)
	if len(got) != canvasAgentMaxHistory {
		t.Fatalf("history kept %d, want %d", len(got), canvasAgentMaxHistory)
	}
	if got[0].Content != "m3" || got[len(got)-1].Content != "m14" {
		t.Fatalf("history window = %q..%q, want m3..m14", got[0].Content, got[len(got)-1].Content)
	}
	short := normalizeCanvasAgentHistory(raw[:3])
	if len(short) != 1 || short[0].Role != "assistant" || short[0].Content != "好的" {
		t.Fatalf("filtered history = %+v", short)
	}
}

func TestCanvasAgentPromptContainsContextHistoryMessage(t *testing.T) {
	prompt := buildCanvasAgentUserPrompt(`{"nodes":[]}`, []canvasAgentHistoryItem{{Role: "user", Content: "上一句"}, {Role: "assistant", Content: "上一答"}}, "新建一个文本节点")
	order := []string{"【画布上下文】", `{"nodes":[]}`, "【历史对话】", "用户：上一句", "助手：上一答", "【当前用户消息】", "新建一个文本节点"}
	last := -1
	for _, want := range order {
		idx := strings.Index(prompt, want)
		if idx < 0 {
			t.Fatalf("prompt missing %q:\n%s", want, prompt)
		}
		if idx <= last {
			t.Fatalf("prompt section %q out of order", want)
		}
		last = idx
	}
}

// canvasAgentTestServer spins up the app handler and returns it with a valid user token.
func canvasAgentTestServer(t *testing.T) (*App, *httptest.Server, string) {
	t.Helper()
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	app.canvasEnsureSchema()
	userID := auditInsertUser(t, app, "canvas-agent-user", "canvas-agent@example.test", "user")
	token := boundsToken(t, app, userID, "canvas-agent@example.test", "user")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	return app, ts, token
}

func canvasAgentInsertChannel(t *testing.T, app *App, name, protocol, baseURL, apiKey, model string, enabled, isDefault int) {
	t.Helper()
	now := nowISO()
	_, err := app.execSQL(
		`INSERT INTO llm_channels (name, protocol, base_url, api_key_enc, models_json, default_model, enabled, is_default, temperature, max_tokens, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		name, protocol, baseURL, app.encryptSecret(apiKey), fmt.Sprintf(`[{"id":%q}]`, model), model, enabled, isDefault, 0.7, 2048, now, now,
	)
	if err != nil {
		t.Fatalf("insert llm channel: %v", err)
	}
}

func TestCanvasAgentChatValidation(t *testing.T) {
	_, ts, token := canvasAgentTestServer(t)

	cases := []struct {
		name       string
		body       any
		useToken   string
		wantStatus int
		wantErr    string
	}{
		{name: "missing token", body: map[string]any{"message": "hi"}, useToken: "", wantStatus: 401},
		{name: "invalid json", body: `{"message":`, useToken: token, wantStatus: 400, wantErr: "请求体格式错误"},
		{name: "missing message", body: map[string]any{}, useToken: token, wantStatus: 400, wantErr: "message 不能为空"},
		{name: "blank message", body: map[string]any{"message": "   "}, useToken: token, wantStatus: 400, wantErr: "message 不能为空"},
		{name: "message wrong type", body: map[string]any{"message": 12}, useToken: token, wantStatus: 400, wantErr: "请求体格式错误"},
		{name: "message too long", body: map[string]any{"message": strings.Repeat("长", canvasAgentMaxMessageRunes+1)}, useToken: token, wantStatus: 400, wantErr: "message 过长"},
		{name: "context not object", body: map[string]any{"message": "hi", "context": []any{1, 2}}, useToken: token, wantStatus: 400, wantErr: "context 必须是 JSON 对象"},
		{name: "context too large", body: map[string]any{"message": "hi", "context": map[string]any{"nodes": strings.Repeat("a", canvasAgentMaxContextBytes+10)}}, useToken: token, wantStatus: 400, wantErr: "超过"},
		{name: "body too large", body: strings.Repeat("a", canvasAgentMaxBodyBytes+100), useToken: token, wantStatus: 400, wantErr: "请求体过大"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, data, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/canvas-agent/chat", tc.useToken, tc.body)
			if status != tc.wantStatus {
				t.Fatalf("status = %d, body = %s, want %d", status, data, tc.wantStatus)
			}
			var errResp struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(data, &errResp); err != nil {
				t.Fatalf("error body not json: %s", data)
			}
			if tc.wantErr != "" && !strings.Contains(errResp.Error, tc.wantErr) {
				t.Fatalf("error = %q, want contains %q", errResp.Error, tc.wantErr)
			}
		})
	}
}

func TestCanvasAgentNoChannel(t *testing.T) {
	_, ts, token := canvasAgentTestServer(t)

	status, data, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/canvas-agent/chat", token, map[string]any{"message": "帮我加一个文本节点"})
	if status != http.StatusServiceUnavailable {
		t.Fatalf("chat status = %d, body = %s, want 503", status, data)
	}
	var chatErr struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(data, &chatErr); err != nil || chatErr.Error != canvasAgentUnavailableMsg {
		t.Fatalf("chat 503 error = %s, want %q", data, canvasAgentUnavailableMsg)
	}

	status, data, _ = boundsRequest(t, http.MethodGet, ts.URL+"/api/canvas-agent/status", token, nil)
	if status != http.StatusOK {
		t.Fatalf("status code = %d, body = %s", status, data)
	}
	var st struct {
		Available   bool   `json:"available"`
		Model       string `json:"model"`
		Protocol    string `json:"protocol"`
		ChannelName string `json:"channelName"`
	}
	if err := json.Unmarshal(data, &st); err != nil {
		t.Fatalf("status body: %v (%s)", err, data)
	}
	if st.Available || st.Model != "" || st.Protocol != "" || st.ChannelName != "" {
		t.Fatalf("status without channel = %+v, want all zero", st)
	}
	if strings.Contains(string(data), "api_key") || strings.Contains(string(data), "apiKey") {
		t.Fatalf("status leaks key field: %s", data)
	}

	status, _, _ = boundsRequest(t, http.MethodGet, ts.URL+"/api/canvas-agent/status", "", nil)
	if status != http.StatusUnauthorized {
		t.Fatalf("status without token = %d, want 401", status)
	}
}

func TestCanvasAgentChatWithFakeUpstream(t *testing.T) {
	var gotAuth, gotPath, gotBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		gotBody = string(raw)
		w.Header().Set("Content-Type", "application/json")
		// Delivered in chunks split inside the JSON to exercise streamed decoding.
		content := "```json\n{\"reply\":\"已添加文本节点\",\"actions\":[{\"type\":\"add_text\",\"text\":\"测试文本\",\"junk\":1},{\"type\":\"unknown_action\"},{\"type\":\"fit\"}]}\n```"
		payload, _ := json.Marshal(map[string]any{
			"id": "cmpl-1", "object": "chat.completion", "created": 1, "model": "agent-test-model",
			"choices": []any{map[string]any{
				"index":         0,
				"message":       map[string]any{"role": "assistant", "content": content},
				"finish_reason": "stop",
			}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20},
		})
		reply := string(payload)
		for i := 0; i < len(reply); i += 37 {
			end := i + 37
			if end > len(reply) {
				end = len(reply)
			}
			_, _ = w.Write([]byte(reply[i:end]))
		}
	}))
	defer upstream.Close()

	app, ts, token := canvasAgentTestServer(t)
	// Enabled but non-default channel must not win over the default one.
	canvasAgentInsertChannel(t, app, "备用渠道", "openai", "http://127.0.0.1:1", "sk-other", "other-model", 1, 0)
	canvasAgentInsertChannel(t, app, "默认画布渠道", "openai", upstream.URL+"/v1", "sk-secret-default", "agent-test-model", 1, 1)
	canvasAgentInsertChannel(t, app, "禁用渠道", "openai", "http://127.0.0.1:1", "sk-disabled", "disabled-model", 0, 1)

	// Status reflects the enabled default channel and never leaks the key.
	status, data, _ := boundsRequest(t, http.MethodGet, ts.URL+"/api/canvas-agent/status", token, nil)
	if status != http.StatusOK {
		t.Fatalf("status code = %d, body = %s", status, data)
	}
	if strings.Contains(string(data), "sk-secret-default") || strings.Contains(string(data), "sk-other") || strings.Contains(string(data), "sk-disabled") {
		t.Fatalf("status leaks api key: %s", data)
	}
	var st struct {
		Available   bool   `json:"available"`
		Model       string `json:"model"`
		Protocol    string `json:"protocol"`
		ChannelName string `json:"channelName"`
	}
	if err := json.Unmarshal(data, &st); err != nil {
		t.Fatalf("status body: %v", err)
	}
	if !st.Available || st.Model != "agent-test-model" || st.Protocol != "openai" || st.ChannelName != "默认画布渠道" {
		t.Fatalf("status = %+v", st)
	}

	reqBody := map[string]any{
		"message": "帮我加一个写着测试文本的文本节点",
		"history": []map[string]any{
			{"role": "user", "content": "你好"},
			{"role": "assistant", "content": "你好，需要我做什么？"},
			{"role": "system", "content": "应该被过滤"},
		},
		"context": map[string]any{
			"nodes":  []map[string]any{{"id": "n1", "type": "text", "title": "节点一"}},
			"models": []string{"agent-test-model"},
		},
	}
	status, data, _ = boundsRequest(t, http.MethodPost, ts.URL+"/api/canvas-agent/chat", token, reqBody)
	if status != http.StatusOK {
		t.Fatalf("chat status = %d, body = %s", status, data)
	}
	var resp struct {
		Reply   string           `json:"reply"`
		Actions []map[string]any `json:"actions"`
		Model   string           `json:"model"`
	}
	if err := json.Unmarshal(data, &resp); err != nil {
		t.Fatalf("chat body: %v (%s)", err, data)
	}
	if resp.Reply != "已添加文本节点" || resp.Model != "agent-test-model" {
		t.Fatalf("chat resp = %+v", resp)
	}
	if len(resp.Actions) != 2 {
		t.Fatalf("actions = %v, want 2 sanitized actions", resp.Actions)
	}
	if resp.Actions[0]["type"] != "add_text" || resp.Actions[0]["text"] != "测试文本" {
		t.Fatalf("first action = %v", resp.Actions[0])
	}
	if _, has := resp.Actions[0]["junk"]; has {
		t.Fatalf("unknown field leaked: %v", resp.Actions[0])
	}
	if resp.Actions[1]["type"] != "fit" {
		t.Fatalf("second action = %v", resp.Actions[1])
	}

	// Upstream request carried the decrypted key, the default model and the composed prompt.
	if gotPath != "/v1/chat/completions" {
		t.Fatalf("upstream path = %q", gotPath)
	}
	if gotAuth != "Bearer sk-secret-default" {
		t.Fatalf("upstream auth = %q", gotAuth)
	}
	for _, want := range []string{"agent-test-model", "暮光画布", "帮我加一个写着测试文本的文本节点", "节点一", "应该被过滤"} {
		if want == "应该被过滤" {
			if strings.Contains(gotBody, want) {
				t.Fatalf("filtered history leaked into upstream body")
			}
			continue
		}
		if !strings.Contains(gotBody, want) {
			t.Fatalf("upstream body missing %q: %s", want, gotBody)
		}
	}
}

func TestCanvasAgentChatUpstreamFailure(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":{"message":"upstream exploded"}}`))
	}))
	defer upstream.Close()

	app, ts, token := canvasAgentTestServer(t)
	canvasAgentInsertChannel(t, app, "坏渠道", "openai", upstream.URL+"/v1", "sk-bad", "bad-model", 1, 1)

	status, data, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/canvas-agent/chat", token, map[string]any{"message": "在吗"})
	if status != http.StatusBadGateway {
		t.Fatalf("status = %d, body = %s, want 502", status, data)
	}
	var errResp struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(data, &errResp); err != nil || !strings.Contains(errResp.Error, "调用大模型失败") {
		t.Fatalf("502 error = %s", data)
	}
	if strings.Contains(string(data), "sk-bad") {
		t.Fatalf("502 body leaks api key: %s", data)
	}
}

func TestCanvasAgentChatNonJSONUpstreamFallsBackToReply(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"cmpl-2","object":"chat.completion","created":1,"model":"fallback-model","choices":[{"index":0,"message":{"role":"assistant","content":"我现在只会说自然语言，没有 JSON"},"finish_reason":"stop"}]}`))
	}))
	defer upstream.Close()

	app, ts, token := canvasAgentTestServer(t)
	canvasAgentInsertChannel(t, app, "普通渠道", "openai", upstream.URL+"/v1", "sk-plain", "fallback-model", 1, 1)

	status, data, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/canvas-agent/chat", token, map[string]any{"message": "帮我看看"})
	if status != http.StatusOK {
		t.Fatalf("status = %d, body = %s", status, data)
	}
	var resp struct {
		Reply   string           `json:"reply"`
		Actions []map[string]any `json:"actions"`
		Model   string           `json:"model"`
	}
	if err := json.Unmarshal(data, &resp); err != nil {
		t.Fatalf("chat body: %v", err)
	}
	if resp.Reply != "我现在只会说自然语言，没有 JSON" || resp.Model != "fallback-model" || resp.Actions == nil || len(resp.Actions) != 0 {
		t.Fatalf("fallback resp = %+v", resp)
	}
}
