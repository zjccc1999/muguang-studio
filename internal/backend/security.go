package backend

import (
	"container/list"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/scrypt"
)

const authCookieName = "mg_token"

func (a *App) initSecurity() error {
	secret := strings.TrimSpace(os.Getenv("APP_SECRET"))
	if len(secret) < 16 {
		keyFile := filepath.Join(a.DataDir, "master.key")
		if data, err := os.ReadFile(keyFile); err == nil && strings.TrimSpace(string(data)) != "" {
			secret = strings.TrimSpace(string(data))
			if len(secret) < 16 {
				return errors.New("data/master.key 过短，至少需要 16 个字符")
			}
			_ = os.Chmod(keyFile, 0o600)
		} else {
			secret = randomHex(48)
			if err := os.WriteFile(keyFile, []byte(secret), 0o600); err != nil {
				return err
			}
		}
	}
	a.Secret = secret
	return nil
}

func hashPassword(password string) (string, error) {
	saltBytes := make([]byte, 16)
	if _, err := rand.Read(saltBytes); err != nil {
		return "", err
	}
	salt := hex.EncodeToString(saltBytes)
	hash, err := scrypt.Key([]byte(password), []byte(salt), 16384, 8, 1, 64)
	if err != nil {
		return "", err
	}
	return "scrypt$" + salt + "$" + hex.EncodeToString(hash), nil
}

func verifyPassword(password, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 3 || parts[0] != "scrypt" {
		return false
	}
	expected, err := hex.DecodeString(parts[2])
	if err != nil || len(expected) != 64 {
		return false
	}
	candidate, err := scrypt.Key([]byte(password), []byte(parts[1]), 16384, 8, 1, 64)
	if err != nil || len(candidate) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare(candidate, expected) == 1
}

func (a *App) deriveKey() []byte {
	sum := sha256.Sum256([]byte("muguang:" + a.Secret))
	return sum[:]
}

func (a *App) encryptSecret(plain string) string {
	if plain == "" {
		return ""
	}
	block, err := aes.NewCipher(a.deriveKey())
	if err != nil {
		return ""
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return ""
	}
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		return ""
	}
	ciphertext := gcm.Seal(nil, iv, []byte(plain), nil)
	// Go's Seal appends the tag at the end; Node stores tag separately.
	tagStart := len(ciphertext) - gcm.Overhead()
	data := ciphertext[:tagStart]
	tag := ciphertext[tagStart:]
	return "v1:" + base64.StdEncoding.EncodeToString(iv) + ":" + base64.StdEncoding.EncodeToString(tag) + ":" + base64.StdEncoding.EncodeToString(data)
}

func (a *App) decryptSecret(stored string) string {
	if stored == "" {
		return ""
	}
	if !strings.HasPrefix(stored, "v1:") {
		return stored
	}
	parts := strings.Split(stored, ":")
	if len(parts) != 4 {
		return ""
	}
	iv, err1 := base64.StdEncoding.DecodeString(parts[1])
	tag, err2 := base64.StdEncoding.DecodeString(parts[2])
	data, err3 := base64.StdEncoding.DecodeString(parts[3])
	if err1 != nil || err2 != nil || err3 != nil {
		return ""
	}
	block, err := aes.NewCipher(a.deriveKey())
	if err != nil {
		return ""
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return ""
	}
	if len(iv) != gcm.NonceSize() || len(tag) != gcm.Overhead() {
		return ""
	}
	ciphertext := append(append([]byte{}, data...), tag...)
	plain, err := gcm.Open(nil, iv, ciphertext, nil)
	if err != nil {
		return ""
	}
	return string(plain)
}

func keyHint(key string) string {
	clean := strings.TrimSpace(key)
	if clean == "" {
		return ""
	}
	runes := []rune(clean)
	if len(runes) <= 2 {
		return "••••"
	}
	if len(runes) <= 8 {
		return string(runes[:2]) + "••••"
	}
	return string(runes[:5]) + "••••" + string(runes[len(runes)-4:])
}

func b64url(data []byte) string { return base64.RawURLEncoding.EncodeToString(data) }

