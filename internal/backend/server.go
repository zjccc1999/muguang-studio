// Package backend implements the complete Muguang Studio server in Go.
package backend

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	goccyjson "github.com/goccy/go-json"
	"github.com/zjccc1999/muguang-studio/internal/version"
	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schemaSQL string

// Options configures a Go backend instance.
type Options struct {
	Root       string
	DataDir    string
	StorageDir string
	DBFile     string
	Host       string
	Port       int
	Version    string
	NoBrowser  bool
}

// App is the running Muguang Studio Go server.
type App struct {
	DB         *sql.DB
	Root       string
	DataDir    string
	StorageDir string
	Host       string
	Port       int
	Version    string
	Secret     string

	mu        sync.RWMutex
	server    *http.Server
	listener  net.Listener
	boundHost string
	boundPort int
	// lanExposed mirrors boundHost for the per-request network gate; an atomic
	// read is what keeps that check off the mutex on every call.
	lanExposed atomic.Bool
	closing    bool
	wg         sync.WaitGroup
	cancel     context.CancelFunc

	assetThumbStripes [64]sync.Mutex
	assetThumbOnce    sync.Once
	rateLimiter       *rateLimiter
	stmts             preparedStmtCache
}

// Row is a decoded SQLite row with JSON-friendly values.
type Row map[string]any

func nowISO() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func newID(prefix string) string {
	buf := make([]byte, 9)
	_, _ = rand.Read(buf)
	return prefix + "_" + hex.EncodeToString(buf)
}

func randomHex(n int) string {
	buf := make([]byte, n)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

func loadDotEnv(path string) {
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	text := strings.TrimPrefix(string(data), "\ufeff")
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		idx := strings.IndexByte(trimmed, '=')
		if idx <= 0 {
			continue
		}
		key := strings.TrimSpace(trimmed[:idx])
		value := strings.TrimSpace(trimmed[idx+1:])
		if len(value) >= 2 && ((value[0] == '"' && value[len(value)-1] == '"') || (value[0] == '\'' && value[len(value)-1] == '\'')) {
			value = value[1 : len(value)-1]
		}
		if _, exists := os.LookupEnv(key); !exists {
			_ = os.Setenv(key, value)
		}
	}
}

func absClean(path string) string {
	if abs, err := filepath.Abs(path); err == nil {
		return filepath.Clean(abs)
	}
	return filepath.Clean(path)
}

func envInt(name string, fallback int) int {
	if value, err := strconv.Atoi(strings.TrimSpace(os.Getenv(name))); err == nil {
		return value
	}
	return fallback
}

// sqlitePragmaParams is applied to every pooled connection through the DSN.
//
// synchronous=NORMAL is the one tuning knob this workload actually profits
// from: in WAL mode the default FULL fsyncs on every commit, and a measured
// 3-statement commit drops from ~2.09 ms to ~0.18 ms (11.3x) because that fsync
// disappears. WAL+NORMAL still writes the WAL before reporting commit, so a
// process crash loses nothing. Only an OS crash or power loss can drop the last
// committed transactions — it never corrupts the database, because the WAL
// header/checksums reject any torn tail on recovery.
//
// _txlock=immediate is what withTx depends on: the driver maps it onto
// BEGIN IMMEDIATE, so concurrent writers take the write lock up front and
// contend through busy_timeout instead of failing a shared->reserved upgrade.
//
// Deliberately NOT set: cache_size, temp_store, mmap_size. Measured on this
// workload (400-row LEFT JOIN + ORDER BY over indexed tables) they make reads
// 13% slower, not faster; WAL page cache already covers the hot set and mmap
// adds a page-table layer. Adding them would be buying a feeling with a
// measurement.
const sqlitePragmaParams = "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_txlock=immediate"

// sqliteDSN builds a SQLite URI for dbFile with per-connection pragmas.
// Path bytes outside the URI path-safe set are percent-encoded so '#', '?', '%', '&', '+', spaces and non-ASCII survive the URI round-trip instead of being read as query or fragment delimiters.
func sqliteDSN(dbFile string) string {
	if strings.HasPrefix(dbFile, "file:") {
		sep := "?"
		if strings.Contains(dbFile, "?") {
			sep = "&"
		}
		return dbFile + sep + sqlitePragmaParams
	}
	path := filepath.ToSlash(dbFile)
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(path) + len(sqlitePragmaParams) + 7)
	b.WriteString("file:")
	for i := 0; i < len(path); i++ {
		c := path[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '/', c == ':', c == '-', c == '.', c == '_', c == '~':
			b.WriteByte(c)
		default:
			b.WriteByte('%')
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0x0f])
		}
	}
	b.WriteByte('?')
	b.WriteString(sqlitePragmaParams)
	return b.String()
}

