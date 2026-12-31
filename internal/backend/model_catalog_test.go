package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func catalogPrepareEnv(t *testing.T) {
	t.Helper()
	t.Setenv("DISABLE_WORKERS", "1")
	t.Setenv("OUTBOUND_PROXY", "")
	t.Setenv("SEEDANCE_API_KEY", "")
	t.Setenv("SEEDANCE_BASE_URL", "")
	t.Setenv("SEED_DEMO", "")
	t.Setenv("APP_ADMIN_EMAIL", "")
	t.Setenv("APP_ADMIN_NAME", "")
	t.Setenv("APP_ADMIN_PASSWORD", "catalog-pass-123")
}

func catalogStrings(v any) []string {
	switch xs := v.(type) {
	case []string:
		return append([]string{}, xs...)
	case []any:
		out := make([]string, 0, len(xs))
		for _, x := range xs {
			out = append(out, provText(x))
		}
		return out
	}
	return nil
}

func catalogEqualStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func catalogModelKind(m map[string]any) string {
	if k := provText(m["kind"]); k != "" {
		return k
	}
	return "video"
}

func catalogFindModel(models []map[string]any, kind, key string) map[string]any {
	for _, m := range models {
		if catalogModelKind(m) == kind && provText(m["key"]) == key {
			return m
		}
	}
	return nil
}

func catalogFindModelByID(models []map[string]any, kind, id string) map[string]any {
	for _, m := range models {
		if catalogModelKind(m) == kind && provText(m["id"]) == id {
			return m
		}
	}
	return nil
}

func catalogLoadModels(t *testing.T, app *App) []map[string]any {
	t.Helper()
	row, ok, err := app.queryRow("SELECT * FROM channels WHERE provider = 'seedance' AND (lower(base_url) LIKE '%seedance.nz%' OR name LIKE '%真真%') ORDER BY id LIMIT 1")
	if err != nil || !ok || row == nil {
		t.Fatalf("load zhenzhen channel: ok=%v err=%v", ok, err)
	}
	parsed, ok := jsonValue(str(row, "models_json"), []any{}).([]any)
	if !ok {
		t.Fatalf("models_json is not an array")
	}
	out := make([]map[string]any, 0, len(parsed))
	for _, item := range parsed {
		m := provMap(item)
		if m != nil {
			out = append(out, m)
		}
	}
	return out
}

func catalogModelKeys(models []map[string]any) []string {
	out := make([]string, 0, len(models))
	for _, m := range models {
		out = append(out, catalogModelKind(m)+":"+provText(m["key"]))
	}
	return out
}

var (
	catalogNewVideoKeys = []string{
		"seedance-2.0-discount-multi", "seedance-2.5-discount-multi",
		"seedance-2.6-flash-multi", "seedance-2.6-standard-multi", "zhenzhen-video-muse",
	}
	catalogNewImageKeys = []string{"kling-v4-image", "seedream-5.5-i2i"}
	catalogNewKeys      = append(append([]string{}, catalogNewVideoKeys...), catalogNewImageKeys...)
)

func catalogIsNewKey(key string) bool {
	for _, k := range catalogNewKeys {
		if k == key {
			return true
		}
	}
	return false
}

