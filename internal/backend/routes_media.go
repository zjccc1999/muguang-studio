package backend

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	mediaMaxUploadBytes = 250 * 1024 * 1024
	mediaMaxBatchFiles  = 50
	// mediaMaxImagePixels bounds decode allocations for uploaded/generated image
	// thumbnails. Real assets top out near 13 MP; 64 MP leaves headroom for
	// 48–50 MP camera files while rejecting decompression bombs before decode.
	mediaMaxImagePixels = 64_000_000
	mediaMaxImageSide   = 16384
)

var (
	mediaCategories     = []string{"character", "scene", "prop", "voice", "other"}
	mediaSaveCategories = []string{"character", "scene", "prop", "other"}
	mediaVideoModes     = []string{"omniref", "first_last", "text"}
	mediaAllowedExt     = map[string]bool{
		".jpg": true, ".jpeg": true, ".png": true, ".webp": true, ".gif": true,
		".mp4": true, ".mov": true, ".webm": true,
		".mp3": true, ".wav": true, ".m4a": true, ".ogg": true, ".flac": true,
	}
	mediaMimeExt = map[string]string{
		"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif",
		"video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
		"audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/mp4": ".m4a",
		"audio/ogg": ".ogg", "audio/flac": ".flac",
	}
	mediaExtMime = map[string]string{
		".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
		".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
		".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".flac": "audio/flac",
	}
	mediaSeedance20Re = regexp.MustCompile(`seedance-2\.0`)
	mediaHTTPURLRe    = regexp.MustCompile(`(?i)^https?://`)
	mediaSaveMu       sync.Mutex
)

const (
	mediaGenJoin = `SELECT g.*, p.title AS project_title, s.code AS shot_code, s.title AS shot_title, u.name AS user_name, e.number AS episode_number
  FROM generations g
  LEFT JOIN projects p ON p.id = g.project_id
  LEFT JOIN shots s ON s.id = g.shot_id
  LEFT JOIN users u ON u.id = g.user_id
  LEFT JOIN episodes e ON e.id = g.episode_id`
	mediaImageJoin = `SELECT ig.*, u.name AS user_name FROM image_generations ig
  LEFT JOIN users u ON u.id = ig.user_id`
	mediaSkillRunJoin = `SELECT r.*, u.name AS user_name, l.name AS llm_channel_name FROM script_runs r
  LEFT JOIN users u ON u.id = r.user_id LEFT JOIN llm_channels l ON l.id = r.llm_channel_id`
)

type mediaHTTPError struct {
	status  int
	message string
}

func (e *mediaHTTPError) Error() string { return e.message }

func mediaErr(status int, message string) error {
	return &mediaHTTPError{status: status, message: message}
}

func (a *App) mediaFailErr(w http.ResponseWriter, err error, fallback string) {
	var he *mediaHTTPError
	if errors.As(err, &he) {
		a.fail(w, he.status, he.message)
		return
	}
	if strings.Contains(strings.ToUpper(err.Error()), "CONSTRAINT") {
		a.fail(w, 400, "数据约束冲突，请检查输入内容")
		return
	}
	logf("[media] %v", err)
	a.fail(w, 500, fallback)
}

// mediaIsAdminAuth mirrors requireAdmin: agent identities owned by an admin
// user are never treated as administrators.
func mediaIsAdminAuth(auth *AuthInfo) bool {
	return auth != nil && !auth.Agent && str(auth.UserRow, "role") == "admin"
}

// mediaCanAccessOwned reports whether auth may read a record owned by ownerID.
// Agents inherit their owner's role check through mediaIsAdminAuth, and rows
// without an owner are visible only to administrators.
func mediaCanAccessOwned(auth *AuthInfo, ownerID any) bool {
	if mediaIsAdminAuth(auth) {
		return true
	}
	if auth == nil || ownerID == nil {
		return false
	}
	return int64(toInt(ownerID, 0)) == rowInt(auth.UserRow, "id")
}

// mediaAuth accepts the agent middleware's injected identity before falling back to cookie/JWT auth.
func (a *App) mediaAuth(w http.ResponseWriter, r *http.Request) (*AuthInfo, bool) {
	if info := authInfoFromContext(r); info != nil {
		return info, true
	}
	return a.requireUser(w, r)
}

func (a *App) mediaEnsureSchema() {
	for _, table := range []string{"generations", "image_generations", "script_runs"} {
		rows, err := a.queryRows(fmt.Sprintf("PRAGMA table_info(%s)", table))
		if err != nil {
			continue
		}
		found := false
		for _, row := range rows {
			if str(row, "name") == "expired_at" {
				found = true
				break
			}
		}
		if !found {
			_, _ = a.execSQL(fmt.Sprintf("ALTER TABLE %s ADD COLUMN expired_at TEXT", table))
		}
	}
	_, _ = a.execSQL(`CREATE TABLE IF NOT EXISTS image_asset_saves (
		generation_id TEXT NOT NULL, folder_id INTEGER NOT NULL DEFAULT 0, category TEXT NOT NULL,
		asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE, created_at TEXT NOT NULL,
		PRIMARY KEY (generation_id, folder_id, category)
	)`)
}

// registerMediaRoutes wires assets, generations, image generations, skills and skill runs.
func (a *App) registerMediaRoutes(mux *http.ServeMux) {
	a.mediaEnsureSchema()

	mux.HandleFunc("GET /api/assets", a.handleMediaAssetList)
	mux.HandleFunc("POST /api/assets", a.handleMediaAssetUpload)
	mux.HandleFunc("POST /api/assets/batch", a.handleMediaAssetBatchUpload)
	mux.HandleFunc("PATCH /api/assets/{id}", a.handleMediaAssetPatch)
	mux.HandleFunc("DELETE /api/assets/{id}", a.handleMediaAssetDelete)

	mux.HandleFunc("GET /api/generations", a.handleMediaGenerationList)
	mux.HandleFunc("POST /api/generations", a.handleMediaGenerationCreate)
	mux.HandleFunc("GET /api/generations/{id}", a.handleMediaGenerationGet)
	mux.HandleFunc("POST /api/generations/{id}/cancel", a.handleMediaGenerationCancel)
	mux.HandleFunc("POST /api/generations/{id}/retry", a.handleMediaGenerationRetry)
	mux.HandleFunc("DELETE /api/generations/{id}", a.handleMediaGenerationDelete)

	mux.HandleFunc("GET /api/shots/{id}/generations", a.handleMediaShotGenerations)

	mux.HandleFunc("GET /api/image-generations", a.handleMediaImageGenerationList)
	mux.HandleFunc("POST /api/image-generations", a.handleMediaImageGenerationCreate)
	mux.HandleFunc("GET /api/image-generations/{id}", a.handleMediaImageGenerationGet)
	mux.HandleFunc("POST /api/image-generations/{id}/cancel", a.handleMediaImageGenerationCancel)
	mux.HandleFunc("POST /api/image-generations/{id}/retry", a.handleMediaImageGenerationRetry)
	mux.HandleFunc("POST /api/image-generations/{id}/save-asset", a.handleMediaImageGenerationSaveAsset)
	mux.HandleFunc("DELETE /api/image-generations/{id}", a.handleMediaImageGenerationDelete)

	mux.HandleFunc("GET /api/skills", a.handleMediaSkillsList)
	mux.HandleFunc("GET /api/projects/{id}/skill-runs", a.handleMediaSkillRunList)
	mux.HandleFunc("POST /api/projects/{id}/skill-runs", a.handleMediaSkillRunCreate)
	mux.HandleFunc("GET /api/skill-runs/{id}", a.handleMediaSkillRunGet)
	mux.HandleFunc("POST /api/skill-runs/{id}/cancel", a.handleMediaSkillRunCancel)
	mux.HandleFunc("POST /api/skill-runs/{id}/retry", a.handleMediaSkillRunRetry)
	mux.HandleFunc("DELETE /api/skill-runs/{id}", a.handleMediaSkillRunDelete)
}

// ---------- generic helpers ----------

func mediaMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

func mediaSlice(v any) []any {
	if a, ok := v.([]any); ok {
		return a
	}
	return nil
}

func mediaJSString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case json.Number:
		return x.String()
	default:
		return fmt.Sprint(x)
	}
}

func mediaTruthy(v any) bool {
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
	default:
		return true
	}
}

func mediaJSStringOr(v any, fallback string) string {
	if !mediaTruthy(v) {
		return fallback
	}
	return mediaJSString(v)
}

func mediaStrictEqual(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case string:
		y, ok := b.(string)
		return ok && x == y
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	default:
		return false
	}
}

func mediaStrictStrEqual(v any, target string) bool {
	s, ok := v.(string)
	return ok && s == target
}

func mediaListHasString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func mediaStringList(v any) []string {
	out := []string{}
	switch x := v.(type) {
	case []any:
		for _, item := range x {
			out = append(out, mediaJSString(item))
		}
	case []string:
		out = append(out, x...)
	}
	return out
}

func mediaNumber(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, !math.IsNaN(x) && !math.IsInf(x, 0)
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

func mediaEscapeLike(s string) string { return escapeLike(s) }

func mediaRowID(row Row, key string) any {
	if row == nil || row[key] == nil {
		return nil
	}
	n := rowInt(row, key)
	if n == 0 {
		return nil
	}
	return n
}

func mediaRowAny(row Row, key string) any {
	if row == nil {
		return nil
	}
	if v, ok := row[key]; ok && v != nil {
		return v
	}
	return nil
}

func mediaWithinStrict(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return true
}

func mediaContainedPath(root, rel string) string {
	if strings.TrimSpace(rel) == "" || filepath.IsAbs(rel) {
		return ""
	}
	clean := filepath.Clean(rel)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return ""
	}
	rootAbs := absClean(root)
	full := filepath.Join(rootAbs, clean)
	if !mediaWithinStrict(rootAbs, full) {
		return ""
	}
	// Reject any existing symlink component (including intermediate directories).
	realRoot := rootAbs
	if resolved, err := filepath.EvalSymlinks(rootAbs); err == nil {
		realRoot = resolved
	}
	cur := realRoot
	for _, part := range strings.Split(filepath.Clean(clean), string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if err != nil {
			if os.IsNotExist(err) {
				break
			}
			return ""
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return ""
		}
	}
	return full
}

func (a *App) mediaURLToPath(mediaURL string) string {
	if strings.HasPrefix(mediaURL, "/media/") {
		rel := strings.TrimPrefix(mediaURL, "/media/")
		if idx := strings.IndexByte(rel, '?'); idx >= 0 {
			rel = rel[:idx]
		}
		decoded, err := url.PathUnescape(rel)
		if err != nil {
			return ""
		}
		return mediaContainedPath(a.StorageDir, filepath.FromSlash(decoded))
	}
	if strings.HasPrefix(mediaURL, "/seed/") {
		rel := strings.TrimPrefix(mediaURL, "/seed/")
		if idx := strings.IndexByte(rel, '?'); idx >= 0 {
			rel = rel[:idx]
		}
		root := filepath.Join(a.Root, "server", "seed-assets")
		return mediaContainedPath(root, filepath.FromSlash(rel))
	}
	return ""
}

func (a *App) mediaStorageFile(local string) string {
	local = strings.TrimSpace(local)
	if local == "" {
		return ""
	}
	if strings.HasPrefix(local, "/media/") {
		return a.mediaURLToPath(local)
	}
	if filepath.IsAbs(local) {
		clean := filepath.Clean(local)
		if mediaWithinStrict(absClean(a.StorageDir), clean) {
			return clean
		}
		return ""
	}
	return mediaContainedPath(a.StorageDir, filepath.FromSlash(local))
}

func mediaFileExists(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

func mediaRemoveFile(p string) {
	if p != "" && mediaFileExists(p) {
		_ = os.Remove(p)
	}
}

func (a *App) mediaFreshUser(id int64) any {
	row, ok, err := a.queryRow("SELECT * FROM users WHERE id = ?", id)
	if err != nil || !ok {
		return nil
	}
	return mapUser(row, false)
}

// ---------- model helpers ----------

func mediaChannelModels(channel Row, kind string) []any {
	arr := mediaSlice(jsonValue(str(channel, "models_json"), []any{}))
	out := []any{}
	for _, item := range arr {
		m := mediaMap(item)
		if m == nil {
			continue
		}
		if kind == "video" {
			mk := "video"
			if kv, ok := m["kind"]; ok && mediaTruthy(kv) {
				mk = mediaJSString(kv)
			}
			if mk == "video" {
				out = append(out, m)
			}
			continue
		}
		if mediaStrictStrEqual(m["kind"], kind) {
			out = append(out, m)
		}
	}
	return out
}

func mediaFindModel(models []any, matchKey, matchID string) map[string]any {
	for _, item := range models {
		m := mediaMap(item)
		if m != nil && mediaStrictStrEqual(m["key"], matchKey) {
			return m
		}
	}
	for _, item := range models {
		m := mediaMap(item)
		if m != nil && mediaStrictStrEqual(m["id"], matchID) {
			return m
		}
	}
	return nil
}

func mediaModelName(model map[string]any) string {
	if model == nil {
		return ""
	}
	return mediaJSString(model["name"])
}

func mediaResolveModelID(model map[string]any, mode string) string {
	raw := mediaJSString(model["id"])
	if raw == "" {
		raw = mediaJSString(model["modelId"])
	}
	task := "multi"
	if mode == "text" {
		task = "t2v"
	} else if mode == "first_last" {
		task = "i2v"
	}
	return strings.ReplaceAll(raw, "{task}", task)
}

// mediaVideoRateNumber reads a per-second rate from decoded JSON or Go-built maps.
func mediaVideoRateNumber(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case float32:
		return float64(x)
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case json.Number:
		if f, err := x.Float64(); err == nil {
			return f
		}
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(x), 64); err == nil {
			return f
		}
	}
	return 0
}

// mediaResolutionTable normalizes a resolution→price map decoded from JSON or built in Go.
func mediaResolutionTable(raw any) map[string]any {
	switch t := raw.(type) {
	case map[string]any:
		return t
	case map[string]float64:
		table := make(map[string]any, len(t))
		for k, v := range t {
			table[k] = v
		}
		return table
	case map[string]int:
		table := make(map[string]any, len(t))
		for k, v := range t {
			table[k] = float64(v)
		}
		return table
	}
	return nil
}

// mediaResolutionLookup finds the price for resolution (case-insensitive) in a resolution table.
func mediaResolutionLookup(raw any, resolution string) (float64, bool) {
	res := strings.ToUpper(strings.TrimSpace(resolution))
	if res == "" {
		return 0, false
	}
	for k, v := range mediaResolutionTable(raw) {
		if strings.ToUpper(strings.TrimSpace(k)) == res {
			return mediaVideoRateNumber(v), true
		}
	}
	return 0, false
}

func mediaSanitizePrice(price float64) float64 {
	if math.IsNaN(price) || math.IsInf(price, 0) || price < 0 {
		return 0
	}
	if price > 1000000 {
		return 1000000
	}
	return price
}

// mediaVideoBilledPerVideo reports whether a video model charges one flat CNY price per
// generated video (按条) instead of per second. Upstream models such as Seedance 2.6 特价版
// bill the same amount for every duration from 4 to 30 seconds, so duration must not scale it.
func mediaVideoBilledPerVideo(model map[string]any) bool {
	if model == nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(mediaJSString(model["billingUnit"]))) {
	case "video", "generation":
		return true
	}
	return false
}

// mediaVideoOptionalRate parses a numeric model field; ok is false when the value is absent or
// not a number, so callers can tell "not configured" apart from a legitimate zero.
func mediaVideoOptionalRate(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case float32:
		return float64(x), true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f, err == nil
	}
	return 0, false
}

