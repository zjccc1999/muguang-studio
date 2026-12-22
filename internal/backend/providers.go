// language: Go, file: internal/backend/providers.go, package backend
// Provider adapters (demo synthesis, Seedance/Ark/OpenAI-compatible video, image and LLM calls).
package backend

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	provVideoUA = "MuguangStudio/1.0 (+local-video-workbench)"
	provLlmUA   = "MuguangStudio/1.0 (+local-skill-runner)"
)

// ProviderError carries an HTTP-like status and whether a retry may succeed.
type ProviderError struct {
	Message   string
	Status    int
	Retryable bool
}

func (e *ProviderError) Error() string { return e.Message }

func provErr(message string, status int, retryable bool) *ProviderError {
	return &ProviderError{Message: message, Status: status, Retryable: retryable}
}

func provCleanBase(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

func provSeedanceRoot(baseURL string) string {
	base := provCleanBase(baseURL)
	if strings.HasSuffix(base, "/v1/videos") {
		base = strings.TrimSuffix(base, "/v1/videos")
	} else if strings.HasSuffix(base, "/v1") {
		base = strings.TrimSuffix(base, "/v1")
	}
	return base
}

func provOpenAIRoot(baseURL string) string {
	base := provCleanBase(baseURL)
	if strings.HasSuffix(base, "/v1") {
		return base
	}
	return base + "/v1"
}

func provArkRoot(baseURL string) string {
	base := provCleanBase(baseURL)
	if strings.HasSuffix(base, "/api/v3") {
		return base
	}
	return base + "/api/v3"
}

func provMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

func provSlice(v any) []any {
	if s, ok := v.([]any); ok {
		return s
	}
	return nil
}

func provText(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case json.Number:
		return x.String()
	case float64:
		return fmt.Sprintf("%v", x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	case int64:
		return fmt.Sprintf("%d", x)
	default:
		return ""
	}
}

func provNested(v any, path ...string) any {
	cur := v
	for _, key := range path {
		m := provMap(cur)
		if m == nil {
			return nil
		}
		cur = m[key]
	}
	return cur
}

func provNum(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int64:
		return float64(x), true
	case int:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	case string:
		f, err := parseFloatLoose(x)
		return f, err == nil
	default:
		return 0, false
	}
}

func parseFloatLoose(s string) (float64, error) {
	s = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(s), "%"))
	if s == "" {
		return 0, errors.New("empty")
	}
	var f float64
	_, err := fmt.Sscanf(s, "%g", &f)
	return f, err
}

func provInt(v any, fallback int) int {
	if f, ok := provNum(v); ok {
		return int(f)
	}
	return fallback
}

func provProxyFor(a *App, channel Row) string {
	if channel != nil {
		if p := strings.TrimSpace(str(channel, "proxy_url")); p != "" {
			return p
		}
	}
	if a != nil {
		if p := strings.TrimSpace(a.getSetting("outbound_proxy", "")); p != "" {
			return p
		}
	}
	return strings.TrimSpace(os.Getenv("OUTBOUND_PROXY"))
}

var (
	provTransportMu sync.Mutex
	provTransports  = map[string]*http.Transport{}
)

// provClient builds an HTTP client honoring an optional http(s) proxy. The
// underlying transport is cached per normalized proxy so polling reuses idle
// connections instead of building a fresh transport every request.
func provClient(proxyRaw string, timeout time.Duration) *http.Client {
	proxy := strings.TrimSpace(proxyRaw)
	key := ""
	var parsedProxy *url.URL
	if proxy != "" {
		if !strings.Contains(proxy, "://") {
			proxy = "http://" + proxy
		}
		if parsed, err := url.Parse(proxy); err == nil && parsed.Host != "" && (parsed.Scheme == "http" || parsed.Scheme == "https") {
			parsedProxy = parsed
			key = parsed.String()
		}
	}
	provTransportMu.Lock()
	transport := provTransports[key]
	if transport == nil {
		transport = &http.Transport{
			Proxy:                 nil,
			MaxIdleConns:          16,
			MaxIdleConnsPerHost:   8,
			IdleConnTimeout:       30 * time.Second,
			TLSHandshakeTimeout:   15 * time.Second,
			ResponseHeaderTimeout: 0,
		}
		if parsedProxy != nil {
			transport.Proxy = http.ProxyURL(parsedProxy)
		}
		provTransports[key] = transport
	}
	provTransportMu.Unlock()
	return &http.Client{Transport: transport, Timeout: timeout}
}

func provRequest(ctx context.Context, client *http.Client, method, target string, headers map[string]string, body []byte, contentType string) (int, []byte, http.Header, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return 0, nil, nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()
	data, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if readErr != nil {
		return resp.StatusCode, nil, resp.Header, readErr
	}
	return resp.StatusCode, data, resp.Header, nil
}

func provParseJSON(text []byte) any {
	if len(bytes.TrimSpace(text)) == 0 {
		return nil
	}
	var out any
	if err := json.Unmarshal(text, &out); err != nil {
		return nil
	}
	return out
}

func provCollapse(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func provErrorFromPayload(data any, text []byte, fallback string) string {
	if m := provMap(data); m != nil {
		if e := provMap(m["error"]); e != nil {
			if s := provText(e["message"]); s != "" {
				return s
			}
			if s := provText(e["msg"]); s != "" {
				return s
			}
		}
		if s, ok := m["error"].(string); ok && s != "" {
			return s
		}
		for _, key := range []string{"message", "msg", "detail"} {
			if s := provText(m[key]); s != "" {
				return s
			}
		}
		if e := provMap(m["error"]); e != nil {
			if s := provText(e["code"]); s != "" {
				return s
			}
		}
	}
	if s := provCollapse(string(text)); s != "" {
		if utf8.RuneCountInString(s) > 260 {
			s = string([]rune(s)[:260])
		}
		return s
	}
	return fallback
}

func provNetError(err error, timeoutMessage, prefix string) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return provErr(timeoutMessage, 504, true)
	}
	if errors.Is(err, context.Canceled) {
		return provErr("任务已取消", 499, false)
	}
	msg := err.Error()
	var ue *url.Error
	if errors.As(err, &ue) && ue.Timeout() {
		return provErr(timeoutMessage, 504, true)
	}
	return provErr(prefix+"："+msg, 502, true)
}

// provRequestJSON performs a JSON request and returns the decoded payload.
func provRequestJSON(ctx context.Context, client *http.Client, method, target string, headers map[string]string, payload any, timeoutMessage string) (any, error) {
	var body []byte
	if payload != nil {
		var err error
		body, err = json.Marshal(payload)
		if err != nil {
			return nil, err
		}
	}
	if headers == nil {
		headers = map[string]string{}
	}
	headers["Content-Type"] = "application/json"
	status, text, _, err := provRequest(ctx, client, method, target, headers, body, "application/json")
	if err != nil {
		return nil, provNetError(err, timeoutMessage, "无法连接 API 渠道")
	}
	data := provParseJSON(text)
	if status < 200 || status >= 300 {
		return nil, provErr(provErrorFromPayload(data, text, fmt.Sprintf("HTTP %d", status)), status, status == 429 || status >= 500)
	}
	if data == nil {
		return nil, provErr("渠道返回了非 JSON 响应，请检查 Base URL 是否正确", 502, false)
	}
	return data, nil
}

func provAuthHeaders(apiKey string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + apiKey, "User-Agent": provVideoUA}
}

// ---------- video providers ----------

type provVideoSubmit struct {
	ProviderTaskID string
	Status         string
	Log            string
	Raw            any
}

type provVideoPoll struct {
	Status     string
	Progress   int
	VideoURL   string
	Error      string
	Log        string
	Stage      string
	ActualCost *float64
	HasActual  bool
	Raw        any
}

func provModeToTask(mode string) string {
	switch mode {
	case "text":
		return "t2v"
	case "first_last":
		return "i2v"
	default:
		return "multi"
	}
}

func provResolveModelID(model map[string]any, mode string) string {
	raw := provText(model["id"])
	if raw == "" {
		raw = provText(model["modelId"])
	}
	return strings.ReplaceAll(raw, "{task}", provModeToTask(mode))
}

func provNormalizeRatio(ratio string) string {
	if ratio == "" || ratio == "自适应" || ratio == "adaptive" || ratio == "auto" {
		return "adaptive"
	}
	return ratio
}

var (
	provMentionImageRe = regexp.MustCompile(`@图\s*(\d+)\s*[（(][^）)]*[）)]|@图\s*(\d+)|@图片\s*(\d+)\s*[（(][^）)]*[）)]|@图片\s*(\d+)`)
	provMentionVideoRe = regexp.MustCompile(`@视频\s*(\d+)\s*[（(][^）)]*[）)]|@视频\s*(\d+)`)
	provMentionAudioRe = regexp.MustCompile(`@音频\s*(\d+)\s*[（(][^）)]*[）)]|@音频\s*(\d+)`)
)

func provAdaptSeedanceMentions(text string) string {
	out := provMentionImageRe.ReplaceAllStringFunc(text, func(m string) string {
		for _, sub := range provMentionImageRe.FindStringSubmatch(m) {
			if sub != "" {
				return "@Image " + sub
			}
		}
		return m
	})
	out = provMentionVideoRe.ReplaceAllStringFunc(out, func(m string) string {
		for _, sub := range provMentionVideoRe.FindStringSubmatch(m) {
			if sub != "" {
				return "@Video " + sub
			}
		}
		return m
	})
	out = provMentionAudioRe.ReplaceAllStringFunc(out, func(m string) string {
		for _, sub := range provMentionAudioRe.FindStringSubmatch(m) {
			if sub != "" {
				return "@Audio " + sub
			}
		}
		return m
	})
	return out
}

func provMimeOf(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png":
		return "image/png"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".mp4":
		return "video/mp4"
	case ".mov":
		return "video/quicktime"
	case ".webm":
		return "video/webm"
	case ".mp3":
		return "audio/mpeg"
	case ".wav":
		return "audio/wav"
	case ".m4a":
		return "audio/mp4"
	case ".ogg":
		return "audio/ogg"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	default:
		return "application/octet-stream"
	}
}

func provRefLocalPath(a *App, ref map[string]any) string {
	if p := provText(ref["path"]); p != "" {
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	fp := provText(ref["filePath"])
	if fp == "" {
		return ""
	}
	var candidate string
	if strings.HasPrefix(fp, "/media/") {
		candidate = a.storagePath(filepath.FromSlash(strings.TrimPrefix(fp, "/media/")))
	} else if !strings.HasPrefix(fp, "/") && !strings.Contains(fp, ":") {
		candidate = a.storagePath(filepath.FromSlash(fp))
	} else {
		candidate = fp
	}
	if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
		return candidate
	}
	return ""
}

func provRefMime(ref map[string]any, localPath string) string {
	if m := provText(ref["mime"]); m != "" {
		return m
	}
	if mt := provMimeOf(provText(ref["name"])); mt != "application/octet-stream" {
		return mt
	}
	if localPath != "" {
		return provMimeOf(localPath)
	}
	switch provText(ref["mediaType"]) {
	case "video":
		return "video/mp4"
	case "audio":
		return "audio/mpeg"
	default:
		return "image/png"
	}
}

func provRemoteOrPublicURL(a *App, ref map[string]any, allowsLocal bool) string {
	u := strings.TrimSpace(provText(ref["url"]))
	if u == "" {
		u = strings.TrimSpace(provText(ref["remoteUrl"]))
	}
	if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
		lower := strings.ToLower(u)
		if !strings.HasPrefix(lower, "http://127.0.0.1") && !strings.HasPrefix(lower, "http://localhost") && !strings.HasPrefix(lower, "https://localhost") {
			return u
		}
	}
	if allowsLocal {
		base := strings.TrimSpace(a.getSetting("public_base_url", ""))
		if base == "" {
			base = strings.TrimSpace(os.Getenv("PUBLIC_BASE_URL"))
		}
		base = provCleanBase(base)
		if base != "" {
			if fp := provText(ref["filePath"]); fp != "" {
				if !strings.HasPrefix(fp, "/") {
					fp = "/" + fp
				}
				return base + fp
			}
		}
	}
	return ""
}

func provUploadSeedanceFile(ctx context.Context, client *http.Client, base, apiKey string, ref map[string]any, localPath string) (string, error) {
	info, err := os.Stat(localPath)
	if err != nil {
		return "", provErr("找不到参考素材文件："+defaultStr(provText(ref["name"]), "未命名素材"), 400, false)
	}
	if info.Size() > 50*1024*1024 {
		return "", provErr("参考素材「"+filepath.Base(localPath)+"」超过 50MB，Seedance 上传上限为 50MB", 400, false)
	}
	data, err := os.ReadFile(localPath)
	if err != nil {
		return "", provErr("读取参考素材失败："+err.Error(), 400, false)
	}
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	filename := provText(ref["name"])
	if filename == "" || filepath.Ext(filename) == "" {
		filename = filepath.Base(localPath)
	}
	part, err := writer.CreateFormFile("file", filename)
	if err != nil {
		return "", provErr(err.Error(), 500, false)
	}
	if _, err := part.Write(data); err != nil {
		return "", provErr(err.Error(), 500, false)
	}
	_ = writer.Close()
	headers := provAuthHeaders(apiKey)
	status, text, _, err := provRequest(ctx, client, http.MethodPost, base+"/v1/files/upload", headers, buf.Bytes(), writer.FormDataContentType())
	if err != nil {
		return "", provNetError(err, "请求渠道超时，请检查网络或稍后重试", "无法连接 API 渠道")
	}
	payload := provParseJSON(text)
	if status < 200 || status >= 300 {
		return "", provErr("参考素材上传失败："+provErrorFromPayload(payload, text, fmt.Sprintf("HTTP %d", status)), status, status >= 500)
	}
	u := provText(provNested(payload, "url"))
	if u == "" {
		u = provText(provNested(payload, "data", "url"))
	}
	if u == "" {
		return "", provErr("素材上传成功但未返回可用 URL", 502, false)
	}
	return u, nil
}

