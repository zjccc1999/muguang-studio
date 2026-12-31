# 幕光 Studio 2.0 · 正确性与边界条件审计（生成生命周期 / 积分 / 数据完整性）

> 审计：audit-billing（只读） · 2026-12-31 16:20–16:35 CST
> 代码快照：工作区未提交状态（lead 同期在改 `routes_media.go` 定价与 `workers.go` 提示词，行号以 16:33 快照为准，均附函数名锚点，漂移后按函数名定位）
> 方法：逐行读 `internal/backend` 源码；将仓库复制到 `%TEMP%\mg-audit-copy`（仓库外），新增探针测试 `zz_audit_billing_probe_test.go` 实测；**未改动仓库任何源码、既有测试或 schema**。
> 标记：**CONFIRMED** = 代码追出且探针/既有测试复现；**SUSPECTED** = 代码路径成立，需运行时/压测确认。

## 0. 结论摘要

| 严重度 | 数量 | 编号 |
|---|---|---|
| Critical | 2 | C1–C2 |
| High | 6 | H1–H6 |
| Medium | 5 | M1–M5 |
| Low | 6 | L1–L6 |
| 已核实安全（勿重复修） | 9 | §5 |

一句话：**积分扣减/退款的原子性与数值边界是干净的**（`withTx` 走 `BEGIN IMMEDIATE`，无透支、无重复退款、无 int64 溢出，既有测试覆盖到位，我复核通过）。真正会出事的是三块：**① `POST /api/generations` 的 `shotId` / `projectId` 只按 id 查、不校验归属，任何登录用户可改写他人分镜并让别人的分镜永久卡在 `generating`；② 重试接口不复核当前模型目录、不检查原任务是否仍在跑，可绕过下架的分辨率/比例并造成重复扣费；③ 供应商轮询 5 次瞬时错误即判失败退款、下载只试一次、取消不通知上游。**

---

## 1. Critical

### C1 · 跨用户改写分镜 + 跨租户挂载项目（`shotId` / `projectId` 无归属校验）— CONFIRMED

- **位置**：`routes_media.go:1173`（`SELECT * FROM shots WHERE id = ?`）、`routes_media.go:1194` / `:1204`（`SELECT * FROM projects WHERE id = ?`）、`routes_media.go:1274`（`UPDATE shots SET channel_id…prompt…status='generating'`）、`routes_media.go:1455`（重试路径 `UPDATE shots SET status='generating'`）；同函数 `handleMediaGenerationCreate`（`:1025`）、`handleMediaGenerationRetry`（`:1365`）。
- **机制**：创建/重试只校验"分镜存在"与"模型/渠道可用"，不校验分镜所属项目是否属于当前用户（或管理员）。事务里把调用方传入的 `prompt / negativePrompt / model / mode / ratio / duration / resolution / references / voice` 直接写进该分镜行并把 `status` 置为 `generating`；该分镜原有的生成任务不会被这次新任务接管，因此**原主人的分镜会永久停在 `generating`**。`projectId` 分支同理：任何人的项目 id 都能挂上自己的生成任务，并刷新对方 `projects.updated_at`（`:1281`）。
- **实测（探针 `TestProbeCrossUserShotOverwrite` / `TestProbeCrossUserReadAndProjectAttach`）**：
  1. 用户 A（creator）建项目→集→分镜 S，写入自己的 prompt。
  2. 用户 B（other，普通创作者）`POST /api/generations {"shotId": S, "prompt": "attacker prompt", "ratio": "16:9", "duration": 10}` → **201**，扣 B 自己 500 积分。
  3. 查库：A 的分镜 `prompt="attacker prompt" status="generating" ratio="16:9" duration=10 channel_id=1`；B 的生成行 `project_id / episode_id / shot_id` 全是 A 的。
  4. B `GET /api/generations/{自己的 genId}` → 200，返回体带 A 的 `projectTitle`、`projectId`。
  5. B `POST /api/generations {"projectId": A的项目2}` → **201**，`gen.projectId = A的项目2`。
