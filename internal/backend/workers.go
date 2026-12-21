// language: Go, file: internal/backend/workers.go, package backend
// Background task workers (video, image, script runs) ported from worker.js, imageWorker.js, llmWorker.js.
package backend

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type wkAppState struct {
	mu           sync.Mutex
	inFlight     map[string]bool
	cancels      map[string]context.CancelFunc
	transient    map[string]int
	transientMsg map[string]string
	lastPolled   map[string]time.Time
	sweeperOnce  sync.Once
	ticking      bool
}

var (
	wkStatesMu sync.Mutex
	wkStates   = map[*App]*wkAppState{}
	// taskStateMu serializes terminal state transitions and refunds so
	// cancel, success and failure cannot overwrite one another.
	taskStateMu sync.Mutex
)

func wkStateFor(a *App) *wkAppState {
	wkStatesMu.Lock()
	defer wkStatesMu.Unlock()
	st := wkStates[a]
	if st == nil {
		st = &wkAppState{
			inFlight:     map[string]bool{},
			cancels:      map[string]context.CancelFunc{},
			transient:    map[string]int{},
			transientMsg: map[string]string{},
			lastPolled:   map[string]time.Time{},
		}
		wkStates[a] = st
	}
	return st
}

// wkDropState releases the per-App worker bookkeeping when the App closes so
// repeated New/Close cycles (tests, embedded restarts) do not leak states.
func wkDropState(a *App) {
	wkStatesMu.Lock()
	delete(wkStates, a)
	wkStatesMu.Unlock()
}

func wkDisabled() bool {
	return strings.TrimSpace(os.Getenv("DISABLE_WORKERS")) == "1"
}

func wkClaim(st *wkAppState, key string) bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.inFlight[key] {
		return false
	}
	st.inFlight[key] = true
	return true
}

func wkRelease(st *wkAppState, key string) {
	st.mu.Lock()
	delete(st.inFlight, key)
	st.mu.Unlock()
}

func wkBegin(st *wkAppState, key string) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	st.mu.Lock()
	st.cancels[key] = cancel
	st.mu.Unlock()
	return ctx, cancel
}

func wkUnregister(st *wkAppState, key string) {
	st.mu.Lock()
	delete(st.cancels, key)
	st.mu.Unlock()
}

func wkCancel(a *App, key string) bool {
	st := wkStateFor(a)
	st.mu.Lock()
	cancel := st.cancels[key]
	st.mu.Unlock()
	if cancel != nil {
		cancel()
		return true
	}
	return false
}

func wkCountInFlight(st *wkAppState, prefix string) int {
	st.mu.Lock()
	defer st.mu.Unlock()
	n := 0
	for k := range st.inFlight {
		if strings.HasPrefix(k, prefix) {
			n++
		}
	}
	return n
}

func wkParseTime(s string) time.Time {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.000Z", "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	return time.Time{}
}

func wkElapsedMs(startedAt, createdAt string) int64 {
	start := wkParseTime(startedAt)
	if start.IsZero() {
		start = wkParseTime(createdAt)
	}
	if start.IsZero() {
		return 0
	}
	ms := time.Since(start).Milliseconds()
	if ms < 0 {
		return 0
	}
	return ms
}

func wkIsTimedOut(startedAt string, channel Row) bool {
	if strings.TrimSpace(startedAt) == "" {
		return false
	}
	started := wkParseTime(startedAt)
	if started.IsZero() {
		return false
	}
	timeoutSec := rowInt(channel, "timeout_seconds")
	if timeoutSec <= 0 {
		return false
	}
	return time.Since(started) >= time.Duration(timeoutSec)*time.Second
}

func wkSQLValue(v any) any {
	switch x := v.(type) {
	case nil:
		return nil
	case bool:
		if x {
			return 1
		}
		return 0
	case int:
		return int64(x)
	case int64, float64, string:
		return x
	case *float64:
		if x == nil {
			return nil
		}
		return *x
	case *int64:
		if x == nil {
			return nil
		}
		return *x
	default:
		return jsonText(x)
	}
}

func wkLogs(row Row, column string, max int) []any {
	logs := []any{}
	if parsed, ok := jsonValue(str(row, column), []any{}).([]any); ok {
		logs = parsed
	}
	if len(logs) > max {
		logs = logs[len(logs)-max:]
	}
	return logs
}

func wkAppendLog(row Row, column, line, level string, max int) []any {
	logs := wkLogs(row, column, max)
	logs = append(logs, map[string]any{"at": nowISO(), "level": level, "message": line})
	if len(logs) > max {
		logs = logs[len(logs)-max:]
	}
	return logs
}

func (a *App) wkApplyUpdate(table, id string, fields map[string]any) Row {
	keys := make([]string, 0, len(fields))
	for k := range fields {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	sets := make([]string, 0, len(keys))
	args := make([]any, 0, len(keys)+1)
	for _, k := range keys {
		sets = append(sets, k+" = ?")
		args = append(args, wkSQLValue(fields[k]))
	}
	args = append(args, id)
	if _, err := a.execSQL("UPDATE "+table+" SET "+strings.Join(sets, ", ")+" WHERE id = ?", args...); err != nil {
		logf("[worker] update %s %s: %v", table, id, err)
		return nil
	}
	row, _, _ := a.queryRow("SELECT * FROM "+table+" WHERE id = ?", id)
	return row
}

// ---------- worker lifecycle ----------

func (a *App) ensureWorkers() {
	if wkDisabled() {
		return
	}
	st := wkStateFor(a)
	st.sweeperOnce.Do(func() {
		now := nowISO()
		_, _ = a.execSQL("UPDATE generations SET status = 'queued', progress = 0, stage = '服务重启后重新排队', provider_task_id = NULL, started_at = NULL, updated_at = ? WHERE provider = 'demo' AND status IN ('submitting','processing')", now)
		_, _ = a.execSQL("UPDATE generations SET status = 'queued', progress = 0, stage = '服务重启后继续提交', started_at = NULL, updated_at = ? WHERE status = 'submitting' AND provider_task_id IS NULL", now)
		_, _ = a.execSQL("UPDATE image_generations SET status = 'queued', progress = 0, stage = '服务重启后重新排队', provider_task_id = NULL, updated_at = ? WHERE provider = 'demo' AND status IN ('submitting','processing')", now)
		_, _ = a.execSQL("UPDATE image_generations SET status = 'queued', progress = 0, stage = '服务重启后继续提交', updated_at = ? WHERE status = 'submitting' AND provider_task_id IS NULL", now)
		_, _ = a.execSQL("UPDATE script_runs SET status = 'failed', stage = '任务中断', error_message = '本地服务重启导致任务中断，请点击重试', completed_at = ?, updated_at = ? WHERE status = 'processing'", now, now)
		go a.wkSweeper(st)
	})
}

func (a *App) wkSweeper(st *wkAppState) {
	ticker := time.NewTicker(1200 * time.Millisecond)
	defer ticker.Stop()
	for range ticker.C {
		a.mu.RLock()
		closing := a.closing
		a.mu.RUnlock()
		if closing {
			return
		}
		a.wkTick(st)
	}
}

func wkShouldPoll(st *wkAppState, key, updatedAt string) bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	last, ok := st.lastPolled[key]
	if !ok || last.IsZero() {
		if t := wkParseTime(updatedAt); !t.IsZero() {
			last = t
		}
	}
	if !last.IsZero() && time.Since(last) < 2800*time.Millisecond {
		return false
	}
	st.lastPolled[key] = time.Now()
	return true
}

func wkCanStart(provider string, activeChannel, channelLimit, activeDemo int) bool {
	if provider == "demo" {
		return activeDemo < 1
	}
	if channelLimit < 1 {
		channelLimit = 1
	}
	return activeChannel < channelLimit
}

