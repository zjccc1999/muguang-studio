# 幕光 Studio 架构复审 2.0

> 视角：首席工程师复审 · 只读评估 · 2026-12-31
> 基线：`git HEAD a2b229a`（v1.0.2 之后 4 个提交）+ 当时未提交的工作树改动：`internal/backend/http.go`（+1 行，`X-Request-Id`，http.go:366）、新增 `internal/backend/canvas.go` / `canvas_test.go`、新增 `frontend/src/components/RefPreview.tsx` / `styles/ref-preview.css`。行号以该工作树为准；并行改动可能让行号漂移 ±几十行，符号名不变。
> 读者：lead（发布决策）、perf-backend / refactor-backend（改动边界）、后续维护者。

---

## 1. 现状地图

### 1.1 进程与仓库形态

| 层 | 位置 | 规模（行） | 说明 |
|---|---|---|---|
| 入口 / 进程控制 | `cmd/muguang/main.go`, `process.go` | 755 / 550 | 单二进制；运行时目录布局、端口探测、健康检查、子进程/端口控制，注释明言 "No Node.js or launcher process is involved"（process.go:2-3） |
| 桌面壳 | `internal/desktop` | 605+410+128+60(+15) | Windows 专属：Win32 窗口 `appwindow_windows.go`、托盘 `tray_windows.go`；其他平台 `*_other.go` 为桩 |
| 更新器 | `internal/updater/updater.go` | 432 | GitHub Release `go-vX.Y.Z`，按 `ExpectedAssetName(version,goos,goarch)` 选资产，校验 `digest` 的 sha256（updater.go:166,383,397） |
| 嵌入前端 | `internal/webassets` → `webdist/` | 1.5 MB / 86 文件 | `go:embed` 产物，CI 断言含 `dist/index.html` 与 `skills-data/`、不含 `node_modules` |
| 后端 | `internal/backend` | 约 19.8k（前 13 个非测试文件） | **单一 package `backend`**，全部 HTTP/业务/SQL/worker/provider 同包 |
| 前端 | `frontend/src` | 23 pages / 20 components / 9 css | React 19.1.1 + react-router-dom 7.8.2 + recharts 3.1.2 + lucide-react；Vite 7.1.4，TS 5.9.2，Node `>=24 <27` |

后端文件体量（非测试）：`routes_admin.go` 4060、`routes_media.go` 3794、`providers.go` 3119、`routes_core.go` 2361、`workers.go` 1966、`seed.go` 1084、`server.go` 750、`http.go` 653、`extras.go` 491、`agent.go` 456、`security.go` 442、`models.go` 313、`canvas.go` 276（新增）。相对 v1.0.2 均已上涨（如 routes_admin 3890→4060），说明**大文件仍在加速膨胀**。

### 1.2 请求入口与中间件

`Handler()`（http.go:257-415）手工拼装，无第三方 router：

```
statusRecorder → X-Request-Id / nosniff / Referrer-Policy / X-Frame-Options → panic recover → LAN 门禁(isLoopbackRemote)
  ├─ /api/*  → Cache-Control: no-store
  │     → Cookie 写请求 Origin 白名单（http.go:386-399）
  │     → /api/agent/v1/*  → serveAgent（agent.go:173，scope 映射 agentScopeFor agent.go:45）
  │     → GET 且非 agent → 动态 gzip（http.go:404, gzipResponseWriter）
  │     → apiMux：registerCoreRoutes / MediaRoutes / AdminRoutes / ExtrasRoutes / CanvasRoutes / openapi.json（http.go:259-266）
  └─ 其余 → siteMux：/media/* 静态文件（http.go:268-316）+ 嵌入 webdist（hash 资源 immutable 1 年，index no-cache）
```

- 显式路由约 100 条：core 27、media 26、admin 36、extras 4、canvas 6、openapi 1；另有 agent 门面。
- 鉴权入口三类：`requireUser`（30 处）、`adminAuth`（37 处）、`mediaAuth`（33 处，cookie 用户或带 scope 的 agent key），`requireAdmin` 9 处。
- 响应辅助：`a.fail(w, status, message)`（server.go:679）共 255 处调用，**只有 `{"error": string}` 一种错误形状**；成功响应是各 handler 手写的 `map[string]any`。
- `/media/` 不走鉴权：路径清洗 + 顶层目录白名单 + 后缀黑名单 + `EvalSymlinks` 二次包含检查 + `CSP sandbox`（http.go:274-306）。安全性依赖文件名不可猜。

### 1.3 数据模型与 SQLite

- 16 张表（`schema.sql` 321 行）：`users, channels, projects, episodes, shots, assets, generations, prompt_templates, image_generations, settings, activity_logs, llm_channels, script_runs, skills, agent_keys, agent_requests`。`schema.sql` 内 20 个索引；`migrate()` 另建 9 个索引（server.go:364-374）；运行时还有 `idx_users_uuid`、`idx_canvases_user`，以及 `routes_admin.go:1916` 的 user-activity 建表。
- 连接配置集中在 `sqlitePragmaParams`（server.go:149）：`foreign_keys(1)&busy_timeout(5000)&journal_mode(WAL)&synchronous(NORMAL)&_txlock=immediate`，经 DSN 下发到每条连接（server.go:151-180）。
- 连接池 `sqliteMaxOpenConns()` = `max(4, min(8, NumCPU))`（server.go:183-192），MaxOpen = MaxIdle = poolSize（server.go:255-256）；`withTx`（server.go:470-493）依赖 `_txlock=immediate` 取 `BEGIN IMMEDIATE`。
- 访问层：`a.queryRows / queryRow / execSQL`，**247 处**原始 SQL 调用点，`withTx` 仅 **19 处**。每行经 `scanRows`（server.go:422-445）扫进 `[]any` 再转 `Row = map[string]any`（`convertValue` server.go:405）——无结构体、无编译期列校验、每行一次 map 分配。
- `getSetting`（server.go:495-501）每次调用都查库，20 个调用点，无缓存；其中一处在写请求热路径上（http.go:388）。
- 模式演进没有版本号：启动时 `db.Exec(schemaSQL)`（server.go:271，全部 `IF NOT EXISTS`）→ `migrate()` 手写列清单 `ALTER TABLE ADD COLUMN`（server.go:314-340）+ 手写索引清单（364-374）→ `canvasEnsureSchema()` 在路由注册时建表建索引（canvas.go:18-28，错误被 `_, _ =` 吞掉）→ `routes_admin.go:1916` 运行时建 activity 表。**四处 DDL，无 `schema_version`，无回滚脚本。**