- **影响**：跨租户数据篡改（分镜提示词、模型、参数被覆盖；分镜状态被锁死在 `generating`，原主人的 `recomputeShot` 永远等不到结果），并泄露对方项目标题/结构。这是本次审计唯一一个"任意登录用户可稳定复现的写越权"。
- **修复草图**（`handleMediaGenerationCreate` 与 `handleMediaGenerationRetry` 共用）：
  ```go
  // 取 shot 时连项目 owner 一起取
  row, ok, err := a.queryRow(`SELECT s.*, p.owner_id AS owner_id FROM shots s
      JOIN episodes e ON e.id = s.episode_id JOIN projects p ON p.id = e.project_id
      WHERE s.id = ?`, toInt(b["shotId"], 0))
  if !ok { a.fail(w, 404, "片段不存在"); return }
  if !mediaIsAdminAuth(auth) && rowInt(row, "owner_id") != userID { a.fail(w, 404, "片段不存在"); return } // 404 不泄露存在性
  // projectId 分支同理：SELECT * FROM projects WHERE id = ? AND (owner_id = ? OR ? = 1)
  ```
  事务内的 `UPDATE shots … WHERE id = ?` 改为 `WHERE id = ? AND episode_id IN (SELECT e.id FROM episodes e JOIN projects p ON p.id = e.project_id WHERE p.owner_id = ?)`，并检查 `RowsAffected()==1`，否则回滚并 404。重试路径同样处理（重试时 shot 归属以 `original.user_id` 为准）。**保留**本人对自己分镜的写入路径（StudioPage 依赖"提交即写回分镜表单"）。

### C2 · 跨用户读取/修改分镜、项目、生成记录 — CONFIRMED

- **位置**：`routes_media.go:1515` `handleMediaShotGenerations`（`GET /api/shots/{id}/generations`，路由 `routes_media.go:159`）只做 `mediaAuth` + 分镜存在，即返回该分镜最近 40 条生成（含 prompt、references、参数、模型）；`handleMediaGenerationList`（`GET /api/generations?shotId=`）未按 owner 过滤；`routes_core.go:1329` `handleCoreUpdateShot`（`PATCH /api/shots/{id}`）无归属校验；`routes_core.go:975` `handleCoreGetProject`（`GET /api/projects/{id}`）无归属校验；`handleCoreListProjects`（`:876`）把他人项目也列出（探针 `GET /api/projects` 返回含 A 的项目）。
- **实测**：
  - B `GET /api/shots/{A的S}/generations` → **200**，响应含 A 的 prompt `"海边日落长镜头"`。
  - B `GET /api/generations?shotId={A的S}` → **200**，含 A 的 prompt。
  - B `PATCH /api/shots/{A的S} {"title":"pwned"}` → **200**（实际改写成功；`DELETE /api/shots/{id}` 是管理员专属，返回 403）。
  - B `GET /api/projects` → **200** 含 A 的项目；`GET /api/projects/{A的项目}` → **200** 完整项目（`ownerId=2`）。
- **备注**：`audit_probe_test.go` 已有 `TestAuditCrossUserReadPaths` 但被 `t.Skip`；本次实测与它描述一致，属**已知未修**，不是新引入。修 C1 时应一并封口。
- **修复草图**：抽一个 `mediaOwnsProject(userID, projectID, isAdmin)`；`handleMediaShotGenerations` 先取 `episodes.project_id` 再校验；`handleMediaGenerationList` 对 `shotId/projectId/episodeId` 过滤参数加 `AND g.user_id = ?`（管理员除外）；`handleCoreUpdateShot` / `handleCoreGetProject` 加 `owner_id = ? OR ? = 1`；`handleCoreListProjects` 非管理员只列 `owner_id = ?`。非本人统一 404。

---

## 2. High