func (a *App) wkTick(st *wkAppState) {
	st.mu.Lock()
	if st.ticking {
		st.mu.Unlock()
		return
	}
	st.ticking = true
	st.mu.Unlock()
	defer func() {
		st.mu.Lock()
		st.ticking = false
		st.mu.Unlock()
		if rec := recover(); rec != nil {
			logf("[worker] tick panic: %v", rec)
		}
	}()
	// Per-tick caches avoid re-querying channel limits and active counts for every
	// queued task (previously N+1). Launches increment the cached counters so the
	// concurrency limits hold within a single tick.
	type tickChannel struct {
		row Row
		ok  bool
	}
	channels := map[int64]tickChannel{}
	activeVideo := map[int64]int{}
	activeImage := map[int64]int{}
	demoLoaded := false
	demoActive := 0
	lookupChannel := func(channelID int64) tickChannel {
		if ch, seen := channels[channelID]; seen {
			return ch
		}
		row, ok, _ := a.queryRow("SELECT concurrency_limit, provider, timeout_seconds FROM channels WHERE id = ?", channelID)
		ch := tickChannel{row: row, ok: ok}
		channels[channelID] = ch
		return ch
	}
	getDemoActive := func() int {
		if !demoLoaded {
			gRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM generations WHERE provider = 'demo' AND status IN ('submitting','processing')")
			iRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM image_generations WHERE provider = 'demo' AND status IN ('submitting','processing')")
			demoActive = int(rowInt(gRow, "n") + rowInt(iRow, "n"))
			demoLoaded = true
		}
		return demoActive
	}
	// --- video queued ---
	if queued, err := a.queryRows("SELECT id, channel_id FROM generations WHERE status = 'queued' AND provider_task_id IS NULL ORDER BY created_at ASC LIMIT 20"); err == nil {
		for _, row := range queued {
			id := str(row, "id")
			key := "gen:" + id
			if wkIsInFlight(st, key) {
				continue
			}
			channelID := rowInt(row, "channel_id")
			ch := lookupChannel(channelID)
			if !ch.ok {
				a.failGeneration(id, "原 API 渠道已被删除", "")
				continue
			}
			active, seen := activeVideo[channelID]
			if !seen {
				activeRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM generations WHERE channel_id = ? AND (status IN ('submitting','processing') OR (status = 'queued' AND provider_task_id IS NOT NULL))", channelID)
				active = int(rowInt(activeRow, "n"))
				activeVideo[channelID] = active
			}
			providerName := str(ch.row, "provider")
			activeDemo := 0
			if providerName == "demo" {
				activeDemo = getDemoActive()
			}
			if !wkCanStart(providerName, active, int(rowInt(ch.row, "concurrency_limit")), activeDemo) {
				continue
			}
			if wkClaim(st, key) {
				activeVideo[channelID] = active + 1
				if providerName == "demo" {
					demoActive++
				}
				a.wkLaunchGeneration(id, st, key)
			}
		}
	}
	// --- video polling ---
	if activeRows, err := a.queryRows("SELECT id, updated_at, provider_task_id FROM generations WHERE status IN ('queued','submitting','processing') AND provider_task_id IS NOT NULL AND TRIM(provider_task_id) != '' ORDER BY updated_at ASC"); err == nil {
		for _, row := range activeRows {
			id := str(row, "id")
			if strings.TrimSpace(str(row, "provider_task_id")) == "" {
				continue
			}
			key := "gen:" + id
			if wkIsInFlight(st, key) || !wkShouldPoll(st, key, str(row, "updated_at")) {
				continue
			}
			if wkClaim(st, key) {
				a.wkLaunchGeneration(id, st, key)
			}
		}
	}
	// --- image queued ---
	if queued, err := a.queryRows("SELECT id, channel_id FROM image_generations WHERE status = 'queued' AND provider_task_id IS NULL ORDER BY created_at ASC LIMIT 20"); err == nil {
		for _, row := range queued {
			id := str(row, "id")
			key := "img:" + id
			if wkIsInFlight(st, key) {
				continue
			}
			channelID := rowInt(row, "channel_id")
			ch := lookupChannel(channelID)
			if !ch.ok {
				a.failImage(id, "原 API 渠道已被删除", "")
				continue
			}
			active, seen := activeImage[channelID]
			if !seen {
				activeRow, _, _ := a.queryRow("SELECT COUNT(*) AS n FROM image_generations WHERE channel_id = ? AND (status IN ('submitting','processing') OR (status = 'queued' AND provider_task_id IS NOT NULL))", channelID)
				active = int(rowInt(activeRow, "n"))
				activeImage[channelID] = active
			}
			providerName := str(ch.row, "provider")
			activeDemo := 0
			if providerName == "demo" {
				activeDemo = getDemoActive()
			}
			limit := int(rowInt(ch.row, "concurrency_limit"))
			if limit < 1 {
				limit = 2
			}
			if !wkCanStart(providerName, active, limit, activeDemo) {
				continue
			}
			if wkClaim(st, key) {
				activeImage[channelID] = active + 1
				if providerName == "demo" {
					demoActive++
				}
				a.wkLaunchImage(id, st, key)
			}
		}
	}
	// --- image polling ---
	if activeRows, err := a.queryRows("SELECT id, updated_at, provider_task_id FROM image_generations WHERE status IN ('queued','submitting','processing') AND provider_task_id IS NOT NULL AND TRIM(provider_task_id) != '' ORDER BY updated_at ASC"); err == nil {
		for _, row := range activeRows {
			id := str(row, "id")
			if strings.TrimSpace(str(row, "provider_task_id")) == "" {
				continue
			}
			key := "img:" + id
			if wkIsInFlight(st, key) || !wkShouldPoll(st, key, str(row, "updated_at")) {
				continue
			}
			if wkClaim(st, key) {
				a.wkLaunchImage(id, st, key)
			}
		}
	}
	// --- script runs queued (max 2 concurrent) ---
	if queued, err := a.queryRows("SELECT id FROM script_runs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 10"); err == nil {
		for _, row := range queued {
			if wkCountInFlight(st, "run:") >= 2 {
				break
			}
			id := str(row, "id")
			key := "run:" + id
			if wkIsInFlight(st, key) {
				continue
			}
			if wkClaim(st, key) {
				a.wkLaunchScript(id, st, key)
			}
		}
	}
}

func wkIsInFlight(st *wkAppState, key string) bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.inFlight[key]
}

func (a *App) wkLaunchGeneration(id string, st *wkAppState, key string) {
	ctx, cancel := wkBegin(st, key)
	go func() {
		defer wkRelease(st, key)
		defer func() {
			cancel()
			wkUnregister(st, key)
		}()
		defer func() {
			if rec := recover(); rec != nil {
				logf("[worker] generation %s panic: %v", id, rec)
				a.failGeneration(id, "任务执行出现未知错误", "")
			}
		}()
		a.runGenerationTask(ctx, id)
	}()
}

func (a *App) wkLaunchImage(id string, st *wkAppState, key string) {
	ctx, cancel := wkBegin(st, key)
	go func() {
		defer wkRelease(st, key)
		defer func() {
			cancel()
			wkUnregister(st, key)
		}()
		defer func() {
			if rec := recover(); rec != nil {
				logf("[worker] image %s panic: %v", id, rec)
				a.failImage(id, "图片任务执行出现未知错误", "")
			}
		}()
		a.runImageTask(ctx, id)
	}()
}

func (a *App) wkLaunchScript(id string, st *wkAppState, key string) {
	ctx, cancel := wkBegin(st, key)
	go func() {
		defer wkRelease(st, key)
		defer func() {
			cancel()
			wkUnregister(st, key)
		}()
		defer func() {
			if rec := recover(); rec != nil {
				logf("[worker] script run %s panic: %v", id, rec)
				a.failRun(id, "技能任务执行出现未知错误", "")
			}
		}()
		a.runScriptTask(ctx, id)
	}()
}

// ---------- public kick / cancel API ----------

func (a *App) kickGeneration(id string) {
	id = strings.TrimSpace(id)
	if id == "" || wkDisabled() {
		return
	}
	a.ensureWorkers()
	st := wkStateFor(a)
	key := "gen:" + id
	if wkClaim(st, key) {
		a.wkLaunchGeneration(id, st, key)
	}
}

func (a *App) kickImageGeneration(id string) {
	id = strings.TrimSpace(id)
	if id == "" || wkDisabled() {
		return
	}
	a.ensureWorkers()
	st := wkStateFor(a)
	key := "img:" + id
	if wkClaim(st, key) {
		a.wkLaunchImage(id, st, key)
	}
}

func (a *App) kickScriptRun(id string) {
	id = strings.TrimSpace(id)
	if id == "" || wkDisabled() {
		return
	}
	a.ensureWorkers()
	st := wkStateFor(a)
	key := "run:" + id
	if wkClaim(st, key) {
		a.wkLaunchScript(id, st, key)
	}
}

// ---------- shared helpers for video / image patches ----------

func (a *App) wkPatchTask(table, id string, patch map[string]any, logColumn string, logMax int, logLine, level string) Row {
	taskStateMu.Lock()
	defer taskStateMu.Unlock()
	return a.wkPatchTaskLocked(table, id, patch, logColumn, logMax, logLine, level)
}

func (a *App) wkPatchTaskLocked(table, id string, patch map[string]any, logColumn string, logMax int, logLine, level string) Row {
	current, ok, err := a.queryRow("SELECT * FROM "+table+" WHERE id = ?", id)
	if err != nil || !ok || current == nil {
		return nil
	}
	curStatus := str(current, "status")
	nextStatus, hasNext := patch["status"].(string)
	if curStatus == "canceled" && (!hasNext || nextStatus != "canceled") {
		return current
	}
	fields := map[string]any{}
	for k, v := range patch {
		fields[k] = v
	}
	fields["updated_at"] = nowISO()
	if logLine != "" {
		fields[logColumn] = wkAppendLog(current, logColumn, logLine, level, logMax)
	}
	return a.wkApplyUpdate(table, id, fields)
}

func (a *App) wkPatchGeneration(id string, patch map[string]any, logLine, level string) Row {
	return a.wkPatchTask("generations", id, patch, "logs_json", 80, logLine, level)
}

func (a *App) wkPatchImage(id string, patch map[string]any, logLine, level string) Row {
	return a.wkPatchTask("image_generations", id, patch, "logs_json", 80, logLine, level)
}

func (a *App) wkPatchRun(id string, patch map[string]any, logLine, level string) Row {
	current, ok, err := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
	if err != nil || !ok || current == nil {
		return nil
	}
	curStatus := str(current, "status")
	nextStatus, hasNext := patch["status"].(string)
	if curStatus == "canceled" && (!hasNext || nextStatus != "canceled") {
		return current
	}
	fields := map[string]any{}
	for k, v := range patch {
		fields[k] = v
	}
	fields["updated_at"] = nowISO()
	if logLine != "" {
		fields["logs_json"] = wkAppendLog(current, "logs_json", logLine, level, 60)
	}
	return a.wkApplyUpdate("script_runs", id, fields)
}