func (a *App) signToken(user Row) (string, error) {
	header := b64url([]byte(`{"alg":"HS256","typ":"JWT"}`))
	now := time.Now().Unix()
	claims := map[string]any{"sub": rowInt(user, "id"), "role": str(user, "role"), "email": str(user, "email"), "iat": now, "exp": now + 7*86400}
	if passwordHash := str(user, "password_hash"); passwordHash != "" {
		claims["pwv"] = passwordVersion(passwordHash)
	}
	payloadBytes, _ := json.Marshal(claims)
	payload := b64url(payloadBytes)
	signing := header + "." + payload
	mac := hmac.New(sha256.New, []byte(a.Secret))
	_, _ = mac.Write([]byte(signing))
	return signing + "." + b64url(mac.Sum(nil)), nil
}

func (a *App) verifyToken(token string) (map[string]any, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, false
	}
	mac := hmac.New(sha256.New, []byte(a.Secret))
	_, _ = mac.Write([]byte(parts[0] + "." + parts[1]))
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !hmac.Equal(sig, mac.Sum(nil)) {
		return nil, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, false
	}
	var claims map[string]any
	if err := json.Unmarshal(payload, &claims); err != nil {
		return nil, false
	}
	if exp, ok := int64Value(claims["exp"]); !ok || exp <= time.Now().Unix() {
		return nil, false
	}
	return claims, true
}

// passwordVersion binds a session token to the password hash it was issued
// against, so admin password resets and self-service password changes revoke
// sessions minted after this claim was introduced. Legacy tokens without pwv
// remain valid until expiry.
func passwordVersion(passwordHash string) string {
	sum := sha256.Sum256([]byte(passwordHash))
	return hex.EncodeToString(sum[:8])
}

func authToken(r *http.Request) string {
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	}
	if cookie, err := r.Cookie(authCookieName); err == nil {
		return cookie.Value
	}
	return ""
}

func (a *App) optionalUserRow(r *http.Request) Row {
	token := authToken(r)
	if token == "" {
		return nil
	}
	claims, ok := a.verifyToken(token)
	if !ok {
		return nil
	}
	id, _ := int64Value(claims["sub"])
	row, found, err := a.queryRow("SELECT * FROM users WHERE id = ?", id)
	if err != nil || !found || str(row, "status") != "active" {
		return nil
	}
	if version, ok := claims["pwv"].(string); ok && version != "" && version != passwordVersion(str(row, "password_hash")) {
		return nil
	}
	return row
}

func (a *App) setAuthCookie(w http.ResponseWriter, token string) {
	value := authCookieName + "=" + token + "; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax"
	if os.Getenv("COOKIE_SECURE") == "1" {
		value += "; Secure"
	}
	w.Header().Add("Set-Cookie", value)
}

func (a *App) clearAuthCookie(w http.ResponseWriter) {
	value := authCookieName + "=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax"
	if os.Getenv("COOKIE_SECURE") == "1" {
		value += "; Secure"
	}
	w.Header().Add("Set-Cookie", value)
}

type AuthInfo struct {
	UserRow Row
	User    map[string]any
	Agent   bool
	Scopes  []string
	KeyRow  Row
}

func (a *App) requireUser(w http.ResponseWriter, r *http.Request) (*AuthInfo, bool) {
	if info := authInfoFromContext(r); info != nil {
		return info, true
	}
	row := a.optionalUserRow(r)
	if row == nil {
		a.fail(w, 401, "登录状态已失效，请重新登录")
		return nil, false
	}
	return &AuthInfo{UserRow: row, User: mapUser(row)}, true
}

func requireAdmin(auth *AuthInfo, w http.ResponseWriter) bool {
	if auth == nil || auth.Agent || str(auth.UserRow, "role") != "admin" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(403)
		_, _ = w.Write([]byte(`{"error":"需要管理员权限"}`))
		return false
	}
	return true
}

// Rate limiter for login and agent requests.
//
// Design: a map for O(1) lookup plus a FIFO queue for eviction. Every window has
// the same TTL, so insertion order equals expiry order, and retiring the queue
// head is therefore both the oldest and the earliest-expiring window in O(1).
//
// Why not sort by resetAt (the previous implementation): the clock is quantised
// to roughly 500µs on virtualised hosts, so thousands of windows share one
// timestamp; choosing "the smallest resetAt" then resolves ties by map iteration
// order, evicting a still-active window and silently refilling that client's
// quota. FIFO removes the timestamp comparison from the eviction path entirely.
//
// A new key is always admitted: when the table is full the head is retired. The
// limiter must never refuse admissions wholesale, or one flood of distinct keys
// would lock every subsequent client out of the rate-limited surface.
type rateWindow struct {
	count int
	reset time.Time
	key   string
	elem  *list.Element
}