func TestModelCatalogFreshSeedIncludesZhenzhenV2Models(t *testing.T) {
	catalogPrepareEnv(t)
	app := newAuditTestApp(t)
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase: %v", err)
	}
	models := catalogLoadModels(t, app)

	type videoWant struct {
		key, id         string
		modes, res      []string
		durations       []int
		pricePerSecond  float64
		maxDuration     int
		ratios          []string
		supportsAudioOK bool
	}
	standardRatios := []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"}
	videoWants := []videoWant{
		{"seedance-2.0-discount-multi", "seedance-2.0-discount-multi", []string{"omniref"}, []string{"480P", "720P", "1080P", "2K", "4K"}, []int{4, 5, 6, 8, 10, 12, 15}, 0.28, 15, standardRatios, true},
		{"seedance-2.5-discount-multi", "seedance-2.5-discount-multi", []string{"omniref"}, []string{"480P", "720P", "1080P", "2K", "4K"}, []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30}, 0.428571, 30, standardRatios, true},
		{"seedance-2.6-flash-multi", "seedance-2.6-flash-multi", []string{"omniref"}, []string{"720P", "1080P"}, []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30}, 0.97, 30, standardRatios, true},
		{"seedance-2.6-standard-multi", "seedance-2.6-standard-multi", []string{"omniref"}, []string{"720P", "1080P", "4K"}, []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30}, 0.45, 30, standardRatios, true},
		{"zhenzhen-video-muse", "zhenzhen-video-muse", []string{"omniref", "text"}, []string{"720P"}, []int{4, 5, 6, 8, 10}, 0.10, 10, []string{"9:16", "16:9", "1:1", "4:3", "3:4", "3:2", "2:3", "自适应"}, true},
	}
	for _, want := range videoWants {
		m := catalogFindModel(models, "video", want.key)
		if m == nil {
			t.Fatalf("fresh seed missing video model %q; keys=%v", want.key, catalogModelKeys(models))
		}
		if got := provText(m["id"]); got != want.id {
			t.Fatalf("%s id = %q, want %q", want.key, got, want.id)
		}
		if got := catalogStrings(m["modes"]); !catalogEqualStrings(got, want.modes) {
			t.Fatalf("%s modes = %v, want %v", want.key, got, want.modes)
		}
		if got := catalogStrings(m["resolutions"]); !catalogEqualStrings(got, want.res) {
			t.Fatalf("%s resolutions = %v, want %v", want.key, got, want.res)
		}
		if got := catalogStrings(m["ratios"]); !catalogEqualStrings(got, want.ratios) {
			t.Fatalf("%s ratios = %v, want %v", want.key, got, want.ratios)
		}
		durations := catalogStrings(m["durations"])
		if len(durations) != len(want.durations) {
			t.Fatalf("%s durations = %v, want %v", want.key, durations, want.durations)
		}
		for i, d := range want.durations {
			if durations[i] != fmt.Sprint(d) {
				t.Fatalf("%s durations = %v, want %v", want.key, durations, want.durations)
			}
		}
		if rate, ok := seedVideoRateFor(want.key); ok {
			if got := toFloat(m["pricePerSecond"], -1); got != rate.base {
				t.Fatalf("%s pricePerSecond = %v, want %v", want.key, got, rate.base)
			}
			byRes := provMap(m["pricePerSecondByResolution"])
			if len(byRes) != len(rate.byRes) {
				t.Fatalf("%s pricePerSecondByResolution = %v, want %v", want.key, byRes, rate.byRes)
			}
			for res, wantRate := range rate.byRes {
				if got := toFloat(byRes[res], -1); got != wantRate {
					t.Fatalf("%s pricePerSecondByResolution[%s] = %v, want %v", want.key, res, got, wantRate)
				}
			}
		} else if got := toFloat(m["pricePerSecond"], -1); got != want.pricePerSecond {
			t.Fatalf("%s pricePerSecond = %v, want %v", want.key, got, want.pricePerSecond)
		}
		if !toBool(m["supportsAudio"]) {
			t.Fatalf("%s supportsAudio = false, want true", want.key)
		}
		if m["name"] == nil || provText(m["name"]) == "" || m["description"] == nil || provText(m["description"]) == "" {
			t.Fatalf("%s missing name/description", want.key)
		}
	}

	kling := catalogFindModel(models, "image", "kling-v4-image")
	if kling == nil {
		t.Fatalf("fresh seed missing image model kling-v4-image; keys=%v", catalogModelKeys(models))
	}
	if provText(kling["id"]) != "kling-v4-image" || provText(kling["name"]) != "Kling 4.0 图片" {
		t.Fatalf("kling identity wrong: %v / %v", kling["id"], kling["name"])
	}
	if !catalogEqualStrings(catalogStrings(kling["resolutions"]), []string{"2K", "4K"}) {
		t.Fatalf("kling resolutions = %v", kling["resolutions"])
	}
	if !catalogEqualStrings(catalogStrings(kling["ratios"]), []string{"auto", "16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9"}) {
		t.Fatalf("kling ratios = %v", kling["ratios"])
	}
	if !toBool(kling["supportsEdit"]) || int(toInt(kling["maxRefs"], 0)) != 10 || !catalogEqualStrings(catalogStrings(kling["outputFormats"]), []string{"png"}) {
		t.Fatalf("kling flags wrong: edit=%v refs=%v formats=%v", kling["supportsEdit"], kling["maxRefs"], kling["outputFormats"])
	}
	if toBool(kling["supportsTransparent"]) || toBool(kling["supportsQuality"]) {
		t.Fatalf("kling transparent/quality flags should be false")
	}
	if got := toFloat(kling["price"], -1); got != 0.45 {
		t.Fatalf("kling price = %v, want 0.45", got)
	}
	pbr, _ := kling["priceByResolution"].(map[string]any)
	if pbr == nil || toFloat(pbr["2K"], -1) != 0.45 || toFloat(pbr["4K"], -1) != 0.72 {
		t.Fatalf("kling priceByResolution = %v", kling["priceByResolution"])
	}

	i2i := catalogFindModel(models, "image", "seedream-5.5-i2i")
	if i2i == nil {
		t.Fatalf("fresh seed missing image model seedream-5.5-i2i; keys=%v", catalogModelKeys(models))
	}
	if provText(i2i["id"]) != "seedream-v5.5-i2i" || provText(i2i["name"]) != "Seedream 5.5 图生图" {
		t.Fatalf("i2i identity wrong: %v / %v", i2i["id"], i2i["name"])
	}
	if !catalogEqualStrings(catalogStrings(i2i["resolutions"]), []string{"1K", "1.5K", "2K"}) {
		t.Fatalf("i2i resolutions = %v", i2i["resolutions"])
	}
	if !catalogEqualStrings(catalogStrings(i2i["ratios"]), []string{"1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"}) {
		t.Fatalf("i2i ratios = %v", i2i["ratios"])
	}
	if !toBool(i2i["supportsEdit"]) || int(toInt(i2i["maxRefs"], 0)) != 10 || !catalogEqualStrings(catalogStrings(i2i["outputFormats"]), []string{"png", "jpeg"}) {
		t.Fatalf("i2i flags wrong: edit=%v refs=%v formats=%v", i2i["supportsEdit"], i2i["maxRefs"], i2i["outputFormats"])
	}
	if !toBool(i2i["supportsTransparent"]) || toBool(i2i["supportsQuality"]) {
		t.Fatalf("i2i transparent/quality flags wrong")
	}
	if got := toFloat(i2i["price"], -1); got != 0.18 {
		t.Fatalf("i2i price = %v, want 0.18", got)
	}
	i2iPbr, _ := i2i["priceByResolution"].(map[string]any)
	if i2iPbr == nil || toFloat(i2iPbr["1K"], -1) != 0.18 || toFloat(i2iPbr["1.5K"], -1) != 0.18 || toFloat(i2iPbr["2K"], -1) != 0.30 {
		t.Fatalf("i2i priceByResolution = %v", i2i["priceByResolution"])
	}

	// Existing Seedream 5.5 t2i entry stays single and unchanged in meaning.
	t2iCount := 0
	for _, m := range models {
		if catalogModelKind(m) == "image" && provText(m["key"]) == "seedream-5.5" {
			t2iCount++
			if provText(m["id"]) != "seedream-v5.5-t2i" || provText(m["name"]) != "Seedream 5.5" {
				t.Fatalf("existing seedream-5.5 entry changed: id=%v name=%v", m["id"], m["name"])
			}
		}
	}
	if t2iCount != 1 {
		t.Fatalf("seedream-5.5 entries = %d, want exactly 1", t2iCount)
	}
	if byID := catalogFindModelByID(models, "image", "seedream-v5.5-t2i"); byID == nil {
		t.Fatalf("seedream-v5.5-t2i missing after fresh seed")
	}
	if dup := catalogFindModelByID(models, "image", "seedream-v5.5-i2i"); dup == nil || provText(dup["key"]) != "seedream-5.5-i2i" {
		t.Fatalf("seedream-v5.5-i2i lookup by id failed")
	}

	// No duplicate kind+key pairs across the whole catalog.
	seen := map[string]bool{}
	for _, m := range models {
		k := catalogModelKind(m) + ":" + provText(m["key"])
		if seen[k] {
			t.Fatalf("duplicate model entry %q in fresh catalog", k)
		}
		seen[k] = true
	}
	if got := app.getSetting("zhenzhen_catalog_v2", ""); got != "1" {
		t.Fatalf("zhenzhen_catalog_v2 = %q, want 1", got)
	}
}

