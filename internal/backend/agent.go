package backend

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

type authContextKey int

const authInfoKey authContextKey = 1

func authInfoFromContext(r *http.Request) *AuthInfo {
	if info, ok := r.Context().Value(authInfoKey).(*AuthInfo); ok {
		return info
	}
	return nil
}

var (
	agentReadIDPattern   = regexp.MustCompile(`^/(projects|assets|generations|image-generations|skill-runs)(?:/[a-zA-Z0-9_-]+(?:/skill-runs)?)?$`)
	agentIdempotentRetry = regexp.MustCompile(`^/(generations|image-generations|skill-runs)/[^/]+/retry$`)
	agentCancelRetry     = regexp.MustCompile(`^/(generations|image-generations|skill-runs)/[^/]+/(cancel|retry)$`)
	agentWritePath       = regexp.MustCompile(`^/(projects|assets|assets/batch)$|^/projects/\d+/(episodes|script/upload)$|^/episodes/\d+/shots$|^/shots/\d+/duplicate$|^/image-generations/[^/]+/save-asset$`)
	agentPatchPath       = regexp.MustCompile(`^/(projects|episodes|shots|assets)/\d+$`)
	agentScriptPath      = regexp.MustCompile(`^/projects/\d+/script$`)
	agentSkillRunPath    = regexp.MustCompile(`^/projects/\d+/skill-runs$`)
	agentRequestKeyRe    = regexp.MustCompile(`^[a-zA-Z0-9._:-]{8,128}$`)

	agentRequestRetention = 7 * 24 * time.Hour
	agentRequestPruneAt   atomic.Int64
)

func agentScopeFor(method, rest string) string {
	if method == http.MethodGet {
		switch rest {
		case "/capabilities", "/openapi.json", "/config", "/skills", "/channels", "/dashboard":
			return "read"
		}
		if agentReadIDPattern.MatchString(rest) {
			return "read"
		}
	}
	if method == http.MethodPost {
		if rest == "/generations" || rest == "/image-generations" || agentSkillRunPath.MatchString(rest) {
			return "generate"
		}
		if agentCancelRetry.MatchString(rest) {
			return "generate"
		}
		if agentWritePath.MatchString(rest) {
			return "write"
		}
	}
	if method == http.MethodPut && agentScriptPath.MatchString(rest) {
		return "write"
	}
	if method == http.MethodPatch && agentPatchPath.MatchString(rest) {
		return "write"
	}
	return ""
}

func (a *App) parseAgentScopes(text string) []string {
	var raw []string
	_ = json.Unmarshal([]byte(text), &raw)
	out := []string{}
	seen := map[string]bool{}
	for _, scope := range raw {
		if (scope == "read" || scope == "write" || scope == "generate") && !seen[scope] {
			seen[scope] = true
			out = append(out, scope)
		}
	}
	return out
}

func hasScope(scopes []string, want string) bool {
	for _, s := range scopes {
		if s == want {
			return true
		}
	}
	return false
}

type captureResponse struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (c *captureResponse) Header() http.Header { return c.header }
func (c *captureResponse) WriteHeader(status int) {
	if c.status == 0 {
		c.status = status
	}
}
func (c *captureResponse) Write(p []byte) (int, error) {
	if c.status == 0 {
		c.status = http.StatusOK
	}
	return c.body.Write(p)
}

func canonicalJSON(value any) string {
	data, _ := json.Marshal(value) // encoding/json sorts map keys.
	return string(data)
}