### 1.4 同步请求路径（典型）

```
浏览器 api(path)（api.ts:8，credentials:'include'，401 → window 事件 muguang:auth-expired）
  → 中间件（request-id / Origin / gzip）
  → requireUser：Authorization Bearer 或 cookie mg_token → verifyToken(HMAC) → SELECT * FROM users WHERE id=?（每次请求一次查库，校验 status 与 pwv）security.go:264
  → handler：读 body(限额) → 若干 queryRow/execSQL → 信用扣减与任务落库在同一 withTx（如 handleMediaGenerationCreate routes_media.go:934；重试 :1274；图片 :1538）
  → 写 map[string]any 响应（gzip 压缩）
```

同步路径里 handler 直接做：参数校验、SQL、余额/信用、文件 I/O（上传/缩略图）、组装 JSON，全在一个函数里。

### 1.5 异步任务管线（worker）

- 无独立队列表：**业务表本身即队列**（`generations` / `image_generations` / `script_runs` 的 `status`、`provider_task_id`、`error`、`log` 列）。
- 每 `App` 一个状态机 `wkAppState{mu, inFlight map[string]bool, cancels, transient, transientMsg, lastPolled, ticking}`（workers.go:28 起）；包级 `wkStates` + `taskStateMu` 串行化终态迁移与退款。`DISABLE_WORKERS=1` 可关。
- 启动恢复 `ensureWorkers()`（workers.go:242-256）：demo 任务 `submitting/processing → queued`；非 demo 的 `submitting` 且无 `provider_task_id` → `queued`；`script_runs` 的 `processing` → 直接 `failed`（"本地服务重启导致任务中断，请点击重试"）。随后 `go wkSweeper(st)`。
- 主循环 `wkSweeper`（workers.go:258）：**1200 ms ticker**，单 goroutine，`ticking` 防重入。
- 每 tick `wkTick`（workers.go:298-470）：缓存 channels / 活跃视频 / 活跃图片；取 `generations` queued 且无 provider_task_id `LIMIT 20`；取**所有**带 task id 的活跃视频行轮询；图片队列 `LIMIT 20` + 全部活跃图片轮询；`script_runs` queued `LIMIT 10`，并发上限 2。按 `channels.concurrency_limit` 与 demo 限 1 控制并发。每 key 轮询最小间隔 `wkShouldPoll` 2800 ms。
- 启动任务：`wkLaunchGeneration`(478) / `wkLaunchImage`(496) / `wkLaunchScript`(514) 各起一个 goroutine，`context.CancelFunc` 记在内存 `cancels`。
- 下载与落盘：
  - 视频 `finalizeDownloaded`（workers.go:927）：`provDownloadToFile` 流式写 `outputs/<id>.mp4`，校验 ≥1024 字节，生成 640px 海报，`recomputeShot`，清 transient。
  - 图片 `finalizeImage`（workers.go:1468）：`provDownloadRemote` **整包读进内存（上限 1 GiB）** → 拒 svg/html/xml → magic 嗅探 → `wkWriteFileAtomic`（workers.go:1552，temp+Sync+Rename）→ `image.Decode` 全分辨率解码 + 720px 缩略图。
- 取消/重试/退款：`cancelImageGeneration`（workers.go:1587）等在 `taskStateMu` 下完成状态迁移与信用退回；`wkEnsureDemoCanceled`（workers.go:1129）。

### 1.6 Provider 适配层（providers.go 3119 行）

- 统一 HTTP 客户端：`provClient(proxyRaw, timeout)`（providers.go:183）按归一化代理 URL 缓存 `*http.Transport`（MaxIdleConns 16 / per-host 8 / idle 30s / TLS 15s）。代理优先级：`channel.proxy_url → setting outbound_proxy → env OUTBOUND_PROXY`（`provProxyFor`）。
- 请求封装 `provRequest`（providers.go:216）：响应体 `LimitReader 8 MiB`。
- 轮询按协议分派：`provPollVideo`（:1504）→ Seedance（:1021）/ Ark（:1296）/ OpenAI（:1435）；`provPollImage`（:1856）；单次轮询超时 90 s，下载 300 s。
- 下载两路：`provDownloadRemote`（:1518）读进内存，`io.LimitReader 1GiB+1`；`provDownloadToFile`（:1556）流式写 `.download-*.part` 再 `Rename`，同样 1 GiB 上限。
- 错误分类：`provNetError` / `provErr` 带 `retryable`。
- SSRF 防护 `prov_target_guard.go`（111 行）`provDownloadTargetAllowed`：仅 http/https；`provHostIsPrivate` 命中时只允许与 channel `base_url` 同域；`localhost` / `*.localhost` 拒绝；**仅对 IP 字面量判定，不做 DNS 解析**，注释明说 DNS rebinding 不在范围（prov_target_guard.go:79-82）。