func TestModelCatalogUpgradeMigrationAppendsOnce(t *testing.T) {
	catalogPrepareEnv(t)
	app := newAuditTestApp(t)

	oldModels := []map[string]any{}
	for _, m := range seedModels() {
		if !catalogIsNewKey(provText(m["key"])) {
			oldModels = append(oldModels, m)
		}
	}
	oldModels[0] = provMap(jsonValue(jsonText(oldModels[0]), nil)) // deep copy before admin edit
	oldModels[0]["name"] = "管理员改名模型"
	oldModels[0]["pricePerSecond"] = 0.66
	oldModels = append(oldModels, seedHappyWanModel())
	for _, m := range seedImageModels() {
		if !catalogIsNewKey(provText(m["key"])) {
			oldModels = append(oldModels, m)
		}
	}
	now := nowISO()
	res, err := app.execSQL(
		`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		 VALUES (?, 'seedance', ?, '', '', ?, 1, 1, 1, 3, 1800, '', ?, ?)`,
		"真真 AI · Seedance", "https://api.seedance.nz", jsonText(oldModels), now, now,
	)
	if err != nil {
		t.Fatalf("insert legacy zhenzhen channel: %v", err)
	}
	channelID, _ := res.LastInsertId()
	if err := app.setSetting("zhenzhen_defaults_v1", "1"); err != nil {
		t.Fatalf("set zhenzhen_defaults_v1: %v", err)
	}

	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase migration: %v", err)
	}
	models := catalogLoadModels(t, app)
	if len(models) != len(oldModels)+len(catalogNewKeys) {
		t.Fatalf("models len = %d, want %d (old %d + new %d); keys=%v", len(models), len(oldModels)+len(catalogNewKeys), len(oldModels), len(catalogNewKeys), catalogModelKeys(models))
	}
	for i := range oldModels {
		if got, want := jsonText(models[i]), jsonText(oldModels[i]); got != want {
			t.Fatalf("existing model at index %d changed:\n got=%s\nwant=%s", i, got, want)
		}
	}
	for i, key := range catalogNewKeys {
		got := models[len(oldModels)+i]
		if provText(got["key"]) != key {
			t.Fatalf("appended model %d = %q, want %q", i, provText(got["key"]), key)
		}
	}
	if got := app.getSetting("zhenzhen_catalog_v2", ""); got != "1" {
		t.Fatalf("zhenzhen_catalog_v2 = %q, want 1", got)
	}

	// Admin removes one newly added model and edits another; a second seed run must not undo it.
	edited := []map[string]any{}
	for _, m := range models {
		if provText(m["key"]) == "kling-v4-image" {
			continue
		}
		if provText(m["key"]) == "seedance-2.6-flash-multi" {
			m["pricePerSecond"] = 0.55
		}
		edited = append(edited, m)
	}
	if _, err := app.execSQL("UPDATE channels SET models_json = ? WHERE id = ?", jsonText(edited), channelID); err != nil {
		t.Fatalf("simulate admin edit: %v", err)
	}
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("second seedDatabase: %v", err)
	}
	after := catalogLoadModels(t, app)
	if len(after) != len(edited) {
		t.Fatalf("models len after second seed = %d, want %d", len(after), len(edited))
	}
	if catalogFindModel(after, "image", "kling-v4-image") != nil {
		t.Fatalf("admin-deleted kling-v4-image was re-added on second seed")
	}
	if m := catalogFindModel(after, "video", "seedance-2.6-flash-multi"); m == nil || toFloat(m["pricePerSecond"], 0) != 0.55 {
		t.Fatalf("admin edit to seedance-2.6-flash-multi lost: %v", m)
	}
	if got, want := jsonText(after), jsonText(edited); got != want {
		t.Fatalf("second seed modified models_json:\n got=%s\nwant=%s", got, want)
	}
	// Direct migration call is also a no-op once flagged.
	if err := app.ensureZhenzhenCatalogV2(); err != nil {
		t.Fatalf("ensureZhenzhenCatalogV2 second call: %v", err)
	}
	if got, want := jsonText(catalogLoadModels(t, app)), jsonText(edited); got != want {
		t.Fatalf("ensureZhenzhenCatalogV2 re-added deleted model:\n got=%s\nwant=%s", got, want)
	}
}

