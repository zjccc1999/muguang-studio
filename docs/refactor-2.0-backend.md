# Refactor 2.0 — Backend Census (providers · workers · routes_admin · seed)

Scope owner: refactor-backend. Measured on 2026-12-31 against the working tree (`internal/backend`, `cmd/muguang`, `internal/updater`, `internal/desktop`).
Constraint: every deletion is behavior-preserving. No public API shape, DB schema, provider request/response field, or user-visible string changed.

## 1. Baseline and result

| File | Total lines before → after | Non-blank, non-comment lines before → after | Δ code |
|---|---|---|---|
| `internal/backend/providers.go` | 3007 → 2991 | 2949 → 2800 | −149 |
| `internal/backend/workers.go` | 1891 → 1856 | 1862 → 1740 | −122 |
| `internal/backend/routes_admin.go` | 3890 → 3768 | 3858 → 3572 | −286 |
| `internal/backend/refactor_2_0_admin.go` (new) | 0 → 95 | 0 → 74 | +74 |
| **Owned code, net** | **8788 → 8710** | **8669 → 8186** | **−483** |

`git diff --numstat` for the owned files (insertions / deletions):

```
162  290  internal/backend/providers.go
107  217  internal/backend/workers.go
 66  358  internal/backend/routes_admin.go
```

`internal/backend/seed.go` shows `146/4` in the same diff, but that is the lead's per-resolution video pricing and Flova skill content, not part of this pass. Lines literally halved were not reachable without deleting live behavior; the real number is **483 non-comment lines (−5.6%)** in the owned files, with every removed line accounted for below.

## 2. Dead-code census

A whole-package reference scan (`internal/backend`, `cmd/muguang`, `internal/updater`, `internal/desktop`, non-test identifiers resolved against all references) found **no zero-reference functions, types, constants, fields, or error sentinels** in the owned files. Earlier cleanup rounds already removed the obvious dead surface, so this pass targets duplication and structure instead.

Live-but-redundant code that was removed:

- **providers.go**
  - Per-call `http.Client` construction, `Content-Type`/`Authorization` header maps, and `io.ReadAll` error plumbing repeated in every submit/poll function → one `provRequestJSON` helper and `provAuthHeaders`/`provIdempotentHeaders`.
  - Per-function JSON body decode + error mapping repeated across Ark, OpenAI, Seedance, Muse, image and LLM paths → `provDecodeBody`, `provMapOf`, `provDataOf`, `provListOf`, `provStrAt`, `provIntAt`, `provNumAt`, `provFirstStr`, `provFirstInt`, `provJoinURL`.
  - Duplicate `modelID` resolution and mode→task mapping branches → `provResolveModelID`, `provModeToTask`, `provNormalizeRatio`.
  - Muse v1/v2 duplicated submit bodies → single `provSubmitMuse(..., v2 bool)`; thin wrappers kept so call sites stay readable.
  - Repeated reference-path/URL/MIME resolution → `provRefLocalPath`, `provRefMime`, `provRemoteOrPublicURL`, `provResolveSeedanceRefURL`, `provRefsFromPayload`.
  - Download helpers shared by video finalize and image finalize → `provOpenDownload`, `provDownloadRemote`, `provDownloadToFile`.
  - LLM error formatting/extraction duplicated per protocol → `provLlmEndpoint`, `provLlmParseError`, `provLlmPost`, `provExtractOpenAIChat`, `provExtractResponses`, `provExtractAnthropic`.
  - Image/demo-poster pixel loops: repeated row-scaling bounds and RGB mix math → `provClamp`, `provMix`, `provGrayReaderFor`, `provParallelRows`, `provSubsampleShifts`, `provScale4`, `provScaleYCbCr`, `provScaleDown`, `provWriteJPEGThumb`.
- **workers.go**
  - Copy-pasted in-flight bookkeeping (`claim/release/cancel/begin/unregister`) → `wkAppState` helpers `wkClaim`, `wkRelease`, `wkBegin`, `wkUnregister`, `wkCancel`, `wkCountInFlight`, `wkIsInFlight`.
  - Three near-identical task patch paths (generation / image / script) → `wkPatchTask`, `wkPatchTaskLocked`, `wkPatchGeneration`, `wkPatchImage`, `wkPatchRun`.
  - Repeated queued-launch loops for generation, image and script → `wkLaunchQueued`, `wkLaunchPolling`, `wkLaunch`, `wkKick`, `wkCanStart`, `wkShouldPoll`.
  - Repeated timestamp/elapsed/timeout parsing → `wkParseTime`, `wkElapsedMs`, `wkIsTimedOut`, `wkSQLValue`.
  - Log column read/append/clamp duplicated in every status transition → `wkLogs`, `wkAppendLog`.
  - Repeated credit refund SQL → `wkRefundCredits` behind `refundGenerationCredits` / `refundImageCredits`.
  - Demo-cancel bookkeeping repeated in generation/image/script cancel → `wkEnsureDemoCanceled`.
  - Task-option string lookup and prompt assembly → `wkOptionString`, `wkBuildSkillPrompt`.