### H1 · 重试不复核当前模型目录（分辨率/比例/模式/时长可绕过下架项）— CONFIRMED

- **位置**：`routes_media.go:1365` `handleMediaGenerationRetry`（`:1408` `duration := mediaClampDuration(model, …)`、`mediaVideoPrice(model, duration, str(original,"resolution"))`，随后把 `resolution / ratio / mode / options_json / references` 原样复制）；`routes_media.go:1903` `handleMediaImageGenerationRetry`（`resolution` 原样复制）。
- **机制**：重试只确认"渠道启用 + 模型仍在渠道里"，不校验原任务的 `resolution / ratio / mode / duration` 是否仍在该模型的允许列表内，也不校验 `mode` 是否仍被支持。`mediaClampDuration` 还会把已下架的时长静默夹到最近合法值再计费。
- **实测（`TestProbeVideoRetryStaleCatalog` / `TestProbeImageRetryStaleResolution`）**：
  - 图片：把 `1K` 从模型 `resolutions` 移除 → 新建 `POST /api/image-generations {"resolution":"1K"}` 返回 **400** `模型「EQA Image」不支持 1K 分辨率`；对旧任务 `POST /api/image-generations/{id}/retry` → **201**，新任务 `resolution=1K` 照常提交。
  - 视频：把 `1080P`/`16:9`/`text` 移除 → 新建返回 **400** `模型「EQA Video」不支持 1080P 分辨率`；旧任务 retry → **201** `resolution=1080P ratio=16:9`，扣 500 积分，照常派发。
- **影响**：绕过管理员对模型能力/定价的下架；上游大概率 400 → 任务失败退款（白跑一次），或上游接受但按另一档计费（成本失控）。配合 lead 新增的 `pricePerSecondByResolution`，被下架的高价档位仍可按旧参数提交。
- **修复草图**：把 create 的校验段抽成 `mediaValidateVideoParams(model, mode, resolution, ratio, duration, refs, …)`，create 与 retry 都调用；retry 时若原参数已不合法直接 400 `原任务参数已不在当前模型支持范围，请重新选择`，不要静默夹值；时长夹取前先比较原值，不等即 400。

### H2 · 对仍在运行的原任务重试 → 并发重复任务 + 重复扣费 — CONFIRMED

- **位置**：`routes_media.go:1365` / `:1903`（retry 不读 `original.status`）；前端 `frontend/src/pages/TasksPage.tsx:171` 预览弹窗对任何状态都渲染"按相同参数重试"（`TaskTable` 才隐藏）。
- **实测（`TestProbeRetryQueuedDoubleCharge`）**：原任务 `queued` → `POST /api/generations/{id}/retry` → **201**，余额 99999750→99999500（-250），原任务仍在队列；取消原任务退回 250；对 `canceled` 原任务 retry 同样 201 再扣 250。
- **影响**：用户在预览弹窗点"重试"（任务其实还在跑）或连点两次，会同时跑两条并扣两次费；对 `succeeded` 的 retry 是"再生成一条"（合理），但 `queued/submitting/processing` 的 retry 几乎总是误操作。
- **修复草图**：retry 开头 `if s := str(original,"status"); s=="queued"||s=="submitting"||s=="processing" { a.fail(w, 409, "原任务仍在进行中，请先取消或等待完成"); return }`；前端 `TasksPage.tsx:171` 仅在 `failed/canceled/succeeded` 显示重试按钮。若要保留"强制再生成"，用显式 `?force=1`。

### H3 · 轮询瞬时错误 5 次即判失败退款，上游任务仍在跑 — CONFIRMED（代码路径）