### 1.7 认证 / 会话 / Agent API

- 密钥：`APP_SECRET` ≥16 字符，否则 `data/master.key` 随机 48 字节、0600（`initSecurity`，security.go）。密码 `scrypt N=16384 r=8 p=1`，盐 16 字节，64 字节输出。渠道密钥 AES-GCM，格式 `v1:iv:tag:data`，密钥 `sha256("muguang:"+Secret)`。
- 会话：自签 HMAC-SHA256 token，claims `sub, role, email, iat, exp(=iat+7d), pwv(=sha256(password_hash)[:8])`；只校验签名与 `exp`，无 issuer/audience/吊销表；改密通过 `pwv` 失效旧 token（不含 `pwv` 的旧 token 到过期前仍有效）。Cookie `mg_token` HttpOnly SameSite=Lax Max-Age 604800，`Secure` 仅在 `COOKIE_SECURE=1` 时加。
- 限流：`rateLimiter` 固定容量 FIFO 5000、窗口 1 分钟（security.go:309-395），进程级。
- Agent API：`/api/agent/v1/*` 经 `serveAgent`（agent.go:173），`agent_keys` 表 + `agent_requests` 审计表；按 method+path 映射 scope（agent.go:45-）。

### 1.8 更新器 / 桌面壳

- `updater.Check` 请求 GitHub Releases，解析 `go-v` 标签，按平台/架构选资产并读 `digest` sha256；`ResolveToken` 支持 token。`adminDownloadUpdate`（extras.go:200）流式下载，`io.Copy(io.MultiWriter(tmp, hasher), LimitReader 512MiB)`（extras.go:317）后校验再 `Rename`（:332）；`TestAuditUpdateDownloadRejectsUnverifiedAssets`（security_audit_test.go:319）守护。
- 桌面壳仅 Windows 真实实现：WebView2 窗口 + 托盘；`cmd/muguang/process.go` 负责运行时目录、端口文件、健康探针、启停。macOS/Linux 以 `*_other.go` 编译通过但无窗口/托盘。

### 1.9 前端结构与状态

- 入口 `main.tsx`(13) → `App.tsx`(128，路由) → `context.tsx`(168，全局 auth/设置) + `hooks.ts`(124)。API 封装只有 `api.ts` 51 行：`api/post/patch/put/del`，`ApiError(status)`；**117 处调用点**，每页各自 `useState` 管 loading/error/data（全 `src` 共 324 个 `useState`）。
- 共享轮询已起步：`components/polling.ts` 的 `startVisibilityPolling`（页面隐藏暂停、串行 flight、失败指数退避上限 8×），但目前**只有 `hooks.ts` 两处使用**，其余页面仍是各自 `setInterval/setTimeout`。
- 巨型页面：`StudioPage.tsx` 83 KB、`ImageStudioPage.tsx` 50 KB、`ScriptWorkbenchPage.tsx` 37.6 KB、`AssetsLibrary.tsx` 33 KB、`AdminChannels.tsx` 33 KB、`ReferenceLightbox.tsx` 29 KB。
- 样式：9 个全局 CSS 共 **240 KB** 源文件（`pages.css` 48K、`studio.css` 46K、`script-image.css` 42K、`admin.css` 40K、`base.css` 25K、`reference-lightbox.css` 19.5K…），无 CSS Modules / 设计 token 约束，构建后单 CSS chunk 140 KB。
- 构建产物：`frontend/dist` 1.4 MB / 75 文件，已按路由分包：`admin-charts` 397 KB（recharts）、`index` 299 KB、`StudioPage` 73 KB、`ImageStudioPage` 40 KB、`once` 53 KB。
- `types.ts` 293 行手写类型；后端已输出 `/api/openapi.json`（http.go:251 `serveOpenAPI`），但前端未由它生成或校验，存在漂移。
- 前端工具链：`package.json` 仅 `dev / build / typecheck`，**无 lint、无单元测试、无 e2e**。

### 1.10 构建与发布

- `scripts/build-go-frontend.mjs` → `scripts/package-go-release.mjs` → `scripts/verify-go-runtime.ps1|.sh`。
- `.github/workflows/go-release.yml`：`test`（ubuntu）：Node 24、Go 由 go.mod 决定、构建前端、`npm run typecheck`、断言 embed 内容、`go test ./...`、`go test -race -count=1 ./...`、`go test -count=3 ./internal/backend`、`go vet ./...`。`build`（needs test）：windows/linux/darwin × amd64/arm64 五目标；版本取自 `go-vX.Y.Z`，`-ldflags -X version.Version`。
- 当前版本 1.0.2；最近提交：`a2b229a` 文档拆分、`38cf04f` 缩略图并发测试、`b4301a8` SSRF/响应损坏修复 + SQLite 调优 + 限流重写。

### 1.11 测试现状

- `internal/backend` 测试文件 20+，`Test*` 函数 **119 个**；大文件：`edge_qa_test.go` 2269 行、`model_catalog_test.go` 1046、`go_core_edge_test.go` 959、`go_security_edge_test.go` 872、`audit_probe_test.go` 825、`perf_test.go` 631；基准：`perf_route_bench_test.go`(399)、`perf_thumb_bench_test.go`(261)。另有 `internal/updater/updater_test.go` 753、`cmd/muguang/main_test.go` 1072、desktop Windows 测试。
- 缺口：无覆盖率门槛、基准无回归阈值、无旧版本数据库升级测试、无前端测试、无浏览器 e2e。

---

## 2. 结构性优点（不可破坏）

