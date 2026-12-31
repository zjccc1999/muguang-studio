package backend

import (
	"encoding/json"
	"testing"
)

func TestMediaVideoPriceUsesResolutionRate(t *testing.T) {
	model := map[string]any{
		"pricePerSecond":             1.220424,
		"pricePerSecondByResolution": map[string]float64{"480P": 0.544879, "720P": 1.220424, "1080P": 1.476582},
		"durations":                  []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30},
	}
	cases := []struct {
		res         string
		secs        int
		wantCost    float64
		wantCredits int64
	}{
		{"480P", 5, 2.72, 272},
		{"720p", 5, 6.10, 610},
		{"1080P", 10, 14.77, 1477},
		{"4K", 5, 6.10, 610}, // no entry for 4K: falls back to pricePerSecond
		{"", 5, 6.10, 610},   // empty resolution: flat rate
	}
	for _, tc := range cases {
		cost, credits := mediaVideoPrice(model, tc.secs, tc.res)
		if cost != tc.wantCost || credits != tc.wantCredits {
			t.Fatalf("mediaVideoPrice(%q, %ds) = (%v, %d), want (%v, %d)", tc.res, tc.secs, cost, credits, tc.wantCost, tc.wantCredits)
		}
	}

	// Flat-only model keeps the legacy behaviour through the variadic signature.
	flat := map[string]any{"pricePerSecond": 0.5}
	if cost, credits := mediaVideoPrice(flat, 7); cost != 3.5 || credits != 350 {
		t.Fatalf("flat model = (%v, %d), want (3.5, 350)", cost, credits)
	}
}

func TestMediaVideoPriceDecodedJSONTable(t *testing.T) {
	var decoded map[string]any
	raw := `{"pricePerSecond":1.220424,"pricePerSecondByResolution":{"480p":0.544879,"720P":1.220424},"durations":[4,5,10]}`
	if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	// Map key is lower-case "480p"; the lookup must be case-insensitive.
	cost, credits := mediaVideoPrice(decoded, 5, "480P")
	if cost != 2.72 || credits != 272 {
		t.Fatalf("decoded table = (%v, %d), want (2.72, 272)", cost, credits)
	}
	// Unknown resolution falls back to the decoded flat price.
	cost, credits = mediaVideoPrice(decoded, 5, "2K")
	if cost != 6.10 || credits != 610 {
		t.Fatalf("decoded fallback = (%v, %d), want (6.10, 610)", cost, credits)
	}
}

func TestAdminNormalizeModelsVideoRateByResolution(t *testing.T) {
	base := func(byRes map[string]any) []any {
		return []any{map[string]any{
			"kind": "video", "id": "m1", "key": "m1", "name": "Model One",
			"durations": []any{float64(4), float64(5), float64(10)},
			"resolutions": []any{"480P", "720P", "1080P"},
			"ratios": []any{"16:9"}, "modes": []any{"omniref"},
			"pricePerSecond": 0.9, "pricePerSecondByResolution": byRes,
		}}
	}

	if _, aerr := adminNormalizeModels(base(map[string]any{"1080P": -1})); aerr == nil {
		t.Fatalf("negative per-resolution rate must be rejected")
	}
	if _, aerr := adminNormalizeModels(base(map[string]any{"1080P": 2000000})); aerr == nil {
		t.Fatalf("per-resolution rate above the cap must be rejected")
	}

	out, aerr := adminNormalizeModels(base(map[string]any{"480P": 0.4, "720p": 0.8, "8K": 9}))
	if aerr != nil {
		t.Fatalf("normalize valid table: %v", aerr)
	}
	if len(out) != 1 {
		t.Fatalf("normalized models = %d, want 1", len(out))
	}
	byRes := adminMapOf(out[0]["pricePerSecondByResolution"])
	if len(byRes) != 2 {
		t.Fatalf("pricePerSecondByResolution = %v, want 480P+720P only (unsupported 8K filtered)", byRes)
	}
	if toFloat(byRes["480P"], -1) != 0.4 || toFloat(byRes["720P"], -1) != 0.8 {
		t.Fatalf("pricePerSecondByResolution = %v, want 480P=0.4 720P=0.8", byRes)
	}
	if toFloat(out[0]["pricePerSecond"], -1) != 0.9 {
		t.Fatalf("flat pricePerSecond = %v, want 0.9", out[0]["pricePerSecond"])
	}

	// A table that only names unsupported resolutions is dropped entirely.
	out, aerr = adminNormalizeModels(base(map[string]any{"8K": 9}))
	if aerr != nil {
		t.Fatalf("normalize unsupported-only table: %v", aerr)
	}
	if _, has := out[0]["pricePerSecondByResolution"]; has {
		t.Fatalf("unsupported-only table should not be stored: %v", out[0]["pricePerSecondByResolution"])
	}

	// Round-trip: normalized output fed back through the normalizer keeps the table.
	again, aerr := adminNormalizeModels([]any{out[0]})
	if aerr != nil || len(again) != 1 {
		t.Fatalf("round-trip normalize failed: %v", aerr)
	}
}