// mediaVideoRefTierConfigured reports whether a model publishes a separate per-second tier for
// generations that carry a reference video. A missing or invalid flat rate disables the tier so
// legacy models keep pricing from pricePerSecond alone.
func mediaVideoRefTierConfigured(model map[string]any) bool {
	if model == nil {
		return false
	}
	price, ok := mediaVideoOptionalRate(model["pricePerSecondWithVideoRef"])
	return ok && !math.IsNaN(price) && !math.IsInf(price, 0) && price >= 0
}

// mediaVideoUnitPrice resolves the per-second CNY rate for a model at the given resolution.
// pricePerSecondByResolution (keys case-insensitive) overrides the flat pricePerSecond; a
// missing entry for the requested resolution falls back to the flat rate. When withVideoRef is
// true and the model configures a reference-video tier (Seedance 2.5 按秒折扣版 prices 480P–4K
// higher once a reference video is attached), the *WithVideoRef table and flat rate are used.
func mediaVideoUnitPrice(model map[string]any, resolution string, withVideoRef ...bool) float64 {
	useRef := len(withVideoRef) > 0 && withVideoRef[0] && mediaVideoRefTierConfigured(model)
	flatKey, tableKey := "pricePerSecond", "pricePerSecondByResolution"
	if useRef {
		flatKey, tableKey = "pricePerSecondWithVideoRef", "pricePerSecondByResolutionWithVideoRef"
	}
	price := toFloat(model[flatKey], 0)
	if rate, ok := mediaResolutionLookup(model[tableKey], resolution); ok {
		price = rate
	}
	return mediaSanitizePrice(price)
}

// mediaVideoHasVideoRef reports whether the cleaned references include a video clip.
func mediaVideoHasVideoRef(refs []map[string]any) bool {
	for _, ref := range refs {
		if strings.EqualFold(strings.TrimSpace(mediaJSString(ref["mediaType"])), "video") {
			return true
		}
	}
	return false
}

// mediaVideoFlatPrice resolves the CNY price of one generated video for a per-video model.
// pricePerVideoByResolution (keys case-insensitive) overrides the flat pricePerVideo.
func mediaVideoFlatPrice(model map[string]any, resolution string) float64 {
	price := toFloat(model["pricePerVideo"], 0)
	if rate, ok := mediaResolutionLookup(model["pricePerVideoByResolution"], resolution); ok {
		price = rate
	}
	return mediaSanitizePrice(price)
}

func mediaVideoPrice(model map[string]any, duration int, resolution ...string) (float64, int64) {
	res := ""
	if len(resolution) > 0 {
		res = resolution[0]
	}
	return mediaVideoPriceWithVideoRef(model, duration, res, false)
}

// mediaVideoPriceWithVideoRef prices one generation. withVideoRef selects the reference-video
// tier on models that publish one; per-video (按条) models ignore it.
func mediaVideoPriceWithVideoRef(model map[string]any, duration int, resolution string, withVideoRef bool) (float64, int64) {
	var raw float64
	if mediaVideoBilledPerVideo(model) {
		// 按条计费：上游 4–30 秒同价，时长不参与计算。
		raw = mediaVideoFlatPrice(model, resolution)
	} else {
		price := mediaVideoUnitPrice(model, resolution, withVideoRef)
		minSec, maxSec := mediaDurationBounds(model)
		if duration < minSec {
			duration = minSec
		}
		if duration > maxSec {
			duration = maxSec
		}
		raw = price * float64(duration)
	}
	if math.IsNaN(raw) || math.IsInf(raw, 0) || raw > 1000000 {
		raw = 1000000
	}
	cost := math.Round(raw*100) / 100
	// cost is already rounded to whole cents; round again instead of Ceil so binary noise
	// (e.g. 6.2*100 = 620.0000000000001) never adds a phantom credit.
	return cost, int64(math.Round(cost * 100))
}

const mediaMinVideoDuration = 4

// mediaDurationBounds returns the inclusive whole-second [4, max] range a video model accepts.
// Durations are continuous from 4 seconds up to the largest configured value; a missing, empty,
// invalid or below-minimum durations list falls back to 4–60 seconds.
func mediaDurationBounds(model map[string]any) (int, int) {
	const defaultMax = 60
	if model == nil {
		return mediaMinVideoDuration, defaultMax
	}
	raw := model["durations"]
	list := mediaSlice(raw)
	switch xs := raw.(type) {
	case []int:
		list = make([]any, len(xs))
		for i, v := range xs {
			list[i] = v
		}
	case []int64:
		list = make([]any, len(xs))
		for i, v := range xs {
			list[i] = v
		}
	case []float64:
		list = make([]any, len(xs))
		for i, v := range xs {
			list[i] = v
		}
	}
	maxSec := 0
	for _, item := range list {
		f, ok := mediaNumber(item)
		if !ok || f < 1 || math.IsNaN(f) || math.IsInf(f, 0) {
			continue
		}
		if whole := int(math.Floor(f)); whole > maxSec {
			maxSec = whole
		}
	}
	if maxSec < mediaMinVideoDuration {
		return mediaMinVideoDuration, defaultMax
	}
	return mediaMinVideoDuration, maxSec
}

func mediaDurationAllowed(model map[string]any, duration int) bool {
	minSec, maxSec := mediaDurationBounds(model)
	return duration >= minSec && duration <= maxSec
}

func mediaClampDuration(model map[string]any, duration int) int {
	minSec, maxSec := mediaDurationBounds(model)
	if duration < minSec {
		return minSec
	}
	if duration > maxSec {
		return maxSec
	}
	return duration
}

// mediaRequestDuration parses the request duration strictly: whole seconds only.
func mediaRequestDuration(v any) (int, bool) {
	const maxSecondsInput = 1 << 30
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) || x != math.Trunc(x) || x < -maxSecondsInput || x > maxSecondsInput {
			return 0, false
		}
		return int(x), true
	case int:
		return x, true
	case int64:
		if x < -maxSecondsInput || x > maxSecondsInput {
			return 0, false
		}
		return int(x), true
	case json.Number:
		n, err := x.Int64()
		if err != nil || n < -maxSecondsInput || n > maxSecondsInput {
			return 0, false
		}
		return int(n), true
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0, false
		}
		n, err := strconv.Atoi(s)
		if err != nil {
			return 0, false
		}
		return n, true
	default:
		return 0, false
	}
}

func mediaImagePrice(model map[string]any, resolution string) (float64, int64) {
	price := 0.0
	hasPrice := false
	if byRes, ok := model["priceByResolution"].(map[string]any); ok {
		if v, exists := byRes[resolution]; exists && v != nil {
			price = toFloat(v, 0)
			hasPrice = true
		}
	}
	if !hasPrice {
		if v, exists := model["price"]; exists && v != nil {
			price = toFloat(v, 0)
		}
	}
	if price < 0 || math.IsNaN(price) || math.IsInf(price, 0) {
		price = 0
	}
	if price > 1000000 {
		price = 1000000
	}
	cost := math.Round(price*1000) / 1000
	credits := int64(math.Ceil(cost * 100))
	return cost, credits
}

// mediaRefAssetIDs collects unique, valid asset ids from the capped ref slice in encounter order.
func mediaRefAssetIDs(arr []any, limit int) []int64 {
	ids := make([]int64, 0, limit)
	seen := make(map[int64]struct{}, limit)
	for i := 0; i < limit; i++ {
		obj := mediaMap(arr[i])
		if obj == nil || !mediaTruthy(obj["assetId"]) {
			continue
		}
		id := int64(toInt(obj["assetId"], 0))
		if id <= 0 {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	return ids
}

func mediaRefAssetQuery(n int) string {
	var b strings.Builder
	b.Grow(len("SELECT * FROM assets WHERE id IN ()") + 2*n)
	b.WriteString("SELECT * FROM assets WHERE id IN (")
	for i := 0; i < n; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteByte('?')
	}
	b.WriteByte(')')
	return b.String()
}

func (a *App) mediaCleanRefs(raw any, requireAssets bool) ([]map[string]any, error) {
	arr, ok := raw.([]any)
	if !ok {
		return nil, mediaErr(400, "references 必须是数组")
	}
	limit := len(arr)
	if limit > 60 {
		limit = 60
	}
	ids := mediaRefAssetIDs(arr, limit)
	assetsByID := make(map[int64]Row, len(ids))
	if len(ids) > 0 {
		args := make([]any, len(ids))
		for i, id := range ids {
			args[i] = id
		}
		rows, err := a.queryRows(mediaRefAssetQuery(len(ids)), args...)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			assetsByID[rowInt(row, "id")] = row
		}
	}
	out := make([]map[string]any, 0, limit)
	for i := 0; i < limit; i++ {
		obj := mediaMap(arr[i])
		if obj == nil {
			continue
		}
		var asset Row
		if mediaTruthy(obj["assetId"]) {
			if id := int64(toInt(obj["assetId"], 0)); id > 0 {
				asset = assetsByID[id]
			}
		}
		if asset != nil {
			ref := map[string]any{
				"assetId": rowInt(asset, "id"), "name": str(asset, "name"), "mediaType": str(asset, "type"),
				"category": str(asset, "category"), "filePath": str(asset, "file_path"), "url": str(asset, "file_path"),
				"mime": str(asset, "mime"), "size": rowInt(asset, "size"),
			}
			if slot, ok := obj["slot"].(string); ok {
				if slot == "last" {
					ref["slot"] = "last"
				} else if slot == "first" {
					ref["slot"] = "first"
				}
			}
			out = append(out, ref)
			continue
		}
		if !requireAssets {
			rawURL, _ := obj["url"].(string)
			if mediaHTTPURLRe.MatchString(rawURL) {
				mediaType := "image"
				if mt, ok := obj["mediaType"].(string); ok && (mt == "image" || mt == "video" || mt == "audio") {
					mediaType = mt
				}
				ref := map[string]any{
					"name":      mediaJSStringOr(obj["name"], "远程参考素材"),
					"mediaType": mediaType,
					"url":       rawURL,
					"mime":      mediaJSString(obj["mime"]),
				}
				if slot, exists := obj["slot"]; exists && slot != nil {
					ref["slot"] = slot
				}
				out = append(out, ref)
			}
		}
	}
	return out, nil
}

func mediaFilterRefs(refs []map[string]any, mediaType string) []map[string]any {
	out := []map[string]any{}
	for _, ref := range refs {
		if mt, _ := ref["mediaType"].(string); mt == mediaType {
			out = append(out, ref)
		}
	}
	return out
}

func mediaLogs(entries ...[2]string) []map[string]any {
	out := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		out = append(out, map[string]any{"at": entry[0], "level": "info", "message": entry[1]})
	}
	return out
}

func mediaParseJSONBody(r *http.Request) (map[string]any, error) {
	body, err := readJSONMap(r)
	if err != nil {
		return nil, mediaErr(400, "请求体格式错误")
	}
	return body, nil
}

// ---------- generations ----------

func mediaMapGenerationWithRetention(row Row) map[string]any {
	m := mapGeneration(row)
	if m == nil {
		return nil
	}
	m["expiredAt"] = nullableString(row, "expired_at")
	return m
}

func (a *App) mediaGetGenerationFull(id string) (map[string]any, error) {
	row, ok, err := a.queryRow(mediaGenJoin+" WHERE g.id = ?", id)
	if err != nil || !ok {
		return nil, err
	}
	return mediaMapGenerationWithRetention(row), nil
}

type mediaGenerationFilter struct {
	ShotID         int
	ProjectID      int
	UserID         int
	Status         string
	Search         string
	Limit          int
	IncludeDetails bool
}

func mediaGenerationWhere(f mediaGenerationFilter) (string, []any) {
	where := []string{}
	params := []any{}
	if f.ShotID > 0 {
		where = append(where, "g.shot_id = ?")
		params = append(params, f.ShotID)
	}
	if f.ProjectID > 0 {
		where = append(where, "g.project_id = ?")
		params = append(params, f.ProjectID)
	}
	if f.Status != "" {
		if f.Status == "active" {
			where = append(where, "g.status IN ('queued','submitting','processing')")
		} else {
			where = append(where, "g.status = ?")
			params = append(params, f.Status)
		}
	}
	if f.UserID > 0 {
		where = append(where, "g.user_id = ?")
		params = append(params, f.UserID)
	}
	if f.Search != "" {
		q := "%" + mediaEscapeLike(f.Search) + "%"
		where = append(where, "(g.prompt LIKE ? ESCAPE '\\' OR g.model_name LIKE ? ESCAPE '\\' OR g.id LIKE ? ESCAPE '\\' OR IFNULL(p.title,'') LIKE ? ESCAPE '\\' OR IFNULL(s.title,'') LIKE ? ESCAPE '\\' OR IFNULL(g.provider_task_id,'') LIKE ? ESCAPE '\\')")
		params = append(params, q, q, q, q, q, q)
	}
	clause := ""
	if len(where) > 0 {
		clause = " WHERE " + strings.Join(where, " AND ")
	}
	return clause, params
}

func mediaGenerationLimit(limit int) int {
	if limit < 1 {
		limit = 1
	}
	if limit > 200 {
		limit = 200
	}
	return limit
}

func (a *App) mediaListGenerations(f mediaGenerationFilter) ([]map[string]any, error) {
	clause, params := mediaGenerationWhere(f)
	limit := mediaGenerationLimit(f.Limit)
	columns := `g.id, g.project_id, g.episode_id, g.shot_id, g.user_id, g.channel_id,
    g.channel_name, g.provider, g.model_id, g.model_key, g.model_name, g.mode, g.prompt, g.duration,
    g.resolution, g.ratio, g.status, g.progress, g.stage, g.provider_task_id, g.video_url,
    g.thumb_url, g.error_message, g.cost_estimate, g.actual_cost, g.currency, g.credits_charged,
    g.refunded, g.elapsed_ms, g.created_at, g.started_at, g.completed_at, g.updated_at, g.expired_at`
	query := mediaGenJoin
	if !f.IncludeDetails {
		query = strings.Replace(query, "SELECT g.*", "SELECT "+columns, 1)
	}
	query += clause + " ORDER BY g.created_at DESC, g.rowid DESC LIMIT " + strconv.Itoa(limit)
	rows, err := a.queryRows(query, params...)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		out = append(out, mediaMapGenerationWithRetention(row))
	}
	return out, nil
}

// mediaListGenerationsFast returns the same rows and JSON shape as
// mediaListGenerations (same filter, order and limit clamp; pinned by
// TestPerf20FastPathParity) but scans straight into typed structs and passes
// the JSON columns through without a decode/re-encode round-trip.
func (a *App) mediaListGenerationsFast(f mediaGenerationFilter) ([]perfGenerationDTO, error) {
	clause, params := mediaGenerationWhere(f)
	limit := mediaGenerationLimit(f.Limit)
	cols := perfGenerationDetailCols
	if !f.IncludeDetails {
		cols = perfGenerationSlimCols
	}
	query := "SELECT " + cols + perfGenerationFrom + clause + " ORDER BY g.created_at DESC, g.rowid DESC LIMIT " + strconv.Itoa(limit)
	return perfQueryFast(a, query, scanPerfGeneration, params...)
}

// mediaTaskStats aggregates all task counters in one table scan instead of five
// separate COUNT round-trips.
func (a *App) mediaTaskStats(table string) (map[string]any, error) {
	row, ok, err := a.queryRow(`SELECT COUNT(*) AS total,
		COALESCE(SUM(CASE WHEN status IN ('queued','submitting','processing') THEN 1 ELSE 0 END), 0) AS active,
		COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded,
		COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
		COALESCE(SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END), 0) AS canceled
		FROM ` + table)
	if err != nil {
		return nil, err
	}
	if !ok {
		return map[string]any{"total": int64(0), "active": int64(0), "succeeded": int64(0), "failed": int64(0), "canceled": int64(0)}, nil
	}
	return map[string]any{
		"total": rowInt(row, "total"), "active": rowInt(row, "active"), "succeeded": rowInt(row, "succeeded"),
		"failed": rowInt(row, "failed"), "canceled": rowInt(row, "canceled"),
	}, nil
}