func provResolveSeedanceRefURL(ctx context.Context, client *http.Client, a *App, base, apiKey string, ref map[string]any) (string, error) {
	if pub := provRemoteOrPublicURL(a, ref, false); pub != "" {
		return pub, nil
	}
	local := provRefLocalPath(a, ref)
	if local == "" {
		return "", provErr("找不到参考素材文件："+defaultStr(provText(ref["name"]), "未命名素材"), 400, false)
	}
	return provUploadSeedanceFile(ctx, client, base, apiKey, ref, local)
}

func provDataURIForRef(a *App, ref map[string]any) (string, error) {
	local := provRefLocalPath(a, ref)
	if local == "" {
		return provText(ref["url"]), nil
	}
	info, err := os.Stat(local)
	if err != nil {
		return "", provErr("找不到参考素材文件："+filepath.Base(local), 400, false)
	}
	if info.Size() > 32*1024*1024 {
		return "", provErr("参考素材「"+filepath.Base(local)+"」超过 32MB，Ark 接口请改用公网 URL", 400, false)
	}
	data, err := os.ReadFile(local)
	if err != nil {
		return "", provErr(err.Error(), 400, false)
	}
	return "data:" + provRefMime(ref, local) + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

func provRefsFromPayload(payload map[string]any) []map[string]any {
	out := []map[string]any{}
	for _, item := range provSlice(payload["references"]) {
		if m := provMap(item); m != nil {
			out = append(out, m)
		}
	}
	return out
}

func provRefKind(ref map[string]any) string {
	kind := provText(ref["mediaType"])
	if kind == "" {
		kind = provText(ref["type"])
	}
	if kind == "video" || kind == "audio" {
		return kind
	}
	return "image"
}

func provSubmitHappyWan(ctx context.Context, client *http.Client, a *App, channel Row, apiKey string, model map[string]any, payload map[string]any) (provVideoSubmit, error) {
	base := provSeedanceRoot(str(channel, "base_url"))
	mode := provText(payload["mode"])
	refs := []map[string]any{}
	if mode != "text" {
		refs = provRefsFromPayload(payload)
	}
	if len(refs) == 0 {
		return provVideoSubmit{}, provErr("HappyWan 参考生视频至少需要上传或选择一个参考素材（图片、视频或音频）", 400, false)
	}
	images := []string{}
	videoURLs := []string{}
	audioURLs := []string{}
	for _, ref := range refs {
		u, err := provResolveSeedanceRefURL(ctx, client, a, base, apiKey, ref)
		if err != nil {
			return provVideoSubmit{}, err
		}
		switch provRefKind(ref) {
		case "video":
			videoURLs = append(videoURLs, u)
		case "audio":
			audioURLs = append(audioURLs, u)
		default:
			images = append(images, u)
		}
	}
	if len(images) > 50 {
		return provVideoSubmit{}, provErr("HappyWan 最多支持 50 张参考图", 400, false)
	}
	if len(videoURLs) > 10 || len(audioURLs) > 10 {
		return provVideoSubmit{}, provErr("HappyWan 最多支持 10 段参考视频与 10 段参考音频", 400, false)
	}
	prompt := provText(payload["prompt"])
	if voice := provText(payload["voice"]); voice != "" {
		prompt += "\n音色参考：" + voice
	}
	opts := provMap(payload["options"])
	generateAudio := true
	if opts != nil {
		if v, ok := opts["generateAudio"].(bool); ok {
			generateAudio = v
		}
	}
	metadata := map[string]any{
		"resolution":          strings.ToLower(defaultStr(provText(payload["resolution"]), "1080P")),
		"ratio":               provNormalizeRatio(provText(payload["ratio"])),
		"generate_audio":      generateAudio,
		"reference_task_type": "reference",
	}
	if len(videoURLs) > 0 {
		metadata["video_url"] = videoURLs
	}
	if len(audioURLs) > 0 {
		metadata["audio_urls"] = audioURLs
	}
	body := map[string]any{
		"model":    provText(model["id"]),
		"prompt":   prompt,
		"seconds":  fmt.Sprintf("%d", provInt(payload["duration"], 5)),
		"metadata": metadata,
	}
	if len(images) > 0 {
		body["images"] = images
	}
	headers := provAuthHeaders(apiKey)
	if gid := provText(payload["__generationId"]); gid != "" {
		headers["Idempotency-Key"] = gid
	}
	data, err := provRequestJSON(ctx, client, http.MethodPost, base+"/v1/video/generations", headers, body, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provVideoSubmit{}, err
	}
	taskID := provText(provNested(data, "task_id"))
	if taskID == "" {
		taskID = provText(provNested(data, "id"))
	}
	if taskID == "" {
		taskID = provText(provNested(data, "data", "task_id"))
	}
	if taskID == "" {
		taskID = provText(provNested(data, "data", "id"))
	}
	if taskID == "" {
		return provVideoSubmit{}, provErr(provErrorFromPayload(data, nil, "HappyWan 渠道未返回任务 ID"), 502, false)
	}
	return provVideoSubmit{ProviderTaskID: taskID, Status: "processing", Raw: data, Log: fmt.Sprintf("已提交到 HappyWan 参考生视频，模型 %s，任务 %s", provText(model["id"]), taskID)}, nil
}

// provIsMuseVideo matches the original Muse Video model exactly; prefix matching
// would misroute Muse Video 2 (a different contract) into the v1 builder.
func provIsMuseVideo(modelID string) bool {
	return strings.EqualFold(strings.TrimSpace(modelID), "zhenzhen-video-muse")
}

// provIsMuseVideo2 matches Muse Video 2 exactly.
func provIsMuseVideo2(modelID string) bool {
	return strings.EqualFold(strings.TrimSpace(modelID), "zhenzhen-video-muse2")
}

var (
	provMuseVideoV1Ratios = map[string]bool{"1:1": true, "16:9": true, "9:16": true, "4:3": true, "3:4": true, "3:2": true, "2:3": true}
	provMuseVideoV2Ratios = map[string]bool{"1:1": true, "16:9": true, "9:16": true, "4:3": true, "3:4": true, "3:2": true, "2:3": true, "21:9": true}
)

// provMuseSize maps the app ratio onto the provider's `size` field (auto or a
// whitelisted ratio). Unsupported values degrade to auto instead of being sent
// verbatim and rejected upstream.
func provMuseSize(ratio string, allowed map[string]bool) string {
	normalized := provNormalizeRatio(strings.TrimSpace(ratio))
	if normalized == "adaptive" || !allowed[normalized] {
		return "auto"
	}
	return normalized
}

// provSubmittedTaskID extracts a task id from the common provider response shapes.
func provSubmittedTaskID(data any) string {
	for _, cand := range []any{
		provNested(data, "id"), provNested(data, "task_id"),
		provNested(data, "data", "id"), provNested(data, "data", "task_id"),
	} {
		if id := provText(cand); id != "" {
			return id
		}
	}
	return ""
}

func provSubmittedQueued(data any) bool {
	return strings.EqualFold(provText(provNested(data, "status")), "queued") ||
		strings.EqualFold(provText(provNested(data, "data", "status")), "queued")
}

// provSubmitMuseVideo submits a Muse Video task to the legacy /v1/video/generations route.
// Muse Video accepts only a prompt plus up to 9 ordered reference images (no video/audio, no first/last frame).
func provSubmitMuseVideo(ctx context.Context, client *http.Client, a *App, base, apiKey, modelID string, payload map[string]any) (provVideoSubmit, error) {
	mode := provText(payload["mode"])
	if mode == "first_last" {
		return provVideoSubmit{}, provErr("Muse Video 不支持首尾帧模式，请改用文生视频或多模态参考", 400, false)
	}
	prompt := provText(payload["prompt"])
	if strings.TrimSpace(prompt) == "" {
		return provVideoSubmit{}, provErr("Muse Video 提示词不能为空", 400, false)
	}
	refs := []map[string]any{}
	if mode != "text" {
		refs = provRefsFromPayload(payload)
	}
	if len(refs) > 9 {
		return provVideoSubmit{}, provErr("Muse Video 最多支持 9 张参考图", 400, false)
	}
	for _, ref := range refs {
		if provRefKind(ref) != "image" {
			return provVideoSubmit{}, provErr("Muse Video 仅支持图片参考，不支持参考视频或音频", 400, false)
		}
	}
	images := make([]string, 0, len(refs))
	for _, ref := range refs {
		u, err := provResolveSeedanceRefURL(ctx, client, a, base, apiKey, ref)
		if err != nil {
			return provVideoSubmit{}, err
		}
		images = append(images, u)
	}
	duration := provInt(payload["duration"], 10)
	if duration < 2 {
		duration = 2
	}
	if duration > 10 {
		duration = 10
	}
	body := map[string]any{
		"model": modelID, "prompt": prompt,
		"size": provMuseSize(provText(payload["ratio"]), provMuseVideoV1Ratios), "duration": duration, "resolution": "720p", "audio": true,
	}
	if len(images) > 0 {
		body["images"] = images
	}
	headers := provAuthHeaders(apiKey)
	if gid := provText(payload["__generationId"]); gid != "" {
		headers["Idempotency-Key"] = gid
	}
	data, err := provRequestJSON(ctx, client, http.MethodPost, base+"/v1/video/generations", headers, body, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provVideoSubmit{}, err
	}
	taskID := provSubmittedTaskID(data)
	if taskID == "" {
		return provVideoSubmit{}, provErr(provErrorFromPayload(data, nil, "Muse Video 渠道未返回任务 ID"), 502, false)
	}
	status := "processing"
	if provSubmittedQueued(data) {
		status = "queued"
	}
	return provVideoSubmit{ProviderTaskID: taskID, Status: status, Raw: data, Log: fmt.Sprintf("已提交到 Muse Video，模型 %s，任务 %s", modelID, taskID)}, nil
}

// provSubmitMuseVideo2 submits a Muse Video 2 task to POST /v1/video/generations.
// Contract: required prompt, 0–10 ordered reference images only (no video/audio),
// duration 4–30s (default 10), 720p with audio, 1:1/16:9/9:16/4:3/3:4/3:2/2:3/21:9
// or auto, and generation_type=reference for omni-reference requests. First/last
// frame control is not supported by this model.
func provSubmitMuseVideo2(ctx context.Context, client *http.Client, a *App, base, apiKey, modelID string, payload map[string]any) (provVideoSubmit, error) {
	mode := provText(payload["mode"])
	if mode == "first_last" {
		return provVideoSubmit{}, provErr("Muse Video 2 不支持首尾帧模式，请改用文生视频或多模态参考", 400, false)
	}
	prompt := provText(payload["prompt"])
	if strings.TrimSpace(prompt) == "" {
		return provVideoSubmit{}, provErr("Muse Video 2 提示词不能为空", 400, false)
	}
	refs := []map[string]any{}
	if mode != "text" {
		refs = provRefsFromPayload(payload)
	}
	if len(refs) > 10 {
		return provVideoSubmit{}, provErr("Muse Video 2 最多支持 10 张参考图", 400, false)
	}
	for _, ref := range refs {
		if provRefKind(ref) != "image" {
			return provVideoSubmit{}, provErr("Muse Video 2 仅支持图片参考，不支持参考视频或音频", 400, false)
		}
	}
	images := make([]string, 0, len(refs))
	for _, ref := range refs {
		u, err := provResolveSeedanceRefURL(ctx, client, a, base, apiKey, ref)
		if err != nil {
			return provVideoSubmit{}, err
		}
		images = append(images, u)
	}
	duration := provInt(payload["duration"], 10)
	if duration < 4 {
		duration = 4
	}
	if duration > 30 {
		duration = 30
	}
	body := map[string]any{
		"model": modelID, "prompt": prompt,
		"size": provMuseSize(provText(payload["ratio"]), provMuseVideoV2Ratios), "duration": duration,
		"resolution": "720p", "n": 1, "audio": true,
	}
	if len(images) > 0 {
		body["images"] = images
		if mode != "text" {
			body["generation_type"] = "reference"
		}
	}
	headers := provAuthHeaders(apiKey)
	if gid := provText(payload["__generationId"]); gid != "" {
		headers["Idempotency-Key"] = gid
	}
	data, err := provRequestJSON(ctx, client, http.MethodPost, base+"/v1/video/generations", headers, body, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provVideoSubmit{}, err
	}
	taskID := provSubmittedTaskID(data)
	if taskID == "" {
		return provVideoSubmit{}, provErr(provErrorFromPayload(data, nil, "Muse Video 2 渠道未返回任务 ID"), 502, false)
	}
	status := "processing"
	if provSubmittedQueued(data) {
		status = "queued"
	}
	return provVideoSubmit{ProviderTaskID: taskID, Status: status, Raw: data, Log: fmt.Sprintf("已提交到 Muse Video 2，模型 %s，任务 %s", modelID, taskID)}, nil
}

func provSubmitSeedance(ctx context.Context, client *http.Client, a *App, channel Row, apiKey string, model map[string]any, payload map[string]any) (provVideoSubmit, error) {
	base := provSeedanceRoot(str(channel, "base_url"))
	if base == "" {
		return provVideoSubmit{}, provErr("渠道未配置 Base URL", 400, false)
	}
	if strings.HasPrefix(strings.ToLower(provText(model["id"])), "happywan-") {
		return provSubmitHappyWan(ctx, client, a, channel, apiKey, model, payload)
	}
	mode := provText(payload["mode"])
	modelID := provResolveModelID(model, mode)
	lowerModelID := strings.ToLower(modelID)
	if provIsMuseVideo(modelID) {
		return provSubmitMuseVideo(ctx, client, a, base, apiKey, modelID, payload)
	}
	if provIsMuseVideo2(modelID) {
		return provSubmitMuseVideo2(ctx, client, a, base, apiKey, modelID, payload)
	}
	refs := []map[string]any{}
	if mode != "text" {
		refs = provRefsFromPayload(payload)
	}
	prompt := provText(payload["prompt"])
	if voice := provText(payload["voice"]); voice != "" {
		prompt += "\n音色参考：" + voice
	}
	if mode == "omniref" {
		prompt = provAdaptSeedanceMentions(prompt)
	}
	ratio := provNormalizeRatio(provText(payload["ratio"]))
	if mode == "first_last" {
		ratio = "adaptive"
	}
	opts := provMap(payload["options"])
	generateAudio := true
	if opts != nil {
		if v, ok := opts["generateAudio"].(bool); ok {
			generateAudio = v
		}
	}
	body := map[string]any{
		"model":   modelID,
		"prompt":  prompt,
		"seconds": fmt.Sprintf("%d", provInt(payload["duration"], 5)),
		"metadata": map[string]any{
			"resolution":     strings.ToLower(defaultStr(provText(payload["resolution"]), "720P")),
			"ratio":          ratio,
			"generate_audio": generateAudio,
		},
	}
	if mode == "first_last" {
		images := []string{}
		for _, ref := range refs {
			if len(images) >= 2 {
				break
			}
			if mt := provText(ref["mediaType"]); mt != "" && mt != "image" {
				continue
			}
			u, err := provResolveSeedanceRefURL(ctx, client, a, base, apiKey, ref)
			if err != nil {
				return provVideoSubmit{}, err
			}
			images = append(images, u)
		}
		if len(images) == 0 {
			return provVideoSubmit{}, provErr("首尾帧模式至少需要一张首帧图片", 400, false)
		}
		body["images"] = images
	} else if mode == "omniref" {
		if len(refs) == 0 {
			return provVideoSubmit{}, provErr("全能参考模式至少需要上传一个参考素材", 400, false)
		}
		content := []map[string]any{}
		for _, ref := range refs {
			u, err := provResolveSeedanceRefURL(ctx, client, a, base, apiKey, ref)
			if err != nil {
				return provVideoSubmit{}, err
			}
			kind := "image_url"
			switch provRefKind(ref) {
			case "video":
				kind = "video_url"
			case "audio":
				kind = "audio_url"
			}
			content = append(content, map[string]any{"type": kind, kind: map[string]any{"url": u}})
		}
		provMap(body["metadata"])["content"] = content
	}
	headers := provAuthHeaders(apiKey)
	if gid := provText(payload["__generationId"]); gid != "" {
		headers["Idempotency-Key"] = gid
	}
	// Seedance 2.6 multi-modal models are served by the legacy /v1/video/generations route;
	// discount multi models and older Seedance models keep /v1/videos.
	endpoint := base + "/v1/videos"
	if strings.HasPrefix(lowerModelID, "seedance-2.6-") {
		endpoint = base + "/v1/video/generations"
	}
	data, err := provRequestJSON(ctx, client, http.MethodPost, endpoint, headers, body, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provVideoSubmit{}, err
	}
	taskID := provSubmittedTaskID(data)
	if taskID == "" {
		return provVideoSubmit{}, provErr(provErrorFromPayload(data, nil, "渠道未返回任务 ID"), 502, false)
	}
	status := "processing"
	if provSubmittedQueued(data) {
		status = "queued"
	}
	return provVideoSubmit{ProviderTaskID: taskID, Status: status, Raw: data, Log: fmt.Sprintf("已提交到 Seedance 渠道，模型 %s，任务 %s", provText(body["model"]), taskID)}, nil
}

func provSeedanceVideoURL(data any) string {
	candidates := []any{
		provNested(data, "metadata", "url"),
		provNested(data, "metadata", "video_url"),
		provNested(data, "data", "result_url"),
		provNested(data, "data", "data", "content", "video_url"),
		provNested(data, "data", "content", "video_url"),
		provNested(data, "video_url"),
		provNested(data, "url"),
	}
	for _, c := range candidates {
		if s := provText(c); s != "" {
			return s
		}
	}
	return ""
}

func provPollSeedance(ctx context.Context, client *http.Client, channel Row, apiKey, taskID, modelID string) (provVideoPoll, error) {
	base := provSeedanceRoot(str(channel, "base_url"))
	headers := provAuthHeaders(apiKey)
	lowerModel := strings.ToLower(modelID)
	preferLegacy := strings.HasPrefix(lowerModel, "seedance-2.6-") || provIsMuseVideo(modelID) || provIsMuseVideo2(modelID)
	newTarget := base + "/v1/videos/" + url.PathEscape(taskID)
	legacyTarget := base + "/v1/video/generations/" + url.PathEscape(taskID)
	target := newTarget
	if preferLegacy {
		target = legacyTarget
	}
	status, text, _, err := provRequest(ctx, client, http.MethodGet, target, headers, nil, "")
	if err != nil {
		return provVideoPoll{}, provNetError(err, "请求渠道超时，请检查网络或稍后重试", "无法连接 API 渠道")
	}
	legacy := preferLegacy
	if status == 404 {
		if preferLegacy {
			legacy = false
			target = newTarget
		} else {
			legacy = true
			target = legacyTarget
		}
		status, text, _, err = provRequest(ctx, client, http.MethodGet, target, headers, nil, "")
		if err != nil {
			return provVideoPoll{}, provNetError(err, "请求渠道超时，请检查网络或稍后重试", "无法连接 API 渠道")
		}
	}
	data := provParseJSON(text)
	if status < 200 || status >= 300 {
		return provVideoPoll{}, provErr(provErrorFromPayload(data, text, fmt.Sprintf("HTTP %d", status)), status, status == 429 || status >= 500)
	}
	if data == nil {
		return provVideoPoll{}, provErr("渠道返回了非 JSON 响应，请检查 Base URL 是否正确", 502, false)
	}
	wrappedData := provMap(provNested(data, "data"))
	if legacy || (wrappedData != nil && provText(wrappedData["status"]) != "") {
		wrapped := provMap(data)
		if wrappedData != nil && provText(wrappedData["status"]) != "" {
			wrapped = wrappedData
		}
		nested := provMap(wrapped["data"])
		rawStatus := strings.ToUpper(provText(wrapped["status"]))
		if rawStatus == "" && nested != nil {
			rawStatus = strings.ToUpper(provText(nested["status"]))
		}
		if rawStatus == "" {
			rawStatus = strings.ToUpper(provText(provNested(data, "status")))
		}
		videoURL := provText(wrapped["result_url"])
		if videoURL == "" && nested != nil {
			videoURL = provText(provNested(nested, "content", "video_url"))
			if videoURL == "" {
				if arr := provSlice(provNested(nested, "content", "video_urls")); len(arr) > 0 {
					videoURL = provText(arr[0])
				}
			}
			if videoURL == "" {
				videoURL = provText(nested["result_url"])
			}
		}
		if videoURL == "" {
			videoURL = provText(wrapped["video_url"])
		}
		if videoURL == "" {
			videoURL = provText(provNested(data, "result_url"))
		}
		if videoURL == "" {
			videoURL = provText(provNested(data, "video_url"))
		}
		if videoURL == "" {
			videoURL = provSeedanceVideoURL(data)
		}
		amountAny := provNested(wrapped, "usage", "amount")
		if amountAny == nil && nested != nil {
			amountAny = provNested(nested, "usage", "amount")
		}
		if amountAny == nil {
			amountAny = provNested(data, "usage", "amount")
		}
		actual, hasActual := provNum(amountAny)
		switch rawStatus {
		case "SUCCESS", "SUCCEEDED", "COMPLETED":
			if strings.TrimSpace(videoURL) == "" {
				msg := "渠道显示任务已完成，但未返回可下载的视频地址"
				return provVideoPoll{Status: "failed", Progress: 100, Error: msg, Raw: data, Log: "渠道返回异常：" + msg}, nil
			}
			return provVideoPoll{Status: "succeeded", Progress: 100, VideoURL: videoURL, ActualCost: &actual, HasActual: hasActual, Raw: data, Log: "渠道返回生成完成"}, nil
		case "FAILURE", "FAILED", "ERROR", "CANCELLED", "CANCELED", "EXPIRED":
			msg := provText(wrapped["fail_reason"])
			if msg == "" && nested != nil {
				msg = provText(nested["fail_reason"])
			}
			if msg == "" {
				msg = provText(provNested(wrapped, "error", "message"))
			}
			if msg == "" {
				msg = provText(wrapped["message"])
			}
			if msg == "" {
				msg = provText(provNested(data, "message"))
			}
			if msg == "" {
				msg = "视频生成失败"
			}
			return provVideoPoll{Status: "failed", Progress: 100, Error: msg, Raw: data, Log: "渠道返回失败：" + msg}, nil
		}
		progress := 0
		hasProgress := false
		for _, cand := range []any{wrapped["progress"], provNested(nested, "progress")} {
			if cand != nil {
				if f, ok := provNum(cand); ok {
					progress = int(f)
					hasProgress = true
					break
				}
			}
		}
		queued := rawStatus == "NOT_START" || rawStatus == "SUBMITTED" || rawStatus == "QUEUED" || rawStatus == "PENDING"
		if hasProgress {
			if progress < 5 {
				progress = 5
			}
			if progress > 95 {
				progress = 95
			}
		} else if queued {
			progress = 8
		} else {
			progress = 44
		}
		stage := fmt.Sprintf("模型生成中 %d%%", progress)
		if queued {
			stage = "渠道排队中"
		}
		st := "processing"
		if queued {
			st = "queued"
		}
		return provVideoPoll{Status: st, Progress: progress, Raw: data, Stage: stage}, nil
	}
	rawStatus := strings.ToLower(provText(provNested(data, "status")))
	if rawStatus == "" {
		rawStatus = strings.ToLower(provText(provNested(data, "data", "status")))
	}
	switch rawStatus {
	case "completed", "succeeded", "success":
		videoURL := provSeedanceVideoURL(data)
		if strings.TrimSpace(videoURL) == "" {
			msg := "渠道显示任务已完成，但未返回可下载的视频地址"
			return provVideoPoll{Status: "failed", Progress: 100, Error: msg, Raw: data, Log: "Seedance 渠道返回异常：" + msg}, nil
		}
		actual, hasActual := provNum(provNested(data, "usage", "amount"))
		return provVideoPoll{Status: "succeeded", Progress: 100, VideoURL: videoURL, ActualCost: &actual, HasActual: hasActual, Raw: data, Log: "Seedance 渠道返回生成完成"}, nil
	case "failed", "cancelled", "canceled", "expired":
		fallback := "视频生成失败"
		if rawStatus == "expired" {
			fallback = "任务已过期"
		}
		msg := provErrorFromPayload(data, nil, fallback)
		return provVideoPoll{Status: "failed", Progress: 100, Error: msg, Raw: data, Log: "Seedance 渠道返回失败：" + provErrorFromPayload(data, nil, rawStatus)}, nil
	}
	progress := 42
	if rawStatus == "queued" {
		progress = 8
	}
	if v, ok := provNum(provNested(data, "progress")); ok {
		progress = int(math.Round(v))
	}
	if progress < 5 {
		progress = 5
	}
	if progress > 95 {
		progress = 95
	}
	stage := fmt.Sprintf("模型生成中 %d%%", progress)
	st := "processing"
	if rawStatus == "queued" {
		st = "queued"
		stage = "渠道排队中"
	}
	return provVideoPoll{Status: st, Progress: progress, Raw: data, Stage: stage}, nil
}

func provSubmitArk(ctx context.Context, client *http.Client, a *App, channel Row, apiKey string, model map[string]any, payload map[string]any) (provVideoSubmit, error) {
	if provCleanBase(str(channel, "base_url")) == "" {
		return provVideoSubmit{}, provErr("渠道未配置 Base URL", 400, false)
	}
	root := provArkRoot(str(channel, "base_url"))
	prompt := provText(payload["prompt"])
	if voice := provText(payload["voice"]); voice != "" {
		prompt += "\n音色参考：" + voice
	}
	content := []map[string]any{}
	if prompt != "" {
		content = append(content, map[string]any{"type": "text", "text": prompt})
	}
	mode := provText(payload["mode"])
	refs := []map[string]any{}
	if mode != "text" {
		refs = provRefsFromPayload(payload)
	}
	for _, ref := range refs {
		kind := "image_url"
		switch provRefKind(ref) {
		case "video":
			kind = "video_url"
		case "audio":
			kind = "audio_url"
		}
		var refURL string
		if kind == "video_url" {
			refURL = provRemoteOrPublicURL(a, ref, true)
			if refURL == "" {
				return provVideoSubmit{}, provErr("Ark 参考视频需要公网 URL，请先在系统设置中配置 PUBLIC_BASE_URL", 400, false)
			}
		} else {
			refURL = provRemoteOrPublicURL(a, ref, false)
			if refURL == "" {
				var err error
				refURL, err = provDataURIForRef(a, ref)
				if err != nil {
					return provVideoSubmit{}, err
				}
			}
		}
		role := "reference_image"
		if kind == "video_url" {
			role = "reference_video"
		} else if kind == "audio_url" {
			role = "reference_audio"
		}
		if mode == "first_last" && kind == "image_url" {
			if provText(ref["slot"]) == "last" {
				role = "last_frame"
			} else {
				role = "first_frame"
			}
		}
		content = append(content, map[string]any{"type": kind, "role": role, kind: map[string]any{"url": refURL}})
	}
	opts := provMap(payload["options"])
	generateAudio := true
	if opts != nil {
		if v, ok := opts["generateAudio"].(bool); ok {
			generateAudio = v
		}
	}
	body := map[string]any{
		"model":          provResolveModelID(model, mode),
		"content":        content,
		"resolution":     strings.ToLower(defaultStr(provText(payload["resolution"]), "720P")),
		"ratio":          provNormalizeRatio(provText(payload["ratio"])),
		"duration":       provInt(payload["duration"], 5),
		"generate_audio": generateAudio,
		"watermark":      false,
	}
	data, err := provRequestJSON(ctx, client, http.MethodPost, root+"/contents/generations/tasks", provAuthHeaders(apiKey), body, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provVideoSubmit{}, err
	}
	taskID := provText(provNested(data, "id"))
	if taskID == "" {
		taskID = provText(provNested(data, "task_id"))
	}
	if taskID == "" {
		taskID = provText(provNested(data, "data", "id"))
	}
	if taskID == "" {
		return provVideoSubmit{}, provErr(provErrorFromPayload(data, nil, "渠道未返回任务 ID"), 502, false)
	}
	return provVideoSubmit{ProviderTaskID: taskID, Status: "processing", Raw: data, Log: "已提交到 Ark 兼容渠道，任务 " + taskID}, nil
}

func provPollArk(ctx context.Context, client *http.Client, channel Row, apiKey, taskID string) (provVideoPoll, error) {
	root := provArkRoot(str(channel, "base_url"))
	target := root + "/contents/generations/tasks/" + url.PathEscape(taskID)
	data, err := provRequestJSON(ctx, client, http.MethodGet, target, provAuthHeaders(apiKey), nil, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provVideoPoll{}, err
	}
	rawStatus := strings.ToLower(provText(provNested(data, "status")))
	switch rawStatus {
	case "succeeded", "success", "completed":
		videoURL := provText(provNested(data, "content", "video_url"))
		if videoURL == "" {
			videoURL = provText(provNested(data, "content", "url"))
		}
		amount := provNested(data, "usage", "amount")
		if amount == nil {
			amount = provNested(data, "usage", "total_cost")
		}
		actual, hasActual := provNum(amount)
		return provVideoPoll{Status: "succeeded", Progress: 100, VideoURL: videoURL, ActualCost: &actual, HasActual: hasActual, Raw: data, Log: "Ark 兼容渠道返回生成完成"}, nil
	case "failed", "cancelled", "canceled", "expired":
		msg := provText(provNested(data, "error", "message"))
		if msg == "" {
			msg = provText(provNested(data, "error", "code"))
		}
		if msg == "" {
			msg = "任务状态：" + rawStatus
		}
		return provVideoPoll{Status: "failed", Progress: 100, Error: msg, Raw: data, Log: "Ark 兼容渠道返回失败：" + msg}, nil
	}
	if rawStatus == "queued" {
		return provVideoPoll{Status: "queued", Progress: 10, Raw: data, Stage: "渠道排队中"}, nil
	}
	return provVideoPoll{Status: "processing", Progress: 46, Raw: data, Stage: "模型生成中"}, nil
}

func provPixelsFor(resolution, ratio string) string {
	base := 720
	switch strings.ToUpper(resolution) {
	case "480P":
		base = 480
	case "720P":
		base = 720
	case "1080P":
		base = 1080
	case "2K":
		base = 1440
	case "4K":
		base = 2160
	}
	even := func(n float64) int { return int(math.Max(2, math.Round(n/2)*2)) }
	if ratio == "" || ratio == "自适应" || ratio == "adaptive" || ratio == "auto" {
		return ""
	}
	if ratio == "1:1" {
		return fmt.Sprintf("%dx%d", base, base)
	}
	parts := strings.Split(ratio, ":")
	if len(parts) != 2 {
		return fmt.Sprintf("%dx%d", base, base)
	}
	var a, b float64
	if _, err := fmt.Sscanf(parts[0], "%g", &a); err != nil {
		return fmt.Sprintf("%dx%d", base, base)
	}
	if _, err := fmt.Sscanf(parts[1], "%g", &b); err != nil {
		return fmt.Sprintf("%dx%d", base, base)
	}
	if a <= 0 || b <= 0 || a == b {
		return fmt.Sprintf("%dx%d", base, base)
	}
	if a > b {
		return fmt.Sprintf("%dx%d", even(float64(base)*a/b), base)
	}
	return fmt.Sprintf("%dx%d", base, even(float64(base)*b/a))
}

func provSubmitOpenAI(ctx context.Context, client *http.Client, a *App, channel Row, apiKey string, model map[string]any, payload map[string]any) (provVideoSubmit, error) {
	if provCleanBase(str(channel, "base_url")) == "" {
		return provVideoSubmit{}, provErr("渠道未配置 Base URL", 400, false)
	}
	root := provOpenAIRoot(str(channel, "base_url"))
	mode := provText(payload["mode"])
	prompt := provText(payload["prompt"])
	if voice := provText(payload["voice"]); voice != "" {
		prompt += "\n音色参考：" + voice
	}
	opts := provMap(payload["options"])
	generateAudio := true
	if opts != nil {
		if v, ok := opts["generateAudio"].(bool); ok {
			generateAudio = v
		}
	}
	body := map[string]any{
		"model":   provResolveModelID(model, mode),
		"prompt":  prompt,
		"seconds": fmt.Sprintf("%d", provInt(payload["duration"], 5)),
		"metadata": map[string]any{
			"resolution":     strings.ToLower(defaultStr(provText(payload["resolution"]), "720P")),
			"ratio":          provNormalizeRatio(provText(payload["ratio"])),
			"generate_audio": generateAudio,
		},
	}
	if size := provPixelsFor(provText(payload["resolution"]), provText(payload["ratio"])); size != "" {
		body["size"] = size
	}
	images := []string{}
	if mode != "text" {
		for _, ref := range provRefsFromPayload(payload) {
			if u := provRemoteOrPublicURL(a, ref, true); u != "" {
				images = append(images, u)
			}
		}
	}
	if len(images) > 0 {
		body["images"] = images
	}
	headers := provAuthHeaders(apiKey)
	if gid := provText(payload["__generationId"]); gid != "" {
		headers["Idempotency-Key"] = gid
	}
	data, err := provRequestJSON(ctx, client, http.MethodPost, root+"/videos", headers, body, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provVideoSubmit{}, err
	}
	taskID := provText(provNested(data, "id"))
	if taskID == "" {
		taskID = provText(provNested(data, "task_id"))
	}
	if taskID == "" {
		taskID = provText(provNested(data, "data", "id"))
	}
	if taskID == "" {
		return provVideoSubmit{}, provErr(provErrorFromPayload(data, nil, "渠道未返回任务 ID"), 502, false)
	}
	return provVideoSubmit{ProviderTaskID: taskID, Status: "processing", Raw: data, Log: "已提交到 OpenAI 兼容渠道，任务 " + taskID}, nil
}

func provPollOpenAI(ctx context.Context, client *http.Client, channel Row, apiKey, taskID string) (provVideoPoll, error) {
	root := provOpenAIRoot(str(channel, "base_url"))
	target := root + "/videos/" + url.PathEscape(taskID)
	data, err := provRequestJSON(ctx, client, http.MethodGet, target, provAuthHeaders(apiKey), nil, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provVideoPoll{}, err
	}
	rawStatus := strings.ToLower(provText(provNested(data, "status")))
	switch rawStatus {
	case "completed", "succeeded", "success", "done":
		videoURL := provText(provNested(data, "url"))
		if videoURL == "" {
			videoURL = provText(provNested(data, "video_url"))
		}
		if videoURL == "" {
			videoURL = provText(provNested(data, "metadata", "url"))
		}
		if videoURL == "" {
			videoURL = provText(provNested(data, "metadata", "video_url"))
		}
		if videoURL == "" {
			videoURL = provText(provNested(data, "output", "url"))
		}
		amount := provNested(data, "usage", "amount")
		if amount == nil {
			amount = provNested(data, "usage", "cost")
		}
		actual, hasActual := provNum(amount)
		return provVideoPoll{Status: "succeeded", Progress: 100, VideoURL: videoURL, ActualCost: &actual, HasActual: hasActual, Raw: data, Log: "OpenAI 兼容渠道返回生成完成"}, nil
	case "failed", "cancelled", "canceled", "expired", "error":
		msg := provErrorFromPayload(data, nil, "任务状态："+rawStatus)
		return provVideoPoll{Status: "failed", Progress: 100, Error: msg, Raw: data, Log: "OpenAI 兼容渠道返回失败：" + provErrorFromPayload(data, nil, rawStatus)}, nil
	}
	progress := 44
	if rawStatus == "queued" {
		progress = 8
	}
	if f, ok := provNum(provNested(data, "progress")); ok {
		progress = int(math.Round(f))
	}
	if progress < 5 {
		progress = 5
	}
	if progress > 95 {
		progress = 95
	}
	stage := fmt.Sprintf("模型生成中 %d%%", progress)
	st := "processing"
	if rawStatus == "queued" {
		st = "queued"
		stage = "渠道排队中"
	}
	return provVideoPoll{Status: st, Progress: progress, Raw: data, Stage: stage}, nil
}

func provSubmitVideo(ctx context.Context, a *App, channel Row, apiKey string, model map[string]any, payload map[string]any) (provVideoSubmit, error) {
	client := provClient(provProxyFor(a, channel), 120*time.Second)
	switch str(channel, "provider") {
	case "seedance":
		return provSubmitSeedance(ctx, client, a, channel, apiKey, model, payload)
	case "ark":
		return provSubmitArk(ctx, client, a, channel, apiKey, model, payload)
	case "openai_video":
		return provSubmitOpenAI(ctx, client, a, channel, apiKey, model, payload)
	default:
		return provVideoSubmit{}, provErr("不支持的渠道协议："+str(channel, "provider"), 400, false)
	}
}

func provPollVideo(ctx context.Context, a *App, channel Row, apiKey, taskID, modelID string) (provVideoPoll, error) {
	client := provClient(provProxyFor(a, channel), 90*time.Second)
	switch str(channel, "provider") {
	case "seedance":
		return provPollSeedance(ctx, client, channel, apiKey, taskID, modelID)
	case "ark":
		return provPollArk(ctx, client, channel, apiKey, taskID)
	case "openai_video":
		return provPollOpenAI(ctx, client, channel, apiKey, taskID)
	default:
		return provVideoPoll{}, provErr("不支持的渠道协议："+str(channel, "provider"), 400, false)
	}
}

func provDownloadRemote(ctx context.Context, a *App, channel Row, apiKey, target string) ([]byte, string, error) {
	if err := provDownloadTargetAllowed(channel, target); err != nil {
		return nil, "", provErr(err.Error(), 400, false)
	}
	client := provClient(provProxyFor(a, channel), 300*time.Second)
	headers := map[string]string{"User-Agent": provVideoUA}
	if apiKey != "" && str(channel, "provider") == "openai_video" {
		headers["Authorization"] = "Bearer " + apiKey
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, "", provErr(err.Error(), 400, false)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, "", provNetError(err, "下载成片超时", "下载成片失败")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		text, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, "", provErr(fmt.Sprintf("下载成片失败（HTTP %d）：%s", resp.StatusCode, provCollapse(string(text))), resp.StatusCode, resp.StatusCode >= 500)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, (1<<30)+1))
	if err != nil {
		return nil, "", provNetError(err, "下载成片超时", "下载成片失败")
	}
	if len(data) > 1<<30 {
		return nil, "", provErr("下载成片超过 1 GiB 上限", 413, false)
	}
	return data, resp.Header.Get("Content-Type"), nil
}