1. **单二进制、纯 Go、零运行时依赖**：`modernc.org/sqlite`（无 cgo）+ `go:embed` 前端 → 五目标交叉编译、拷贝即用；CI 显式断言 embed 内容。这是产品形态的根，任何重构不得引入 cgo 或运行时 Node。
2. **有测量依据的 SQLite 配置**（server.go:130-192）：`synchronous=NORMAL` 让三语句提交从 ~2.09 ms 降到 ~0.18 ms（11.3×，注释 server.go:132-138）；`_txlock=immediate` 让写者在 `busy_timeout` 上排队而非在锁升级时直接 `SQLITE_BUSY`；明确**不设** `cache_size/temp_store/mmap_size`（实测读反而慢 13%，server.go:144-148）。这些注释本身是资产。
3. **事务化信用账本**：扣费与任务落库同一 `withTx`；终态迁移与退款由 `taskStateMu` 串行化（workers.go），重试/取消路径有专门测试。账本正确性优先于吞吐。
4. **成体系的安全基线**：AES-GCM 渠道密钥、scrypt 口令、随机 master.key 0600、Cookie HttpOnly+SameSite+Origin 白名单、LAN 门禁、`/media` 符号链接与路径包含校验 + CSP sandbox、provider 下载目标白名单、逐层字节上限（provider JSON 8 MiB、下载 1 GiB、更新包 512 MiB、上传字段限额）、有界限流表 5000。每项都有测试（`security_audit_test.go`、`bounds_audit_test.go`、`lead_hardening_test.go`、`go_security_edge_test.go`）。
5. **Provider 抽象在正确的高度**：channel 行 + 按协议分派的 poll 函数 + 下载/落盘分离 + 可重试分类 + 传输层复用。新增模型主要是加一个 poll 函数和目录条目，而不是改 worker。
6. **前端交付形态合理**：路由级代码分割、hash 资源 immutable、`index.html` no-cache、预压缩 gzip 缓存、嵌入前预构建；新共享轮询器方向正确。
7. **测试/CI 纪律高于同规模项目平均线**：race 检测、后端 `-count=3` 重复跑、安全/边界/基准/审计探针成组存在、五目标构建门禁。

---

## 3. 结构性问题与风险（按优先级）

### R1 · P0 · God-files 与传输/业务/SQL 混杂
- 证据：routes_admin 4060、routes_media 3794、providers 3119、routes_core 2361、workers 1966；`a.queryRow(s)` 247 处散落在 handler 里；`withTx` 仅 19 处；响应全是手写 `map[string]any`；`Row = map[string]any` 动态行（server.go:422-445）无编译期列校验，每行一次 map 分配。
- 后果：改一处要读几千行；单元测试只能走 `httptest` 整链路（因此才有 2269 行的 `edge_qa_test.go`）；并行开发冲突集中（本轮 perf / refactor / lead 三人同时动 routes_* 与 server.go 就是例证）；新人上手成本 ≈ 全量读代码。
- 方向：按领域拆包 + 类型化 store；不是重写，是「抽出」——先让新代码（canvas）按新边界写，再逐步搬旧代码。

### R2 · P0 · 进程内 worker 与单实例假设
- 证据：1200 ms ticker 单循环（workers.go:258-259）；无 job 表，状态即业务表；启动恢复是手写清单（workers.go:242-256），`script_runs` 重启直接判失败；每 tick 对「所有活跃视频/图片」全量轮询查询（workers.go:298-470），活跃数增长时单 tick 成本线性上升；`inFlight`/`cancels` 是进程内 map，第二个进程连同一 DB 会重复拉起（无租约/锁）；取消句柄重启即丢；关停（server.go:383-403）取消 ctx 后，已提交给 provider 的任务只能等下次启动由 sweeper 接回，期间信用处于冻结态。
- 风险等级：单用户本地部署可接受；一旦 LAN 多用户 + 长任务（视频数分钟）成为常态，恢复语义与可观测性会先于性能出问题。

### R3 · P1 · 纯轮询进度
- 证据：全仓 `text/event-stream|EventSource|WebSocket` 命中 **0**；前端任务页定时拉取（`startVisibilityPolling` 仅 2 处使用，其余页面自建 timer）；worker 自身对 provider 最短 2800 ms 轮询（`wkShouldPoll`），叠加 1200 ms tick。
- 后果：端到端状态可见延迟下界 ≈ 1.2 s + 2.8 s（provider 侧另有其延迟）；每个打开页面的每个任务每几秒一次完整 HTTP 请求（含一次用户查库 + 一次任务查库）；多标签页/多用户线性放大。这是「请求量」层面最大的一笔浪费，也是收益最快的优化点。

### R4 · P1 · 每请求固定开销与无缓存
- 证据：`optionalUserRow` 每请求 `SELECT * FROM users WHERE id=?`（security.go:264 路径）；写请求 Origin 校验里 `a.getSetting("public_base_url")` 直接查库（http.go:388）；`getSetting` 无缓存（server.go:495-501，20 处调用）；`/media` 每请求两次 `EvalSymlinks`（http.go:299-301）；`queryRows` 全量扫进 map 切片再取第一行（`queryRow` 也走 `queryRows`，server.go:455-464）。
- 后果：非生成类 API 的 p50 被固定成本主导（鉴权查库 + 设置查库 + 动态 SQL 解析 + map 分配 + JSON 反射序列化）；SQLite 读连接只有 4–8 条（server.go:183），与 worker tick 共享。