- **位置**：`workers.go:812` 与 `workers.go:1317`（`if count >= 5 { failGeneration/failImage … }`）；轮询节流 `wkShouldPoll`（`workers.go:272`）最短 2800ms；`providers.go:291` `provNetError` 把非超时、非取消的网络错误一律标 `Retryable`。
- **机制**：`pollRealGeneration` 对 `Retryable` 的轮询错误做"连续计数"，第 5 次直接 `failGeneration`（失败 + 退款 + 删除本地文件），而供应商侧任务仍在生成并计费。按 2.8s 节拍，**约 14 秒的 5xx/429/网络抖动**就足以杀掉一个健康任务。成功一次会清零（`wkClearTransient`），但计数只在内存，重启即丢（偏宽松方向）。
- **影响**：上游 429 限流或网关 502 抖动期间，批量任务被成片判失败退款；用户丢视频、运营方白付上游费用；且失败是终态，无法自动续回。
- **修复草图**：把"次数"改成"时间窗"：记录 `firstErrAt`，仅当 `now-firstErrAt > 90s` 且期间无成功才失败；或按 `count` 指数退避（2.8s→5s→10s→20s→40s）后再判；429 单独处理（尊重 `Retry-After`，不计入致命计数）。失败前做一次"最后一次确认"轮询。

### H4 · 退款在 `withTx` 失败时被静默丢弃（`_ = a.withTx(...)`）— SUSPECTED

- **位置**：`workers.go:597` `refundGenerationCredits`、`workers.go:601` `refundImageCredits`（函数体内 `_ = a.withTx(func(tx *sql.Tx) error { … })`）；`failGeneration`（`:635`）、`cancelGeneration`（`:1070`）、`cancelImageGeneration`（`:1476`）调用后不检查结果。
- **机制**：退款事务用 `BEGIN IMMEDIATE`（`server.go:534` `withTx`，DSN `_txlock=immediate` + `busy_timeout(5000)`）。批量失败（上游 429 风暴、并发取消）时写锁竞争超过 5s 会返回 `SQLITE_BUSY`；`failGeneration` 的状态更新已单独成功提交，退款事务失败后被忽略 → 任务显示 `failed` 但 `refunded=0`，积分永久少退，且没有任何对账任务会补。
- **复现思路（待压测确认）**：把 `busy_timeout` 临时调小或并发 200 个取消 + 200 个创建，统计 `status IN ('failed','canceled') AND refunded=0 AND credits_charged>0` 的行数。
- **修复草图**：`if err := a.withTx(...); err != nil { log + 重试 3 次（50/200/500ms） }`；并在 `wkTick` 加对账：`SELECT id FROM generations WHERE status IN ('failed','canceled') AND refunded=0 AND credits_charged>0 LIMIT 50` → 逐条 `refundGenerationCredits`（该函数本身已幂等：`UPDATE … WHERE refunded=0 AND credits_charged>0` 影响 1 行才加钱，`lead_credits_test.go` 已验证）。

### H5 · 上游成功但下载/落盘只试一次，失败即退款丢片 — CONFIRMED（代码路径）

- **位置**：`workers.go:844` `finalizeDownloaded`（`provDownloadToFile` 单次调用，失败即 `failGeneration` + 退款并清理临时文件）；`providers.go:1465` `provDownloadToFile`（300s 客户端，非 2xx 直接报错，无内部重试）。
- **机制**：供应商任务已经 `succeeded` 并计费，下载阶段一次网络抖动/5xx/超时 → 任务被判 `failed`、退款、删除已下载的临时文件，`video_url` 不保留（或保留但无人再取）。没有"仅重下载"的恢复路径。
- **修复草图**：`finalizeDownloaded` 内对下载做 3 次指数退避（1s/3s/9s），仅对网络/5xx/429 重试；仍失败时把状态置为 `failed` 但**保留** `video_url` 与 `error_message="下载失败，可重试下载"`，并让 retry 接口在 `original.video_url != "" && 未过期` 时走"复用上游结果重新下载"分支（不重新提交上游、不二次扣费）；或在 `wkTick` 加 `failed && video_url != '' && download_attempts < 3` 的恢复扫描。

