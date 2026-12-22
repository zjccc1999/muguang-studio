// language: Go, file: internal/backend/perf_test.go, target: Muguang Studio Go backend
package backend

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

type perfAsset struct {
	id        int64
	name      string
	mediaType string
	category  string
	filePath  string
	mime      string
	size      int64
}

// newPerfApp constructs an isolated App on temp dirs. An empty dbFile uses a default file inside the temp root.
func newPerfApp(tb testing.TB, dbFile string) *App {
	tb.Helper()
	root := tb.TempDir()
	for _, key := range []string{
		"APP_ROOT", "APP_ENV_FILE", "APP_DATA_HOME", "DATA_DIR", "STORAGE_DIR", "DB_FILE",
		"APP_SECRET", "APP_HOST", "HOST", "APP_PORT", "PORT", "TRUST_PROXY", "PUBLIC_BASE_URL",
		"COOKIE_SECURE", "MUGUANG_GITHUB_API", "MUGUANG_UPDATE_REPO",
		"MUGUANG_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN",
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
	} {
		tb.Setenv(key, "")
	}
	tb.Setenv("APP_ENV_FILE", filepath.Join(root, "missing.env"))
	if dbFile == "" {
		dbFile = filepath.Join(root, "data", "perf.db")
	}
	app, err := New(Options{
		Root:       root,
		DataDir:    filepath.Join(root, "data"),
		StorageDir: filepath.Join(root, "storage"),
		DBFile:     dbFile,
		Host:       "127.0.0.1",
		Port:       0,
		Version:    "perf-test",
		NoBrowser:  true,
	})
	if err != nil {
		tb.Fatalf("New with isolated temp dirs: %v", err)
	}
	tb.Cleanup(func() {
		_ = app.Close()
	})
	return app
}

func perfSeedAssets(tb testing.TB, app *App, count int) []perfAsset {
	tb.Helper()
	names := []string{"林夏", "周沉", "南门街口", "旧怀表", "陈姨", "苏棠", "雨夜天台", "纸飞机", "顾北", "电台底噪"}
	types := []string{"image", "video", "audio"}
	categories := []string{"character", "scene", "prop", "voice", "other"}
	mimes := []string{"image/png", "video/mp4", "audio/mpeg"}
	hashes := []string{"ab12cd", "ef34gh", "ij56kl", "mn78op"}
	out := make([]perfAsset, 0, count)
	err := app.withTx(func(tx *sql.Tx) error {
		now := nowISO()
		for i := 0; i < count; i++ {
			asset := perfAsset{
				name:      fmt.Sprintf("%s · 素材 %02d", names[i%len(names)], i+1),
				mediaType: types[i%3],
				category:  categories[i%len(categories)],
				filePath:  fmt.Sprintf("uploads/%02d_%s.bin", i+1, hashes[i%4]),
				mime:      mimes[i%3],
				size:      int64(10240 + i*7919),
			}
			res, err := tx.Exec(
				`INSERT INTO assets (name, type, category, file_path, thumb_path, mime, size, created_at, updated_at)
				 VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)`,
				asset.name, asset.mediaType, asset.category, asset.filePath, asset.mime, asset.size, now, now,
			)
			if err != nil {
				return fmt.Errorf("insert asset %d: %w", i, err)
			}
			id, err := res.LastInsertId()
			if err != nil {
				return fmt.Errorf("asset %d LastInsertId: %w", i, err)
			}
			asset.id = id
			out = append(out, asset)
		}
		return nil
	})
	if err != nil {
		tb.Fatalf("seed assets: %v", err)
	}
	return out
}