func (a *App) wkClearTransient(st *wkAppState, key string) {
	st.mu.Lock()
	delete(st.transient, key)
	delete(st.transientMsg, key)
	st.mu.Unlock()
}

func (a *App) wkTransientMessage(st *wkAppState, key, fallback string) string {
	st.mu.Lock()
	defer st.mu.Unlock()
	if msg, ok := st.transientMsg[key]; ok && msg != "" {
		return msg
	}
	if fallback == "" {
		return "任务失败"
	}
	return fallback
}

func (a *App) wkForgetPoll(st *wkAppState, key string) {
	st.mu.Lock()
	delete(st.lastPolled, key)
	st.mu.Unlock()
}

func (a *App) recomputeShot(shotID int64) {
	if shotID <= 0 {
		return
	}
	latest, found, err := a.queryRow("SELECT status FROM generations WHERE shot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", shotID)
	if err != nil {
		return
	}
	status := "draft"
	if found && latest != nil {
		switch str(latest, "status") {
		case "succeeded":
			status = "ready"
		case "queued", "submitting", "processing":
			status = "generating"
		case "failed":
			status = "failed"
		}
	}
	now := nowISO()
	_, _ = a.execSQL("UPDATE shots SET status = ?, updated_at = ? WHERE id = ?", status, now, shotID)
	shot, ok, err := a.queryRow("SELECT episode_id FROM shots WHERE id = ?", shotID)
	if err != nil || !ok {
		return
	}
	ep, ok, err := a.queryRow("SELECT project_id FROM episodes WHERE id = ?", rowInt(shot, "episode_id"))
	if err == nil && ok {
		_, _ = a.execSQL("UPDATE projects SET updated_at = ? WHERE id = ?", now, rowInt(ep, "project_id"))
	}
}

// ---------- video generation worker ----------

// refundGenerationCredits returns charged credits to the user once (idempotent).
func (a *App) refundGenerationCredits(genID string) {
	row, ok, err := a.queryRow("SELECT * FROM generations WHERE id = ?", genID)
	if err != nil || !ok || row == nil {
		return
	}
	if rowBool(row, "refunded") || rowInt(row, "credits_charged") <= 0 {
		return
	}
	credits := rowInt(row, "credits_charged")
	uid := rowInt(row, "user_id")
	now := nowISO()
	_ = a.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec("UPDATE generations SET refunded = 1, updated_at = ? WHERE id = ? AND refunded = 0 AND credits_charged > 0", now, genID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil
		}
		if uid > 0 && row["user_id"] != nil {
			if _, err := tx.Exec("UPDATE users SET credits = credits + ?, updated_at = ? WHERE id = ?", credits, now, uid); err != nil {
				return err
			}
		}
		return nil
	})
}

func (a *App) failGeneration(genID, message, logLine string) {
	row, ok, err := a.queryRow("SELECT * FROM generations WHERE id = ?", genID)
	if err != nil || !ok || row == nil {
		return
	}
	status := str(row, "status")
	if status == "succeeded" || status == "canceled" {
		return
	}
	st := wkStateFor(a)
	friendly := a.wkTransientMessage(st, "gen:"+genID, defaultStr(message, "生成失败"))
	now := nowISO()
	elapsed := wkElapsedMs(str(row, "started_at"), str(row, "created_at"))
	if logLine == "" {
		logLine = "任务失败：" + friendly
	}
	a.wkPatchGeneration(genID, map[string]any{
		"status": "failed", "progress": 100, "stage": "生成失败",
		"error_message": truncateRunes(friendly, 1200), "completed_at": now, "elapsed_ms": elapsed,
	}, logLine, "error")
	a.refundGenerationCredits(genID)
	a.recomputeShot(rowInt(row, "shot_id"))
	a.wkClearTransient(st, "gen:"+genID)
	a.wkForgetPoll(st, "gen:"+genID)
}

func (a *App) runGenerationTask(ctx context.Context, id string) {
	row, ok, err := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if err != nil || !ok || row == nil {
		return
	}
	status := str(row, "status")
	if status != "queued" && status != "submitting" && status != "processing" {
		return
	}
	channelID := rowInt(row, "channel_id")
	channel, hasCh, err := a.queryRow("SELECT * FROM channels WHERE id = ?", channelID)
	if err != nil || !hasCh || channel == nil {
		a.failGeneration(id, "原 API 渠道已被删除，请重新选择渠道后重试", "")
		return
	}
	if wkIsTimedOut(str(row, "started_at"), channel) {
		a.failGeneration(id, "生成任务超过渠道超时时间", "")
		return
	}
	if str(channel, "provider") == "demo" {
		a.runDemoGeneration(ctx, row, channel)
		return
	}
	apiKey := a.decryptSecret(str(channel, "api_key_enc"))
	if apiKey == "" {
		a.failGeneration(id, "该 API 渠道尚未配置 API Key，请前往管理后台完善渠道配置", "")
		return
	}
	if strings.TrimSpace(str(row, "provider_task_id")) == "" {
		a.startRealGeneration(ctx, row, channel, apiKey)
		return
	}
	a.pollRealGeneration(ctx, row, channel, apiKey)
}

func wkFindModel(channel Row, key, id, name string) map[string]any {
	models, _ := jsonValue(str(channel, "models_json"), []any{}).([]any)
	var byID map[string]any
	for _, item := range models {
		m := provMap(item)
		if m == nil {
			continue
		}
		if key != "" && provText(m["key"]) == key {
			return m
		}
		if byID == nil && id != "" && provText(m["id"]) == id {
			byID = m
		}
	}
	if byID != nil {
		return byID
	}
	return map[string]any{"key": key, "id": id, "name": name}
}

func (a *App) startRealGeneration(ctx context.Context, gen Row, channel Row, apiKey string) {
	id := str(gen, "id")
	model := wkFindModel(channel, str(gen, "model_key"), str(gen, "model_id"), str(gen, "model_name"))
	startedAt := str(gen, "started_at")
	if startedAt == "" {
		startedAt = nowISO()
	}
	patch := map[string]any{"status": "submitting", "stage": "正在提交到 API 渠道", "progress": 6, "started_at": startedAt}
	if updated := a.wkPatchGeneration(id, patch, "开始提交任务", "info"); updated == nil || str(updated, "status") == "canceled" {
		return
	}
	options := map[string]any{"generateAudio": true}
	if existing := provMap(jsonValue(str(gen, "options_json"), map[string]any{})); existing != nil {
		for k, v := range existing {
			options[k] = v
		}
	}
	payload := map[string]any{
		"mode": str(gen, "mode"), "prompt": str(gen, "prompt"), "negativePrompt": str(gen, "negative_prompt"),
		"duration": rowInt(gen, "duration"), "resolution": str(gen, "resolution"), "ratio": str(gen, "ratio"),
		"references": jsonValue(str(gen, "references_json"), []any{}), "voice": str(gen, "voice"),
		"options": options, "__generationId": id,
	}
	submitted, err := provSubmitVideo(ctx, a, channel, apiKey, model, payload)
	if err != nil {
		a.failGeneration(id, err.Error(), "提交失败："+err.Error())
		return
	}
	progress := 16
	stage := "已提交，等待模型生成"
	if submitted.Status == "queued" {
		progress = 10
		stage = "渠道排队中"
	}
	logLine := submitted.Log
	if logLine == "" {
		logLine = "渠道任务已创建：" + submitted.ProviderTaskID
	}
	updated := a.wkPatchGeneration(id, map[string]any{
		"status": "processing", "provider_task_id": submitted.ProviderTaskID, "progress": progress, "stage": stage, "started_at": startedAt,
	}, logLine, "info")
	if updated != nil && str(updated, "status") != "canceled" {
		st := wkStateFor(a)
		a.wkClearTransient(st, "gen:"+id)
		st.mu.Lock()
		st.lastPolled["gen:"+id] = time.Now()
		st.mu.Unlock()
	}
}