### H6 · 取消真实供应商任务不通知上游 — CONFIRMED（代码路径）

- **位置**：`workers.go:1070` `cancelGeneration` / `workers.go:1476` `cancelImageGeneration`（只做本地 `canceled` + 退款 + `recomputeShot`，`providers.go` 中不存在任何上游 cancel 调用，仅 `:1924` 本地 ctx 取消的 `provLlmError`）。
- **机制**：`queued` 行带 `provider_task_id`（提交后、轮询前）或 `processing` 行被取消 → 本地置 `canceled`、`refunded=1`、退回积分，上游任务继续跑到完成并计费，结果被丢弃。`processing` 行的取消实现是把 `updated_at` 置为过去时间（见 `bounds_audit_test.go` 描述），依赖轮询协程发现取消，最多延迟一个节拍（2.8s）。
- **影响**：用户取消后运营方仍为上游付费；上游存储里堆积无人领取的结果。
- **修复草图**：对 `provider_task_id != ""` 的行，取消前先调用上游 cancel（各 provider 有 cancel 端点的接上；没有的记一条 `cancel_unbilled` 日志/计数），再走本地退款；`demo` 路径保持现状（`wkCancel` 已处理）。

---

## 3. Medium

### M1 · 停用渠道不阻止已排队任务继续派发与扣费 — CONFIRMED（代码路径）

- **位置**：`workers.go:392` `wkTick` 内渠道查询 `SELECT concurrency_limit, provider, timeout_seconds FROM channels WHERE id = ?`（不含 `enabled`）；`wkLaunchQueued` 用它判断并发后照常启动。
- **机制**：管理员"停用"渠道后，队列中 `queued` 任务仍会被启动、提交上游、消耗积分；只有"删除"渠道才会让 `failGeneration` 以"渠道已删除"失败退款（`admin_delete_test.go` 验证的是删除，不是停用）。重试接口却会因 `!rowBool(channelRow,"enabled")` 返回 400（`routes_media.go:1399`），两处语义不一致。
- **修复草图**：查询加 `enabled`；`lookupChannel` 发现 `enabled=0` 时返回不可用，`wkLaunchQueued` 对这些行调用 `failGeneration(id, "渠道已停用，任务已取消并退款", …)`（或保持 queued 并跳过，由管理员恢复后继续——需产品决策，推荐前者，避免无限挂起）。

### M2 · `actual_cost` 只记录不对账，积分按预估扣 — CONFIRMED（代码路径）

- **位置**：`workers.go:896-900`（视频 `actual_cost` 取自供应商返回）、`workers.go:1416-1420`（图片）；`credits_charged` 只在创建时按 `mediaVideoPrice` / `mediaImagePrice` 计算一次（`routes_media.go:1248/1815/1976`）。
- **机制**：供应商实际用量高于预估（例如带音频、实际时长超出、分辨率档位不同）时，差额由运营方承担；低于预估时也不退差。`extras.go:397-445` 的项目成本统计把 `net`（积分）与 `actual_cost` 并列展示，但两者从不互相校验。
- **修复草图**：至少在 `finalizeDownloaded` / 图片完成时记录 `cost_delta = actual_cost*100 - credits_charged` 并在后台统计/告警（`extras.go` 报表加一列）；若要求"多退少补"，在完成事务里按 `ceil(actual_cost*100)` 补扣/补退（注意余额不足时只退不扣）。

### M3 · `expired_at` 永远为 null，没有保留期清理任务 — CONFIRMED（代码路径）

