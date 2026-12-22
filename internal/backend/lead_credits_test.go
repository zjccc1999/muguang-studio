// language: Go, file: internal/backend/lead_credits_test.go, target: Muguang Studio Go backend
//
// Credits correctness under concurrency.
//
// The audit pass listed "credits double-spend" as unverified: the debit does a
// SELECT-then-UPDATE and the refund does a conditional UPDATE, but neither had
// been exercised with real concurrency. These two tests close that gap.
//
// Both tests run with DISABLE_WORKERS=1 so no background worker can process a
// queued task (and refund it) while the assertions are being made.
package backend

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

type leadCreditsFixture struct {
	app        *App
	userID     int64
	token      string
	channelID  int64
	modelKey   string
	baseURL    string
	creditsOf  func() int64
	setCredits func(int64)
	genCount   func() int
}

func newLeadCreditsFixture(t *testing.T) *leadCreditsFixture {
	t.Helper()
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)

	const (
		userEmail = "credits-concurrency@example.test"
		modelKey  = "lead_credits_model"
	)
	uid := auditInsertUser(t, app, "7001", userEmail, "creator")

	models := []any{map[string]any{
		"kind": "video", "key": modelKey, "id": modelKey, "name": "Lead Credits Model",
		"durations": []int{5, 10}, "resolutions": []string{"720P"}, "ratios": []string{"9:16"},
		"modes": []string{"text"}, "supportsAudio": true, "pricePerSecond": 0.5,
	}}
	now := nowISO()
	res, err := app.execSQL(
		`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		 VALUES (?, 'demo', '', '', '', ?, 1, 0, 99, 4, 600, '', ?, ?)`,
		"Lead Credits Channel", jsonText(models), now, now,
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

	fx := &leadCreditsFixture{
		app: app, userID: uid, token: token, channelID: channelID,
		modelKey: modelKey, baseURL: ts.URL,
	}
	fx.creditsOf = func() int64 {
		row, ok, err := app.queryRow("SELECT credits FROM users WHERE id = ?", uid)
		if err != nil || !ok {
			t.Fatalf("read credits: ok=%v err=%v", ok, err)
		}
		return rowInt(row, "credits")
	}
	fx.setCredits = func(n int64) {
		if _, err := app.execSQL("UPDATE users SET credits = ? WHERE id = ?", n, uid); err != nil {
			t.Fatalf("set credits: %v", err)
		}
	}
	fx.genCount = func() int {
		row, ok, err := app.queryRow("SELECT COUNT(*) AS n FROM generations WHERE channel_id = ?", channelID)
		if err != nil || !ok {
			t.Fatalf("count generations: ok=%v err=%v", ok, err)
		}
		return int(rowInt(row, "n"))
	}
	return fx
}

// create asks the real handler to create one generation.
func (fx *leadCreditsFixture) create(t *testing.T) (int, string) {
	t.Helper()
	payload := map[string]any{
		"channelId": fx.channelID, "modelKey": fx.modelKey, "mode": "text",
		"prompt": "并发扣费测试镜头", "resolution": "720P", "ratio": "9:16",
		"duration": 5, "references": []any{},
	}
	status, body, _ := boundsRequest(t, http.MethodPost, fx.baseURL+"/api/generations", fx.token, payload)
	return status, string(body)
}

func (fx *leadCreditsFixture) chargedFor(t *testing.T, genID string) int64 {
	t.Helper()
	row, ok, err := fx.app.queryRow("SELECT credits_charged FROM generations WHERE id = ?", genID)
	if err != nil || !ok {
		t.Fatalf("read credits_charged: ok=%v err=%v", ok, err)
	}
	return rowInt(row, "credits_charged")
}

func (fx *leadCreditsFixture) lastGenID(t *testing.T) string {
	t.Helper()
	row, ok, err := fx.app.queryRow("SELECT id FROM generations WHERE channel_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", fx.channelID)
	if err != nil || !ok {
		t.Fatalf("read last generation: ok=%v err=%v", ok, err)
	}
	return str(row, "id")
}

