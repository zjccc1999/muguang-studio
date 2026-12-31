package backend

import (
	"encoding/json"
	"testing"
)

func TestMediaVideoPriceWithVideoRef(t *testing.T) {
	model := map[string]any{
		"pricePerSecond": 0.428571,
		"pricePerSecondByResolution": map[string]float64{
			"480P": 0.314286, "720P": 0.428571, "1080P": 0.458571, "2K": 0.478571, "4K": 0.528571,
		},
		"pricePerSecondWithVideoRef": 0.857143,
		"pricePerSecondByResolutionWithVideoRef": map[string]float64{
			"480P": 0.628571, "720P": 0.857143, "1080P": 0.887143, "2K": 0.907143, "4K": 0.957143,
		},
		"durations": []int{4, 5, 10, 20, 30},
	}
	cases := []struct {
		res         string
		secs        int
		withRef     bool
		wantCost    float64
		wantCredits int64
	}{
		// 无参考素材档（基础价）
		{"480P", 10, false, 3.14, 314},
		{"720P", 10, false, 4.29, 429},
		{"1080P", 10, false, 4.59, 459},
		{"2K", 10, false, 4.79, 479},
		{"4K", 10, false, 5.29, 529},
		// 含参考视频档（视频参考价）
		{"480P", 10, true, 6.29, 629},
		{"720P", 10, true, 8.57, 857},
		{"1080P", 10, true, 8.87, 887},
		{"2K", 10, true, 9.07, 907},
		{"4K", 10, true, 9.57, 957},
		// 大小写不敏感 + 时长夹取（2s → 4s，45s → 30s）
		{"720p", 4, true, 3.43, 343},
		{"720P", 2, true, 3.43, 343},
		{"720P", 45, true, 25.71, 2571},
		{"720P", 45, false, 12.86, 1286},
	}
	for _, tc := range cases {
		cost, credits := mediaVideoPriceWithVideoRef(model, tc.secs, tc.res, tc.withRef)
		if cost != tc.wantCost || credits != tc.wantCredits {
			t.Fatalf("mediaVideoPriceWithVideoRef(%q, %ds, ref=%v) = (%v, %d), want (%v, %d)", tc.res, tc.secs, tc.withRef, cost, credits, tc.wantCost, tc.wantCredits)
		}
	}
	// mediaVideoPrice keeps the base tier regardless of references.
	if cost, credits := mediaVideoPrice(model, 10, "720P"); cost != 4.29 || credits != 429 {
		t.Fatalf("mediaVideoPrice = (%v, %d), want base tier (4.29, 429)", cost, credits)
	}

	// Stored JSON decodes to map[string]any with lower-case keys; both tiers stay case-insensitive.
	var decoded map[string]any
	raw := `{"pricePerSecond":0.428571,"pricePerSecondByResolution":{"720p":0.428571},"pricePerSecondWithVideoRef":0.857143,"pricePerSecondByResolutionWithVideoRef":{"480p":0.628571,"720p":0.857143},"durations":[4,30]}`
	if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if cost, credits := mediaVideoPriceWithVideoRef(decoded, 10, "480P", true); cost != 6.29 || credits != 629 {
		t.Fatalf("decoded ref tier = (%v, %d), want (6.29, 629)", cost, credits)
	}
	if cost, credits := mediaVideoPriceWithVideoRef(decoded, 10, "480P", false); cost != 4.29 || credits != 429 {
		t.Fatalf("decoded base fallback = (%v, %d), want (4.29, 429)", cost, credits)
	}
	// Requested resolution missing from the ref table falls back to the flat reference rate.
	if cost, credits := mediaVideoPriceWithVideoRef(decoded, 10, "1080P", true); cost != 8.57 || credits != 857 {
		t.Fatalf("ref tier flat fallback = (%v, %d), want (8.57, 857)", cost, credits)
	}
}

