package backend

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/zjccc1999/muguang-studio/internal/updater"
)

func (a *App) registerExtrasRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/admin/open-config-dir", a.adminOpenConfigDir)
	mux.HandleFunc("POST /api/admin/updates/check", a.adminCheckUpdates)
	mux.HandleFunc("POST /api/admin/updates/download", a.adminDownloadUpdate)
	mux.HandleFunc("GET /api/projects/{id}/costs", a.projectEpisodeCosts)
}

func (a *App) runtimeInfo() map[string]any {
	var stats runtime.MemStats
	runtime.ReadMemStats(&stats)
	mb := func(v uint64) float64 { return float64(v) / (1024 * 1024) }
	mem := map[string]any{
		"memoryUsageMB": round2(mb(stats.Sys)),
		"memoryHeapMB":  round2(mb(stats.HeapInuse)),
		"memoryAllocMB": round2(mb(stats.Alloc)),
		"memorySource":  "go_runtime",
		"goroutines":    runtime.NumGoroutine(),
		"goVersion":     runtime.Version(),
		"cpus":          runtime.NumCPU(),
		"os":            runtime.GOOS,
		"arch":          runtime.GOARCH,
		"pid":           os.Getpid(),
	}
	return map[string]any{
		"configDir": a.DataDir,
		"memory":    mem,
	}
}

func round2(v float64) float64 {
	if v >= 0 {
		return float64(int64(v*100+0.5)) / 100
	}
	return float64(int64(v*100-0.5)) / 100
}

func (a *App) updateSettings(s map[string]string) map[string]any {
	channel := defaultStr(s["update_channel"], "stable")
	if channel != "beta" {
		channel = "stable"
	}
	notesMode := defaultStr(s["update_notes_mode"], "before")
	if notesMode != "always" && notesMode != "never" {
		notesMode = "before"
	}
	interval := toInt(s["update_check_interval_minutes"], 360)
	if interval != 30 && interval != 60 && interval != 360 && interval != 1440 {
		interval = 360
	}
	return map[string]any{
		"updateChannel":              channel,
		"updateNotesMode":            notesMode,
		"updateButtonEnabled":        defaultTrue(s["update_button_enabled"]),
		"autoCheckUpdates":           s["auto_check_updates"] == "true",
		"updateCheckIntervalMinutes": interval,
		"autoDownloadUpdates":        s["auto_download_updates"] == "true",
		"autoRestartAfterUpdate":     s["auto_restart_after_update"] == "true",
		"downloadOnly":               true,
		"currentVersion":             a.Version,
		"updatesDir":                 a.dataPath("updates"),
		"lastCheckAt":                nullableOrEmpty(s["update_last_check_at"]),
		"latestVersion":              nullableOrEmpty(s["update_latest_version"]),
		"lastError":                  nullableOrEmpty(s["update_last_error"]),
		"lastDownloadPath":           nullableOrEmpty(s["update_last_download_path"]),
		"updateProxy":                s["update_proxy"],
	}
}

// updateProxyURL resolves the effective update proxy: the dedicated update
// proxy wins, then the general outbound proxy, then the environment override.
func updateProxyURL(s map[string]string) string {
	for _, candidate := range []string{s["update_proxy"], s["outbound_proxy"], os.Getenv("MUGUANG_UPDATE_PROXY")} {
		if v := strings.TrimSpace(candidate); v != "" {
			return v
		}
	}
	return ""
}

func nullableOrEmpty(v string) any {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	return v
}

func defaultTrue(value string) bool {
	if value == "" {
		return true
	}
	return value == "true"
}

func (a *App) adminOpenConfigDir(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	target := a.DataDir
	info, err := os.Stat(target)
	if err != nil || !info.IsDir() {
		a.fail(w, 500, "配置目录不存在")
		return
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer.exe", target)
	case "darwin":
		cmd = exec.Command("open", target)
	default:
		cmd = exec.Command("xdg-open", target)
	}
	if err := cmd.Start(); err != nil {
		a.fail(w, 500, "无法打开目录："+err.Error())
		return
	}
	go func() { _ = cmd.Wait() }()
	a.json(w, 200, map[string]any{"ok": true, "path": target})
}

func (a *App) checkUpdates(ctx context.Context, tokenOverride string) (updater.Result, error) {
	s := a.getSettings()
	channel := defaultStr(s["update_channel"], "stable")
	proxy := updateProxyURL(s)
	token := tokenOverride
	if token == "" {
		token = updater.ResolveToken()
	}
	checkCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	return updater.Check(checkCtx, updater.Options{
		CurrentVersion: a.Version,
		Repository:     os.Getenv("MUGUANG_UPDATE_REPO"),
		APIBase:        os.Getenv("MUGUANG_GITHUB_API"),
		Token:          token,
		Channel:        channel,
		ProxyURL:       proxy,
	})
}

