package backend

import (
	"database/sql"
	"strings"
	"sync"
	"testing"
)

// isBusyError reports whether err is SQLite's lock-contention failure. It is the
// signal that a transaction took the deferred path instead of IMMEDIATE.
func isBusyError(err error) bool {
	return err != nil && strings.Contains(strings.ToUpper(err.Error()), "BUSY")
}

// perfTxCommit inserts one project, one episode and one shot in a single
// transaction — the shape every write route uses. Only the commit path differs
// between synchronous=FULL and synchronous=NORMAL.
func perfTxCommit(app *App, ownerID int64) error {
	now := nowISO()
	return app.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec(`INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, status, owner_id, created_at, updated_at)
			VALUES ('基准项目', '摘要', '剧情', '电影感', '9:16', 'midnight', 'in_progress', ?, ?, ?)`, ownerID, now, now)
		if err != nil {
			return err
		}
		pid, err := res.LastInsertId()
		if err != nil {
			return err
		}
		res, err = tx.Exec("INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, 1, '第一集', ?)", pid, now)
		if err != nil {
			return err
		}
		epid, err := res.LastInsertId()
		if err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
			VALUES (?, 'E01-F001', '片段', 'omniref', '9:16', 5, '1080P', 1, 'draft', ?, ?)`, epid, now, now)
		return err
	})
}

// BenchmarkPerfTxCommitSynchronous compares the shipped configuration against
// the previous one. Both use the production driver and the production withTx;
// only the connection pragma differs, so the delta is the commit fsync.
func BenchmarkPerfTxCommitSynchronous(b *testing.B) {
	variants := []struct {
		name    string
		pragmas []string
	}{
		{"full_before", []string{
			"PRAGMA foreign_keys = ON", "PRAGMA journal_mode = WAL",
			"PRAGMA busy_timeout = 5000", "PRAGMA synchronous = FULL",
		}},
		{"normal_after", []string{
			"PRAGMA foreign_keys = ON", "PRAGMA journal_mode = WAL",
			"PRAGMA busy_timeout = 5000", "PRAGMA synchronous = NORMAL",
		}},
	}
	for _, v := range variants {
		b.Run(v.name, func(b *testing.B) {
			app := newPerfApp(b, "")
			for _, p := range v.pragmas {
				if _, err := app.DB.Exec(p); err != nil {
					b.Fatalf("%s: %v", p, err)
				}
			}
			ownerID := perfSeedUser(b, app, "tx-commit@example.test", "creator")
			if err := perfTxCommit(app, ownerID); err != nil {
				b.Fatalf("warm-up commit: %v", err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if err := perfTxCommit(app, ownerID); err != nil {
					b.Fatalf("commit: %v", err)
				}
			}
		})
	}
}

// BenchmarkPerfReadAfterTuning keeps the negative result auditable: cache_size +
// temp_store + mmap_size measured slower on this read path, so they stay out of
// the shipped DSN. A benchmark beat a hunch, and this benchmark is the receipt.
func BenchmarkPerfReadAfterTuning(b *testing.B) {
	variants := []struct {
		name    string
		pragmas []string
	}{
		{"shipped_normal_only", []string{
			"PRAGMA foreign_keys = ON", "PRAGMA journal_mode = WAL",
			"PRAGMA busy_timeout = 5000", "PRAGMA synchronous = NORMAL",
		}},
		{"rejected_plus_cache_temp_mmap", []string{
			"PRAGMA foreign_keys = ON", "PRAGMA journal_mode = WAL",
			"PRAGMA busy_timeout = 5000", "PRAGMA synchronous = NORMAL",
			"PRAGMA cache_size = -32000", "PRAGMA temp_store = MEMORY",
			"PRAGMA mmap_size = 268435456",
		}},
	}
	const query = "SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id ORDER BY a.is_system DESC, a.created_at DESC LIMIT 400"
	for _, v := range variants {
		b.Run(v.name, func(b *testing.B) {
			app := newPerfApp(b, "")
			for _, p := range v.pragmas {
				if _, err := app.DB.Exec(p); err != nil {
					b.Fatalf("%s: %v", p, err)
				}
			}
			perfSeedAssets(b, app, 500)
			if rows, err := app.queryRows(query); err != nil || len(rows) == 0 {
				b.Fatalf("warm-up read: rows=%d err=%v", len(rows), err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if rows, err := app.queryRows(query); err != nil || len(rows) == 0 {
					b.Fatalf("read: rows=%d err=%v", len(rows), err)
				}
			}
		})
	}
}

// TestPerfConcurrentWritesNoBusy proves the BEGIN IMMEDIATE property: N writers
// hammering the same withTx path must never surface SQLITE_BUSY. The deferred
// default fails this intermittently, which is the defect the change fixes.
func TestPerfConcurrentWritesNoBusy(t *testing.T) {
	app := newPerfApp(t, "")
	ownerID := perfSeedUser(t, app, "tx-concurrent@example.test", "creator")

	const workers = 8
	const perWorker = 25
	errs := make(chan error, workers*perWorker)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				if err := perfTxCommit(app, ownerID); err != nil {
					errs <- err
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if isBusyError(err) {
			t.Fatalf("concurrent withTx surfaced SQLITE_BUSY under BEGIN IMMEDIATE: %v", err)
		}
		t.Fatalf("concurrent withTx failed: %v", err)
	}
	var projects int
	if err := app.DB.QueryRow("SELECT COUNT(*) FROM projects").Scan(&projects); err != nil {
		t.Fatalf("count projects: %v", err)
	}
	if want := workers * perWorker; projects != want {
		t.Fatalf("committed projects = %d, want %d", projects, want)
	}
}