func (a *App) mediaGenerationStats() (map[string]any, error) {
	return a.mediaTaskStats("generations")
}

func (a *App) handleMediaGenerationList(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	filter := mediaGenerationFilter{IncludeDetails: q.Get("includeDetails") != "false", Limit: 60}
	if v := q.Get("shotId"); v != "" {
		filter.ShotID = toInt(v, 0)
	}
	if v := q.Get("projectId"); v != "" {
		filter.ProjectID = toInt(v, 0)
	}
	if mediaIsAdminAuth(auth) {
		if v := q.Get("userId"); v != "" {
			filter.UserID = toInt(v, 0)
		}
	} else {
		filter.UserID = int(rowInt(auth.UserRow, "id"))
	}
	filter.Status = q.Get("status")
	filter.Search = q.Get("search")
	if v := q.Get("limit"); v != "" {
		filter.Limit = toInt(v, 60)
	}
	generations, err := a.mediaListGenerationsFast(filter)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	stats, err := a.mediaGenerationStats()
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.json(w, 200, map[string]any{"generations": generations, "stats": stats})
}

func (a *App) handleMediaGenerationCreate(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	b, err := mediaParseJSONBody(r)
	if err != nil {
		a.mediaFailErr(w, err, "请求体格式错误")
		return
	}
	channelRow, found, err := a.queryRow("SELECT * FROM channels WHERE id = ?", toInt(b["channelId"], 0))
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 400, "请选择可用的 API 渠道")
		return
	}
	if !rowBool(channelRow, "enabled") {
		a.fail(w, 400, "所选 API 渠道已停用，请更换渠道或前往管理后台启用")
		return
	}
	provider := str(channelRow, "provider")
	if provider != "seedance" && provider != "ark" && provider != "openai_video" && provider != "demo" {
		a.fail(w, 400, "所选渠道协议暂不支持提交任务")
		return
	}
	if provider != "demo" && str(channelRow, "api_key_enc") == "" {
		a.fail(w, 400, "所选 API 渠道尚未配置 API Key，请先在管理后台完善渠道配置")
		return
	}
	models := mediaChannelModels(channelRow, "video")
	modelKey := mediaJSString(b["modelKey"])
	model := mediaFindModel(models, modelKey, modelKey)
	if model == nil {
		a.fail(w, 400, "所选模型不存在，请重新选择 API 渠道")
		return
	}
	mode := mediaJSStringOr(b["mode"], "text")
	if !mediaListHasString(mediaVideoModes, mode) {
		a.fail(w, 400, "无效的创作模式")
		return
	}
	modelName := mediaModelName(model)
	if !mediaListHasString(mediaStringList(model["modes"]), mode) {
		a.fail(w, 400, fmt.Sprintf("模型「%s」不支持所选创作模式", modelName))
		return
	}
	prompt := strings.TrimSpace(mediaJSStringOr(b["prompt"], ""))
	if utf8.RuneCountInString(prompt) < 2 {
		a.fail(w, 400, "请填写画面描述（至少 2 个字）")
		return
	}
	if utf8.RuneCountInString(prompt) > 8000 {
		a.fail(w, 400, "画面描述不能超过 8000 个字符")
		return
	}
	negativePrompt := truncateRunes(strings.TrimSpace(mediaJSStringOr(b["negativePrompt"], "")), 2000)
	duration, durationOK := mediaRequestDuration(b["duration"])
	if !durationOK || !mediaDurationAllowed(model, duration) {
		minSec, maxSec := mediaDurationBounds(model)
		a.fail(w, 400, fmt.Sprintf("模型「%s」支持 %d–%d 秒时长", modelName, minSec, maxSec))
		return
	}
	resolution := strings.ToUpper(mediaJSStringOr(b["resolution"], ""))
	if !mediaListHasString(mediaStringList(model["resolutions"]), resolution) {
		a.fail(w, 400, fmt.Sprintf("模型「%s」不支持 %s 分辨率", modelName, resolution))
		return
	}
	ratio := mediaJSStringOr(b["ratio"], "")
	if !mediaListHasString(mediaStringList(model["ratios"]), ratio) {
		a.fail(w, 400, fmt.Sprintf("模型「%s」不支持 %s 画幅", modelName, ratio))
		return
	}

	resolvedModelID := mediaResolveModelID(model, mode)
	refs := []map[string]any{}
	if mode != "text" {
		rawRefs := any([]any{})
		if v, exists := b["references"]; exists && v != nil {
			rawRefs = v
		} else {
			rawRefs = []any{}
		}
		if arr, ok := rawRefs.([]any); ok {
			rawRefs = arr
		} else {
			rawRefs = []any{}
		}
		refs, err = a.mediaCleanRefs(rawRefs, false)
		if err != nil {
			a.mediaFailErr(w, err, "服务器内部错误")
			return
		}
		if mode == "omniref" {
			if len(refs) < 1 {
				a.fail(w, 400, "全能参考模式至少需要上传或选择一个参考素材")
				return
			}
			if provider == "seedance" && mediaSeedance20Re.MatchString(resolvedModelID) {
				images, videos, audios := 0, 0, 0
				for _, ref := range refs {
					switch ref["mediaType"] {
					case "image":
						images++
					case "video":
						videos++
					case "audio":
						audios++
					}
				}
				if images > 9 || videos > 3 || audios > 3 {
					a.fail(w, 400, "Seedance 2.0 最多支持 9 张参考图、3 段参考视频、3 段参考音频")
					return
				}
			}
		}
		if mode == "first_last" {
			images := mediaFilterRefs(refs, "image")
			if len(images) < 1 {
				a.fail(w, 400, "首尾帧模式至少需要一张首帧图片")
				return
			}
			if len(images) > 2 {
				a.fail(w, 400, "首尾帧模式最多支持首帧与尾帧两张图片")
				return
			}
			mapped := make([]map[string]any, 0, len(images))
			for i, ref := range images {
				copied := map[string]any{}
				for k, v := range ref {
					copied[k] = v
				}
				if i == 0 {
					copied["slot"] = "first"
				} else {
					copied["slot"] = "last"
				}
				mapped = append(mapped, copied)
			}
			refs = mapped
		}
	}
	voice := truncateRunes(strings.TrimSpace(mediaJSStringOr(b["voice"], "")), 100)

	var shot Row
	if mediaTruthy(b["shotId"]) {
		row, ok, err := a.queryRow("SELECT * FROM shots WHERE id = ?", toInt(b["shotId"], 0))
		if err != nil {
			a.mediaFailErr(w, err, "服务器内部错误")
			return
		}
		if !ok {
			a.fail(w, 404, "片段不存在")
			return
		}
		shot = row
	}
	var project Row
	var episodeID any
	if shot != nil {
		ep, ok, err := a.queryRow("SELECT * FROM episodes WHERE id = ?", rowInt(shot, "episode_id"))
		if err != nil {
			a.mediaFailErr(w, err, "服务器内部错误")
			return
		}
		if ok {
			episodeID = rowInt(ep, "id")
			p, pok, perr := a.queryRow("SELECT * FROM projects WHERE id = ?", rowInt(ep, "project_id"))
			if perr != nil {
				a.mediaFailErr(w, perr, "服务器内部错误")
				return
			}
			if pok {
				project = p
			}
		}
	} else if mediaTruthy(b["projectId"]) {
		p, pok, perr := a.queryRow("SELECT * FROM projects WHERE id = ?", toInt(b["projectId"], 0))
		if perr != nil {
			a.mediaFailErr(w, perr, "服务器内部错误")
			return
		}
		if pok {
			project = p
		}
	}

	costEstimate, creditsCharged := mediaVideoPriceWithVideoRef(model, duration, resolution, mode == "omniref" && mediaVideoHasVideoRef(refs))
	genID := newID("gen")
	now := nowISO()
	userID := rowInt(auth.UserRow, "id")
	channelID := rowInt(channelRow, "id")
	channelName := str(channelRow, "channel_name")
	if channelName == "" {
		channelName = str(channelRow, "name")
	}
	generateAudio := true
	if opts := mediaMap(b["options"]); opts != nil {
		if v, exists := opts["generateAudio"]; exists && v == false {
			generateAudio = false
		}
	}
	if v, exists := model["supportsAudio"]; exists && v == false {
		generateAudio = false
	}
	optionsJSON := jsonText(map[string]any{"generateAudio": generateAudio})
	modelKeyStr := mediaJSString(model["key"])
	logsJSON := jsonText(mediaLogs([2]string{now, fmt.Sprintf("任务已创建，渠道：%s，模型：%s", channelName, modelName)}))

	err = a.withTx(func(tx *sql.Tx) error {
		var credits int64
		if err := tx.QueryRow("SELECT credits FROM users WHERE id = ?", userID).Scan(&credits); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return mediaErr(402, fmt.Sprintf("可用算力不足，本次预计需要 %d 算力", creditsCharged))
			}
			return err
		}
		if credits < creditsCharged {
			return mediaErr(402, fmt.Sprintf("可用算力不足，本次预计需要 %d 算力", creditsCharged))
		}
		if creditsCharged > 0 {
			if _, err := tx.Exec("UPDATE users SET credits = credits - ?, updated_at = ? WHERE id = ?", creditsCharged, now, userID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, negative_prompt, duration, resolution, ratio, references_json, voice, options_json, status, progress, stage, cost_estimate, currency, credits_charged, logs_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '排队中', ?, 'CNY', ?, ?, ?, ?)`,
			genID, mediaRowID(project, "id"), episodeID, mediaRowID(shot, "id"), userID, channelID, channelName, provider,
			resolvedModelID, modelKeyStr, modelName, mode, prompt, negativePrompt, duration, resolution, ratio, jsonText(refs), voice,
			optionsJSON, costEstimate, creditsCharged, logsJSON, now, now); err != nil {
			return err
		}
		if shot != nil {
			shotRefs := jsonText(refs)
			if mode == "first_last" {
				shotRefs = "[]"
			}
			firstRef := jsonText("")
			lastRef := jsonText("")
			if mode == "first_last" {
				if len(refs) > 0 {
					firstRef = jsonText(refs[0])
				}
				if len(refs) > 1 {
					lastRef = jsonText(refs[1])
				}
			}
			if _, err := tx.Exec(`UPDATE shots SET channel_id = ?, model_id = ?, mode = ?, ratio = ?, duration = ?, resolution = ?, prompt = ?, negative_prompt = ?, voice = ?, references_json = ?, first_ref_json = ?, last_ref_json = ?, status = 'generating', updated_at = ? WHERE id = ?`,
				channelID, modelKeyStr, mode, ratio, duration, resolution, prompt, negativePrompt, voice,
				shotRefs, firstRef, lastRef, now, rowInt(shot, "id")); err != nil {
				return err
			}
		}
		if project != nil {
			if _, err := tx.Exec("UPDATE projects SET updated_at = ? WHERE id = ?", now, rowInt(project, "id")); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.logActivity(auth.UserRow, "提交视频生成任务", "generation", genID,
		fmt.Sprintf("%s · %s · %ds · %s · %s", channelName, modelName, duration, resolution, ratio), a.clientIP(r))
	generation, err := a.mediaGetGenerationFull(genID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.kickGeneration(genID)
	a.json(w, 201, map[string]any{"generation": generation})
}

func (a *App) handleMediaGenerationGet(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	generation, err := a.mediaGetGenerationFull(id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if generation == nil {
		a.fail(w, 404, "任务不存在")
		return
	}
	if !mediaCanAccessOwned(auth, generation["userId"]) {
		a.fail(w, 404, "任务不存在")
		return
	}
	a.json(w, 200, map[string]any{"generation": generation, "user": a.mediaFreshUser(rowInt(auth.UserRow, "id"))})
}

func (a *App) handleMediaGenerationCancel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	row, found, err := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "任务不存在")
		return
	}
	userID := rowInt(auth.UserRow, "id")
	if !mediaIsAdminAuth(auth) && rowInt(row, "user_id") != userID {
		a.fail(w, 403, "无权取消该任务")
		return
	}
	status := str(row, "status")
	var message string
	switch {
	case status == "queued":
		a.cancelGeneration(id)
		message = "任务已取消，算力已退回"
	case str(row, "provider") == "demo" && (status == "processing" || status == "submitting"):
		a.cancelGeneration(id)
		message = "任务已取消，算力已退回"
	case status == "processing" || status == "submitting":
		a.fail(w, 409, "外部渠道任务已提交，通常无法中途取消；请等待其完成或失败后重试")
		return
	default:
		a.fail(w, 409, "任务已处于终态，无需取消")
		return
	}
	a.logActivity(auth.UserRow, "取消生成任务", "generation", id, message, a.clientIP(r))
	generation, err := a.mediaGetGenerationFull(id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.json(w, 200, map[string]any{"ok": true, "message": message, "generation": generation, "user": a.mediaFreshUser(userID)})
}

func (a *App) handleMediaGenerationRetry(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	original, found, err := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "原任务不存在")
		return
	}
	userID := rowInt(auth.UserRow, "id")
	if !mediaIsAdminAuth(auth) && rowInt(original, "user_id") != userID {
		a.fail(w, 403, "无权重试该任务")
		return
	}
	var channelRow Row
	channelFound := false
	if cid := rowInt(original, "channel_id"); cid > 0 {
		row, ok, err := a.queryRow("SELECT * FROM channels WHERE id = ?", cid)
		if err != nil {
			a.mediaFailErr(w, err, "服务器内部错误")
			return
		}
		if ok {
			channelRow = row
			channelFound = true
		}
	}
	if !channelFound || !rowBool(channelRow, "enabled") {
		a.fail(w, 400, "原渠道已停用或删除，请回到创作台重新选择渠道")
		return
	}
	models := mediaChannelModels(channelRow, "video")
	model := mediaFindModel(models, str(original, "model_key"), str(original, "model_id"))
	if model == nil {
		a.fail(w, 400, "原模型已从渠道中移除，请重新选择模型")
		return
	}
	duration := mediaClampDuration(model, int(rowInt(original, "duration")))
	refs, err := a.mediaCleanRefs(jsonValue(str(original, "references_json"), []any{}), false)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	mode := str(original, "mode")
	costEstimate, creditsCharged := mediaVideoPriceWithVideoRef(model, duration, str(original, "resolution"), mode == "omniref" && mediaVideoHasVideoRef(refs))
	genID := newID("gen")
	now := nowISO()
	channelID := rowInt(channelRow, "id")
	channelName := str(channelRow, "name")
	provider := str(channelRow, "provider")
	modelName := mediaModelName(model)
	optionsJSON := str(original, "options_json")
	if strings.TrimSpace(optionsJSON) == "" {
		optionsJSON = "{}"
	}
	logsJSON := jsonText(mediaLogs(
		[2]string{now, fmt.Sprintf("从任务 %s 重试创建", str(original, "id"))},
		[2]string{now, fmt.Sprintf("渠道：%s，模型：%s", channelName, modelName)},
	))
	err = a.withTx(func(tx *sql.Tx) error {
		var credits int64
		if err := tx.QueryRow("SELECT credits FROM users WHERE id = ?", userID).Scan(&credits); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return mediaErr(402, fmt.Sprintf("可用算力不足，本次重试需要 %d 算力", creditsCharged))
			}
			return err
		}
		if credits < creditsCharged {
			return mediaErr(402, fmt.Sprintf("可用算力不足，本次重试需要 %d 算力", creditsCharged))
		}
		if creditsCharged > 0 {
			if _, err := tx.Exec("UPDATE users SET credits = credits - ?, updated_at = ? WHERE id = ?", creditsCharged, now, userID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, negative_prompt, duration, resolution, ratio, references_json, voice, options_json, status, progress, stage, cost_estimate, currency, credits_charged, logs_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '排队中', ?, 'CNY', ?, ?, ?, ?)`,
			genID, mediaRowAny(original, "project_id"), mediaRowAny(original, "episode_id"), mediaRowAny(original, "shot_id"),
			userID, channelID, channelName, provider, mediaResolveModelID(model, mode), mediaJSString(model["key"]), modelName,
			mode, str(original, "prompt"), str(original, "negative_prompt"), duration, str(original, "resolution"), str(original, "ratio"),
			jsonText(refs), str(original, "voice"), optionsJSON, costEstimate, creditsCharged, logsJSON, now, now); err != nil {
			return err
		}
		if sid := rowInt(original, "shot_id"); sid > 0 {
			if _, err := tx.Exec("UPDATE shots SET status = 'generating', updated_at = ? WHERE id = ?", now, sid); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.logActivity(auth.UserRow, "重试视频生成任务", "generation", genID, "来源 "+str(original, "id"), a.clientIP(r))
	generation, err := a.mediaGetGenerationFull(genID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.kickGeneration(genID)
	a.json(w, 201, map[string]any{"generation": generation, "user": a.mediaFreshUser(userID)})
}

func (a *App) handleMediaGenerationDelete(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	if !requireAdmin(auth, w) {
		return
	}
	id := r.PathValue("id")
	row, found, err := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "任务不存在")
		return
	}
	status := str(row, "status")
	if status == "queued" || status == "submitting" || status == "processing" {
		a.fail(w, 409, "进行中的任务不能删除，请先取消或等待完成")
		return
	}
	id = str(row, "id")
	if _, err := a.execSQL("DELETE FROM generations WHERE id = ?", id); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	// Row removal is authoritative; files are best-effort cleanup afterwards so
	// a failed DELETE can never leave a record pointing at deleted media.
	if lp := str(row, "local_video_path"); lp != "" {
		mediaRemoveFile(a.mediaStorageFile(lp))
	}
	if thumb := mediaContainedPath(a.StorageDir, filepath.Join("thumbs", id+".jpg")); thumb != "" {
		mediaRemoveFile(thumb)
	}
	a.logActivity(auth.UserRow, "删除生成记录", "generation", id, str(row, "model_name"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

func (a *App) handleMediaShotGenerations(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := pathID(r, "id")
	_, found, err := a.queryRow("SELECT id FROM shots WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "片段不存在")
		return
	}
	filter := mediaGenerationFilter{ShotID: id, Limit: 40, IncludeDetails: true}
	if !mediaIsAdminAuth(auth) {
		filter.UserID = int(rowInt(auth.UserRow, "id"))
	}
	generations, err := a.mediaListGenerationsFast(filter)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.json(w, 200, map[string]any{"generations": generations})
}

// ---------- image generations ----------

func mediaMapImageGenerationWithRetention(row Row) map[string]any {
	m := mapImageGeneration(row)
	if m == nil {
		return nil
	}
	m["expiredAt"] = nullableString(row, "expired_at")
	return m
}

func (a *App) mediaGetImageFull(id string) (map[string]any, error) {
	row, ok, err := a.queryRow(mediaImageJoin+" WHERE ig.id = ?", id)
	if err != nil || !ok {
		return nil, err
	}
	return mediaMapImageGenerationWithRetention(row), nil
}

func mediaImageGenerationWhere(status, search string, userID int) (string, []any) {
	where := []string{}
	params := []any{}
	if userID > 0 {
		where = append(where, "ig.user_id = ?")
		params = append(params, userID)
	}
	if status != "" {
		if status == "active" {
			where = append(where, "ig.status IN ('queued','submitting','processing')")
		} else {
			where = append(where, "ig.status = ?")
			params = append(params, status)
		}
	}
	if search != "" {
		q := "%" + mediaEscapeLike(search) + "%"
		where = append(where, "(ig.prompt LIKE ? ESCAPE '\\' OR ig.model_name LIKE ? ESCAPE '\\' OR ig.id LIKE ? ESCAPE '\\' OR IFNULL(u.name,'') LIKE ? ESCAPE '\\')")
		params = append(params, q, q, q, q)
	}
	clause := ""
	if len(where) > 0 {
		clause = " WHERE " + strings.Join(where, " AND ")
	}
	return clause, params
}

func (a *App) mediaListImageGenerations(status, search string, userID, limit int, includeDetails bool) ([]map[string]any, error) {
	clause, params := mediaImageGenerationWhere(status, search, userID)
	if limit < 1 {
		limit = 1
	}
	if limit > 200 {
		limit = 200
	}
	columns := `ig.id, ig.user_id, ig.channel_id, ig.channel_name,
    ig.provider, ig.model_id, ig.model_key, ig.model_name, ig.prompt, ig.resolution, ig.ratio, ig.output_format,
    ig.quality, ig.transparent, ig.status, ig.progress, ig.stage, ig.provider_task_id, ig.image_url,
    ig.thumb_url, ig.width, ig.height, ig.error_message, ig.cost_estimate, ig.actual_cost, ig.currency,
    ig.credits_charged, ig.refunded, ig.elapsed_ms, ig.created_at, ig.started_at, ig.completed_at, ig.updated_at, ig.expired_at`
	query := mediaImageJoin
	if !includeDetails {
		query = strings.Replace(query, "SELECT ig.*", "SELECT "+columns, 1)
	}
	query += clause + " ORDER BY ig.created_at DESC, ig.rowid DESC LIMIT " + strconv.Itoa(limit)
	rows, err := a.queryRows(query, params...)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		out = append(out, mediaMapImageGenerationWithRetention(row))
	}
	return out, nil
}

// mediaListImageGenerationsFast mirrors mediaListImageGenerations (see
// TestPerf20FastPathParity) with typed rows and raw JSON passthrough.
func (a *App) mediaListImageGenerationsFast(status, search string, userID, limit int, includeDetails bool) ([]perfImageGenerationDTO, error) {
	clause, params := mediaImageGenerationWhere(status, search, userID)
	if limit < 1 {
		limit = 1
	}
	if limit > 200 {
		limit = 200
	}
	cols := perfImageDetailCols
	if !includeDetails {
		cols = perfImageSlimCols
	}
	query := "SELECT " + cols + perfImageFrom + clause + " ORDER BY ig.created_at DESC, ig.rowid DESC LIMIT " + strconv.Itoa(limit)
	return perfQueryFast(a, query, scanPerfImageGeneration, params...)
}

func (a *App) mediaImageStats() (map[string]any, error) {
	return a.mediaTaskStats("image_generations")
}

func (a *App) handleMediaImageGenerationList(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	limit := 80
	if v := q.Get("limit"); v != "" {
		limit = toInt(v, 80)
	}
	userID := 0
	if mediaIsAdminAuth(auth) {
		if v := q.Get("userId"); v != "" {
			userID = toInt(v, 0)
		}
	} else {
		userID = int(rowInt(auth.UserRow, "id"))
	}
	generations, err := a.mediaListImageGenerationsFast(q.Get("status"), q.Get("search"), userID, limit, q.Get("includeDetails") != "false")
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	stats, err := a.mediaImageStats()
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.json(w, 200, map[string]any{"generations": generations, "stats": stats})
}

func (a *App) handleMediaImageGenerationCreate(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	b, err := mediaParseJSONBody(r)
	if err != nil {
		a.mediaFailErr(w, err, "请求体格式错误")
		return
	}
	channelRow, found, err := a.queryRow("SELECT * FROM channels WHERE id = ?", toInt(b["channelId"], 0))
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 400, "请选择可用的 API 渠道")
		return
	}
	if !rowBool(channelRow, "enabled") {
		a.fail(w, 400, "所选 API 渠道已停用，请更换渠道或前往管理后台启用")
		return
	}
	provider := str(channelRow, "provider")
	if provider != "demo" && str(channelRow, "api_key_enc") == "" {
		a.fail(w, 400, "所选 API 渠道尚未配置 API Key，请先在管理后台完善渠道配置")
		return
	}
	models := mediaChannelModels(channelRow, "image")
	modelKey := mediaJSString(b["modelKey"])
	model := mediaFindModel(models, modelKey, modelKey)
	if model == nil {
		a.fail(w, 400, "所选渠道没有该图片模型，请重新选择")
		return
	}
	prompt := strings.TrimSpace(mediaJSStringOr(b["prompt"], ""))
	if utf8.RuneCountInString(prompt) < 2 {
		a.fail(w, 400, "请填写图片描述（至少 2 个字）")
		return
	}
	if utf8.RuneCountInString(prompt) > 8000 {
		a.fail(w, 400, "图片描述不能超过 8000 个字符")
		return
	}
	modelName := mediaModelName(model)
	resolutions := mediaStringList(model["resolutions"])
	resolution := "1K"
	if len(resolutions) > 0 && resolutions[0] != "" {
		resolution = resolutions[0]
	}
	resolution = strings.ToUpper(mediaJSStringOr(b["resolution"], resolution))
	if !mediaListHasString(resolutions, resolution) {
		a.fail(w, 400, fmt.Sprintf("模型「%s」不支持 %s 分辨率", modelName, resolution))
		return
	}
	outputFormats := mediaStringList(model["outputFormats"])
	outputFormat := "png"
	if len(outputFormats) > 0 && outputFormats[0] != "" {
		outputFormat = outputFormats[0]
	}
	outputFormat = strings.ToLower(mediaJSStringOr(b["outputFormat"], outputFormat))
	if outputFormat == "jpg" {
		outputFormat = "jpeg"
	}
	allowedFormats := outputFormats
	if len(allowedFormats) == 0 {
		allowedFormats = []string{"png"}
	}
	if !mediaListHasString(allowedFormats, outputFormat) {
		a.fail(w, 400, fmt.Sprintf("模型「%s」不支持 %s 输出", modelName, strings.ToUpper(outputFormat)))
		return
	}
	ratios := mediaStringList(model["ratios"])
	ratio := "1:1"
	if len(ratios) > 0 && ratios[0] != "" {
		ratio = ratios[0]
	}
	ratio = mediaJSStringOr(b["ratio"], ratio)
	if ratio == "自适应" {
		ratio = "auto"
	}
	transparent := mediaTruthy(b["transparent"]) && toBool(model["supportsTransparent"])
	if transparent {
		if !mediaListHasString(allowedFormats, "png") {
			a.fail(w, 400, "当前模型不支持透明背景输出")
			return
		}
		outputFormat = "png"
	}
	if outputFormat == "gif" {
		if !mediaListHasString(resolutions, "1K") {
			a.fail(w, 400, "当前模型不支持 GIF 动图所需的 1K 输出")
			return
		}
		resolution = "1K"
		ratio = "auto"
	} else {
		if !mediaListHasString(ratios, ratio) {
			shown := ratio
			if ratio == "auto" {
				shown = "自适应"
			}
			a.fail(w, 400, fmt.Sprintf("模型「%s」不支持 %s 画幅", modelName, shown))
			return
		}
	}
	quality := ""
	if toBool(model["supportsQuality"]) {
		opts := mediaStringList(model["qualityOptions"])
		if len(opts) == 0 {
			opts = []string{"auto", "low", "medium", "high"}
		}
		quality = mediaJSStringOr(b["quality"], "auto")
		if !mediaListHasString(opts, quality) {
			quality = "auto"
		}
	}
	rawRefs := any([]any{})
	if v, exists := b["references"]; exists && v != nil {
		if arr, ok := v.([]any); ok {
			rawRefs = arr
		}
	}
	allRefs, err := a.mediaCleanRefs(rawRefs, false)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	refs := mediaFilterRefs(allRefs, "image")
	if len(refs) > 0 {
		if !toBool(model["supportsEdit"]) {
			a.fail(w, 400, fmt.Sprintf("模型「%s」仅支持文生图，请移除参考图后再生成", modelName))
			return
		}
		maxRefs := toInt(model["maxRefs"], 0)
		if len(refs) > maxRefs {
			a.fail(w, 400, fmt.Sprintf("模型「%s」最多支持 %d 张参考图", modelName, maxRefs))
			return
		}
	}
	costEstimate, creditsCharged := mediaImagePrice(model, resolution)
	id := newID("img")
	now := nowISO()
	userID := rowInt(auth.UserRow, "id")
	channelID := rowInt(channelRow, "id")
	channelName := str(channelRow, "name")
	logsJSON := jsonText(mediaLogs([2]string{now, fmt.Sprintf("图片任务已创建，渠道：%s，模型：%s", channelName, modelName)}))
	transparentInt := 0
	if transparent {
		transparentInt = 1
	}
	err = a.withTx(func(tx *sql.Tx) error {
		var credits int64
		if err := tx.QueryRow("SELECT credits FROM users WHERE id = ?", userID).Scan(&credits); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return mediaErr(402, fmt.Sprintf("可用算力不足，本次生成预计需要 %d 算力", creditsCharged))
			}
			return err
		}
		if credits < creditsCharged {
			return mediaErr(402, fmt.Sprintf("可用算力不足，本次生成预计需要 %d 算力", creditsCharged))
		}
		if creditsCharged > 0 {
			if _, err := tx.Exec("UPDATE users SET credits = credits - ?, updated_at = ? WHERE id = ?", creditsCharged, now, userID); err != nil {
				return err
			}
		}
		_, err := tx.Exec(`INSERT INTO image_generations (id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, quality, transparent, references_json, status, progress, stage, cost_estimate, currency, credits_charged, logs_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '排队中', ?, 'CNY', ?, ?, ?, ?)`,
			id, userID, channelID, channelName, provider, mediaJSString(model["id"]), mediaJSString(model["key"]), modelName,
			prompt, resolution, ratio, outputFormat, quality, transparentInt, jsonText(refs), costEstimate, creditsCharged, logsJSON, now, now)
		return err
	})
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.logActivity(auth.UserRow, "提交图片生成任务", "image_generation", id,
		fmt.Sprintf("%s · %s · %s · %s · %s", channelName, modelName, resolution, ratio, strings.ToUpper(outputFormat)), a.clientIP(r))
	generation, err := a.mediaGetImageFull(id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.kickImageGeneration(id)
	a.json(w, 201, map[string]any{"generation": generation})
}