func (a *App) adminCheckUpdates(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	body, _ := adminDecodeOptionalBody(r)
	token := ""
	if body != nil {
		token = strings.TrimSpace(strFromAny(body["token"]))
	}
	result, err := a.checkUpdates(r.Context(), token)
	if err != nil {
		if errors.Is(err, updater.ErrNoStableRelease) {
			a.json(w, 200, map[string]any{
				"currentVersion": a.Version, "latestVersion": "", "tag": "", "updateAvailable": false,
				"channel": defaultStr(a.getSetting("update_channel", "stable"), "stable"), "message": "暂无可用 Go 发行版",
			})
			return
		}
		a.fail(w, 502, "检查更新失败："+redactError(err, token))
		return
	}
	a.json(w, 200, map[string]any{
		"currentVersion": a.Version, "latestVersion": result.LatestVersion, "tag": result.Tag,
		"releaseName": result.ReleaseName, "releaseUrl": result.ReleaseURL, "publishedAt": result.PublishedAt,
		"notes": result.Notes, "updateAvailable": result.UpdateAvailable, "assetName": result.AssetName,
		"downloadUrl": result.DownloadURL, "assetSha256": result.AssetSHA256,
		"channel": defaultStr(a.getSetting("update_channel", "stable"), "stable"),
	})
}

func redactError(err error, token string) string {
	msg := err.Error()
	if token != "" {
		msg = strings.ReplaceAll(msg, token, "[REDACTED]")
	}
	return msg
}

func (a *App) adminDownloadUpdate(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.adminAuth(w, r); !ok {
		return
	}
	proxy := updateProxyURL(a.getSettings())
	transport, proxyErr := updater.NewProxyTransport(proxy)
	if proxyErr != nil {
		a.fail(w, 400, "更新代理地址无效："+proxyErr.Error())
		return
	}
	body, _ := adminDecodeOptionalBody(r)
	token := ""
	if body != nil {
		token = strings.TrimSpace(strFromAny(body["token"]))
	}
	if token == "" {
		token = updater.ResolveToken()
	}
	result, err := a.checkUpdates(r.Context(), token)
	if err != nil {
		if errors.Is(err, updater.ErrNoStableRelease) {
			a.fail(w, 404, "暂无可用 Go 发行版")
			return
		}
		a.fail(w, 502, "检查更新失败："+redactError(err, token))
		return
	}
	if !result.UpdateAvailable {
		a.json(w, 200, map[string]any{"ok": true, "upToDate": true, "version": result.LatestVersion, "assetName": result.AssetName})
		return
	}
	if result.DownloadURL == "" || result.AssetName == "" {
		a.fail(w, 404, "当前平台没有匹配的更新资产")
		return
	}
	if len(result.AssetSHA256) != 64 {
		a.fail(w, 502, "更新资产缺少有效的 SHA-256 摘要，已拒绝下载")
		return
	}
	if _, err := hex.DecodeString(result.AssetSHA256); err != nil {
		a.fail(w, 502, "更新资产 SHA-256 摘要无效，已拒绝下载")
		return
	}
	downloadURL, parseErr := url.Parse(result.DownloadURL)
	allowedHosts := map[string]bool{"api.github.com": true, "github.com": true, "objects.githubusercontent.com": true, "release-assets.githubusercontent.com": true}
	if parseErr != nil || downloadURL.Scheme != "https" || !allowedHosts[strings.ToLower(downloadURL.Hostname())] {
		a.fail(w, 502, "更新资产下载地址不受信任，已拒绝下载")
		return
	}
	assetName := filepath.Base(result.AssetName)
	if assetName != result.AssetName || assetName == "." || assetName == ".." || strings.ContainsAny(assetName, `\/`) {
		a.fail(w, 400, "更新资产名称不合法")
		return
	}
	updatesDir := a.dataPath("updates")
	if err := os.MkdirAll(updatesDir, 0o755); err != nil {
		a.fail(w, 500, "创建更新目录失败")
		return
	}
	dest := filepath.Join(updatesDir, assetName)
	if existing, err := filepath.Abs(dest); err != nil || !strings.HasPrefix(existing, absClean(updatesDir)+string(os.PathSeparator)) {
		a.fail(w, 400, "更新路径不合法")
		return
	}
	if existing, openErr := os.Open(dest); openErr == nil {
		hasher := sha256.New()
		n, copyErr := io.Copy(hasher, existing)
		existing.Close()
		sumHex := hex.EncodeToString(hasher.Sum(nil))
		if copyErr == nil && strings.EqualFold(sumHex, result.AssetSHA256) {
			a.json(w, 200, map[string]any{"ok": true, "alreadyDownloaded": true, "path": dest, "assetName": assetName, "sha256": sumHex, "bytes": n, "version": result.LatestVersion})
			return
		}
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, result.DownloadURL, nil)
	if err != nil {
		a.fail(w, 500, "创建下载请求失败")
		return
	}
	req.Header.Set("Accept", "application/octet-stream")
	req.Header.Set("User-Agent", "muguang-go/"+a.Version)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	client := &http.Client{
		Timeout: 10 * time.Minute, Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 8 {
				return errors.New("too many redirects")
			}
			if !strings.EqualFold(req.URL.Hostname(), via[0].URL.Hostname()) {
				req.Header.Del("Authorization")
			}
			if req.URL.Scheme != "https" {
				return errors.New("insecure redirect")
			}
			return nil
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		a.fail(w, 502, "下载更新失败："+redactError(err, token))
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		a.fail(w, 502, fmt.Sprintf("下载更新失败：HTTP %d", resp.StatusCode))
		return
	}
	tmpFile, err := os.CreateTemp(updatesDir, assetName+".part-*")
	if err != nil {
		a.fail(w, 500, "创建临时更新文件失败")
		return
	}
	tmpName := tmpFile.Name()
	defer os.Remove(tmpName)
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(tmpFile, hasher), io.LimitReader(resp.Body, 512<<20+1))
	closeErr := tmpFile.Close()
	if copyErr != nil || closeErr != nil {
		a.fail(w, 502, "写入更新文件失败")
		return
	}
	if written > 512<<20 {
		a.fail(w, 413, "更新文件过大")
		return
	}
	sumHex := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(sumHex, result.AssetSHA256) {
		a.fail(w, 502, "更新文件 SHA-256 校验失败")
		return
	}
	if err := os.Rename(tmpName, dest); err != nil {
		a.fail(w, 500, "保存更新文件失败："+err.Error())
		return
	}
	a.logActivity(nil, "下载更新包", "update", result.LatestVersion, assetName+" ("+sumHex[:12]+"…)", "")
	a.json(w, 200, map[string]any{"ok": true, "path": dest, "assetName": assetName, "sha256": sumHex, "bytes": written, "version": result.LatestVersion})
}