// provDownloadToFile streams a remote media payload to dest through a temp
// file + rename, enforcing the same 1 GiB limit and error mapping as
// provDownloadRemote without holding the whole file in memory.
func provDownloadToFile(ctx context.Context, a *App, channel Row, apiKey, target, dest string) (int64, error) {
	if err := provDownloadTargetAllowed(channel, target); err != nil {
		return 0, provErr(err.Error(), 400, false)
	}
	client := provClient(provProxyFor(a, channel), 300*time.Second)
	headers := map[string]string{"User-Agent": provVideoUA}
	if apiKey != "" && str(channel, "provider") == "openai_video" {
		headers["Authorization"] = "Bearer " + apiKey
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return 0, provErr(err.Error(), 400, false)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, provNetError(err, "下载成片超时", "下载成片失败")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		text, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return 0, provErr(fmt.Sprintf("下载成片失败（HTTP %d）：%s", resp.StatusCode, provCollapse(string(text))), resp.StatusCode, resp.StatusCode >= 500)
	}
	tmp, err := os.CreateTemp(filepath.Dir(dest), ".download-*.part")
	if err != nil {
		return 0, err
	}
	tmpName := tmp.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tmpName)
		}
	}()
	written, copyErr := io.Copy(tmp, io.LimitReader(resp.Body, (1<<30)+1))
	closeErr := tmp.Close()
	if copyErr != nil {
		return 0, provNetError(copyErr, "下载成片超时", "下载成片失败")
	}
	if closeErr != nil {
		return 0, closeErr
	}
	if written > 1<<30 {
		return 0, provErr("下载成片超过 1 GiB 上限", 413, false)
	}
	if err := os.Rename(tmpName, dest); err != nil {
		return 0, err
	}
	committed = true
	return written, nil
}