// TestLeadCreditsNoOverdraftUnderConcurrency fires many simultaneous create
// requests at a balance that only covers a few of them. The invariant is exact:
// a user must never be charged more times than their balance allows, and the
// balance must never go negative.
func TestLeadCreditsNoOverdraftUnderConcurrency(t *testing.T) {
	fx := newLeadCreditsFixture(t)

	// Probe once to learn the real per-task charge, so the test does not hardcode
	// pricing rules that may change.
	fx.setCredits(1_000_000)
	if status, body := fx.create(t); status < 200 || status >= 300 {
		t.Fatalf("probe create = %d %s", status, body)
	}
	charge := fx.chargedFor(t, fx.lastGenID(t))
	if charge <= 0 {
		t.Fatalf("probe charge = %d, want > 0; the test cannot prove anything with a free task", charge)
	}
	t.Logf("observed per-task charge = %d credits", charge)

	// Reset to exactly five tasks' worth of credits.
	if _, err := fx.app.execSQL("DELETE FROM generations WHERE channel_id = ?", fx.channelID); err != nil {
		t.Fatalf("reset generations: %v", err)
	}
	const afford = 5
	fx.setCredits(charge * afford)

	const attempts = 40
	var wg sync.WaitGroup
	var mu sync.Mutex
	successes := 0
	rejections := 0
	var other []string

	wg.Add(attempts)
	for i := 0; i < attempts; i++ {
		go func() {
			defer wg.Done()
			status, body := fx.create(t)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case status >= 200 && status < 300:
				successes++
			case status == http.StatusPaymentRequired:
				rejections++
			default:
				other = append(other, fmt.Sprintf("%d:%s", status, body))
			}
		}()
	}
	wg.Wait()

	creditsAfter := fx.creditsOf()
	count := fx.genCount()
	t.Logf("attempts=%d successes=%d rejected(402)=%d other=%v credits_after=%d rows=%d",
		attempts, successes, rejections, other, creditsAfter, count)

	if len(other) > 0 {
		t.Fatalf("unexpected non-402 failures: %v", other)
	}
	if successes > afford {
		t.Fatalf("charged %d times with a balance covering only %d: overdraft", successes, afford)
	}
	if creditsAfter < 0 {
		t.Fatalf("credits went negative: %d", creditsAfter)
	}
	if int64(successes)*charge != charge*afford-creditsAfter {
		t.Fatalf("charged total %d does not match balance drop %d", int64(successes)*charge, charge*afford-creditsAfter)
	}
	if count != successes {
		t.Fatalf("generation rows = %d but %d charges succeeded; a charge without a task (or the reverse) loses money", count, successes)
	}
	if successes != afford {
		t.Fatalf("only %d of %d affordable tasks succeeded; the balance was wasted by a lost race", successes, afford)
	}
}

// TestLeadRefundIsIdempotentUnderConcurrency refunds the same task from many
// goroutines. Exactly one refund must land: any more prints credits out of
// nothing.
func TestLeadRefundIsIdempotentUnderConcurrency(t *testing.T) {
	fx := newLeadCreditsFixture(t)

	fx.setCredits(1_000_000)
	before := fx.creditsOf()
	if status, body := fx.create(t); status < 200 || status >= 300 {
		t.Fatalf("create = %d %s", status, body)
	}
	genID := fx.lastGenID(t)
	charge := fx.chargedFor(t, genID)
	if charge <= 0 {
		t.Fatalf("charge = %d, want > 0", charge)
	}
	afterCharge := fx.creditsOf()
	if afterCharge != before-charge {
		t.Fatalf("charge did not debit exactly %d: before=%d after=%d", charge, before, afterCharge)
	}

	const goroutines = 20
	var wg sync.WaitGroup
	wg.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func() {
			defer wg.Done()
			fx.app.refundGenerationCredits(genID)
		}()
	}
	wg.Wait()

	afterRefund := fx.creditsOf()
	row, ok, err := fx.app.queryRow("SELECT refunded FROM generations WHERE id = ?", genID)
	if err != nil || !ok {
		t.Fatalf("read refunded: ok=%v err=%v", ok, err)
	}
	refundedFlag := rowInt(row, "refunded")

	t.Logf("charge=%d before=%d after_charge=%d after_%d_refunds=%d refunded_flag=%d",
		charge, before, afterCharge, goroutines, afterRefund, refundedFlag)

	if afterRefund != before {
		t.Fatalf("refunded %d times: balance %d, want the original %d (over-refund of %d)",
			goroutines, afterRefund, before, afterRefund-before)
	}
	if refundedFlag != 1 {
		t.Fatalf("refunded flag = %d, want 1", refundedFlag)
	}

	// A late duplicate must stay a no-op.
	fx.app.refundGenerationCredits(genID)
	if final := fx.creditsOf(); final != before {
		t.Fatalf("a refund after the first one changed the balance: %d, want %d", final, before)
	}
}