func adminDecodeOptionalBody(r *http.Request) (map[string]any, error) {
	if r.Body == nil {
		return map[string]any{}, nil
	}
	body, err := readJSONMap(r)
	if err != nil {
		return map[string]any{}, err
	}
	return body, nil
}

func strFromAny(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

type episodeCost struct {
	ID                 int64    `json:"id"`
	ProjectID          int64    `json:"projectId"`
	Number             int64    `json:"number"`
	Title              string   `json:"title"`
	ShotCount          int64    `json:"shotCount"`
	GenerationCount    int64    `json:"generationCount"`
	SucceededCount     int64    `json:"succeededCount"`
	FailedCount        int64    `json:"failedCount"`
	ActiveCount        int64    `json:"activeCount"`
	CanceledCount      int64    `json:"canceledCount"`
	CreditsCharged     int64    `json:"creditsCharged"`
	CreditsRefunded    int64    `json:"creditsRefunded"`
	NetCredits         int64    `json:"netCredits"`
	NetYuan            float64  `json:"netYuan"`
	CostYuan           float64  `json:"costYuan"`
	EstimatedCredits   int64    `json:"estimatedCredits"`
	EstimatedYuan      float64  `json:"estimatedYuan"`
	ProviderActualCost *float64 `json:"providerActualCost"`
}

func (a *App) projectEpisodeCosts(w http.ResponseWriter, r *http.Request) {
	if _, ok := a.requireUser(w, r); !ok {
		return
	}
	pid := pathID(r, "id")
	project, found, err := a.queryRow("SELECT id, title, aspect_ratio, status, owner_id FROM projects WHERE id = ?", pid)
	if err != nil {
		a.fail(w, 500, "读取项目消费失败")
		return
	}
	if !found {
		a.fail(w, 404, "项目不存在")
		return
	}
	type agg struct {
		gen, succ, fail, active, canceled, charged, refunded, net, estimate int64
		actualSum                                                           float64
		hasActual                                                           bool
	}
	aggs := map[int64]*agg{}
	rows, err := a.queryRows(`SELECT episode_id, COUNT(*) AS gen,
		SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succ,
		SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS fail,
		SUM(CASE WHEN status IN ('queued','submitting','processing') THEN 1 ELSE 0 END) AS active,
		SUM(CASE WHEN status='canceled' THEN 1 ELSE 0 END) AS canceled,
		COALESCE(SUM(credits_charged),0) AS charged,
		COALESCE(SUM(CASE WHEN COALESCE(refunded,0) != 0 THEN credits_charged ELSE 0 END),0) AS refunded,
		COALESCE(SUM(CASE WHEN COALESCE(refunded,0) = 0 THEN credits_charged ELSE 0 END),0) AS net,
		COALESCE(SUM(COALESCE(cost_estimate,0)),0) AS estimate,
		COALESCE(SUM(COALESCE(actual_cost,0)),0) AS actual,
		SUM(CASE WHEN actual_cost IS NOT NULL THEN 1 ELSE 0 END) AS has_actual
		FROM generations WHERE project_id = ? GROUP BY episode_id`, pid)
	if err != nil {
		a.fail(w, 500, "统计项目消费失败")
		return
	}
	for _, row := range rows {
		epID := rowInt(row, "episode_id")
		if epID == 0 {
			continue
		}
		aggs[epID] = &agg{
			gen: rowInt(row, "gen"), succ: rowInt(row, "succ"), fail: rowInt(row, "fail"), active: rowInt(row, "active"), canceled: rowInt(row, "canceled"),
			charged: rowInt(row, "charged"), refunded: rowInt(row, "refunded"), net: rowInt(row, "net"), estimate: rowInt(row, "estimate"),
			actualSum: round2(rowFloat(row, "actual")), hasActual: rowInt(row, "has_actual") > 0,
		}
	}
	epRows, err := a.queryRows(`SELECT e.id, e.project_id, e.number, e.title,
		(SELECT COUNT(*) FROM shots s WHERE s.episode_id = e.id) AS shot_count
		FROM episodes e WHERE e.project_id = ? ORDER BY e.number ASC, e.id ASC`, pid)
	if err != nil {
		a.fail(w, 500, "读取分集失败")
		return
	}
	episodes := make([]episodeCost, 0, len(epRows))
	var totalCharged, totalRefunded, totalNet, totalEstimate int64
	var totalActual float64
	hasTotalActual := false
	for _, row := range epRows {
		epID := rowInt(row, "id")
		item := episodeCost{ID: epID, ProjectID: rowInt(row, "project_id"), Number: rowInt(row, "number"), Title: str(row, "title"), ShotCount: rowInt(row, "shot_count")}
		if ag := aggs[epID]; ag != nil {
			item.GenerationCount, item.SucceededCount, item.FailedCount, item.ActiveCount, item.CanceledCount = ag.gen, ag.succ, ag.fail, ag.active, ag.canceled
			item.CreditsCharged, item.CreditsRefunded, item.NetCredits, item.EstimatedCredits = ag.charged, ag.refunded, ag.net, ag.estimate
			if ag.hasActual {
				v := ag.actualSum
				item.ProviderActualCost = &v
				totalActual = round2(totalActual + v)
				hasTotalActual = true
			}
		}
		item.NetYuan = round2(float64(item.NetCredits) / 100)
		item.CostYuan = item.NetYuan
		item.EstimatedYuan = round2(float64(item.EstimatedCredits) / 100)
		totalCharged += item.CreditsCharged
		totalRefunded += item.CreditsRefunded
		totalNet += item.NetCredits
		totalEstimate += item.EstimatedCredits
		episodes = append(episodes, item)
	}
	var providerActual any
	if hasTotalActual {
		providerActual = round2(totalActual)
	}
	a.json(w, 200, map[string]any{
		"project":        map[string]any{"id": rowInt(project, "id"), "title": str(project, "title"), "aspectRatio": str(project, "aspect_ratio"), "status": str(project, "status")},
		"currency":       "CNY",
		"creditsPerYuan": 100,
		"episodes":       episodes,
		"totals": map[string]any{
			"episodeCount": len(episodes), "generationCount": sumEpisode(episodes, func(e episodeCost) int64 { return e.GenerationCount }),
			"succeededCount": sumEpisode(episodes, func(e episodeCost) int64 { return e.SucceededCount }),
			"failedCount":    sumEpisode(episodes, func(e episodeCost) int64 { return e.FailedCount }),
			"activeCount":    sumEpisode(episodes, func(e episodeCost) int64 { return e.ActiveCount }),
			"creditsCharged": totalCharged, "creditsRefunded": totalRefunded, "netCredits": totalNet,
			"netYuan": round2(float64(totalNet) / 100), "costYuan": round2(float64(totalNet) / 100),
			"estimatedCredits": totalEstimate, "estimatedYuan": round2(float64(totalEstimate) / 100),
			"providerActualCost": providerActual,
		},
		"note": "按视频生成任务实际扣除的算力统计；已退回的任务不计入净消耗。100 算力 = ¥1.00。",
	})
}

func sumEpisode(items []episodeCost, pick func(episodeCost) int64) int64 {
	var total int64
	for _, item := range items {
		total += pick(item)
	}
	return total
}