func TestMediaVideoPriceWithVideoRefEdgeCases(t *testing.T) {
	// Flat reference rate without a per-resolution table.
	flatRef := map[string]any{"pricePerSecond": 0.4, "pricePerSecondWithVideoRef": 0.9, "durations": []int{4, 10}}
	if cost, credits := mediaVideoPriceWithVideoRef(flatRef, 10, "720P", true); cost != 9 || credits != 900 {
		t.Fatalf("flat ref tier = (%v, %d), want (9, 900)", cost, credits)
	}
	if cost, credits := mediaVideoPriceWithVideoRef(flatRef, 10, "720P", false); cost != 4 || credits != 400 {
		t.Fatalf("flat base tier = (%v, %d), want (4, 400)", cost, credits)
	}

	// No reference tier configured: withVideoRef must not change the price.
	noTier := map[string]any{"pricePerSecond": 0.5, "pricePerSecondByResolution": map[string]float64{"720P": 0.6}, "durations": []int{4, 10}}
	if cost, credits := mediaVideoPriceWithVideoRef(noTier, 10, "720P", true); cost != 6 || credits != 600 {
		t.Fatalf("no ref tier = (%v, %d), want base (6, 600)", cost, credits)
	}

	// A zero reference rate is a legitimate free tier; an invalid one disables the tier.
	free := map[string]any{"pricePerSecond": 0.5, "pricePerSecondWithVideoRef": 0.0, "durations": []int{4, 10}}
	if cost, credits := mediaVideoPriceWithVideoRef(free, 10, "720P", true); cost != 0 || credits != 0 {
		t.Fatalf("zero ref tier = (%v, %d), want (0, 0)", cost, credits)
	}
	for name, bad := range map[string]any{
		"negative":   -0.1,
		"not-a-num":  "abc",
		"bool":       true,
		"nil":        nil,
		"empty-text": " ",
	} {
		m := map[string]any{"pricePerSecond": 0.5, "pricePerSecondWithVideoRef": bad, "durations": []int{4, 10}}
		if cost, credits := mediaVideoPriceWithVideoRef(m, 10, "720P", true); cost != 5 || credits != 500 {
			t.Fatalf("invalid ref tier (%s) = (%v, %d), want base (5, 500)", name, cost, credits)
		}
	}

	// Stray reference-tier fields never affect a per-video (按条) model.
	perVideo := map[string]any{
		"billingUnit": "video", "pricePerVideo": 6.2, "pricePerVideoByResolution": map[string]float64{"720P": 6.2},
		"pricePerSecondWithVideoRef": 99.0, "pricePerSecondByResolutionWithVideoRef": map[string]float64{"720P": 99.0},
	}
	if cost, credits := mediaVideoPriceWithVideoRef(perVideo, 10, "720P", true); cost != 6.2 || credits != 620 {
		t.Fatalf("per-video model with stray ref tier = (%v, %d), want (6.2, 620)", cost, credits)
	}

	// Overflow is capped like the base tier.
	huge := map[string]any{"pricePerSecond": 0.5, "pricePerSecondWithVideoRef": 1e308, "durations": []int{4, 10}}
	if cost, credits := mediaVideoPriceWithVideoRef(huge, 10, "720P", true); cost != 1000000 || credits != 100000000 {
		t.Fatalf("overflow ref tier = (%v, %d), want (1000000, 100000000)", cost, credits)
	}
}

func TestMediaVideoHasVideoRef(t *testing.T) {
	if mediaVideoHasVideoRef(nil) {
		t.Fatalf("nil refs must not count as a video reference")
	}
	if mediaVideoHasVideoRef([]map[string]any{{"mediaType": "image"}, {"mediaType": "audio"}}) {
		t.Fatalf("image/audio refs must not count as a video reference")
	}
	if !mediaVideoHasVideoRef([]map[string]any{{"mediaType": "image"}, {"mediaType": "video"}}) {
		t.Fatalf("video ref must be detected")
	}
	if !mediaVideoHasVideoRef([]map[string]any{{"mediaType": " Video "}}) {
		t.Fatalf("video ref detection must be case-insensitive")
	}
}