// ---------- image providers ----------

type provImagePoll struct {
	Status     string
	Progress   int
	ImageURL   string
	Error      string
	Log        string
	Stage      string
	ActualCost *float64
	HasActual  bool
}

func provSeedreamDimensions(resolution, ratio string) (int, int) {
	area := 1310720.0
	switch strings.ToUpper(resolution) {
	case "1.5K":
		area = 2359296
	case "2K":
		area = 4194304
	}
	a, b := 1.0, 1.0
	switch ratio {
	case "4:3":
		a, b = 4, 3
	case "3:4":
		a, b = 3, 4
	case "16:9":
		a, b = 16, 9
	case "9:16":
		a, b = 9, 16
	case "3:2":
		a, b = 3, 2
	case "2:3":
		a, b = 2, 3
	case "21:9":
		a, b = 21, 9
	}
	round8 := func(n float64) int {
		v := int(math.Round(n/8) * 8)
		if v < 240 {
			v = 240
		}
		if v > 11520 {
			v = 11520
		}
		return v
	}
	return round8(math.Sqrt(area * a / b)), round8(math.Sqrt(area * b / a))
}

func provBuildImageRequest(model map[string]any, payload map[string]any, imageURLs []string) (map[string]any, error) {
	modelID := provText(model["id"])
	res := strings.ToUpper(defaultStr(provText(payload["resolution"]), "1K"))
	ratio := defaultStr(provText(payload["ratio"]), "1:1")
	format := strings.ToLower(defaultStr(provText(payload["outputFormat"]), "png"))
	prompt := strings.TrimSpace(provText(payload["prompt"]))
	body := map[string]any{"model": modelID, "prompt": prompt}
	lowerID := strings.ToLower(modelID)
	transparent := false
	if v, ok := payload["transparent"].(bool); ok {
		transparent = v
	}
	switch {
	case strings.Contains(lowerID, "seedream"):
		isI2I := strings.Contains(lowerID, "-i2i")
		if isI2I {
			if len(imageURLs) == 0 {
				return nil, provErr("Seedream 图生图至少需要一张参考图", 400, false)
			}
			if len(imageURLs) > 10 {
				return nil, provErr("Seedream 图生图最多支持 10 张参考图", 400, false)
			}
			body["images"] = imageURLs
		} else if len(imageURLs) > 0 {
			return nil, provErr("该 Seedream 文生图模型不支持参考图，请关闭参考素材后重试", 400, false)
		}
		w, h := provSeedreamDimensions(res, ratio)
		outFormat := "png"
		if format == "jpeg" || format == "jpg" {
			outFormat = "jpeg"
		}
		if transparent {
			outFormat = "png"
		}
		metaRes := "1k"
		switch res {
		case "1.5K":
			metaRes = "1.5k"
		case "2K":
			metaRes = "2k"
		}
		bg := "opaque"
		if transparent {
			bg = "transparent"
		}
		body["metadata"] = map[string]any{"resolution": metaRes, "output_format": outFormat, "width": w, "height": h, "background": bg}
		return body, nil
	case strings.HasPrefix(lowerID, "kling-v4-image"):
		body["n"] = 1
		size := ratio
		switch strings.ToLower(strings.TrimSpace(ratio)) {
		case "", "auto", "自适应", "adaptive":
			size = "auto"
		}
		body["size"] = size
		if strings.EqualFold(res, "4K") {
			body["resolution"] = "4k"
		} else {
			body["resolution"] = "2k"
		}
		if len(imageURLs) > 0 {
			if len(imageURLs) > 10 {
				return nil, provErr("Kling 4.0 图片最多支持 10 张参考图", 400, false)
			}
			body["images"] = imageURLs
		}
		return body, nil
	case strings.Contains(lowerID, "zhenzhen-image-g-v2"):
		isGif := format == "gif"
		isSvg := format == "svg"
		body["n"] = 1
		if isGif || isSvg || ratio == "auto" {
			body["size"] = "auto"
		} else {
			body["size"] = ratio
		}
		body["quality"] = defaultStr(provText(payload["quality"]), "auto")
		body["output_format"] = format
		lowRes := strings.ToLower(res)
		if isGif {
			lowRes = "1k"
		} else if lowRes != "1k" && lowRes != "2k" && lowRes != "4k" {
			lowRes = "1k"
		}
		body["resolution"] = lowRes
		if isSvg {
			body["svg"] = map[string]any{"model": "gpt-5.4-mini"}
		}
		if len(imageURLs) > 0 {
			body["images"] = imageURLs
		}
		return body, nil
	case strings.Contains(lowerID, "qwen-image"):
		r := strings.ToLower(res)
		if r == "1.5k" {
			r = "1k"
		}
		if ratio == "auto" {
			ratio = "1:1"
		}
		body["metadata"] = map[string]any{"resolution": r, "ratio": ratio}
		if len(imageURLs) > 0 {
			body["images"] = imageURLs
		}
		return body, nil
	case strings.Contains(lowerID, "nb-pro"):
		body["n"] = 1
		if ratio == "auto" {
			body["size"] = "auto"
		} else {
			body["size"] = ratio
		}
		body["metadata"] = map[string]any{"resolution": strings.ToLower(res)}
		if len(imageURLs) > 0 {
			body["images"] = imageURLs
		}
		return body, nil
	case strings.Contains(lowerID, "zhenzhen-image-nb-"):
		body["n"] = 1
		if ratio == "auto" {
			body["aspect_ratio"] = "auto"
		} else {
			body["aspect_ratio"] = ratio
		}
		body["resolution"] = res
		if len(imageURLs) > 0 {
			body["images"] = imageURLs
		}
		return body, nil
	default:
		body["n"] = 1
		if len(imageURLs) > 0 {
			body["images"] = imageURLs
		}
		metaRatio := ratio
		if metaRatio == "auto" {
			metaRatio = "adaptive"
		}
		body["metadata"] = map[string]any{"resolution": strings.ToLower(res), "ratio": metaRatio}
		return body, nil
	}
}