- **位置**：`schema.sql:142-149`、`schema.sql:194-201`（列存在）；`models.go:165-166,188,239`、`routes_media.go:794,1453,2374`、`routes_core.go:462`、`routes_admin.go:3366` 只读不写；全仓无 `UPDATE … SET expired_at`，无清理本地 `videos/` `images/` `thumbs/` 的定时任务；`activity_logs` 也从不删除（仅有 `activity retention` 设置项）。
- **影响**：API 暴露 `expiredAt: null` 但文档/前端可能据此显示"永久保存"；磁盘只增不减，长期运行后备份体积与 `DELETE` 成本上升。
- **修复草图**：`finalizeDownloaded` 完成时写 `expired_at = now + retentionDays`（设置项，默认 0=不清理）；`wkTick` 每天一次扫描 `expired_at < now` → 删本地文件、清 `local_video_path/local_image_path/thumb_url`、保留行；或明确在文档里写"不做自动清理"并把 `expiredAt` 字段去掉，避免契约误导。

### M4 · 无幂等键：创建接口网络重试/双击即二次扣费 — SUSPECTED

- **位置**：`routes_media.go:152-157` 等 cookie 会话路由不接受 `Idempotency-Key`（仅 agent 路由有幂等，`agent.go` / `TestAgentIdempotencyFailClosedAndFingerprint`）；`handleMediaGenerationCreate` 每次 `newID("gen")` 并扣费。
- **机制**：前端提交时禁用按钮，但浏览器重试、双标签页、脚本调用、移动端断网重发都会生成两条独立任务并扣两次费。`POST /api/generations` 的 body 没有任何去重键。
- **修复草图**：`handleMediaGenerationCreate` / 图片创建读取可选 `Idempotency-Key` 头（或 body `clientRequestId`），在 `generations` 加 `idempotency_key TEXT` + `UNIQUE(user_id, idempotency_key)`，命中则 200 返回原行不扣费；前端 `StudioPage.tsx` 提交时生成 `crypto.randomUUID()` 随请求发送，失败重试复用同一个 key。

### M5 · 重试静默夹取时长后按新时长计费 — CONFIRMED（代码路径）

- **位置**：`routes_media.go:1408`（`duration := mediaClampDuration(model, int(rowInt(original,"duration")))`），随后 `mediaVideoPrice(model, duration, …)`。
- **机制**：原任务 `duration=15`，模型当前只允许 `5/10` → 重试不报错，静默按 10 秒提交并扣 10 秒的钱；用户看到的请求参数与实际计费不一致。`bounds_audit_test.go` 与 `duration_input_test.go` 只覆盖了 create 的时长边界，未覆盖 retry 的"原值越界"。
- **修复草图**：同 H1，retry 校验 `mediaDurationAllowed(model, origDuration)`，不合法则 400 让用户重选；若产品要求"自动贴近"，在响应里返回 `adjustedDuration` 并在 UI 明示。

---

## 4. Low

### L1 · 画布复制：标题已满 60 字时" 副本"后缀被截掉，副本与原画布同名 — CONFIRMED

- **位置**：`canvas.go:268` `title := truncateRunes(str(row, "title")+" 副本", canvasMaxTitleRunes)`。
- **实测（`TestProbeCanvasCreateNodeCountAndDupTitle`）**：60 个"画"字的画布 → duplicate → 201，`title` 仍是 60 个"画"，没有" 副本"。
- **修复草图**：先给后缀留位：`base := truncateRunes(title, canvasMaxTitleRunes-3); title = base + " 副本"`（`" 副本"` 是 3 个 rune）。

### L2 · 画布 60 个上限是 check-then-insert，未包事务 — SUSPECTED（未复现）

- **位置**：`canvas.go:143`（create）与 `canvas.go:262`（duplicate）`if len(existing) >= canvasMaxPerUser`，随后单独 INSERT。
- **实测**：59 个已有 + 8 并发 create → 1 个成功、总数 60（探针 `TestProbeCanvasLimitRace`），SQLite 单写者使窗口极窄，未复现。但逻辑上不是原子的。
- **修复草图**：把"计数 + INSERT"放进 `withTx`，或 `INSERT … SELECT … WHERE (SELECT COUNT(*) FROM canvases WHERE user_id=?) < 60` 并检查 `RowsAffected`。