// multipartFingerprint hashes form fields and file contents without depending
// on the random multipart boundary, so a retried FormData request replays.
func multipartFingerprint(contentType string, body []byte) string {
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil || params["boundary"] == "" {
		sum := sha256.Sum256(body)
		return "raw:" + hex.EncodeToString(sum[:])
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	type partDigest struct {
		Field       string `json:"field"`
		Filename    string `json:"filename,omitempty"`
		ContentType string `json:"contentType,omitempty"`
		SHA256      string `json:"sha256,omitempty"`
		Value       string `json:"value,omitempty"`
	}
	parts := []partDigest{}
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			sum := sha256.Sum256(body)
			return "raw:" + hex.EncodeToString(sum[:])
		}
		digest := partDigest{Field: part.FormName(), Filename: part.FileName(), ContentType: part.Header.Get("Content-Type")}
		hasher := sha256.New()
		var data []byte
		var readErr error
		if digest.Filename != "" {
			_, readErr = io.Copy(hasher, part)
		} else {
			data, readErr = io.ReadAll(io.LimitReader(part, 1<<20))
			_, _ = hasher.Write(data)
		}
		part.Close()
		if readErr != nil {
			sum := sha256.Sum256(body)
			return "raw:" + hex.EncodeToString(sum[:])
		}
		if digest.Filename != "" {
			digest.SHA256 = hex.EncodeToString(hasher.Sum(nil))
		} else {
			digest.Value = string(data)
		}
		parts = append(parts, digest)
	}
	return canonicalJSON(parts)
}