func provSubmitImage(ctx context.Context, a *App, channel Row, apiKey string, model map[string]any, payload map[string]any) (string, string, error) {
	provider := str(channel, "provider")
	if provider == "demo" {
		return "", "", provErr("演示通道由本地合成", 400, false)
	}
	if provider != "seedance" {
		return "", "", provErr("当前图片生成仅支持 Seedance / 真真 AI 兼容渠道", 400, false)
	}
	base := provSeedanceRoot(str(channel, "base_url"))
	if base == "" {
		return "", "", provErr("渠道未配置 Base URL", 400, false)
	}
	client := provClient(provProxyFor(a, channel), 120*time.Second)
	imageURLs := []string{}
	for _, ref := range provRefsFromPayload(payload) {
		if kind := provRefKind(ref); kind != "image" {
			continue
		}
		u, err := provResolveSeedanceRefURL(ctx, client, a, base, apiKey, ref)
		if err != nil {
			return "", "", err
		}
		imageURLs = append(imageURLs, u)
	}
	body, err := provBuildImageRequest(model, payload, imageURLs)
	if err != nil {
		return "", "", err
	}
	headers := provAuthHeaders(apiKey)
	if gid := provText(payload["__generationId"]); gid != "" {
		headers["Idempotency-Key"] = gid
	}
	data, err := provRequestJSON(ctx, client, http.MethodPost, base+"/v1/image/generations", headers, body, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return "", "", err
	}
	taskID := provText(provNested(data, "id"))
	if taskID == "" {
		taskID = provText(provNested(data, "task_id"))
	}
	if taskID == "" {
		taskID = provText(provNested(data, "data", "id"))
	}
	if taskID == "" {
		taskID = provText(provNested(data, "data", "task_id"))
	}
	if taskID == "" {
		return "", "", provErr(provErrorFromPayload(data, nil, "图片渠道未返回任务 ID"), 502, false)
	}
	return taskID, fmt.Sprintf("已提交图片生成任务，模型 %s，任务 %s", provText(model["id"]), taskID), nil
}

func provPollImage(ctx context.Context, a *App, channel Row, apiKey, taskID string) (provImagePoll, error) {
	base := provSeedanceRoot(str(channel, "base_url"))
	client := provClient(provProxyFor(a, channel), 90*time.Second)
	target := base + "/v1/image/generations/" + url.PathEscape(taskID)
	data, err := provRequestJSON(ctx, client, http.MethodGet, target, provAuthHeaders(apiKey), nil, "请求渠道超时，请检查网络或稍后重试")
	if err != nil {
		return provImagePoll{}, err
	}
	d := provMap(provNested(data, "data"))
	if d == nil {
		d = provMap(data)
	}
	nested := provMap(d["data"])
	rawStatus := strings.ToUpper(provText(d["status"]))
	if rawStatus == "" && nested != nil {
		rawStatus = strings.ToUpper(provText(nested["status"]))
	}
	if rawStatus == "" {
		rawStatus = strings.ToUpper(provText(provNested(data, "status")))
	}
	resultURL := provText(d["result_url"])
	if resultURL == "" && nested != nil {
		resultURL = provText(provNested(nested, "content", "image_url"))
		if resultURL == "" {
			if arr := provSlice(provNested(nested, "content", "image_urls")); len(arr) > 0 {
				resultURL = provText(arr[0])
			}
		}
	}
	if resultURL == "" {
		resultURL = provText(provNested(data, "result_url"))
	}
	if resultURL == "" {
		resultURL = provText(provNested(data, "image_url"))
	}
	if resultURL == "" {
		resultURL = provText(provNested(d, "content", "image_url"))
	}
	if resultURL == "" {
		resultURL = provText(provNested(d, "content", "url"))
	}
	amountAny := provNested(d, "usage", "amount")
	if amountAny == nil && nested != nil {
		amountAny = provNested(nested, "usage", "amount")
	}
	if amountAny == nil {
		amountAny = provNested(data, "usage", "amount")
	}
	actual, hasActual := provNum(amountAny)
	switch rawStatus {
	case "SUCCESS", "SUCCEEDED", "COMPLETED":
		if resultURL == "" {
			return provImagePoll{Status: "failed", Progress: 100, Error: "渠道返回成功但未包含图片地址", Log: "渠道返回成功但未找到图片地址"}, nil
		}
		return provImagePoll{Status: "succeeded", Progress: 100, ImageURL: resultURL, ActualCost: &actual, HasActual: hasActual, Log: "图片渠道返回生成完成"}, nil
	case "FAILURE", "FAILED", "ERROR", "CANCELLED", "CANCELED", "EXPIRED":
		msg := provText(d["fail_reason"])
		if msg == "" && nested != nil {
			msg = provText(nested["fail_reason"])
		}
		if msg == "" {
			msg = provText(provNested(d, "error", "message"))
		}
		if msg == "" {
			msg = provText(d["error"])
		}
		if msg == "" {
			msg = provText(provNested(data, "error", "message"))
		}
		if msg == "" {
			msg = provText(provNested(data, "message"))
		}
		if msg == "" {
			msg = "图片生成失败（" + rawStatus + "）"
		}
		return provImagePoll{Status: "failed", Progress: 100, Error: msg, Log: "图片渠道返回失败：" + msg}, nil
	}
	queued := rawStatus == "NOT_START" || rawStatus == "SUBMITTED" || rawStatus == "QUEUED" || rawStatus == "PENDING"
	progress := 46
	if queued {
		progress = 10
	}
	for _, cand := range []any{d["progress"], provNested(nested, "progress")} {
		if cand != nil {
			if f, ok := provNum(cand); ok {
				progress = int(f)
				break
			}
		}
	}
	if progress < 5 {
		progress = 5
	}
	if progress > 95 {
		progress = 95
	}
	stage := fmt.Sprintf("图片生成中 %d%%", progress)
	st := "processing"
	if queued {
		st = "queued"
		stage = "渠道排队中"
	}
	return provImagePoll{Status: st, Progress: progress, Stage: stage}, nil
}

// ---------- LLM ----------

type provLlmResult struct {
	Text             string
	FinishReason     string
	PromptTokens     *int64
	CompletionTokens *int64
}

type provLlmError struct {
	Message  string
	Status   int
	Canceled bool
}

func (e *provLlmError) Error() string { return e.Message }