const (
	rateLimiterCapacity = 5000
	rateWindowTTL       = time.Minute
)

type rateLimiter struct {
	mu       sync.Mutex
	windows  map[string]*rateWindow
	fifo     *list.List // of *rateWindow; oldest insertion at the front
	capacity int
}

func newRateLimiter(capacity int) *rateLimiter {
	if capacity < 1 {
		capacity = 1
	}
	return &rateLimiter{
		windows:  make(map[string]*rateWindow, capacity),
		fifo:     list.New(),
		capacity: capacity,
	}
}

func (rl *rateLimiter) consume(key string, limit int) (bool, int) {
	now := time.Now()
	rl.mu.Lock()
	defer rl.mu.Unlock()

	if w := rl.windows[key]; w != nil && !now.Before(w.reset) {
		// Expired on access: retire it and treat this call as the first one.
		if w.elem != nil {
			rl.fifo.Remove(w.elem)
		}
		delete(rl.windows, key)
	}
	w := rl.windows[key]
	if w == nil {
		// Reap expired heads first; insertion order == expiry order, so the
		// dead ones are contiguous at the front.
		for front := rl.fifo.Front(); front != nil; front = rl.fifo.Front() {
			head := front.Value.(*rateWindow)
			if now.Before(head.reset) {
				break
			}
			rl.fifo.Remove(front)
			delete(rl.windows, head.key)
		}
		// Still full of live windows: retire exactly the oldest insertion
		// (deterministic). A new key is never refused.
		if rl.fifo.Len() >= rl.capacity {
			if front := rl.fifo.Front(); front != nil {
				head := front.Value.(*rateWindow)
				rl.fifo.Remove(front)
				delete(rl.windows, head.key)
			}
		}
		w = &rateWindow{reset: now.Add(rateWindowTTL), key: key}
		w.elem = rl.fifo.PushBack(w)
		rl.windows[key] = w
	}
	w.count++ // a hit never moves the queue position: FIFO, not LRU
	if w.count <= limit {
		return true, 0
	}
	retry := int(time.Until(w.reset).Seconds()) + 1
	if retry < 1 {
		retry = 1
	}
	return false, retry
}

// processRateLimiter backs the package-level consumeRateLimit.
var processRateLimiter = newRateLimiter(rateLimiterCapacity)

func consumeRateLimit(key string, limit int) (bool, int) {
	return processRateLimiter.consume(key, limit)
}

func (a *App) consumeRateLimit(key string, limit int) (bool, int) {
	if a.rateLimiter != nil {
		return a.rateLimiter.consume(key, limit)
	}
	return processRateLimiter.consume(key, limit)
}

// rateLimiterWindowCount returns the process limiter's live window count under
// the same mutex consume() holds, so the reading is exact.
func rateLimiterWindowCount() int {
	processRateLimiter.mu.Lock()
	defer processRateLimiter.mu.Unlock()
	return len(processRateLimiter.windows)
}

func isUserUUID(v string) bool {
	if len(v) < 4 || len(v) > 8 {
		return false
	}
	for i := 0; i < len(v); i++ {
		if v[i] < '0' || v[i] > '9' {
			return false
		}
	}
	return true
}

func normalizeUserUUID(v string) (string, error) {
	v = strings.TrimSpace(v)
	if !isUserUUID(v) {
		return "", errors.New("用户 ID 需为 4–8 位数字")
	}
	return v, nil
}

func (a *App) generateUserUUID() (string, error) {
	for length := 4; length <= 8; length++ {
		min := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(length-1)), nil)
		max := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(length)), nil)
		span := new(big.Int).Sub(max, min)
		for attempt := 0; attempt < 128; attempt++ {
			n, err := rand.Int(rand.Reader, span)
			if err != nil {
				return "", err
			}
			candidate := new(big.Int).Add(min, n).String()
			row, found, err := a.queryRow("SELECT id FROM users WHERE uuid = ?", candidate)
			if err != nil {
				return "", err
			}
			if !found || row == nil {
				return candidate, nil
			}
		}
	}
	return "", fmt.Errorf("无法生成唯一用户 ID，请减少用户数量或手动指定")
}