func (a *App) pollRealGeneration(ctx context.Context, gen Row, channel Row, apiKey string) {
	id := str(gen, "id")
	st := wkStateFor(a)
	taskID := str(gen, "provider_task_id")
	result, err := provPollVideo(ctx, a, channel, apiKey, taskID, str(gen, "model_id"))
	if err != nil {
		var pe *ProviderError
		if errors.As(err, &pe) && pe.Retryable {
			st.mu.Lock()
			st.transient["gen:"+id]++
			count := st.transient["gen:"+id]
			st.transientMsg["gen:"+id] = pe.Message
			st.mu.Unlock()
			if count >= 5 {
				a.failGeneration(id, pe.Message, fmt.Sprintf("连续 %d 次查询失败：%s", count, pe.Message))
				a.wkClearTransient(st, "gen:"+id)
			} else if count == 1 || count == 3 {
				a.wkPatchGeneration(id, map[string]any{}, fmt.Sprintf("查询状态暂时失败（第 %d/5 次）：%s", count, pe.Message), "warn")
			}
			return
		}
		msg := err.Error()
		a.failGeneration(id, msg, "查询任务失败："+msg)
		return
	}
	current, ok, qerr := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if qerr != nil || !ok || current == nil || str(current, "status") == "canceled" {
		return
	}
	a.wkClearTransient(st, "gen:"+id)
	if result.Status == "succeeded" {
		logLine := result.Log
		if logLine == "" {
			logLine = "渠道返回成功，开始下载成片"
		}
		a.wkPatchGeneration(id, map[string]any{"progress": 95, "stage": "生成完成，正在转存成片"}, logLine, "info")
		if err := a.finalizeDownloaded(ctx, current, channel, apiKey, result); err != nil {
			msg := err.Error()
			a.failGeneration(id, msg, "成片转存失败："+msg)
		}
		return
	}
	if result.Status == "failed" {
		msg := result.Error
		if msg == "" {
			msg = "渠道返回生成失败"
		}
		a.failGeneration(id, msg, result.Log)
		return
	}
	progress := int(rowInt(gen, "progress"))
	if result.Progress > 0 {
		progress = result.Progress
	}
	if progress < 4 {
		progress = 4
	}
	if progress > 94 {
		progress = 94
	}
	stage := result.Stage
	if stage == "" {
		if result.Status == "queued" {
			stage = "渠道排队中"
		} else {
			stage = "模型生成中"
		}
	}
	nextStatus := result.Status
	if nextStatus == "" {
		nextStatus = "processing"
	}
	if str(gen, "progress") != fmt.Sprintf("%d", progress) || str(gen, "stage") != stage || str(gen, "status") != nextStatus {
		a.wkPatchGeneration(id, map[string]any{"status": nextStatus, "progress": progress, "stage": stage}, "", "info")
	}
}

func (a *App) finalizeDownloaded(ctx context.Context, gen Row, channel Row, apiKey string, result provVideoPoll) error {
	id := str(gen, "id")
	if err := os.MkdirAll(a.storagePath("outputs"), 0o755); err != nil {
		return err
	}
	relative := "outputs/" + id + ".mp4"
	outputPath := a.storagePath("outputs", id+".mp4")
	target := strings.TrimSpace(result.VideoURL)
	if target == "" {
		if str(channel, "provider") == "openai_video" {
			target = provOpenAIRoot(str(channel, "base_url")) + "/videos/" + url.PathEscape(str(gen, "provider_task_id")) + "/content"
		} else {
			return errors.New("该渠道未提供独立的成片下载接口")
		}
	}
	dataLen, err := provDownloadToFile(ctx, a, channel, apiKey, target, outputPath)
	if err != nil {
		return err
	}
	if dataLen == 0 {
		_ = os.Remove(outputPath)
		return errors.New("渠道返回的成片内容为空")
	}
	if dataLen < 1024 {
		_ = os.Remove(outputPath)
		return errors.New("下载到的成片文件异常（过小）")
	}
	cleanup := func() {
		_ = os.Remove(outputPath)
		_ = os.Remove(a.storagePath("thumbs", id+".jpg"))
	}
	if wkIsTimedOut(str(gen, "started_at"), channel) {
		cleanup()
		return errors.New("生成任务超过渠道超时时间")
	}
	cur, ok, qerr := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if qerr != nil || !ok || cur == nil || str(cur, "status") == "canceled" {
		cleanup()
		return errors.New("任务已取消")
	}
	thumbRelative := "thumbs/" + id + ".jpg"
	thumbPath := a.storagePath("thumbs", id+".jpg")
	thumb := provRenderDemoPoster(id, str(gen, "prompt"), 360, 640)
	if werr := provWriteJPEGThumb(thumb, thumbPath, 640); werr != nil {
		cleanup()
		return werr
	}
	cur, ok, qerr = a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if qerr != nil || !ok || cur == nil || str(cur, "status") == "canceled" {
		cleanup()
		return nil
	}
	elapsed := wkElapsedMs(str(gen, "started_at"), str(gen, "created_at"))
	patch := map[string]any{
		"status": "succeeded", "progress": 100, "stage": "生成完成",
		"video_url": "/media/" + relative, "local_video_path": relative, "thumb_url": "/media/" + thumbRelative,
		"elapsed_ms": elapsed, "completed_at": nowISO(), "error_message": "",
	}
	if result.HasActual && result.ActualCost != nil {
		patch["actual_cost"] = *result.ActualCost
	} else {
		patch["actual_cost"] = nil
	}
	updated := a.wkPatchGeneration(id, patch, fmt.Sprintf("成片已转存到本地（%.2f MB）", float64(dataLen)/1024/1024), "info")
	if updated != nil && str(updated, "status") == "canceled" {
		cleanup()
		return nil
	}
	a.recomputeShot(rowInt(gen, "shot_id"))
	st := wkStateFor(a)
	a.wkClearTransient(st, "gen:"+id)
	a.wkForgetPoll(st, "gen:"+id)
	return nil
}

func (a *App) runDemoGeneration(ctx context.Context, gen Row, channel Row) {
	id := str(gen, "id")
	st := wkStateFor(a)
	if ctx.Err() != nil {
		return
	}
	startedAt := str(gen, "started_at")
	if startedAt == "" {
		startedAt = nowISO()
	}
	updated := a.wkPatchGeneration(id, map[string]any{
		"status": "processing", "progress": 18, "stage": "演示通道正在准备画面", "started_at": startedAt,
	}, "本地演示通道开始合成（不调用外部 AI 模型）", "info")
	if updated == nil || str(updated, "status") == "canceled" {
		return
	}
	outputPath := a.storagePath("outputs", id+".mp4")
	thumbPath := a.storagePath("thumbs", id+".jpg")
	cleanup := func() {
		_ = os.Remove(outputPath)
		_ = os.Remove(thumbPath)
	}
	sleepCtx := func(d time.Duration) bool {
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return false
		case <-timer.C:
			return true
		}
	}
	steps := []struct {
		wait     time.Duration
		progress int
		stage    string
	}{
		{90 * time.Millisecond, 46, "演示通道正在合成画面"},
		{90 * time.Millisecond, 72, "正在编码动态样片"},
		{70 * time.Millisecond, 90, "正在写入成片与封面"},
	}
	for _, step := range steps {
		if !sleepCtx(step.wait) {
			cleanup()
			a.wkEnsureDemoCanceled("generations", id, "gen:"+id, "本地演示渲染已取消")
			return
		}
		cur, ok, qerr := a.queryRow("SELECT status FROM generations WHERE id = ?", id)
		if qerr != nil || !ok || str(cur, "status") == "canceled" {
			cleanup()
			return
		}
		if upd := a.wkPatchGeneration(id, map[string]any{"status": "processing", "progress": step.progress, "stage": step.stage}, "", "info"); upd == nil || str(upd, "status") == "canceled" {
			cleanup()
			return
		}
	}
	if err := os.MkdirAll(a.storagePath("outputs"), 0o755); err != nil {
		a.failGeneration(id, "本地演示渲染失败："+err.Error(), "")
		return
	}
	if err := os.WriteFile(outputPath, provPlaceholderMP4(), 0o644); err != nil {
		a.failGeneration(id, "本地演示渲染失败："+err.Error(), "")
		return
	}
	ratio := str(gen, "ratio")
	tw, th := 360, 640
	switch ratio {
	case "16:9":
		tw, th = 640, 360
	case "1:1":
		tw, th = 480, 480
	case "4:3":
		tw, th = 640, 480
	case "3:4":
		tw, th = 480, 640
	case "21:9":
		tw, th = 720, 308
	case "自适应", "adaptive", "auto":
		if pid := rowInt(gen, "project_id"); pid > 0 {
			if project, found, _ := a.queryRow("SELECT aspect_ratio FROM projects WHERE id = ?", pid); found && project != nil {
				switch str(project, "aspect_ratio") {
				case "16:9":
					tw, th = 640, 360
				case "1:1":
					tw, th = 480, 480
				}
			}
		}
	}
	thumb := provRenderDemoPoster(id, str(gen, "prompt"), tw, th)
	if err := provWriteJPEGThumb(thumb, thumbPath, 640); err != nil {
		cleanup()
		a.failGeneration(id, "本地演示渲染失败："+err.Error(), "")
		return
	}
	if ctx.Err() != nil {
		cleanup()
		a.wkEnsureDemoCanceled("generations", id, "gen:"+id, "本地演示渲染已取消")
		return
	}
	current, ok, qerr := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if qerr != nil || !ok || current == nil || str(current, "status") == "canceled" {
		cleanup()
		return
	}
	elapsed := wkElapsedMs(str(current, "started_at"), str(current, "created_at"))
	patch := map[string]any{
		"status": "succeeded", "progress": 100, "stage": "生成完成",
		"video_url": "/media/outputs/" + id + ".mp4", "local_video_path": "outputs/" + id + ".mp4",
		"thumb_url": "/media/thumbs/" + id + ".jpg", "actual_cost": 0, "elapsed_ms": elapsed,
		"completed_at": nowISO(), "error_message": "",
	}
	final := a.wkPatchGeneration(id, patch, "本地动态样片合成完成（96×170，1.0 秒）", "info")
	if final == nil || str(final, "status") == "canceled" {
		cleanup()
		if final != nil && str(final, "status") == "canceled" {
			a.recomputeShot(rowInt(gen, "shot_id"))
		}
		return
	}
	a.recomputeShot(rowInt(gen, "shot_id"))
	a.wkClearTransient(st, "gen:"+id)
	a.wkForgetPoll(st, "gen:"+id)
}