func provLlmEndpoint(baseURL, protocol string) (string, error) {
	base := provCleanBase(baseURL)
	if base == "" {
		return "", &provLlmError{Message: "大语言渠道尚未配置 Base URL", Status: 400}
	}
	switch protocol {
	case "openai_responses":
		if strings.HasSuffix(base, "/responses") {
			return base, nil
		}
		if strings.HasSuffix(base, "/v1") {
			return base + "/responses", nil
		}
		return base + "/v1/responses", nil
	case "openai", "":
		if strings.HasSuffix(base, "/chat/completions") {
			return base, nil
		}
		if strings.HasSuffix(base, "/v1") {
			return base + "/chat/completions", nil
		}
		return base + "/v1/chat/completions", nil
	case "anthropic":
		if strings.HasSuffix(base, "/messages") {
			return base, nil
		}
		if strings.HasSuffix(base, "/v1") {
			return base + "/messages", nil
		}
		return base + "/v1/messages", nil
	default:
		return "", &provLlmError{Message: "不支持的大语言协议：" + protocol, Status: 400}
	}
}

func provLlmParseError(data any, text []byte) string {
	if m := provMap(data); m != nil {
		if e := provMap(m["error"]); e != nil {
			if s := provText(e["message"]); s != "" {
				return s
			}
		}
		if s, ok := m["error"].(string); ok && s != "" {
			return s
		}
		for _, k := range []string{"message", "msg", "detail"} {
			if s := provText(m[k]); s != "" {
				return s
			}
		}
	}
	if s := provCollapse(string(text)); s != "" {
		if len(s) > 300 {
			s = s[:300]
		}
		return s
	}
	return "大语言渠道返回错误"
}

func provLlmPost(ctx context.Context, client *http.Client, target string, headers map[string]string, body map[string]any, timeout time.Duration) (int, []byte, any, error) {
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	raw, err := json.Marshal(body)
	if err != nil {
		return 0, nil, nil, &provLlmError{Message: err.Error(), Status: 500}
	}
	h := map[string]string{"User-Agent": provLlmUA}
	for k, v := range headers {
		h[k] = v
	}
	status, text, _, err := provRequest(callCtx, client, http.MethodPost, target, h, raw, "application/json")
	if err != nil {
		if ctx.Err() != nil || errors.Is(err, context.Canceled) {
			return 0, nil, nil, &provLlmError{Message: "任务已取消", Status: 499, Canceled: true}
		}
		if errors.Is(err, context.DeadlineExceeded) || callCtx.Err() == context.DeadlineExceeded {
			return 0, nil, nil, &provLlmError{Message: "大语言模型响应超时，请稍后重试或调高渠道的超时时间", Status: 504}
		}
		return 0, nil, nil, &provLlmError{Message: "无法连接大语言渠道：" + err.Error(), Status: 502}
	}
	return status, text, provParseJSON(text), nil
}

func provTokenPtr(v any) *int64 {
	if v == nil {
		return nil
	}
	if f, ok := provNum(v); ok {
		n := int64(f)
		return &n
	}
	return nil
}

func provExtractOpenAIChat(data any) provLlmResult {
	choices := provSlice(provNested(data, "choices"))
	var first map[string]any
	if len(choices) > 0 {
		first = provMap(choices[0])
	}
	msg := provMap(provNested(first, "message"))
	text := ""
	if msg != nil {
		switch content := msg["content"].(type) {
		case string:
			text = content
		case []any:
			var sb strings.Builder
			for _, part := range content {
				if s, ok := part.(string); ok {
					sb.WriteString(s)
				} else if pm := provMap(part); pm != nil {
					if s := provText(pm["text"]); s != "" {
						sb.WriteString(s)
					} else if s := provText(pm["content"]); s != "" {
						sb.WriteString(s)
					}
				}
			}
			text = sb.String()
		}
	}
	finish := provText(provNested(first, "finish_reason"))
	usage := provMap(provNested(data, "usage"))
	var promptTokens, completionTokens *int64
	if usage != nil {
		promptTokens = provTokenPtr(usage["prompt_tokens"])
		if promptTokens == nil {
			promptTokens = provTokenPtr(usage["input_tokens"])
		}
		completionTokens = provTokenPtr(usage["completion_tokens"])
		if completionTokens == nil {
			completionTokens = provTokenPtr(usage["output_tokens"])
		}
	}
	return provLlmResult{Text: text, FinishReason: finish, PromptTokens: promptTokens, CompletionTokens: completionTokens}
}

func provExtractResponses(data any) provLlmResult {
	text := provText(provNested(data, "output_text"))
	if text == "" {
		parts := []string{}
		for _, item := range provSlice(provNested(data, "output")) {
			im := provMap(item)
			if im == nil || provText(im["type"]) != "message" {
				continue
			}
			for _, block := range provSlice(im["content"]) {
				bm := provMap(block)
				if bm == nil {
					continue
				}
				if s, ok := bm["text"].(string); ok {
					parts = append(parts, s)
				} else if s, ok := bm["content"].(string); ok {
					parts = append(parts, s)
				}
			}
		}
		text = strings.Join(parts, "")
	}
	if text == "" {
		choices := provSlice(provNested(data, "choices"))
		if len(choices) > 0 {
			if s, ok := provNested(choices[0], "message", "content").(string); ok {
				text = s
			}
		}
	}
	finish := provText(provNested(data, "incomplete_details", "reason"))
	status := provText(provNested(data, "status"))
	if finish == "" && status == "incomplete" {
		finish = "incomplete"
	}
	if finish == "" {
		finish = status
	}
	if finish == "" && status == "completed" {
		finish = "stop"
	}
	usage := provMap(provNested(data, "usage"))
	var promptTokens, completionTokens *int64
	if usage != nil {
		promptTokens = provTokenPtr(usage["input_tokens"])
		if promptTokens == nil {
			promptTokens = provTokenPtr(usage["prompt_tokens"])
		}
		completionTokens = provTokenPtr(usage["output_tokens"])
		if completionTokens == nil {
			completionTokens = provTokenPtr(usage["completion_tokens"])
		}
	}
	return provLlmResult{Text: text, FinishReason: finish, PromptTokens: promptTokens, CompletionTokens: completionTokens}
}

func provExtractAnthropic(data any) provLlmResult {
	parts := []string{}
	for _, block := range provSlice(provNested(data, "content")) {
		bm := provMap(block)
		if bm != nil && provText(bm["type"]) == "text" {
			if s, ok := bm["text"].(string); ok {
				parts = append(parts, s)
			}
		}
	}
	usage := provMap(provNested(data, "usage"))
	var promptTokens, completionTokens *int64
	if usage != nil {
		promptTokens = provTokenPtr(usage["input_tokens"])
		completionTokens = provTokenPtr(usage["output_tokens"])
	}
	return provLlmResult{Text: strings.Join(parts, ""), FinishReason: provText(provNested(data, "stop_reason")), PromptTokens: promptTokens, CompletionTokens: completionTokens}
}

func provCallLlm(ctx context.Context, a *App, channel Row, apiKey, model, system, user string, maxTokens int, temperature float64, timeout time.Duration) (provLlmResult, error) {
	protocol := defaultStr(str(channel, "protocol"), "openai")
	target, err := provLlmEndpoint(str(channel, "base_url"), protocol)
	if err != nil {
		return provLlmResult{}, err
	}
	if maxTokens < 64 {
		maxTokens = 16000
	}
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return provLlmResult{}, &provLlmError{Message: "该大语言渠道尚未配置 API Key，请管理员前往后台完善", Status: 400}
	}
	effort := defaultStr(str(channel, "reasoning_effort"), "low")
	client := provClient(provProxyFor(a, channel), 0)
	if timeout < 5*time.Second {
		timeout = 300 * time.Second
	}
	callTimeout := timeout + 5*time.Second

	switch protocol {
	case "openai_responses":
		body := map[string]any{
			"model":             model,
			"instructions":      system,
			"input":             []map[string]any{{"role": "user", "content": []map[string]any{{"type": "input_text", "text": user}}}},
			"max_output_tokens": maxTokens,
		}
		if effort != "" && effort != "off" {
			body["reasoning"] = map[string]any{"effort": effort}
		}
		headers := map[string]string{"Authorization": "Bearer " + key}
		status, text, data, postErr := provLlmPost(ctx, client, target, headers, body, callTimeout)
		if postErr != nil {
			return provLlmResult{}, postErr
		}
		if status == 400 {
			msg := provLlmParseError(data, text)
			if strings.Contains(strings.ToLower(msg), "reasoning") || strings.Contains(strings.ToLower(msg), "effort") {
				delete(body, "reasoning")
				status, text, data, postErr = provLlmPost(ctx, client, target, headers, body, callTimeout)
				if postErr != nil {
					return provLlmResult{}, postErr
				}
			}
		}
		if status < 200 || status >= 300 {
			return provLlmResult{}, &provLlmError{Message: provLlmParseError(data, text), Status: status}
		}
		if m := provMap(data); m != nil && m["error"] != nil {
			return provLlmResult{}, &provLlmError{Message: provLlmParseError(data, text), Status: 502}
		}
		return provExtractResponses(data), nil
	case "openai", "":
		body := map[string]any{
			"model":       model,
			"messages":    []map[string]any{{"role": "system", "content": system}, {"role": "user", "content": user}},
			"max_tokens":  maxTokens,
			"temperature": temperature,
			"stream":      false,
		}
		headers := map[string]string{"Authorization": "Bearer " + key}
		status, text, data, postErr := provLlmPost(ctx, client, target, headers, body, callTimeout)
		if postErr != nil {
			return provLlmResult{}, postErr
		}
		if status == 400 {
			msg := provLlmParseError(data, text)
			changed := false
			lower := strings.ToLower(msg)
			if strings.Contains(lower, "temperature") {
				delete(body, "temperature")
				changed = true
			}
			if strings.Contains(lower, "max_tokens") && strings.Contains(lower, "max_completion_tokens") {
				body["max_completion_tokens"] = body["max_tokens"]
				delete(body, "max_tokens")
				changed = true
			}
			if changed {
				status, text, data, postErr = provLlmPost(ctx, client, target, headers, body, callTimeout)
				if postErr != nil {
					return provLlmResult{}, postErr
				}
			}
		}
		if status < 200 || status >= 300 {
			return provLlmResult{}, &provLlmError{Message: provLlmParseError(data, text), Status: status}
		}
		if m := provMap(data); m != nil && m["error"] != nil {
			return provLlmResult{}, &provLlmError{Message: provLlmParseError(data, text), Status: 502}
		}
		return provExtractOpenAIChat(data), nil
	case "anthropic":
		body := map[string]any{
			"model":       model,
			"system":      system,
			"max_tokens":  maxTokens,
			"temperature": temperature,
			"messages":    []map[string]any{{"role": "user", "content": user}},
		}
		headers := map[string]string{"x-api-key": key, "anthropic-version": "2023-06-01"}
		status, text, data, postErr := provLlmPost(ctx, client, target, headers, body, callTimeout)
		if postErr != nil {
			return provLlmResult{}, postErr
		}
		if status < 200 || status >= 300 {
			return provLlmResult{}, &provLlmError{Message: provLlmParseError(data, text), Status: status}
		}
		return provExtractAnthropic(data), nil
	default:
		return provLlmResult{}, &provLlmError{Message: "不支持的大语言协议：" + protocol, Status: 400}
	}
}

// ---------- admin helpers ----------