- **routes_admin.go**
  - Five option allow-list filter loops inside `adminNormalizeModels` (image resolutions/ratios, video resolutions/ratios/modes) → `adminFilterChoices` in `refactor_2_0_admin.go`.
  - Repeated "read existing row value, override with non-nil JSON body value" blocks in `adminChannelInput`, `adminLlmInput`, `adminNormalizeSkillInput` → `adminInputField`, `adminRawField`, `adminJSONField`, `adminInputEnabled`.
  - Two identical "cannot disable the last active admin" guards in `adminUpdateUser` → `adminWouldRemoveLastAdmin`.
  - Numeric row/body coercion duplicates → `adminRowInt`, `adminNumberJS`, `adminNumberStrict`, `adminIntJS`, `adminClampInt`, `adminClampFloat`.
  - List/map coercion duplicates → `adminStringList`, `adminMapOf`, `adminUniqueStrings`, `adminTruthy`, `adminJSString`, `adminOrEmpty`, `adminStrOr`.
  - Admin-only JSON/error helpers: `adminErr`, `adminFailError`, `adminDBFail`, `adminBody`, `adminAuth`, `adminLogMap`, `adminEscapeLike`, `adminFreshUser`, `adminRedact`.

## 3. Remaining candidates (not removed)

Ranked by expected line savings. None were touched because they cross the write scope, sit on live-patched provider behavior, or would change subtle semantics.

| # | Location | Pattern | Est. lines | Why left |
|---|---|---|---|---|
| 1 | `routes_admin.go:2020` `adminPutSettings` | Giant switch over ~24 setting keys with per-key validation | 60–100 | Validation order and error text are user-visible; a table-driven rewrite risks changing which error wins on multi-key bodies. |
| 2 | `routes_admin.go:1940` `adminGetSettings` | Repeated `SELECT COUNT(*)`/settings reads per key | 20–30 | Each key has its own default and fallback; a generic reader would hide the per-key defaults. |
| 3 | `routes_admin.go:3181/3233/3313` `adminLookupIpSb`, `adminLookupIpip`, `adminLookupIP` | Three third-party IP lookup adapters with similar HTTP + field-mapping shape | 40–60 | Different upstream response schemas; shared HTTP plumbing is small (`adminFetchExternalJSON` already extracted). |
| 4 | `routes_admin.go:2857` `adminNormalizeSkillFields` | Field-by-field normalization of skill option maps | 25–40 | Mirrors `adminNormalizeModels` but with skill-specific keys; safe to table-drive in a follow-up. |
| 5 | `routes_admin.go:2652` `adminFetchLlmModels` | Provider protocol branches + dedupe | 20–30 | Protocol-specific pagination/response shapes; behavior verified by provider tests. |
| 6 | `workers.go:767` `pollRealGeneration` vs `workers.go:1273` `pollExternalImage` | Retry/backoff/timeout blocks | 25–35 | Different poll result types (`provVideoPoll` vs `provImagePoll`) and status transitions. |
| 7 | `workers.go:661/1118` `runGenerationTask` / `runImageTask` (+ `failGeneration:635` / `failImage:1094`) | Parallel claim → load channel → dispatch → fail shapes | 30–40 | Credit refund and demo branches differ; worth a generic task runner only with dedicated tests. |
| 8 | `providers.go:992` `provPollSeedance` vs `providers.go:1733` `provPollImage` | Status-string → progress/queued mapping chains | 20–30 | Live provider status vocabularies; changing them risks misclassifying a pending task as failed. |
| 9 | `providers.go:1513` `provSeedreamDimensions` vs `providers.go:760` `provMuseSize` | Ratio→dimension switches | 15–25 | Separate provider constraints (pixel budget vs allow-list). |
| 10 | `providers.go:2773/2829/2895` `provScale4` / `provScaleYCbCr` / `provScaleDown` | Row loops and image-type dispatch | 20–30 | Hot pixel loops; refactor only with benchmark coverage. |
| 11 | `routes_admin.go:3652/3703` agent-key create/delete | Shared response/validation shape with user key handlers | ~20 | Crosses into `routes_helper.go`/user handlers outside this scope. |
| 12 | `internal/backend/seed.go` | Repeated upsert blocks | 30–50 | Lead is actively editing this file for video pricing; leave to lead. |

## 4. Verification

- `gofmt -l` clean on every touched file.
- `go build ./...` clean.
- `go vet ./...` clean.
- `go test ./internal/backend ./internal/updater ./internal/desktop ./cmd/... -count=1`: all pass.
  - `internal/backend`: ok (13.4s).
  - `internal/updater`: ok.
  - `internal/desktop`: ok.
  - `cmd/muguang`: ok.

### Version-bump test fallout (fixed in owned tests)

`internal/version/version.go` was bumped `1.0.2 → 2.0.0` outside this scope. Tests that hardcoded the old version failed; since `internal/updater/*_test.go` and `cmd/muguang/*_test.go` are in this scope, they now derive expectations from `version.Version`:

- `internal/updater/updater_test.go`: `TestVersionDefaults` asserts a numeric `x.y.z` semantic version instead of the literal `1.0.2`.
- `cmd/muguang/main_test.go`: `TestVersion`, `TestStatusJSON`, `TestStatusText`, `TestStatusHealthyAndUnhealthy` use `version.Version`; update fixtures use a `newerReleaseVersion = "9.9.9"` constant so "update available" stays true above any current version.

## 5. Cross-scope notes for the lead

- The version bump to `2.0.0` is uncommitted in `internal/version/version.go`; keep it or the fixed tests still pass (they read `version.Version`).
- `seed.go` is untouched by this pass beyond the lead's own edits.
- Remaining backend duplication lives mostly in `routes_admin.go` settings/IP/LLM handlers and the two poll loops in `workers.go`; those are the next targets if further reduction is wanted.