func (a *App) serveAgent(w http.ResponseWriter, r *http.Request, mux *http.ServeMux) {
	prefix := "/api/agent/v1"
	rest := strings.TrimPrefix(r.URL.Path, prefix)
	if rest == "" {
		rest = "/capabilities"
	}
	bearer := strings.TrimSpace(r.Header.Get("Authorization"))
	token := ""
	if strings.HasPrefix(bearer, "Bearer ") {
		token = strings.TrimSpace(strings.TrimPrefix(bearer, "Bearer "))
	}
	agentUnauthorized := func(msg string) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": msg, "code": "agent_unauthorized"})
	}
	if !strings.HasPrefix(token, "mgk_") || len(token) > 128 {
		agentUnauthorized("需要有效的 Agent API Key")
		return
	}
	sum := sha256.Sum256([]byte(token))
	keyRow, found, err := a.queryRow("SELECT * FROM agent_keys WHERE token_hash = ?", hex.EncodeToString(sum[:]))
	if err != nil || !found || str(keyRow, "revoked_at") != "" {
		agentUnauthorized("Agent API Key 无效或已过期")
		return
	}
	if expires := str(keyRow, "expires_at"); expires != "" {
		t, err := time.Parse(time.RFC3339Nano, expires)
		if err != nil || !t.After(time.Now()) {
			agentUnauthorized("Agent API Key 无效或已过期")
			return
		}
	}
	userRow, userFound, err := a.queryRow("SELECT * FROM users WHERE id = ? AND status = 'active'", rowInt(keyRow, "user_id"))
	if err != nil || !userFound {
		agentUnauthorized("API Key 所属账号已停用")
		return
	}
	allowed, retryAfter := a.consumeRateLimit("agent:"+str(keyRow, "id"), 180)
	w.Header().Set("X-RateLimit-Limit", "180")
	if !allowed {
		w.Header().Set("Retry-After", strconvItoa(retryAfter))
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusTooManyRequests)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "请求过于频繁，请稍后重试", "code": "rate_limited"})
		return
	}
	if last := str(keyRow, "last_used_at"); last == "" || time.Since(parseTime(last)) >= time.Minute {
		_, _ = a.execSQL("UPDATE agent_keys SET last_used_at = ? WHERE id = ?", nowISO(), str(keyRow, "id"))
	}
	a.maybePruneAgentRequests(time.Now())
	scopes := a.parseAgentScopes(str(keyRow, "scopes_json"))
	auth := &AuthInfo{UserRow: userRow, User: mapUser(userRow), Agent: true, Scopes: scopes, KeyRow: keyRow}

	if rest == "/capabilities" && r.Method == http.MethodGet {
		if !hasScope(scopes, "read") {
			a.agentForbidden(w, "此操作需要 read 权限", "insufficient_scope")
			return
		}
		a.json(w, 200, map[string]any{
			"version": a.Version, "workspace": "shared", "userUuid": str(userRow, "uuid"), "scopes": scopes,
			"deletion": false, "generationRequires": []string{"generate scope", "Idempotency-Key"}, "openapi": "/api/openapi.json",
		})
		return
	}
	if rest == "/openapi.json" && r.Method == http.MethodGet {
		if !hasScope(scopes, "read") {
			a.agentForbidden(w, "此操作需要 read 权限", "insufficient_scope")
			return
		}
		a.serveOpenAPI(w)
		return
	}
	scope := agentScopeFor(r.Method, rest)
	if scope == "" {
		a.agentForbidden(w, "Agent API 未开放此操作", "agent_route_forbidden")
		return
	}
	if !hasScope(scopes, scope) {
		a.agentForbidden(w, "此操作需要 "+scope+" 权限", "insufficient_scope")
		return
	}

	// Idempotency for paid task submissions.
	var idemKey, fingerprint string
	var originalBody []byte
	idempotent := r.Method == http.MethodPost && (rest == "/generations" || rest == "/image-generations" || rest == "/assets/batch" || agentSkillRunPath.MatchString(rest) || agentIdempotentRetry.MatchString(rest))
	if idempotent {
		idemKey = strings.TrimSpace(r.Header.Get("Idempotency-Key"))
		if !agentRequestKeyRe.MatchString(idemKey) {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(400)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "生成任务必须携带 8–128 字符的 Idempotency-Key", "code": "idempotency_key_required"})
			return
		}
		maxBody := int64(3 << 20)
		if rest == "/assets/batch" {
			maxBody = 300 << 20
		}
		originalBody, _ = io.ReadAll(io.LimitReader(r.Body, maxBody+1))
		r.Body.Close()
		if int64(len(originalBody)) > maxBody {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "请求体超过大小上限", "code": "request_too_large"})
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(originalBody))
		fingerprintSource := ""
		if rest == "/assets/batch" {
			fingerprintSource = multipartFingerprint(r.Header.Get("Content-Type"), originalBody)
		} else {
			var parsed any
			if len(originalBody) > 0 {
				decoder := json.NewDecoder(bytes.NewReader(originalBody))
				decoder.UseNumber()
				if decErr := decoder.Decode(&parsed); decErr != nil {
					parsed = nil
				} else if trailing := decoder.Decode(&struct{}{}); trailing != io.EOF {
					parsed = nil
				}
			}
			if parsed == nil {
				parsed = map[string]any{}
			}
			fingerprintSource = canonicalJSON(parsed)
		}
		fpSum := sha256.Sum256([]byte(r.Method + rest + fingerprintSource))
		fingerprint = hex.EncodeToString(fpSum[:])
		keyID := str(keyRow, "id")
		res, err := a.execSQL("INSERT INTO agent_requests (key_id, request_key, fingerprint, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(key_id, request_key) DO NOTHING", keyID, idemKey, fingerprint, nowISO())
		if err != nil {
			a.fail(w, 500, "服务器内部错误")
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			prev, _, _ := a.queryRow("SELECT * FROM agent_requests WHERE key_id = ? AND request_key = ?", keyID, idemKey)
			if str(prev, "fingerprint") != fingerprint {
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				w.WriteHeader(409)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "此 Idempotency-Key 已用于不同请求", "code": "idempotency_conflict"})
				return
			}
			if str(prev, "state") != "completed" {
				// Fail closed: never delete an ambiguous pending request and charge twice.
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				w.WriteHeader(409)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "此请求正在执行或结果待核实，请查询任务列表，不要重复创建计费任务", "code": "request_in_progress"})
				return
			}
			w.Header().Set("Idempotency-Replayed", "true")
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			status := int(rowInt(prev, "response_status"))
			if status == 0 {
				status = 200
			}
			w.WriteHeader(status)
			_, _ = io.WriteString(w, str(prev, "response_json"))
			return
		}
	}

	// Rewrite agent path to the shared API route.
	target := "/api" + rest
	capture := &captureResponse{header: make(http.Header)}
	ctx := context.WithValue(r.Context(), authInfoKey, auth)
	next := r.Clone(ctx)
	next.URL.Path = target
	next.URL.RawPath = ""
	next.RequestURI = target
	mux.ServeHTTP(capture, next)
	status := capture.status
	if status == 0 {
		status = http.StatusOK
	}
	body := capture.body.Bytes()
	// Response projections for agent API.
	if strings.HasPrefix(strings.ToLower(capture.header.Get("Content-Type")), "application/json") && len(body) > 0 {
		var payload any
		if json.Unmarshal(body, &payload) == nil {
			if rest == "/config" {
				if m, ok := payload.(map[string]any); ok {
					delete(m, "storage")
					body, _ = json.Marshal(m)
				}
			} else if rest == "/channels" {
				if m, ok := payload.(map[string]any); ok {
					if channels, ok := m["channels"].([]any); ok {
						projected := make([]any, 0, len(channels))
						for _, ch := range channels {
							if cm, ok := ch.(map[string]any); ok {
								projected = append(projected, projectAgentChannel(cm))
							}
						}
						m["channels"] = projected
						body, _ = json.Marshal(m)
					}
				}
			} else if rest == "/dashboard" {
				if m, ok := payload.(map[string]any); ok {
					if u, ok := m["user"].(map[string]any); ok {
						delete(u, "lastLoginIp")
					}
					if channels, ok := m["channels"].([]any); ok {
						projected := make([]any, 0, len(channels))
						for _, ch := range channels {
							if cm, ok := ch.(map[string]any); ok {
								projected = append(projected, projectAgentChannel(cm))
							}
						}
						m["channels"] = projected
					}
					body, _ = json.Marshal(m)
				}
			}
		}
	}
	for k, values := range capture.header {
		for _, v := range values {
			w.Header().Add(k, v)
		}
	}
	if idempotent {
		keyID := str(keyRow, "id")
		if status >= 400 && status < 500 {
			_, _ = a.execSQL("DELETE FROM agent_requests WHERE key_id = ? AND request_key = ? AND state = 'pending'", keyID, idemKey)
		} else if status < 400 {
			_, _ = a.execSQL("UPDATE agent_requests SET state = 'completed', response_status = ?, response_json = ? WHERE key_id = ? AND request_key = ? AND state = 'pending'", status, string(body), keyID, idemKey)
		}
		// 5xx is ambiguous: a handler may have committed a charged task before
		// failing to render. Leave the row pending so retries answer 409 instead
		// of charging twice.
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func projectAgentChannel(cm map[string]any) map[string]any {
	out := map[string]any{}
	for _, key := range []string{"id", "name", "provider", "enabled", "isDefault", "priority", "models", "lastTestAt", "lastTestOk"} {
		if v, ok := cm[key]; ok {
			out[key] = v
		}
	}
	return out
}

func (a *App) agentForbidden(w http.ResponseWriter, msg, code string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": msg, "code": code})
}

func strconvItoa(n int) string {
	return strconv.Itoa(n)
}

func (a *App) deleteExpiredAgentRequests(now time.Time) {
	cutoff := now.UTC().Add(-agentRequestRetention).Format("2006-01-02T15:04:05.000Z")
	// Pending rows are deliberately kept (fail closed): their outcome is ambiguous.
	_, _ = a.execSQL("DELETE FROM agent_requests WHERE state = 'completed' AND created_at < ?", cutoff)
}

func (a *App) maybePruneAgentRequests(now time.Time) {
	nowUnix := now.Unix()
	last := agentRequestPruneAt.Load()
	if nowUnix-last < 600 || !agentRequestPruneAt.CompareAndSwap(last, nowUnix) {
		return
	}
	a.deleteExpiredAgentRequests(now)
}

func parseTime(s string) time.Time {
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t
	}
	if t, err := time.Parse("2006-01-02T15:04:05.000Z", s); err == nil {
		return t
	}
	if t, err := time.Parse("2006-01-02T15:04:05Z", s); err == nil {
		return t
	}
	return time.Time{}
}
