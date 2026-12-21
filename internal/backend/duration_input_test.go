package backend

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDurationInputModelRange(t *testing.T) {
	cases := []struct {
		name    string
		model   map[string]any
		wantMax int
		allowed []int
		denied  []int
	}{
		{
			name:    "listed durations become continuous 4..max",
			model:   map[string]any{"durations": []any{float64(5), float64(10)}},
			wantMax: 10,
			allowed: []int{4, 5, 7, 9, 10},
			denied:  []int{-1, 0, 1, 2, 3, 11, 45},
		},
		{
			name:    "happywan-like list extends to 45",
			model:   map[string]any{"durations": []any{float64(4), float64(5), float64(6), float64(8), float64(10), float64(12), float64(15), float64(20), float64(25), float64(30), float64(45)}},
			wantMax: 45,
			allowed: []int{4, 7, 13, 31, 44, 45},
			denied:  []int{0, 1, 2, 3, 46, 60},
		},
		{
			name:    "typed int slice",
			model:   map[string]any{"durations": []int{4, 8, 12}},
			wantMax: 12,
			allowed: []int{4, 6, 12},
			denied:  []int{0, 1, 2, 3, 13},
		},
		{
			name:    "empty durations defaults to 60",
			model:   map[string]any{"durations": []any{}},
			wantMax: 60,
			allowed: []int{4, 17, 60},
			denied:  []int{0, 1, 2, 3, 61},
		},
		{
			name:    "missing durations defaults to 60",
			model:   map[string]any{},
			wantMax: 60,
			allowed: []int{4, 60},
			denied:  []int{0, 1, 2, 3, 61},
		},
		{
			name:    "nil model defaults to 60",
			model:   nil,
			wantMax: 60,
			allowed: []int{4, 60},
			denied:  []int{-5, 0, 1, 2, 3, 61},
		},
		{
			name:    "invalid durations defaults to 60",
			model:   map[string]any{"durations": []any{"bad", nil, float64(0), float64(-3)}},
			wantMax: 60,
			allowed: []int{4, 60},
			denied:  []int{0, 1, 2, 3, 61},
		},
		{
			name:    "durations below minimum fall back to 4..60",
			model:   map[string]any{"durations": []any{float64(1), float64(2), float64(3)}},
			wantMax: 60,
			allowed: []int{4, 60},
			denied:  []int{0, 1, 2, 3, 61},
		},
		{
			name:    "invalid entries are ignored when a valid one exists",
			model:   map[string]any{"durations": []any{"bad", nil, float64(12)}},
			wantMax: 12,
			allowed: []int{4, 7, 12},
			denied:  []int{0, 1, 2, 3, 13},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			minSec, maxSec := mediaDurationBounds(tc.model)
			if minSec != 4 || maxSec != tc.wantMax {
				t.Fatalf("mediaDurationBounds = [%d, %d], want [4, %d]", minSec, maxSec, tc.wantMax)
			}
			for _, d := range tc.allowed {
				if !mediaDurationAllowed(tc.model, d) {
					t.Fatalf("duration %d should be allowed for range 4..%d", d, tc.wantMax)
				}
				if got := mediaClampDuration(tc.model, d); got != d {
					t.Fatalf("mediaClampDuration(%d) = %d, want unchanged", d, got)
				}
			}
			for _, d := range tc.denied {
				if mediaDurationAllowed(tc.model, d) {
					t.Fatalf("duration %d should be denied for range 4..%d", d, tc.wantMax)
				}
			}
			for _, d := range []int{-5, 0, 1, 2, 3} {
				if got := mediaClampDuration(tc.model, d); got != 4 {
					t.Fatalf("mediaClampDuration(%d) = %d, want 4", d, got)
				}
			}
			if got := mediaClampDuration(tc.model, tc.wantMax+10); got != tc.wantMax {
				t.Fatalf("mediaClampDuration(%d) = %d, want %d", tc.wantMax+10, got, tc.wantMax)
			}
		})
	}
}