// legacyCoreCleanRefs is the pre-optimization one-query-per-asset implementation.
// It stays here as the equivalence oracle and as a benchmark baseline.
func legacyCoreCleanRefs(a *App, rawRefs []any, requireAssets bool) ([]any, error) {
	out := make([]any, 0)
	limit := len(rawRefs)
	if limit > 60 {
		limit = 60
	}
	for i := 0; i < limit; i++ {
		raw, ok := rawRefs[i].(map[string]any)
		if !ok || raw == nil {
			continue
		}
		if assetID := raw["assetId"]; coreTruthy(assetID) {
			asset, found, err := a.queryRow("SELECT * FROM assets WHERE id = ?", coreToInt(assetID, 0))
			if err != nil {
				return nil, err
			}
			if found {
				ref := map[string]any{
					"assetId":   rowInt(asset, "id"),
					"name":      str(asset, "name"),
					"mediaType": str(asset, "type"),
					"category":  str(asset, "category"),
					"filePath":  str(asset, "file_path"),
					"url":       str(asset, "file_path"),
					"mime":      str(asset, "mime"),
					"size":      rowInt(asset, "size"),
				}
				if slot, ok := raw["slot"].(string); ok && (slot == "last" || slot == "first") {
					ref["slot"] = slot
				}
				out = append(out, ref)
				continue
			}
		}
		if !requireAssets {
			urlText := coreString(raw["url"])
			if coreURLPattern.MatchString(urlText) {
				mediaType := "image"
				if mt, ok := raw["mediaType"].(string); ok && (mt == "image" || mt == "video" || mt == "audio") {
					mediaType = mt
				}
				ref := map[string]any{
					"name":      coreValueOr(raw["name"], "远程参考素材"),
					"mediaType": mediaType,
					"url":       raw["url"],
					"mime":      coreValueOr(raw["mime"], ""),
				}
				if slot, exists := raw["slot"]; exists {
					ref["slot"] = slot
				}
				out = append(out, ref)
			}
		}
	}
	return out, nil
}

func perfAssetRef(asset perfAsset, slot any, withSlot bool) map[string]any {
	ref := map[string]any{
		"assetId":   asset.id,
		"name":      asset.name,
		"mediaType": asset.mediaType,
		"category":  asset.category,
		"filePath":  asset.filePath,
		"url":       asset.filePath,
		"mime":      asset.mime,
		"size":      asset.size,
	}
	if withSlot {
		ref["slot"] = slot
	}
	return ref
}