// wkEnsureDemoCanceled finalizes a canceled demo task (idempotent).
func (a *App) wkEnsureDemoCanceled(table, id, key, logLine string) {
	if table == "generations" {
		row, ok, _ := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
		if !ok || row == nil {
			return
		}
		if str(row, "status") != "canceled" {
			a.wkPatchGeneration(id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, logLine, "warn")
			a.refundGenerationCredits(id)
			a.recomputeShot(rowInt(row, "shot_id"))
		}
		return
	}
	row, ok, _ := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if !ok || row == nil {
		return
	}
	if str(row, "status") != "canceled" {
		a.wkPatchImage(id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, logLine, "warn")
		a.refundImageCredits(id)
	}
}

// cancelGeneration cancels a queued task or an in-flight local demo render and refunds credits.
func (a *App) cancelGeneration(id string) {
	taskStateMu.Lock()
	defer taskStateMu.Unlock()
	row, ok, err := a.queryRow("SELECT * FROM generations WHERE id = ?", id)
	if err != nil || !ok || row == nil {
		return
	}
	status := str(row, "status")
	if status == "queued" {
		a.wkPatchTaskLocked("generations", id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, "logs_json", 80, "任务在排队阶段被取消", "warn")
		a.refundGenerationCredits(id)
		a.recomputeShot(rowInt(row, "shot_id"))
		return
	}
	if str(row, "provider") == "demo" && (status == "processing" || status == "submitting") {
		wkCancel(a, "gen:"+id)
		a.wkPatchTaskLocked("generations", id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, "logs_json", 80, "本地演示渲染已取消", "warn")
		a.refundGenerationCredits(id)
		a.recomputeShot(rowInt(row, "shot_id"))
	}
}

// ---------- image generation worker ----------

func (a *App) refundImageCredits(id string) {
	row, ok, err := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if err != nil || !ok || row == nil {
		return
	}
	if rowBool(row, "refunded") || rowInt(row, "credits_charged") <= 0 {
		return
	}
	credits := rowInt(row, "credits_charged")
	uid := rowInt(row, "user_id")
	now := nowISO()
	_ = a.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec("UPDATE image_generations SET refunded = 1, updated_at = ? WHERE id = ? AND refunded = 0 AND credits_charged > 0", now, id)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil
		}
		if uid > 0 && row["user_id"] != nil {
			if _, err := tx.Exec("UPDATE users SET credits = credits + ?, updated_at = ? WHERE id = ?", credits, now, uid); err != nil {
				return err
			}
		}
		return nil
	})
}

func (a *App) failImage(id, message, logLine string) {
	row, ok, err := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if err != nil || !ok || row == nil {
		return
	}
	status := str(row, "status")
	if status == "succeeded" || status == "canceled" {
		return
	}
	st := wkStateFor(a)
	friendly := a.wkTransientMessage(st, "img:"+id, defaultStr(message, "图片生成失败"))
	msg := truncateRunes(friendly, 1200)
	if logLine == "" {
		logLine = "任务失败：" + msg
	}
	a.wkPatchImage(id, map[string]any{
		"status": "failed", "progress": 100, "stage": "生成失败", "error_message": msg,
		"completed_at": nowISO(), "elapsed_ms": wkElapsedMs(str(row, "started_at"), str(row, "created_at")),
	}, logLine, "error")
	a.refundImageCredits(id)
	a.wkClearTransient(st, "img:"+id)
	a.wkForgetPoll(st, "img:"+id)
}

func (a *App) runImageTask(ctx context.Context, id string) {
	row, ok, err := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if err != nil || !ok || row == nil {
		return
	}
	status := str(row, "status")
	if status != "queued" && status != "submitting" && status != "processing" {
		return
	}
	channel, hasCh, err := a.queryRow("SELECT * FROM channels WHERE id = ?", rowInt(row, "channel_id"))
	if err != nil || !hasCh || channel == nil {
		a.failImage(id, "原 API 渠道已被删除，请重新选择渠道后重试", "")
		return
	}
	if wkIsTimedOut(str(row, "started_at"), channel) {
		a.failImage(id, "图片生成任务超过渠道超时时间", "")
		return
	}
	if str(channel, "provider") == "demo" {
		a.runDemoImage(ctx, row)
		return
	}
	apiKey := a.decryptSecret(str(channel, "api_key_enc"))
	if apiKey == "" {
		a.failImage(id, "该 API 渠道尚未配置 API Key，请前往管理后台完善渠道配置", "")
		return
	}
	if strings.TrimSpace(str(row, "provider_task_id")) == "" {
		a.startExternalImage(ctx, row, channel, apiKey)
		return
	}
	a.pollExternalImage(ctx, row, channel, apiKey)
}

func (a *App) runDemoImage(ctx context.Context, gen Row) {
	id := str(gen, "id")
	st := wkStateFor(a)
	if ctx.Err() != nil {
		return
	}
	startedAt := str(gen, "started_at")
	if startedAt == "" {
		startedAt = nowISO()
	}
	updated := a.wkPatchImage(id, map[string]any{
		"status": "processing", "progress": 35, "stage": "本地演示正在排版海报样片", "started_at": startedAt,
	}, "本地演示图片通道开始合成（不调用 AI 模型）", "info")
	if updated == nil || str(updated, "status") == "canceled" {
		return
	}
	relative := "outputs/" + id + ".png"
	outputPath := a.storagePath("outputs", id+".png")
	thumbRelative := "thumbs/img_" + id + ".jpg"
	thumbPath := a.storagePath("thumbs", "img_"+id+".jpg")
	cleanup := func() {
		_ = os.Remove(outputPath)
		_ = os.Remove(thumbPath)
	}
	timer := time.NewTimer(80 * time.Millisecond)
	select {
	case <-ctx.Done():
		timer.Stop()
		a.wkEnsureDemoCanceled("image_generations", id, "img:"+id, "本地演示图片已取消")
		return
	case <-timer.C:
	}
	width, height := provDemoDimensions(str(gen, "resolution"), str(gen, "ratio"))
	img := provRenderDemoPoster(id, str(gen, "prompt"), width, height)
	pngBytes, err := provEncodePNG(img)
	if err != nil {
		a.failImage(id, "本地演示图片合成失败："+err.Error(), "")
		return
	}
	if err := os.MkdirAll(a.storagePath("outputs"), 0o755); err != nil {
		a.failImage(id, "本地演示图片合成失败："+err.Error(), "")
		return
	}
	if err := os.WriteFile(outputPath, pngBytes, 0o644); err != nil {
		a.failImage(id, "本地演示图片合成失败："+err.Error(), "")
		return
	}
	if err := provWriteJPEGThumb(img, thumbPath, 720); err != nil {
		cleanup()
		a.failImage(id, "本地演示图片合成失败："+err.Error(), "")
		return
	}
	if ctx.Err() != nil {
		cleanup()
		a.wkEnsureDemoCanceled("image_generations", id, "img:"+id, "本地演示图片已取消")
		return
	}
	current, ok, qerr := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if qerr != nil || !ok || current == nil || str(current, "status") == "canceled" {
		cleanup()
		return
	}
	elapsed := wkElapsedMs(str(current, "started_at"), str(current, "created_at"))
	if elapsed < 120 {
		elapsed = 120
	}
	patch := map[string]any{
		"status": "succeeded", "progress": 100, "stage": "生成完成",
		"image_url": "/media/" + relative, "local_image_path": relative, "thumb_url": "/media/" + thumbRelative,
		"width": width, "height": height, "actual_cost": 0,
		"completed_at": nowISO(), "elapsed_ms": elapsed, "error_message": "",
	}
	final := a.wkPatchImage(id, patch, fmt.Sprintf("本地海报样片合成完成（%d×%d，PNG）", width, height), "info")
	if final == nil || str(final, "status") == "canceled" {
		cleanup()
		return
	}
	a.wkClearTransient(st, "img:"+id)
	a.wkForgetPoll(st, "img:"+id)
}

func (a *App) startExternalImage(ctx context.Context, gen Row, channel Row, apiKey string) {
	id := str(gen, "id")
	model := wkFindModel(channel, str(gen, "model_key"), str(gen, "model_id"), str(gen, "model_name"))
	startedAt := str(gen, "started_at")
	if startedAt == "" {
		startedAt = nowISO()
	}
	updated := a.wkPatchImage(id, map[string]any{
		"status": "submitting", "progress": 6, "stage": "正在提交图片任务", "started_at": startedAt,
	}, "开始提交图片生成任务", "info")
	if updated == nil || str(updated, "status") == "canceled" {
		return
	}
	transparent := rowBool(gen, "transparent")
	payload := map[string]any{
		"prompt": str(gen, "prompt"), "resolution": str(gen, "resolution"), "ratio": str(gen, "ratio"),
		"outputFormat": str(gen, "output_format"), "quality": str(gen, "quality"), "transparent": transparent,
		"references": jsonValue(str(gen, "references_json"), []any{}), "__generationId": id,
	}
	taskID, logLine, err := provSubmitImage(ctx, a, channel, apiKey, model, payload)
	if err != nil {
		msg := err.Error()
		a.failImage(id, msg, "提交失败："+msg)
		return
	}
	if logLine == "" {
		logLine = "图片任务已创建：" + taskID
	}
	res := a.wkPatchImage(id, map[string]any{
		"status": "processing", "provider_task_id": taskID, "progress": 14, "stage": "已提交，等待图片模型", "started_at": startedAt,
	}, logLine, "info")
	if res != nil && str(res, "status") != "canceled" {
		st := wkStateFor(a)
		a.wkClearTransient(st, "img:"+id)
		st.mu.Lock()
		st.lastPolled["img:"+id] = time.Now()
		st.mu.Unlock()
	}
}