func (a *App) handleMediaImageGenerationGet(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	generation, err := a.mediaGetImageFull(id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if generation == nil {
		a.fail(w, 404, "图片任务不存在")
		return
	}
	if !mediaCanAccessOwned(auth, generation["userId"]) {
		a.fail(w, 404, "图片任务不存在")
		return
	}
	a.json(w, 200, map[string]any{"generation": generation, "user": a.mediaFreshUser(rowInt(auth.UserRow, "id"))})
}

func (a *App) handleMediaImageGenerationCancel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	row, found, err := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "图片任务不存在")
		return
	}
	userID := rowInt(auth.UserRow, "id")
	if !mediaIsAdminAuth(auth) && rowInt(row, "user_id") != userID {
		a.fail(w, 403, "无权取消该任务")
		return
	}
	status := str(row, "status")
	var message string
	switch {
	case status == "queued":
		a.cancelImageGeneration(id)
		message = "任务已取消，算力已退回"
	case str(row, "provider") == "demo" && (status == "processing" || status == "submitting"):
		a.cancelImageGeneration(id)
		message = "图片任务已取消，算力已退回"
	case status == "processing" || status == "submitting":
		a.fail(w, 409, "图片任务已提交，通常无法中途取消；请等待其完成或失败后重试")
		return
	default:
		a.fail(w, 409, "任务已处于终态，无需取消")
		return
	}
	a.logActivity(auth.UserRow, "取消图片任务", "image_generation", id, message, a.clientIP(r))
	generation, err := a.mediaGetImageFull(id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.json(w, 200, map[string]any{"ok": true, "message": message, "generation": generation, "user": a.mediaFreshUser(userID)})
}