// testProviderChannel probes a video channel's connectivity and records the result.
func (a *App) testProviderChannel(row Row) (bool, string) {
	provider := str(row, "provider")
	baseURL := str(row, "base_url")
	apiKey := strings.TrimSpace(a.decryptSecret(str(row, "api_key_enc")))
	ok := false
	message := ""
	var wallet *float64
	func() {
		defer func() {
			if rec := recover(); rec != nil {
				ok = false
				message = "连接测试失败"
			}
		}()
		if provider == "demo" {
			ok, message = true, "本地演示通道就绪，无需 API Key"
			return
		}
		if provCleanBase(baseURL) == "" {
			message = "请先填写 Base URL"
			return
		}
		if apiKey == "" && provider != "comfyui" {
			message = "请先填写 API Key"
			return
		}
		client := provClient(provProxyFor(a, row), 25*time.Second)
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		switch provider {
		case "seedance":
			base := provSeedanceRoot(baseURL)
			headers := provAuthHeaders(apiKey)
			status1, text1, _, err1 := provRequest(ctx, client, http.MethodGet, base+"/api/usage/wallet/", headers, nil, "")
			if err1 != nil {
				message = "连接测试失败：" + err1.Error()
				return
			}
			walletData := provParseJSON(text1)
			if status1 < 200 || status1 >= 300 {
				message = provErrorFromPayload(walletData, text1, fmt.Sprintf("HTTP %d", status1))
				return
			}
			status2, text2, _, err2 := provRequest(ctx, client, http.MethodGet, base+"/v1/models", headers, nil, "")
			if err2 != nil {
				message = "连接测试失败：" + err2.Error()
				return
			}
			modelsData := provParseJSON(text2)
			if status2 < 200 || status2 >= 300 {
				message = provErrorFromPayload(modelsData, text2, fmt.Sprintf("HTTP %d", status2))
				return
			}
			count := 0
			if arr, okArr := modelsData.([]any); okArr {
				count = len(arr)
			} else if list := provSlice(provNested(modelsData, "data")); list != nil {
				count = len(list)
			}
			msg := fmt.Sprintf("连接成功 · 可用模型 %d 个", count)
			if amount, hasAmount := provNum(provNested(walletData, "data", "amount")); hasAmount {
				wallet = &amount
				currency := provText(provNested(walletData, "data", "display_type"))
				if currency == "" || currency == "CUSTOM" {
					currency = "额度"
				}
				msg += fmt.Sprintf(" · 钱包余额 %v %s", amount, currency)
			}
			ok, message = true, msg
		case "ark":
			root := provArkRoot(baseURL)
			status, text, _, err := provRequest(ctx, client, http.MethodGet, root+"/contents/generations/tasks?page_num=1&page_size=1", provAuthHeaders(apiKey), nil, "")
			if err != nil {
				message = "连接测试失败：" + err.Error()
				return
			}
			data := provParseJSON(text)
			switch {
			case status >= 200 && status < 300:
				ok, message = true, "连接成功，API Key 校验通过"
			case status == 401 || status == 403:
				message = "鉴权失败：" + provErrorFromPayload(data, text, fmt.Sprintf("HTTP %d", status))
			case status == 404:
				ok, message = true, "服务可达，但渠道未提供任务列表接口；建议创建一次测试任务确认模型 ID"
			default:
				message = fmt.Sprintf("连接失败（HTTP %d）：%s", status, provErrorFromPayload(data, text, fmt.Sprintf("HTTP %d", status)))
			}
		case "openai_video":
			root := provOpenAIRoot(baseURL)
			status, text, _, err := provRequest(ctx, client, http.MethodGet, root+"/models", provAuthHeaders(apiKey), nil, "")
			if err != nil {
				message = "连接测试失败：" + err.Error()
				return
			}
			data := provParseJSON(text)
			switch {
			case status >= 200 && status < 300:
				msg := "连接成功"
				if list := provSlice(provNested(data, "data")); list != nil {
					msg += fmt.Sprintf(" · 账号可见模型 %d 个", len(list))
				}
				ok, message = true, msg
			case status == 401 || status == 403:
				message = "鉴权失败：" + provErrorFromPayload(data, text, fmt.Sprintf("HTTP %d", status))
			default:
				message = fmt.Sprintf("连接失败（HTTP %d）：%s", status, provErrorFromPayload(data, text, fmt.Sprintf("HTTP %d", status)))
			}
		default:
			message = "未知渠道协议：" + provider
		}
	}()
	if id, hasID := int64Value(row["id"]); hasID && id > 0 {
		now := nowISO()
		okInt := 0
		if ok {
			okInt = 1
		}
		if wallet != nil {
			_, _ = a.execSQL("UPDATE channels SET last_test_at = ?, last_test_ok = ?, last_test_message = ?, wallet_balance = ?, updated_at = ? WHERE id = ?", now, okInt, message, *wallet, now, id)
		} else {
			_, _ = a.execSQL("UPDATE channels SET last_test_at = ?, last_test_ok = ?, last_test_message = ?, updated_at = ? WHERE id = ?", now, okInt, message, now, id)
		}
	}
	return ok, message
}

func provModelsEndpoint(baseURL, protocol string) (string, error) {
	base := provCleanBase(baseURL)
	if base == "" {
		return "", &provLlmError{Message: "请先填写 Base URL", Status: 400}
	}
	re := regexp.MustCompile(`(?i)/(responses|chat/completions|messages|models)$`)
	base = re.ReplaceAllString(base, "")
	if strings.HasSuffix(base, "/v1") {
		return base + "/models", nil
	}
	return base + "/v1/models", nil
}

func provNormalizeRemoteModel(raw any) map[string]any {
	if s, ok := raw.(string); ok {
		return map[string]any{"id": s, "name": s}
	}
	m := provMap(raw)
	if m == nil {
		return nil
	}
	id := ""
	for _, k := range []string{"id", "model", "model_id", "slug", "name"} {
		if v := strings.TrimSpace(provText(m[k])); v != "" {
			id = v
			break
		}
	}
	if id == "" {
		return nil
	}
	rawName := ""
	for _, k := range []string{"display_name", "displayName", "title", "name"} {
		if v := strings.TrimSpace(provText(m[k])); v != "" {
			rawName = v
			break
		}
	}
	name := rawName
	if name == "" || name == id {
		name = id
	}
	inputMods := []string{}
	for _, cand := range []any{provNested(m, "modalities", "input"), m["input_modalities"], provNested(m, "architecture", "input_modalities")} {
		if arr := provSlice(cand); arr != nil {
			for _, item := range arr {
				inputMods = append(inputMods, provText(item))
			}
			break
		}
	}
	outputMods := []string{}
	for _, cand := range []any{provNested(m, "modalities", "output"), m["output_modalities"], provNested(m, "architecture", "output_modalities")} {
		if arr := provSlice(cand); arr != nil {
			for _, item := range arr {
				outputMods = append(outputMods, provText(item))
			}
			break
		}
	}
	var ctxLen, maxOut any
	for _, k := range []string{"context_length", "context_window", "max_context_length", "input_token_limit", "contextLength"} {
		if f, ok := provNum(m[k]); ok && f > 0 {
			ctxLen = int64(f)
			break
		}
	}
	for _, k := range []string{"max_output_tokens", "max_output_length", "maxOutputTokens", "output_token_limit"} {
		if f, ok := provNum(m[k]); ok && f > 0 {
			maxOut = int64(f)
			break
		}
	}
	desc := provText(m["description"])
	if desc == "" {
		desc = provText(m["summary"])
	}
	if len([]rune(desc)) > 240 {
		desc = string([]rune(desc)[:240])
	}
	ownedBy := ""
	for _, k := range []string{"owned_by", "vendor", "provider"} {
		if v := provText(m[k]); v != "" {
			ownedBy = v
			break
		}
	}
	supportsReasoning := toBool(m["supports_reasoning"]) || toBool(m["only_reasoning"]) || toBool(m["reasoning"])
	supportsTools := toBool(m["supports_tool_call"]) || toBool(m["supports_function_calling"]) || toBool(m["tools"])
	return map[string]any{
		"id": id, "name": name, "description": desc,
		"contextLength": ctxLen, "maxOutputTokens": maxOut,
		"inputModalities": inputMods, "outputModalities": outputMods,
		"ownedBy": ownedBy, "supportsReasoning": supportsReasoning, "supportsTools": supportsTools,
	}
}

// fetchLlmModels lists the models exposed by an OpenAI/Anthropic-compatible endpoint.
func (a *App) fetchLlmModels(baseURL, apiKey, protocol string) ([]map[string]any, error) {
	if protocol == "" {
		protocol = "openai"
	}
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return nil, &provLlmError{Message: "请先填写 API Key，再获取可用模型", Status: 400}
	}
	endpoint, err := provModelsEndpoint(baseURL, protocol)
	if err != nil {
		return nil, err
	}
	headers := map[string]string{"User-Agent": provLlmUA, "Accept": "application/json"}
	if protocol == "anthropic" {
		headers["x-api-key"] = key
		headers["anthropic-version"] = "2023-06-01"
	} else {
		headers["Authorization"] = "Bearer " + key
	}
	client := provClient(provProxyFor(a, nil), 35*time.Second)
	getJSON := func(target string) (any, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		status, text, _, reqErr := provRequest(ctx, client, http.MethodGet, target, headers, nil, "")
		if reqErr != nil {
			if errors.Is(reqErr, context.DeadlineExceeded) {
				return nil, &provLlmError{Message: "获取模型列表超时，请检查 Base URL 或网络/代理设置", Status: 504}
			}
			return nil, &provLlmError{Message: "无法连接模型列表接口：" + reqErr.Error(), Status: 502}
		}
		data := provParseJSON(text)
		if status < 200 || status >= 300 {
			return nil, &provLlmError{Message: provLlmParseError(data, text), Status: status}
		}
		if m := provMap(data); m != nil && m["error"] != nil {
			return nil, &provLlmError{Message: provLlmParseError(data, text), Status: 502}
		}
		return data, nil
	}
	data, err := getJSON(endpoint)
	if err != nil {
		return nil, err
	}
	collect := func(data any) []any {
		if arr, ok := data.([]any); ok {
			return arr
		}
		if list := provSlice(provNested(data, "data")); list != nil {
			return list
		}
		if list := provSlice(provNested(data, "models")); list != nil {
			return list
		}
		return nil
	}
	all := append([]any{}, collect(data)...)
	if protocol == "anthropic" {
		for page := 0; page < 5; page++ {
			dm := provMap(data)
			if dm == nil || !toBool(dm["has_more"]) {
				break
			}
			lastID := provText(dm["last_id"])
			if lastID == "" {
				break
			}
			sep := "?"
			if strings.Contains(endpoint, "?") {
				sep = "&"
			}
			next, nextErr := getJSON(endpoint + sep + "limit=1000&after_id=" + url.QueryEscape(lastID))
			if nextErr != nil {
				break
			}
			data = next
			list := provSlice(provNested(next, "data"))
			if len(list) == 0 {
				break
			}
			all = append(all, list...)
		}
	}
	seen := map[string]bool{}
	out := []map[string]any{}
	for _, raw := range all {
		model := provNormalizeRemoteModel(raw)
		if model == nil {
			continue
		}
		id := provText(model["id"])
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, model)
	}
	if len(out) == 0 {
		return nil, &provLlmError{Message: "接口已响应，但没有返回任何模型；请确认该 Base URL 支持 GET /models", Status: 502}
	}
	return out, nil
}

// ---------- demo synthesis ----------

func provDemoDimensions(resolution, ratio string) (int, int) {
	base := 1024
	if strings.ToUpper(strings.TrimSpace(resolution)) == "2K" {
		base = 2048
	}
	if ratio == "" || ratio == "auto" {
		ratio = "1:1"
	}
	a, b := 1, 1
	switch ratio {
	case "4:3":
		a, b = 4, 3
	case "3:4":
		a, b = 3, 4
	case "16:9":
		a, b = 16, 9
	case "9:16":
		a, b = 9, 16
	case "3:2":
		a, b = 3, 2
	case "2:3":
		a, b = 2, 3
	case "21:9":
		a, b = 21, 9
	case "1:4":
		a, b = 1, 4
	case "4:1":
		a, b = 4, 1
	case "1:8":
		a, b = 1, 8
	case "8:1":
		a, b = 8, 1
	case "4:5":
		a, b = 4, 5
	case "5:4":
		a, b = 5, 4
	}
	even := func(n float64) int {
		v := int(math.Round(n/2)) * 2
		if v < 2 {
			v = 2
		}
		return v
	}
	if a >= b {
		scale := float64(a) / float64(b)
		if scale > 2 {
			scale = 2
		}
		return even(float64(base) * scale), base
	}
	scale := float64(b) / float64(a)
	if scale > 2 {
		scale = 2
	}
	return base, even(float64(base) * scale)
}

type provRGB struct{ r, g, b uint8 }

func provHash(text string) uint32 {
	var h uint32
	for _, r := range text {
		h = h*31 + uint32(r)
	}
	return h
}

var provPosterThemes = [][3]provRGB{
	{{18, 30, 70}, {52, 87, 245}, {244, 186, 92}},
	{{38, 16, 42}, {214, 82, 120}, {255, 196, 128}},
	{{12, 38, 42}, {36, 168, 152}, {236, 214, 132}},
	{{26, 22, 24}, {224, 102, 69}, {255, 214, 170}},
	{{20, 28, 48}, {96, 132, 214}, {196, 220, 255}},
}

func provClamp(v float64) uint8 {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(v + 0.5)
}

func provMix(a, b provRGB, t float64) provRGB {
	if t < 0 {
		t = 0
	}
	if t > 1 {
		t = 1
	}
	return provRGB{
		provClamp(float64(a.r)*(1-t) + float64(b.r)*t),
		provClamp(float64(a.g)*(1-t) + float64(b.g)*t),
		provClamp(float64(a.b)*(1-t) + float64(b.b)*t),
	}
}