func (a *App) pollExternalImage(ctx context.Context, gen Row, channel Row, apiKey string) {
	id := str(gen, "id")
	st := wkStateFor(a)
	result, err := provPollImage(ctx, a, channel, apiKey, str(gen, "provider_task_id"))
	if err != nil {
		var pe *ProviderError
		if errors.As(err, &pe) && pe.Retryable {
			st.mu.Lock()
			st.transient["img:"+id]++
			count := st.transient["img:"+id]
			st.transientMsg["img:"+id] = pe.Message
			st.mu.Unlock()
			if count >= 5 {
				a.failImage(id, pe.Message, fmt.Sprintf("连续 %d 次查询失败：%s", count, pe.Message))
				a.wkClearTransient(st, "img:"+id)
			} else if count == 1 || count == 3 {
				a.wkPatchImage(id, map[string]any{}, fmt.Sprintf("查询状态暂时失败（第 %d/5 次）：%s", count, pe.Message), "warn")
			}
			return
		}
		msg := err.Error()
		a.failImage(id, msg, "查询失败："+msg)
		return
	}
	current, ok, qerr := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if qerr != nil || !ok || current == nil || str(current, "status") == "canceled" {
		return
	}
	a.wkClearTransient(st, "img:"+id)
	if result.Status == "succeeded" {
		logLine := result.Log
		if logLine == "" {
			logLine = "渠道返回成功，开始下载图片"
		}
		a.wkPatchImage(id, map[string]any{"progress": 94, "stage": "生成完成，正在保存图片"}, logLine, "info")
		if err := a.finalizeImage(ctx, current, channel, apiKey, result); err != nil {
			msg := err.Error()
			a.failImage(id, msg, "图片转存失败："+msg)
		}
		return
	}
	if result.Status == "failed" {
		msg := result.Error
		if msg == "" {
			msg = "图片渠道返回失败"
		}
		a.failImage(id, msg, result.Log)
		return
	}
	if wkIsTimedOut(str(gen, "started_at"), channel) {
		a.failImage(id, "图片生成任务超过渠道超时时间", "")
		return
	}
	progress := int(rowInt(gen, "progress"))
	if result.Progress > 0 {
		progress = result.Progress
	}
	if progress < 4 {
		progress = 4
	}
	if progress > 94 {
		progress = 94
	}
	stage := result.Stage
	if stage == "" {
		if result.Status == "queued" {
			stage = "渠道排队中"
		} else {
			stage = "图片生成中"
		}
	}
	nextStatus := result.Status
	if nextStatus == "" {
		nextStatus = "processing"
	}
	if str(gen, "progress") != fmt.Sprintf("%d", progress) || str(gen, "stage") != stage || str(gen, "status") != nextStatus {
		logLine := ""
		if result.Status == "queued" && str(gen, "status") != "queued" {
			logLine = "渠道正在排队"
		}
		a.wkPatchImage(id, map[string]any{"status": nextStatus, "progress": progress, "stage": stage}, logLine, "info")
	}
}

func (a *App) finalizeImage(ctx context.Context, gen Row, channel Row, apiKey string, result provImagePoll) error {
	id := str(gen, "id")
	if strings.TrimSpace(result.ImageURL) == "" {
		return errors.New("渠道返回成功但未包含图片地址")
	}
	data, contentType, err := provDownloadRemote(ctx, a, channel, apiKey, result.ImageURL)
	if err != nil {
		return err
	}
	cur, ok, qerr := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if qerr != nil || !ok || cur == nil || str(cur, "status") == "canceled" {
		return nil
	}
	if len(data) < 64 {
		return errors.New("渠道返回的图片内容为空")
	}
	ct := strings.ToLower(contentType)
	if strings.Contains(ct, "svg") || strings.Contains(ct, "html") || strings.Contains(ct, "xml") {
		return errors.New("渠道返回了不支持的图片格式")
	}
	format, formatExt, _ := mediaDetectImageFormat(data)
	switch format {
	case "png", "jpeg", "gif", "webp":
	default:
		// Unrecognized or SVG/AVIF payloads are not renderable by the studio.
		return errors.New("渠道返回了不支持或已损坏的图片格式")
	}
	ext := strings.TrimPrefix(formatExt, ".")
	if err := os.MkdirAll(a.storagePath("outputs", "images"), 0o755); err != nil {
		return err
	}
	relative := "outputs/images/" + id + "." + ext
	outputPath := a.storagePath("outputs", "images", id+"."+ext)
	if err := wkWriteFileAtomic(outputPath, data, 0o644); err != nil {
		return err
	}
	var width, height any
	if cfg, _, cfgErr := image.DecodeConfig(bytes.NewReader(data)); cfgErr == nil {
		if mediaImageConfigValid(cfg.Width, cfg.Height) {
			width, height = cfg.Width, cfg.Height
		}
	}
	thumbRelative := "thumbs/img_" + id + ".jpg"
	thumbPath := a.storagePath("thumbs", "img_"+id+".jpg")
	if width != nil {
		if img, _, decErr := image.Decode(bytes.NewReader(data)); decErr == nil {
			_ = provWriteJPEGThumb(img, thumbPath, 720)
		}
	}
	thumbURL := "/media/" + relative
	if info, statErr := os.Stat(thumbPath); statErr == nil && info.Size() > 0 {
		thumbURL = "/media/" + thumbRelative
	}
	verified, vok, verr := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if verr != nil || !vok || verified == nil || str(verified, "status") == "canceled" {
		_ = os.Remove(outputPath)
		_ = os.Remove(thumbPath)
		return nil
	}
	elapsed := wkElapsedMs(str(gen, "started_at"), str(gen, "created_at"))
	patch := map[string]any{
		"status": "succeeded", "progress": 100, "stage": "生成完成",
		"image_url": "/media/" + relative, "local_image_path": relative, "thumb_url": thumbURL,
		"width": width, "height": height, "completed_at": nowISO(), "elapsed_ms": elapsed, "error_message": "",
	}
	if result.HasActual && result.ActualCost != nil {
		patch["actual_cost"] = *result.ActualCost
	} else {
		patch["actual_cost"] = nil
	}
	logLine := fmt.Sprintf("图片已转存到本地（%.2f MB）", float64(len(data))/1024/1024)
	if width != nil {
		logLine = fmt.Sprintf("图片已转存到本地（%.2f MB，%v×%v）", float64(len(data))/1024/1024, width, height)
	}
	updated := a.wkPatchImage(id, patch, logLine, "info")
	if updated != nil && str(updated, "status") == "canceled" {
		_ = os.Remove(outputPath)
		_ = os.Remove(thumbPath)
	}
	return nil
}

// wkWriteFileAtomic writes data to a sibling temp file, syncs it, and renames
// it into place so readers never observe a partially written media file.
func wkWriteFileAtomic(dest string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(dest), ".media-*.part")
	if err != nil {
		return err
	}
	name := tmp.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(name)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(name, dest); err != nil {
		return err
	}
	committed = true
	return nil
}

// cancelImageGeneration cancels a queued image task or an in-flight demo poster and refunds credits.
func (a *App) cancelImageGeneration(id string) {
	taskStateMu.Lock()
	defer taskStateMu.Unlock()
	row, ok, err := a.queryRow("SELECT * FROM image_generations WHERE id = ?", id)
	if err != nil || !ok || row == nil {
		return
	}
	status := str(row, "status")
	if status == "queued" {
		a.wkPatchTaskLocked("image_generations", id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, "logs_json", 80, "任务在排队阶段被取消", "warn")
		a.refundImageCredits(id)
		a.wkForgetPoll(wkStateFor(a), "img:"+id)
		return
	}
	if str(row, "provider") == "demo" && (status == "processing" || status == "submitting") {
		wkCancel(a, "img:"+id)
		a.wkPatchTaskLocked("image_generations", id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, "logs_json", 80, "本地演示图片已取消", "warn")
		a.refundImageCredits(id)
		a.wkForgetPoll(wkStateFor(a), "img:"+id)
	}
}

// ---------- script run (LLM) worker ----------

func (a *App) failRun(id, message, logLine string) {
	row, ok, err := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
	if err != nil || !ok || row == nil || str(row, "status") == "canceled" {
		return
	}
	msg := defaultStr(message, "大语言模型调用失败")
	if logLine == "" {
		logLine = "任务失败：" + truncateRunes(msg, 500)
	}
	a.wkPatchRun(id, map[string]any{
		"status": "failed", "stage": "生成失败", "error_message": truncateRunes(msg, 2000),
		"completed_at": nowISO(), "elapsed_ms": wkElapsedMs(str(row, "started_at"), str(row, "created_at")),
	}, logLine, "error")
}