func (a *App) handleMediaImageGenerationRetry(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	original, found, err := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "原图片任务不存在")
		return
	}
	userID := rowInt(auth.UserRow, "id")
	if !mediaIsAdminAuth(auth) && rowInt(original, "user_id") != userID {
		a.fail(w, 403, "无权重试该任务")
		return
	}
	var channelRow Row
	channelFound := false
	if cid := rowInt(original, "channel_id"); cid > 0 {
		row, ok, err := a.queryRow("SELECT * FROM channels WHERE id = ?", cid)
		if err != nil {
			a.mediaFailErr(w, err, "服务器内部错误")
			return
		}
		if ok {
			channelRow = row
			channelFound = true
		}
	}
	if !channelFound || !rowBool(channelRow, "enabled") {
		a.fail(w, 400, "原渠道已停用或删除，请重新选择渠道")
		return
	}
	models := mediaChannelModels(channelRow, "image")
	model := mediaFindModel(models, str(original, "model_key"), str(original, "model_id"))
	if model == nil {
		a.fail(w, 400, "原图片模型已从渠道中移除，请重新选择模型")
		return
	}
	resolution := str(original, "resolution")
	costEstimate, creditsCharged := mediaImagePrice(model, resolution)
	allRefs, err := a.mediaCleanRefs(jsonValue(str(original, "references_json"), []any{}), false)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	refs := mediaFilterRefs(allRefs, "image")
	newRunID := newID("img")
	now := nowISO()
	channelID := rowInt(channelRow, "id")
	channelName := str(channelRow, "name")
	provider := str(channelRow, "provider")
	modelName := mediaModelName(model)
	logsJSON := jsonText(mediaLogs(
		[2]string{now, fmt.Sprintf("从图片任务 %s 重试创建", str(original, "id"))},
		[2]string{now, fmt.Sprintf("渠道：%s，模型：%s", channelName, modelName)},
	))
	err = a.withTx(func(tx *sql.Tx) error {
		var credits int64
		if err := tx.QueryRow("SELECT credits FROM users WHERE id = ?", userID).Scan(&credits); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return mediaErr(402, fmt.Sprintf("可用算力不足，本次重试需要 %d 算力", creditsCharged))
			}
			return err
		}
		if credits < creditsCharged {
			return mediaErr(402, fmt.Sprintf("可用算力不足，本次重试需要 %d 算力", creditsCharged))
		}
		if creditsCharged > 0 {
			if _, err := tx.Exec("UPDATE users SET credits = credits - ?, updated_at = ? WHERE id = ?", creditsCharged, now, userID); err != nil {
				return err
			}
		}
		_, err := tx.Exec(`INSERT INTO image_generations (id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, quality, transparent, references_json, status, progress, stage, cost_estimate, currency, credits_charged, logs_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '排队中', ?, 'CNY', ?, ?, ?, ?)`,
			newRunID, userID, channelID, channelName, provider, mediaJSString(model["id"]), mediaJSString(model["key"]), modelName,
			str(original, "prompt"), resolution, str(original, "ratio"), str(original, "output_format"), str(original, "quality"),
			rowInt(original, "transparent"), jsonText(refs), costEstimate, creditsCharged, logsJSON, now, now)
		return err
	})
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.logActivity(auth.UserRow, "重试图片生成任务", "image_generation", newRunID, "来源 "+str(original, "id"), a.clientIP(r))
	generation, err := a.mediaGetImageFull(newRunID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.kickImageGeneration(newRunID)
	a.json(w, 201, map[string]any{"generation": generation, "user": a.mediaFreshUser(userID)})
}

func mediaDetectImageFormat(data []byte) (format, ext, mime string) {
	if len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		return "png", ".png", "image/png"
	}
	if len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		return "jpeg", ".jpg", "image/jpeg"
	}
	if len(data) >= 6 && (string(data[:6]) == "GIF87a" || string(data[:6]) == "GIF89a") {
		return "gif", ".gif", "image/gif"
	}
	if len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "webp", ".webp", "image/webp"
	}
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		brand := string(data[8:12])
		if brand == "avif" || brand == "avis" {
			return "avif", ".avif", "image/avif"
		}
	}
	return "", "", ""
}

func mediaImageDimensions(data []byte) (any, any) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, nil
	}
	return int64(cfg.Width), int64(cfg.Height)
}

// mediaImageConfigValid reports whether decoded dimensions stay inside the
// thumbnail pixel budget (checked before any full decode).
func mediaImageConfigValid(w, h int) bool {
	if w <= 0 || h <= 0 || w > mediaMaxImageSide || h > mediaMaxImageSide {
		return false
	}
	return int64(w)*int64(h) <= mediaMaxImagePixels
}

func mediaValidateImageConfig(cfg image.Config) error {
	if mediaImageConfigValid(cfg.Width, cfg.Height) {
		return nil
	}
	return mediaErr(400, fmt.Sprintf("图片尺寸过大（%d×%d）：单边最多 %d 像素，总计最多 %d 万像素",
		cfg.Width, cfg.Height, mediaMaxImageSide, mediaMaxImagePixels/10000))
}

func mediaWriteExclusive(dst string, data []byte) error {
	f, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return nil
}

// mediaThumbPV is a straight-alpha sRGB sample (0–255 channels).
type mediaThumbPV struct{ r, g, b, a uint8 }

type mediaThumbReader interface {
	mediaRead(x, y int) mediaThumbPV
}

type mediaThumbNRGBA struct{ img *image.NRGBA }

func (m mediaThumbNRGBA) mediaRead(x, y int) mediaThumbPV {
	o := m.img.PixOffset(x, y)
	p := m.img.Pix
	return mediaThumbPV{p[o], p[o+1], p[o+2], p[o+3]}
}

type mediaThumbRGBA struct{ img *image.RGBA }

func (m mediaThumbRGBA) mediaRead(x, y int) mediaThumbPV {
	o := m.img.PixOffset(x, y)
	p := m.img.Pix
	a := p[o+3]
	if a == 255 {
		return mediaThumbPV{p[o], p[o+1], p[o+2], 255}
	}
	if a == 0 {
		return mediaThumbPV{}
	}
	// Undo premultiplication the same way color.NRGBAModel does.
	r := uint8((uint32(p[o]) * 0xffff / uint32(a)) >> 8)
	g := uint8((uint32(p[o+1]) * 0xffff / uint32(a)) >> 8)
	b := uint8((uint32(p[o+2]) * 0xffff / uint32(a)) >> 8)
	return mediaThumbPV{r, g, b, a}
}

type mediaThumbYCbCr struct{ img *image.YCbCr }

func (m mediaThumbYCbCr) mediaRead(x, y int) mediaThumbPV {
	r, g, b := color.YCbCrToRGB(m.img.Y[m.img.YOffset(x, y)], m.img.Cb[m.img.COffset(x, y)], m.img.Cr[m.img.COffset(x, y)])
	return mediaThumbPV{r, g, b, 255}
}

type mediaThumbGray struct{ img *image.Gray }

func (m mediaThumbGray) mediaRead(x, y int) mediaThumbPV {
	v := m.img.Pix[m.img.PixOffset(x, y)]
	return mediaThumbPV{v, v, v, 255}
}

type mediaThumbPaletted struct {
	img *image.Paletted
	pal []mediaThumbPV
}

func (m mediaThumbPaletted) mediaRead(x, y int) mediaThumbPV {
	idx := int(m.img.Pix[m.img.PixOffset(x, y)])
	if idx < len(m.pal) {
		return m.pal[idx]
	}
	return mediaThumbPV{}
}

type mediaThumbGeneric struct{ img image.Image }

func (m mediaThumbGeneric) mediaRead(x, y int) mediaThumbPV {
	c := color.NRGBAModel.Convert(m.img.At(x, y)).(color.NRGBA)
	return mediaThumbPV{c.R, c.G, c.B, c.A}
}

func mediaThumbReaderFor(img image.Image) mediaThumbReader {
	switch s := img.(type) {
	case *image.NRGBA:
		return mediaThumbNRGBA{s}
	case *image.RGBA:
		return mediaThumbRGBA{s}
	case *image.YCbCr:
		return mediaThumbYCbCr{s}
	case *image.Gray:
		return mediaThumbGray{s}
	case *image.Paletted:
		pal := make([]mediaThumbPV, len(s.Palette))
		for i, c := range s.Palette {
			n := color.NRGBAModel.Convert(c).(color.NRGBA)
			pal[i] = mediaThumbPV{n.R, n.G, n.B, n.A}
		}
		return mediaThumbPaletted{s, pal}
	default:
		return mediaThumbGeneric{img}
	}
}

func mediaBlendByte(num, den uint32) uint8 {
	if den == 0 {
		return 0
	}
	v := (num + den/2) / den
	if v > 255 {
		return 255
	}
	return uint8(v)
}

// mediaScaleThumb box-filters (up to 8×8 samples per output pixel, matching the
// historical geometry) directly on the decoded pixel buffers, then composites
// over #f3f5fa with integer alpha math. Rows are rendered in parallel.
func mediaScaleThumb(img image.Image, b image.Rectangle, tw, th int) *image.RGBA {
	out := image.NewRGBA(image.Rect(0, 0, tw, th))
	reader := mediaThumbReaderFor(img)
	w, h := b.Dx(), b.Dy()
	const bgR, bgG, bgB = 0xf3, 0xf5, 0xfa
	scaleRow := func(y int) {
		sy0 := b.Min.Y + y*h/th
		sy1 := b.Min.Y + (y+1)*h/th
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		row := out.Pix[y*out.Stride : y*out.Stride+tw*4]
		for x := 0; x < tw; x++ {
			sx0 := b.Min.X + x*w/tw
			sx1 := b.Min.X + (x+1)*w/tw
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			stepX := 1
			if sx1-sx0 > 8 {
				stepX = (sx1 - sx0) / 8
			}
			stepY := 1
			if sy1-sy0 > 8 {
				stepY = (sy1 - sy0) / 8
			}
			var sr, sg, sb, sa, cnt uint32
			for yy := sy0; yy < sy1; yy += stepY {
				for xx := sx0; xx < sx1; xx += stepX {
					p := reader.mediaRead(xx, yy)
					a := uint32(p.a)
					sr += uint32(p.r) * a
					sg += uint32(p.g) * a
					sb += uint32(p.b) * a
					sa += a
					cnt++
				}
			}
			if cnt == 0 {
				cnt = 1
			}
			inv := 255*cnt - sa
			den := 255 * cnt
			o := x * 4
			row[o] = mediaBlendByte(sr+uint32(bgR)*inv, den)
			row[o+1] = mediaBlendByte(sg+uint32(bgG)*inv, den)
			row[o+2] = mediaBlendByte(sb+uint32(bgB)*inv, den)
			row[o+3] = 255
		}
	}
	workers := runtime.GOMAXPROCS(0)
	if workers > 8 {
		workers = 8
	}
	if workers < 2 || tw*th < 16384 || workers > th {
		workers = 1
	}
	if workers == 1 {
		for y := 0; y < th; y++ {
			scaleRow(y)
		}
		return out
	}
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		from := i * th / workers
		to := (i + 1) * th / workers
		go func(from, to int) {
			defer wg.Done()
			for y := from; y < to; y++ {
				scaleRow(y)
			}
		}(from, to)
	}
	wg.Wait()
	return out
}

// mediaWriteThumbFrom renders a <=512px JPEG thumbnail over #f3f5fa from a
// seekable image stream (stdlib decoders only). Dimensions are checked before
// the full decode so decompression bombs are rejected without allocating.
func mediaWriteThumbFrom(r io.ReadSeeker, dst string) bool {
	cfg, _, err := image.DecodeConfig(r)
	if err != nil || !mediaImageConfigValid(cfg.Width, cfg.Height) {
		return false
	}
	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return false
	}
	img, _, err := image.Decode(r)
	if err != nil {
		return false
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return false
	}
	tw, th := w, h
	if w > 512 || h > 512 {
		scale := math.Min(512/float64(w), 512/float64(h))
		tw = int(math.Round(float64(w) * scale))
		th = int(math.Round(float64(h) * scale))
		if tw < 1 {
			tw = 1
		}
		if th < 1 {
			th = 1
		}
	}
	out := mediaScaleThumb(img, b, tw, th)
	f, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return false
	}
	if err := jpeg.Encode(f, out, &jpeg.Options{Quality: 82}); err != nil {
		f.Close()
		_ = os.Remove(dst)
		return false
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(dst)
		return false
	}
	return true
}

// mediaWriteThumb renders a <=512px JPEG thumbnail over #f3f5fa using only the stdlib decoders.
func mediaWriteThumb(data []byte, dst string) bool {
	return mediaWriteThumbFrom(bytes.NewReader(data), dst)
}

// assetThumbName returns the storage file name for an asset's generated thumbnail.
func assetThumbName(assetID int64) string {
	return "asset_" + strconv.FormatInt(assetID, 10) + ".jpg"
}

// mediaEnsureAssetThumb writes (or reuses) a <=512px JPEG thumbnail for an uploaded/local asset.
// It is idempotent: an existing non-empty thumbnail at the id-based path is reused because
// mediaWriteThumb creates files with O_EXCL. The returned string is the public /media/ URL.
func (a *App) mediaEnsureAssetThumb(assetID int64, srcPath string) (string, bool) {
	if assetID <= 0 || srcPath == "" {
		return "", false
	}
	thumbsDir := a.storagePath("thumbs")
	if err := os.MkdirAll(thumbsDir, 0o755); err != nil {
		return "", false
	}
	name := assetThumbName(assetID)
	dst := mediaContainedPath(a.StorageDir, filepath.Join("thumbs", name))
	if dst == "" {
		return "", false
	}
	url := "/media/thumbs/" + name
	stripe := &a.assetThumbStripes[assetID%int64(len(a.assetThumbStripes))]
	stripe.Lock()
	defer stripe.Unlock()
	if st, err := os.Stat(dst); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
		return url, true
	}
	srcInfo, err := os.Stat(srcPath)
	if err != nil || !srcInfo.Mode().IsRegular() || srcInfo.Size() <= 0 || srcInfo.Size() > mediaMaxUploadBytes {
		return "", false
	}
	src, err := os.Open(srcPath)
	if err != nil {
		return "", false
	}
	defer src.Close()
	// A zero-byte or stale leftover cannot be opened with O_EXCL; clear it before rendering.
	if _, statErr := os.Stat(dst); statErr == nil {
		_ = os.Remove(dst)
	}
	if !mediaWriteThumbFrom(src, dst) {
		_ = os.Remove(dst)
		return "", false
	}
	return url, true
}