func TestModelCatalogImageBuilders(t *testing.T) {
	t.Run("kling-v4-image top-level fields", func(t *testing.T) {
		body, err := provBuildImageRequest(map[string]any{"id": "kling-v4-image"}, map[string]any{
			"prompt": "a red sports car", "resolution": "4K", "ratio": "16:9", "outputFormat": "png",
		}, []string{"https://example.com/a.png", "https://example.com/b.png"})
		if err != nil {
			t.Fatalf("provBuildImageRequest: %v", err)
		}
		if provText(body["model"]) != "kling-v4-image" || provText(body["prompt"]) != "a red sports car" {
			t.Fatalf("kling model/prompt wrong: %v", body)
		}
		if toInt(body["n"], 0) != 1 && provInt(body["n"], 0) != 1 {
			t.Fatalf("kling n = %v, want 1", body["n"])
		}
		if body["size"] != "16:9" {
			t.Fatalf("kling size = %v, want 16:9", body["size"])
		}
		if body["resolution"] != "4k" {
			t.Fatalf("kling resolution = %v, want 4k", body["resolution"])
		}
		if imgs, _ := body["images"].([]string); len(imgs) != 2 || imgs[0] != "https://example.com/a.png" || imgs[1] != "https://example.com/b.png" {
			t.Fatalf("kling images = %v", body["images"])
		}
		if _, has := body["metadata"]; has {
			t.Fatalf("kling body must not contain metadata: %v", body)
		}
		if _, has := body["output_format"]; has {
			t.Fatalf("kling body must not contain output_format: %v", body)
		}
	})
	t.Run("kling-v4-image auto size and 2k default", func(t *testing.T) {
		for _, ratio := range []string{"auto", "自适应", "adaptive"} {
			body, err := provBuildImageRequest(map[string]any{"id": "kling-v4-image"}, map[string]any{
				"prompt": "teapot", "resolution": "2K", "ratio": ratio,
			}, nil)
			if err != nil {
				t.Fatalf("ratio %q: %v", ratio, err)
			}
			if body["size"] != "auto" || body["resolution"] != "2k" {
				t.Fatalf("ratio %q: size=%v resolution=%v, want auto/2k", ratio, body["size"], body["resolution"])
			}
			if _, has := body["images"]; has {
				t.Fatalf("ratio %q: kling without refs must omit images: %v", ratio, body)
			}
			if _, has := body["metadata"]; has {
				t.Fatalf("ratio %q: kling must not contain metadata", ratio)
			}
		}
	})
	t.Run("kling-v4-image rejects more than 10 refs", func(t *testing.T) {
		refs := make([]string, 11)
		for i := range refs {
			refs[i] = fmt.Sprintf("https://example.com/%d.png", i)
		}
		_, err := provBuildImageRequest(map[string]any{"id": "kling-v4-image"}, map[string]any{"prompt": "x", "resolution": "2K", "ratio": "1:1"}, refs)
		catalogWantProviderErr(t, err, 400, "Kling 4.0 图片最多支持 10 张参考图")
	})
	t.Run("seedream-v5.5-i2i includes images and metadata", func(t *testing.T) {
		body, err := provBuildImageRequest(map[string]any{"id": "seedream-v5.5-i2i"}, map[string]any{
			"prompt": "把背景换成浅灰摄影棚", "resolution": "2K", "ratio": "16:9", "outputFormat": "jpeg",
		}, []string{"https://example.com/ref.png"})
		if err != nil {
			t.Fatalf("provBuildImageRequest i2i: %v", err)
		}
		if provText(body["model"]) != "seedream-v5.5-i2i" {
			t.Fatalf("i2i model = %v", body["model"])
		}
		imgs, _ := body["images"].([]string)
		if len(imgs) != 1 || imgs[0] != "https://example.com/ref.png" {
			t.Fatalf("i2i images = %v", body["images"])
		}
		meta, _ := body["metadata"].(map[string]any)
		if meta == nil {
			t.Fatalf("i2i missing metadata: %v", body)
		}
		if meta["output_format"] != "jpeg" || meta["resolution"] != "2k" {
			t.Fatalf("i2i metadata output_format=%v resolution=%v, want jpeg/2k", meta["output_format"], meta["resolution"])
		}
		if w, h := toInt(meta["width"], 0), toInt(meta["height"], 0); w <= 0 || h <= 0 || w <= h {
			t.Fatalf("i2i metadata width/height = %v×%v, want landscape dimensions", meta["width"], meta["height"])
		}
		if meta["background"] != "opaque" {
			t.Fatalf("i2i metadata background = %v, want opaque", meta["background"])
		}
	})
	t.Run("seedream-v5.5-i2i transparent png", func(t *testing.T) {
		body, err := provBuildImageRequest(map[string]any{"id": "dola-seedream-5.5-i2i"}, map[string]any{
			"prompt": "character sticker", "resolution": "1K", "ratio": "1:1", "outputFormat": "jpeg", "transparent": true,
		}, []string{"https://example.com/ref.png"})
		if err != nil {
			t.Fatalf("provBuildImageRequest dola i2i: %v", err)
		}
		meta, _ := body["metadata"].(map[string]any)
		if meta == nil || meta["output_format"] != "png" || meta["background"] != "transparent" || meta["resolution"] != "1k" {
			t.Fatalf("transparent i2i metadata wrong: %v", body["metadata"])
		}
	})
	t.Run("seedream-v5.5-i2i requires reference", func(t *testing.T) {
		_, err := provBuildImageRequest(map[string]any{"id": "seedream-v5.5-i2i"}, map[string]any{"prompt": "x", "resolution": "1K", "ratio": "1:1"}, nil)
		catalogWantProviderErr(t, err, 400, "Seedream 图生图至少需要一张参考图")
	})
	t.Run("seedream-v5.5-i2i rejects more than 10 refs", func(t *testing.T) {
		refs := make([]string, 11)
		for i := range refs {
			refs[i] = fmt.Sprintf("https://example.com/%d.png", i)
		}
		_, err := provBuildImageRequest(map[string]any{"id": "seedream-v5.5-i2i"}, map[string]any{"prompt": "x", "resolution": "1K", "ratio": "1:1"}, refs)
		catalogWantProviderErr(t, err, 400, "Seedream 图生图最多支持 10 张参考图")
	})
	t.Run("seedream-v5.5 t2i still rejects reference images", func(t *testing.T) {
		_, err := provBuildImageRequest(map[string]any{"id": "seedream-v5.5-t2i"}, map[string]any{"prompt": "x", "resolution": "1K", "ratio": "1:1"}, []string{"https://example.com/ref.png"})
		catalogWantProviderErr(t, err, 400, "该 Seedream 文生图模型不支持参考图")
	})
}

func catalogWantProviderErr(t *testing.T, err error, status int, substr string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected *ProviderError containing %q, got nil", substr)
	}
	var pe *ProviderError
	if !errors.As(err, &pe) {
		t.Fatalf("expected *ProviderError, got %T: %v", err, err)
	}
	if status != 0 && pe.Status != status {
		t.Fatalf("ProviderError status = %d, want %d (msg=%s)", pe.Status, status, pe.Message)
	}
	if substr != "" && !strings.Contains(pe.Message, substr) {
		t.Fatalf("ProviderError message = %q, want substring %q", pe.Message, substr)
	}
}

type catalogCapturedRequest struct {
	Method string
	Path   string
	Body   map[string]any
}