func TestPerfCoreCleanRefsOrderMissingRemoteFallback(t *testing.T) {
	app := newPerfApp(t, "")
	assets := perfSeedAssets(t, app, 5)

	rawRefs := []any{
		map[string]any{"assetId": assets[3].id, "slot": "last"},
		map[string]any{"assetId": float64(assets[0].id)},
		map[string]any{"assetId": int64(999999), "url": "https://cdn.example.invalid/missing.png", "name": "回退参考", "mediaType": "audio", "mime": "audio/mpeg", "slot": "first"},
		map[string]any{"assetId": assets[3].id, "slot": "first"},
		map[string]any{"assetId": "not-a-number", "url": "http://example.invalid/raw.png", "mediaType": "text/plain"},
		map[string]any{"assetId": assets[1].id, "slot": "middle"},
		map[string]any{"assetId": int64(999998)},
		map[string]any{"url": "https://example.invalid/only-remote.png"},
		nil,
		"junk",
		7,
		map[string]any{"assetId": assets[2].id, "slot": "first"},
	}

	want := []any{
		perfAssetRef(assets[3], "last", true),
		perfAssetRef(assets[0], nil, false),
		map[string]any{"name": "回退参考", "mediaType": "audio", "url": "https://cdn.example.invalid/missing.png", "mime": "audio/mpeg", "slot": "first"},
		perfAssetRef(assets[3], "first", true),
		map[string]any{"name": "远程参考素材", "mediaType": "image", "url": "http://example.invalid/raw.png", "mime": ""},
		perfAssetRef(assets[1], nil, false),
		map[string]any{"name": "远程参考素材", "mediaType": "image", "url": "https://example.invalid/only-remote.png", "mime": ""},
		perfAssetRef(assets[2], "first", true),
	}

	got, err := app.coreCleanRefs(rawRefs, false)
	if err != nil {
		t.Fatalf("coreCleanRefs(requireAssets=false): %v", err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("coreCleanRefs(requireAssets=false) mismatch\n got: %#v\nwant: %#v", got, want)
	}

	wantStrict := []any{
		perfAssetRef(assets[3], "last", true),
		perfAssetRef(assets[0], nil, false),
		perfAssetRef(assets[3], "first", true),
		perfAssetRef(assets[1], nil, false),
		perfAssetRef(assets[2], "first", true),
	}
	gotStrict, err := app.coreCleanRefs(rawRefs, true)
	if err != nil {
		t.Fatalf("coreCleanRefs(requireAssets=true): %v", err)
	}
	if !reflect.DeepEqual(gotStrict, wantStrict) {
		t.Fatalf("coreCleanRefs(requireAssets=true) mismatch\n got: %#v\nwant: %#v", gotStrict, wantStrict)
	}
}

func TestPerfCoreCleanRefsMatchesLegacy(t *testing.T) {
	app := newPerfApp(t, "")
	assets := perfSeedAssets(t, app, 9)
	tailAsset := perfSeedAssets(t, app, 1)[0]
	slots := []any{"first", "last", "middle", 7, nil, "FIRST"}
	mediaTypes := []string{"image", "video", "audio", "text"}

	refs := make([]any, 0, 90)
	for i := 0; i < 66; i++ {
		switch i % 9 {
		case 0:
			refs = append(refs, map[string]any{"assetId": assets[i%len(assets)].id, "slot": slots[i%len(slots)]})
		case 1:
			refs = append(refs, map[string]any{"assetId": float64(assets[(i*3)%len(assets)].id), "url": "https://ignored.invalid/asset-wins.png"})
		case 2:
			refs = append(refs, map[string]any{"assetId": strconv.FormatInt(assets[(i*5)%len(assets)].id, 10), "slot": "first"})
		case 3:
			refs = append(refs, map[string]any{
				"assetId":   900000 + i,
				"url":       fmt.Sprintf("https://cdn.example.invalid/r%d.png", i),
				"name":      fmt.Sprintf("远程-%d", i),
				"mediaType": mediaTypes[i%4],
				"mime":      "image/png",
				"slot":      slots[i%len(slots)],
			})
		case 4:
			refs = append(refs, map[string]any{"assetId": json.Number(strconv.FormatInt(assets[(i*7)%len(assets)].id, 10))})
		case 5:
			refs = append(refs, nil)
		case 6:
			refs = append(refs, map[string]any{"url": "http://example.invalid/remote/" + strconv.Itoa(i), "name": "", "mediaType": "video"})
		case 7:
			refs = append(refs, []any{"x", i}, "not-a-map", 42.5)
		case 8:
			if i%2 == 0 {
				refs = append(refs, map[string]any{"assetId": "abc", "url": "https://example.invalid/garbage-id.png"})
			} else {
				refs = append(refs, map[string]any{"assetId": json.Number("not-num"), "url": "ftp://example.invalid/not-http"})
			}
		}
	}
	if len(refs) < 61 {
		t.Fatalf("test setup: refs length %d, want at least 61", len(refs))
	}
	refs = append(refs, map[string]any{"assetId": tailAsset.id, "slot": "first", "url": "https://example.invalid/beyond-cap.png"})

	for _, requireAssets := range []bool{false, true} {
		got, err := app.coreCleanRefs(refs, requireAssets)
		if err != nil {
			t.Fatalf("coreCleanRefs(requireAssets=%v): %v", requireAssets, err)
		}
		want, err := legacyCoreCleanRefs(app, refs, requireAssets)
		if err != nil {
			t.Fatalf("legacyCoreCleanRefs(requireAssets=%v): %v", requireAssets, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("coreCleanRefs(requireAssets=%v) diverged from legacy\n got: %#v\nwant: %#v", requireAssets, got, want)
		}
		if !requireAssets && len(got) == 0 {
			t.Fatalf("coreCleanRefs(requireAssets=false) returned no refs for mixed input")
		}
		for _, item := range got {
			ref, ok := item.(map[string]any)
			if !ok {
				t.Fatalf("coreCleanRefs(requireAssets=%v) returned non-map item %#v", requireAssets, item)
			}
			if ref["assetId"] == tailAsset.id {
				t.Fatalf("coreCleanRefs(requireAssets=%v) consumed reference beyond the 60-item cap: %#v", requireAssets, ref)
			}
			if ref["url"] == "https://example.invalid/beyond-cap.png" {
				t.Fatalf("coreCleanRefs(requireAssets=%v) consumed remote reference beyond the 60-item cap", requireAssets)
			}
		}
	}

	empty, err := app.coreCleanRefs(nil, false)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("coreCleanRefs(nil, false) = %#v, %v; want non-nil empty slice", empty, err)
	}
}

func TestPerfConcurrentReadOnlyQueries(t *testing.T) {
	app := newPerfApp(t, "")
	assets := perfSeedAssets(t, app, 40)
	const workers = 8
	const iterations = 25

	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				rows, err := app.queryRows("SELECT 1 AS one")
				if err != nil {
					errs <- fmt.Errorf("worker %d SELECT 1: %w", worker, err)
					return
				}
				if len(rows) != 1 || rowInt(rows[0], "one") != 1 {
					errs <- fmt.Errorf("worker %d SELECT 1 returned %#v", worker, rows)
					return
				}
				asset := assets[(worker*iterations+i)%len(assets)]
				rows, err = app.queryRows("SELECT * FROM assets WHERE id = ?", asset.id)
				if err != nil {
					errs <- fmt.Errorf("worker %d select asset %d: %w", worker, asset.id, err)
					return
				}
				if len(rows) != 1 || rowInt(rows[0], "id") != asset.id || str(rows[0], "name") != asset.name || str(rows[0], "file_path") != asset.filePath {
					errs <- fmt.Errorf("worker %d select asset %d returned %#v", worker, asset.id, rows)
					return
				}
				rows, err = app.queryRows(
					"SELECT id, name FROM assets WHERE id IN (?, ?, ?)",
					assets[i%len(assets)].id, assets[(i+1)%len(assets)].id, assets[(i+2)%len(assets)].id,
				)
				if err != nil {
					errs <- fmt.Errorf("worker %d batch select: %w", worker, err)
					return
				}
				if len(rows) != 3 {
					errs <- fmt.Errorf("worker %d batch select returned %d rows, want 3", worker, len(rows))
					return
				}
			}
		}(w)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func expectedPerfPoolSize() int {
	n := runtime.NumCPU()
	if n < 4 {
		n = 4
	}
	if n > 8 {
		n = 8
	}
	return n
}

