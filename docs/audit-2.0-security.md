# 幕光 Studio 2.0 — Security & Authorization Audit

Date: 2026-12-31 · Auditor: audit-security (read-only on source) · Scope: `internal/backend` (all route files, security, providers, agent, extras, canvas), `internal/desktop`, `frontend/src`, uncommitted diff (`git diff -- internal/backend/http.go internal/backend/canvas.go`, `server.go`).
Method: static code walk of every registered route and every auth/ownership predicate; no source modified. Line numbers are from the working tree as audited.

## Summary

| Severity | Count | IDs |
|---|---|---|
| Critical | 2 | C-1, C-2 |
| High | 3 | H-1, H-2, H-3 |
| Medium | 6 | M-1 … M-6 |
| Low | 7 | L-1 … L-7 |

Top risks, in order: (1) the project/generation/skill-run/asset read+update surface has **no ownership predicate at all** — every logged-in creator (and every agent key) can read and modify every other user's workspace; (2) a fresh install boots on `0.0.0.0` with the hard-coded admin `admin@zjccc / zjccc`; (3) the provider download SSRF guard is bypassable by hostname, non-canonical IP literal, and redirect; (4) agent keys inherit (1) with a `write` scope that reaches every row.

---

## Critical

### C-1 · Systemic IDOR across projects, episodes, shots, scripts, generations, image generations, skill runs, assets, costs — CONFIRMED