func TestDurationInputRequestParsingAndPricing(t *testing.T) {
	valid := []struct {
		value any
		want  int
	}{
		{float64(7), 7},
		{float64(7.0), 7},
		{int(5), 5},
		{int64(10), 10},
		{json.Number("12"), 12},
		{"8", 8},
		{" 9 ", 9},
	}
	for _, tc := range valid {
		got, ok := mediaRequestDuration(tc.value)
		if !ok || got != tc.want {
			t.Fatalf("mediaRequestDuration(%#v) = (%d, %v), want (%d, true)", tc.value, got, ok, tc.want)
		}
	}
	invalid := []any{float64(7.5), float64(4.0001), "7.5", "", "   ", "abc", nil, true, json.Number("7.5"), float64(1e30)}
	for _, value := range invalid {
		if got, ok := mediaRequestDuration(value); ok {
			t.Fatalf("mediaRequestDuration(%#v) = (%d, true), want rejected", value, got)
		}
	}

	cost, credits := mediaVideoPrice(map[string]any{"pricePerSecond": 0.5}, 7)
	if cost != 3.5 || credits != 350 {
		t.Fatalf("mediaVideoPrice(7s) = (%v, %d), want (3.5, 350)", cost, credits)
	}
	cost, credits = mediaVideoPrice(map[string]any{"pricePerSecond": 0.5}, 45)
	if cost != 22.5 || credits != 2250 {
		t.Fatalf("mediaVideoPrice(45s) = (%v, %d), want (22.5, 2250)", cost, credits)
	}
	cost, credits = mediaVideoPrice(map[string]any{"pricePerSecond": 0.5}, 2)
	if cost != 2 || credits != 200 {
		t.Fatalf("mediaVideoPrice(2s) = (%v, %d), want clamped to 4s (2, 200)", cost, credits)
	}
	cost, credits = mediaVideoPrice(map[string]any{"pricePerSecond": 0.5, "durations": []any{float64(5), float64(10)}}, 30)
	if cost != 5 || credits != 500 {
		t.Fatalf("mediaVideoPrice(30s, max 10) = (%v, %d), want clamped to model max (5, 500)", cost, credits)
	}
}

