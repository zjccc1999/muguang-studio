package backend

import (
	"encoding/json"
	"testing"
)

func TestMediaVideoPriceBilledPerVideo(t *testing.T) {
	model := map[string]any{
		"billingUnit":               "video",
		"pricePerSecond":            0.0,
		"pricePerVideo":             6.2,
		"pricePerVideoByResolution": map[string]float64{"720P": 6.2, "1080P": 10.6},
		"durations":                 []int{4, 5, 10, 30},
	}
	cases := []struct {
		res         string
		secs        int
		wantCost    float64
		wantCredits int64
	}{
		{"720P", 4, 6.2, 620},
		{"720p", 30, 6.2, 620},
		{"1080P", 10, 10.6, 1060},
		{"4K", 5, 6.2, 620}, // unknown resolution falls back to flat pricePerVideo
		{"", 5, 6.2, 620},
	}
	for _, tc := range cases {
		cost, credits := mediaVideoPrice(model, tc.secs, tc.res)
		if cost != tc.wantCost || credits != tc.wantCredits {
			t.Fatalf("mediaVideoPrice(%q, %ds) = (%v, %d), want (%v, %d)", tc.res, tc.secs, cost, credits, tc.wantCost, tc.wantCredits)
		}
	}

	// Stored JSON decodes to map[string]any with lower-case keys; lookup stays case-insensitive.
	var decoded map[string]any
	raw := `{"billingUnit":"video","pricePerSecond":0,"pricePerVideo":6.2,"pricePerVideoByResolution":{"1080p":10.6},"durations":[4,30]}`
	if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if cost, credits := mediaVideoPrice(decoded, 20, "1080P"); cost != 10.6 || credits != 1060 {
		t.Fatalf("decoded per-video = (%v, %d), want (10.6, 1060)", cost, credits)
	}
	if cost, credits := mediaVideoPrice(decoded, 4, "720P"); cost != 6.2 || credits != 620 {
		t.Fatalf("decoded per-video fallback = (%v, %d), want (6.2, 620)", cost, credits)
	}

	// "generation" is accepted as an alias for "video".
	alias := map[string]any{"billingUnit": "generation", "pricePerSecond": 0.5, "pricePerVideo": 3.0}
	if cost, credits := mediaVideoPrice(alias, 10); cost != 3 || credits != 300 {
		t.Fatalf("generation alias = (%v, %d), want (3, 300)", cost, credits)
	}

	// A per-video model without a usable price is free; it never falls back to pricePerSecond.
	free := map[string]any{"billingUnit": "video", "pricePerSecond": 0.5, "pricePerVideo": -3.0}
	if cost, credits := mediaVideoPrice(free, 10, "720P"); cost != 0 || credits != 0 {
		t.Fatalf("negative per-video price = (%v, %d), want (0, 0)", cost, credits)
	}
	huge := map[string]any{"billingUnit": "video", "pricePerVideo": 1e308}
	if cost, credits := mediaVideoPrice(huge, 10); cost != 1000000 || credits != 100000000 {
		t.Fatalf("overflow per-video price = (%v, %d), want (1000000, 100000000)", cost, credits)
	}
	// Stray per-video fields never affect a per-second model.
	second := map[string]any{"pricePerSecond": 0.5, "pricePerVideo": 99, "pricePerVideoByResolution": map[string]float64{"720P": 99}}
	if cost, credits := mediaVideoPrice(second, 5, "720P"); cost != 2.5 || credits != 250 {
		t.Fatalf("per-second model with stray per-video fields = (%v, %d), want (2.5, 250)", cost, credits)
	}
}