// sqliteMaxOpenConns sizes the WAL read pool: max(4, min(8, NumCPU)).
func sqliteMaxOpenConns() int {
	n := runtime.NumCPU()
	if n < 4 {
		return 4
	}
	if n > 8 {
		return 8
	}
	return n
}

// New opens the database, applies schema/migrations and prepares the application.
func New(opts Options) (*App, error) {
	root := strings.TrimSpace(opts.Root)
	if root == "" {
		root = strings.TrimSpace(os.Getenv("APP_ROOT"))
	}
	if root == "" {
		if exe, err := os.Executable(); err == nil {
			root = filepath.Dir(exe)
		} else {
			root = "."
		}
	}
	root = absClean(root)
	envFile := os.Getenv("APP_ENV_FILE")
	if envFile == "" {
		envFile = filepath.Join(root, ".env")
	}
	loadDotEnv(envFile)

	dataHome := os.Getenv("APP_DATA_HOME")
	if dataHome == "" {
		dataHome = root
	}
	dataDir := opts.DataDir
	if dataDir == "" {
		dataDir = os.Getenv("DATA_DIR")
	}
	if dataDir == "" {
		dataDir = filepath.Join(dataHome, "data")
	}
	dataDir = absClean(dataDir)
	storageDir := opts.StorageDir
	if storageDir == "" {
		storageDir = os.Getenv("STORAGE_DIR")
	}
	if storageDir == "" {
		storageDir = filepath.Join(dataHome, "storage")
	}
	storageDir = absClean(storageDir)
	for _, dir := range []string{dataDir, storageDir, filepath.Join(storageDir, "uploads"), filepath.Join(storageDir, "outputs"), filepath.Join(storageDir, "thumbs"), filepath.Join(storageDir, "tmp"), filepath.Join(storageDir, "covers"), filepath.Join(storageDir, "audio")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("create directory %s: %w", dir, err)
		}
	}
	dbFile := opts.DBFile
	if dbFile == "" {
		dbFile = os.Getenv("DB_FILE")
	}
	if dbFile == "" {
		dbFile = filepath.Join(dataDir, "muguang.db")
	}
	dsn := sqliteDSN(dbFile)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	poolSize := sqliteMaxOpenConns()
	if dbFile == ":memory:" || strings.HasPrefix(dbFile, "file::memory:") {
		poolSize = 1
	}
	db.SetMaxOpenConns(poolSize)
	db.SetMaxIdleConns(poolSize)
	// The DSN already carries these per connection; re-applying them here keeps
	// the behaviour identical for a caller that opens the database through a
	// path that bypasses sqliteDSN, and documents the contract in one place.
	for _, pragma := range []string{
		"PRAGMA foreign_keys = ON",
		"PRAGMA journal_mode = WAL",
		"PRAGMA busy_timeout = 5000",
		"PRAGMA synchronous = NORMAL",
	} {
		if _, err := db.Exec(pragma); err != nil {
			db.Close()
			return nil, fmt.Errorf("%s: %w", pragma, err)
		}
	}
	if _, err := db.Exec(schemaSQL); err != nil {
		db.Close()
		return nil, fmt.Errorf("apply schema: %w", err)
	}
	app := &App{
		DB: db, Root: root, DataDir: dataDir, StorageDir: storageDir,
		Host: strings.TrimSpace(opts.Host), Port: opts.Port, Version: opts.Version,
		boundHost: strings.TrimSpace(opts.Host), boundPort: opts.Port,
		rateLimiter: newRateLimiter(rateLimiterCapacity),
	}
	if app.Host == "" {
		app.Host = strings.TrimSpace(os.Getenv("APP_HOST"))
	}
	if app.Host == "" {
		app.Host = strings.TrimSpace(os.Getenv("HOST"))
	}
	if app.Host == "" {
		app.Host = "127.0.0.1"
	}
	if app.Port == 0 {
		app.Port = envInt("APP_PORT", 0)
	}
	if app.Port == 0 {
		app.Port = envInt("PORT", 8787)
	}
	if app.Version == "" {
		app.Version = version.Version
	}
	app.boundHost, app.boundPort = app.Host, app.Port
	// Mirror boundHost immediately: callers that serve Handler() without going
	// through Run() must not see a stale "LAN disabled" gate.
	app.lanExposed.Store(lanGateFor(app.boundHost))
	if err := app.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	if err := app.initSecurity(); err != nil {
		db.Close()
		return nil, err
	}
	return app, nil
}