func TestDurationInputCreateAndRetry(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)

	const (
		userEmail    = "duration-input@example.test"
		channelName  = "duration-demo-channel"
		modelKey     = "range-model"
		modelName    = "区间测试模型"
		initialCoins = int64(100000)
	)
	uid := auditInsertUser(t, app, "9601", userEmail, "creator")
	if _, err := app.execSQL("UPDATE users SET credits = ? WHERE id = ?", initialCoins, uid); err != nil {
		t.Fatalf("set credits: %v", err)
	}

	models := []map[string]any{{
		"kind": "video", "key": modelKey, "id": modelKey, "name": modelName,
		"durations": []int{5, 10}, "resolutions": []string{"720P"}, "ratios": []string{"9:16"},
		"modes": []string{"text"}, "supportsAudio": true, "pricePerSecond": 0.5,
	}}
	now := nowISO()
	res, err := app.execSQL(
		`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		 VALUES (?, 'demo', '', '', '', ?, 1, 0, 99, 4, 600, '', ?, ?)`,
		channelName, jsonText(models), now, now,
	)
	if err != nil {
		t.Fatalf("insert demo channel: %v", err)
	}
	channelID, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("channel LastInsertId: %v", err)
	}

	token := boundsToken(t, app, uid, userEmail, "creator")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	payloadFor := func(extra map[string]any) map[string]any {
		payload := map[string]any{
			"channelId": channelID, "modelKey": modelKey, "mode": "text",
			"prompt": "傍晚的海边长镜头缓缓推近", "resolution": "720P", "ratio": "9:16",
			"references": []any{},
		}
		for k, v := range extra {
			payload[k] = v
		}
		return payload
	}
	create := func(extra map[string]any) (int, map[string]any, string) {
		status, body, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/generations", token, payloadFor(extra))
		var decoded map[string]any
		if len(body) > 0 && body[0] == '{' {
			_ = json.Unmarshal(body, &decoded)
		}
		return status, decoded, string(body)
	}
	userCredits := func() int64 {
		row, ok, err := app.queryRow("SELECT credits FROM users WHERE id = ?", uid)
		if err != nil || !ok {
			t.Fatalf("read credits: ok=%v err=%v", ok, err)
		}
		return rowInt(row, "credits")
	}
	generationCount := func() int {
		row, ok, err := app.queryRow("SELECT COUNT(*) AS n FROM generations WHERE channel_id = ?", channelID)
		if err != nil || !ok {
			t.Fatalf("count generations: ok=%v err=%v", ok, err)
		}
		return int(rowInt(row, "n"))
	}

	// Continuous range: every whole second from 4 to max (10) is accepted, including values absent from [5, 10].
	var lastGenID string
	for _, d := range []int{4, 5, 7, 10} {
		status, decoded, raw := create(map[string]any{"duration": d})
		if status != http.StatusCreated {
			t.Fatalf("create with duration=%d: status=%d body=%s, want 201", d, status, raw)
		}
		gen, _ := decoded["generation"].(map[string]any)
		if gen == nil {
			t.Fatalf("create with duration=%d: missing generation in %s", d, raw)
		}
		if got := int(gen["duration"].(float64)); got != d {
			t.Fatalf("create with duration=%d: stored duration=%d", d, got)
		}
		wantCost := 0.5 * float64(d)
		wantCredits := int64(wantCost * 100)
		if gen["creditsCharged"].(float64) != float64(wantCredits) || gen["costEstimate"].(float64) != wantCost {
			t.Fatalf("create with duration=%d: cost=%v credits=%v, want cost=%v credits=%d", d, gen["costEstimate"], gen["creditsCharged"], wantCost, wantCredits)
		}
		lastGenID, _ = gen["id"].(string)
	}
	if got := generationCount(); got != 4 {
		t.Fatalf("generations created = %d, want 4", got)
	}
	const creditsAfterCreates = initialCoins - 50*(4+5+7+10)
	if got := userCredits(); got != creditsAfterCreates {
		t.Fatalf("credits after successful creates = %d, want %d", got, creditsAfterCreates)
	}

	// Out-of-range, non-integer, empty and missing values are rejected without charging credits.
	rejects := []struct {
		name  string
		extra map[string]any
	}{
		{"zero", map[string]any{"duration": 0}},
		{"below minimum 1", map[string]any{"duration": 1}},
		{"below minimum 2", map[string]any{"duration": 2}},
		{"below minimum 3", map[string]any{"duration": 3}},
		{"negative", map[string]any{"duration": -1}},
		{"above max", map[string]any{"duration": 11}},
		{"far above max", map[string]any{"duration": 45}},
		{"fractional number", map[string]any{"duration": 7.5}},
		{"fractional string", map[string]any{"duration": "7.5"}},
		{"empty string", map[string]any{"duration": ""}},
		{"missing duration", map[string]any{}},
	}
	for _, tc := range rejects {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			status, _, raw := create(tc.extra)
			if status != http.StatusBadRequest {
				t.Fatalf("duration case %q: status=%d body=%s, want 400", tc.name, status, raw)
			}
			if !strings.Contains(raw, fmt.Sprintf("模型「%s」支持 4–10 秒时长", modelName)) {
				t.Fatalf("duration case %q: body=%s, missing range message", tc.name, raw)
			}
		})
	}
	if got := generationCount(); got != 4 {
		t.Fatalf("generations after rejected requests = %d, want 4", got)
	}
	if got := userCredits(); got != creditsAfterCreates {
		t.Fatalf("credits after rejected requests = %d, want %d", got, creditsAfterCreates)
	}
	if lastGenID == "" {
		t.Fatal("missing generation id for retry check")
	}

	// Legacy/out-of-range stored durations are clamped to the model's current max on retry.
	narrowed := []map[string]any{{
		"kind": "video", "key": modelKey, "id": modelKey, "name": modelName,
		"durations": []int{5}, "resolutions": []string{"720P"}, "ratios": []string{"9:16"},
		"modes": []string{"text"}, "supportsAudio": true, "pricePerSecond": 0.5,
	}}
	if _, err := app.execSQL("UPDATE channels SET models_json = ? WHERE id = ?", jsonText(narrowed), channelID); err != nil {
		t.Fatalf("narrow channel durations: %v", err)
	}
	status, body, _ := boundsRequest(t, http.MethodPost, ts.URL+"/api/generations/"+lastGenID+"/retry", token, map[string]any{})
	if status != http.StatusCreated {
		t.Fatalf("retry status=%d body=%s, want 201", status, string(body))
	}
	var retried map[string]any
	if err := json.Unmarshal(body, &retried); err != nil {
		t.Fatalf("decode retry response: %v", err)
	}
	retryGen, _ := retried["generation"].(map[string]any)
	if retryGen == nil {
		t.Fatalf("retry response missing generation: %s", string(body))
	}
	if got := int(retryGen["duration"].(float64)); got != 5 {
		t.Fatalf("retried duration=%d, want clamped 5", got)
	}
	if retryGen["creditsCharged"].(float64) != 250 || retryGen["costEstimate"].(float64) != 2.5 {
		t.Fatalf("retried billing cost=%v credits=%v, want 2.5 / 250", retryGen["costEstimate"], retryGen["creditsCharged"])
	}
	if got := userCredits(); got != creditsAfterCreates-250 {
		t.Fatalf("credits after retry = %d, want %d", got, creditsAfterCreates-250)
	}

	// Legacy stored durations below the new minimum are clamped up to 4 on retry.
	if _, err := app.execSQL("UPDATE generations SET duration = 2 WHERE id = ?", lastGenID); err != nil {
		t.Fatalf("lower legacy generation duration: %v", err)
	}
	status, body, _ = boundsRequest(t, http.MethodPost, ts.URL+"/api/generations/"+lastGenID+"/retry", token, map[string]any{})
	if status != http.StatusCreated {
		t.Fatalf("retry below-minimum status=%d body=%s, want 201", status, string(body))
	}
	retried = nil
	if err := json.Unmarshal(body, &retried); err != nil {
		t.Fatalf("decode below-minimum retry response: %v", err)
	}
	retryGen, _ = retried["generation"].(map[string]any)
	if retryGen == nil {
		t.Fatalf("below-minimum retry response missing generation: %s", string(body))
	}
	if got := int(retryGen["duration"].(float64)); got != 4 {
		t.Fatalf("retried below-minimum duration=%d, want clamped 4", got)
	}
	if retryGen["creditsCharged"].(float64) != 200 || retryGen["costEstimate"].(float64) != 2 {
		t.Fatalf("retried below-minimum billing cost=%v credits=%v, want 2 / 200", retryGen["costEstimate"], retryGen["creditsCharged"])
	}
	if got := userCredits(); got != creditsAfterCreates-250-200 {
		t.Fatalf("credits after below-minimum retry = %d, want %d", got, creditsAfterCreates-450)
	}
}