func catalogStubSubmitServer(t *testing.T, response string, captured *[]catalogCapturedRequest) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		*captured = append(*captured, catalogCapturedRequest{Method: r.Method, Path: r.URL.Path, Body: body})
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(response))
	}))
	t.Cleanup(ts.Close)
	return ts
}

func catalogSubmitPayload(mode, prompt string, extra map[string]any, refs ...map[string]any) map[string]any {
	refList := make([]any, 0, len(refs))
	for _, ref := range refs {
		refList = append(refList, ref)
	}
	payload := map[string]any{
		"mode": mode, "prompt": prompt, "duration": 5, "resolution": "1080P", "ratio": "16:9",
		"references": refList,
	}
	for k, v := range extra {
		payload[k] = v
	}
	return payload
}

func TestModelCatalogSeedanceSubmitRouting(t *testing.T) {
	catalogPrepareEnv(t)
	app := newAuditTestApp(t)
	ctx := context.Background()
	client := provClient("", 10*time.Second)

	t.Run("muse omniref image ref", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"task_id":"muse_task_1"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"key": "zhenzhen-video-muse", "id": "zhenzhen-video-muse"}
		payload := catalogSubmitPayload("omniref", "海面缓缓起伏", nil, map[string]any{"name": "a.png", "mediaType": "image", "url": "https://example.com/a.png"})
		res, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		if err != nil {
			t.Fatalf("submit muse: %v", err)
		}
		if res.ProviderTaskID != "muse_task_1" {
			t.Fatalf("muse task id = %q, want muse_task_1", res.ProviderTaskID)
		}
		if !strings.Contains(res.Log, "已提交到 Muse Video") || !strings.Contains(res.Log, "zhenzhen-video-muse") || !strings.Contains(res.Log, "muse_task_1") {
			t.Fatalf("muse log = %q", res.Log)
		}
		if len(captured) != 1 {
			t.Fatalf("muse requests = %d, want 1", len(captured))
		}
		req := captured[0]
		if req.Method != http.MethodPost || req.Path != "/v1/video/generations" {
			t.Fatalf("muse request = %s %s, want POST /v1/video/generations", req.Method, req.Path)
		}
		if req.Body["model"] != "zhenzhen-video-muse" || req.Body["prompt"] != "海面缓缓起伏" {
			t.Fatalf("muse model/prompt wrong: %v", req.Body)
		}
		imgs, _ := req.Body["images"].([]any)
		if len(imgs) != 1 || imgs[0] != "https://example.com/a.png" {
			t.Fatalf("muse images = %v", req.Body["images"])
		}
		if req.Body["size"] != "16:9" || req.Body["resolution"] != "720p" || req.Body["audio"] != true {
			t.Fatalf("muse size/resolution/audio wrong: size=%v resolution=%v audio=%v", req.Body["size"], req.Body["resolution"], req.Body["audio"])
		}
		if toFloat(req.Body["duration"], 0) != 5 {
			t.Fatalf("muse duration = %v, want 5", req.Body["duration"])
		}
		if _, has := req.Body["metadata"]; has {
			t.Fatalf("muse body must not contain metadata: %v", req.Body)
		}
	})

	t.Run("muse2 uses its own v2 contract instead of v1 prefix match", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"data":{"task_id":"muse_task_2"}}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"id": "zhenzhen-video-muse2"}
		payload := map[string]any{
			"mode": "omniref", "prompt": "gentle pan", "ratio": "自适应", "resolution": "1080P",
			"references": []any{map[string]any{"name": "a.png", "mediaType": "image", "url": "https://example.com/a.png"}},
		}
		res, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		if err != nil {
			t.Fatalf("submit muse2: %v", err)
		}
		if res.ProviderTaskID != "muse_task_2" {
			t.Fatalf("muse2 task id = %q, want muse_task_2", res.ProviderTaskID)
		}
		if len(captured) != 1 || captured[0].Path != "/v1/video/generations" {
			t.Fatalf("muse2 request wrong: %+v", captured)
		}
		body := captured[0].Body
		if body["model"] != "zhenzhen-video-muse2" || body["prompt"] != "gentle pan" {
			t.Fatalf("muse2 model/prompt wrong: %v", body)
		}
		if body["size"] != "auto" || body["resolution"] != "720p" || body["audio"] != true || toFloat(body["n"], 0) != 1 {
			t.Fatalf("muse2 size/resolution/audio/n wrong: %v", body)
		}
		if toFloat(body["duration"], 0) != 10 {
			t.Fatalf("muse2 default duration = %v, want 10", body["duration"])
		}
		if body["generation_type"] != "reference" {
			t.Fatalf("muse2 generation_type = %v, want reference", body["generation_type"])
		}
		imgs, _ := body["images"].([]any)
		if len(imgs) != 1 || imgs[0] != "https://example.com/a.png" {
			t.Fatalf("muse2 images = %v", body["images"])
		}
		if _, has := body["metadata"]; has {
			t.Fatalf("muse2 body must not contain metadata: %v", body)
		}
	})

	t.Run("muse2 duration range 4-30 and 21:9 ratio", func(t *testing.T) {
		for _, tc := range []struct {
			duration any
			want     float64
		}{{2, 4}, {4, 4}, {20, 20}, {30, 30}, {45, 30}, {nil, 10}} {
			var captured []catalogCapturedRequest
			ts := catalogStubSubmitServer(t, `{"task_id":"muse2_dur"}`, &captured)
			channel := Row{"provider": "seedance", "base_url": ts.URL}
			model := map[string]any{"id": "zhenzhen-video-muse2"}
			extra := map[string]any{"ratio": "21:9"}
			if tc.duration != nil {
				extra["duration"] = tc.duration
			}
			payload := map[string]any{"mode": "text", "prompt": "waves", "ratio": extra["ratio"]}
			if tc.duration != nil {
				payload["duration"] = tc.duration
			}
			if _, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload); err != nil {
				t.Fatalf("submit muse2 duration=%v: %v", tc.duration, err)
			}
			if len(captured) != 1 {
				t.Fatalf("duration=%v requests = %d, want 1", tc.duration, len(captured))
			}
			body := captured[0].Body
			if got := toFloat(body["duration"], 0); got != tc.want {
				t.Fatalf("duration=%v -> body duration=%v, want %v", tc.duration, body["duration"], tc.want)
			}
			if body["size"] != "21:9" {
				t.Fatalf("muse2 size = %v, want 21:9", body["size"])
			}
			if _, has := body["images"]; has || body["generation_type"] != nil {
				t.Fatalf("muse2 text mode must omit images/generation_type: %v", body)
			}
		}
	})

	t.Run("muse2 unsupported ratio degrades to auto", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"task_id":"muse2_ratio"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		payload := map[string]any{"mode": "text", "prompt": "waves", "ratio": "5:4"}
		if _, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", map[string]any{"id": "zhenzhen-video-muse2"}, payload); err != nil {
			t.Fatalf("submit muse2 odd ratio: %v", err)
		}
		if len(captured) != 1 || captured[0].Body["size"] != "auto" {
			t.Fatalf("muse2 odd ratio body = %+v, want size auto", captured)
		}
	})

	t.Run("muse2 rejects 11 references, video/audio refs, first_last and empty prompt", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"task_id":"never"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"id": "zhenzhen-video-muse2"}
		refs := make([]map[string]any, 11)
		for i := range refs {
			refs[i] = map[string]any{"name": fmt.Sprintf("%d.png", i), "mediaType": "image", "url": fmt.Sprintf("https://example.com/%d.png", i)}
		}
		_, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, catalogSubmitPayload("omniref", "x", nil, refs...))
		catalogWantProviderErr(t, err, 400, "Muse Video 2 最多支持 10 张参考图")
		_, err = provSubmitSeedance(ctx, client, app, channel, "sk-test", model,
			catalogSubmitPayload("omniref", "x", nil, map[string]any{"name": "clip.mp4", "mediaType": "video", "url": "https://example.com/clip.mp4"}))
		catalogWantProviderErr(t, err, 400, "Muse Video 2 仅支持图片参考")
		_, err = provSubmitSeedance(ctx, client, app, channel, "sk-test", model,
			catalogSubmitPayload("first_last", "x", nil, map[string]any{"name": "a.png", "mediaType": "image", "url": "https://example.com/a.png"}))
		catalogWantProviderErr(t, err, 400, "Muse Video 2 不支持首尾帧模式")
		_, err = provSubmitSeedance(ctx, client, app, channel, "sk-test", model, map[string]any{"mode": "text", "prompt": "   "})
		catalogWantProviderErr(t, err, 400, "Muse Video 2 提示词不能为空")
		if len(captured) != 0 {
			t.Fatalf("invalid muse2 requests must not hit the server, got %d", len(captured))
		}
	})

	t.Run("muse2 accepts ten references and maps queued status", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"id":"muse2_ok","status":"QUEUED"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"id": "zhenzhen-video-muse2"}
		refs := make([]map[string]any, 10)
		for i := range refs {
			refs[i] = map[string]any{"name": fmt.Sprintf("%d.png", i), "mediaType": "image", "url": fmt.Sprintf("https://example.com/%d.png", i)}
		}
		res, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, catalogSubmitPayload("omniref", "x", map[string]any{"duration": 30, "ratio": "16:9"}, refs...))
		if err != nil {
			t.Fatalf("submit muse2 ten refs: %v", err)
		}
		if res.ProviderTaskID != "muse2_ok" || res.Status != "queued" {
			t.Fatalf("muse2 result = %+v, want task muse2_ok queued", res)
		}
		if len(captured) != 1 {
			t.Fatalf("muse2 ten refs requests = %d, want 1", len(captured))
		}
		body := captured[0].Body
		if imgs, _ := body["images"].([]any); len(imgs) != 10 {
			t.Fatalf("muse2 images len = %d, want 10", len(imgs))
		}
		if body["generation_type"] != "reference" || body["size"] != "16:9" || toFloat(body["duration"], 0) != 30 {
			t.Fatalf("muse2 ten-ref body wrong: %v", body)
		}
	})

	t.Run("muse text mode omits images", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"id":"muse_text_1"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"id": "zhenzhen-video-muse"}
		payload := catalogSubmitPayload("text", "ocean waves at sunset", map[string]any{"duration": 4})
		res, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		if err != nil || res.ProviderTaskID != "muse_text_1" {
			t.Fatalf("submit muse text: res=%+v err=%v", res, err)
		}
		if len(captured) != 1 {
			t.Fatalf("muse text requests = %d, want 1", len(captured))
		}
		if _, has := captured[0].Body["images"]; has {
			t.Fatalf("muse text mode must omit images: %v", captured[0].Body)
		}
		if captured[0].Body["size"] != "16:9" || toFloat(captured[0].Body["duration"], 0) != 4 {
			t.Fatalf("muse text body wrong: %v", captured[0].Body)
		}
	})

	t.Run("muse rejects video reference", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"task_id":"never"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"id": "zhenzhen-video-muse"}
		payload := catalogSubmitPayload("omniref", "x", nil, map[string]any{"name": "clip.mp4", "mediaType": "video", "url": "https://example.com/clip.mp4"})
		_, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		catalogWantProviderErr(t, err, 400, "Muse Video 仅支持图片参考")
		if len(captured) != 0 {
			t.Fatalf("muse video ref must not hit server, got %d requests", len(captured))
		}
	})

	t.Run("muse rejects audio reference", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"task_id":"never"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"id": "zhenzhen-video-muse"}
		payload := catalogSubmitPayload("omniref", "x", nil, map[string]any{"name": "voice.mp3", "mediaType": "audio", "url": "https://example.com/voice.mp3"})
		_, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		catalogWantProviderErr(t, err, 400, "Muse Video 仅支持图片参考")
		if len(captured) != 0 {
			t.Fatalf("muse audio ref must not hit server, got %d requests", len(captured))
		}
	})

	t.Run("muse rejects first_last mode", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"task_id":"never"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"id": "zhenzhen-video-muse"}
		payload := catalogSubmitPayload("first_last", "x", nil, map[string]any{"name": "a.png", "mediaType": "image", "url": "https://example.com/a.png"})
		_, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		catalogWantProviderErr(t, err, 400, "Muse Video 不支持首尾帧模式")
		if len(captured) != 0 {
			t.Fatalf("muse first_last must not hit server, got %d requests", len(captured))
		}
	})

	t.Run("muse rejects more than nine images", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"task_id":"never"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"id": "zhenzhen-video-muse"}
		refs := make([]map[string]any, 10)
		for i := range refs {
			refs[i] = map[string]any{"name": fmt.Sprintf("%d.png", i), "mediaType": "image", "url": fmt.Sprintf("https://example.com/%d.png", i)}
		}
		payload := catalogSubmitPayload("omniref", "x", nil, refs...)
		_, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		catalogWantProviderErr(t, err, 400, "Muse Video 最多支持 9 张参考图")
		if len(captured) != 0 {
			t.Fatalf("muse with 10 refs must not hit server, got %d requests", len(captured))
		}
	})

	t.Run("seedance 2.6 multi uses legacy route and keeps metadata content", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"data":{"task_id":"s26_task"}}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"key": "seedance-2.6-flash-multi", "id": "seedance-2.6-flash-multi"}
		payload := catalogSubmitPayload("omniref", "雨夜港口镜头推进", map[string]any{"duration": 8, "resolution": "720P"},
			map[string]any{"name": "a.png", "mediaType": "image", "url": "https://example.com/a.png"},
			map[string]any{"name": "b.png", "mediaType": "image", "url": "https://example.com/b.png"},
		)
		res, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		if err != nil {
			t.Fatalf("submit 2.6: %v", err)
		}
		if res.ProviderTaskID != "s26_task" {
			t.Fatalf("2.6 task id = %q, want s26_task", res.ProviderTaskID)
		}
		if len(captured) != 1 {
			t.Fatalf("2.6 requests = %d, want 1", len(captured))
		}
		req := captured[0]
		if req.Method != http.MethodPost || req.Path != "/v1/video/generations" {
			t.Fatalf("2.6 request = %s %s, want POST /v1/video/generations", req.Method, req.Path)
		}
		if req.Body["model"] != "seedance-2.6-flash-multi" || req.Body["prompt"] != "雨夜港口镜头推进" || req.Body["seconds"] != "8" {
			t.Fatalf("2.6 model/prompt/seconds wrong: %v", req.Body)
		}
		meta, _ := req.Body["metadata"].(map[string]any)
		if meta == nil || meta["resolution"] != "720p" || meta["ratio"] != "16:9" || meta["generate_audio"] != true {
			t.Fatalf("2.6 metadata wrong: %v", req.Body["metadata"])
		}
		content, _ := meta["content"].([]any)
		if len(content) != 2 {
			t.Fatalf("2.6 metadata.content len = %d, want 2 (%v)", len(content), meta["content"])
		}
		for i, wantURL := range []string{"https://example.com/a.png", "https://example.com/b.png"} {
			entry, _ := content[i].(map[string]any)
			if entry == nil || entry["type"] != "image_url" {
				t.Fatalf("2.6 content[%d] wrong: %v", i, content[i])
			}
			iu, _ := entry["image_url"].(map[string]any)
			if iu == nil || iu["url"] != wantURL {
				t.Fatalf("2.6 content[%d] url wrong: %v", i, content[i])
			}
		}
	})

	t.Run("seedance 2.6 standard multi also uses legacy route", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"id":"s26_std"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"key": "seedance-2.6-standard-multi", "id": "seedance-2.6-standard-multi"}
		payload := catalogSubmitPayload("omniref", "港口镜头", map[string]any{"duration": 10, "resolution": "4K"},
			map[string]any{"name": "a.png", "mediaType": "image", "url": "https://example.com/a.png"})
		res, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		if err != nil || res.ProviderTaskID != "s26_std" {
			t.Fatalf("submit 2.6 standard: res=%+v err=%v", res, err)
		}
		if len(captured) != 1 || captured[0].Path != "/v1/video/generations" {
			t.Fatalf("2.6 standard request wrong: %+v", captured)
		}
		if captured[0].Body["model"] != "seedance-2.6-standard-multi" || captured[0].Body["seconds"] != "10" {
			t.Fatalf("2.6 standard body wrong: %v", captured[0].Body)
		}
	})

	t.Run("discount multi keeps /v1/videos", func(t *testing.T) {
		var captured []catalogCapturedRequest
		ts := catalogStubSubmitServer(t, `{"id":"disc_task"}`, &captured)
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		model := map[string]any{"key": "seedance-2.5-discount-multi", "id": "seedance-2.5-discount-multi"}
		payload := catalogSubmitPayload("omniref", "雨夜港口", map[string]any{"duration": 8, "resolution": "720P"},
			map[string]any{"name": "a.png", "mediaType": "image", "url": "https://example.com/a.png"},
		)
		res, err := provSubmitSeedance(ctx, client, app, channel, "sk-test", model, payload)
		if err != nil {
			t.Fatalf("submit discount: %v", err)
		}
		if res.ProviderTaskID != "disc_task" {
			t.Fatalf("discount task id = %q, want disc_task", res.ProviderTaskID)
		}
		if len(captured) != 1 || captured[0].Method != http.MethodPost || captured[0].Path != "/v1/videos" {
			t.Fatalf("discount request wrong: %+v", captured)
		}
		body := captured[0].Body
		if body["model"] != "seedance-2.5-discount-multi" || body["seconds"] != "8" {
			t.Fatalf("discount body wrong: %v", body)
		}
		meta, _ := body["metadata"].(map[string]any)
		if meta == nil {
			t.Fatalf("discount missing metadata: %v", body)
		}
		if content, _ := meta["content"].([]any); len(content) != 1 {
			t.Fatalf("discount metadata.content = %v, want 1 item", meta["content"])
		}
	})
}