func wkStripOuterFence(text string) string {
	trimmed := strings.TrimSpace(text)
	if strings.HasPrefix(trimmed, "```") && strings.HasSuffix(trimmed, "```") {
		if idx := strings.IndexByte(trimmed, '\n'); idx > 0 {
			inner := trimmed[idx+1:]
			inner = strings.TrimSuffix(inner, "```")
			return strings.TrimSpace(inner)
		}
	}
	return trimmed
}

func (a *App) runScriptTask(ctx context.Context, id string) {
	row, ok, err := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
	if err != nil || !ok || row == nil || str(row, "status") != "queued" {
		return
	}
	project, hasProject, perr := a.queryRow("SELECT * FROM projects WHERE id = ?", rowInt(row, "project_id"))
	if perr != nil || !hasProject || project == nil {
		a.failRun(id, "所属短剧项目已不存在", "")
		return
	}
	var channel Row
	if cid := rowInt(row, "llm_channel_id"); cid > 0 && row["llm_channel_id"] != nil {
		if ch, found, _ := a.queryRow("SELECT * FROM llm_channels WHERE id = ?", cid); found {
			channel = ch
		}
	}
	if channel == nil {
		if ch, found, _ := a.queryRow("SELECT * FROM llm_channels WHERE enabled = 1 ORDER BY is_default DESC, id ASC LIMIT 1"); found {
			channel = ch
		}
	}
	if channel == nil || !rowBool(channel, "enabled") {
		a.failRun(id, "没有可用的大语言 API 渠道，请联系管理员在后台配置并启用", "")
		return
	}
	apiKey := a.decryptSecret(str(channel, "api_key_enc"))
	if apiKey == "" {
		a.failRun(id, "大语言渠道尚未配置 API Key，请联系管理员", "")
		return
	}
	model := str(row, "llm_model")
	if model == "" {
		model = str(channel, "default_model")
	}
	if model == "" {
		if models, okModels := jsonValue(str(channel, "models_json"), []any{}).([]any); okModels && len(models) > 0 {
			if first := provMap(models[0]); first != nil {
				model = provText(first["id"])
			}
		}
	}
	if model == "" {
		a.failRun(id, "大语言渠道没有配置模型 ID，请联系管理员", "")
		return
	}
	skill, hasSkill, serr := a.queryRow("SELECT * FROM skills WHERE key = ?", str(row, "skill_key"))
	if serr != nil || !hasSkill || skill == nil {
		a.failRun(id, "未知技能", "")
		return
	}
	started := nowISO()
	channelID := rowInt(channel, "id")
	updated := a.wkPatchRun(id, map[string]any{
		"status": "processing", "stage": "正在加载技能规范与剧本", "started_at": started,
		"llm_channel_id": channelID, "llm_model": model, "error_message": "",
	}, fmt.Sprintf("开始执行「%s」，模型 %s", str(skill, "name"), model), "info")
	if updated == nil || str(updated, "status") == "canceled" {
		return
	}
	script := str(row, "script_snapshot")
	if strings.TrimSpace(script) == "" {
		script = str(project, "script_text")
	}
	options := provMap(jsonValue(str(row, "options_json"), map[string]any{}))
	if options == nil {
		options = map[string]any{}
	}
	system, user := wkBuildSkillPrompt(project, skill, script, str(row, "instruction"), options)
	a.wkPatchRun(id, map[string]any{"stage": "大语言模型正在生成提示词"}, fmt.Sprintf("已组装技能规范（%d 字符）与剧本，等待模型返回", utf8.RuneCountInString(system)), "info")
	maxTokens := int(rowInt(channel, "max_tokens"))
	if maxTokens <= 0 {
		maxTokens = 32000
	}
	temperature := rowFloat(channel, "temperature")
	timeoutSec := rowInt(channel, "timeout_seconds")
	if timeoutSec <= 0 {
		timeoutSec = 600
	}
	result, callErr := provCallLlm(ctx, a, channel, apiKey, model, system, user, maxTokens, temperature, time.Duration(timeoutSec)*time.Second)
	if callErr != nil {
		var le *provLlmError
		canceled := ctx.Err() != nil || (errors.As(callErr, &le) && le.Canceled)
		if canceled {
			cur, okCur, _ := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
			if okCur && cur != nil && str(cur, "status") != "canceled" {
				a.wkPatchRun(id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, "任务已取消", "warn")
			}
		} else {
			msg := callErr.Error()
			a.failRun(id, msg, "模型调用失败："+msg)
		}
		return
	}
	cur, okCur, qerr := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
	if qerr != nil || !okCur || cur == nil || str(cur, "status") == "canceled" {
		return
	}
	output := wkStripOuterFence(result.Text)
	if utf8.RuneCountInString(output) < 8 {
		a.failRun(id, "模型返回了空内容，请检查模型 ID 或稍后重试", "模型返回内容为空")
		return
	}
	finish := result.FinishReason
	truncated := regexp.MustCompile(`(?i)length|max_output|max_tokens|incomplete`).MatchString(finish)
	stage := "生成完成"
	if truncated {
		stage = "已生成（达到输出长度上限）"
	}
	if finish == "" {
		finish = "stop"
	}
	patch := map[string]any{
		"status": "succeeded", "stage": stage, "output": output, "finish_reason": finish,
		"prompt_tokens": result.PromptTokens, "completion_tokens": result.CompletionTokens,
		"elapsed_ms": wkElapsedMs(started, str(row, "created_at")), "completed_at": nowISO(), "error_message": "",
	}
	logLine := fmt.Sprintf("生成完成：输出 %d 字符", utf8.RuneCountInString(output))
	if result.CompletionTokens != nil {
		logLine += fmt.Sprintf("，输出 %d tokens", *result.CompletionTokens)
	}
	if truncated {
		logLine += "（输出达到长度上限，可能未完全写完）"
	}
	level := "info"
	if truncated {
		level = "warn"
	}
	a.wkPatchRun(id, patch, logLine, level)
}

// cancelScriptRun cancels a queued or running script generation.
func (a *App) cancelScriptRun(id string) {
	row, ok, err := a.queryRow("SELECT * FROM script_runs WHERE id = ?", id)
	if err != nil || !ok || row == nil {
		return
	}
	status := str(row, "status")
	if status != "queued" && status != "processing" {
		return
	}
	if status == "queued" {
		a.wkPatchRun(id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, "任务已取消", "warn")
		return
	}
	wkCancel(a, "run:"+id)
	a.wkPatchRun(id, map[string]any{"status": "canceled", "stage": "已取消", "completed_at": nowISO()}, "用户取消了生成任务", "warn")
}

// ---------- skill prompt assembly (port of skills.js buildSkillPrompt) ----------

func wkOptionString(options map[string]any, key string) string {
	if options == nil {
		return ""
	}
	v, ok := options[key]
	if !ok || v == nil {
		return ""
	}
	return provText(v)
}