### R5 · P1 · 模式演进失控风险
- 证据：四处 DDL（见 1.3）；无 `schema_version`；`migrate()` 的索引清单与 `schema.sql` 部分重复（如 `idx_generations_status` 与 `idx_generations_status_created`、`idx_script_runs_project` 与 `idx_script_runs_project_created`）；`canvasEnsureSchema` 在路由注册时执行且忽略错误（canvas.go:18-28）；`migrate()` 只做「加列」，无数据迁移/回填框架（users.uuid 回填是特例硬编码 server.go:341-356）。
- 后果：新表（canvas）已经绕开 `schema.sql`；再过几个功能就会出现「新装库与老库索引不一致」；升级失败无法定位到版本；2.0.0 若带破坏性变更将没有回滚路径。

### R6 · P1 · 可观测性接近空白
- 证据：`X-Request-Id` 已在响应头生成（http.go:366），但全仓无访问日志、无结构化日志（`logf` 约 17 处，全是错误/启动信息）、无 metrics（`expvar|prometheus|/metrics` 命中 0）、无 tracing；request id 不进日志也不进错误体。
- 后果：无法回答「这条生成为什么慢」「哪个 channel 错误率高」「tick 是否卡住」「p95 是多少」；性能优化只能靠猜和基准。

### R7 · P1 · 错误分类学缺失
- 证据：`a.fail(w, status, message)` 255 处，响应恒为 `{"error": string}`（server.go:679）；无错误码、无字段级错误、无可重试标记；前端按状态码与中文文案做分支（api.ts 401/403 特判）。
- 后果：前端无法区分「余额不足/渠道未配置/参数非法/上游超时」做不同引导；agent API 调用方只能解析自然语言；日志与 UI 无法对账。

### R8 · P2 · 配置来源分散
- 证据：`os.Getenv` 44 处（非测试）+ `settings` 表 + `.env` 加载进进程环境（server.go:212）+ `APP_SECRET`/`data/master.key`；同一语义可能来自 env 或 settings（出网代理、公网地址、LAN 开关）；无集中校验。
- 后果：排障时「到底读的是哪个值」不明确；`APP_SECRET` 轮换会同时作废全部渠道密钥与所有会话，文档与运维提示需明确。

### R9 · P2 · 测试金字塔失衡
- 证据：Go 后端 119 个测试很扎实，但 `edge_qa_test.go` 单文件 2269 行；前端 0 测试、0 lint；无 e2e；无覆盖率门槛；基准存在但 CI 无回归阈值；无「v1.0.2 数据库 → 当前版本」升级测试。
- 后果：后端重构（R1）缺乏包级单测保护，只能靠集成测试兜底；前端重设计（StudioPage）没有自动化回归网。

### R10 · P2 · 前端：巨型页面 + 手写数据层 + 样式蔓延
- 证据：StudioPage 83 KB、ImageStudio 50 KB；117 处 `api()` 调用各自维护 loading/error；324 个 `useState`；`startVisibilityPolling` 仅 2 个使用者；`types.ts` 手写 293 行与 openapi.json 无关联；9 个全局 CSS 240 KB、单 CSS chunk 140 KB；`admin-charts` 397 KB（仅管理端，已分割，可接受）。
- 后果：Studio 重构（本轮进行中）每次改动回归面大；轮询逻辑各页行为不一致（退避、可见性、并发取消）；类型漂移只能到运行时暴露。

### R11 · P3 · `/media` 未鉴权
- 证据：http.go:268-316 无任何会话校验，依赖不可猜 ID 与路径包含校验。本地单用户可接受；LAN 模式下同一网段可读全部已生成媒体（若知道路径）。至少应在文档中标注，LAN 模式可考虑签名 URL 或复用 `mediaAuth`。

### R12 · P3 · SSRF 防护的已知缺口
- 证据：prov_target_guard.go:79-82 只判 IP 字面量，不解析域名；非 IP 主机名默认视为公网。威胁模型内仅管理员可配渠道，风险低；但「管理员误配/被诱导配一个解析到内网的域名」不在防护内。记录在案，不必现在改。

---

## 4. 性能上限分析（回应「100×」）

先给结论：**生成类任务的墙钟时间由 provider 决定，代码拿不到 100×；能拿到 10–50× 的是轮询流量与 worker 的写放大；交互 API 的合理期望是 2–5×。** 分层的真实上限：

| 层 | 当前瓶颈（证据） | 手段 | 现实倍数 | 物理上限 |
|---|---|---|---|---|
| 状态可见性 / 前端请求量 | 轮询：tick 1.2 s + provider poll 2.8 s + 页面自建 timer（R3） | SSE 推送 + 事件合并 + 统一 hook | 每客户端请求数 **10–50×** 下降；状态延迟 3–4 s → <0.5 s | 单机长连接数；本地 LAN 数百连接无压力 |
| 交互 API p50 | 每请求用户查库 + 设置查库 + map 行扫描 + 动态 SQL（R4） | 设置内存缓存（写时失效）、token→用户短 TTL 缓存或版本号失效、`queryRow` 单行扫描、关键查询类型化 | **2–5×**（p50 若 2–5 ms → 0.5–1.5 ms） | 本地回环 RTT 与 JSON 序列化，µs–ms 级 |
| 读路径 SQLite | WAL，4–8 连接，索引已补（EXPLAIN 验证，server.go:361-374） | 去掉重复索引定义、合并 `queryRows` 分配 | 1.2–2× | 单进程读并发受连接数限制，但点查 µs 级，不是瓶颈 |
| 写路径 SQLite | 单写者；`synchronous=NORMAL` 下提交 ~0.18 ms（实测，server.go:134）；worker 每次 patch 一次写（状态、日志、transient 分多次） | 写合并：日志/进度按 500 ms 批量 flush；终态一次事务；可选单写协程队列 | 写事务数 **5–20×** 下降 | 单写者理论上限 ~5000 提交/s（0.18 ms），含索引与争用现实 **数百–1–2k 写事务/s**；`busy_timeout` 5 s，长写事务会阻塞所有写者。本产品当前写速率远低于此，**SQLite 不是现阶段的墙** |
| Worker / provider 吞吐 | 每任务：提交 1 次 + 每 2.8 s 轮询 + 1 次下载；吞吐 = Σ channels.concurrency_limit | 降低轮询成本、流式下载（去掉 1 GiB 内存整包）、按 channel 并发调优 | 应用侧开销降 2–5×；**端到端吞吐 ≈ 1×** | 由上游视频/图片生成时长（秒–分钟级）与账号并发额度决定，与代码无关 |
| 媒体分发 | `http.ServeFile` 已支持 mp4 Range（http.go:307-309）；Cache-Control 1 h/24 h；每次两次 `EvalSymlinks` | 内容哈希文件名 + immutable、列表接口先给缩略图 | 图库场景 **3–10×**（请求数与字节数下降） | 磁盘顺序读与 LAN 带宽；单机万兆前无虞 |
| 前端加载 | dist 1.4 MB，已按路由分割；recharts 397 KB 仅管理端 | 保持；StudioPage 拆分后进一步按需 | 首屏 1–2× | 本地静态服务，已足够 |