func TestEnsureVideoResolutionPricingMigratesLegacyDefaults(t *testing.T) {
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
	for _, item := range models {
		m := provMap(item)
		if m == nil {
			continue
		}
		delete(m, "pricePerSecondByResolution")
		if rate, found := seedVideoRateFor(provText(m["key"])); found {
			m["pricePerSecond"] = rate.oldRate
		}
		// Simulate an administrator-customised rate that must survive the migration.
		if provText(m["key"]) == "seedance-2.5-standard" {
			m["pricePerSecond"] = 0.88
		}
	}
	if _, err := app.execSQL("UPDATE channels SET models_json = ? WHERE id = ?", jsonText(models), rowInt(row, "id")); err != nil {
		t.Fatalf("rewrite legacy channel: %v", err)
	}
	if _, err := app.execSQL("DELETE FROM settings WHERE key = 'video_resolution_pricing_v1'"); err != nil {
		t.Fatalf("reset migration flag: %v", err)
	}

	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase migration: %v", err)
	}
	after := catalogLoadModels(t, app)

	edited := catalogFindModel(after, "video", "seedance-2.5-standard")
	if edited == nil {
		t.Fatalf("edited model missing after migration")
	}
	if got := toFloat(edited["pricePerSecond"], -1); got != 0.88 {
		t.Fatalf("admin-edited pricePerSecond = %v, want 0.88 (must not be overwritten)", got)
	}
	if _, has := edited["pricePerSecondByResolution"]; has {
		t.Fatalf("admin-edited model must not receive a per-resolution table: %v", edited["pricePerSecondByResolution"])
	}

	wan := catalogFindModel(after, "video", "happywan-standard-r2v")
	if wan == nil {
		t.Fatalf("happywan model missing after migration")
	}
	if got := toFloat(wan["pricePerSecond"], -1); got != 0.25 {
		t.Fatalf("happywan pricePerSecond = %v, want 0.25", got)
	}
	wanByRes := provMap(wan["pricePerSecondByResolution"])
	if got := toFloat(wanByRes["1080P"], -1); got != 0.425 {
		t.Fatalf("happywan 1080P rate = %v, want 0.425", got)
	}
	if got := toFloat(wanByRes["4K"], -1); got != 0.916666 {
		t.Fatalf("happywan 4K rate = %v, want 0.916666", got)
	}

	if got := app.getSetting("video_resolution_pricing_v1", ""); got != "1" {
		t.Fatalf("video_resolution_pricing_v1 = %q, want 1", got)
	}

	// The migration is one-shot: a later admin reset of the rate is never re-migrated.
	if _, err := app.execSQL("UPDATE channels SET models_json = ? WHERE id = ?", jsonText([]any{map[string]any{"kind": "video", "key": "happywan-standard-r2v", "id": "happywan-standard-r2v", "pricePerSecond": 0.5}}), rowInt(row, "id")); err != nil {
		t.Fatalf("rewrite post-migration channel: %v", err)
	}
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("second seedDatabase: %v", err)
	}
	again := catalogLoadModels(t, app)
	wan = catalogFindModel(again, "video", "happywan-standard-r2v")
	if wan == nil {
		t.Fatalf("happywan missing after second run")
	}
	if _, has := wan["pricePerSecondByResolution"]; has {
		t.Fatalf("one-shot migration re-applied a table on the second run")
	}
}
