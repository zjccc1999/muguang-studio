# Frontend audit — 2.0 (correctness, async, state, contract, performance, a11y)

Audited: 2026-12-31 16:22–16:30 (Asia/Shanghai), read-only on source. Scope: `frontend/src` (React 19.1.1 + Vite 7.1.4 + TypeScript 5.9.2, react-router-dom 7.8.2, lucide-react 0.511.0, recharts 3.1.2) spot-checked against the Go handlers in `internal/backend`.

> **Baseline note.** Teammates were editing `frontend/src/pages/StudioPage.tsx`, `styles/studio.css`, `components/Shells.tsx`, `pages/admin/AdminSettings.tsx` while this audit ran. All `StudioPage.tsx` line numbers below refer to the committed baseline (`git show HEAD:frontend/src/pages/StudioPage.tsx`); the other modified files are cited only where the logic is unchanged. New untracked files (`components/RefPreview.tsx`, `styles/ref-preview.css`, `components/canvas/*`, `components/studio/MentionPromptEditor.tsx`, `components/studio/RefShelfStrip.tsx`) were inspected in their working-tree state at 16:28 and their findings must be re-checked after the merge.

## Summary

| Severity | Count | IDs |
|---|---|---|
| Critical | 1 | C-1 |
| High | 4 | H-1 … H-4 |
| Medium | 10 | M-1 … M-10 |
| Low | 14 | L-1 … L-14 |
| **Total** | **29** | |

Immediate blockers: **C-1** (typecheck fails, `npm run build` is dead), **H-1** (image history can be overwritten by an older response), **H-2** (video regenerate is non-atomic and yanks the active shot), **H-3** (script drafts lost on navigation), **H-4** (drafts of non-active shots are not protected by the leave guards), **M-7/M-8** (`RefPreview` new component: error loop + z-index over modals).

## Critical

### C-1 — `RefPreview.tsx` reads `width`/`height` that `AssetRef` does not have; typecheck and build fail
- **Where:** `frontend/src/components/RefPreview.tsx:27` (four errors at columns 42, 56, 83, 97). Type: `AssetRef` in `frontend/src/types.ts` has no `width`/`height`.
- **Status:** CONFIRMED — `npx tsc --noEmit` exits 2 at 16:25, 16:27 and 16:28 with:
  ```
  src/components/RefPreview.tsx(27,42): error TS2339: Property 'width' does not exist on type 'AssetRef'.
  src/components/RefPreview.tsx(27,56): error TS2339: Property 'height' does not exist on type 'AssetRef'.
  ```
- **Impact:** `frontend/scripts/build.mjs` runs `tsc --noEmit` before `vite build`, so `npm run build` and the embedded `webdist` pipeline are broken by the new component. Dev mode still serves it.
- **Fix sketch:**
  ```ts
  // types.ts
  export type AssetRef = { /* …existing… */ width?: number; height?: number };
  // refMedia.tsx assetToRef / normalizeRef: carry width/height when the API provides them
  // or RefPreview.tsx:27
  const w = (item as AssetRef & { width?: number }).width;
  const h = (item as AssetRef & { height?: number }).height;
  if (item.mediaType === 'image' && w && h) parts.push(`${w}×${h}`);
  ```
  Verify whether `/api/assets` returns pixel dimensions at all; if not, drop the dimension segment instead of widening the type with fields nothing populates.

## High

### H-1 — Image history has no request sequencing: stale responses overwrite newer state
- **Where:** `frontend/src/pages/ImageStudioPage.tsx:207-245` (`loadHistory`), called from initial load (247-260), the 2.6 s poll (262-265), the refresh button (730), and post-mutation callbacks. No `useRequestSeq`, no `AbortController`, no ticket.
- **Status:** CONFIRMED (code path); race window depends on latency.
- **Mechanism / repro:** two `loadHistory` calls overlap (e.g. poll tick at t0, user clicks delete/retry which triggers a non-silent reload at t1, or manual refresh). If the t0 response arrives last it runs `setGenerations(merged)` (223) and `setStats(nextStats)` (233) with the older list — the just-created/just-deleted row and stats revert until the next tick. `finally { setHistoryLoading(false) }` (244) also clears the loading flag for an older silent request while a newer manual refresh is still in flight. `selectedId` reconciliation (242) runs against whichever list arrived last.
- **Impact:** rows flicker back, stats jump backwards, selection can move to the wrong item; with a finished task the stale list can re-show `processing` (poll keeps running) or drop a new task entirely (see M-2).
- **Fix sketch:**
  ```ts
  const seq = useRequestSeq();
  async function loadHistory(silent = false) {
    const ticket = seq.begin();
    if (!silent) setHistoryLoading(true);
    try {
      const res = await api<…>('/image-generations?limit=80');
      if (!seq.isLatest(ticket)) return;
      // …existing merge…
    } catch (e) { if (!silent && seq.isLatest(ticket)) notify(e.message, 'error'); }
    finally { if (seq.isLatest(ticket)) setHistoryLoading(false); }
  }
  ```
  `useRequestSeq` already exists in `frontend/src/hooks.ts:47-52` and is used by `TasksPage`/`ImageTasksPage`; reuse it here.