func (a *App) migrate() error {
	columns := []struct{ table, column, definition string }{
		{"projects", "script_text", "TEXT NOT NULL DEFAULT ''"},
		{"projects", "script_filename", "TEXT NOT NULL DEFAULT ''"},
		{"projects", "script_updated_at", "TEXT"},
		{"users", "last_login_ip", "TEXT NOT NULL DEFAULT ''"},
		{"activity_logs", "ip", "TEXT NOT NULL DEFAULT ''"},
		{"users", "uuid", "TEXT"},
	}
	for _, col := range columns {
		rows, err := a.queryRows(fmt.Sprintf("PRAGMA table_info(%s)", col.table))
		if err != nil {
			return err
		}
		found := false
		for _, row := range rows {
			if str(row, "name") == col.column {
				found = true
				break
			}
		}
		if !found {
			if _, err := a.DB.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", col.table, col.column, col.definition)); err != nil {
				return err
			}
		}
	}
	rows, err := a.queryRows("SELECT id, uuid FROM users ORDER BY id")
	if err != nil {
		return err
	}
	for _, row := range rows {
		if isUserUUID(str(row, "uuid")) {
			continue
		}
		candidate, err := a.generateUserUUID()
		if err != nil {
			return err
		}
		if _, err := a.DB.Exec("UPDATE users SET uuid = ? WHERE id = ?", candidate, int64(row["id"].(int64))); err != nil {
			return err
		}
	}
	_, err = a.DB.Exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_uuid ON users(uuid)")
	if err != nil {
		return err
	}
	// Idempotent hot-path indexes for existing databases (schema.sql covers new
	// installs); verified with EXPLAIN QUERY PLAN to remove TEMP B-TREE sorts on
	// task lists, worker dispatch, asset browsing and script-run queues.
	indexes := []string{
		"CREATE INDEX IF NOT EXISTS idx_generations_shot_created ON generations(shot_id, created_at)",
		"CREATE INDEX IF NOT EXISTS idx_generations_status_created ON generations(status, created_at)",
		"CREATE INDEX IF NOT EXISTS idx_generations_status_updated ON generations(status, updated_at)",
		"CREATE INDEX IF NOT EXISTS idx_image_generations_status_created ON image_generations(status, created_at)",
		"CREATE INDEX IF NOT EXISTS idx_image_generations_status_updated ON image_generations(status, updated_at)",
		"CREATE INDEX IF NOT EXISTS idx_assets_project_order ON assets(project_id, is_system DESC, created_at DESC)",
		"CREATE INDEX IF NOT EXISTS idx_assets_order ON assets(is_system DESC, created_at DESC)",
		"CREATE INDEX IF NOT EXISTS idx_assets_category ON assets(category)",
		"CREATE INDEX IF NOT EXISTS idx_script_runs_status_created ON script_runs(status, created_at)",
	}
	for _, stmt := range indexes {
		if _, err := a.DB.Exec(stmt); err != nil {
			return fmt.Errorf("apply index: %w", err)
		}
	}
	return nil
}

func (a *App) Close() error {
	a.mu.Lock()
	a.closing = true
	a.mu.Unlock()
	wkDropState(a)
	if a.cancel != nil {
		a.cancel()
	}
	var err error
	if a.server != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err = a.server.Shutdown(ctx)
		cancel()
	}
	if a.DB != nil {
		if closeErr := a.DB.Close(); err == nil {
			err = closeErr
		}
	}
	return err
}