func TestAdminNormalizeModelsBilledPerVideo(t *testing.T) {
	base := func(overrides map[string]any) []any {
		m := map[string]any{
			"kind": "video", "id": "pv1", "key": "pv1", "name": "Per Video",
			"durations":   []any{float64(4), float64(30)},
			"resolutions": []any{"720P", "1080P"},
			"ratios":      []any{"16:9"}, "modes": []any{"omniref"},
			"billingUnit": "video", "pricePerSecond": 0.3, "pricePerVideo": 6.2,
			"pricePerVideoByResolution": map[string]any{"720p": 6.2, "1080P": 10.6, "4K": 99},
		}
		for k, v := range overrides {
			m[k] = v
		}
		return []any{m}
	}

	out, aerr := adminNormalizeModels(base(nil))
	if aerr != nil {
		t.Fatalf("normalize per-video: %v", aerr)
	}
	m := out[0]
	if provText(m["billingUnit"]) != "video" {
		t.Fatalf("billingUnit = %v, want video", m["billingUnit"])
	}
	if toFloat(m["pricePerSecond"], -1) != 0 {
		t.Fatalf("per-video pricePerSecond = %v, want 0", m["pricePerSecond"])
	}
	if toFloat(m["pricePerVideo"], -1) != 6.2 {
		t.Fatalf("pricePerVideo = %v, want 6.2", m["pricePerVideo"])
	}
	byRes := adminMapOf(m["pricePerVideoByResolution"])
	if len(byRes) != 2 || toFloat(byRes["720P"], -1) != 6.2 || toFloat(byRes["1080P"], -1) != 10.6 {
		t.Fatalf("pricePerVideoByResolution = %v, want 720P=6.2 1080P=10.6 (unsupported 4K filtered)", byRes)
	}
	if _, has := m["pricePerSecondByResolution"]; has {
		t.Fatalf("per-video model must not store pricePerSecondByResolution: %v", m["pricePerSecondByResolution"])
	}

	again, aerr := adminNormalizeModels([]any{m})
	if aerr != nil || len(again) != 1 {
		t.Fatalf("round-trip normalize failed: %v", aerr)
	}
	if provText(again[0]["billingUnit"]) != "video" || toFloat(again[0]["pricePerVideo"], -1) != 6.2 {
		t.Fatalf("round-trip lost per-video fields: %v", again[0])
	}

	if _, aerr := adminNormalizeModels(base(map[string]any{"pricePerVideo": float64(-1)})); aerr == nil {
		t.Fatalf("negative per-video price must be rejected")
	}
	if _, aerr := adminNormalizeModels(base(map[string]any{"pricePerVideoByResolution": map[string]any{"1080P": float64(2000000)}})); aerr == nil {
		t.Fatalf("per-resolution per-video price above the cap must be rejected")
	}

	// Switching back to per-second drops every per-video field.
	out, aerr = adminNormalizeModels(base(map[string]any{"billingUnit": "second", "pricePerSecond": 0.5}))
	if aerr != nil {
		t.Fatalf("normalize per-second: %v", aerr)
	}
	if provText(out[0]["billingUnit"]) == "video" {
		t.Fatalf("billingUnit = %v, want per-second", out[0]["billingUnit"])
	}
	if _, has := out[0]["pricePerVideo"]; has {
		t.Fatalf("per-second model must not store pricePerVideo")
	}
	if _, has := out[0]["pricePerVideoByResolution"]; has {
		t.Fatalf("per-second model must not store pricePerVideoByResolution")
	}
	if toFloat(out[0]["pricePerSecond"], -1) != 0.5 {
		t.Fatalf("per-second pricePerSecond = %v, want 0.5", out[0]["pricePerSecond"])
	}
}