// mediaBackfillAssetThumbs generates missing thumbnails for local image assets, one at a time.
// It only touches rows whose thumb_path is empty or points at a missing file, regenerates to the
// id-based /media/thumbs/asset_<id>.jpg path, and updates the row only if thumb_path is unchanged
// since it was read. Missing/unreadable/unsupported sources are logged and skipped.
func (a *App) mediaBackfillAssetThumbs(ctx context.Context, pause time.Duration) (generated, skipped int) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := a.queryRows("SELECT id, file_path, thumb_path FROM assets WHERE type = 'image' ORDER BY id ASC")
	if err != nil {
		logf("[thumbs] asset backfill query failed: %v", err)
		return 0, 0
	}
	for _, row := range rows {
		if ctx.Err() != nil {
			return generated, skipped
		}
		a.mu.RLock()
		closing := a.closing
		a.mu.RUnlock()
		if closing {
			return generated, skipped
		}
		id := rowInt(row, "id")
		oldThumb := strings.TrimSpace(str(row, "thumb_path"))
		if oldThumb != "" {
			if local := a.mediaURLToPath(oldThumb); local != "" && mediaFileExists(local) {
				if st, statErr := os.Stat(local); statErr == nil && st.Size() > 0 {
					continue
				}
			}
		}
		src := a.mediaURLToPath(str(row, "file_path"))
		if src == "" {
			skipped++
			logf("[thumbs] asset %d skipped: source is not a local storage file", id)
			continue
		}
		url, ok := a.mediaEnsureAssetThumb(id, src)
		if !ok {
			skipped++
			logf("[thumbs] asset %d skipped: source missing, unreadable or unsupported image", id)
			continue
		}
		if ctx.Err() != nil {
			return generated, skipped
		}
		res, execErr := a.execSQL("UPDATE assets SET thumb_path = ? WHERE id = ? AND thumb_path = ?", url, id, oldThumb)
		if execErr != nil {
			logf("[thumbs] asset %d thumb_path update failed: %v", id, execErr)
			skipped++
			continue
		}
		if n, _ := res.RowsAffected(); n > 0 {
			generated++
		}
		if pause > 0 {
			timer := time.NewTimer(pause)
			select {
			case <-ctx.Done():
				timer.Stop()
				return generated, skipped
			case <-timer.C:
			}
		}
	}
	return generated, skipped
}

// startAssetThumbBackfill launches the one-shot thumbnail backfill for existing assets without
// blocking startup or shutdown. It is skipped in tests when DISABLE_WORKERS=1.
func (a *App) startAssetThumbBackfill(ctx context.Context) {
	if wkDisabled() || ctx == nil {
		return
	}
	a.assetThumbOnce.Do(func() {
		go func() {
			defer func() {
				if rec := recover(); rec != nil {
					logf("[thumbs] asset backfill panic: %v", rec)
				}
			}()
			generated, skipped := a.mediaBackfillAssetThumbs(ctx, 60*time.Millisecond)
			if generated > 0 || skipped > 0 {
				logf("[thumbs] asset backfill finished: generated=%d skipped=%d", generated, skipped)
			}
		}()
	})
}

func mediaParseFolderID(v any) (int64, error) {
	if !mediaTruthy(v) {
		return 0, nil
	}
	bad := mediaErr(400, "无效的项目文件夹")
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) || x != math.Trunc(x) || x < 0 || x > 9007199254740991 {
			return 0, bad
		}
		return int64(x), nil
	case int64:
		if x < 0 {
			return 0, bad
		}
		return x, nil
	case int:
		if x < 0 {
			return 0, bad
		}
		return int64(x), nil
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f != math.Trunc(f) || f < 0 || f > 9007199254740991 {
			return 0, bad
		}
		return int64(f), nil
	case bool:
		if x {
			return 1, nil
		}
		return 0, nil
	default:
		return 0, bad
	}
}

func (a *App) mediaSaveImageToAsset(generationID string, userID int64, input map[string]any) (int64, bool, error) {
	mediaSaveMu.Lock()
	defer mediaSaveMu.Unlock()

	gen, found, err := a.queryRow("SELECT * FROM image_generations WHERE id = ?", generationID)
	if err != nil {
		return 0, false, err
	}
	if !found {
		return 0, false, mediaErr(404, "图片任务不存在")
	}
	if str(gen, "status") != "succeeded" || str(gen, "expired_at") != "" || str(gen, "local_image_path") == "" {
		return 0, false, mediaErr(409, "图片尚未完成或已过期，无法保存到资产库")
	}
	category := "other"
	if v, ok := input["category"]; ok && mediaTruthy(v) {
		category = mediaJSString(v)
	}
	if !mediaListHasString(mediaSaveCategories, category) {
		return 0, false, mediaErr(400, "请选择角色、场景、道具或其他分类")
	}
	projectID, err := mediaParseFolderID(input["projectId"])
	if err != nil {
		return 0, false, err
	}
	if projectID > 0 {
		_, ok, err := a.queryRow("SELECT id FROM projects WHERE id = ?", projectID)
		if err != nil {
			return 0, false, err
		}
		if !ok {
			return 0, false, mediaErr(404, "项目文件夹不存在")
		}
	}
	existing, exists, err := a.queryRow("SELECT asset_id FROM image_asset_saves WHERE generation_id = ? AND folder_id = ? AND category = ?", generationID, projectID, category)
	if err != nil {
		return 0, false, err
	}
	if exists {
		return rowInt(existing, "asset_id"), true, nil
	}

	storageRoot, err := filepath.EvalSymlinks(a.StorageDir)
	if err != nil {
		storageRoot = absClean(a.StorageDir)
	}
	outputsPath := a.storagePath("outputs")
	outStat, err := os.Lstat(outputsPath)
	if err != nil {
		return 0, false, mediaErr(400, "生成产物目录不在存储根目录下")
	}
	if outStat.Mode()&os.ModeSymlink != 0 {
		return 0, false, mediaErr(400, "生成产物目录不能是符号链接")
	}
	outputsReal, err := filepath.EvalSymlinks(outputsPath)
	if err != nil || !mediaWithinStrict(storageRoot, outputsReal) {
		return 0, false, mediaErr(400, "生成产物目录不在存储根目录下")
	}

	localPath := str(gen, "local_image_path")
	var source string
	if strings.HasPrefix(localPath, "/media/") {
		source = a.mediaURLToPath(localPath)
	} else if filepath.IsAbs(localPath) {
		source = filepath.Clean(localPath)
	} else {
		source = filepath.Join(a.StorageDir, filepath.FromSlash(localPath))
	}
	if source == "" {
		return 0, false, mediaErr(400, "图片路径不属于生成产物目录")
	}
	resolved, err := filepath.EvalSymlinks(source)
	if err != nil {
		return 0, false, mediaErr(410, "本地图片已不存在")
	}
	if !mediaWithinStrict(outputsReal, resolved) {
		return 0, false, mediaErr(400, "图片路径不属于生成产物目录")
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return 0, false, mediaErr(410, "本地图片已不存在")
	}
	if !info.Mode().IsRegular() || info.Size() > 100*1024*1024 {
		return 0, false, mediaErr(400, "图片文件无效或超过 100 MB")
	}
	f, err := os.Open(resolved)
	if err != nil {
		return 0, false, mediaErr(410, "本地图片已不存在")
	}
	data, readErr := io.ReadAll(io.LimitReader(f, 100*1024*1024+1))
	f.Close()
	if readErr != nil {
		return 0, false, mediaErr(409, "图片文件在读取过程中被修改")
	}
	if int64(len(data)) < info.Size() {
		return 0, false, mediaErr(409, "图片文件在读取过程中被修改")
	}
	if int64(len(data)) > info.Size() {
		data = data[:info.Size()]
	}
	_, ext, mimeType := mediaDetectImageFormat(data)
	if ext == "" {
		return 0, false, mediaErr(400, "不支持的图片格式，无法保存到资产库")
	}
	width, height := mediaImageDimensions(data)
	basename := "asset_" + randomHex(16)
	uploads := a.storagePath("uploads")
	if err := os.MkdirAll(uploads, 0o755); err != nil {
		return 0, false, err
	}
	upStat, err := os.Lstat(uploads)
	if err != nil {
		return 0, false, err
	}
	if upStat.Mode()&os.ModeSymlink != 0 {
		return 0, false, mediaErr(400, "素材目录不能是外部链接")
	}
	uploadsReal, err := filepath.EvalSymlinks(uploads)
	if err != nil || !mediaWithinStrict(storageRoot, uploadsReal) {
		return 0, false, mediaErr(400, "素材目录不能是外部链接")
	}
	dest := filepath.Join(uploads, basename+ext)
	thumb := filepath.Join(uploads, basename+"_thumb.jpg")
	cleanup := func() {
		_ = os.Remove(dest)
		_ = os.Remove(thumb)
	}
	if err := mediaWriteExclusive(dest, data); err != nil {
		cleanup()
		return 0, false, err
	}
	thumbURL := ""
	if mediaWriteThumb(data, thumb) {
		thumbURL = "/media/uploads/" + basename + "_thumb.jpg"
	} else {
		_ = os.Remove(thumb)
	}

	name := "生成图片"
	if v, ok := input["name"]; ok && mediaTruthy(v) {
		name = mediaJSString(v)
	} else if p := str(gen, "prompt"); p != "" {
		name = p
	}
	name = truncateRunes(strings.TrimSpace(name), 80)
	if name == "" {
		name = "生成图片"
	}
	tags := mediaParseTags(input["tags"])
	descRaw := str(gen, "prompt")
	if v, ok := input["description"]; ok && mediaTruthy(v) {
		descRaw = mediaJSString(v)
	}
	description := truncateRunes(descRaw, 500)
	now := nowISO()
	var projectArg any
	if projectID > 0 {
		projectArg = projectID
	}
	var assetID int64
	err = a.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec(`INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, mime, size, width, height, tags_json, description, is_system, created_by, created_at, updated_at)
			VALUES (?, ?, 'image', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
			projectArg, name, category, "/media/uploads/"+basename+ext, thumbURL, mimeType,
			int64(len(data)), width, height, jsonText(tags), description, userID, now, now)
		if err != nil {
			return err
		}
		assetID, err = res.LastInsertId()
		if err != nil {
			return err
		}
		_, err = tx.Exec("INSERT INTO image_asset_saves (generation_id, folder_id, category, asset_id, created_at) VALUES (?, ?, ?, ?, ?)",
			generationID, projectID, category, assetID, now)
		return err
	})
	if err != nil {
		cleanup()
		if strings.Contains(strings.ToUpper(err.Error()), "CONSTRAINT") {
			saved, ok, _ := a.queryRow("SELECT asset_id FROM image_asset_saves WHERE generation_id = ? AND folder_id = ? AND category = ?", generationID, projectID, category)
			if ok {
				return rowInt(saved, "asset_id"), true, nil
			}
		}
		return 0, false, err
	}
	return assetID, false, nil
}

func (a *App) handleMediaImageGenerationSaveAsset(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	input, err := mediaParseJSONBody(r)
	if err != nil {
		a.mediaFailErr(w, err, "请求体格式错误")
		return
	}
	id := r.PathValue("id")
	if !mediaIsAdminAuth(auth) {
		owner, found, qErr := a.queryRow("SELECT user_id FROM image_generations WHERE id = ?", id)
		if qErr != nil {
			a.mediaFailErr(w, qErr, "服务器内部错误")
			return
		}
		if found && rowInt(owner, "user_id") != rowInt(auth.UserRow, "id") {
			a.fail(w, 403, "只能保存自己的生成图片")
			return
		}
	}
	assetID, alreadySaved, err := a.mediaSaveImageToAsset(id, rowInt(auth.UserRow, "id"), input)
	if err != nil {
		a.mediaFailErr(w, err, "保存到资产库失败")
		return
	}
	row, found, err := a.queryRow("SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?", assetID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "素材不存在")
		return
	}
	asset := mapAsset(row)
	if !alreadySaved {
		projectTitle := str(row, "project_title")
		if projectTitle == "" {
			projectTitle = "根目录/通用素材"
		}
		a.logActivity(auth.UserRow, "保存生成图片到资产库", "asset", strconv.FormatInt(assetID, 10),
			fmt.Sprintf("%s · %s · %s", str(row, "name"), projectTitle, str(row, "category")), a.clientIP(r))
	}
	status := 201
	if alreadySaved {
		status = 200
	}
	a.json(w, status, map[string]any{"asset": asset, "alreadySaved": alreadySaved})
}

func (a *App) handleMediaImageGenerationDelete(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	if !requireAdmin(auth, w) {
		return
	}
	id := r.PathValue("id")
	row, found, err := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "图片任务不存在")
		return
	}
	status := str(row, "status")
	if status == "queued" || status == "submitting" || status == "processing" {
		a.fail(w, 409, "进行中的任务不能删除")
		return
	}
	id = str(row, "id")
	if _, err := a.execSQL("DELETE FROM image_generations WHERE id = ?", id); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if lp := str(row, "local_image_path"); lp != "" {
		mediaRemoveFile(a.mediaStorageFile(lp))
	}
	if thumb := mediaContainedPath(a.StorageDir, filepath.Join("thumbs", "img_"+id+".jpg")); thumb != "" {
		mediaRemoveFile(thumb)
	}
	a.logActivity(auth.UserRow, "删除图片记录", "image_generation", id, str(row, "model_name"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

// ---------- assets ----------

type mediaUpload struct {
	OriginalName string
	FileName     string
	Path         string
	Mime         string
	Ext          string
	Size         int64
}

func mediaDecodeUploadFilename(raw string) string {
	if raw == "" {
		return raw
	}
	for _, r := range raw {
		if r > 0xff || r == utf8.RuneError {
			return raw
		}
	}
	buf := make([]byte, 0, len(raw))
	for _, r := range raw {
		buf = append(buf, byte(r))
	}
	if utf8.Valid(buf) {
		return string(buf)
	}
	return raw
}

func mediaCommaParts(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == '，' })
}

func mediaParseTags(v any) []string {
	out := []string{}
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s != "" && len(out) < 12 {
			out = append(out, s)
		}
	}
	switch x := v.(type) {
	case nil:
	case []any:
		for _, item := range x {
			add(mediaJSString(item))
			if len(out) >= 12 {
				break
			}
		}
	case []string:
		for _, item := range x {
			add(item)
			if len(out) >= 12 {
				break
			}
		}
	default:
		for _, part := range mediaCommaParts(mediaJSString(x)) {
			add(part)
			if len(out) >= 12 {
				break
			}
		}
	}
	return out
}

func mediaParseTagsForm(values []string) []string {
	if len(values) == 0 {
		return []string{}
	}
	if len(values) == 1 {
		return mediaParseTags(values[0])
	}
	items := make([]any, 0, len(values))
	for _, v := range values {
		items = append(items, v)
	}
	return mediaParseTags(items)
}

func mediaParseAssetCategory(value string, strict bool) (string, error) {
	category := strings.TrimSpace(value)
	if mediaListHasString(mediaCategories, category) {
		return category, nil
	}
	if strict {
		return "", mediaErr(400, "无效的素材分类")
	}
	return "other", nil
}

func mediaFormFirst(fields map[string][]string, key string) (string, bool) {
	values, ok := fields[key]
	if !ok || len(values) == 0 {
		return "", false
	}
	return values[0], true
}

func mediaOriginalBase(filename string) string {
	base := path.Base(strings.ReplaceAll(filename, "\\", "/"))
	ext := path.Ext(base)
	stem := strings.TrimSpace(strings.TrimSuffix(base, ext))
	if stem == "" || stem == "." || stem == "/" {
		return "未命名素材"
	}
	return stem
}

func (a *App) mediaParseMultipart(r *http.Request, field string, maxFiles int, single bool) ([]*mediaUpload, map[string][]string, error) {
	uploads := []*mediaUpload{}
	fields := map[string][]string{}
	cleanup := func() {
		for _, u := range uploads {
			_ = os.Remove(u.Path)
		}
	}
	mr, err := r.MultipartReader()
	if err != nil {
		return nil, nil, mediaErr(400, "上传请求格式错误，请使用 multipart/form-data")
	}
	uploadsDir := a.storagePath("uploads")
	if err := os.MkdirAll(uploadsDir, 0o755); err != nil {
		return nil, nil, err
	}
	const (
		mediaMaxFormFields     = 64
		mediaMaxFieldBytes     = 64 << 10
		mediaMaxTotalFieldSize = 256 << 10
	)
	fieldCount, fieldTotal := 0, 0
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			cleanup()
			return nil, nil, mediaErr(400, "上传请求读取失败")
		}
		name := part.FormName()
		filename := part.FileName()
		if filename == "" {
			fieldCount++
			if fieldCount > mediaMaxFormFields {
				part.Close()
				cleanup()
				return nil, nil, mediaErr(413, "表单字段数量超过上限")
			}
			data, rerr := io.ReadAll(io.LimitReader(part, mediaMaxFieldBytes+1))
			part.Close()
			if rerr != nil {
				cleanup()
				return nil, nil, mediaErr(400, "上传请求读取失败")
			}
			fieldTotal += len(data)
			if len(data) > mediaMaxFieldBytes || fieldTotal > mediaMaxTotalFieldSize {
				cleanup()
				return nil, nil, mediaErr(413, "上传表单字段超过大小上限")
			}
			fields[name] = append(fields[name], string(data))
			continue
		}
		if name != field {
			part.Close()
			cleanup()
			if single {
				return nil, nil, mediaErr(400, "一次只能上传一个文件")
			}
			return nil, nil, mediaErr(400, "上传字段名应为 files")
		}
		if single && len(uploads) >= 1 {
			part.Close()
			cleanup()
			return nil, nil, mediaErr(400, "一次只能上传一个文件")
		}
		if len(uploads) >= maxFiles {
			part.Close()
			cleanup()
			return nil, nil, mediaErr(413, fmt.Sprintf("单次最多上传 %d 个文件", mediaMaxBatchFiles))
		}
		mimeType := strings.TrimSpace(part.Header.Get("Content-Type"))
		if idx := strings.IndexByte(mimeType, ';'); idx >= 0 {
			mimeType = strings.TrimSpace(mimeType[:idx])
		}
		orig := mediaDecodeUploadFilename(filename)
		ext := strings.ToLower(path.Ext(orig))
		lowerMime := strings.ToLower(mimeType)
		if ext == ".svg" || strings.Contains(lowerMime, "svg") {
			part.Close()
			cleanup()
			return nil, nil, mediaErr(400, "请上传 JPG / PNG / WebP 等位图素材，不支持 SVG")
		}
		if !mediaAllowedExt[ext] && mediaMimeExt[lowerMime] == "" {
			part.Close()
			cleanup()
			return nil, nil, mediaErr(400, "仅支持 JPG / PNG / WebP / GIF 图片、常见视频或音频素材")
		}
		storedExt := ext
		if !mediaAllowedExt[storedExt] {
			storedExt = mediaMimeExt[lowerMime]
		}
		storedName := fmt.Sprintf("%d_%s%s", time.Now().UnixMilli(), newID("f"), storedExt)
		fullPath := filepath.Join(uploadsDir, storedName)
		dst, ferr := os.OpenFile(fullPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if ferr != nil {
			part.Close()
			cleanup()
			return nil, nil, ferr
		}
		written, cerr := io.Copy(dst, io.LimitReader(part, mediaMaxUploadBytes+1))
		closeErr := dst.Close()
		part.Close()
		if cerr != nil || closeErr != nil {
			_ = os.Remove(fullPath)
			cleanup()
			return nil, nil, mediaErr(400, "上传文件保存失败")
		}
		if written > mediaMaxUploadBytes {
			_ = os.Remove(fullPath)
			cleanup()
			return nil, nil, mediaErr(413, "文件不能超过 250MB")
		}
		if written == 0 {
			_ = os.Remove(fullPath)
			cleanup()
			return nil, nil, mediaErr(400, "文件不能为空")
		}
		uploads = append(uploads, &mediaUpload{
			OriginalName: orig, FileName: storedName, Path: fullPath, Mime: mediaExtMime[storedExt], Ext: storedExt, Size: written,
		})
	}
	return uploads, fields, nil
}

func mediaRemoveUploads(uploads []*mediaUpload) {
	for _, u := range uploads {
		if u != nil && u.Path != "" {
			_ = os.Remove(u.Path)
		}
	}
}

// mediaInspectUploadedImage validates an uploaded image before it is stored as
// an asset: DecodeConfig must succeed within the pixel/side budget, or the file
// must carry a WebP signature (the stdlib has no WebP decoder, so it stays
// accepted without dimensions or a generated thumbnail).
func mediaInspectUploadedImage(path string) (any, any, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, mediaErr(400, "上传文件读取失败")
	}
	defer f.Close()
	head := make([]byte, 12)
	n, _ := io.ReadFull(f, head)
	head = head[:n]
	if _, err := f.Seek(0, io.SeekStart); err == nil {
		if cfg, _, cfgErr := image.DecodeConfig(f); cfgErr == nil {
			if verr := mediaValidateImageConfig(cfg); verr != nil {
				return nil, nil, verr
			}
			return int64(cfg.Width), int64(cfg.Height), nil
		}
	}
	if len(head) >= 12 && string(head[:4]) == "RIFF" && string(head[8:12]) == "WEBP" {
		return nil, nil, nil
	}
	return nil, nil, mediaErr(400, "图片文件无法解析或已损坏")
}

func (a *App) mediaSaveUploadedAsset(up *mediaUpload, userID int64, projectID any, category, name string, tags []string, description string) (map[string]any, error) {
	ext := strings.ToLower(up.Ext)
	canonicalMime := mediaExtMime[ext]
	if canonicalMime == "" {
		return nil, mediaErr(400, "不支持的素材格式")
	}
	up.Mime = canonicalMime
	mimeLower := strings.ToLower(canonicalMime)
	typ := ""
	switch {
	case strings.HasPrefix(mimeLower, "video/"):
		typ = "video"
	case strings.HasPrefix(mimeLower, "audio/"):
		typ = "audio"
	case strings.HasPrefix(mimeLower, "image/"):
		typ = "image"
	}
	if typ == "" {
		switch ext {
		case ".mp4", ".mov", ".webm":
			typ = "video"
		case ".mp3", ".wav", ".m4a", ".ogg", ".flac":
			typ = "audio"
		default:
			typ = "image"
		}
	}
	var width, height, duration any
	if typ == "image" {
		w, h, ierr := mediaInspectUploadedImage(up.Path)
		if ierr != nil {
			_ = os.Remove(up.Path)
			return nil, ierr
		}
		width, height = w, h
	}
	size := up.Size
	if size == 0 {
		if st, err := os.Stat(up.Path); err == nil {
			size = st.Size()
		}
	}
	fileURL := "/media/uploads/" + up.FileName
	now := nowISO()
	res, err := a.execSQL(`INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, mime, size, width, height, duration, tags_json, description, is_system, created_by, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
		projectID, name, typ, category, fileURL, "", up.Mime, size, width, height, duration, jsonText(tags), description, userID, now, now)
	if err != nil {
		_ = os.Remove(up.Path)
		if strings.Contains(strings.ToUpper(err.Error()), "CONSTRAINT") {
			return nil, mediaErr(400, "数据约束冲突，请检查输入内容")
		}
		return nil, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		_ = os.Remove(up.Path)
		return nil, err
	}
	if typ == "image" {
		if thumbURL, thumbOK := a.mediaEnsureAssetThumb(id, up.Path); thumbOK {
			if _, uerr := a.execSQL("UPDATE assets SET thumb_path = ? WHERE id = ?", thumbURL, id); uerr != nil {
				logf("[thumbs] asset %d thumb_path update failed: %v", id, uerr)
			}
		}
	}
	row, found, err := a.queryRow("SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?", id)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, fmt.Errorf("asset %d not found after insert", id)
	}
	return mapAsset(row), nil
}