func wkBuildSkillPrompt(project Row, skill Row, script, instruction string, options map[string]any) (string, string) {
	content := str(skill, "content")
	builtinKey := "__custom__"
	if rowBool(skill, "builtin") {
		builtinKey = str(skill, "key")
	}
	aspect := defaultStr(str(project, "aspect_ratio"), "9:16")
	resNote := wkOptionString(options, "resolutionNote")
	if resNote != "" && resNote != "project" {
		aspect = resNote
	}
	system := strings.Join([]string{
		fmt.Sprintf("你是「幕光 AI · 短剧工坊」内置的「%s」技能执行器。", str(skill, "name")),
		"必须完整、严格地遵循下方的技能规范，将用户提供的剧本与任务转化为最终可用的交付物。",
		"只输出最终交付物本身：不要开场寒暄，不要解释你正在使用什么技能，不要输出设计过程以外的自检报告，也不要用 Markdown 代码围栏包裹整份输出。",
		"如果剧本与任务描述有冲突，以本次用户任务和选项为准；如果剧本信息不足，可在规范允许的范围内做最小合理补全，不要追问。",
		"", "===== 技能规范开始 =====", content, "===== 技能规范结束 =====",
	}, "\n")

	optionLines := []string{}
	fields, _ := jsonValue(str(skill, "fields_json"), []any{}).([]any)
	for _, rawField := range fields {
		field := provMap(rawField)
		if field == nil {
			continue
		}
		key := provText(field["key"])
		value := wkOptionString(options, key)
		chosenLabel := ""
		for _, rawOpt := range provSlice(field["options"]) {
			opt := provMap(rawOpt)
			if opt != nil && provText(opt["value"]) == value {
				chosenLabel = provText(opt["label"])
				break
			}
		}
		switch key {
		case "targetType":
			labels := map[string]string{"auto": "自动判断（角色 / 道具 / 场景）", "character": "角色", "prop": "道具", "scene": "场景"}
			label := labels[value]
			if label == "" {
				label = labels["auto"]
			}
			optionLines = append(optionLines, "对象类型："+label)
		case "designMode":
			labels := map[string]string{
				"auto":            "按技能规则自动判断",
				"text":            "文生图通用设定板（不套用固定参考图编辑模板）",
				"ref-five-view":   "人物参考图编辑五格设定板（必须原样使用 character-five-view.md 固定模板）",
				"prop-three-view": "道具三视图固定模板（必须原样使用 prop-three-view.md，仅替换道具插槽）",
			}
			label := labels[value]
			if label == "" {
				label = labels["auto"]
			}
			optionLines = append(optionLines, "版式 / 模式："+label)
		case "promptOnly":
			if value == "prompt" {
				optionLines = append(optionLines, "输出形式：只要参考提示词，省略设计分析")
			} else {
				optionLines = append(optionLines, "输出形式：完整设计方案 + 参考提示词")
			}
		case "wardrobeScene":
			if value != "" {
				optionLines = append(optionLines, "适用场次 / 场景："+value)
			}
		case "scope":
			labels := map[string]string{
				"all":           "处理剧本中出现的每一个场次编号，逐场输出，禁止合并场次、禁止省略靠后的场次。",
				"first_episode": "仅处理第一集（或第一场，以剧本实际编号为准）的场次。",
				"custom":        "场次范围以用户任务的明确指定为准；未指定时处理全部场次。",
			}
			label := labels[value]
			if label == "" {
				label = labels["all"]
			}
			optionLines = append(optionLines, "场次范围："+label)
		case "resolutionNote":
			suffix := "（跟随项目主画幅）"
			if resNote != "" && resNote != "project" {
				suffix = "（用户明确指定）"
			}
			optionLines = append(optionLines, "画幅："+aspect+suffix)
		default:
			text := chosenLabel
			if text == "" {
				text = value
			}
			if text == "" {
				text = provText(field["defaultValue"])
			}
			optionLines = append(optionLines, provText(field["label"])+"："+text)
		}
	}

	outputRule := ""
	switch builtinKey {
	case "asset_designer":
		switch wkOptionString(options, "designMode") {
		case "ref-five-view":
			outputRule = "本次必须执行「人物参考图编辑五格设定板」固定模板：完整保留 character-five-view.md 的固定结构与全部约束，不得改回通用角色设定板，也不得新增面板。"
		case "prop-three-view":
			outputRule = "本次必须执行「道具三视图通用模板」：读取并原样保留 prop-three-view.md 的固定提示词与左、正、背三格布局，只替换 [这里写道具。] 一个插槽，不新增细节特写面板。"
		default:
			outputRule = "本次只输出一个对象的最终绘图提示词，不要把多个对象拼在一起。"
		}
		outputRule += "\n输出格式必须严格为：\n对象判断：<角色/道具/场景及类型说明>\n完整绘图提示词：\n<可直接复制使用的完整中文正向提示词>"
	case "costume_designer":
		if wkOptionString(options, "promptOnly") == "prompt" {
			outputRule = "用户只要提示词：直接输出 `参考提示词：`，下一行给出完整可复制的中文正向绘图提示词，不输出设计分析。"
		} else {
			outputRule = "先按技能维度逐项输出完整服装设计方案（风格定位、服装款式、颜色搭配、材质选择、配饰系统、时代考据），最后单独空一行输出：\n参考提示词：\n<一段可直接复制到 AI 绘图工具的完整中文正向提示词>"
		}
	case "flova_emotion_director":
		outputRule = strings.Join([]string{
			"输出要求（必须全部遵守，且以技能规范中最新的《Flova 情绪表演导演与分镜》45 秒版为准）：",
			"1. 对范围覆盖的每个原始场次编号分别单独输出一段分镜，严禁把多个场次合并进同一段，严禁省略任何场次，也不跨场次借用角色、台词、道具或剧情。",
			"2. 每段标题严格写成 `## 场次编号 总时长`（例如 `## 4-2 32秒`），总时长只写在标题中。每个输出片段必须在 5–45 秒以内，所有有效镜头合计 1–18 镜，镜头行不额外标注秒数。单个场次预计超过 45 秒时，仅在本场内部按清楚的事件或行为转折拆成 `4-2a`、`4-2b` 等独立子段，每段写全全部字段并保持段间站位、视线、道具与表演余韵连续。场次短于 5 秒时只预留成立所必需的反应或收尾空间，不拖慢动作。",
			"3. 每段必须完整包含且按顺序输出：`前置提示词（参与生成视频）：` 及其后的照片级写实、电影级调色等共享提示词；`【设备】拍摄设备与参数：`；`【场景时段与光线】`；动态的 `【整体人物站位】`（写明视频开头与视频结束的可见站位）；`【拍摄设备】`；`【清晰度与比例】`；`【仿真人】`；`【解说剧形式】`；`【negative_prompt】`；`镜头1` … `镜头N`；`【角色资产映射】`；`【场景资产映射】`；`【道具资产映射】`；以及 `后置提示词（参与生成视频）：` 后的 `【角色外观一致性】`。",
			"4. 每个镜头严格是连续的 `【景别】`、`【运镜】`、`【画面内容】`、`【台词】` 四行，不得缺行、换序或增写字段。画面内容只写该镜头实际能拍到的动作、视线、表演、空间、光线或道具，写清重要人物相对摄影机的身体朝向、可见脸部范围与视线目标；特写只写入画主体及其可见动作，手部特写必须写明手的主人、左右手、所持物件与画框裁切边界，禁止描写未入画角色的表演。",
			fmt.Sprintf("5. 画幅只能有一个权威值，并与「%s」保持一致：前置提示词之后【设备】中的画幅、【清晰度与比例】中的画幅，以及任何涉及画幅的字段都必须一致，不得同时出现多个画幅。", aspect),
			"6. 台词只取剧本原语言实际发声部分，逐字准确、不改写、不省略、不调换顺序，并按发生顺序归属说话角色；保留完整句义与原词序，只有为维持口型准确且能自然接续时才按规范转为画外余声；删除 `【字幕：...】`、中文字幕和翻译性括号，不写进台词行、不参与口型或时长计算，剧情要求的可见文字只写在画面内容并标明画面文字；OS 要标记为内心独白且不张嘴；无台词镜头写 `【台词】：无（此时无人说话——沉默比台词沉重）`。",
			"7. 按原语言实际发声时长估算每句台词的说话时间。短剧、竖屏短剧或用户要求快节奏时，必须执行技能规范中的短剧快节奏模式：只按实际发声计时，动作与反应余量从紧，对白优先并镜，只把改变选择、揭示证据或产生笑点的反应单独切镜，不靠放慢表演或添加无效停顿凑时长；生成前抽查最长三条对白和每镜的 hold。一般场景仍为可见动作、观察与停顿留足时间，不堆砌无信息反应镜头。情绪与表演从所附完整表演库中选取最贴近本场的少量条目取材，最终只写自然、可拍摄的可见行为，不出现情绪编号、肌肉名、强度档位或设计层术语。",
			"8. 镜头调度、景别与运镜参考所附《景别与镜头语言》；多语言对白时长参考所附《多语言对白时长参考》。固定机位不得同时写推拉摇移；复合运镜要写清起点、路径、跟随对象与落幅构图。",
			"9. 只交付最终成片提示词正文：不写剧情分析、设计过程、自检表、镜头理由、开场白或总结，不使用代码围栏包裹整份输出。",
		}, "\n")
	default:
		switch str(skill, "output_type") {
		case "image":
			outputRule = "请直接输出最终可用的完整绘图提示词。若技能规范未规定输出格式，请使用：\n完整绘图提示词：\n<可直接复制到 AI 绘图工具的中文提示词>"
		case "costume":
			outputRule = "请输出最终服装方案；若包含绘图提示词，请以一行 `参考提示词：` 引出可直接复制的中文正向提示词。"
		case "storyboard":
			outputRule = "请严格按技能规范逐场输出完整分镜提示词，不合并场次、不省略场次，不写开场白与总结。"
		default:
			outputRule = "请严格按技能规范直接输出最终交付物，不写开场白与总结。"
		}
	}

	chosenAspect := defaultStr(str(project, "aspect_ratio"), "9:16")
	if builtinKey == "flova_emotion_director" {
		chosenAspect = aspect
	}
	lines := []string{
		fmt.Sprintf("【项目】《%s》", str(project, "title")),
		fmt.Sprintf("【题材】%s　【视觉风格】%s　【主画幅】%s", defaultStr(str(project, "genre"), "未填写"), defaultStr(str(project, "style"), "未填写"), chosenAspect),
	}
	if syn := str(project, "synopsis"); syn != "" {
		lines = append(lines, "【故事梗概】"+syn)
	}
	task := strings.TrimSpace(instruction)
	if task == "" {
		task = defaultStr(str(skill, "default_instruction"), "请按技能规范完成本次任务。")
	}
	lines = append(lines, "", "【本次任务】"+task)
	if len(optionLines) > 0 {
		lines = append(lines, "【本次选项】\n- "+strings.Join(optionLines, "\n- "))
	}
	scriptText := strings.TrimSpace(script)
	if scriptText == "" {
		scriptText = "（本次尚未上传剧本，请仅根据项目信息与本次任务进行设计。）"
	}
	lines = append(lines, "", "【剧本正文】", scriptText, "")
	if outputRule != "" {
		lines = append(lines, "【交付格式要求】\n"+outputRule)
	}
	return system, strings.Join(lines, "\n")
}