### H-2 — Video "regenerate" is a non-atomic duplicate → patch → refetch → POST chain; it also overrides the user's shot selection
- **Where:** `frontend/src/pages/StudioPage.tsx:564-599` (baseline HEAD). `duplicate` at 567, `patch` at 569, draft deletion at 572-573, `api('/projects/…')` at 574, `chooseShot(savedRes.shot, episodeId, channels)` at 576, `POST /generations` at 582, `patchShotStatus(targetShotId,'generating')` at 599.
- **Status:** CONFIRMED.
- **Mechanism / repro:**
  1. `POST /shots/{id}/duplicate` succeeds → `POST /generations` fails (402 insufficient credits, 400 model mismatch after admin change, network drop). Result: a duplicate shot was created and patched, the user was force-switched to it at 576 (`chooseShot`), old drafts were deleted (572-573), and the UI shows a generation error on a shot the user never asked to create. The original shot keeps its old saved version; the edited prompt now lives only on the duplicate.
  2. `patch` fails after `duplicate` succeeded → catch shows the error but `detail` was never refreshed, so the orphan duplicate is invisible until a full reload; `shotDraftsRef` for the old shot still exists (delete not reached), so no draft loss, but the server has an unexpected extra shot.
  3. `chooseShot` at 576 runs unconditionally after several awaits. If the user clicked another shot (or another episode) while duplicate/patch/refetch were in flight, the selection is snapped back to the new duplicate; the generation that follows (582) lands on a shot the user is no longer looking at.
- **Fix sketch:**
  ```ts
  let duplicated: { shot: Shot } | null = null;
  try {
    duplicated = await post(`/shots/${shotId}/duplicate`);
    const savedRes = await patch<{ shot: Shot }>(`/shots/${duplicated.shot.id}`, snapshot);
    targetShotId = duplicated.shot.id; targetCode = savedRes.shot.code;
    const res = await post<{ generation: Generation }>('/generations', { … });
    // only now mutate local state
    delete shotDraftsRef.current[shotId]; delete draftVersionsRef.current[shotId];
    if (activeShotIdRef.current === shotId) chooseShot(savedRes.shot, episodeId, channels);
    …
  } catch (e) {
    if (duplicated) { void refreshDetail(); }   // make the orphan visible, or DELETE it on failure
    throw e;
  }
  ```
  Better still: make the backend accept `duplicateAndGenerate` or create the generation on a new shot in one transaction; if not possible, delete the duplicate when the POST fails and never call `chooseShot` before the POST succeeds.

### H-3 — Script workbench: unsaved script edits are silently lost on navigation; no client-side length cap
- **Where:** `frontend/src/pages/ScriptWorkbenchPage.tsx:405-409` (textarea, no `maxLength`), dirty flag from `saveScript` (209-234), `App.tsx:66-70` keys the page by project id so switching projects unmounts it; sidebar/topbar links and browser Back are unguarded.
- **Status:** CONFIRMED.
- **Mechanism / repro:** type in the script → click "分镜台/图片工坊" or another project in the sidebar, or press Back → the page unmounts with `scriptDirty` true and no `beforeunload`, no click-capture guard, no router blocker, no autosave. The 30 s "未保存" label is the only signal and disappears with the page. There is also no client limit while the backend rejects scripts over 150,000 runes (`routes_media.go:3535`); pasting a 200 KB script only fails on save/upload.
- **Fix sketch:**
  ```ts
  useEffect(() => {
    if (!scriptDirty) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [scriptDirty]);
  // plus a debounced autosave (saveScript already has savingRef + conflict detection)
  // textarea: maxLength={150000} and count with Array.from(scriptText).length (M-5)
  ```

