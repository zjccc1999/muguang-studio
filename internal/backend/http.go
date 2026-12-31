package backend

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	webassets "github.com/zjccc1999/muguang-studio"
)

//go:embed openapi.json
var openAPIBytes []byte

var mediaGzipPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, 5)
		return w
	},
}

// Dynamic API responses use BestSpeed: at 100–150 KB JSON the encoder CPU is
// roughly half of level 5 for a few KB more wire bytes, which keeps loopback
// latency close to identity while LAN clients still see 3–6x smaller bodies.
var dynamicGzipPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
		return w
	},
}

var mediaAllowedTops = map[string]bool{"uploads": true, "outputs": true, "thumbs": true, "audio": true, "covers": true, "tmp": true}

var mediaBlockedSuffixes = []string{".svg", ".html", ".htm", ".xhtml", ".xml"}

// staticGzipCache memoizes compressed immutable/static bodies so repeat loads
// skip gzip CPU entirely (keyed by request path + content length).
type staticGzipEntry struct {
	size int
	gz   []byte
}

var (
	staticGzipMu      sync.Mutex
	staticGzipEntries = map[string]staticGzipEntry{}
)

func staticGzipCached(key string, data []byte) []byte {
	staticGzipMu.Lock()
	entry, ok := staticGzipEntries[key]
	staticGzipMu.Unlock()
	if ok && entry.size == len(data) {
		return entry.gz
	}
	var buf bytes.Buffer
	buf.Grow(len(data) / 2)
	if err := gzipPooled(&buf, data); err != nil {
		return nil
	}
	gz := buf.Bytes()
	staticGzipMu.Lock()
	if len(staticGzipEntries) < 256 {
		staticGzipEntries[key] = staticGzipEntry{size: len(data), gz: gz}
	}
	staticGzipMu.Unlock()
	return gz
}

// gzipPooled compresses data with a pooled level-5 writer.
func gzipPooled(dst io.Writer, data []byte) error {
	gz := mediaGzipPool.Get().(*gzip.Writer)
	gz.Reset(dst)
	_, err := gz.Write(data)
	if err == nil {
		err = gz.Close()
	}
	if err != nil {
		_ = gz.Close()
	}
	mediaGzipPool.Put(gz)
	return err
}

// acceptsGzip reports whether the client accepts gzip (respecting q=0).
func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		if rest, ok := strings.CutPrefix(strings.TrimSpace(params), "q="); ok {
			if v, err := strconv.ParseFloat(strings.TrimSpace(rest), 64); err == nil && v <= 0 {
				return false
			}
		}
		return true
	}
	return false
}

func compressibleMime(ctype string) bool {
	ct := strings.ToLower(strings.TrimSpace(strings.Split(ctype, ";")[0]))
	if strings.HasPrefix(ct, "text/") {
		return true
	}
	switch ct {
	case "application/json", "application/javascript", "application/x-javascript",
		"application/xml", "application/xhtml+xml", "image/svg+xml", "application/manifest+json":
		return true
	}
	return strings.HasSuffix(ct, "+json") || strings.HasSuffix(ct, "+xml")
}

// gzipResponseWriter buffers small responses and transparently gzips larger
// compressible ones (JSON / text). Streaming callers get Flush passthrough.
type gzipResponseWriter struct {
	w        http.ResponseWriter
	gz       *gzip.Writer
	buf      []byte
	status   int
	decided  bool
	compress bool
}

const gzipMinBytes = 1024

func (g *gzipResponseWriter) Header() http.Header { return g.w.Header() }

func (g *gzipResponseWriter) WriteHeader(status int) {
	if g.decided || g.status != 0 {
		return
	}
	if status >= 100 && status < 200 {
		g.w.WriteHeader(status)
		return
	}
	g.status = status
}

func (g *gzipResponseWriter) Write(p []byte) (int, error) {
	if !g.decided {
		g.buf = append(g.buf, p...)
		if len(g.buf) < gzipMinBytes {
			return len(p), nil
		}
		g.decide(true)
		return len(p), nil
	}
	if g.compress {
		return g.gz.Write(p)
	}
	return g.w.Write(p)
}

func (g *gzipResponseWriter) decide(reached bool) {
	if g.decided {
		return
	}
	g.decided = true
	h := g.w.Header()
	status := g.status
	if status == 0 {
		status = http.StatusOK
	}
	g.compress = reached && len(g.buf) >= gzipMinBytes && compressibleMime(h.Get("Content-Type"))
	if !g.compress {
		g.w.WriteHeader(status)
		if len(g.buf) > 0 {
			_, _ = g.w.Write(g.buf)
		}
		g.buf = nil
		return
	}
	h.Set("Content-Encoding", "gzip")
	h.Add("Vary", "Accept-Encoding")
	h.Del("Content-Length")
	gz := dynamicGzipPool.Get().(*gzip.Writer)
	gz.Reset(g.w)
	g.gz = gz
	g.w.WriteHeader(status)
	if len(g.buf) > 0 {
		_, _ = g.gz.Write(g.buf)
	}
	g.buf = nil
}