### L3 · 画布表在 `schema.sql` 之外 ad-hoc 建表，删用户/删项目留悬挂引用 — CONFIRMED（代码路径）

- **位置**：`canvas.go:18` `canvasEnsureSchema`（`CREATE TABLE IF NOT EXISTS canvases …`，无 `REFERENCES users(id)`）；`routes_admin.go:1640` `adminDeleteUser` 不清理 `canvases`；画布 JSON 内的 `projectId` 节点在项目删除后不失效（`handleCanvasGet` 原样返回）。
- **影响**：删用户后画布成为无主行（`user_id` 悬空，若将来复用 id 会串数据）；画布打开时引用已删除项目/资产，前端需自行容错。
- **修复草图**：把 `canvases` 并入 `schema.sql`（`user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE`，`project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL` 可选）；`adminDeleteUser` 的删除事务里显式 `DELETE FROM canvases WHERE user_id = ?`；或在 `handleCanvasGet` 对 `data` 里的资产/项目引用做存在性过滤（返回时剔除或标记）。

### L4 · `canvasEnsureSchema` 忽略建表错误，路由照常注册 — CONFIRMED（代码路径）

- **位置**：`canvas.go:18-28`（`_, _ = a.execSQL("CREATE TABLE …")`、`_, _ = a.execSQL("CREATE INDEX …")`）。
- **影响**：建表失败（磁盘满、库被锁、schema 冲突）时服务正常启动，所有 `/api/canvases` 请求在查询阶段报 500，而不是启动期 fail-fast。
- **修复草图**：`canvasEnsureSchema() error`，在 `New()` 里返回错误；索引语句逐条检查错误（`IF NOT EXISTS` 幂等，无需吞错）。

### L5 · 前端提示词长度用 UTF-16 `.length`，后端按 rune 计 — CONFIRMED（代码路径）

- **位置**：`frontend/src/pages/StudioPage.tsx:543` `form.prompt.trim().length > 8000`；后端按 `utf8.RuneCountInString` 计 2..8000 rune。
- **影响**：含 emoji/增补平面字符（如 🎬、部分 CJK 扩展 B）的提示词，前端在 4000 个字符就判超长（比后端严一倍）；纯 BMP 中文/英文则一致。反向无风险（前端不会放过超长）。
- **修复草图**：前端用 `[...form.prompt.trim()].length` 或 `Array.from(...).length` 计 rune，与后端对齐；`maxLength` 属性同理改为计数校验而不是原生 `maxLength`。

### L6 · 画布 PATCH 把数字标题静默转字符串；复制不写审计日志 — CONFIRMED

- **位置**：`canvas.go:199` `canvasCleanTitle(mediaJSString(rawTitle), …)`（探针：`PATCH {"title": 12345}` → 200 `title:"12345"`）；`canvas.go:247` `handleCanvasDuplicate` 未调用 `logActivity`（create/patch/delete 有）。
- **影响**：类型契约宽松（可接受，但与 `data` 必须为 object 的严格度不一致）；复制动作在审计日志里不可见。
- **修复草图**：`title` 只接受 string（否则 400 "标题格式错误"）；duplicate 补 `logActivity(auth.UserRow, "canvas.duplicate", "canvas", newID, …, ip)`。

---

## 5. 已核实安全（复核通过，勿重复修）