func convertValue(v any) any {
	switch x := v.(type) {
	case []byte:
		return string(x)
	case int64:
		return x
	case float64:
		return x
	case bool:
		return x
	case time.Time:
		return x.UTC().Format("2006-01-02T15:04:05.000Z")
	default:
		return v
	}
}

func scanRows(rows *sql.Rows) ([]Row, error) {
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	out := []Row{}
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := make(Row, len(cols))
		for i, name := range cols {
			row[name] = convertValue(vals[i])
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// preparedStmtCache keeps hot SQL text prepared on every pooled connection.
// modernc.org/sqlite parses the SQL text on each Query/Exec (12.7% of CPU on
// GET /api/projects before this cache); a *sql.Stmt lets database/sql reuse
// one compiled statement per connection. Entries are keyed by exact SQL text,
// so dynamic IN-lists are cached individually; the map is bounded and queries
// beyond the bound simply fall back to one-shot execution.
type preparedStmtCache struct {
	mu    sync.RWMutex
	db    *sql.DB
	stmts map[string]*sql.Stmt
}

const preparedStmtCacheMax = 768

// prepare returns the cached statement for query, preparing it on first use.
// A nil statement with nil error means the cache is full: run one-shot.
func (c *preparedStmtCache) prepare(db *sql.DB, query string) (*sql.Stmt, error) {
	c.mu.RLock()
	if c.db == db {
		if st, ok := c.stmts[query]; ok {
			c.mu.RUnlock()
			return st, nil
		}
	}
	c.mu.RUnlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.db != db {
		// A new *sql.DB (tests, reopen) invalidates every cached statement.
		c.db = db
		c.stmts = make(map[string]*sql.Stmt, 64)
	}
	if st, ok := c.stmts[query]; ok {
		return st, nil
	}
	if len(c.stmts) >= preparedStmtCacheMax {
		return nil, nil
	}
	st, err := db.Prepare(query)
	if err != nil {
		return nil, err
	}
	c.stmts[query] = st
	return st, nil
}

func (a *App) queryRows(query string, args ...any) ([]Row, error) {
	st, err := a.stmts.prepare(a.DB, query)
	if err != nil {
		return nil, err
	}
	var rows *sql.Rows
	if st != nil {
		rows, err = st.Query(args...)
	} else {
		rows, err = a.DB.Query(query, args...)
	}
	if err != nil {
		return nil, err
	}
	return scanRows(rows)
}

func (a *App) queryRow(query string, args ...any) (Row, bool, error) {
	rows, err := a.queryRows(query, args...)
	if err != nil {
		return nil, false, err
	}
	if len(rows) == 0 {
		return nil, false, nil
	}
	return rows[0], true, nil
}

func (a *App) execSQL(query string, args ...any) (sql.Result, error) {
	st, err := a.stmts.prepare(a.DB, query)
	if err != nil {
		return nil, err
	}
	if st != nil {
		return st.Exec(args...)
	}
	return a.DB.Exec(query, args...)
}

func (a *App) withTx(fn func(tx *sql.Tx) error) error {
	// Lock mode comes from the DSN (_txlock=immediate): modernc.org/sqlite maps
	// it onto the BEGIN form, and sql.TxOptions has no field for it. Taking the
	// write lock up front is what makes contention wait out busy_timeout instead
	// of failing the shared->reserved upgrade immediately.
	tx, err := a.DB.Begin()
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	if err := fn(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	committed = true
	return nil
}

func (a *App) getSetting(key, fallback string) string {
	row, ok, err := a.queryRow("SELECT value FROM settings WHERE key = ?", key)
	if err != nil || !ok {
		return fallback
	}
	return str(row, "value")
}

func (a *App) setSetting(key, value string) error {
	_, err := a.execSQL("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
	return err
}

func (a *App) getSettings() map[string]string {
	out := map[string]string{}
	rows, _ := a.queryRows("SELECT key, value FROM settings")
	for _, row := range rows {
		out[str(row, "key")] = str(row, "value")
	}
	return out
}

func (a *App) logActivity(user Row, action, targetType, targetID, detail, ip string) {
	var userID any
	name := "系统"
	if user != nil {
		if id, ok := int64Value(user["id"]); ok {
			userID = id
		}
		if n := str(user, "name"); n != "" {
			name = n
		}
	}
	_, _ = a.execSQL("INSERT INTO activity_logs (user_id, user_name, action, target_type, target_id, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", userID, name, action, targetType, targetID, detail, ip, nowISO())
}

func str(row Row, key string) string {
	if row == nil {
		return ""
	}
	v, ok := row[key]
	if !ok || v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	case []byte:
		return string(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(x)
	default:
		return fmt.Sprint(x)
	}
}

func int64Value(v any) (int64, bool) {
	switch x := v.(type) {
	case int64:
		return x, true
	case int:
		return int64(x), true
	case float64:
		return int64(x), true
	case json.Number:
		n, err := x.Int64()
		return n, err == nil
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64)
		return n, err == nil
	default:
		return 0, false
	}
}

func rowInt(row Row, key string) int64 {
	n, _ := int64Value(row[key])
	return n
}

func rowFloat(row Row, key string) float64 {
	switch x := row[key].(type) {
	case float64:
		return x
	case int64:
		return float64(x)
	case string:
		f, _ := strconv.ParseFloat(x, 64)
		return f
	default:
		return 0
	}
}

func rowBool(row Row, key string) bool {
	switch x := row[key].(type) {
	case int64:
		return x != 0
	case float64:
		return x != 0
	case bool:
		return x
	case string:
		return x == "1" || strings.EqualFold(x, "true")
	default:
		return false
	}
}

func jsonValue(text string, fallback any) any {
	if strings.TrimSpace(text) == "" {
		return fallback
	}
	var out any
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		return fallback
	}
	return out
}

func jsonText(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		return "null"
	}
	return string(data)
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

func toInt(v any, fallback int) int {
	n, ok := int64Value(v)
	if !ok {
		return fallback
	}
	return int(n)
}

func toFloat(v any, fallback float64) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int64:
		return float64(x)
	case string:
		f, err := strconv.ParseFloat(x, 64)
		if err == nil {
			return f
		}
	}
	return fallback
}

func toBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case int64:
		return x != 0
	case float64:
		return x != 0
	case string:
		return x == "1" || strings.EqualFold(x, "true") || x == "on" || x == "yes"
	default:
		return false
	}
}

func (a *App) json(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	// goccy/go-json is a drop-in for encoding/json (same sorted map keys,
	// HTML escaping and trailing newline) and avoids most of the reflection
	// and allocation cost on map[string]any payloads.
	_ = goccyjson.NewEncoder(w).Encode(payload)
}

func (a *App) fail(w http.ResponseWriter, status int, message string) {
	a.json(w, status, map[string]any{"error": message})
}

func readJSON(r *http.Request, out any) error {
	if r.Body == nil {
		return io.EOF
	}
	defer r.Body.Close()
	body, err := io.ReadAll(io.LimitReader(r.Body, 3<<20+1))
	if err != nil {
		return err
	}
	if len(body) == 0 {
		return nil
	}
	if len(body) > 3<<20 {
		return errors.New("request body too large")
	}
	if err := json.Unmarshal(body, out); err != nil {
		return err
	}
	return nil
}

func readJSONMap(r *http.Request) (map[string]any, error) {
	var body map[string]any
	if err := readJSON(r, &body); err != nil {
		return nil, err
	}
	if body == nil {
		body = map[string]any{}
	}
	return body, nil
}

func pathID(r *http.Request, name string) int {
	n, _ := strconv.Atoi(strings.TrimSpace(r.PathValue(name)))
	return n
}

func (a *App) clientIP(r *http.Request) string {
	trustProxy := strings.TrimSpace(os.Getenv("TRUST_PROXY")) != ""
	if forwarded := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); forwarded != "" && trustProxy {
		if idx := strings.IndexByte(forwarded, ','); idx >= 0 {
			forwarded = forwarded[:idx]
		}
		if forwarded = strings.TrimSpace(forwarded); forwarded != "" {
			return forwarded
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	if r.RemoteAddr == "" {
		return "未知"
	}
	return r.RemoteAddr
}

func (a *App) storagePath(parts ...string) string {
	all := append([]string{a.StorageDir}, parts...)
	return filepath.Join(all...)
}

func (a *App) dataPath(parts ...string) string {
	all := append([]string{a.DataDir}, parts...)
	return filepath.Join(all...)
}

func logf(format string, args ...any) { log.Printf(format, args...) }