func (g *gzipResponseWriter) Flush() {
	if !g.decided {
		g.decide(true)
	}
	if g.compress && g.gz != nil {
		_ = g.gz.Flush()
	}
	if f, ok := g.w.(http.Flusher); ok {
		f.Flush()
	}
}

func (g *gzipResponseWriter) Unwrap() http.ResponseWriter { return g.w }

func (g *gzipResponseWriter) finish() {
	if !g.decided {
		g.decide(false)
	}
	if g.compress && g.gz != nil {
		_ = g.gz.Close()
		dynamicGzipPool.Put(g.gz)
		g.gz = nil
	}
}

func (a *App) writeStatic(w http.ResponseWriter, r *http.Request, cacheKey string, data []byte, ctype, cacheControl string) {
	w.Header().Set("Cache-Control", cacheControl)
	if ctype != "" {
		w.Header().Set("Content-Type", ctype)
	}
	if compressibleMime(ctype) {
		w.Header().Add("Vary", "Accept-Encoding")
	}
	if r.Method == http.MethodGet && len(data) >= gzipMinBytes && compressibleMime(ctype) && acceptsGzip(r) {
		if gz := staticGzipCached(cacheKey, data); gz != nil {
			w.Header().Set("Content-Encoding", "gzip")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(gz)
			return
		}
		w.Header().Set("Content-Encoding", "gzip")
		w.WriteHeader(http.StatusOK)
		_ = gzipPooled(w, data)
		return
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (a *App) serveOpenAPI(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(openAPIBytes)
}

func (a *App) Handler() http.Handler {
	apiMux := http.NewServeMux()
	a.registerCoreRoutes(apiMux)
	a.registerMediaRoutes(apiMux)
	a.registerAdminRoutes(apiMux)
	a.registerExtrasRoutes(apiMux)
	a.registerCanvasRoutes(apiMux)
	apiMux.HandleFunc("GET /api/openapi.json", func(w http.ResponseWriter, r *http.Request) {
		a.serveOpenAPI(w)
	})
	siteMux := http.NewServeMux()
	siteMux.Handle("GET /media/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rel := strings.TrimPrefix(r.URL.Path, "/media/")
		if rel == "" || strings.HasSuffix(rel, "/") {
			http.NotFound(w, r)
			return
		}
		clean := filepath.ToSlash(filepath.Clean("/" + rel))
		clean = strings.TrimPrefix(clean, "/")
		top := strings.Split(clean, "/")[0]
		if clean == "." || clean == "" || !mediaAllowedTops[top] {
			http.NotFound(w, r)
			return
		}
		lowerClean := strings.ToLower(clean)
		for _, blocked := range mediaBlockedSuffixes {
			if strings.HasSuffix(lowerClean, blocked) {
				http.NotFound(w, r)
				return
			}
		}
		full := filepath.Join(a.StorageDir, filepath.FromSlash(clean))
		rootPrefix := absClean(a.StorageDir) + string(os.PathSeparator)
		if !strings.HasPrefix(absClean(full), rootPrefix) {
			http.NotFound(w, r)
			return
		}
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		realRoot, rootErr := filepath.EvalSymlinks(a.StorageDir)
		realFull, fullErr := filepath.EvalSymlinks(full)
		if rootErr != nil || fullErr != nil || !strings.HasPrefix(realFull, absClean(realRoot)+string(os.PathSeparator)) {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Security-Policy", "default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'; sandbox")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if strings.HasSuffix(clean, ".mp4") {
			w.Header().Set("Accept-Ranges", "bytes")
		}
		if strings.HasPrefix(clean, "outputs/") {
			w.Header().Set("Cache-Control", "public, max-age=3600")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=86400")
		}
		http.ServeFile(w, r, full)
	}))
	webFS := webassets.WebFS()
	distDir := filepath.Join(a.Root, "dist")
	if webFS == nil {
		if info, err := os.Stat(filepath.Join(distDir, "index.html")); err == nil && !info.IsDir() {
			webFS = os.DirFS(distDir)
		}
	}
	if webFS != nil {
		siteMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				http.NotFound(w, r)
				return
			}
			clean := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(r.URL.Path)), "/")
			if clean == "." || clean == "" {
				clean = "index.html"
			}
			if data, err := fs.ReadFile(webFS, clean); err == nil {
				cacheControl := "no-cache"
				if strings.HasPrefix(clean, "assets/") {
					cacheControl = "public, max-age=31536000, immutable"
				}
				a.writeStatic(w, r, clean, data, mime.TypeByExtension(filepath.Ext(clean)), cacheControl)
				return
			}
			if strings.HasPrefix(r.URL.Path, "/api") || strings.HasPrefix(r.URL.Path, "/media") {
				http.NotFound(w, r)
				return
			}
			index, err := fs.ReadFile(webFS, "index.html")
			if err != nil {
				http.NotFound(w, r)
				return
			}
			a.writeStatic(w, r, "index.html", index, "text/html; charset=utf-8", "no-cache")
		})
	} else {
		siteMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			http.NotFound(w, r)
		})
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Wrap first so the panic recovery below can tell whether a handler
		// already flushed its header. Without this, a panic arriving after a
		// partial write would emit a second status line and append an error
		// body onto a response the client already started reading.
		sw := &statusRecorder{ResponseWriter: w}
		w = sw
		w.Header().Set("X-Request-Id", randomUUID())
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		defer func() {
			if rec := recover(); rec != nil {
				logf("[api] panic %s %s: %v", r.Method, r.URL.Path, rec)
				if !headerWritten(w) {
					a.fail(w, 500, "服务器内部错误")
				}
			}
		}()
		if !a.networkEnabled() && !isLoopbackRemote(r.RemoteAddr) {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"管理员尚未启用局域网访问"}`))
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			if origin := r.Header.Get("Origin"); origin != "" && r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions && r.Header.Get("Cookie") != "" && r.Header.Get("Authorization") == "" {
				allowed := map[string]bool{}
				for _, candidate := range []string{os.Getenv("PUBLIC_BASE_URL"), a.getSetting("public_base_url", ""), "http://" + r.Host, "https://" + r.Host} {
					if candidate != "" {
						allowed[strings.TrimRight(candidate, "/")] = true
					}
				}
				if !allowed[strings.TrimRight(origin, "/")] {
					w.Header().Set("Content-Type", "application/json; charset=utf-8")
					w.WriteHeader(http.StatusForbidden)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": "跨站写入请求已拒绝"})
					return
				}
			}
			if strings.HasPrefix(r.URL.Path, "/api/agent/v1") {
				a.serveAgent(w, r, apiMux)
				return
			}
			if r.Method == http.MethodGet && !strings.HasPrefix(r.URL.Path, "/api/agent/") && acceptsGzip(r) {
				gw := &gzipResponseWriter{w: w}
				apiMux.ServeHTTP(gw, r)
				gw.finish()
				return
			}
			apiMux.ServeHTTP(w, r)
			return
		}
		siteMux.ServeHTTP(w, r)
	})
}

// requestIDRNG is a per-P xorshift64* generator. Request IDs only need to be
// unique and unguessable-ish for log correlation, not cryptographically
// strong, so the hot path avoids one getrandom syscall per request. Each
// generator is seeded once from crypto/rand; a xorshift period (2^64-1) is far
// beyond any request count this process can produce.
type requestIDRNG struct{ state uint64 }

var requestIDPool = sync.Pool{
	New: func() any {
		var seed [8]byte
		for {
			if _, err := randRead(seed[:]); err == nil {
				if v := binary.LittleEndian.Uint64(seed[:]); v != 0 {
					return &requestIDRNG{state: v}
				}
			}
		}
	},
}

func (r *requestIDRNG) next() uint64 {
	r.state ^= r.state << 13
	r.state ^= r.state >> 7
	r.state ^= r.state << 17
	return r.state * 0x2545F4914F6CDD1D
}

const hexLower = "0123456789abcdef"

// randomUUID returns a lowercase v4 UUID. Same wire format as before; the
// difference is that no syscall and no heap allocation for the bytes happen
// per request.
func randomUUID() string {
	r := requestIDPool.Get().(*requestIDRNG)
	var raw [16]byte
	binary.BigEndian.PutUint64(raw[0:8], r.next())
	binary.BigEndian.PutUint64(raw[8:16], r.next())
	requestIDPool.Put(r)
	raw[6] = raw[6]&0x0f | 0x40 // version 4
	raw[8] = raw[8]&0x3f | 0x80 // variant 10xx
	var out [36]byte
	j := 0
	for i := 0; i < 16; i++ {
		if i == 4 || i == 6 || i == 8 || i == 10 {
			out[j] = '-'
			j++
		}
		out[j] = hexLower[raw[i]>>4]
		out[j+1] = hexLower[raw[i]&0x0f]
		j += 2
	}
	return string(out[:])
}

func randRead(b []byte) (int, error) {
	return rand.Read(b)
}

func isLoopbackRemote(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	host = strings.TrimPrefix(host, "::ffff:")
	if host == "::1" || host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// networkEnabled reports whether the listener accepts non-loopback clients.
// switchListener publishes boundHost into lanExposed (an atomic) so this
// per-request gate avoids the App mutex; measured 22.4ns -> 0.04ns across
// 8 concurrent readers.
func (a *App) networkEnabled() bool {
	return a.lanExposed.Load()
}

// lanGateFor is the single definition of "this bind address accepts LAN
// clients". Both the constructor and switchListener call it, so the mirror can
// never drift from boundHost by someone editing one site.
func lanGateFor(host string) bool {
	return host == "0.0.0.0" || host == "::"
}

func (a *App) lanURLs(port int) []string {
	out := []string{}
	ifaces, err := net.Interfaces()
	if err != nil {
		return out
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		for _, addr := range addrs {
			if ipnet, ok := addr.(*net.IPNet); ok {
				if v4 := ipnet.IP.To4(); v4 != nil && !v4.IsLoopback() {
					out = append(out, "http://"+v4.String()+":"+strconvItoa(port))
				}
			}
		}
	}
	return out
}

func (a *App) settingsNetworkInfo() map[string]any {
	a.mu.RLock()
	host, port := a.boundHost, a.boundPort
	a.mu.RUnlock()
	if port == 0 {
		port = a.Port
	}
	return map[string]any{
		"lanEnabled": host == "0.0.0.0" || host == "::", "boundHost": host, "port": port,
		"localUrl": "http://127.0.0.1:" + strconvItoa(port), "lanUrls": a.lanURLs(port), "changing": false,
	}
}

// rebindNetwork schedules a listener change after the current response finishes.
func (a *App) rebindNetwork(lan bool) error {
	target := "127.0.0.1"
	if lan {
		target = "0.0.0.0"
	}
	a.mu.RLock()
	current := a.boundHost
	a.mu.RUnlock()
	if current == target {
		return nil
	}
	go func() {
		time.Sleep(40 * time.Millisecond)
		previous := a.getSetting("lan_enabled", "")
		if err := a.switchListener(target); err != nil {
			logf("[network] rebind to %s failed: %v", target, err)
			// Restore the actual previous state instead of forcing "false":
			// a failed disable must not claim the listener is loopback-only,
			// and a failed enable must not persist a state that never bound.
			_ = a.setSetting("lan_enabled", previous)
		}
	}()
	return nil
}

func (a *App) switchListener(host string) error {
	a.mu.Lock()
	oldServer := a.server
	oldHost := a.boundHost
	port := a.boundPort
	if port == 0 {
		port = a.Port
	}
	a.mu.Unlock()
	if oldServer != nil {
		_ = oldServer.Close()
	}
	var listener net.Listener
	var err error
	actualHost := host
	hosts := []string{host}
	if oldHost != "" && oldHost != host {
		hosts = append(hosts, oldHost)
	}
	for _, candidateHost := range hosts {
		addr := net.JoinHostPort(candidateHost, strconvItoa(port))
		for attempt := 0; attempt < 40; attempt++ {
			listener, err = net.Listen("tcp", addr)
			if err == nil {
				actualHost = candidateHost
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if err == nil {
			break
		}
	}
	if err != nil {
		return err
	}
	server := &http.Server{Handler: a.Handler(), ReadHeaderTimeout: 15 * time.Second}
	a.mu.Lock()
	a.server = server
	a.listener = listener
	a.boundHost = actualHost
	a.boundPort = listener.Addr().(*net.TCPAddr).Port
	a.lanExposed.Store(lanGateFor(actualHost))
	a.mu.Unlock()
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		if serveErr := server.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			logf("[http] %v", serveErr)
		}
	}()
	return nil
}

// initialListenHost resolves the startup bind address from the lan_enabled
// setting: LAN access is on by default, only an explicit "false" keeps the
// server loopback-only.
func initialListenHost(lanSetting string) string {
	if strings.EqualFold(strings.TrimSpace(lanSetting), "false") {
		return "127.0.0.1"
	}
	return "0.0.0.0"
}

// Run seeds data, starts background workers and serves HTTP until ctx is cancelled.
func (a *App) Run(ctx context.Context) error {
	if err := a.seedDatabase(); err != nil {
		return err
	}
	targetHost := initialListenHost(a.getSetting("lan_enabled", ""))
	if err := a.switchListener(targetHost); err != nil {
		return err
	}
	a.mu.RLock()
	port := a.boundPort
	a.mu.RUnlock()
	logf("幕光 AI · Go 版已启动：http://127.0.0.1:%d (version %s)", port, a.Version)
	a.startAssetThumbBackfill(ctx)
	<-ctx.Done()
	a.mu.RLock()
	server := a.server
	a.mu.RUnlock()
	if server != nil {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		_ = server.Shutdown(shutdownCtx)
		cancel()
	}
	a.wg.Wait()
	return nil
}