func TestPerfSQLitePoolAndPerConnectionPragmas(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "weird #1 %20 & + semi; eq=1 中文")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("MkdirAll(%q): %v", dir, err)
	}
	dbFile := filepath.Join(dir, "muguang #2 %25 & +.db")
	app := newPerfApp(t, dbFile)

	wantPool := expectedPerfPoolSize()
	if got := sqliteMaxOpenConns(); got != wantPool {
		t.Fatalf("sqliteMaxOpenConns() = %d, want max(4, min(8, NumCPU=%d)) = %d", got, runtime.NumCPU(), wantPool)
	}
	if got := app.DB.Stats().MaxOpenConnections; got != wantPool {
		t.Fatalf("DB.Stats().MaxOpenConnections = %d, want %d", got, wantPool)
	}
	if _, err := os.Stat(dbFile); err != nil {
		t.Fatalf("sqlite did not create the database at the literal path %q: %v", dbFile, err)
	}
	assets := perfSeedAssets(t, app, 40)

	ctx := context.Background()
	conns := make([]*sql.Conn, 0, wantPool)
	for i := 0; i < wantPool; i++ {
		conn, err := app.DB.Conn(ctx)
		if err != nil {
			t.Fatalf("acquire pooled connection %d/%d: %v", i+1, wantPool, err)
		}
		conns = append(conns, conn)
	}
	defer func() {
		for _, conn := range conns {
			_ = conn.Close()
		}
	}()

	for i, conn := range conns {
		var foreignKeys, busyTimeout, synchronous int
		var journalMode string
		if err := conn.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&foreignKeys); err != nil {
			t.Fatalf("conn %d PRAGMA foreign_keys: %v", i, err)
		}
		if err := conn.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&busyTimeout); err != nil {
			t.Fatalf("conn %d PRAGMA busy_timeout: %v", i, err)
		}
		if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journalMode); err != nil {
			t.Fatalf("conn %d PRAGMA journal_mode: %v", i, err)
		}
		if err := conn.QueryRowContext(ctx, "PRAGMA synchronous").Scan(&synchronous); err != nil {
			t.Fatalf("conn %d PRAGMA synchronous: %v", i, err)
		}
		if foreignKeys != 1 || busyTimeout != 5000 || synchronous != 1 || !strings.EqualFold(journalMode, "wal") {
			t.Fatalf("conn %d pragmas: foreign_keys=%d busy_timeout=%d synchronous=%d journal_mode=%q; want 1/5000/1/wal", i, foreignKeys, busyTimeout, synchronous, journalMode)
		}
		if i == 0 {
			rows, err := conn.QueryContext(ctx, "PRAGMA database_list")
			if err != nil {
				t.Fatalf("PRAGMA database_list: %v", err)
			}
			mainFile := ""
			for rows.Next() {
				var seq int
				var name, file string
				if err := rows.Scan(&seq, &name, &file); err != nil {
					rows.Close()
					t.Fatalf("scan database_list: %v", err)
				}
				if name == "main" {
					mainFile = file
				}
			}
			if err := rows.Err(); err != nil {
				rows.Close()
				t.Fatalf("iterate database_list: %v", err)
			}
			rows.Close()
			if mainFile == "" || !strings.EqualFold(filepath.Clean(mainFile), absClean(dbFile)) {
				t.Fatalf("main database resolved to %q, want literal path %q (dsn=%q)", mainFile, absClean(dbFile), sqliteDSN(dbFile))
			}
		}
	}

	lastConn := conns[len(conns)-1]
	var count int
	if err := lastConn.QueryRowContext(ctx, "SELECT COUNT(*) FROM assets").Scan(&count); err != nil {
		t.Fatalf("count assets on last conn: %v", err)
	}
	if count != len(assets) {
		t.Fatalf("assets count on last conn = %d, want %d", count, len(assets))
	}
	now := nowISO()
	if _, err := lastConn.ExecContext(ctx,
		`INSERT INTO assets (project_id, name, file_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
		999999, "fk-probe", "uploads/fk-probe.png", now, now,
	); err == nil || !strings.Contains(strings.ToUpper(err.Error()), "FOREIGN KEY") {
		t.Fatalf("foreign_keys=ON not enforced on pooled connection: insert err = %v", err)
	}

	for _, conn := range conns {
		_ = conn.Close()
	}
	conns = nil

	var one int
	if err := app.DB.QueryRowContext(ctx, "SELECT 1").Scan(&one); err != nil || one != 1 {
		t.Fatalf("pool unusable after releasing connections: one=%d err=%v", one, err)
	}
}

func TestPerfSQLiteDSNEncodesPathSpecials(t *testing.T) {
	const pragmas = "?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_txlock=immediate"
	if runtime.GOOS == "windows" {
		got := sqliteDSN(`C:\data dir\a#b?c%20d&e+f.db`)
		want := "file:C:/data%20dir/a%23b%3Fc%2520d%26e%2Bf.db" + pragmas
		if got != want {
			t.Fatalf("sqliteDSN windows special path = %q, want %q", got, want)
		}
	} else {
		got := sqliteDSN(`/tmp/data dir/a#b?c%20d&e+f.db`)
		want := "file:/tmp/data%20dir/a%23b%3Fc%2520d%26e%2Bf.db" + pragmas
		if got != want {
			t.Fatalf("sqliteDSN unix special path = %q, want %q", got, want)
		}
	}
	if got := sqliteDSN("file:existing.db"); got != "file:existing.db"+pragmas {
		t.Fatalf("sqliteDSN existing URI = %q", got)
	}
	if got := sqliteDSN("file:existing.db?cache=shared"); got != "file:existing.db?cache=shared&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_txlock=immediate" {
		t.Fatalf("sqliteDSN existing URI with query = %q", got)
	}
}