// provRenderDemoPoster draws a deterministic gradient poster (no external models).
func provRenderDemoPoster(id, prompt string, width, height int) *image.RGBA {
	hash := provHash(id + prompt)
	theme := provPosterThemes[int(hash)%len(provPosterThemes)]
	dark, accent, warm := theme[0], theme[1], theme[2]
	variant := int(hash / 7 % 4)
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	wf, hf := float64(width), float64(height)
	// Horizon position and focal center shift per variant.
	cx, cy := 0.30+0.14*float64(variant), 0.38+0.06*float64(variant-1)
	if variant%2 == 1 {
		cx = 1 - cx
	}
	radius := 0.16 + 0.03*float64(variant)
	// Precompute per-row and per-column gradient terms for speed.
	rowT := make([]float64, height)
	for y := 0; y < height; y++ {
		t := float64(y) / hf
		rowT[y] = t
	}
	for y := 0; y < height; y++ {
		ty := rowT[y]
		for x := 0; x < width; x++ {
			tx := float64(x) / wf
			// Diagonal base gradient from dark to accent.
			t := 0.15 + 0.55*tx + 0.35*ty
			if t > 1 {
				t = 1
			}
			base := provMix(dark, accent, t*0.72)
			// Warm glow near the focal point.
			dx := (tx - cx) * wf / hf
			dy := ty - cy
			dist := math.Sqrt(dx*dx+dy*dy) / radius
			if dist < 1 {
				base = provMix(base, warm, (1-dist)*(1-dist)*0.55)
			}
			// Soft horizontal light band (film-like scan line).
			band := math.Abs(ty - (0.62 + 0.05*float64(variant)))
			if band < 0.018 {
				base = provMix(base, warm, (1-band/0.018)*0.28)
			}
			// Vignette toward the edges.
			edgeX := math.Abs(tx-0.5) * 2
			edgeY := math.Abs(ty-0.5) * 2
			vig := math.Max(edgeX, edgeY)
			if vig > 0.72 {
				base = provMix(base, provRGB{6, 8, 16}, (vig-0.72)/0.28*0.55)
			}
			img.SetRGBA(x, y, color.RGBA{R: base.r, G: base.g, B: base.b, A: 255})
		}
	}
	// Foreground geometric accents: a solid horizon strip and framed panels.
	stripTop := int(hf * (0.70 + 0.04*float64(variant%2)))
	for y := stripTop; y < height; y++ {
		fade := float64(y-stripTop) / math.Max(1, float64(height-stripTop))
		c := provMix(dark, provRGB{4, 6, 14}, fade*0.65)
		for x := 0; x < width; x++ {
			if (x+y+variant)%3 == 0 {
				c2 := provMix(c, accent, 0.08)
				img.SetRGBA(x, y, color.RGBA{R: c2.r, G: c2.g, B: c2.b, A: 255})
			} else {
				img.SetRGBA(x, y, color.RGBA{R: c.r, G: c.g, B: c.b, A: 255})
			}
		}
	}
	// Panel blocks (title card suggestion) drawn as translucent bars.
	pad := int(wf * 0.08)
	barH := int(hf * 0.022)
	if barH < 6 {
		barH = 6
	}
	for i := 0; i < 3; i++ {
		y0 := int(hf*0.76) + i*(barH*2+barH/2)
		barW := int(wf * (0.52 - 0.11*float64(i)))
		for y := y0; y < y0+barH && y < height; y++ {
			for x := pad; x < pad+barW && x < width; x++ {
				r, g, b, _ := img.At(x, y).RGBA()
				cur := provRGB{uint8(r >> 8), uint8(g >> 8), uint8(b >> 8)}
				mixed := provMix(cur, warm, 0.72-0.16*float64(i))
				img.SetRGBA(x, y, color.RGBA{R: mixed.r, G: mixed.g, B: mixed.b, A: 255})
			}
		}
	}
	return img
}

func provEncodePNG(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

type provRGBSample struct{ r, g, b uint8 }

type provRGBReader interface {
	provRead(x, y int) provRGBSample
}

type provReadGray struct{ img *image.Gray }

func (m provReadGray) provRead(x, y int) provRGBSample {
	v := m.img.Pix[m.img.PixOffset(x, y)]
	return provRGBSample{v, v, v}
}

type provReadGeneric struct{ img image.Image }

func (m provReadGeneric) provRead(x, y int) provRGBSample {
	r, g, b, _ := m.img.At(x, y).RGBA()
	return provRGBSample{uint8(r >> 8), uint8(g >> 8), uint8(b >> 8)}
}

func provGrayReaderFor(src image.Image) provRGBReader {
	if g, ok := src.(*image.Gray); ok {
		return provReadGray{g}
	}
	return provReadGeneric{src}
}

// provParallelRows renders dh destination rows across up to 8 workers; small
// images stay single-threaded.
func provParallelRows(sw, sh, dh int, scaleRow func(y int)) {
	workers := runtime.GOMAXPROCS(0)
	if workers > 8 {
		workers = 8
	}
	if workers < 2 || int64(sw)*int64(sh) < 1<<20 || dh < 2 {
		workers = 1
	}
	if workers > dh {
		workers = dh
	}
	if workers <= 1 {
		for y := 0; y < dh; y++ {
			scaleRow(y)
		}
		return
	}
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		from := i * dh / workers
		to := (i + 1) * dh / workers
		go func(from, to int) {
			defer wg.Done()
			for y := from; y < to; y++ {
				scaleRow(y)
			}
		}(from, to)
	}
	wg.Wait()
}

// provScale4 box-filters a 4-bytes-per-pixel buffer (image.RGBA, or
// image.NRGBA when nrgba is set) using direct slice indexing. RGBA pixels are
// already premultiplied so RGB bytes are used as-is; NRGBA pixels with alpha
// below 255 replicate color.NRGBA.RGBA() (straight → premultiplied) exactly
// before the old r>>8 step.
func provScale4(pix []uint8, stride int, nrgba bool, dst *image.RGBA, sw, sh, dw, dh int) {
	provParallelRows(sw, sh, dh, func(y int) {
		sy0 := y * sh / dh
		sy1 := (y + 1) * sh / dh
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		row := dst.Pix[y*dst.Stride : y*dst.Stride+dw*4]
		for x := 0; x < dw; x++ {
			sx0 := x * sw / dw
			sx1 := (x + 1) * sw / dw
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			var rs, gs, bs, n uint32
			for sy := sy0; sy < sy1; sy++ {
				off := sy*stride + sx0*4
				if nrgba {
					for sx := sx0; sx < sx1; sx++ {
						if a := uint32(pix[off+3]); a == 255 {
							rs += uint32(pix[off])
							gs += uint32(pix[off+1])
							bs += uint32(pix[off+2])
						} else if a != 0 {
							rs += (uint32(pix[off]) * 257 * a / 255) >> 8
							gs += (uint32(pix[off+1]) * 257 * a / 255) >> 8
							bs += (uint32(pix[off+2]) * 257 * a / 255) >> 8
						}
						off += 4
						n++
					}
				} else {
					for sx := sx0; sx < sx1; sx++ {
						rs += uint32(pix[off])
						gs += uint32(pix[off+1])
						bs += uint32(pix[off+2])
						off += 4
						n++
					}
				}
			}
			if n == 0 {
				n = 1
			}
			o := x * 4
			row[o] = uint8(rs / n)
			row[o+1] = uint8(gs / n)
			row[o+2] = uint8(bs / n)
			row[o+3] = 255
		}
	})
}

// provScaleYCbCr box-filters *image.YCbCr without per-tap method calls. Y uses
// relative coordinates; chroma mirrors image.YCbCr.COffset exactly, including
// subsampled divisions of an absolute, possibly odd, Rect origin.
func provScaleYCbCr(img *image.YCbCr, xShift, yShift uint, dst *image.RGBA, sw, sh, dw, dh int) {
	yPix, cbPix, crPix := img.Y, img.Cb, img.Cr
	yStride, cStride := img.YStride, img.CStride
	minX, minY := img.Rect.Min.X, img.Rect.Min.Y
	cMinX, cMinY := minX>>xShift, minY>>yShift
	provParallelRows(sw, sh, dh, func(y int) {
		sy0 := y * sh / dh
		sy1 := (y + 1) * sh / dh
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		row := dst.Pix[y*dst.Stride : y*dst.Stride+dw*4]
		for x := 0; x < dw; x++ {
			sx0 := x * sw / dw
			sx1 := (x + 1) * sw / dw
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			var rs, gs, bs, n uint32
			for sy := sy0; sy < sy1; sy++ {
				yBase := sy * yStride
				cBase := ((minY+sy)>>yShift - cMinY) * cStride
				for sx := sx0; sx < sx1; sx++ {
					cc := cBase + ((minX+sx)>>xShift - cMinX)
					r, g, b := color.YCbCrToRGB(yPix[yBase+sx], cbPix[cc], crPix[cc])
					rs += uint32(r)
					gs += uint32(g)
					bs += uint32(b)
					n++
				}
			}
			if n == 0 {
				n = 1
			}
			o := x * 4
			row[o] = uint8(rs / n)
			row[o+1] = uint8(gs / n)
			row[o+2] = uint8(bs / n)
			row[o+3] = 255
		}
	})
}

// provSubsampleShifts maps a YCbCr subsample ratio to chroma x/y right shifts.
func provSubsampleShifts(ratio image.YCbCrSubsampleRatio) (xShift, yShift uint, ok bool) {
	switch ratio {
	case image.YCbCrSubsampleRatio444:
		return 0, 0, true
	case image.YCbCrSubsampleRatio422:
		return 1, 0, true
	case image.YCbCrSubsampleRatio420:
		return 1, 1, true
	case image.YCbCrSubsampleRatio440:
		return 0, 1, true
	case image.YCbCrSubsampleRatio411:
		return 2, 0, true
	case image.YCbCrSubsampleRatio410:
		return 2, 1, true
	}
	return 0, 0, false
}

// provScaleDown box-filters an image so its longest side is at most maxSide.
// Samples are read directly from decoded pixel buffers and rows are rendered in
// parallel, while keeping the exact box geometry and integer floor averaging of
// the original At().RGBA() implementation.
func provScaleDown(src image.Image, maxSide int) *image.RGBA {
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw <= 0 || sh <= 0 {
		return image.NewRGBA(image.Rect(0, 0, 1, 1))
	}
	dw, dh := sw, sh
	if sw > maxSide || sh > maxSide {
		if sw >= sh {
			dw = maxSide
			dh = int(math.Round(float64(sh) * float64(maxSide) / float64(sw)))
		} else {
			dh = maxSide
			dw = int(math.Round(float64(sw) * float64(maxSide) / float64(sh)))
		}
	}
	if dw < 1 {
		dw = 1
	}
	if dh < 1 {
		dh = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	minX, minY := b.Min.X, b.Min.Y
	switch s := src.(type) {
	case *image.NRGBA:
		provScale4(s.Pix, s.Stride, true, dst, sw, sh, dw, dh)
		return dst
	case *image.RGBA:
		provScale4(s.Pix, s.Stride, false, dst, sw, sh, dw, dh)
		return dst
	case *image.YCbCr:
		if xShift, yShift, ok := provSubsampleShifts(s.SubsampleRatio); ok {
			provScaleYCbCr(s, xShift, yShift, dst, sw, sh, dw, dh)
			return dst
		}
	}
	reader := provGrayReaderFor(src)
	scaleRow := func(y int) {
		sy0 := y * sh / dh
		sy1 := (y + 1) * sh / dh
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		row := dst.Pix[y*dst.Stride : y*dst.Stride+dw*4]
		for x := 0; x < dw; x++ {
			sx0 := x * sw / dw
			sx1 := (x + 1) * sw / dw
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			var rs, gs, bs, n uint32
			for sy := sy0; sy < sy1; sy++ {
				for sx := sx0; sx < sx1; sx++ {
					p := reader.provRead(minX+sx, minY+sy)
					rs += uint32(p.r)
					gs += uint32(p.g)
					bs += uint32(p.b)
					n++
				}
			}
			if n == 0 {
				n = 1
			}
			o := x * 4
			row[o] = uint8(rs / n)
			row[o+1] = uint8(gs / n)
			row[o+2] = uint8(bs / n)
			row[o+3] = 255
		}
	}
	provParallelRows(sw, sh, dh, scaleRow)
	return dst
}

func provWriteJPEGThumb(img image.Image, dest string, maxSide int) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	thumb := provScaleDown(img, maxSide)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, thumb, &jpeg.Options{Quality: 84}); err != nil {
		return err
	}
	return os.WriteFile(dest, buf.Bytes(), 0o644)
}

// provPlaceholderMP4 is a 1-second 96x170 H.264 placeholder clip (8 frames).
const provPlaceholderMP4Base64 = "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAOFbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAArB0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAGAAAACqAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAQAAABAAAAAAIobWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAAB021pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAZNzdGJsAAAAw3N0c2QAAAAAAAAAAQAAALNhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAGAAqgBIAAAASAAAAAAAAAABFExhdmM2MC4zLjEwMCBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAAOWF2Y0MBZAAM/+EAG2dkAAyscgRGF/kwEQAAAwABAAADABAPFCmEYAEAB2joQ4JSyLD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAGhgAABoYAAAAGHN0dHMAAAAAAAAAAQAAAAgAAAgAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAA4Y3R0cwAAAAAAAAAFAAAAAQAAEAAAAAABAABAAAAAAAEAABgAAAAAAgAAAAAAAAADAAAIAAAAABxzdHNjAAAAAAAAAAEAAAABAAAACAAAAAEAAAA0c3RzegAAAAAAAAAAAAAACAAAAuYAAAAPAAAADQAAAA0AAAANAAAADQAAAA0AAAANAAAAFHN0Y28AAAAAAAAAAQAAA7UAAABhdWR0YQAAAFltZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAACxpbHN0AAAAJKl0b28AAAAcZGF0YQAAAAEAAAAATGF2ZjYwLjMuMTAwAAAACGZyZWUAAANLbWRhdAAAAq8GBf//q9xF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjQgcjMxMDYgZWFhNjhmYSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjMgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0xNiBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgzOjB4MTMzIG1lPXVtaCBzdWJtZT0xMCBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTI0IGNocm9tYV9tZT0xIHRyZWxsaXM9MiA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTUgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz04IGJfcHlyYW1pZD0yIGJfYWRhcHQ9MiBiX2JpYXM9MCBkaXJlY3Q9MyB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTggc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD02MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTM1LjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAvZYiBAAI//qcv4FMU9BTuBGkK9OCvFISTxXdryn0B321FD6cKkSs6AClh3IfV5s8AAAALQZoI7Yh3/4cARsAAAAAJQZ4QZxBD/wTtAAAACQGeGCaId/8G7AAAAAkBnhhGiHf/Bu0AAAAJAZ4YjUh3/wbtAAAACQGeGK1Id/8G7QAAAAkBnhjNSHf/Bu0="

func provPlaceholderMP4() []byte {
	data, err := base64.StdEncoding.DecodeString(provPlaceholderMP4Base64)
	if err != nil || len(data) == 0 {
		return []byte("ftypisom")
	}
	return data
}