**关于「100×」的诚实回答**：唯一能接近 100× 的维度是「轮询产生的 HTTP 请求数与 DB 查询数」（10–50× 可达，叠加缓存后接近 100×）；其次是 worker 日志/进度写事务数（5–20×）。生成吞吐、端到端生成耗时、单请求延迟都不存在 100× 的物理空间——谁承诺这个数，谁在骗人。真正该追的指标是：状态延迟 p95、每任务 DB 写次数、每任务 provider 轮询次数、交互 API p95、活跃任务 ≥100 时 tick 时长。

---

## 5. 目标架构：2.x → 3.0（务实分阶段）

原则：**不改产品形态（单二进制 + SQLite + 嵌入前端）；先立边界再搬代码；每个阶段独立可发布、可回滚；新代码立即按新边界写，旧代码按触碰顺序迁移。**

### Phase 0 —— 2.0.0 之前/同期（止血与定界，3–5 人日）

| 步骤 | 内容 | 证据/落点 |
|---|---|---|
| 0.1 | canvas 的 DDL 迁回 `schema.sql`，删除 `canvasEnsureSchema` 运行时建表；或先加 `schema_version` 并把它登记为 v2 | canvas.go:18-28 |
| 0.2 | 加访问日志中间件：`request_id, method, path, status, dur_ms, bytes, user_id`，一行一条走 `log/slog`；错误响应回带 `request_id` | http.go:359-414 |
| 0.3 | `settings` 内存缓存（`sync.RWMutex` + map，`setSetting` 失效；多进程不适用——当前就是单进程假设，写明） | server.go:495-506 |
| 0.4 | 用户查库缓存：按 token 的 `pwv`+`sub` 缓存 ≤30 s，或 `users` 表加 `auth_version` 自增列，用户改密/禁用时自增；先做后者更简单正确 | security.go:264 路径 |
| 0.5 | `fail()` 增加可选 `code` 字段（`{"error","code"}`，向后兼容），新代码必须带 code；`api.ts` 透出 `code` | server.go:679，api.ts |
| 0.6 | 写 `docs/architecture-review-2.0.md` 的包边界约定（见 Phase 1）并在 CONTRIBUTING 声明：新增后端文件不得再进 `routes_*.go` | 本文档 |

- 风险：0.4 的缓存若失效不彻底会放行已禁用用户——用「版本号列」方案规避 TTL 问题。回滚：每步独立提交，逐条 revert。
- 验收：访问日志可 grep 到 request id；交互 API 基准（`perf_route_bench_test.go`）p50 提升可测。

### Phase 1 —— 2.1–2.3（拆包 + 事件推送 + 前端数据层，10–15 人日）

**后端包边界**（都在 `internal/` 下，模块路径不变）：

```
internal/backend      HTTP 传输层：路由注册、中间件、请求解析、响应编码、鉴权入口（薄）
internal/store        DB 打开/PRAGMA、withTx、类型化查询（每表一个文件）、schema_version 迁移器
internal/media        storage 路径、上传、原子写、缩略图、/media 处理器、媒体格式嗅探
internal/generations  任务状态机：队列语义、租约、终态迁移、退款、恢复；不 import net/http
internal/providers    渠道客户端、poll 函数、下载、代理传输、目标白名单
internal/events       进程内事件总线（发布/订阅），SSE 处理器
```