func TestAdminNormalizeModelsVideoRefTier(t *testing.T) {
	base := func(overrides map[string]any) []any {
		m := map[string]any{
			"kind": "video", "id": "rv1", "key": "rv1", "name": "Ref Tier",
			"durations":   []any{float64(4), float64(30)},
			"resolutions": []any{"480P", "720P", "1080P", "2K", "4K"},
			"ratios":      []any{"16:9"}, "modes": []any{"omniref"},
			"pricePerSecond":                         0.428571,
			"pricePerSecondByResolution":             map[string]any{"480P": 0.314286, "720P": 0.428571, "1080P": 0.458571, "2K": 0.478571, "4K": 0.528571},
			"pricePerSecondWithVideoRef":             0.857143,
			"pricePerSecondByResolutionWithVideoRef": map[string]any{"480p": 0.628571, "720P": 0.857143, "1080P": 0.887143, "2K": 0.907143, "4K": 0.957143, "8K": 9.9},
		}
		for k, v := range overrides {
			m[k] = v
		}
		return []any{m}
	}

	out, aerr := adminNormalizeModels(base(nil))
	if aerr != nil {
		t.Fatalf("normalize ref tier: %v", aerr)
	}
	m := out[0]
	if got := toFloat(m["pricePerSecondWithVideoRef"], -1); got != 0.857143 {
		t.Fatalf("pricePerSecondWithVideoRef = %v, want 0.857143", got)
	}
	refByRes := adminMapOf(m["pricePerSecondByResolutionWithVideoRef"])
	if len(refByRes) != 5 {
		t.Fatalf("ref byRes = %v, want 5 supported resolutions (8K filtered)", refByRes)
	}
	if toFloat(refByRes["480P"], -1) != 0.628571 || toFloat(refByRes["720P"], -1) != 0.857143 || toFloat(refByRes["4K"], -1) != 0.957143 {
		t.Fatalf("ref byRes = %v", refByRes)
	}

	again, aerr := adminNormalizeModels([]any{m})
	if aerr != nil || len(again) != 1 {
		t.Fatalf("round-trip normalize failed: %v", aerr)
	}
	// Round-trip: the reference tier survives a second normalize (resolution lists collapse to the
	// normalizer's defaults on re-entry, so only the tier itself is asserted here).
	if got := toFloat(again[0]["pricePerSecondWithVideoRef"], -1); got != 0.857143 {
		t.Fatalf("round-trip lost pricePerSecondWithVideoRef: %v", again[0]["pricePerSecondWithVideoRef"])
	}
	if got := toFloat(adminMapOf(again[0]["pricePerSecondByResolutionWithVideoRef"])["720P"], -1); got != 0.857143 {
		t.Fatalf("round-trip lost reference resolution table: %v", again[0]["pricePerSecondByResolutionWithVideoRef"])
	}

	// Absent or blank reference rate = tier disabled, no fields stored.
	absent := base(nil)
	delete(absent[0].(map[string]any), "pricePerSecondWithVideoRef")
	out, aerr = adminNormalizeModels(absent)
	if aerr != nil {
		t.Fatalf("normalize without ref tier: %v", aerr)
	}
	if _, has := out[0]["pricePerSecondWithVideoRef"]; has {
		t.Fatalf("absent ref tier must not be stored: %v", out[0]["pricePerSecondWithVideoRef"])
	}
	if _, has := out[0]["pricePerSecondByResolutionWithVideoRef"]; has {
		t.Fatalf("absent ref tier must not store its resolution table")
	}
	out, aerr = adminNormalizeModels(base(map[string]any{"pricePerSecondWithVideoRef": "  "}))
	if aerr != nil {
		t.Fatalf("blank ref tier: %v", aerr)
	}
	if _, has := out[0]["pricePerSecondWithVideoRef"]; has {
		t.Fatalf("blank ref tier must not be stored: %v", out[0]["pricePerSecondWithVideoRef"])
	}

	// Invalid values are rejected.
	for name, overrides := range map[string]map[string]any{
		"negative flat":    {"pricePerSecondWithVideoRef": float64(-0.1)},
		"flat above cap":   {"pricePerSecondWithVideoRef": float64(2000000)},
		"non-numeric flat": {"pricePerSecondWithVideoRef": "abc"},
		"negative byRes":   {"pricePerSecondByResolutionWithVideoRef": map[string]any{"720P": float64(-1)}},
		"byRes above cap":  {"pricePerSecondByResolutionWithVideoRef": map[string]any{"720P": float64(2000000)}},
	} {
		if _, aerr := adminNormalizeModels(base(overrides)); aerr == nil {
			t.Fatalf("invalid ref tier (%s) must be rejected", name)
		}
	}

	// A zero reference rate is valid and stored.
	out, aerr = adminNormalizeModels(base(map[string]any{"pricePerSecondWithVideoRef": float64(0), "pricePerSecondByResolutionWithVideoRef": map[string]any{}}))
	if aerr != nil {
		t.Fatalf("zero ref tier: %v", aerr)
	}
	if got := toFloat(out[0]["pricePerSecondWithVideoRef"], -1); got != 0 {
		t.Fatalf("zero ref tier = %v, want 0", got)
	}
	if _, has := out[0]["pricePerSecondByResolutionWithVideoRef"]; has {
		t.Fatalf("empty ref resolution table must not be stored")
	}

	// Switching to per-video (按条) drops the reference tier.
	out, aerr = adminNormalizeModels(base(map[string]any{"billingUnit": "video", "pricePerVideo": float64(6.2)}))
	if aerr != nil {
		t.Fatalf("normalize per-video: %v", aerr)
	}
	if _, has := out[0]["pricePerSecondWithVideoRef"]; has {
		t.Fatalf("per-video model must not store pricePerSecondWithVideoRef")
	}
	if _, has := out[0]["pricePerSecondByResolutionWithVideoRef"]; has {
		t.Fatalf("per-video model must not store pricePerSecondByResolutionWithVideoRef")
	}
}