func (a *App) handleMediaAssetList(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.mediaAuth(w, r); !ok {
		return
	}
	q := r.URL.Query()
	where := []string{}
	params := []any{}
	if v := q.Get("type"); v != "" {
		where = append(where, "a.type = ?")
		params = append(params, v)
	}
	if v := q.Get("category"); v != "" && v != "all" {
		where = append(where, "a.category = ?")
		params = append(params, v)
	}
	if v := q.Get("projectId"); v != "" {
		where = append(where, "a.project_id = ?")
		params = append(params, toInt(v, 0))
	}
	if v := q.Get("search"); v != "" {
		like := "%" + mediaEscapeLike(v) + "%"
		where = append(where, "(a.name LIKE ? ESCAPE '\\' OR a.description LIKE ? ESCAPE '\\' OR a.tags_json LIKE ? ESCAPE '\\')")
		params = append(params, like, like, like)
	}
	clause := ""
	if len(where) > 0 {
		clause = " WHERE " + strings.Join(where, " AND ")
	}
	// Typed scan + raw tags passthrough; same columns and order as mapAsset().
	assets, err := perfQueryFast(a, "SELECT a.id, a.project_id, COALESCE(p.title, ''), a.name, a.type, a.category, a.file_path, a.thumb_path, a.mime, a.size, a.width, a.height, a.duration, a.tags_json, a.description, a.is_system, a.created_by, a.created_at, a.updated_at FROM assets a LEFT JOIN projects p ON p.id = a.project_id"+clause+" ORDER BY a.is_system DESC, a.created_at DESC LIMIT 400", scanPerfAsset, params...)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	counts := map[string]any{}
	countRows, err := a.queryRows("SELECT category, COUNT(*) AS n FROM assets GROUP BY category")
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	for _, row := range countRows {
		counts[str(row, "category")] = rowInt(row, "n")
	}
	a.json(w, 200, map[string]any{"assets": assets, "counts": counts})
}

func (a *App) handleMediaAssetUpload(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	uploads, fields, err := a.mediaParseMultipart(r, "file", 1, true)
	if err != nil {
		a.mediaFailErr(w, err, "上传失败")
		return
	}
	if len(uploads) == 0 {
		a.fail(w, 400, "请选择要上传的文件")
		return
	}
	up := uploads[0]
	category, err := mediaParseAssetCategory(mediaFormFirstOr(fields, "category", "other"), false)
	if err != nil {
		mediaRemoveUploads(uploads)
		a.mediaFailErr(w, err, "上传失败")
		return
	}
	var projectID any
	if rawPID, present := mediaFormFirst(fields, "projectId"); present && strings.TrimSpace(rawPID) != "" {
		pid := toInt(rawPID, 0)
		if pid > 0 {
			_, found, err := a.queryRow("SELECT id FROM projects WHERE id = ?", pid)
			if err != nil {
				mediaRemoveUploads(uploads)
				a.mediaFailErr(w, err, "服务器内部错误")
				return
			}
			if found {
				projectID = int64(pid)
			}
		}
	}
	originalBase := mediaOriginalBase(up.OriginalName)
	name := originalBase
	if rawName, present := mediaFormFirst(fields, "name"); present && strings.TrimSpace(rawName) != "" {
		name = strings.TrimSpace(rawName)
	}
	name = truncateRunes(name, 80)
	if name == "" {
		name = "未命名素材"
	}
	tags := mediaParseTagsForm(fields["tags"])
	description := truncateRunes(strings.TrimSpace(mediaFormFirstOr(fields, "description", "")), 500)
	asset, err := a.mediaSaveUploadedAsset(up, rowInt(auth.UserRow, "id"), projectID, category, name, tags, description)
	if err != nil {
		a.mediaFailErr(w, err, "上传失败")
		return
	}
	id := toInt(asset["id"], 0)
	a.logActivity(auth.UserRow, "上传素材", "asset", strconv.Itoa(id), name, a.clientIP(r))
	a.json(w, 201, map[string]any{"asset": asset})
}

func mediaFormFirstOr(fields map[string][]string, key, fallback string) string {
	if v, ok := mediaFormFirst(fields, key); ok {
		return v
	}
	return fallback
}

func (a *App) handleMediaAssetBatchUpload(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	uploads, fields, err := a.mediaParseMultipart(r, "files", mediaMaxBatchFiles, false)
	if err != nil {
		a.mediaFailErr(w, err, "上传失败")
		return
	}
	if len(uploads) == 0 {
		a.fail(w, 400, "请至少上传一个文件")
		return
	}
	categoryRaw, categoryPresent := mediaFormFirst(fields, "category")
	if !categoryPresent {
		categoryRaw = "other"
	}
	category, err := mediaParseAssetCategory(categoryRaw, true)
	if err != nil {
		mediaRemoveUploads(uploads)
		a.mediaFailErr(w, err, "上传失败")
		return
	}
	var projectID any
	if rawPID, present := mediaFormFirst(fields, "projectId"); present && strings.TrimSpace(rawPID) != "" {
		pid := toInt(rawPID, 0)
		if pid <= 0 {
			mediaRemoveUploads(uploads)
			a.fail(w, 404, "所属项目不存在")
			return
		}
		_, found, err := a.queryRow("SELECT id FROM projects WHERE id = ?", pid)
		if err != nil {
			mediaRemoveUploads(uploads)
			a.mediaFailErr(w, err, "服务器内部错误")
			return
		}
		if !found {
			mediaRemoveUploads(uploads)
			a.fail(w, 404, "所属项目不存在")
			return
		}
		projectID = int64(pid)
	}
	tags := mediaParseTagsForm(fields["tags"])
	description := truncateRunes(strings.TrimSpace(mediaFormFirstOr(fields, "description", "")), 500)
	userID := rowInt(auth.UserRow, "id")
	assets := []map[string]any{}
	errorsList := []map[string]any{}
	for _, up := range uploads {
		name := truncateRunes(mediaOriginalBase(up.OriginalName), 80)
		if name == "" {
			name = "未命名素材"
		}
		asset, err := a.mediaSaveUploadedAsset(up, userID, projectID, category, name, tags, description)
		if err != nil {
			_ = os.Remove(up.Path)
			msg := err.Error()
			if msg == "" {
				msg = "上传失败"
			}
			errorsList = append(errorsList, map[string]any{"fileName": up.OriginalName, "error": msg})
			continue
		}
		assets = append(assets, asset)
		a.logActivity(auth.UserRow, "批量上传素材", "asset", strconv.Itoa(toInt(asset["id"], 0)), mediaJSString(asset["name"]), a.clientIP(r))
	}
	if len(assets) == 0 {
		a.json(w, 422, map[string]any{
			"error": "所有文件均上传失败", "code": "batch_upload_failed", "uploaded": 0, "failed": len(errorsList), "errors": errorsList,
		})
		return
	}
	status := 201
	if len(errorsList) > 0 {
		status = 207
	}
	a.json(w, status, map[string]any{"assets": assets, "uploaded": len(assets), "failed": len(errorsList), "errors": errorsList})
}

func (a *App) handleMediaAssetPatch(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM assets WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "素材不存在")
		return
	}
	if rowBool(row, "is_system") && !mediaIsAdminAuth(auth) {
		a.fail(w, 403, "系统内置素材仅管理员可修改")
		return
	}
	b, err := mediaParseJSONBody(r)
	if err != nil {
		a.mediaFailErr(w, err, "请求体格式错误")
		return
	}
	fields := []string{}
	params := []any{}
	push := func(col string, val any) {
		fields = append(fields, col+" = ?")
		params = append(params, val)
	}
	newName := str(row, "name")
	nameSet := false
	if v, exists := b["name"]; exists {
		nameSet = true
		s := strings.TrimSpace(mediaJSString(v))
		if s == "" || utf8.RuneCountInString(s) > 80 {
			a.fail(w, 400, "素材名称需为 1–80 个字符")
			return
		}
		newName = s
		push("name", s)
	}
	if v, exists := b["category"]; exists {
		if s, ok := v.(string); ok && mediaListHasString(mediaCategories, s) {
			push("category", s)
		}
	}
	if v, exists := b["description"]; exists {
		s := ""
		if mediaTruthy(v) {
			s = mediaJSString(v)
		}
		push("description", truncateRunes(strings.TrimSpace(s), 500))
	}
	if v, exists := b["tags"]; exists {
		push("tags_json", jsonText(mediaParseTags(v)))
	}
	oldPid := rowInt(row, "project_id")
	nextPid := oldPid
	if v, exists := b["projectId"]; exists {
		var pid int64
		if mediaTruthy(v) {
			pid = int64(toInt(v, 0))
		}
		if pid != 0 {
			_, found, err := a.queryRow("SELECT id FROM projects WHERE id = ?", pid)
			if err != nil {
				a.mediaFailErr(w, err, "服务器内部错误")
				return
			}
			if !found {
				a.fail(w, 404, "所属项目不存在")
				return
			}
			push("project_id", pid)
			nextPid = pid
		} else {
			push("project_id", nil)
			nextPid = 0
		}
	}
	if len(fields) == 0 {
		a.json(w, 200, map[string]any{"asset": mapAsset(row)})
		return
	}
	now := nowISO()
	push("updated_at", now)
	params = append(params, id)
	if _, err := a.execSQL("UPDATE assets SET "+strings.Join(fields, ", ")+" WHERE id = ?", params...); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	movedFolder := oldPid != nextPid
	detail := str(row, "name")
	if nameSet && newName != str(row, "name") {
		detail += " → " + newName
	}
	if movedFolder {
		detail += " · 调整所属项目文件夹"
	}
	action := "编辑素材"
	if movedFolder {
		action = "移动素材到文件夹"
	}
	a.logActivity(auth.UserRow, action, "asset", strconv.Itoa(id), detail, a.clientIP(r))
	updated, found, err := a.queryRow("SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "素材不存在")
		return
	}
	a.json(w, 200, map[string]any{"asset": mapAsset(updated)})
}