func TestEnsureVideoAdminAddedPricing(t *testing.T) {
	catalogPrepareEnv(t)
	app := newAuditTestApp(t)
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase: %v", err)
	}

	row, ok, err := app.queryRow("SELECT id, models_json FROM channels WHERE provider = 'seedance' AND (lower(base_url) LIKE '%seedance.nz%' OR name LIKE '%真真%') ORDER BY id LIMIT 1")
	if err != nil || !ok {
		t.Fatalf("load seedance channel: ok=%v err=%v", ok, err)
	}
	models, _ := jsonValue(str(row, "models_json"), []any{}).([]any)
	var extra []any
	if err := json.Unmarshal([]byte(`[
		{"kind":"video","key":"seedance-2.6-standard-multi","id":"seedance-2.6-standard-multi","resolutions":["720P","1080P","4K"],"pricePerSecond":2.869},
		{"kind":"video","key":"seedance-2.6-global-standard-multi","id":"seedance-2.6-global-standard-multi","resolutions":["720P","1080P","4K"],"pricePerSecond":2},
		{"kind":"video","key":"seedance-2.6-lowprice","id":"seedance-2.6-lowprice","resolutions":["720P","1080P"],"pricePerSecond":0.3},
		{"kind":"video","key":"some-other-model","id":"some-other-model","resolutions":["720P"],"pricePerSecond":0.3}
	]`), &extra); err != nil {
		t.Fatalf("unmarshal extras: %v", err)
	}
	// The seeded catalog already holds adwaibcq; replace it with the hand-priced entry.
	filtered := make([]any, 0, len(models)+len(extra))
	for _, item := range models {
		if provText(provMap(item)["key"]) == "seedance-2.6-standard-multi" {
			continue
		}
		filtered = append(filtered, item)
	}
	models = append(filtered, extra...)
	if _, err := app.execSQL("UPDATE channels SET models_json = ? WHERE id = ?", jsonText(models), rowInt(row, "id")); err != nil {
		t.Fatalf("rewrite channel: %v", err)
	}
	if _, err := app.execSQL("DELETE FROM settings WHERE key = 'dihkm_seziqhbzer_cjqtnqg_r3'"); err != nil {
		t.Fatalf("reset migration flag: %v", err)
	}

	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase migration: %v", err)
	}
	after := catalogLoadModels(t, app)

	adw := catalogFindModel(after, "video", "seedance-2.6-standard-multi")
	if adw == nil {
		t.Fatalf("adwaibcq missing after migration")
	}
	if got := toFloat(adw["pricePerSecond"], -1); got != 1.161821 {
		t.Fatalf("adwaibcq pricePerSecond = %v, want 1.161821", got)
	}
	adwByRes := provMap(adw["pricePerSecondByResolution"])
	if toFloat(adwByRes["720P"], -1) != 1.161821 || toFloat(adwByRes["1080P"], -1) != 2.868566 || toFloat(adwByRes["4K"], -1) != 4.62672 {
		t.Fatalf("adwaibcq byRes = %v", adwByRes)
	}
	if _, has := adw["billingUnit"]; has {
		t.Fatalf("adwaibcq must stay per-second, got billingUnit=%v", adw["billingUnit"])
	}

	glob := catalogFindModel(after, "video", "seedance-2.6-global-standard-multi")
	if glob == nil {
		t.Fatalf("global-standard model missing after migration")
	}
	if got := toFloat(glob["pricePerSecond"], -1); got != 1.780038 {
		t.Fatalf("global pricePerSecond = %v, want 1.780038", got)
	}
	globByRes := provMap(glob["pricePerSecondByResolution"])
	if toFloat(globByRes["720P"], -1) != 1.780038 || toFloat(globByRes["1080P"], -1) != 2.04446 || toFloat(globByRes["4K"], -1) != 2.293042 {
		t.Fatalf("global byRes = %v", globByRes)
	}

	low := catalogFindModel(after, "video", "seedance-2.6-lowprice")
	if low == nil {
		t.Fatalf("lowprice model missing after migration")
	}
	if provText(low["billingUnit"]) != "video" {
		t.Fatalf("lowprice billingUnit = %v, want video", low["billingUnit"])
	}
	if got := toFloat(low["pricePerSecond"], -1); got != 0 {
		t.Fatalf("lowprice pricePerSecond = %v, want 0", got)
	}
	if got := toFloat(low["pricePerVideo"], -1); got != 6.2 {
		t.Fatalf("lowprice pricePerVideo = %v, want 6.2", got)
	}
	lowByRes := provMap(low["pricePerVideoByResolution"])
	if toFloat(lowByRes["720P"], -1) != 6.2 || toFloat(lowByRes["1080P"], -1) != 10.6 {
		t.Fatalf("lowprice byRes = %v, want 720P=6.2 1080P=10.6", lowByRes)
	}
	if cost, credits := mediaVideoPrice(low, 4, "720P"); cost != 6.2 || credits != 620 {
		t.Fatalf("lowprice 4s 720P = (%v, %d), want (6.2, 620)", cost, credits)
	}
	if cost, credits := mediaVideoPrice(low, 30, "1080P"); cost != 10.6 || credits != 1060 {
		t.Fatalf("lowprice 30s 1080P = (%v, %d), want (10.6, 1060)", cost, credits)
	}

	other := catalogFindModel(after, "video", "some-other-model")
	if other == nil {
		t.Fatalf("unrelated model missing after migration")
	}
	if toFloat(other["pricePerSecond"], -1) != 0.3 {
		t.Fatalf("unrelated model pricePerSecond = %v, want 0.3 untouched", other["pricePerSecond"])
	}
	if _, has := other["pricePerSecondByResolution"]; has {
		t.Fatalf("unrelated model must not receive pricing")
	}
	if got := app.getSetting("dihkm_seziqhbzer_cjqtnqg_r3", ""); got != "1" {
		t.Fatalf("dihkm_seziqhbzer_cjqtnqg_r3 = %q, want 1", got)
	}

	// The migration is one-shot and never overwrites a rate an admin edited afterwards.
	edited := map[string]any{"key": "seedance-2.6-lowprice", "pricePerSecond": 0.5}
	if applySeedVideoAdminAddedRate(edited) {
		t.Fatalf("edited lowprice price must not be migrated again")
	}
	if already := map[string]any{"key": "seedance-2.6-global-standard-multi", "pricePerSecond": 2, "pricePerSecondByResolution": map[string]float64{"720P": 9}}; applySeedVideoAdminAddedRate(already) {
		t.Fatalf("model that already has a resolution table must not be migrated again")
	}
}