- 依赖方向单向：`backend → {generations, media, store, providers, events}`；`generations → {store, providers, events, media}`；`providers` 不依赖 `store`（channel 以结构体传入）。
- 步骤：
  1. 先建 `internal/store`：`DB` 封装 + `withTx` + 迁移器（`schema_migrations(version, applied_at)`，迁移文件 `0001_init.sql` 为现有 schema 快照，`0002_canvas.sql`；启动时按版本顺序在单事务内执行；保留 `PRAGMA table_info` 幂等兜底给已有库打基线版本 1）。
  2. 建 `internal/providers`：把 `providers.go` + `prov_target_guard.go` 整体移入，导出 `Channel` 结构体与 `PollVideo/PollImage/DownloadToFile/DownloadRemote`；用现有 provider 测试护航。
  3. 建 `internal/generations`：把 `workers.go` 的 tick/launch/finalize 移入，`App` 只保留 `StartWorkers(ctx)` 与 `Cancel(id)`；同时修两件事——活跃轮询查询加 `LIMIT`+分页、日志/进度写合并（500 ms 或终态 flush）。
  4. 建 `internal/events` + `GET /api/events`（SSE，按用户 topic；事件：`generation`, `image_generation`, `script_run`, `asset`, `credit`）。前端 `startVisibilityPolling` 改为：`EventSource` 可用则事件驱动刷新，失败/断线退避后回落到轮询。**保留全部现有 GET 接口**，SSE 是加速层不是替代品。
  5. `internal/media`：抽 `/media` 处理器、上传、`wkWriteFileAtomic`、缩略图；`finalizeImage` 改流式下载 + 磁盘解码（去掉整包 1 GiB 内存）。
  6. 前端数据层：`frontend/src/data/` —— 类型化 client（由 `openapi.json` 生成或手写并由 `tsc` 对照校验）、轻量 query cache（~150 行：key → {data, error, loading, subscribers}，或引入 TanStack Query）、`useLiveResource(key, fetcher, {sse})` 统一替代各页 `useEffect+setState+timer`。
  7. StudioPage 拆分：按本轮「mention editor / 参考图 / 分镜 / 任务面板」拆成 `features/studio/*` 子组件，状态收敛到 1–2 个 hook；CSS 按组件拆文件并加命名前缀。
  8. 测试：新增 `store`、`generations`（假 provider）包级单测；前端加 Vitest + Testing Library（至少 hooks 与 polling 回退逻辑）；e2e 用 Playwright 冒烟 3 条：登录→建项目→提交生成（假 provider）→看到状态流转；CI 加 `go test -coverprofile` 并公布基线（不设硬门槛，先可视化）。
- 风险：拆包期间并行冲突——**同一时间只允许一个包搬迁 PR**，搬迁 PR 只移动代码不改逻辑（除列出的两处修复）；SSE 在反向代理/浏览器连接数限制下的行为（本地直连无此问题，LAN 经代理时回落轮询）。
- 回滚：每步独立 PR 可 revert；SSE 由前端开关 `VITE_SSE=0` 一键回退；迁移器只做加表/加索引，2.0 库对 2.3 二进制向后兼容。
- 验收：`internal/backend` 单文件 ≤ 1500 行；`generations`/`providers` 不 import `net/http`；SSE 下状态延迟 p95 < 500 ms；活跃任务 100 时 tick < 50 ms；每任务写事务数下降 ≥5×。

### Phase 2 —— 3.0（当多用户 LAN / 任务量真的到来，20–30 人日）

- **持久化作业表** `jobs(id, kind, ref_id, status, attempts, lease_owner, lease_until, next_run_at, last_error)`：worker 以 `lease_until` 认领，进程崩溃后租约过期自动重排；`script_runs` 不再因重启直接失败而是 `requeue`；提交幂等由 `provider_task_id` 唯一约束保证。
- **单写协程**（可选）：所有写事务投递到带缓冲 channel，由唯一 goroutine 串行执行，彻底消除 `SQLITE_BUSY` 等待；读仍走连接池。仅当指标显示 `busy_timeout` 命中或写等待明显时再做。
- **可观测性**：`/metrics`（Prometheus 文本或 expvar）：HTTP p50/p95/p99、tick 时长、队列深度、provider 轮询成功率/延迟、下载字节、写事务耗时直方图；`slog` JSON 日志 + request id 贯穿；慢请求阈值告警日志。
- **限流/背压**：按用户与按渠道的任务队列上限，超出返回 `429 + code`；worker 并发按渠道额度自适应。
- **触发条件（做 Phase 2 的判据）**：持续写事务 > 200/s，或活跃任务常驻 > 200，或 LAN 并发用户 > 10，或出现 `SQLITE_BUSY` 日志。未达到就不做。
- 若有一天 SQLite 真到上限（> 1–2k 写事务/s 持续、写等待成为主因）：才考虑 Postgres；因 `internal/store` 已是唯一 DB 入口，替换成本可控。Redis 在本架构里没有不可替代的角色（SSE 扇出是进程内内存操作）。

**工作量汇总**：Phase 0 ≈ 3–5 人日；Phase 1 ≈ 10–15 人日（其中拆包 6–8、SSE+前端数据层 4–5、测试 2–3）；Phase 2 ≈ 20–30 人日，且以指标为触发条件。

---

## 6. 不建议做的事（过度设计陷阱）

1. **拆微服务**（API / worker / gateway 分进程）：单二进制、单机 SQLite、本地用户，拆分只带来网络故障面、部署复杂度和跨进程事务问题；worker 与 API 共享事务账本是优点不是缺点。
2. **现在就上 Redis / Postgres / 消息队列（asynq、NATS、Kafka）**：提交耗时 0.18 ms、写速率远低于单写者上限；引入外部依赖会破坏「拷贝即用、零依赖」的核心卖点。等 Phase 2 的指标触发再说。
3. **换语言重写**（Rust 后端、Go 前端 SSR、Next.js）：现有 Go 代码质量与测试密度高于平均线，瓶颈不在语言。
4. **引入重型 ORM / 依赖注入框架 / 六边形架构全套**：`Row=map[string]any` 的问题用「每表一个类型化 store 文件」解决即可，不需要 GORM/ent/wire。
5. **用 WebSocket 替代 SSE**：状态推送是单向的；SSE 走普通 HTTP、自动重连、穿透代理更好。真有双向需求（协同编辑画布）再议。
6. **切 cgo SQLite（mattn/go-sqlite3）**：失去纯 Go 交叉编译；除非 profiling 证明 `modernc` 扫描开销是主瓶颈（目前不是）。
7. **provider 插件化 / 动态加载**：渠道是数据（表行 + 协议枚举），加模型 = 加一个 poll 函数，插件系统只会增加抽象税。
8. **把认证换成 OAuth/OIDC/外部 IdP**：本地/LAN 自托管产品，自签 HMAC + cookie 足够；补齐 `pwv`/禁用即时失效即可。
9. **为「100×」做大规模并发重构**：生成墙钟由 provider 决定；把力气花在轮询流量、写放大、状态延迟这些可测的地方。
10. **在 Phase 1 之前重写前端状态管理为 Redux/Zustand 全家桶**：一个轻量 query cache + `useLiveResource` 足够，先拆 StudioPage。