func TestSeedModelsVideoRefTier(t *testing.T) {
	var found map[string]any
	for _, m := range seedModels() {
		if provText(m["key"]) == seedVideoRefTierKey {
			found = m
			break
		}
	}
	if found == nil {
		t.Fatalf("built-in catalog is missing %s", seedVideoRefTierKey)
	}
	if provText(found["name"]) != seedVideoRefTierName {
		t.Fatalf("name = %q, want %q", provText(found["name"]), seedVideoRefTierName)
	}
	res := mediaStringList(found["resolutions"])
	if len(res) != 5 {
		t.Fatalf("resolutions = %v, want 480P/720P/1080P/2K/4K", res)
	}
	if got := toFloat(found["pricePerSecond"], -1); got != 0.428571 {
		t.Fatalf("base pricePerSecond = %v, want 0.428571", got)
	}
	if got := toFloat(found["pricePerSecondWithVideoRef"], -1); got != 0.857143 {
		t.Fatalf("pricePerSecondWithVideoRef = %v, want 0.857143", got)
	}
	refByRes := mediaResolutionTable(found["pricePerSecondByResolutionWithVideoRef"])
	if len(refByRes) != 5 {
		t.Fatalf("ref byRes = %v, want 5 entries", refByRes)
	}
	if cost, credits := mediaVideoPriceWithVideoRef(found, 10, "1080P", true); cost != 8.87 || credits != 887 {
		t.Fatalf("built-in 1080P 10s with video ref = (%v, %d), want (8.87, 887)", cost, credits)
	}
	if cost, credits := mediaVideoPriceWithVideoRef(found, 10, "1080P", false); cost != 4.59 || credits != 459 {
		t.Fatalf("built-in 1080P 10s without ref = (%v, %d), want (4.59, 459)", cost, credits)
	}
}