**Locations**
- `internal/backend/routes_core.go:873` `handleCoreListProjects` — lists all projects with counts; no `owner_id` filter.
- `internal/backend/routes_core.go:976` `handleCoreGetProject` — `requireUser` only.
- `internal/backend/routes_core.go:993` `handleCoreUpdateProject` — any user can PATCH any project's title/synopsis/genre/style/aspectRatio/status/cover.
- `internal/backend/routes_core.go:1103` `handleCoreCreateEpisode`, `:1157` `handleCoreUpdateEpisode`, `:1330` `handleCoreUpdateShot`, `:1507` `handleCoreDuplicateShot` — no owner check (only `DELETE` handlers at `:1080`, `:1208`, `:1483` are admin-gated).
- `internal/backend/routes_core.go:1640` `handleCoreGetScript`, `:1665` `handleCorePutScript`, `:1897` `handleCoreUploadScript` — read/overwrite/upload any project's script (≤200k runes).
- `internal/backend/routes_media.go:816`/`:901` generation list (filters `user_id` only when the caller passes `?userId=`), `:1211` generation get, `:1424` shot generations (checks shot exists only), `:1465`/`:1516` image-generation list (no user filter at all), `:1726` image-generation get, `:3361`/`:3470` skill-run list, `:3633` skill-run get (returns `script_snapshot`), `:3492` skill-run create (any project id, LLM spend on admin's channel).
- `internal/backend/routes_media.go:2991` asset list (global), `:3185` asset PATCH — only `is_system` rows require admin (`:3200`); any user may rename/re-categorize/move any non-system asset.
- `internal/backend/extras.go:382` `projectEpisodeCosts` (`GET /api/projects/{id}/costs`, registered `extras.go:26`) — same pattern.

**What is enforced (for contrast):** cancel/retry/save-asset/delete *do* check ownership or admin — `routes_media.go:1245`, `:1290`, `:1760`, `:1805`, `:2563`, `:3666`, `:3705`; deletes `:1384`, `:2604`, `:3302`, `:3765` are admin-only. The gap is reads and all update/create-in-project paths.

**Mechanism:** handlers call `requireUser`/`mediaAuth` (authentication only). Project-scoped SQL uses the path id directly without `AND owner_id = ?`. `owner_id` is set correctly at creation (`handleCoreCreateProject`), so the data model supports the check — the queries just never apply it.

**Attack scenario:** a `creator` account calls `GET /api/projects`, reads every project including the admin's; `GET /api/projects/{id}/script` and `PUT` to overwrite; `GET /api/generations` / `/api/image-generations` harvests all prompts, outputs and costs; `POST /api/projects/{id}/skill-runs` spends LLM tokens on another user's project; `PATCH /api/assets/{id}` rewrites the shared library. With a self-minted agent key (`read` scope) the same reads work headlessly.

**Status:** CONFIRMED for every endpoint listed. SUSPECTED for `handleMediaGenerationCreate`/`handleMediaImageGenerationCreate` (`routes_media.go:934`, `:1538`) — the create paths were not fully read; they take `shotId`/`projectId` and almost certainly lack an owner check, so a creator can likely queue paid generations against another user's shot (credit charged to caller).

**Fix sketch (diff level):**
```go
// routes_core.go — every project-scoped read/update
func (a *App) coreOwnedProject(r *http.Request, auth *AuthInfo, id int64) (Row, bool) {
    if str(auth.UserRow, "role") == "admin" {
        return a.coreProjectByID(id)
    }
    row, found, err := a.queryRow(
        `SELECT * FROM projects WHERE id = ? AND owner_id = ?`, id, rowInt(auth.UserRow, "id"))
    ...
}
// then in list:  ... WHERE owner_id = ?   (admin: no predicate)
// episodes/shots: JOIN projects p ON p.id = e.project_id AND p.owner_id = ?
```
Generations: `mediaListGenerations` always `AND g.user_id = ?` unless admin; drop the `userId` query override for non-admins. Image generations: add `user_id = ?` to `mediaListImageGenerations`. Skill runs: `JOIN projects p ON p.id = r.project_id AND p.owner_id = ?`. Assets: either treat as global read-only and restrict PATCH to `created_by = ? OR admin`, or add per-owner scoping. Add an HTTP-level test matrix (two creators A/B + admin) asserting 403/404 on every `{id}` route.

---

### C-2 · Default install: hard-coded admin credentials + LAN bind on `0.0.0.0` — CONFIRMED

**Locations**
- `internal/backend/seed.go:287-294` — when `APP_ADMIN_EMAIL`/`APP_ADMIN_PASSWORD` are unset (the default), seeds `admin@zjccc` / `zjccc`; `:295` accepts passwords ≥5 runes.
- `internal/backend/seed.go:317-334` — writes the plaintext password to `<data>/initial-admin.txt` (0600) and never removes it.
- `internal/backend/seed.go:385` — `lan_enabled` default `true`.
- `internal/backend/http.go:618-625` — `initialListenHost` returns `0.0.0.0` for unset/true/garbage `lan_enabled`; `:533` reports LAN enabled.
- `internal/backend/routes_core.go:617-669` — login is the only gate; rate limit is per-IP only (`login:<ip>`, 20/min).

**Mechanism:** the only thing standing between the LAN (Wi-Fi, guest network, port-forward) and full admin is a 5-character dictionary password that is identical on every default install and printed into a file. There is no forced password change (`users` has no must-change flag), no account lockout, no MFA.

**Attack scenario:** attacker on the same network browses to `http://<host>:<port>/`, posts `{"email":"admin@zjccc","password":"zjccc"}` → admin JWT → reads all projects, API keys (masked, but can create channels/agent keys), changes settings, creates new admin accounts.

**Fix sketch:**
```go
// seed.go
password := os.Getenv("APP_ADMIN_PASSWORD")
if password == "" {
    buf := make([]byte, 18); rand.Read(buf)
    password = base64.RawURLEncoding.EncodeToString(buf) // same as demo path :344-351
}
// + users.must_change_password INTEGER DEFAULT 0; set 1 on seed and admin resets;
//   handleCoreLogin returns mustChangePassword; requireUser blocks everything except /api/auth/password when set.
// seed.go:385 / http.go:625: default lan_enabled = false (bind 127.0.0.1) until admin opts in.
```
Also delete `initial-admin.txt` after first successful password change, and refuse `APP_ADMIN_PASSWORD` shorter than 12.

---

## High

### H-1 · Provider download SSRF guard bypass: hostnames, non-canonical IP literals, redirects — CONFIRMED

**Locations**
- `internal/backend/prov_target_guard.go:25-49` `provDownloadTargetAllowed`: only IP-literal hosts are checked; `provHostIsPrivate` (`:83-111`) returns `false` for anything `net.ParseIP` rejects → treated as public.
- `internal/backend/prov_target_guard.go:67-77` `provSameOrSubdomain` allows any subdomain of the channel host.
- `internal/backend/providers.go:1518-1551` `provDownloadRemote` and `:1556-1608` `provDownloadToFile`: guard called once on the original URL; `provClient` (`providers.go:196-213`) builds `&http.Client{Transport: transport, Timeout: ...}` with **no `CheckRedirect`** → default policy follows up to 10 redirects anywhere, including `http://`.
- Callers: `internal/backend/workers.go:942` (video result → file), `:1473` (image result → bytes).

**Bypasses (all CONFIRMED by code reading):**
1. `http://127.0.0.1.nip.io/...`, `http://localtest.me/...`, or an attacker DNS name that re-resolves to `127.0.0.1` / `169.254.169.254` → `provHostIsPrivate` returns false → allowed.
2. `http://2130706433:8787/...` (decimal), `0x7f000001`, `0177.0.0.1`, `127.1` → `net.ParseIP` returns nil → treated public; the OS resolver connects to loopback.
3. Any allowed public URL answering `302 Location: http://127.0.0.1:8787/api/...` → followed, guard never re-run.

**Attack scenario:** the provider/aggregator returns a result URL (or an attacker who can influence the provider account's callback URL, or a MITM on an `http://` channel base) pointing at a hostname/redirect that lands on loopback or `169.254.169.254`; the backend fetches it with the server's network position and writes the body into `outputs/` (readable via `/media/`), or the error text echoes the first 4 KiB (`providers.go:1540`, `:1578`).

**Fix sketch:**
```go
// resolve + connect-time pin
dialer := &net.Dialer{Control: func(network, address string, _ syscall.RawConn) error {
    host, _, _ := net.SplitHostPort(address)
    ip := net.ParseIP(host)
    if ip == nil || adminIsPrivateIP(ip) { return errors.New("blocked private target") }
    return nil
}}
// hostname check before dialing
ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
for _, ip := range ips { if adminIsPrivateIP(ip.Addr) && !sameExactChannelHost { return err } }
// reject non-canonical literals: if net.ParseIP(host)==nil && looksLikeIPv4Literal(host) -> reject
// client.CheckRedirect: re-run provDownloadTargetAllowed on req.URL and cap hops; only https for redirects
```
Apply the same dialer to `provDoRequest` (`providers.go:221-231`) for defense in depth.

### H-2 · Agent API keys inherit C-1 and can write across the whole workspace — CONFIRMED

**Locations**
- `internal/backend/agent.go:32-73` scope map: `read` matches any `GET /projects|assets|generations|image-generations|skill-runs/{id}`; `write` matches `POST /projects|assets|assets/batch`, `POST /projects/{id}/episodes`, `PUT /projects/{id}/script`, `POST /episodes/{id}/shots`, `POST /shots/{id}/duplicate`, `PATCH /{projects|episodes|shots|assets}/{id}`, `POST /image-generations/{id}/save-asset`.
- `internal/backend/agent.go:173-456` `serveAgent` authenticates the key to its owning user (`AuthInfo{UserRow: userRow, Agent: true, Scopes: scopes}`), then forwards to the same handlers.
- `internal/backend/routes_admin.go:4027-4037` any creator can mint a key for themselves with any subset of `read/write/generate` (`adminUniqueScopes` `:3821-3847`).

**Mechanism:** scopes gate *verbs*, not *rows*. Because the core/media handlers do not check ownership (C-1), an agent key minted by a low-privilege creator has the same cross-tenant reach as that creator, and `write` reaches every project/episode/shot/asset. The `agent` flag is correctly rejected by `requireAdmin` (`security.go:276-284`), so admin endpoints are out of reach — the damage is confined to the shared content plane, which is everything that matters.

**Attack scenario:** creator mints `{"scopes":["read","write","generate"]}`, then loops `GET /api/agent/v1/projects/{1..N}`, `PATCH /api/agent/v1/projects/{id}`, `PUT .../script`, `POST .../skill-runs`. Also possible headlessly from a leaked key without a browser.

**Fix sketch:** fixing C-1 fixes H-2 automatically (handlers see `auth.UserRow` = key owner). Add agent-specific tests: key of user B must get 404 on user A's project/generation/skill-run for every regex in `agent.go:32-38`. Consider dropping `PATCH /assets/{id}` and `POST /assets/batch` from `write` for agent keys, and adding a per-key `project_ids` allowlist.

### H-3 · Login brute force: no per-account lockout, per-IP-only throttle, spoofable with `TRUST_PROXY` and cheap over IPv6 — CONFIRMED

**Locations**
- `internal/backend/routes_core.go:617-669` — only `consumeRateLimit("login:"+ip, 20)` (`:619`); no counter keyed by email/account; no exponential backoff; no CAPTCHA/lockout.
- `internal/backend/server.go:720-738` `clientIP` — when `TRUST_PROXY` is non-empty, trusts the **leftmost** `X-Forwarded-For` value verbatim (client-controlled if the proxy appends rather than overwrites, or if the app is reachable directly on the LAN while the proxy is configured).
- `internal/backend/security.go:301-391` rate limiter — fixed 1-minute window, capacity 5000, new keys always admitted and the oldest evicted (see M-2).
- `internal/backend/routes_core.go:720-757` password change — 10/min per user id only.

**Attack scenario:** with C-2's default password this is one request. With a custom admin password: rotate source IPv6 addresses in a `/64` (each is a distinct `login:<ip>` key) → unlimited attempts; or, if `TRUST_PROXY=1`, send a fresh `X-Forwarded-For: 10.x.x.x` per request from a single host. 20/min/IP only slows a single IPv4.

**Fix sketch:**
```go
// key by account as well as IP
emailKey := "login-email:" + sha256hex(lowerEmail)
if ok, _ := a.consumeRateLimit(emailKey, 10); !ok { 429 } // + per-account lockout after N failures for 15 min
// clientIP: take the RIGHT-most untrusted hop (walk XFF right-to-left, skip trusted proxy CIDRs), or
// make TRUST_PROXY a CIDR list and only honour XFF when RemoteAddr is in it.
// limiter: never evict unexpired windows (reject when full, or LRU-evict only expired entries)
```

---

## Medium

### M-1 · Session cookie lacks `Secure` by default, app served over plain HTTP, no HSTS — CONFIRMED
`internal/backend/security.go:240-246` appends `; Secure` only when `COOKIE_SECURE=1`; default transport is HTTP on `0.0.0.0` (`http.go:618-625`). On a LAN, the 7-day JWT is sniffable on Wi-Fi. Fix: when `COOKIE_SECURE` unset, still set `Secure` if `r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https"`; add HSTS on TLS responses; document reverse-proxy TLS as the LAN deployment. Same flags on `clearAuthCookie` (`:248-254`).

### M-2 · Rate limiter eviction allows targeted window reset — CONFIRMED
`internal/backend/security.go:301-391`: capacity 5000, new keys admitted, oldest evicted. An attacker with spoofable IPs (or an IPv6 `/64`) opens 5000 distinct keys to evict a victim's `login:<ip>` / `password:<uid>` / `agent:<keyid>` window. Fix: reject new keys when the map is full of unexpired entries (or evict only expired entries first); add a global per-account bucket independent of IP.

### M-3 · Logout does not revoke the JWT; token is also returned in the login JSON body; 7-day TTL — CONFIRMED
`internal/backend/routes_core.go:671-674` only clears the cookie; `security.go:161-174` signs a 7-day token with no `jti`/session table; `internal/backend/routes_core.go:668` returns `{user, token}` in JSON, so any XSS or a proxy log captures a bearer that stays valid after logout. Password change/reset and disable *do* revoke (via `pwv` at `security.go:205-208, 234` and the `status != "active"` check at `:231`) — keep that. Fix: add `users.token_version` (int) bumped on logout-all, or a `sessions(jti, user_id, expires_at, revoked_at)` table checked in `optionalUserRow`; stop returning the token in the JSON body when the cookie is set; shorten to 24h with sliding renewal.

### M-4 · App shell has no CSP; XSS blast radius is full account takeover — CONFIRMED (sinks absent today)
`internal/backend/http.go:367-368` sets only `X-Content-Type-Options` and `Referrer-Policy` on the SPA; no `Content-Security-Policy` on HTML (`/media/` does set one at `:305-306`). Frontend currently has no `dangerouslySetInnerHTML`/`innerHTML`/`eval`; the only user-data anchors are `frontend/src/pages/ImageStudioPage.tsx:645` and `frontend/src/pages/admin/AdminImages.tsx:113` (`href={imageUrl} target="_blank" rel="noreferrer"`), and `imageUrl` is server-derived (`/media/...`). React 18 neutralizes `javascript:` hrefs. Risk is future-proofing plus the token-in-JSON from M-3. Fix: send `Content-Security-Policy: default-src 'self'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'` on HTML responses; validate `imageUrl` starts with `/media/` or `https://` before rendering as `href`.

### M-5 · Admin-only server-side fetch of arbitrary URLs without the provider guard — CONFIRMED
`internal/backend/routes_admin.go:2856` `adminFetchLlmModels` (base URL from request body), `:3462` `adminFetchExternalJSON` (used by channel test `:1156` and IP lookup), `:2944-3006` LLM test — all call `provClient(provProxyFor(a, nil), timeout)` with no `provDownloadTargetAllowed`. Admin-only, so this is defense-in-depth / CSRF-amplification only (admin cookie + POST: the CSRF middleware `http.go:386-399` requires an `Origin` header and checks it, so cross-site form posts are rejected; requests without `Origin` pass but browsers send `Origin` on cross-origin POST). Fix: run the same resolved-IP guard (H-1 fix) on admin fetches, or explicitly allow-list loopback for local LLM endpoints via a setting.

### M-6 · Upload validation trusts the extension at parse time; content sniffing happens later — SUSPECTED
`internal/backend/routes_media.go:2754-2878` `mediaParseMultipart`: accepts a file if `mediaAllowedExt[ext]` **or** `mediaMimeExt[mime]` matches; stored name is random (`%d_%s%s`, `newID("f")`, `O_EXCL`, 0644), so no traversal. It rejects `.svg` and any mime containing `svg`. An `.jpg` file containing HTML/JS is stored as `.jpg`; `/media/` mitigates with `nosniff`, `Content-Security-Policy: default-src 'none' … sandbox` and a `.svg/.html/.htm/.xhtml/.xml` suffix block (`http.go:268-316`). `mediaSaveUploadedAsset`/`mediaInspectUploadedImage` (`routes_media.go:2892`) do magic-byte detection for the image-asset path, but I did not confirm every upload path routes through it. Residual risk: `.mp4`/`.webm`/`.mp3` served inline from the app origin if a browser sniffs — mitigated by `nosniff`. Fix: sniff magic bytes for every upload in `mediaParseMultipart` before persisting and derive the stored extension from the sniffed type; force `Content-Disposition: attachment` for anything that is not an allow-listed raster/video/audio MIME.

---

## Low

- **L-1 · Weak password policy** — `routes_core.go:720-757` and `routes_admin.go:1424` require only ≥8 runes; seed accepts ≥5 (`seed.go:295`); no breach list, no reuse check, no forced change on admin-created accounts or seeded admin. Fix: ≥12 runes, reject top-N common passwords, `must_change_password` flag on admin-created/reset accounts.
- **L-2 · Legacy compatibility paths weaken revocation** — `security.go:234` accepts tokens with no `pwv` claim until expiry (only tokens minted before this claim existed); `security.go:108-142` `decryptSecret` returns any value without the `v1:` envelope unchanged (legacy plaintext API keys). Fix: after a grace period reject tokens without `pwv`; migrate legacy keys on boot and reject non-`v1:` values.
- **L-3 · `initial-admin.txt` persists** — `seed.go:317-334` writes the plaintext default password to disk (0600) and nothing deletes it after first login. Fix: remove on password change, or don't write it when a random password is generated and only show once in the console.
- **L-4 · `allow_registration` setting is dead** — `seed.go:380`, `routes_admin.go:2081`, `models.go:279` expose it, but no `/api/auth/register` route exists (`routes_core.go:61-96`). Good: no self-registration surface. Either implement it behind admin toggle + invite/rate limit, or remove the toggle to avoid a false sense of control.
- **L-5 · Provider error text stored in activity logs** — `routes_admin.go:1181`, `:3006` log the provider's response message into `activity_logs.detail`, visible to admins via `/api/admin/logs`. Could echo request URLs or fragments of provider errors. `logActivity` never logs API keys/tokens (verified all 23 call sites) — keep it that way; truncate provider messages and redact `Bearer`/`sk-` patterns.
- **L-6 · Desktop wrapper has no embedded webview/IPC** — `internal/desktop/appwindow_windows.go:169-178` launches Edge/Chrome in `--app=<url>` with an isolated `--user-data-dir` (`:109-114`); no Node integration, no custom protocol handler, no privileged bridge to attack. Residual: PATH fallback (`:151-155`) could pick a planted `msedge.exe` in a writable PATH entry; prefer absolute Program Files paths only. URL comes from internal config, not user input.
- **L-7 · Disabled-account message after password verification** — `routes_core.go:617-669` returns "账号已被停用" only after a correct password, and unknown emails run a dummy scrypt (`coreDummyPasswordHash`) for timing equalization — solid. Keep the message generic ("邮箱或密码错误，或账号已停用") if you want to hide account state entirely.

---

## Route-by-route ownership matrix (condensed)

| Area | Route(s) | Check today | Verdict |
|---|---|---|---|
| Auth | login/logout/me/profile/password | credential + per-IP/per-user rate limit | solid except H-3, M-1, M-3 |
| Projects | list/get/patch | `requireUser` only | **C-1** |
| Projects | delete | admin | solid |
| Episodes/Shots | create/update/duplicate | `requireUser` only | **C-1** |
| Episodes/Shots | delete | admin | solid |
| Script | get/put/upload | `requireUser` only | **C-1** |
| Generations | list/get/shot list | none (auth only) | **C-1** |
| Generations | cancel/retry/save-asset | owner or admin (`:1245,:1290,:1760,:1805,:2563`) | solid |
| Generations | delete | admin | solid |
| Image generations | list/get | none | **C-1** |
| Skill runs | list/get/create | none | **C-1** |
| Skill runs | cancel/retry | owner or admin (`:3666,:3705`) | solid |
| Assets | list/upload/batch/patch | auth only; PATCH admin only for `is_system` | **C-1** (patch), global by design (read) |
| Assets | delete | admin | solid |
| Costs | `GET /api/projects/{id}/costs` | auth only | **C-1** |
| Canvases | list/create/get/patch/delete/duplicate | `user_id` predicate (`canvas.go:98`) | solid |
| Agent keys (user) | list/create/delete | own `user_id` (`routes_admin.go:4046`) | solid |
| Agent keys (admin) | list/create/delete | `adminAuth` | solid |
| Agent API | `/api/agent/v1/*` | token hash + scopes regex + owner status + 180/min | scope ok, rows **H-2** |
| Admin | all `/api/admin/*` | `adminAuth` (`routes_admin.go:351-360`) on every handler (verified 30+ handlers) | solid |
| Media | `GET /media/*` | none | L/M-5 (public by URL) |
| Updater | check/download | admin, https-only, host allow-list, SHA-256 verified, auth stripped on cross-host redirect | solid |
| Extras | open-config-dir | admin | solid |

## Canvas CRUD + uncommitted diff review

- `internal/backend/canvas.go` is **solid**: every `{id}` handler goes through `canvasOwned` (`:97-108`, `WHERE id = ? AND user_id = ?`); list/create/duplicate all key on `auth.UserRow.id`; per-user cap 60 (`:12-13`, checked at `:143`, `:262`); `canvasEncodeData` (`:50-60`) requires a JSON object and enforces 2 MiB after `json.Marshal`; all SQL is parameterized; title is trimmed/newline-stripped/truncated to 60 runes (`:40-47`); PATCH builds `sets` only from a fixed column list (`:197-209`); responses are JSON-encoded (`json.RawMessage` re-emits validated JSON). Request bodies go through `readJSONMap` → 3 MiB cap (`server.go:750`), consistent with the 2 MiB doc cap. Routes are cookie/agent-context auth via `mediaAuth` (`routes_media.go:111-116`), and agent keys cannot reach `/api/canvases` because `serveAgent` only serves the `/api/agent/v1` prefix. No injection sink found. Minor: `canvasOwned` uses `mediaAuth`, so a future agent route could reach canvases only if added to the agent regexes — keep canvases out of `agentReadIDPattern`.
- `git diff -- internal/backend/http.go`: one line — `a.registerCanvasRoutes(apiMux)` at `http.go:263`. No middleware/order change; canvas routes sit behind the same API mux (auth handler, CSRF middleware, security headers).
- `git diff -- internal/backend/server.go`: adds `preparedStmtCache` (`server.go:449-…`) keyed by exact SQL text, bounded at 768, invalidated when `*sql.DB` changes. All callers pass parameterized SQL, so caching text does not introduce injection; confirm the cache is never fed interpolated user input (grep `prepare(` callers before merge). `server.go` is outside the requested diff scope but is in the working tree.

## What is already solid (do not regress)

- **Password hashing:** scrypt N=16384 r=8 p=1, 16-byte random salt, constant-time compare (`security.go:50-77`).
- **JWT:** hand-rolled HS256, header ignored (no alg-confusion), `hmac.Equal`, `exp` enforced, `pwv` binds token to current password hash so password change/reset revokes (`security.go:161-208, 234`); disabled users rejected on every request (`security.go:231`); admin role read from DB row each request, so demotion is immediate (`security.go:276-284`).
- **Cookies:** `HttpOnly; SameSite=Lax; Path=/` (`security.go:240-246`) — good CSRF baseline; plus Origin check on cookie-auth non-GET requests (`http.go:386-399`).
- **No self-registration route**; users are admin-created only; email uniqueness enforced; last active admin cannot be demoted/disabled/deleted; self-delete blocked (`routes_admin.go:1544-1569, 1627-1646`).
- **Secrets at rest:** AES-256-GCM with random 12-byte IV, `v1:` envelope, master key 0600 or `APP_SECRET` env (`security.go:29-142`); channel/LLM listings return only `hasApiKey` + hint (`models.go:55, 213`); no API key/token in any `logActivity` call.
- **Agent keys:** 256-bit random `mgk_` token, only SHA-256 hash stored, 12-char prefix shown once, optional expiry, `revoked_at` checked per request, owner must be active, 180/min per key, idempotency keys with bounded body and 7-day retention (`routes_admin.go:3849-3902`, `agent.go:173-456`). `agent` identities are rejected by `requireAdmin`.
- **`/media/` static serving:** path clean + top-dir allow-list + suffix block list (`.svg/.html/.htm/.xhtml/.xml`) + `Lstat` regular-file check + `EvalSymlinks` containment (`http.go:268-316`); `nosniff`; `CSP default-src 'none'; sandbox`.
- **Uploads:** streaming multipart parser with field/size caps, 250 MiB file cap, randomized stored filename, `O_EXCL`, `.svg` rejected; save-image-to-asset re-checks `succeeded`/not expired, path containment via `EvalSymlinks`, ≤100 MiB, magic-byte image detection (`routes_media.go:2363-2550, 2754-2878`).
- **Updater download:** admin-only, https-only, GitHub host allow-list, 64-hex SHA-256 from the release API required and verified on the downloaded bytes, 512 MiB cap, redirect handler re-checks https and strips `Authorization` cross-host, path prefix check (`extras.go:200-338`). No archive extraction in the backend (download-only), so no zip-slip surface here.
- **Rate limiter exists** for login (20/min/IP), password change (10/min/user), agent (180/min/key) with `Retry-After` (`security.go:382-391`).
- **Body limits:** `readJSON` caps at 3 MiB (`server.go:750`); canvas caps 2 MiB doc; script 200k runes; multipart caps fields.
- **Desktop wrapper:** browser `--app` mode with isolated profile, no embedded webview or IPC bridge (`internal/desktop/appwindow_windows.go`).
- **Frontend:** no `dangerouslySetInnerHTML`/`innerHTML`/`eval`; token kept in HttpOnly cookie (only a script draft in `sessionStorage`); two `target="_blank" rel="noreferrer"` anchors on server-derived media URLs.
- **Existing security tests** already in tree: `security_audit_test.go`, `security_audit_helpers_test.go`, `audit_probe_test.go`, `lead_hardening_test.go`, `bounds_audit_test.go`, `go_security_edge_test.go`, `canvas_test.go` — extend them rather than replacing.

## What lead must fix immediately

1. **C-1 / H-2** — ownership predicates on every project-scoped read/update and on generation/image-generation/skill-run/asset queries; add the two-user + admin route matrix test. This is the single largest exposure and cannot ship as-is.
2. **C-2** — remove hard-coded `admin@zjccc / zjccc`; random one-time admin password or required `APP_ADMIN_PASSWORD` (≥12); default bind `127.0.0.1`; forced password change flag.
3. **H-1** — resolve-and-pin SSRF guard (dialer `Control` + `CheckRedirect` re-validation + reject non-canonical IPv4 literals) on `provDownloadRemote`/`provDownloadToFile` and `provDoRequest`.
4. **H-3** — per-account login throttle/lockout; stop trusting leftmost XFF unless `RemoteAddr` is a configured proxy.
5. **M-1 / M-3** — `Secure` cookie when TLS, HSTS, and a logout/session revocation mechanism (`token_version` or `jti` table); stop returning the JWT in the login JSON body.

## Regression tests to add

- `TestOwnershipMatrix`: for each `{id}` route in `routes_core.go`, `routes_media.go`, `extras.go`, create project/generation/asset as user A, call as user B (expect 403/404) and as admin (expect 200), and as B's agent key (expect 404). Cover `GET/PATCH /api/projects/{id}`, `GET/PUT /api/projects/{id}/script`, `POST /api/projects/{id}/episodes|skill-runs`, `GET /api/generations/{id}`, `GET /api/image-generations/{id}`, `GET /api/skill-runs/{id}`, `PATCH /api/assets/{id}`, `GET /api/projects/{id}/costs`.
- `TestProvTargetGuard`: table of `127.0.0.1.nip.io`, `2130706433`, `0x7f000001`, `0177.0.0.1`, `127.1`, `[::ffff:127.0.0.1]`, `169.254.169.254`, plus an `httptest` redirector returning `302 → 127.0.0.1` — all must be rejected.
- `TestLoginAccountThrottle`: 10 wrong passwords for one email from 10 different IPs → 429/lockout.
- `TestLogoutRevokesToken`: login, logout, replay bearer → 401.
- `TestSeedAdminRequiresEnv`: fresh DB without `APP_ADMIN_PASSWORD` must not yield a predictable password.