---

## 7. 2.0.0 发布检查清单（给 lead）

**Canvas（本轮新增，canvas.go / canvas_test.go）**
- [ ] `canvases` 建表进入统一 schema/迁移（`schema_version`），不再由路由注册时执行且不吞错。
- [ ] 每个 `/api/canvases/{id}` 的读/改/删/复制都在 SQL `WHERE` 里带 `user_id = ?`（防 IDOR），跨用户返回 404 而非 403；`canvas_test.go` 覆盖越权用例。
- [ ] 服务端硬约束：文档 ≤ 2 MiB（`canvasMaxDocBytes`）、每用户 ≤ 60 张（`canvasMaxPerUser`）、标题 ≤ 60 runes；`data_json` 必须是 JSON 对象（canvasEncodeData canvas.go:50-60）。
- [ ] 列表接口不返回全量 `data_json`（canvasSummary 只给节点/边计数），详情才给文档。
- [ ] `openapi.json` 补 canvas 六条路由；README/docs 提及画布功能。

**Studio 重构（StudioPage mention 编辑器 + RefPreview）**
- [ ] `npm run typecheck` 与 `npm run build` 通过；无残留 console error。
- [ ] 手动回归：建项目 → 写剧本/分集 → 镜头 mention 引用（角色/场景/道具）→ 保存（手动保存按钮）→ 重新生成到新镜头（`-1` 后缀）→ 刷新后状态一致。
- [ ] 新轮询路径使用 `startVisibilityPolling`（可见性暂停 + 退避），不新增裸 `setInterval`。
- [ ] `RefPreview.tsx` / `ref-preview.css` 不影响既有 `ReferenceLightbox`；键盘 Esc/焦点行为正常。

**本轮后端改动（perf / refactor / SSRF / SQLite 调优）**
- [ ] `go test ./...`、`go test -race -count=1 ./...`、`go test -count=3 ./internal/backend`、`go vet ./...` 全绿（CI test job 同款命令）。
- [ ] 基准不回归：`go test -bench=. -benchmem ./internal/backend`（`perf_route_bench_test.go`、`perf_thumb_bench_test.go`）与 1.0.2 记录对比。
- [ ] SSRF 防护回归：`lead_hardening_test.go`、`go_security_edge_test.go` 的私有目标/重定向用例通过；`prov_target_guard.go:79-82` 的 DNS 缺口写进发布说明的「已知边界」。
- [ ] 限流器容量 5000、`rateLimiterWindowCount` 测试通过（audit_probe_test.go:282-286）。
- [ ] `X-Request-Id` 响应头存在且不泄露内部信息；若加了访问日志，确认日志不含 token/密钥/渠道 key。

**版本与升级**
- [ ] 版本号 1.0.2 → 2.0.0（`internal/version` 与 `go-v2.0.0` tag 一致）；`ExpectedAssetName("2.0.0", goos, goarch)` 与 `package-go-release.mjs` 产物名一致；updater 能识别 1.0.2 → 2.0.0。
- [ ] 数据库变更全部为**增量且向后兼容**（只加表/加列/加索引）；用 1.0.2 生成的 `muguang.db` 实测升级启动成功、旧数据可读；确认 2.0.0 写过的库不会被 1.0.2 打开（无破坏性 ALTER 即可）。
- [ ] 干净数据目录首次启动 + 旧库升级启动 + 带 `data/master.key` 的既有安装三种路径都冒烟。
- [ ] 默认端口 8787 未变；LAN 门禁默认仍为仅回环。
- [ ] 五目标构建成功（CI build matrix）；Windows 产物含托盘/窗口，macOS/Linux 为 `*_other.go` 行为符合 `docs/platforms.md`。
- [ ] `docs/` 更新：features / configuration / go-runtime 与代码一致；CHANGELOG 写明 2.0.0 变更、已知边界（DNS rebinding 不防、`/media` 未鉴权依赖不可猜路径）、回滚方式（换回 1.0.2 二进制即可，无需降级库）。
- [ ] 仓库干净：无未跟踪的临时文件/构建产物/密钥；`webdist/` 与 `frontend/dist` 一致。

---

## 附：一页纸结论

- **守住**：单二进制、纯 Go SQLite + 有测量的 PRAGMA、事务化信用账本、安全基线、provider 抽象、嵌入前端、CI 测试纪律。
- **先修**：god-files 与混杂（R1）、进程内 worker 恢复语义（R2）、纯轮询（R3）、每请求固定开销（R4）、四处 DDL（R5）、无日志无指标（R6）、错误码（R7）。
- **100× 的真相**：轮询流量 10–50×、worker 写事务 5–20×、交互 API 2–5×；生成吞吐 ≈ 1×，由 provider 决定。
- **顺序**：Phase 0（止血定界）→ 2.0.0 发布 → Phase 1（拆包 + SSE + 前端数据层）→ 指标触发才做 Phase 2。