func refTierLegacyEntry() map[string]any {
	return map[string]any{
		"kind": "video", "key": seedVideoRefTierKey, "id": seedVideoRefTierKey,
		"name": seedVideoRefTierLegacyName, "description": "多模态参考 · 4–30 秒（带参考视频 4–20 秒）· 480P / 720P · 折扣版",
		"durations":   []any{float64(4), float64(5), float64(6), float64(8), float64(10), float64(12), float64(15), float64(20), float64(25), float64(30)},
		"resolutions": []any{"480P", "720P"},
		"ratios":      []any{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"},
		"modes":       []any{"omniref"}, "supportsAudio": true,
		"pricePerSecond":             0.857143,
		"pricePerSecondByResolution": map[string]any{"480P": 0.628571, "720P": 0.857143},
	}
}

func refTierLoadChannel(t *testing.T, app *App) (int64, []any) {
	t.Helper()
	row, ok, err := app.queryRow("SELECT id, models_json FROM channels WHERE provider = 'seedance' AND (lower(base_url) LIKE '%seedance.nz%' OR name LIKE '%真真%') ORDER BY id LIMIT 1")
	if err != nil || !ok {
		t.Fatalf("load seedance channel: ok=%v err=%v", ok, err)
	}
	models, _ := jsonValue(str(row, "models_json"), []any{}).([]any)
	return rowInt(row, "id"), models
}

func refTierRewriteQixagjmq(t *testing.T, app *App, channelID int64, models []any, replacement map[string]any) {
	t.Helper()
	out := make([]any, 0, len(models))
	replaced := false
	for _, item := range models {
		m := provMap(item)
		if m != nil && provText(m["key"]) == seedVideoRefTierKey {
			out = append(out, replacement)
			replaced = true
			continue
		}
		out = append(out, item)
	}
	if !replaced {
		t.Fatalf("%s entry not found in channel models", seedVideoRefTierKey)
	}
	if _, err := app.execSQL("UPDATE channels SET models_json = ? WHERE id = ?", jsonText(out), channelID); err != nil {
		t.Fatalf("rewrite channel: %v", err)
	}
}

func TestEnsureVideoRefTierPricing(t *testing.T) {
	catalogPrepareEnv(t)
	app := newAuditTestApp(t)
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase: %v", err)
	}
	const marker = "qkvdn_zrwflg_refr3"
	if got := app.getSetting(marker, ""); got != "1" {
		t.Fatalf("%s = %q, want 1 after fresh seed", marker, got)
	}

	after := catalogLoadModels(t, app)
	seeded := catalogFindModel(after, "video", seedVideoRefTierKey)
	if seeded == nil {
		t.Fatalf("%s missing from seeded catalog", seedVideoRefTierKey)
	}
	if provText(seeded["name"]) != seedVideoRefTierName {
		t.Fatalf("seeded name = %q, want %q", provText(seeded["name"]), seedVideoRefTierName)
	}
	if got := toFloat(seeded["pricePerSecondWithVideoRef"], -1); got != 0.857143 {
		t.Fatalf("seeded pricePerSecondWithVideoRef = %v, want 0.857143", got)
	}
	if cost, credits := mediaVideoPriceWithVideoRef(seeded, 10, "720P", true); cost != 8.57 || credits != 857 {
		t.Fatalf("seeded 720P 10s with video ref = (%v, %d), want (8.57, 857)", cost, credits)
	}

	// Simulate an existing install that still carries the legacy single-tier entry.
	channelID, models := refTierLoadChannel(t, app)
	refTierRewriteQixagjmq(t, app, channelID, models, refTierLegacyEntry())
	if _, err := app.execSQL("DELETE FROM settings WHERE key = ?", marker); err != nil {
		t.Fatalf("reset migration flag: %v", err)
	}
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase migration: %v", err)
	}
	after = catalogLoadModels(t, app)
	migrated := catalogFindModel(after, "video", seedVideoRefTierKey)
	if migrated == nil {
		t.Fatalf("%s missing after migration", seedVideoRefTierKey)
	}
	if provText(migrated["name"]) != seedVideoRefTierName {
		t.Fatalf("migrated name = %q, want %q", provText(migrated["name"]), seedVideoRefTierName)
	}
	if provText(migrated["description"]) != seedVideoRefTierDescription {
		t.Fatalf("migrated description = %q", provText(migrated["description"]))
	}
	if res := mediaStringList(migrated["resolutions"]); len(res) != 5 {
		t.Fatalf("migrated resolutions = %v, want 480P/720P/1080P/2K/4K", res)
	}
	if got := toFloat(migrated["pricePerSecond"], -1); got != 0.428571 {
		t.Fatalf("migrated pricePerSecond = %v, want 0.428571", got)
	}
	baseByRes := mediaResolutionTable(migrated["pricePerSecondByResolution"])
	if len(baseByRes) != 5 {
		t.Fatalf("migrated base byRes = %v, want 5 entries", baseByRes)
	}
	if got := toFloat(migrated["pricePerSecondWithVideoRef"], -1); got != 0.857143 {
		t.Fatalf("migrated pricePerSecondWithVideoRef = %v, want 0.857143", got)
	}
	refByRes := mediaResolutionTable(migrated["pricePerSecondByResolutionWithVideoRef"])
	if len(refByRes) != 5 {
		t.Fatalf("migrated ref byRes = %v, want 5 entries", refByRes)
	}
	if cost, credits := mediaVideoPriceWithVideoRef(migrated, 10, "480P", true); cost != 6.29 || credits != 629 {
		t.Fatalf("migrated 480P 10s with ref = (%v, %d), want (6.29, 629)", cost, credits)
	}
	if cost, credits := mediaVideoPriceWithVideoRef(migrated, 10, "4K", false); cost != 5.29 || credits != 529 {
		t.Fatalf("migrated 4K 10s without ref = (%v, %d), want (5.29, 529)", cost, credits)
	}
	if got := app.getSetting(marker, ""); got != "1" {
		t.Fatalf("%s = %q, want 1 after migration", marker, got)
	}

	// One-shot: an admin edit made after migration is never overwritten, even if prices look legacy.
	edited := refTierLegacyEntry()
	edited["pricePerSecond"] = 0.5
	_, rawModels := refTierLoadChannel(t, app)
	refTierRewriteQixagjmq(t, app, channelID, rawModels, edited)
	if _, err := app.execSQL("DELETE FROM settings WHERE key = ?", marker); err != nil {
		t.Fatalf("reset migration flag: %v", err)
	}
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase after admin edit: %v", err)
	}
	after = catalogLoadModels(t, app)
	untouched := catalogFindModel(after, "video", seedVideoRefTierKey)
	if untouched == nil {
		t.Fatalf("%s missing after second migration", seedVideoRefTierKey)
	}
	if got := toFloat(untouched["pricePerSecond"], -1); got != 0.5 {
		t.Fatalf("admin-edited pricePerSecond = %v, want 0.5 untouched", got)
	}
	if _, has := untouched["pricePerSecondWithVideoRef"]; has {
		t.Fatalf("admin-edited model must not receive a reference tier")
	}
	if got := app.getSetting(marker, ""); got != "1" {
		t.Fatalf("%s = %q, want 1 after skipped migration", marker, got)
	}

	// A model that already carries a reference tier is skipped as well.
	already := refTierLegacyEntry()
	already["pricePerSecondWithVideoRef"] = 0.99
	_, rawModels = refTierLoadChannel(t, app)
	refTierRewriteQixagjmq(t, app, channelID, rawModels, already)
	if _, err := app.execSQL("DELETE FROM settings WHERE key = ?", marker); err != nil {
		t.Fatalf("reset migration flag: %v", err)
	}
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase with existing tier: %v", err)
	}
	after = catalogLoadModels(t, app)
	kept := catalogFindModel(after, "video", seedVideoRefTierKey)
	if kept == nil {
		t.Fatalf("%s missing after third migration", seedVideoRefTierKey)
	}
	if got := toFloat(kept["pricePerSecondWithVideoRef"], -1); got != 0.99 {
		t.Fatalf("existing reference tier = %v, want 0.99 untouched", got)
	}
	if got := toFloat(kept["pricePerSecond"], -1); got != 0.857143 {
		t.Fatalf("model with existing reference tier must not be rewritten, pricePerSecond = %v", got)
	}
}