func perfBuildRefs(assets []perfAsset, count int) []any {
	refs := make([]any, 0, count)
	for i := 0; i < count; i++ {
		asset := assets[i%len(assets)]
		ref := map[string]any{
			"assetId": asset.id,
			"name":    "caller-supplied name ignored for stored assets",
			"url":     "https://ignored.invalid/should-not-win.png",
		}
		switch i % 3 {
		case 0:
			ref["slot"] = "first"
		case 1:
			ref["slot"] = "last"
		}
		refs = append(refs, ref)
	}
	return refs
}

func benchmarkCoreCleanRefs(b *testing.B, fn func(*App, []any, bool) ([]any, error)) {
	b.Helper()
	app := newPerfApp(b, "")
	assets := perfSeedAssets(b, app, 40)
	refs := perfBuildRefs(assets, 40)
	if out, err := fn(app, refs, false); err != nil || len(out) != 40 {
		b.Fatalf("warm-up coreCleanRefs: len=%d err=%v", len(out), err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, err := fn(app, refs, false)
		if err != nil {
			b.Fatalf("coreCleanRefs: %v", err)
		}
		if len(out) != 40 {
			b.Fatalf("coreCleanRefs returned %d refs, want 40", len(out))
		}
	}
}

func BenchmarkPerfCoreCleanRefs40(b *testing.B) {
	benchmarkCoreCleanRefs(b, func(app *App, refs []any, requireAssets bool) ([]any, error) {
		return app.coreCleanRefs(refs, requireAssets)
	})
}

func BenchmarkPerfLegacyRefs40SingleRow(b *testing.B) {
	benchmarkCoreCleanRefs(b, legacyCoreCleanRefs)
}

func BenchmarkPerfConcurrentReads(b *testing.B) {
	app := newPerfApp(b, "")
	assets := perfSeedAssets(b, app, 40)
	ids := make([]any, len(assets))
	for i, asset := range assets {
		ids[i] = asset.id
	}
	batchQuery := "SELECT * FROM assets WHERE id IN (" + strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",") + ")"

	b.Run("select_constant", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				rows, err := app.queryRows("SELECT 1 AS one")
				if err != nil {
					b.Error(err)
					return
				}
				if len(rows) != 1 || rowInt(rows[0], "one") != 1 {
					b.Errorf("SELECT 1 returned %#v", rows)
					return
				}
			}
		})
	})

	b.Run("select_asset_by_id", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		var next atomic.Uint64
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				idx := int(next.Add(1)-1) % len(assets)
				asset := assets[idx]
				rows, err := app.queryRows("SELECT * FROM assets WHERE id = ?", asset.id)
				if err != nil {
					b.Error(err)
					return
				}
				if len(rows) != 1 || rowInt(rows[0], "id") != asset.id || str(rows[0], "name") != asset.name {
					b.Errorf("select asset %d returned %#v", asset.id, rows)
					return
				}
			}
		})
	})

	b.Run("select_assets_in_batch", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				rows, err := app.queryRows(batchQuery, ids...)
				if err != nil {
					b.Error(err)
					return
				}
				if len(rows) != len(assets) {
					b.Errorf("batch select returned %d rows, want %d", len(rows), len(assets))
					return
				}
			}
		})
	})
}