| 项 | 证据 |
|---|---|
| 扣费原子性（无透支） | `routes_media.go:1248/1442/1815/1976` 的 `SELECT credits` + `UPDATE users SET credits = credits - ?` 全在 `withTx` 内；`server.go:534` `withTx` 用 `BEGIN IMMEDIATE`（DSN `_txlock=immediate`，`busy_timeout=5000`，WAL）；`lead_credits_test.go: TestLeadCreditsNoOverdraftUnderConcurrency` 通过 |
| 退款幂等（不重复退） | `workers.go:597/601` `UPDATE … SET refunded=1 WHERE id=? AND refunded=0 AND credits_charged>0` 影响 1 行才加钱，同一事务；`TestLeadRefundIsIdempotentUnderConcurrency`、`TestBoundsAuditCancelVsSuccessRefundRace` 通过 |
| 价格数值边界 | `mediaVideoPrice` / `mediaImagePrice` 对 NaN/Inf/负数归零、上限 1e6/秒、1e8 积分封顶，无 int64 溢出（`bounds_audit_test.go: TestBoundsAuditVideoAndImagePriceOverflow`、`edge_qa_test.go: TestEdgeQAPriceBoundaries` 通过） |
| 时长/分辨率/比例/引用数校验（create） | `duration_input_test.go`、`edge_qa_test.go: TestEdgeQAVideoInputValidationEdges / ImageInputValidationEdges` 通过；`mediaCleanRefs` 去重/限数/槽位有 `media_refs_test.go` |
| 取消与成功竞态 | `bounds_audit_test.go: TestBoundsAuditCancelVsSuccessRefundRace`（取消与成功并发，不出现"成功且退款"）通过 |
| 重启恢复 | `workers.go:242` `ensureWorkers`：demo `submitting/processing` → `queued`；真实供应商 `submitting` 且无 `provider_task_id` → `queued`；`processing` 且有 `provider_task_id` 的行由 `wkTick` 的 `wkLaunchPolling` 重新接管轮询（`workers.go:404-410` 附近） |
| 双 worker 抢同一行 | `wkAppState.inFlight` 按 `gen:`/`img:` key 占用 + `wkShouldPoll` 2800ms 节流；同进程内单协程处理一行；跨进程部署未设计（单实例 SQLite，属预期） |
| 删除保护 | 管理员删渠道在有活跃任务时被阻止（`TestAdminDeleteChannelBlocksActiveTasks`）；删生成仅管理员且拒绝活跃状态；删项目/集/分镜走 FK 级联/置空（`schema.sql:111-115`） |
| 画布归属 | `canvasOwned`（`canvas.go:97`）按 `user_id` 过滤，非本人返回 404；60 个上限实测在并发下成立（L2 仅理论窗口）；2MB 编码上限在 `canvasEncodeData` 内校验（请求体另有 3MiB `readJSON` 上限，`server.go:750-755`） |

---

## 6. 建议修复顺序

1. **立刻**：C1（`shotId`/`projectId` 归属校验，约 15 行改动）→ C2（读接口与 `PATCH /api/shots/{id}`、`GET /api/projects/{id}` 归属校验）——两者同一套 helper，一起上。
2. **本迭代**：H1 + H2 + M5（重试校验统一走 create 的校验函数；活跃任务 retry 返回 409；前端 `TasksPage.tsx:171` 隐藏活跃状态的重试）。
3. **本迭代**：H3（轮询错误改为时间窗 + 退避，429 单独处理）、H4（退款错误检查 + 对账扫描）。
4. **下迭代**：H5（下载重试/保留上游 URL 可恢复）、H6（上游 cancel 或记录未取消成本）、M1（停用渠道处理队列）、M2（成本对账）、M3（`expired_at` 清理或去掉字段）、M4（幂等键）。
5. **随手**：L1–L6。

## 7. 复现附件

- 探针位置（仓库外）：`%TEMP%\mg-audit-copy\internal\backend\zz_audit_billing_probe_test.go`，运行：`cd %TEMP%\mg-audit-copy; go test ./internal/backend -run TestProbe -count=1 -v`。
- 覆盖：`TestProbeCrossUserShotOverwrite`、`TestProbeCrossUserReadAndProjectAttach`、`TestProbeRetryQueuedDoubleCharge`、`TestProbeVideoRetryStaleCatalog`、`TestProbeImageRetryStaleResolution`、`TestProbeCanvasCreateNodeCountAndDupTitle`、`TestProbeCanvasLimitRace`（全部 PASS，日志即证据）。