func (a *App) handleMediaAssetDelete(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	if !requireAdmin(auth, w) {
		return
	}
	id := pathID(r, "id")
	row, found, err := a.queryRow("SELECT * FROM assets WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "素材不存在")
		return
	}
	if _, err := a.execSQL("DELETE FROM assets WHERE id = ?", id); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if fp := str(row, "file_path"); fp != "" {
		if file := a.mediaURLToPath(fp); file != "" {
			mediaRemoveFile(file)
		}
	}
	if tp := str(row, "thumb_path"); tp != "" {
		if thumb := a.mediaURLToPath(tp); thumb != "" {
			mediaRemoveFile(thumb)
		}
	}
	// Backfilled thumbnails are addressed by asset id even when thumb_path was empty.
	if genThumb := mediaContainedPath(a.StorageDir, filepath.Join("thumbs", assetThumbName(int64(id)))); genThumb != "" {
		mediaRemoveFile(genThumb)
	}
	a.logActivity(auth.UserRow, "删除素材", "asset", strconv.Itoa(id), str(row, "name"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}

// ---------- skills & skill runs ----------

func mediaMapScriptRunWithRetention(row Row) map[string]any {
	m := mapScriptRun(row)
	if m == nil {
		return nil
	}
	m["expiredAt"] = nullableString(row, "expired_at")
	return m
}

func (a *App) mediaGetSkillRunFull(id string) (map[string]any, error) {
	row, ok, err := a.queryRow(mediaSkillRunJoin+" WHERE r.id = ?", id)
	if err != nil || !ok {
		return nil, err
	}
	return mediaMapScriptRunWithRetention(row), nil
}

func (a *App) mediaListSkillRuns(projectID, userID int) ([]map[string]any, error) {
	query := `SELECT r.id, r.project_id, r.user_id, r.skill_key, r.title, r.instruction,
      r.script_snapshot, r.options_json, r.llm_channel_id, r.llm_model, r.status,
      r.stage, r.output, r.error_message, r.finish_reason, r.prompt_tokens,
      r.completion_tokens, r.elapsed_ms, r.logs_json, r.created_at, r.started_at,
      r.completed_at, r.updated_at, r.expired_at, u.name AS user_name, l.name AS llm_channel_name
     FROM script_runs r LEFT JOIN users u ON u.id = r.user_id
     LEFT JOIN llm_channels l ON l.id = r.llm_channel_id
     WHERE r.project_id = ?`
	params := []any{projectID}
	if userID > 0 {
		query += " AND r.user_id = ?"
		params = append(params, userID)
	}
	query += " ORDER BY r.created_at DESC, r.rowid DESC LIMIT 60"
	rows, err := a.queryRows(query, params...)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		out = append(out, mediaMapScriptRunWithRetention(row))
	}
	return out, nil
}

func (a *App) mediaGetSkill(key string) (map[string]any, error) {
	row, ok, err := a.queryRow("SELECT * FROM skills WHERE key = ?", key)
	if err != nil || !ok {
		return nil, err
	}
	return mapSkill(row, true), nil
}

func mediaLLMDefaultModel(channel Row) string {
	if m := str(channel, "default_model"); m != "" {
		return m
	}
	arr := mediaSlice(jsonValue(str(channel, "models_json"), []any{}))
	if len(arr) > 0 {
		if first := mediaMap(arr[0]); first != nil {
			if id, ok := first["id"]; ok && mediaTruthy(id) {
				return mediaJSString(id)
			}
		}
	}
	return ""
}

func mediaFormatComma(n int) string {
	s := strconv.Itoa(n)
	neg := strings.HasPrefix(s, "-")
	if neg {
		s = s[1:]
	}
	var b strings.Builder
	for i, r := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(r)
	}
	if neg {
		return "-" + b.String()
	}
	return b.String()
}

func (a *App) handleMediaSkillsList(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.mediaAuth(w, r); !ok {
		return
	}
	var ch Row
	row, ok, err := a.queryRow("SELECT id, name, default_model FROM llm_channels WHERE enabled = 1 AND is_default = 1 LIMIT 1")
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if ok {
		ch = row
	} else {
		row2, ok2, err := a.queryRow("SELECT id, name, default_model FROM llm_channels WHERE enabled = 1 ORDER BY id ASC LIMIT 1")
		if err != nil {
			a.mediaFailErr(w, err, "服务器内部错误")
			return
		}
		if ok2 {
			ch = row2
		}
	}
	ready := false
	if ch != nil {
		keyRow, kok, err := a.queryRow("SELECT api_key_enc FROM llm_channels WHERE id = ?", rowInt(ch, "id"))
		if err != nil {
			a.mediaFailErr(w, err, "服务器内部错误")
			return
		}
		ready = kok && str(keyRow, "api_key_enc") != ""
	}
	rows, err := a.queryRows("SELECT * FROM skills WHERE enabled = 1 ORDER BY sort_order ASC, id ASC")
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	skills := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		skills = append(skills, mapSkill(row, false))
	}
	llmName, llmModel := "", ""
	if ready {
		llmName = str(ch, "name")
		llmModel = str(ch, "default_model")
	}
	a.json(w, 200, map[string]any{"skills": skills, "llmReady": ready, "llmName": llmName, "llmModel": llmModel})
}

func (a *App) handleMediaSkillRunList(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := pathID(r, "id")
	_, found, err := a.queryRow("SELECT id FROM projects WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "项目不存在")
		return
	}
	userID := 0
	if !mediaIsAdminAuth(auth) {
		userID = int(rowInt(auth.UserRow, "id"))
	}
	runs, err := a.mediaListSkillRuns(id, userID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.json(w, 200, map[string]any{"runs": runs})
}

func (a *App) handleMediaSkillRunCreate(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	projectID := pathID(r, "id")
	project, found, err := a.queryRow("SELECT * FROM projects WHERE id = ?", projectID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "项目不存在")
		return
	}
	b, err := mediaParseJSONBody(r)
	if err != nil {
		a.mediaFailErr(w, err, "请求体格式错误")
		return
	}
	skill, err := a.mediaGetSkill(mediaJSStringOr(b["skillKey"], ""))
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if skill == nil {
		a.fail(w, 400, "请选择要使用的内置技能")
		return
	}
	channel, found, err := a.queryRow("SELECT * FROM llm_channels WHERE enabled = 1 ORDER BY is_default DESC, id ASC LIMIT 1")
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 400, "尚未配置可用的大语言 API，请联系管理员在后台配置并启用")
		return
	}
	if str(channel, "api_key_enc") == "" {
		a.fail(w, 400, "大语言 API 尚未配置 Key，请联系管理员在后台完善")
		return
	}
	script := str(project, "script_text")
	if utf8.RuneCountInString(script) > 150000 {
		a.fail(w, 400, fmt.Sprintf("剧本共 %s 字符，超过单次技能任务上限 150,000 字符，请先拆分为单集后分别运行", mediaFormatComma(utf8.RuneCountInString(script))))
		return
	}
	instruction := ""
	if v, exists := b["instruction"]; exists && v != nil {
		instruction = truncateRunes(strings.TrimSpace(mediaJSString(v)), 4000)
	}
	if strings.TrimSpace(script) == "" && utf8.RuneCountInString(instruction) < 2 {
		a.fail(w, 400, "请先上传剧本，或至少填写本次任务说明")
		return
	}
	options := map[string]any{}
	bOptions := mediaMap(b["options"])
	for _, rawField := range mediaSlice(skill["fields"]) {
		field := mediaMap(rawField)
		if field == nil {
			continue
		}
		key := mediaJSString(field["key"])
		var raw any
		if bOptions != nil {
			raw = bOptions[key]
		}
		if mediaStrictStrEqual(field["type"], "select") {
			valid := false
			for _, rawOpt := range mediaSlice(field["options"]) {
				opt := mediaMap(rawOpt)
				if opt != nil && mediaStrictEqual(opt["value"], raw) {
					valid = true
					break
				}
			}
			if valid {
				options[key] = raw
			} else if dv, exists := field["defaultValue"]; exists {
				options[key] = dv
			}
		} else {
			v := raw
			if v == nil {
				if dv, exists := field["defaultValue"]; exists {
					v = dv
				}
			}
			if v == nil {
				v = ""
			}
			options[key] = truncateRunes(strings.TrimSpace(mediaJSString(v)), 400)
		}
	}
	if mediaJSString(options["scope"]) == "all" && str(skill, "key") == "flova_emotion_director" {
		options["scope"] = "all"
	}
	runID := newID("run")
	now := nowISO()
	label := ""
	if instruction != "" {
		label = truncateRunes(instruction, 26)
	} else if fn := str(project, "script_filename"); fn != "" {
		label = fn
	} else {
		label = str(project, "title")
	}
	title := mediaJSString(skill["shortName"]) + " · " + label
	if utf8.RuneCountInString(instruction) > 26 {
		title += "…"
	}
	model := mediaLLMDefaultModel(channel)
	skillKey := str(skill, "key")
	skillName := str(skill, "name")
	runInstruction := instruction
	if runInstruction == "" {
		runInstruction = str(skill, "defaultInstruction")
	}
	userID := rowInt(auth.UserRow, "id")
	logsJSON := jsonText(mediaLogs([2]string{now, fmt.Sprintf("已创建「%s」任务，等待执行", skillName)}))
	err = a.withTx(func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO script_runs (id, project_id, user_id, skill_key, title, instruction, script_snapshot, options_json, llm_channel_id, llm_model, status, stage, logs_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '排队中', ?, ?, ?)`,
			runID, projectID, userID, skillKey, title, runInstruction, script, jsonText(options), rowInt(channel, "id"), model, logsJSON, now, now)
		return err
	})
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.logActivity(auth.UserRow, "运行内置技能生成提示词", "script_run", runID,
		fmt.Sprintf("%s · 项目《%s》", skillName, str(project, "title")), a.clientIP(r))
	run, err := a.mediaGetSkillRunFull(runID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.kickScriptRun(runID)
	a.json(w, 201, map[string]any{"run": run})
}

func (a *App) handleMediaSkillRunGet(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	run, err := a.mediaGetSkillRunFull(id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if run == nil {
		a.fail(w, 404, "技能任务不存在")
		return
	}
	if !mediaCanAccessOwned(auth, run["userId"]) {
		a.fail(w, 404, "技能任务不存在")
		return
	}
	a.json(w, 200, map[string]any{"run": run})
}

func (a *App) handleMediaSkillRunCancel(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	row, found, err := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "任务不存在")
		return
	}
	userID := rowInt(auth.UserRow, "id")
	if !mediaIsAdminAuth(auth) && rowInt(row, "user_id") != userID {
		a.fail(w, 403, "无权取消该任务")
		return
	}
	status := str(row, "status")
	var message string
	if status == "queued" {
		message = "任务已取消"
	} else if status == "processing" {
		message = "已停止生成任务"
	} else {
		a.fail(w, 409, "任务已结束，无需取消")
		return
	}
	a.cancelScriptRun(id)
	a.logActivity(auth.UserRow, "取消技能任务", "script_run", id, message, a.clientIP(r))
	run, err := a.mediaGetSkillRunFull(id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.json(w, 200, map[string]any{"ok": true, "message": message, "run": run})
}

func (a *App) handleMediaSkillRunRetry(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	old, found, err := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "原技能任务不存在")
		return
	}
	if !mediaIsAdminAuth(auth) && rowInt(old, "user_id") != rowInt(auth.UserRow, "id") {
		a.fail(w, 403, "只能重试自己的技能任务")
		return
	}
	if st := str(old, "status"); st != "failed" && st != "canceled" {
		a.fail(w, 409, "仅失败或已取消的技能任务可以重试")
		return
	}
	project, pfound, err := a.queryRow("SELECT * FROM projects WHERE id = ?", rowInt(old, "project_id"))
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !pfound {
		a.fail(w, 404, "所属项目已不存在")
		return
	}
	channel, cfound, err := a.queryRow("SELECT * FROM llm_channels WHERE enabled = 1 AND api_key_enc != '' ORDER BY is_default DESC, id ASC LIMIT 1")
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !cfound {
		a.fail(w, 400, "没有可用的大语言 API，请联系管理员")
		return
	}
	runID := newID("run")
	now := nowISO()
	script := str(project, "script_text")
	if script == "" {
		script = str(old, "script_snapshot")
	}
	optionsJSON := str(old, "options_json")
	if strings.TrimSpace(optionsJSON) == "" {
		optionsJSON = "{}"
	}
	model := mediaLLMDefaultModel(channel)
	userID := rowInt(auth.UserRow, "id")
	logsJSON := jsonText(mediaLogs([2]string{now, fmt.Sprintf("从任务 %s 重试创建", str(old, "id"))}))
	err = a.withTx(func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO script_runs (id, project_id, user_id, skill_key, title, instruction, script_snapshot, options_json, llm_channel_id, llm_model, status, stage, logs_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '排队中', ?, ?, ?)`,
			runID, rowInt(old, "project_id"), userID, str(old, "skill_key"), str(old, "title"), str(old, "instruction"),
			script, optionsJSON, rowInt(channel, "id"), model, logsJSON, now, now)
		return err
	})
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.logActivity(auth.UserRow, "重试技能任务", "script_run", runID, str(old, "title"), a.clientIP(r))
	run, err := a.mediaGetSkillRunFull(runID)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.kickScriptRun(runID)
	a.json(w, 201, map[string]any{"run": run})
}

func (a *App) handleMediaSkillRunDelete(w http.ResponseWriter, r *http.Request) {
	auth, ok := a.mediaAuth(w, r)
	if !ok {
		return
	}
	if !requireAdmin(auth, w) {
		return
	}
	id := r.PathValue("id")
	row, found, err := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
	if err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	if !found {
		a.fail(w, 404, "技能任务不存在")
		return
	}
	status := str(row, "status")
	if status == "queued" || status == "processing" {
		a.fail(w, 409, "进行中的任务请先取消后再删除")
		return
	}
	if _, err := a.execSQL("DELETE FROM script_runs WHERE id = ?", str(row, "id")); err != nil {
		a.mediaFailErr(w, err, "服务器内部错误")
		return
	}
	a.logActivity(auth.UserRow, "删除技能任务", "script_run", str(row, "id"), str(row, "title"), a.clientIP(r))
	a.json(w, 200, map[string]any{"ok": true})
}