### H-4 — Leave guards only protect the active shot; drafts of other shots live in memory and vanish without warning
- **Where:** `frontend/src/pages/StudioPage.tsx:389-412` (`beforeunload` and `document` click-capture check only `dirtyRef.current`), `dirtyRef` is set only for the active shot (217, 468), while drafts of every edited shot are accumulated in `shotDraftsRef` (110, 381) with no persistence and no server write until manual save.
- **Status:** CONFIRMED.
- **Mechanism / repro:** edit shot A (dirty, in `shotDraftsRef[A]`) → switch to shot B (A's draft stays in memory, `dirtyRef` now reflects B = clean) → click a sidebar link or close the tab → no confirm, A's edits are gone. The click-capture handler (396) and `beforeunload` (391) both return early because `dirtyRef.current` is false. Browser Back (popstate) is never guarded even for the active shot. The topbar "返回" button at 991 checks only `dirtyRef` too.
- **Fix sketch:**
  ```ts
  const hasAnyDraft = () => Object.keys(shotDraftsRef.current).length > 0 || dirtyRef.current;
  // use hasAnyDraft() in onBeforeUnload, onClickCapture, and the back button;
  // optionally persist shotDraftsRef to sessionStorage keyed by projectId and restore on mount.
  ```

## Medium

### M-1 — "用作参考图" wipes the prompt the user typed while the download/upload was in flight
- **Where:** `frontend/src/pages/ImageStudioPage.tsx:448-475`, `updateForm({ prompt: '' })` at 470 after two awaits (`fetch(gen.imageUrl)` 458, `POST /assets` 467).
- **Status:** CONFIRMED.
- **Mechanism / repro:** click "继续编辑" on a history image, start typing a new prompt while the original downloads and uploads (hundreds of ms to seconds); when the chain finishes the textarea is cleared, including text typed after the click. The pre-existing prompt is also cleared with no undo.
- **Fix sketch:** capture `const promptAtStart = formRef.current.prompt` before the awaits and only clear if `formRef.current.prompt === promptAtStart` (or move the existing prompt into a one-step undo/keep it and only focus the textarea).

### M-2 — Optimistic image row can be evicted before the server list contains it; polling then stops
- **Where:** `frontend/src/pages/ImageStudioPage.tsx:215-218` (`if (seen.has(id) || entry.at < startedAt) pendingCreatedRef.current.delete(id)`), poll condition at 262-265.
- **Status:** SUSPECTED (needs a lagging list; single-writer SQLite normally commits before the next GET).
- **Mechanism:** a `loadHistory` started after `POST /image-generations` resolves but before the new row is visible in the list (write not yet committed, read replica, proxy cache, clock skew between browser `Date.now()` and server) deletes the optimistic entry. The merged list no longer contains the task; `anyActive` becomes false, polling stops, and the task is invisible until a manual refresh.
- **Fix sketch:** keep the entry until it is `seen`, or for a small miss budget (e.g. delete after 2 consecutive lists that started >5 s after creation), and do not drop polling while `pendingCreatedRef.current.size > 0`:
  ```ts
  const anyActive = generations.some(g => isActiveStatus(g.status)) || pendingCreatedRef.current.size > 0;
  ```

### M-3 — Studio reference upload loop: state-based re-entrancy guard, no abort, no client validation
- **Where:** `frontend/src/pages/StudioPage.tsx:682-716` (HEAD).
- **Status:** CONFIRMED (code).
- **Mechanism:** `uploadingRef` is React state (97, 683); two triggers in the same tick (e.g. two hidden inputs firing change, or a drop + click) can both pass before the re-render disables the buttons. The sequential `for … await` loop has no `AbortController` and no timeout: after leaving the page or switching project mid-loop, remaining files keep uploading to the captured `projectId` (697) and land in the library with no UI. File type/size is only validated server-side (per-file error toast at 702, no summary of how many failed).
- **Fix sketch:** `const uploadingRef = useRef(false)` guard set synchronously; `AbortController` aborted on unmount; pre-filter by `accept` (image/video/audio) and size before uploading; after the loop notify `成功 N / 失败 M`.

### M-4 — Asset picker confirm silently drops local-only references beyond the cap
- **Where:** `frontend/src/pages/StudioPage.tsx:748` (`if (p.selected.length >= MAX_STUDIO_REFS) return p;`) and 764-767 (`mergeRefs(refs, localOnly, MAX_STUDIO_REFS)`), `mergeRefs` in `components/studio/refMedia.tsx:38-52` truncates `base` to `limit` and drops overflow.
- **Status:** CONFIRMED.
- **Mechanism / repro:** have 10 uploaded (assetId-less) refs, open the picker, select 25 assets (allowed: cap checks only `p.selected.length`), confirm → `mergeRefs` keeps 30 items and silently discards 5 local-only refs; the `overflow` return value of `mergeRefs` is ignored here, so no toast either. Local refs without `assetId` also never appear preselected in the picker, so the user cannot see they are about to be displaced.
- **Fix sketch:** budget for local-only refs in `togglePick` (`p.selected.length + localOnlyCount >= MAX_STUDIO_REFS`) and surface `mergeRefs(...).overflow` via `notify`, or keep local refs first and append selected assets.

### M-5 — Prompt/script/title limits count UTF-16 units, the backend counts Unicode runes
- **Where:** `StudioPage.tsx:539-545` (`trim().length < 2` / `> 8000`), `:1240` (`maxLength={8000}`), `ImageStudioPage.tsx:399-400, 613`, `ScriptWorkbenchPage.tsx:388, 495, 553`, `studioForm.ts:143` (`title: f.title.trim().slice(0, 50)`). Backend: `routes_media.go:984, 988` (video prompt), `:1574, 1578` (image prompt), `:3535` (script 150,000 runes), `:3600` (instruction title 26 runes) — all `utf8.RuneCountInString`.
- **Status:** CONFIRMED.
- **Mechanism / impact:**
  - An emoji or astral CJK character (e.g. 𠮷, 🎬) is 2 UTF-16 units. A prompt of 5,000 emoji is blocked by the UI (`length` 10,000 > 8000) although the backend accepts up to 8,000 runes; the counter shows a different number than the backend enforces.
  - A prompt that is a single emoji passes the client `>= 2` check (`length === 2`) and is rejected by the backend with 400 "至少 2 个字" (1 rune).
  - `slice(0, 50)` on the title can split a surrogate pair; the lone surrogate is serialized as U+FFFD, so a title of 25+ emoji gets corrupted and the 50-unit cut does not match the backend's rune limits.
  - Template insertion (`StudioPage.tsx:800-808`) sets `prompt = t.content` without truncation; the counter can exceed 8000 and generate is blocked only at submit.
- **Fix sketch:**
  ```ts
  export const runeLen = (s: string) => Array.from(s).length;           // utils.ts
  const runeSlice = (s: string, n: number) => Array.from(s).slice(0, n).join('');
  // validation: runeLen(form.prompt.trim()) < 2 / > 8000; title: runeSlice(f.title.trim(), 50)
  // textarea: keep maxLength for UX or drop it and clamp on change; counter uses runeLen
  ```

### M-6 — `refsRequired` is a heuristic on the model id (`/i2i/i`), not a contract
- **Where:** `frontend/src/pages/ImageStudioPage.tsx:175` (`const refsRequired = Boolean(model && /i2i/i.test(model.id));`), used at 401 and 577/604. Seed ids: only `seedream-v5.5-i2i` matches (`internal/backend/seed.go:145`); the backend has no `i2i`/`requiresRefs` rule (grep across `routes_media.go`, `routes_admin.go`: none).
- **Status:** CONFIRMED (brittle coupling).
- **Impact:** renaming that model id, or adding another edit model that requires a reference image, silently flips the client-side "必填" check and hint text; admin-configured channels cannot express the rule. Conversely any admin model whose id happens to contain "i2i" becomes required with no backend basis.
- **Fix sketch:** add a boolean `requiresRefs` (or `minRefs`) to the model schema in `routes_admin.go` normalization and `types.ts`, expose it in `mapChannelPublic`, and read `model.requiresRefs` here; keep `/i2i/i` only as a fallback for one release.

### M-7 — `RefPreview` image `onError` fallback always re-assigns the same src → error loop
- **Where:** `frontend/src/components/RefPreview.tsx:159`:
  ```tsx
  onError={(e) => { const img = e.currentTarget; if (original && img.src !== original) img.src = original; }}
  ```
- **Status:** CONFIRMED (logic bug; working-tree file).
- **Mechanism:** `img.src` is the resolved absolute URL (`http://host/media/...`), `original` is the relative `/media/...` (or the thumb path). The comparison is always true, so when the original itself is missing (expired media, 404 thumb → original also 404), each error sets `src` to the same URL again and the browser retries the request in a loop while hovered. `RefMedia` (`refMedia.tsx:72-93`) does this correctly with state.
- **Fix sketch:**
  ```tsx
  onError={(e) => {
    const img = e.currentTarget;
    if (original && img.getAttribute('src') !== original) img.setAttribute('src', original);
    else img.style.visibility = 'hidden';
  }}
  ```
  or reuse the same `failed`-state pattern as `RefMedia`.

### M-8 — Hover preview: stale position, z-index above modals/toasts, interactive `role="tooltip"`
- **Where:** `frontend/src/components/RefPreview.tsx:113-132` (position computed only on `[hover, width]`), `:146` (`role="tooltip"` on a card containing buttons/range/video controls), `frontend/src/styles/ref-preview.css:5` (`z-index: 4200`), `:13` (animation without reduced-motion).
- **Status:** CONFIRMED.
- **Mechanism / impact:**
  - Card height changes when the image/video/audio metadata loads after first paint, and on window resize or scroll the trigger moves; none of these recompute `pos`, so the card can be clipped off the bottom/right of the viewport or drift away from the thumbnail.
  - `base.css:169` `.modal-overlay { z-index: 500 }`, `base.css:227` `.toast-viewport { z-index: 999 }`: a preview opened before a modal (or behind a modal's overlay) still paints above the dialog and its focus-trapped content; toasts can be covered by a hover card.
  - A `role="tooltip"` element must not contain focusable/interactive content; the card has a seek slider, mute button and video controls. It is only reachable by pointer (no keyboard trigger), and it is portaled outside `Modal`'s focus trap.
- **Fix sketch:** recompute position on `resize`/`scroll` (capture) and after `onLoad`/`loadedmetadata` (or clamp with `max-height` and flip above when there is no room); set `z-index` below `.modal-overlay` (e.g. 400) or close the preview when a modal opens; drop `role="tooltip"` (use a plain `div` with `aria-hidden` or make it a real dialog when interactive).

### M-9 — `StudioPage` is not keyed by route params, so state survives episode/project switches
- **Where:** `frontend/src/App.tsx:92` (`<StudioPage />` under `/studio/:id/episodes/:episodeId`) versus `App.tsx:66-70` (script page keyed by id). `StudioPage.tsx:175` load effect deps `[projectId, routeEpisodeId]`.
- **Status:** CONFIRMED (state persistence); severity depends on how much the load effect resets.
- **Mechanism:** navigating directly between episode routes (e.g. via a link from another page or history) keeps `activeEpisodeId`, `activeShotId`, `form`, `lightbox`, `picker`, `mentionQuery`, `shotDraftsRef` and `pendingGensRef` from the previous route until the detail request resolves; the old episode's shots stay interactive during the fetch, and any action fired in that window uses the new `projectId` with old shot ids. Drafts/pending entries for the old project stay in memory for the lifetime of the page.
- **Fix sketch:** `<StudioPage key={`${id}:${episodeId ?? ''}`} />` in App.tsx (matches the script page), or reset the refs/state at the top of the load effect when the params change.

### M-10 — Polling backoff caps at 4× (not 8×) and has no per-request timeout
- **Where:** `frontend/src/hooks.ts:30-43` / `frontend/src/lib/polling.ts:47-53` (`failures = Math.min(failures + 1, MAX_BACKOFF_EXPONENT)` with exponent 3, then `delay * 2 ** (failures - 1)` → max 4×; `MAX_BACKOFF_MULTIPLIER = 8` is never reached), flight guard `polling.ts:37-45`.
- **Status:** first part CONFIRMED; timeout stall SUSPECTED.
- **Mechanism:** with the backend down, consecutive failures give 1×, 2×, 4×, 4×… instead of 1×, 2×, 4×, 8× — twice the request rate the design intended while a server is failing. A callback whose fetch never settles (no timeout anywhere; the signal only aborts on unmount/delay change) leaves `flight.current` pending forever, and every later tick returns early at 37-39, so polling stops silently.
- **Fix sketch:** `failures = Math.min(failures + 1, 4)` with `2 ** (failures - 1)` capped at `MAX_BACKOFF_MULTIPLIER`, or `Math.min(delay * 2 ** failures, delay * MAX_BACKOFF_MULTIPLIER)`; add an `AbortSignal.timeout(15_000)` combined with the lifecycle signal.

## Low

### L-1 — `cancelRun` expects `{ message }`, the backend returns `{ run }`
- `ScriptWorkbenchPage.tsx:291-292` posts `post<{ message: string }>('/skill-runs/…/cancel')`; `routes_media.go:3647` responds with `{ run }`. `res.message` is always undefined and the fallback "任务已取消" is always used; harmless today, breaks if the toast is ever made server-driven. Fix: type `{ run: SkillRun }` and merge it into the list (or read `res.message ?? '任务已取消'`). CONFIRMED.

### L-2 — Price estimates don't mirror backend clamps / NaN guards
- `ImageStudioPage.tsx:177-178`: `Number(model.priceByResolution?.[form.resolution] ?? model.price ?? 0)`; a non-numeric admin value yields `NaN` → "NaN 算力" on the button, and negative/huge values are shown as-is, while `mediaImagePrice` (`routes_media.go:625-645`) clamps to 0…1e6. `StudioPage.tsx:871` has the same gap versus `mediaVideoPrice` (`routes_media.go:504-525`). Fix: `const p = Number(…); const safe = Number.isFinite(p) ? Math.min(1e6, Math.max(0, p)) : 0;`. CONFIRMED (frontend), backend clamps verified.

### L-3 — `duplicateShot` refuses to duplicate a clean shot when the *active* shot is dirty
- `StudioPage.tsx:828-834`: the guard reads `dirtyRef.current || shotDraftsRef.current[shot.id]`; `dirtyRef` belongs to the active shot while the button is on every shot row. Repro: edit the active shot without saving, hover a different, clean shot → "请先保存" refusal. Also `duplicateBusyRef` (102) is global so only one duplicate at a time across shots. Fix: guard only on `shotDraftsRef.current[shot.id] || (shot.id === activeShotIdRef.current && dirtyRef.current)`. CONFIRMED.

### L-4 — Ctrl+S during an in-flight save returns success without saving newer edits
- `StudioPage.tsx:438-441`: when `saveBusyRef.current` is true and there is no `overrideSnapshot`, `saveCurrentShot` returns `true` silently. If the user edited after the in-flight save took its snapshot, the Ctrl+S (984) does nothing and shows no feedback; the newer edits stay dirty (not lost) until the next save. Fix: await the in-flight flight then run a fresh save with the current snapshot. CONFIRMED.

### L-5 — `autoMatchAssets` uses substring matching and silently truncates
- `StudioPage.tsx:773-791`: matches when `prompt.includes(a.name)` or any tag (length ≥ 2) appears anywhere — a character named "林" matches "森林", a tag "雨" matches "雨夜"; results are ordered by folder/id and sliced to 9 with no "N more" hint; the button (1150) has no busy state so double clicks queue two scans that both call `addRefs`. Fix: sort by name length descending, prefer longest match and de-duplicate overlapping spans, skip 1-character names/tags, notify when matches were truncated, guard with a busy ref. CONFIRMED.

### L-6 — Mention tokens and the 8000 limit
- `StudioPage.tsx:933-958`, regex `^@[^\s@]{0,12}$` at 941; textarea at 1238-1250. Inserting a mention (`addMention`) bypasses `maxLength` (programmatic `updateForm`), so the prompt can exceed 8000 units after the chip row is used; a token whose asset name contains `@`, spaces or a newline cannot be re-opened for editing after the caret leaves it, because the regex stops at whitespace/`@`. The `requestAnimationFrame` refocus at 953-955 can steal focus if the active shot changed in between. Fix: clamp prompt to 8000 runes after insertion, restrict/sanitize token names (`@` → full-width), check `activeShotIdRef` before focusing. CONFIRMED.

### L-7 — Pending generation entries are dropped on shot switch before the server list knows them
- `StudioPage.tsx:300`: `for (const [id, gen] of pendingGensRef.current) if (gen.shotId !== activeShotId) pendingGensRef.current.delete(id)`. If the user submits and switches away before the polled list includes the new generation, the optimistic row is discarded; switching back before the list catches up shows no row, and if the server list has no active rows the poll stops until manual refresh. Fix: keep pending entries per shot id until seen in a list response (same pattern as M-2). SUSPECTED.

### L-8 — Dead hook import and duplicated upload logic
- `StudioPage.tsx:30` imports `useRefUpload` but never calls it (2 occurrences = the import only); `ImageStudioPage` reimplements uploads too. `components/studio/useRefUpload.ts:44-95` itself has no abort/unmount handling, accepts any MIME type and truncates a pick to `maxPerPick` (default 8) without considering remaining capacity. Fix: delete the import and the hook, or route both pages through one hook with the fixes from M-3. CONFIRMED.

### L-9 — `api()` returns `null` for non-JSON 2xx bodies and narrows error payloads to `error`
- `frontend/src/api.ts:27-35`: a 200/204 with an empty or non-JSON body resolves to `null`, and callers immediately destructure (`const { generation } = await post(...)`) → `TypeError: Cannot read properties of null`. Error extraction reads only `data?.error` (string), ignoring `code`, `uploaded`, `failed`, `errors` from the batch-upload 207/422 shapes (`routes_media.go:3173-3180`), which no frontend code calls today. Fix: `if (res.status === 204) return undefined as T;` and throw a descriptive error when `text` is non-empty but unparseable; attach `data` to `ApiError` for structured consumers. SUSPECTED (depends on server always sending JSON; current handlers use `json()`/`fail()`).

### L-10 — `MiniAudioPlayer` state vs element, and error misclassification
- `RefPreview.tsx:40-100`: the `[src]` effect (48) resets UI state but never calls `pause()`/`load()` on the element; hovering from a playing audio to another audio reuses the same `<audio>` (browsers usually stop on `src` change, but Safari has kept playing until `load()`); there is no unmount cleanup to pause. `toggle` (50-55) marks the player "音频无法播放" for *any* `play()` rejection, including `NotAllowedError` from autoplay policy (autoplay attribute on 108 is often blocked unmuted). Fix: `useEffect(() => () => { el.pause(); }, [])`, pause+`load()` in the `[src]` effect, distinguish `e.name === 'NotAllowedError'`. CONFIRMED (code), impact SUSPECTED per browser.

### L-11 — Full-page loading flicker and repeated uncached fetches
- `TasksPage.tsx:80` and `ImageTasksPage.tsx:139-143`: every debounced search change or refresh-button click sets `loading = true` → the whole list is replaced by a full-page spinner even though rows are already on screen. Fix: only show the full spinner on first load (`loading && !rows.length`), keep stale rows during refreshes. `StudioPage.tsx:233`, `ImageStudioPage.tsx:250-252`, `ImagePickerModal.tsx:60-66` fetch `/api/channels`, `/api/projects`, `/api/assets` again on each page mount / picker open with no cache or in-flight dedupe. Fix: a small module-level cache with SWR-style revalidation or a shared context. CONFIRMED.

### L-12 — A11y: nested interactive elements, missing state attributes, focus ring removed
- `StudioPage.tsx` shot list items and `ImageStudioPage.tsx:93-124` (`ImageHistoryItem`) / `ScriptWorkbenchPage.tsx:430` use `role="button"` containers with real `<button>` children (delete/duplicate) — invalid nesting and screen readers announce a button inside a button; prefer a `<div>` with a separate select button or `role="listitem"` + buttons.
- Mode tabs, ratio/resolution option buttons (`ImageStudioPage.tsx` resolution row, `StudioPage.tsx` ratio grid) lack `aria-pressed`/`role="radio"`; only some have it.
- `SelectMenu` (`ui.tsx:35-115`) supports Escape and Tab but no ArrowUp/Down/Home/End roving focus; `role="listbox"` with `<button role="option">` children is workable but non-standard.
- `ref-preview.css:55` `.mini-audio-seek { outline: none; }` removes the only focus indicator from the range input; `ref-preview.css:13` animation ignores `prefers-reduced-motion`. CONFIRMED.

### L-13 — `outputFormat.toUpperCase()` without a fallback
- `ImageTasksPage.tsx:62` and `:266`: `task.outputFormat.toUpperCase()` throws `TypeError` if a legacy/demo row lacks `outputFormat`; the backend always writes it, so only migrated or fixture rows are at risk. Fix: `(task.outputFormat || 'png').toUpperCase()`. SUSPECTED.

### L-14 — Render cost of polled state in `StudioPage`
- `StudioPage.tsx` holds the whole studio in one component; every poll tick that changes progress/signature calls `applyGenerations` (279) and re-renders the full tree: shot list (all shots, no memoized row), settings panel, mention options (928), picker contents, templates. `PreviewPane` is memoized and its callbacks are stable (`handleRetryGeneration` 630, `refreshGenerations` 331, `copyPromptToClipboard` 415, `loadGenerationSettings` 419 — all `useCallback`), so the preview does not re-render when nothing changed, but the left column and shot list do. `TaskTable` memoizes rows, but `TasksPage` passes `cancel`/`retry` (158) that were not verified as stable, so rows may re-render on every parent render. Fix: extract `ShotListItem`, `RefShelf`, `SettingsPanel` as `memo` components and pass narrow props; wrap `cancel`/`retry` in `useCallback`. CONFIRMED (StudioPage), SUSPECTED (TasksPage).

## What is already solid

- **Polling primitive** (`hooks.ts:30-43`): latest callback via ref (no stale closures), a shared in-flight guard so ticks never overlap, cleanup that aborts the in-flight request and cancels the timer, and dependencies that reset it. `startVisibilityPolling` (`polling.ts:11-71`) pauses while `document.hidden` and fires an immediate tick on `visibilitychange`.
- **Request tickets in the task pages**: `TasksPage` and `ImageTasksPage` use `useRequestSeq` + `mergeById`, so filter changes cannot be overwritten by older responses, and unchanged rows keep object identity (memo-friendly). `ImagePickerModal` uses the same ticket pattern (`pickerReqRef`, `StudioPage.tsx:719-742`) for folder/picker switches.
- **Terminal-state polling discipline**: polls stop when no row is active (`anyActive ? 2600 : null`), refresh the user once when active → terminal, and skip silent state updates when the list signature is unchanged (`StudioPage.tsx:279-350`, `ImageStudioPage.tsx:220-235`).
- **Duplicate-submit protection**: `generationBusyRef` + `submitting` in Studio/ImageStudio (`StudioPage.tsx:535`, `ImageStudioPage` submit/retry busy refs), `savingRef`/`uploadingRef`/`submittingRef`/`runActionRef` in ScriptWorkbenchPage, `busyRef` in `useAsyncBusy`, `duplicateBusyRef` in StudioPage.
- **Draft-conflict handling**: `ScriptWorkbenchPage.saveScript` snapshots the text and compares with the live value after the await, keeping the newer local text on conflict instead of clobbering it; StudioPage's per-shot save chain (`saveShotDraft` 352-374) serializes saves and only clears a draft when the version still matches.
- **Backend contract alignment** (spot-checked against Go):
  - Duration bounds: `studioForm.ts:65-82` matches `mediaDurationBounds` / `mediaDurationAllowed` / `mediaRequestDuration` (`routes_media.go:532-600`) — inclusive 4…max(durations), 60 s fallback when max < 4, whole seconds, NaN → fallback.
  - Statuses: frontend `queued/submitting/processing` and `canceled` match Go (`routes_media.go:1252-1258, 3672-3674, 3784`); `TaskRow.canCancel` mirrors the server's cancel rule.
  - Envelopes: `{generation}`, `{generation, user}`, `{generations, stats}`, `{project, episodes, shots}`, `{scriptText, scriptFilename, scriptUpdatedAt}`, `{channels, defaultChannelId}` all match the frontend generics; error bodies are `{error: string}` (`server.go:737-748`), which `api.ts` reads correctly.
  - Channel model filtering by `kind` (`StudioPage.tsx:233` defaults missing kind to video; `ImageStudioPage.tsx:254` filters `image`) matches `mapChannelPublic` returning the raw mixed `models_json`.
  - Image request rules: gif → 1K + auto ratio, transparent → png, resolution/ratio membership, default format `jpg → jpeg` are mirrored on the client (`ImageStudioPage.tsx:320-332`) and enforced server-side (`routes_media.go:1538-1640`).
  - Image/video pricing formulas (ceil(cost×100)) match for sane values; the missing clamps are L-2.
- **Bundle shape**: every route is `React.lazy` (`App.tsx:9-31`); recharts and its d3/victory dependencies are isolated into `admin-charts` via `manualChunks` (`vite.config.js`), so the 397 KB raw / 109 KB gzip chart chunk is only fetched by admin analytics pages; the main `index` chunk is 299.75 KB raw / 97.72 KB gzip; the shared lucide icon chunk (`once`) is 52.9 KB; StudioPage is 73.2 KB (24.1 KB gzip), ImageStudioPage 40.1 KB. Lazy routes and icons are tree-shaken.
- **Error boundaries**: `ErrorBoundary` wraps the app and is keyed by `location.pathname` (`App.tsx:80, 123`), so a page crash resets on navigation instead of white-screening the shell.
- **Modal** (`ui.tsx:131-219`): portal, modal stack, Escape only closes the top dialog (respects `defaultPrevented`/IME composition), Tab/Shift+Tab focus trap, focus restore to the trigger, body scroll lock with saved overflow, `aria-modal`/`aria-labelledby`. `ConfirmDialog` focuses Cancel by default.
- **Toasts / context**: `AppContext` value is memoized (`context.tsx:144-146`), toasts are capped at 4, their timers are cleaned on unmount, and `refreshUser` reads the latest user via a ref.
- **Media rendering**: `RefMedia` memoizes by a media key and uses state-driven thumb → original → icon fallback (no retry loop), `loading="lazy"`, `decoding="async"`; task/studio thumbnails are lazy with `fetchPriority="low"`; generation video uses `preload="metadata"`; no `dangerouslySetInnerHTML` anywhere in `frontend/src` — skill output is rendered as React text nodes with paragraph/heading/list parsing (`ScriptWorkbenchPage.tsx:63-100`); the only raw HTML sink is `MentionPromptEditor.tsx:238` (`svg.innerHTML = ICON_PATHS[kind] || ICON_PATHS.image`), where `ICON_PATHS` is a static literal map and `kind` comes from `kindOfRef` (image/video/audio) — no user-controlled string reaches it. All `href`/`src` are same-origin `/media` paths or API-provided fields rendered through React attributes; the external-link anchor in `ImageStudioPage.tsx:645` carries `rel="noreferrer"`.
- **`useIpGeo`** aborts its fetch on key change and unmount (`hooks.ts:95-118`); `useClickOutside` cleans its listeners; `useAdminDelete` centralizes busy/confirm state for destructive actions.

## Bundle and performance observations (measured)

`npx vite build --outDir .tmp/audit-dist --emptyOutDir` at 16:26 succeeded in 15.8 s (the repo's own `npm run build` fails earlier at `tsc` — C-1). Largest emitted chunks (raw / gzip KB):

| Chunk | Raw | Gzip | Loaded when |
|---|---|---|---|
| `admin-charts` (recharts + d3 + victory-vendor) | 397.0 | 109.4 | admin analytics pages only (lazy) |
| `index` (react, react-dom, router, shell, ui, context) | 299.8 | 97.7 | every page |
| `once` (shared lucide icons) | 52.9 | 19.1 | shared |
| `StudioPage` | 73.2 | 24.1 | `/studio/...` |
| `ImageStudioPage` | 40.1 | 13.9 | `/images` |
| `AdminChannels` | 35.9 | — | `/admin/channels` |
| `ScriptWorkbenchPage` | 26.2 | — | script page |
| `AssetsLibrary` / `AdminSettings` / `AdminLlmChannels` | 24.2 / 20.5 / 19.2 | — | lazy |
| `refMedia` (shared studio preview helpers) | 14.2 | 5.6 | studio + image studio |
| CSS: `index` 136.9, `admin` 33.6, `StudioPage` 19.3, `ImageTasksPage` 4.3, `refMedia` 3.5 | | | all four base CSS files are imported in `main.tsx` → one 136.9 KB main stylesheet |

Notes: `chunkSizeWarningLimit: 1400` in `vite.config.js` suppresses the size warning; `dist/` on disk is stale (`index-Bk3utBxN.js`, 292 KB, predates `RefPreview`) and must be rebuilt after the fixes. Main-thread cost is dominated by StudioPage's monolithic re-renders on poll ticks (L-14), not by payload size. `recharts` is the single largest dependency but is correctly confined to admin; no further code-splitting is needed for the public pages.

## Fix immediately (suggested order for the lead)

1. **C-1** — fix `RefPreview.tsx:27` so `tsc --noEmit` and `npm run build` pass again; rebuild `dist`/`webdist`.
2. **H-1** — add `useRequestSeq` to `ImageStudioPage.loadHistory` (and gate `setHistoryLoading`).
3. **H-2** — make the Studio regenerate chain fail-safe: don't `chooseShot` before the generation POST succeeds, refresh/delete the duplicate on failure.
4. **M-7 / M-8** — `RefPreview` error comparison (`getAttribute('src')`), position recompute on load/resize/scroll, and z-index below `.modal-overlay`.
5. **H-3 / H-4** — unsaved-draft guards (beforeunload + router/click guard covering all drafts; script page).
6. **M-5** — switch prompt/title/script counting to code points; **M-1/M-2/M-4** — prompt wipe, optimistic-row eviction, picker truncation.
