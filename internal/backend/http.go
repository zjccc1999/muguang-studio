package backend

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/json"
	"errors"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	webassets "github.com/zjccc1999/muguang-studio"
)

//go:embed openapi.json
var openAPIBytes []byte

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
		allowed := map[string]bool{"uploads": true, "outputs": true, "thumbs": true, "audio": true, "covers": true, "tmp": true}
		if clean == "." || clean == "" || !allowed[top] {
			http.NotFound(w, r)
			return
		}
		lowerClean := strings.ToLower(clean)
		for _, blocked := range []string{".svg", ".html", ".htm", ".xhtml", ".xml"} {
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
				if strings.HasPrefix(clean, "assets/") {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				} else {
					w.Header().Set("Cache-Control", "no-cache")
				}
				if ctype := mime.TypeByExtension(filepath.Ext(clean)); ctype != "" {
					w.Header().Set("Content-Type", ctype)
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(data)
				return
			}
			if strings.HasPrefix(r.URL.Path, "/api") || strings.HasPrefix(r.URL.Path, "/media") {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			index, err := fs.ReadFile(webFS, "index.html")
			if err != nil {
				http.NotFound(w, r)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(index)
		})
	} else {
		siteMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			http.NotFound(w, r)
		})
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
			apiMux.ServeHTTP(w, r)
			return
		}
		siteMux.ServeHTTP(w, r)
	})
}

// headerWritten is a lightweight guard; Go's ResponseWriter has no status query,
// so handlers should avoid panicking after writing.
func headerWritten(w http.ResponseWriter) bool { return false }

func randomUUID() string {
	b := make([]byte, 16)
	_, _ = randRead(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	const hexdigits = "0123456789abcdef"
	out := make([]byte, 36)
	j := 0
	for i, v := range b {
		if i == 4 || i == 6 || i == 8 || i == 10 {
			out[j] = '-'
			j++
		}
		out[j] = hexdigits[v>>4]
		out[j+1] = hexdigits[v&0x0f]
		j += 2
	}
	return string(out)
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

func (a *App) networkEnabled() bool {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.boundHost == "0.0.0.0" || a.boundHost == "::"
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
		if err := a.switchListener(target); err != nil {
			logf("[network] rebind to %s failed: %v", target, err)
			_ = a.setSetting("lan_enabled", "false")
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

// Run seeds data, starts background workers and serves HTTP until ctx is cancelled.
func (a *App) Run(ctx context.Context) error {
	if err := a.seedDatabase(); err != nil {
		return err
	}
	lan := a.getSetting("lan_enabled", "")
	initialLan := false
	if lan == "true" || lan == "false" {
		initialLan = lan == "true"
	} else {
		initialLan = a.Host != "" && a.Host != "127.0.0.1" && a.Host != "localhost" && a.Host != "::1"
	}
	targetHost := "127.0.0.1"
	if initialLan {
		targetHost = "0.0.0.0"
	}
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