type catalogStubRoute struct {
	status int
	body   string
}

func catalogPollServer(t *testing.T, routes map[string]catalogStubRoute) (*httptest.Server, *[]string) {
	t.Helper()
	var mu sync.Mutex
	paths := []string{}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.Path)
		mu.Unlock()
		route, ok := routes[r.URL.Path]
		if !ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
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
	t.Cleanup(ts.Close)
	return ts, &paths
}

func TestModelCatalogSeedancePollingRouting(t *testing.T) {
	catalogPrepareEnv(t)
	app := newAuditTestApp(t)
	ctx := context.Background()

	t.Run("muse legacy first without touching videos route", func(t *testing.T) {
		ts, paths := catalogPollServer(t, map[string]catalogStubRoute{
			"/v1/video/generations/task_muse": {body: `{"status":"SUCCESS","result_url":"https://cdn.example.com/muse.mp4"}`},
			"/v1/videos/task_muse":            {status: 404, body: `{"error":"not found"}`},
		})
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		res, err := provPollVideo(ctx, app, channel, "sk-test", "task_muse", "zhenzhen-video-muse")
		if err != nil {
			t.Fatalf("poll muse: %v", err)
		}
		if res.Status != "succeeded" || res.VideoURL != "https://cdn.example.com/muse.mp4" {
			t.Fatalf("muse poll result = %+v", res)
		}
		if len(*paths) != 1 || (*paths)[0] != "/v1/video/generations/task_muse" {
			t.Fatalf("muse poll paths = %v, want only legacy route first", *paths)
		}
	})

	t.Run("2.6 legacy first falls back to videos on 404 with openai shape", func(t *testing.T) {
		ts, paths := catalogPollServer(t, map[string]catalogStubRoute{
			"/v1/video/generations/task_26": {status: 404, body: `{"error":"not found"}`},
			"/v1/videos/task_26":            {body: `{"status":"completed","video_url":"https://cdn.example.com/26.mp4","usage":{"amount":1.2}}`},
		})
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		res, err := provPollVideo(ctx, app, channel, "sk-test", "task_26", "seedance-2.6-flash-multi")
		if err != nil {
			t.Fatalf("poll 2.6: %v", err)
		}
		if res.Status != "succeeded" || res.VideoURL != "https://cdn.example.com/26.mp4" {
			t.Fatalf("2.6 poll result = %+v", res)
		}
		if !res.HasActual || res.ActualCost == nil || *res.ActualCost != 1.2 {
			t.Fatalf("2.6 poll actual cost = %v (has=%v), want 1.2", res.ActualCost, res.HasActual)
		}
		want := []string{"/v1/video/generations/task_26", "/v1/videos/task_26"}
		if !catalogEqualStrings(*paths, want) {
			t.Fatalf("2.6 poll paths = %v, want %v", *paths, want)
		}
	})

	t.Run("normal model polls videos first openai shape", func(t *testing.T) {
		ts, paths := catalogPollServer(t, map[string]catalogStubRoute{
			"/v1/videos/task_norm":            {body: `{"status":"completed","data":{"content":{"video_url":"https://cdn.example.com/norm.mp4"}}}`},
			"/v1/video/generations/task_norm": {body: `{"status":"SUCCESS","result_url":"https://cdn.example.com/wrong.mp4"}`},
		})
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		res, err := provPollVideo(ctx, app, channel, "sk-test", "task_norm", "seedance-2.5-standard-multi")
		if err != nil {
			t.Fatalf("poll normal: %v", err)
		}
		if res.Status != "succeeded" || res.VideoURL != "https://cdn.example.com/norm.mp4" {
			t.Fatalf("normal poll result = %+v", res)
		}
		want := []string{"/v1/videos/task_norm"}
		if !catalogEqualStrings(*paths, want) {
			t.Fatalf("normal poll paths = %v, want %v", *paths, want)
		}
	})

	t.Run("normal model falls back to legacy wrapped shape on 404", func(t *testing.T) {
		ts, paths := catalogPollServer(t, map[string]catalogStubRoute{
			"/v1/videos/task_old":            {status: 404, body: `{"error":"not found"}`},
			"/v1/video/generations/task_old": {body: `{"status":"SUCCESS","data":{"content":{"video_url":"https://cdn.example.com/old.mp4"},"usage":{"amount":0.5}}}`},
		})
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		res, err := provPollVideo(ctx, app, channel, "sk-test", "task_old", "seedance-2.0-fast-multi")
		if err != nil {
			t.Fatalf("poll normal fallback: %v", err)
		}
		if res.Status != "succeeded" || res.VideoURL != "https://cdn.example.com/old.mp4" {
			t.Fatalf("normal fallback result = %+v", res)
		}
		if !res.HasActual || res.ActualCost == nil || *res.ActualCost != 0.5 {
			t.Fatalf("normal fallback actual cost = %v (has=%v), want 0.5", res.ActualCost, res.HasActual)
		}
		want := []string{"/v1/videos/task_old", "/v1/video/generations/task_old"}
		if !catalogEqualStrings(*paths, want) {
			t.Fatalf("normal fallback paths = %v, want %v", *paths, want)
		}
	})

	t.Run("muse legacy queued status maps to queued", func(t *testing.T) {
		ts, _ := catalogPollServer(t, map[string]catalogStubRoute{
			"/v1/video/generations/task_q": {body: `{"status":"NOT_START","progress":0}`},
		})
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		res, err := provPollVideo(ctx, app, channel, "sk-test", "task_q", "zhenzhen-video-muse")
		if err != nil {
			t.Fatalf("poll muse queued: %v", err)
		}
		if res.Status != "queued" {
			t.Fatalf("muse queued status = %q, want queued", res.Status)
		}
	})

	t.Run("muse legacy failure surfaces message", func(t *testing.T) {
		ts, _ := catalogPollServer(t, map[string]catalogStubRoute{
			"/v1/video/generations/task_f": {body: `{"status":"FAILURE","fail_reason":"content rejected"}`},
		})
		channel := Row{"provider": "seedance", "base_url": ts.URL}
		res, err := provPollVideo(ctx, app, channel, "sk-test", "task_f", "zhenzhen-video-muse")
		if err != nil {
			t.Fatalf("poll muse failure: %v", err)
		}
		if res.Status != "failed" || !strings.Contains(res.Error, "content rejected") {
			t.Fatalf("muse failure result = %+v", res)
		}
	})
}
