# RFC：幕光 Studio 目标架构与迁移路径

> 作者：arch（架构重审）· 只读分析，本轮不改生产代码
> 基线：`E:\rj\muguang-studio` HEAD `2081ac9 fix(studio): name regenerated shots with -1 suffix`，工作树干净（`git status --porcelain` 无输出）
> 实测环境：Go 1.26.0 windows/amd64；`go vet ./...` 退出码 0；`go test ./... -count=1` 全绿，36.3s（backend 32.96s / cmd 4.52s / desktop 1.35s / updater 1.46s）
> **运行宿主：Hyper-V 虚拟机。`time.Now()` 量化误差 ~503–522 µs，`timeBeginPeriod` 无效**（`F:\DSH\.team\measurement-protocol.md` 实测，QPC 硬件计数正常）。这条不是本项目的 bug，但它**决定本 RFC 对时间源的所有假设**，见 §1.12 与 §3.6。
> 与 `docs/architecture-review.md`（作者 architect，基线 `8c2c939`）的关系：那篇是**风险登记册**（R1–R22），本篇是**目标架构与迁移工程**。两份文档里的行号属于不同提交，冲突时**以本篇的 HEAD 行号为准**。

---

## 0. 结论先行

1. **不该推倒重写。** 单进程 Go（`net/http` 1.22 方法路由 + `go:embed` React）+ SQLite WAL + 任务表即队列 + 校验下载的更新器，是这个产品的正确形态。它要交付的是「双击即用的本地工作台」，不是分布式服务。任何把 SQLite 换成 Postgres、把任务队列换成外部 broker、把 HTTP 层换成 gRPC 的提案，都在用可部署性换一个它永远不需要的扩展性。
2. **真正的问题只有一个：`internal/backend` 是一个 20,000 行的单包，`*App` 是一个 14 字段的全能结构。** 分层不是缺失，是**没有被编译器强制**——任何函数都能拿到 `*App`，于是任何函数都能发 SQL、写 listener、改设置。`Row map[string]any` 是这个问题最锋利的表达式：它让「handler 直接读 SQL 结果」从一条纪律问题变成了一个类型系统问题。
3. **迁移必须沿三条已验证的切割线做，且每条都能单独合并：**
   - 类型边界（`Row` → 具体 struct）——编译器可验证，零行为变化；
   - 依赖边界（`*App` → 窄接口）——编译器可验证，零行为变化；
   - 文件边界（巨型文件 → 按子域拆）——纯移动，零行为变化。
   三条都不改 SQL、不改业务规则、不改 HTTP 契约，因此**测试无需改断言即可保持绿**。这是本 RFC 的全部方法论。
4. **明确不做的：** 不动 HTTP 路由框架、不动 SQLite 驱动、不动任务队列模型、不动 `internal/desktop`（1,517 行纯 Win32）、不动 `internal/updater` 的校验逻辑、不动前端。理由在 §5 逐条给出。
5. **对 `Handler()`（`http.go:256`）的表态，不两头下注：**
   - **必须拆的：** 每次 `switchListener` 重建 mux 时重跑三处 DDL（§F8）——这是**错误**，不是风格。
   - **必须拆的：** CORS 的 Origin 白名单在**每个带 Cookie 的写请求上读一次数据库**（`http.go:380`）——这是**性能和一致性双错**。
   - **不该拆的：** `apiMux`/`siteMux` 两套 mux、内联的 `/media/` 路径校验、内联的 SPA fallback、内联的 panic 恢复、内联的 gzip 协商。**在这个规模下，它们"内联在一个函数里"是对的选择**，拆出去只会让「一个请求到底经过哪几道关」变得难读。理由见 §5.9。
6. **对时间源的假设（Hyper-V ~500µs 量化）：** 现状**没有任何生产代码依赖亚毫秒定时精度**（实测：仅 2 处 `time.Sleep`，最小 40ms；4 处 `time.NewTimer`，最小 70ms；0 处 `time.Microsecond`）。目标架构**不引入**亚毫秒级的超时/重试/限流控制（§3.6）。唯一被时钟粒度实质影响的现状是**限流器在 1 分钟窗口边界的 ±0.5ms 误差**（相对误差 8.3 ppm）——可以接受，不需要改。另有两处「用 sleep 猜事件」应改（`http.go:504` 等响应写完、`:544` 等端口释放），**但那是抽象问题不是精度问题**。

---

## 1. 现状地图（代码事实，不是 README）

### 1.1 包结构与依赖图

```
cmd/muguang            main.go 755 行；CLI / 托盘编排 / stop / status / check-update
├── internal/backend   13 个非测试 .go，约 20,100 行，13 个 _test.go，8,206 行
├── internal/desktop   纯 Win32 托盘 + 独立浏览器窗口，无 cgo
├── internal/updater   Release 检查与下载校验
└── internal/version   一行常量
```

实测的包间 import 边（`grep muguang-studio/` 全仓）：

| 源 | 目标 | 说明 |
|---|---|---|
| `cmd/muguang` | `backend` / `desktop` / `updater` / `version` | 单向，正常 |
| `backend/extras.go:19` | `updater` | 单向，正常 |
| `backend/http.go:23`、`backend/seed.go:18` | 根包（`//go:embed all:webdist`） | **backend ↔ 根包双向**：根包嵌前端资产，backend 嵌 `openapi.json` |

根包 `assets.go` 反过来不 import `backend`，所以不是循环依赖；但「HTTP 层直接依赖根包的 embed 变量」意味着 **backend 无法在没有前端产物的情况下被单独测试其静态服务路径**（README:310 已承认 `webdist/dist` 缺失时页面 404、`/api/*` 仍可用）。这是一处真实的耦合，但**代价很小、收益更小**，见 §5.6。

### 1.2 `internal/backend` 内部：一个包，13 个文件，618 个函数

| 文件 | 行数 | 函数数 | 职责（实际承担的，不是名字说的） |
|---|---:|---:|---|
| `routes_media.go` | 3,656 | 119 | 素材上传/缩略图/存储 + 视频生成 + 图片生成 + 技能运行 + 路由注册 + **请求期 DDL**（`:118-140`） |
| `routes_admin.go` | 3,906 | 113 | 管理后台 36 条路由 + 设置归一化 + 模型校验 + 用户管理 + Agent Key + **请求期 DDL**（`:1688/:1693`） |
| `providers.go` | 3,001 | 88 | 4 种视频协议 + 图片 + LLM + demo 合成 + HTTP 客户端/Transport 缓存 + 代理解析 |
| `routes_core.go` | 2,278 | 63 | 登录/会话 + 项目/分集/镜头/剧本 + GB18030 解码表 |
| `workers.go` | 1,891 | 62 | 三类任务的提交/轮询/终态/退款 + 1.2s ticker + 重启 sweeper |
| `seed.go` | 1,035 | 35 | 首次种子 + 目录升级 + 内置技能导入 |
| `server.go` | 659 | 41 | `Options`/`App`/`New`/`migrate`/`Close` + **`Row` 类型及其转换器家族** + JSON 助手 |
| `http.go` | 568 | 25 | `Handler()` 总装 + 静态/媒体服务 + gzip + CSRF + LAN 闸门 |
| `extras.go` | 472 | 16 | 杂项接口 + 更新器下载编排 |
| `agent.go` | 433 | 16 | Agent 网关：鉴权→限流→作用域→幂等→**路径重写进内部 mux** |
| `security.go` | 349 | 21 | scrypt/HS256 会话 + AES-GCM 渠道密钥 + 限流窗口 |
| `models.go` | 294 | 19 | `Row` → `map[string]any` 的投影函数 |
| `user_mutations.go` | 5 | 0 | **一个 `sync.Mutex` 变量** |

函数规模实测（Go AST 统计 `internal/backend` 非测试代码）：**618 个函数，≥100 行 34 个，≥50 行 94 个**。最大 10 个：

| 行数 | 语句 | 函数 | 位置 |
|---:|---:|---|---|
| 276 | 275 | `handleMediaGenerationCreate` | routes_media.go:950 |
| 237 | 220 | `adminPutSettings` | routes_admin.go |
| 236 | 239 | `serveAgent` | agent.go:173 |
| 200 | 200 | `adminNormalizeModels` | routes_admin.go |
| 188 | 187 | `mediaSaveImageToAsset` | routes_media.go |
| 187 | 186 | `handleMediaImageGenerationCreate` | routes_media.go |
| 184 | 187 | `provPollSeedance` | providers.go |
| 173 | 168 | `wkTick` | workers.go:298 |
| 169 | 105 | `adminOverview` | routes_admin.go |
| 168 | 136 | `wkBuildSkillPrompt` | workers.go |

### 1.3 路由：96 处注册，**不是**一张 switch

`docs/architecture-review.md` §2.1 写的是「93 条路由全部经 net/http 1.22+ 方法+模式路由」。实测：

```
HandleFunc 注册总数（非测试代码）：96
  routes_admin.go  36
  routes_core.go   27
  routes_media.go  26
  extras.go         4
  http.go           3（含 /api/openapi.json）
```

`registerCoreRoutes` / `registerMediaRoutes` / `registerAdminRoutes` / `registerExtrasRoutes` 在 `http.go:258-261` 被调用。所以「巨型 switch」这个描述**不成立**——路由分派本身是健康的。真正臃肿的是**每个 handler 函数体**（§1.4），以及**同一个文件里塞了路由注册 + 业务 + SQL + 文件 IO**。

**注册风格实测**：96 处注册里 **93 处是方法表达式** `mux.HandleFunc("GET /api/...", a.handleXxx)`，**3 处是内联闭包**（`http.go:262` `/api/openapi.json`、`:323` 与 `:352` 两个 SPA fallback）。**混用程度很轻，不是问题**（§5.9 表态）。

这条修正很重要：它意味着**不需要重做路由层**。perf 域关心的 `ServeMux` 开销在这里没有优化空间（96 条平铺 pattern，Go 1.22 mux 是按段解析的 trie，不是线性字符串比较）。

### 1.3b `Handler()`（http.go:256-407）：一个函数吞掉六层

`Handler()` 152 行内按顺序做了这些事——**括号里是它"本不该"在现场做的事**：

| 行 | 做的事 | 归属层 |
|---|---|---|
| 257-264 | 建 `apiMux`，调 4 个 `registerXxxRoutes` | 路由 |
| 262-264 | 内联闭包注册 `/api/openapi.json` | 路由 |
| 266-314 | 内联 `/media/` 处理器：`Clean` → 顶层白名单 → 后缀黑名单 → `absClean` 前缀校验 → `Lstat` → **`EvalSymlinks` 两次**（:297-299） → CSP/nosniff → `ServeFile` | **安全层 + 文件层** |
| 315-321 | `webassets.WebFS()`，回退 `<root>/dist` | **配置层 + embed 耦合** |
| 323-355 | 内联 SPA fallback（两条分支：有 dist / 无 dist） | 静态服务 |
| 357-361 | 全局响应头（`X-Request-Id`、`nosniff`、`Referrer-Policy`、`X-Frame-Options`） | 安全层 |
| 362-369 | 内联 `defer recover()` + `headerWritten(w)`（**恒 false**，见 §F8） | 安全层 |
| 370-375 | LAN 闸门：`!a.networkEnabled() && !isLoopbackRemote(...)` → 403 | **配置层 + 安全层** |
| 376-404 | `/api/` 前缀：`Cache-Control` → **CORS/Origin 校验**（:378-391，内含 `a.getSetting("public_base_url")` **每请求一次 DB 读**）→ Agent 分流 → gzip 包装 → `apiMux.ServeHTTP` | **安全层 + 配置层 + 传输层** |

**这是本 RFC 对 `Handler()` 的核心判断**：「传输层吞掉了安全层与配置层」——这个描述**准确**。但它的**后果只有两处是真的有害**：

1. **`:380` 每请求读库**（真实成本，真实不一致：同一秒内两次请求可能读到不同白名单）。
2. **`Handler()` 每次被调用都重建 mux**，而 `Handler()` 的唯一生产调用点是 `http.go:553` 的 `switchListener` → 每次局域网开关切换都会重跑 `mediaEnsureSchema` 的 3 个 `ALTER` + 1 个 `CREATE`（§F8）。

其余六层内联的**代价是"读起来长"，不是"跑起来错"**。§5.9 给出为什么拆它们在这个规模下是负价值。

### 1.3c `Handler()` 里的两处具体缺陷（不是风格问题）

| 位置 | 事实 | 后果 |
|---|---|---|
| `http.go:411` | `func headerWritten(w http.ResponseWriter) bool { return false }` | panic 恢复（:365）的 `if !headerWritten(w)` **恒成立**。handler 已写响应后 panic → 二次写 status line → 响应体损坏 + 日志 "superfluous WriteHeader"。归 audit |
| `http.go:358` | `w.Header().Set("X-Request-Id", randomUUID())` | 生成但**从不落日志**（§1.9）。每请求一次 `crypto/rand.Read` 系统调用 + 36 字节拼接。归 perf |

### 1.4 handler 的实际职责链（以 `handleMediaGenerationCreate` 为例，routes_media.go:950-1225，276 行）

单个函数内顺序完成的动作：

1. `a.mediaAuth(w, r)` — 鉴权（:951）
2. `mediaParseJSONBody(r)` — 解析（:955）
3. `a.queryRow("SELECT * FROM channels WHERE id = ?")` — **SQL**（:960）
4. 渠道启用/协议/密钥校验（:969-981）
5. 模型查找 + 模式/时长/分辨率/画幅校验（:982-1024）→ **业务规则**
6. `a.mediaCleanRefs(...)` — 参考素材规范化（:1040）
7. `a.queryRow("SELECT * FROM shots ...")`、`episodes`、`projects` — **3 条远端 SQL 只为了拿名字/id**（:1098/:1112/:1119）
8. `mediaVideoPrice(model, duration)` — 定价（:1139）
9. `a.withTx(...)` 内：`SELECT credits` → 比较 → `UPDATE users SET credits = credits - ?` → `INSERT INTO generations`（:1161-1190）— **事务与扣费**
10. `a.json(w, 201, ...)` — 响应序列化（:1210 附近）

同一模式下另有 `handleMediaImageGenerationCreate`（187 行）、`handleMediaSkillRunCreate`（140 行）、两个 `retry` 变体、三个 `cancel` 变体。这不是「一层缺了」，是**五层被压进一个栈帧**。

### 1.5 `App` 结构：14 个字段，三个互不相干的机器

`server.go:45-66`：

```go
type App struct {
    DB *sql.DB; Root, DataDir, StorageDir, Host string; Port int; Version, Secret string
    mu sync.RWMutex; server *http.Server; listener net.Listener
    boundHost string; boundPort int; closing bool
    wg sync.WaitGroup; cancel context.CancelFunc
    assetThumbStripes [64]sync.Mutex; assetThumbOnce sync.Once
}
```

拆开看是三个生命周期完全不同的东西被焊在一起：

| 真正的主体 | 字段 | 谁在管它的生命周期 |
|---|---|---|
| **配置 + 路径**（不可变） | `Root/DataDir/StorageDir/Host/Port/Version/Secret` | `New()` 之后从不改变 |
| **HTTP 服务**（可重绑定） | `server/listener/boundHost/boundPort/mu/closing` | `switchListener`（http.go:517）在运行中**换掉整个 `http.Server`** |
| **后台 worker**（进程级单例） | `wg/cancel` + `workers.go:39` 的包级 `wkStates map[*App]*wkAppState` | `ensureWorkers`/`wkSweeper` |
| **缩略图回填**（一次性） | `assetThumbStripes/assetThumbOnce` | `startAssetThumbBackfill` |

`mu` 同时保护 HTTP 服务状态和 `boundHost`——`networkEnabled()`（http.go:450）读它来判断是否允许局域网请求，`switchListener`（http.go:517）写它来换 listener。**一次局域网开关操作会短暂让所有并发请求走 `closing` 分支或读到半更新的 host**，这是可以设计掉的耦合。

`workers.go:39` 的 `wkStates` 是**包级 map，以 `*App` 为键**：多实例测试时会互相隔离（键不同），但 `wkStates` 本身永不收缩，只能靠 `wkDropState`（server.go:351 `Close` 里显式调）。单进程单实例没问题；**这是一条必须写进文档的进程级假设**，而不是 bug。

依赖方向的可测量后果：**618 个函数里 265 个是 `func (a *App)` 方法，331 个是无接收者函数**。任何方法都能拿到整个 `App`，于是编译器无法阻止 `handleCoreHealth` 调 `a.switchListener`。

### 1.6 `Row`：一个 map 穿过所有层

`server.go:69`：

```go
type Row map[string]any
```

实测规模（`internal/backend` 非测试代码）：

| 指标 | 数量 |
|---|---:|
| `Row` 标识符出现次数 | 685 |
| `str(` / `rowInt(` / `rowBool(` / `rowFloat(` 调用 | 684 |

`str()`（server.go:491）本身是一个 22 行的**运行时类型决策**：`string` / `[]byte` / `int64` / `float64` / `bool` / `fmt.Sprint` 六分支。`rowBool()`（:553）把 `int64!=0`、`float64!=0`、`bool`、`"1"/"true"` 四种编码都当成真。

具体后果，从代码里可直接看到三处：

1. **SQL 列名 = 字符串字面量。** `str(row, "channel_name")`（routes_media.go:1144）、`rowInt(channel, "timeout_seconds")`（workers.go:164）。列名拼错 → 静默返回零值，无编译错误、无运行时错误。
2. **`SELECT *` 是默认写法。** `a.queryRow("SELECT * FROM users WHERE id = ?", id)`（security.go:229）、`SELECT * FROM channels`（routes_media.go:960）、`SELECT * FROM shots/episodes/projects`（:1098/:1112/:1119）。`SELECT *` + `Row` 意味着**加一列会自动流进所有投影函数**，包括不该流进的地方。
3. **类型在边界处才被猜。** `migrate()` 里 `int64(row["id"].(int64))`（server.go:317）—— 一处**未检查的类型断言**，如果 `users.id` 哪天变成 TEXT，这里 panic 而不是报错。

这不是「不够优雅」，这是**编译器被关掉了 685 次的类型检查**。

### 1.7 数据层：一张 schema，三处 DDL，零版本号

- `schema.sql` 307 行，16 张表：`users/channels/projects/episodes/shots/assets/generations/prompt_templates/image_generations/settings/activity_logs/llm_channels/script_runs/skills/agent_keys/agent_requests`。
- **`user_version` 出现次数：0。** 没有迁移版本表。
- DDL 在三个时机执行：

| 时机 | 位置 | 失败处理 |
|---|---|---|
| `New()` 启动 | `server.go:278 migrate()` — `PRAGMA table_info` + 6 个 `ALTER TABLE` + uuid 回填 + 9 个索引 | 返回 error ✓ |
| **构造路由时** | `routes_media.go:144` → `mediaEnsureSchema()`（:118-140）：3 个 `ALTER TABLE ... ADD COLUMN expired_at` + `CREATE TABLE image_asset_saves` | **`_, _ =` 全部吞掉** |
| **请求处理时** | `routes_admin.go:1688/1693`：`ALTER TABLE users ADD COLUMN activity_retention_*` | 只按错误字符串含 `"duplicate"` 判断，其余返回 |

「请求处理时执行 DDL」意味着**两个并发管理请求可能同时 `ALTER TABLE`**，其中一方拿到 `database is locked` 或 `duplicate column`，取决于 SQLite 调度。这是真实的竞态，不是理论风险。

### 1.8 错误处理：六个错误族，三种响应助手

实测的错误构造与响应助手：

| 族 | 定义 | 形状 |
|---|---|---|
| `adminHTTPError` | routes_admin.go:66 `adminErr(status,msg)` | 结构体 |
| `mediaErr` | routes_media.go:86 | `error` |
| `coreFailErr` | routes_core.go:299 | 直接写响应 |
| `ProviderError` | providers.go:45 `provErr` | 带 `Retryable` |
| `provNetError` | providers.go:291 | 包装 error |
| `a.fail` / `a.mediaFailErr` / `requireAdmin` 内联 | server.go:639、多处 | 直接写 |

同一个语义「这个请求失败，返回 4xx 和一条中文消息」有至少 3 种表达方式，且**没有任何一种携带 `%w` 链**。`errors.Is/As` 在 HTTP 层完全用不上——`routes_media.go:1164` 有 `errors.Is(err, sql.ErrNoRows)`，那是唯一一处真正用上错误链的地方。

### 1.9 可观测性：30 次 `logf`，0 次 `slog`

| 指标 | 实测 |
|---|---:|
| `log/slog` 出现 | **0** |
| `logf(` 调用 | 30 |
| 显式吞错后不记录（`_, _ = a.execSQL` / `_ = a.setSetting`） | **30** |

`logf` 就是 `log.Printf`（server.go:710）。请求日志不存在：`http.go:358` 生成了 `X-Request-Id` 并写进响应头，**但从未记录到日志**——出问题时拿不到 id 去反查。没有 `X-Request-Id` → 日志的关联，没有耗时、没有状态码、没有用户 id。

`logActivity`（server.go:477）写的是**业务审计**（`activity_logs` 表，用户可见），不是运行日志。两者被混为一谈：`docs/architecture-review.md` §2.8 提到的「adminLogs」就是这个业务表。

### 1.10 测试：8,206 行，38 个 `httptest.NewServer`

| 指标 | 实测 |
|---|---:|
| `internal/backend` 测试文件 | 13 个 / 8,206 行 |
| `TestXxx` 函数 | 80 |
| `httptest.NewServer(app.Handler())` | **38** |
| `New(Options{...})`（唯一构造入口） | 3 处定义，其余全部复用 |
| `t.Setenv` 调用 | **56** |
| 生产代码里 `os.Getenv` 调用 | 44，涉及 **35 个不同环境变量键** |

`security_audit_helpers_test.go:14-51` 的 `newAuditTestApp` 是这套 fixture 的缩影：它必须 `t.Setenv(key, "")` 清空 **25 个环境变量键**，才能保证 `New()` 读到的是 `Options` 而不是进程环境。剩下 10 个键（`SEEDANCE_*`、`LLM_*`、`IPIP_TOKEN`、`OUTPUT_RETENTION_DAYS` 等）由生产代码在运行期直接读，测试无法覆盖。

**这就是「配置从全局环境读」的直接代价：可测性必须靠清场维持，而清场清单无法被编译器检查。** 每新增一个 `os.Getenv`，就有一处测试可能在别人的机器上莫名失败。

同时：所有 38 个集成测试都走真实 `httptest` + 真实 SQLite 文件 + 真实 `Handler()`。这是**好的**（真实链路才能抓真 bug），问题不在「用了 httptest」，而在**除了 httptest 没有别的入口**——没有一层可以在不启动 HTTP 的前提下测业务规则。所以 `TestBaseline` 跑一次要 33 秒。

### 1.11 部署形态：单二进制内嵌前端

`assets.go` 用 `//go:embed all:webdist` 把前端产物和技能数据打进二进制。**好处与代价分开算：**

**好处（真实、不可替代）**
- 零依赖分发：README:81-87 的「双击即用」完全依赖这一点。用户不需要 Node、不需要 nginx、不需要 `npm run build`。
- 无版本漂移：前端与后端的契约在构建时冻结在同一个二进制里。Agent API 的 `openapi.json`（`http.go:26-27`）同理。
- 跨平台六目标交叉编译（`go-release.yml`）不需要额外产物。

**代价（真实、但目前可接受）**
- **二进制体积**：`muguang.exe` 15.4 MB（deliverable-spec 基线）。其中前端文本资产 raw 1,313 KB。每次前端改动都要重新 link 整个后端。
- **`go build ./cmd/muguang` 62s 冷编译**：embed 目录必须完整读取。改动一个 `.tsx` 都会让 Go 侧的 embed 变量变化 → 重新链接。
- **backend 依赖根包**（§1.1）：`http.go:23` 直接引用 `webassets.WebFS()`。
- **调试路径分叉**：`http.go:315-321` 在没有 embed 时回退 `<root>/dist` 目录。两条路径的 Cache-Control 不同（embed 走 `writeStatic`，磁盘走 `os.DirFS` + 同样 `writeStatic`——实际一致，但这是**需要人工核对的一致性**）。

结论：**这个选择是对的，不该动**（§5.6 给理由）。15.4 MB 换「零依赖双击即用」是本产品最重要的单笔交易。

### 1.12 时间源：Hyper-V 的 ~500µs 量化，以及它对架构的约束

**事实**（`F:\DSH\.team\measurement-protocol.md` 实测，lead 提供）：

| 探测项 | 结果 |
|---|---|
| 硬件 QPC 计数器周期 | 100 ns（正常） |
| Go `time.Now()` 连续读 50 万次 | **100% 返回相同值**，最小 delta ≈ **503–522 µs** |
| `timeBeginPeriod(1)` / `NtSetTimerResolution` | **无效**，同值率仍 100% |
| `time.Sleep(50µs)` 实测 | 518 µs |
| `time.Sleep(200µs)` 实测 | 523 µs |
| 机器类型 | **Hyper-V 虚拟机** |

**这不是本项目的 bug**，改不掉。它约束的是**架构里对时间源做何假设**。所以先测清楚：本项目现在有没有押注在亚毫秒精度上？

**实测扫描（全包，非测试代码）：**

| 类别 | 找到的位置 | 最小值 |
|---|---|---|
| `time.Sleep` | **仅 2 处**：`http.go:504`（40ms）、`http.go:544`（50ms） | **40 ms** |
| `time.NewTicker` | `workers.go:259`（1200ms） | 1200 ms |
| `time.NewTimer` | `routes_media.go:2302`（`pause`=60ms）、`workers.go:1025`（90/90/70ms）、`workers.go:1287`（80ms） | **70 ms** |
| `time.Microsecond` / `time.Nanosecond` | **0 处** | — |
| 依赖 `time.Since` 做**阈值判定** | `workers.go:281`（2800ms 轮询间隔）、`workers.go:168`（`timeout_seconds` 秒级）、`agent.go:220`（≥1 分钟）、`security.go:328`（限流重置） | 最细 2800 ms |

**结论一：现状没有任何热路径押注在时钟精度上。** 最小的时间粒度是 40ms，比 ~500µs 的量化误差大两个数量级（80×）。`time.Sleep(40ms)` 的实际睡醒时间是 40.5ms 还是 40.0ms，对本项目的任何行为都没有影响——它只是一个"给调度器让路"的礼貌停顿。

**结论二：但有两处是「靠 sleep 让出」的结构。」** 这两处要实现的是"等一小会儿再继续"，用 sleep 实现是**可接受的，但语义是错的**：

- `http.go:504` `time.Sleep(40 * time.Millisecond)`：`rebindNetwork` 里，**为了等当前 HTTP 响应写完**再切换 listener。这是一个"等 I/O 完成"的问题，用固定 sleep 猜。在 ~500µs 量化下它不会更糟（40ms >> 500µs），但它本来就是猜——**应该改成在 handler 返回后由中间件触发**，不需要时间。
- `http.go:544` `time.Sleep(50 * time.Millisecond)` × 最多 40 次：`switchListener` 里**为了等旧端口释放**而重试 `net.Listen`。最长 2s。这是"等资源释放"的问题，用固定 sleep 轮询。同样不精确，同样可以被事件化（`SO_REUSEADDR` 或监听 `Close` 完成的信号）。

**结论三：真正被时钟粒度影响的只有限流器。** `security.go:294-333` 的 `consumeRateLimit` 用 `time.Now()` 建 1 分钟窗口（`resetAt = now.Add(time.Minute)`），`Retry-After` 由 `time.Until(w.resetAt).Seconds()` 向上取整（`security.go:328`）。在 ~500µs 量化下：

- 窗口边界判定有 ±0.5ms 误差 → 相对 60 秒窗口是 **8.3 ppm**，无实际影响；
- `Retry-After` 的 `+1` 取整（`security.go:328-331`）已经吸收了亚秒误差；
- **登录限流 20 次/分、Agent 限流 180 次/分**，两个数量级上都与时钟精度无关。

**结论四：演示任务的进度动画是「按 70–90ms 睡眠推进 progress 46→72→90」**（`workers.go:1039-1041`）。这是**给用户看的假进度**，不是真实渲染进度。在 Hyper-V 上实际每步耗时可能是 90.5ms 而非 90ms——**用户完全无法感知**。这里无需任何改动。

**对目标架构的硬约束（写进 §3.6）**：迁移中**不得**引入
- 亚毫秒级超时（`context.WithTimeout(500*time.Microsecond)`）；
- 基于 sleep 的自旋锁/让出（`runtime.Gosched` 之外的手写退避）；
- 以单次计时精度为判据的重试策略（如"3 次重试，每次 200µs"）；
- 依赖 `time.Now()` 差值做正确性判断的逻辑（应该用单调计数、`time.Since` 的秒级阈值，或 DB 状态）。

`time.Since` 的**秒级**用法是安全的（`workers.go:168` 的 `timeout_seconds`、`workers.go:281` 的 2800ms 轮询间隔）。**已有的这些都不需要改。**

### 1.13 README / docs 与代码不一致清单

brief 里说「README 是愿望，代码是事实」。实测的四处不一致：

| 文档 | 说法 | 代码事实 |
|---|---|---|
| `docs/architecture-review.md` §2.1 | 「93 条路由，全部经 net/http 1.22+」 | **96 处注册**（§1.3） |
| `docs/architecture-review.md` §2.4 / R12 | 「`provClient` 每次请求新建 `http.Transport`」 | **已修**：`providers.go:175-214` 按归一化 proxy 缓存 `*http.Transport` |
| `docs/architecture-review.md` R2 | 「`provDownloadRemote` 整段读入内存」 | **视频路径已改流式**（`provDownloadToFile`，providers.go:1553，`io.Copy` + temp + rename）；**图片路径仍整段**（workers.go:1473 调 `provDownloadRemote` → providers.go:1540 `io.ReadAll(1GiB)`） |
| `README.md` 安全章节 | 未提 `Row`、未提请求期 DDL | 实际存在（§1.6、§1.7） |

这不是文档作者的失误——两篇文档写于不同提交。**它恰恰证明了本节的价值：没有类型约束的代码库，其文档必然漂移，因为唯一的事实源是 20,000 行里的每一次 `str(row, "...")`。**

---

## 2. 失效点（每条带证据）

### F1 · 分层缺失：五层压在一个栈帧里

**证据**：`routes_media.go:950-1225`（§1.4 已逐行标注）。同一函数内：鉴权、JSON 解析、`SELECT *`、业务校验、定价、事务扣费、INSERT、响应序列化。

**后果**：
- 改一条业务规则（例如「参考图上限从 9 改成 12」）必须打开一个 276 行函数、确认自己没碰到扣费逻辑。
- 无法单独测业务规则：`mediaVideoPrice` 是纯函数、可测；但「模式 + 参考素材数量 + 时长 → 是否合法」这条规则住在 handler 里，只能靠打 HTTP 测。
- 跨渠道复用不可能：`handleMediaImageGenerationCreate`（187 行）与视频版**结构同构但代码独立**，任何定价/扣费 bug 要修两遍。

**为什么不是「拆函数」能解决的**：把 276 行拆成 12 个小函数仍在同一个包里，仍能随便 `a.queryRow`。**分层要靠包边界 + 窄接口，不靠函数长度。**

### F2 · 状态管理：`App` 是三台机器焊在一起

**证据**：`server.go:45-66`（§1.5 已列字段矩阵）。
- `mu` 同时保护 listener 状态与 `boundHost`；`rebindNetwork`（http.go:492）起 goroutine，`time.Sleep(40ms)` 后切换——**在 HTTP 响应返回后才换 listener**，这期间的并发请求读到旧 host。
- `switchListener`（http.go:517）先 `oldServer.Close()` 再 `net.Listen`，其间最多 40×50ms=2s 的**无服务窗口**。对本地单用户可接受，但它是不可观测的（没有日志、没有指标）。
- `closing` 字段被 `wkSweeper`（workers.go:262）读取来退出循环，但 `Close()`（server.go:347）先设 `closing=true` 再 `wkDropState`——**顺序上 `wkSweeper` 可能已经取到 `st` 并继续跑完当前 tick**。
- `assetThumbStripes [64]sync.Mutex`（server.go:64）：64 个分片锁直接挂在 `App` 上，为一个后台回填任务服务。

**「分片锁长在应用根对象上」是本 RFC 判定「并发模型是被动演化的」的直接证据。** 追一下它的成因就能看清演化路径：

- `assetThumbStripes` 服务于 `mediaBackfillAssetThumbs`（`routes_media.go:2249`），该函数是**一次性回填**（`startAssetThumbBackfill` 用 `assetThumbOnce` 保证只跑一次，`routes_media.go:2316-2338`），每处理一个素材后 `time.NewTimer(60ms)` 让路（`:2302`）。
- 也就是说：**这 64 个锁服务的是一条串行化的一次性任务，根本不存在并发写同一个分片的场景**。它当初被加上去，是因为"担心回填和上传撞车"，而撞车的实际概率由 `assetThumbOnce` 和 `60ms` 节流已经压到接近零。
- 结论：**`assetThumbStripes` 是一个预防性但未验证的锁**——它挂在 `App` 上，是"先加个锁更安全"的产物，而不是"分析出这个分片确实会被并发访问"的产物。**这不构成 bug**（多一个锁不会错），但它是 §F2 论点的实证：没有并发边界的地方，锁会随意长出。

**边界在哪？** 现在没有边界。三个主体共享一个 struct、一个 `mu`、一个 `closing`。正确形态是三个独立类型，各自持锁。而 `assetThumbStripes` 应随 `service/asset` 一起搬走——**搬到哪儿之后是否还需要，取决于回填任务是否真的并发**（现在看是不需要，但删除它属于行为变更，不在本 RFC 范围，留给后续轮次）。

### F3 · 错误处理：弱类型穿越

**证据**：
- `Row map[string]any`（server.go:69）+ 685 次使用（§1.6）。
- 六个错误族、三种响应助手、零 `%w` 链（§1.8）。
- `migrate()` 里 `row["id"].(int64)` 无检查断言（server.go:317）。
- `str()` 的 `default: fmt.Sprint(x)` 分支（server.go:511）：**任何未知类型被静默转成字符串**，包括 `map`、`slice`——`fmt.Sprint` 不会报错，只会输出 `map[a:1]`。

**具体可指认的风险**：`wkApplyUpdate`（workers.go:219-238）用 `map[string]any` 的键拼 `UPDATE <table> SET k = ?`。键来自调用方代码（不是用户输入），所以不是注入；但**列名错误在这里是静默的**——SQLite 会返回 `no such column`，被 `logf` 记录后返回 `nil` 行，任务静默卡住。

### F4 · 可测性：唯一入口是 HTTP

**证据**（§1.10）：38 个 `httptest.NewServer`、56 次 `t.Setenv`、35 个环境变量键、`go test ./internal/backend` = 33 秒。

**具体代价**：
- 想测「扣费在算力不足时返回 402」，必须构造完整 app + 登录 + 建项目 + 建分集 + 建镜头 + 选渠道 + 选模型 → 然后断言 HTTP 402。测试因此很难写、很慢，于是**边界条件测试的密度被成本压制**。
- 想测「快照/幂等」，必须清空 25 个环境变量。漏一个（例如 `MUGUANG_UPDATE_PROXY`）就让本地跑通、CI 失败，或反之。
- 环境变量读点是**运行期分散读取**：44 处 `os.Getenv` 散布在 8 个文件，无法枚举、无法校验、无法在启动时一次性报告。

### F5 · 可观测性：有请求 id，没有请求日志

**证据**：§1.9。30 次 `logf`、0 次 `slog`、`X-Request-Id` 生成但不落日志（http.go:358）、30 处静默吞错。

**后果**：用户报「刚才生成失败了」，运维只能去翻 `<root>/runtime/logs/server.log` 的纯文本，按时间戳猜。无法回答「这个失败是哪个请求、哪个用户、哪条 SQL」。

### F6 · 部署：正确选择，但有两个可测量的代价

**证据**：§1.11。15.4 MB 二进制、62 秒冷编译、`http.go:23` 让 backend 依赖根包。

**判断：保持现状。** 代价不在性能上，在反馈循环上（62 秒构建）。而这个反馈循环的**主要收益来自 embed 完整目录**，不是来自后端代码量——即后端拆包不会显著改变 62 秒。

### F7 · 请求期 DDL 的并发竞态

**证据**：§1.7。`routes_admin.go:1688/1693` 在请求处理中 `ALTER TABLE users`。

**触发条件**：两个管理员（或一个管理员开两个标签页）同时打开「成员管理」相关的两个端点，都发现列不存在，都发 `ALTER TABLE`。SQLite 单写者下第二个会拿到 `database is locked`（busy_timeout 5s 内重试可能成功），或者成功后返回 `duplicate column name`——后者被 `strings.Contains(err, "duplicate")` 放过 ✓。**但 `database is locked` 不在放过名单里**，会返回 500。

**同类问题**：`mediaEnsureSchema`（routes_media.go:118）在 `registerMediaRoutes` 里跑，`registerMediaRoutes` 在 `Handler()` 里跑，而 `Handler()` 在 **`switchListener`（http.go:553）每次切换 listener 时都被调用一次**。即：每次局域网开关切换 → 重新构造 mux → 重新执行 3 个 `ALTER` + 1 个 `CREATE TABLE`。

### F8 · `Handler()` 每次重建都执行 DDL，且 CORS 每请求读库

**证据 A（DDL 重跑）**：`Handler()` 的唯一生产调用点是 `http.go:553`：
```go
server := &http.Server{Handler: a.Handler(), ReadHeaderTimeout: 15 * time.Second}
```
它在 `switchListener` 里，而 `switchListener` 在**启动时**（`http.go:586`）和**每次局域网开关切换时**（`http.go:506`）被调用。`Handler()` → `registerMediaRoutes`（`http.go:259`）→ `mediaEnsureSchema`（`routes_media.go:144`）。

**后果**：每次管理员切换局域网开关，都会对三张表执行 `PRAGMA table_info`，并执行 `CREATE TABLE IF NOT EXISTS image_asset_saves`。如果此时有别的进程/请求正在写库，`CREATE TABLE` 可能拿到 `database is locked`——**而 `mediaEnsureSchema` 用 `_, _ =` 吞掉所有错误**（`routes_media.go:132/135`）。失败是静默的，服务照常提供，但 schema 可能没建上。

**这属于「必须拆」，不是「合理选择」**：schema 的建立时机与 listener 的重绑时机**没有任何语义关系**，它们的耦合完全是 `Handler()` 同时承担"装配"和"建表"两件事的产物。

**证据 B（每请求读库）**：`http.go:378-391`：
```go
if origin := r.Header.Get("Origin"); origin != "" && ... && r.Header.Get("Cookie") != "" && r.Header.Get("Authorization") == "" {
    allowed := map[string]bool{}
    for _, candidate := range []string{os.Getenv("PUBLIC_BASE_URL"), a.getSetting("public_base_url", ""), "http://" + r.Host, "https://" + r.Host} {
```
**每个带 Cookie 的非 GET 请求**都会执行一次 `SELECT value FROM settings WHERE key = ?`（`server.go:456`）。而 `getSetting` 的实现是**查库失败就返回 fallback**（`server.go:457-459`）——即 `public_base_url` 读失败时，白名单里少一项，**校验静默放宽**（因为 `r.Host` 的两项仍在，行为上不会放过跨站，但配置的显式声明失效了）。

**后果**：本地单用户场景下这是一次 0.004–0.3ms 的查询（`architecture-review.md` §2.2 实测），成本可忽略。**但它是「配置层被塞进请求路径」的标志**：一个几乎从不变化的值，被当成每请求都要重新确认的东西。

**判断：`Handler()` 本身不该整体拆开（§5.9），但必须把这两件事移出请求路径**：
- `mediaEnsureSchema` → 移进统一迁移器（阶段 7），`Handler()` 不再建表；
- `public_base_url` → 进 `config`（阶段 1），在 `setSetting` 写入时更新内存快照，`Handler()` 读快照。

---

## 3. 目标架构

### 3.1 设计约束（先立三条，再谈目录）

1. **HTTP 契约不变。** 96 条路由的方法、路径、状态码、JSON 字段全部不变。前端一行不改。
2. **SQL 不变。** 先做类型化与搬移，不做查询重写。perf 域的优化在**新的 store 边界**上做会更容易，但那不是本 RFC 的工作。
3. **每阶段测试断言不变。** 现有 80 个测试是行为契约（brief:36 明确不可改断言）。本 RFC 的所有阶段都设计成「断言不需要改」。

### 3.2 目标包结构

```
internal/
  backend/                    ← 只留 composition root + 组装
    app.go                    App 结构、New、Run、Close（~150 行）
    migrate.go                唯一的迁移执行器（user_version 递进，事务内）
  config/                     启动期一次性解析的环境与路径（替代 44 处 os.Getenv）
  store/                      数据访问：SQL 只在这里出现
    db.go                     *sql.DB、DSN、连接池、withTx（含 IMMEDIATE）
    users.go / projects.go / shots.go / channels.go / generations.go
                              ← 每个文件=一张表的读写，返回具体 struct
  domain/                     领域类型与规则：无 IO、无 HTTP、无 SQL
    user.go / project.go / generation.go / pricing.go / duration.go
  service/                    用例编排：鉴权后的一切业务决策
    media_create.go           生成任务的校验→定价→扣费→入队（F1 的答案）
    task_state.go             终态转换 + 退款（taskStateMu 的收容处）
    asset.go / admin_settings.go
  transport/http/             HTTP 层：解析请求、调 service、写响应
    router.go                 96 条注册（从 5 个文件搬来，不改路由表）
    auth.go / csrf.go / gzip.go / static.go / media_files.go
    admin_*.go / media_*.go / core_*.go
  provider/                   外部渠道：HTTP 客户端、协议实现
    client.go                 provClient / Transport 缓存 / 代理解析（现 providers.go:175-214）
    video_seedance.go / video_ark.go / video_openai.go / image.go / llm.go / demo.go
  task/                       后台 worker：任务表即队列
    worker.go                 ticker + inFlight + sweeper（现 workers.go 生命周期部分）
    video.go / image.go / script.go
  obs/                        日志与诊断
    log.go                    slog handler + 请求日志中间件 + RequestID 贯通
  runtime/desktop/            不动（见 §5）
  runtime/updater/            不动（见 §5）
  version/                    不动
```

**每个包一行职责：**

| 包 | 职责（一句话契约） |
|---|---|
| `backend` | 组装：按顺序构造 config → store → service → transport，持有生命周期 |
| `config` | 启动时一次性把环境/CLI 解析成不可变结构体，未知键报错 |
| `store` | 唯一允许出现 SQL 的包；入参出参都是具体 struct |
| `domain` | 纯函数与纯类型：定价、时长解析、状态机合法性。可单测，零依赖 |
| `service` | 用例：一次请求内跨多个 store 调用的业务规则与事务边界 |
| `transport/http` | HTTP 语义：解析、鉴权中间件、序列化、错误→状态码 |
| `provider` | 外部协议：给定渠道配置，提交/轮询/下载 |
| `task` | 队列驱动：从 store 取任务，调 provider 与 service，写回状态 |
| `obs` | 结构化日志、请求 ID、诊断计数 |

### 3.3 `Row` 的去留：**去掉，但分三步走**

**结论：`Row` 必须死，因为它把编译期检查换成了运行时猜。** 但不能一次性删除 685 处引用——那会造出一个无法 review 的 diff。

**路径**：
1. **新代码先不产生 `Row`。** 新增的 store 方法返回具体 struct。
2. **旧路径中的 `Row` 保留。** 老 handler 继续用 `Row` 和 `str()`。
3. **逐表替换。** 一张表一个 commit：加 struct、加 `store.GetUser() (domain.User, error)`、把该表的所有读取点换过去、删除该表的 `Row` 用法。
4. **`Row` 最终只剩 `migrate()` 与 `wkApplyUpdate` 的动态列场景。** 那两处应各写一个显式的替代（迁移用 `PRAGMA` 专用 struct，`wkApplyUpdate` 改为每个表一个 typed update 函数）。

**关键：不要求「先设计完整 schema struct 再动手」。** 先用 `store` 边界把 SQL 关进去，`Row` 从「穿过所有层」变成「只在 store 内部出现」，此时它的风险已经从 F3 降为「store 包内的一致性问题」。这是可分离的收益。

### 3.4 `App` 的拆分

```go
// backend/app.go — 只做组装与生命周期
type App struct {
    cfg    config.Config      // 不可变
    store  *store.Store       // *sql.DB 在里面
    http   *httpapi.Server    // http.Server + listener + rebind
    worker *task.Worker       // ticker + inFlight
}
```

- `switchListener` 归 `httpapi.Server`，它自己的 `mu` 只保护 listener 字段。
- `wkStates map[*App]` 改成 `task.Worker` 的**字段**，`Worker` 自己的 `mu` 保护自己的 map。包级变量消失。
- `assetThumbStripes` 归 `service/asset`，不再挂在 `App` 上。
- `closing` 三方共享的问题消失：每个主体有自己的 `Stopping()`，`Close()` 按序调用。

### 3.5 依赖方向（强制，靠 import 图检查）

```
backend  →  transport/http, task, service, store, config
transport/http →  service, domain, obs
task           →  service, store, provider, domain, obs
service        →  store, domain, obs
store          →  domain, obs            （禁止 import service / transport）
domain         →  （空）                 （禁止 import 任何内部包）
provider       →  domain, obs            （禁止 import store；渠道配置由 service 传入）
obs            →  （空）
```

**`store` 不许 import `service`，`domain` 不许 import 任何东西**，这两条是分层的全部要害。加一个 20 行的 `go/ast` 检查脚本进 `go vet` 之前的 CI 步骤即可强制（`scripts/archcheck/`）。

### 3.6 时间源假设（Hyper-V ~500µs 量化下必须写死）

目标架构**显式声明**时间精度假设，防止后来的改动人无意中押注到亚毫秒：

| 层 | 允许的时间用法 | 禁止 |
|---|---|---|
| `store` | `created_at/updated_at` 存 ISO 字符串（现状）；`withTx` 不使用超时 | 事务级微秒超时 |
| `service` | 秒级阈值判定（如"任务超过 N 秒未更新"） | 用 `time.Now()` 差值做**正确性**判断 |
| `transport/http` | `ReadHeaderTimeout`（15s，现状）、请求日志里的 `dur_ms` | 亚毫秒超时；基于 sleep 的让出 |
| `task` | 1.2s ticker、2.8s 轮询间隔、秒级 `timeout_seconds` | 用单次计时精度决定重试次数或退避间隔 |
| `provider` | `300s` 下载超时、`15s` TLS 握手（现状） | 亚秒级网络重试退避 |
| `obs` | 日志时间戳走 `time.Now()`（只用于排序，不用于计算） | 用日志时差做准确率统计 |

**写进代码的方式**：在 `internal/obs/log.go` 或 `internal/config` 里放一个显式的常量文档注释块，说明本机时钟粒度；在 CI 加一条**静态检查**（`archcheck` 已存在，加一条规则）：禁止生产代码出现 `time.Microsecond` / `time.Nanosecond` 字面量。**这是 20 行代码，一次性防住整类错误。**

**另外两处该改的**（不是时钟精度问题，是「用 sleep 猜事件」的问题）：

| 位置 | 现在 | 目标 |
|---|---|---|
| `http.go:504` `time.Sleep(40ms)` | `rebindNetwork` 起 goroutine，睡 40ms 等当前响应写完 | 在 `Handler()` 的 `defer` 里（响应已完成）投递一个 channel，`rebindNetwork` 等 channel |
| `http.go:544` `time.Sleep(50ms)` ×40 | `switchListener` 轮询 `net.Listen` 等旧端口释放 | 监听旧 `listener` 的 `Close()` 返回后再 `Listen`；端口释放是 `Close` 返回即可用的（同时开 `SO_REUSEADDR` 兜底） |

这两处**在 Hyper-V 上不会更糟**（40ms >> 500µs），但它们是"用时间换事件"的错误抽象。**优先级：低**，归入阶段 4。

### 3.7 可观测性的具体形态

- `obs/log.go`：`slog.New(slog.NewJSONHandler(...))`，字段名固定：`ts, level, msg, request_id, method, path, status, dur_ms, user_id, task_id`。
- `transport/http/middleware.go`：一个 `withRequestLog(next)`，把 `http.go:358` 已经生成的 request id **写进 context 并落到日志**。这是「已有数据结构接通」的零成本收益。
- `transport/http/errors.go`：统一 `httpError{status int; msg string; err error}`，`Unwrap()` 返回 `err`，写响应时**状态码从类型取、消息给用户、`err` 进日志**。240 处错误分支的替换是机械的、可逐文件 review 的。
- 保留 `logActivity`（业务审计）与 `obs`（运行日志）的分离，不要合并。
- **`dur_ms` 的口径按测量协议**：它是请求日志字段，用于**排序和粗粒度告警**（如 `> 500ms` 采一条）。**不得**用它做 p50/p99 统计——本机 ~500µs 量化下，单请求耗时 < 1ms 的样本是噪声（measurement-protocol.md §"不可信"第 2 条）。

---

## 4. 迁移路径：七个阶段

**每阶段规则**（对本仓库强约束）：
- 可独立合并、可单独回滚（`git revert` 一个 commit 即回到绿）。
- 测试断言不改。若某阶段不得不改测试，**在 PR 描述里写明并说明原因**——这是 brief:36 的规则。
- 进入下一阶段前：`go vet ./...` = 0、`go test ./...` = 全绿。

### 阶段 0 · 安全网（前置，不可省）

| 项 | 内容 |
|---|---|
| 动哪些文件 | 新增 `.github/workflows/ci.yml`、`scripts/archcheck/main.go`（空壳）、`.golangci.yml`（可选） |
| 内容 | PR 触发：`gofmt -l`、`go vet ./...`、`go test ./...`、`go test -race ./internal/backend`（ubuntu runner）、`npm run typecheck`。**不改任何生产代码。** |
| 风险 | 极低。可能暴露现存 `-race` 问题（如果存在，那是本阶段最大的回报） |
| 如何验证 | 提一个空 PR，看四个 job 全绿 |
| 工时 | 0.5 天 |
| 值得吗 | **必须**。后面六个阶段的全部安全性来自这一步。没 CI 就做重构，是赌博不是工程 |

### 阶段 1 · `config`：环境读取收口

| 项 | 内容 |
|---|---|
| 动哪些文件 | 新增 `internal/config/config.go`；改 `server.go:New()`（:171-276 的路径/端口/env 解析段）、`security.go:initSecurity()`、`http.go:initialListenHost`/`networkEnabled`、`providers.go` 的代理解析、`extras.go` 的更新代理 |
| 内容 | `config.Load(opts, environ func(string) string) (Config, error)`。44 处 `os.Getenv` 全部改为从 `Config` 读。`Load` 接受一个 `environ` 函数而不是直接调 `os.Getenv`——**这是可测性的关键**：测试可以传一个 map，不再需要 `t.Setenv` 清场 |
| 风险 | 中。35 个键里有些是**运行期热读**的（`TRUST_PROXY`、`COOKIE_SECURE`），改成启动期快照会改变「改环境变量立即生效」的行为。**处理方式：分两类。** 启动期类（路径/端口/管理员/种子）进 `Config`；运行期类保留 `os.Getenv` 但收进 `config.Runtime{...}` 一个访问器，集中在一处可枚举 |
| 如何验证 | 现有 `New(Options{...})` 测试不变（`Options` 字段优先级不变）；新增 `config_test.go` 用 `environ` 函数覆盖优先级矩阵，**替代**原先必须 `t.Setenv` 的用例（旧用例保留，新增并行） |
| 工时 | 1–1.5 天 |
| 值得吗 | 值。收益不是「代码更干净」，是 §F4 的测试成本：`t.Setenv` 从 56 处降到个位数，测试可并行（`t.Parallel`），33 秒会明显下降 |

### 阶段 2 · `store` 边界：SQL 关进一个包

| 项 | 内容 |
|---|---|
| 动哪些文件 | 新增 `internal/store/{db,users,projects,shots,channels,generations}.go`；改 `server.go`（把 `queryRows/queryRow/execSQL/withTx/scanRows` 搬走）、`security.go:optionalUserRow`、`routes_core.go` 的 project/episode/shot 读写 |
| 内容 | `store.Store` 持有 `*sql.DB`；**先只搬最热的三张表**（`users`、`channels`、`shots`），其余留原地。方法返回 `(domain.X, error)`，**第一步可以仍返回 `Row`**——本阶段的目的是建立包的边界，不是类型化 |
| 风险 | 低-中。`App` 上的 `DB` 字段是公开的（`server.go:46`），测试里直接用它（`security_audit_helpers_test.go:70` `app.execSQL(...)`）。**处理方式**：`App` 保留一个未导出的 `db` 与一个 `Store()` 访问器，测试辅助函数改为调 `app.Store().Exec(...)`。这仍是测试改动，需在 PR 说明 |
| 如何验证 | `go test ./...` 全绿且断言不变；`go vet` 里的 `archcheck` 开始生效（`store` 不得 import `service`） |
| 工时 | 2 天 |
| 值得吗 | 值。这是**整个 RFC 的转折点**：一旦 SQL 只在 `store` 里出现，`Row` 的爆炸半径就从 20,000 行缩到 3,000 行 |

### 阶段 3 · `domain` + `service`：把 276 行 handler 拆成用例

| 项 | 内容 |
|---|---|
| 动哪些文件 | 新增 `internal/domain/{pricing,duration,generation}.go`、`internal/service/media_create.go`；改 `routes_media.go:950-1225`（视频创建）、`:handleMediaImageGenerationCreate`（图片创建）、`:handleMediaSkillRunCreate` |
| 内容 | 从 `handleMediaGenerationCreate` 里抽出纯规则（模式/时长/分辨率/画幅/参考素材数量）到 `domain`，把「校验 → 定价 → 事务扣费 → 入队」抽成 `service.MediaCreate(ctx, req) (genID string, err error)`。**handler 只剩三件事：解析、调 service、写响应。** |
| 风险 | **中-高。这是唯一一个真正动业务逻辑的阶段。** 关键是**不改变任何判定顺序与错误消息**——错误文本是前端依赖的（`ctx_fail` 之类的中文消息直接显示给用户）。做法：先**逐行搬移**（copy 到新函数、旧函数改成调用新函数），跑测试，确认全绿后再删旧代码。不在同一步做「改进」 |
| 如何验证 | 现有 80 个测试全绿（含 `bounds_audit_test.go`、`duration_input_test.go` 的对应用例）；新增 `service/media_create_test.go` 用**假 store**（接口）覆盖「算力不足 → 402」「模型不支持模式 → 400」而不启 HTTP |
| 工时 | 3–4 天 |
| 值得吗 | **值，但优先级排在这里的原因要说清。** 它带来的是「以后每次改业务规则的成本」，而不是即时收益。如果本轮时间紧张，**阶段 0/1/2 做完就该停**，阶段 3 留作下一轮 |

### 阶段 4 · `transport/http`：文件拆分 + 统一错误

| 项 | 内容 |
|---|---|
| 动哪些文件 | 新增 `internal/transport/http/{router,auth,csrf,gzip,static,media_files}.go` + `admin_*.go/media_*.go/core_*.go`；删 `routes_media.go:118-140` 的 `mediaEnsureSchema` 调用点；改 `http.go:378-391` 的 CORS 分支、`:504`/`:544` 两处 sleep |
| 内容 | ① 把 96 条注册搬到 `router.go`（**路由表一字不改**）；② **提取 `/media/` 处理器为具名函数**（`:266-314`，逻辑不变，仅具名 + 合并两次 `EvalSymlinks`）；③ **CORS 白名单改读 `config` 快照**（消除 §F8 的每请求 DB 读）；④ **`Handler()` 不再调 `registerMediaRoutes` 时建表**（DDL 归阶段 7）；⑤ 两处 `time.Sleep` 改事件驱动（§3.6 表） |
| 风险 | 低（移动）到 中（CORS 数据源变更、DDL 移除顺序）。**③ 必须与阶段 1（config）合并实施**，否则白名单无处可读；**④ 必须与阶段 7 同批**，否则 `expired_at` 列可能不存在 |
| 如何验证 | 38 个 `httptest` 用例全绿；**路由清单快照测试**（96 条 pattern 排序断言）作为搬移的硬保护；新增一条测试：连续两次 `switchListener` 后 `sqlite_master` 不变（证明 DDL 不再重跑）；新增一条测试：`public_base_url` 修改后无需重启即生效（证明快照被更新） |
| 工时 | 3 天（原 2–3 天，因新增 ③④⑤） |
| 值得吗 | 值。**`Handler()` 本体的结构不动**（§5.9），只修三处错误：建表时机、配置来源、用 sleep 猜事件 |

### 阶段 5 · `provider` + `task` 拆包

| 项 | 内容 |
|---|---|
| 动哪些文件 | `providers.go` → `provider/video_seedance.go`、`video_ark.go`、`video_openai.go`、`image.go`、`llm.go`、`demo.go`、`client.go`；`workers.go` → `task/{worker,video,image,script}.go` |
| 内容 | 纯文件拆分 + `wkStates` 从包级 map 变成 `task.Worker` 字段。**provider 内部先不引入接口**——文件边界已经解决了「2,000 行一个文件」的可读性问题，接口抽象留到有第二个实现时再说（见 §5.5） |
| 风险 | 低。唯一有实质变化的是 `wkStates`：它现在是 `map[*App]`，改成 `Worker` 字段后，`wkStateFor(a)` 的所有调用点都要变 |
| 如何验证 | 全绿；`go test -race` 通过（`wkStates` 的搬迁正是 race 检测最有价值的时刻） |
| 工时 | 2 天 |
| 值得吗 | 值。**这是 slim 域要做的事**，见 §6 交接 |

### 阶段 6 · `obs`：日志与请求 ID 贯通

| 项 | 内容 |
|---|---|
| 动哪些文件 | 新增 `internal/obs/log.go`、`transport/http/middleware.go`；改 `server.go:logf`（30 处调用点保留原名，实现换成 slog） |
| 内容 | `logf` 保留签名（30 个调用点不动），内部改为 `slog.Info/Error` 带字段。加请求日志中间件，把 `http.go:358` 生成的 request id 写进 context。30 处静默吞错改为 `obs.Warn(...)` |
| 风险 | 极低。日志格式变化不影响测试（除非有测试断言日志——已核对没有） |
| 如何验证 | 全绿；手动起服务，观察 JSON 日志含 `request_id`；`log/` 输出大小不变 |
| 工时 | 1 天 |
| 值得吗 | **最值得的一个单点。** 半天做请求日志，收益是「用户报障时可以按 request_id 反查」。这比任何分层重构的即时价值都高 |

### 阶段 7 · 迁移收口（与阶段 2 并行可行）

| 项 | 内容 |
|---|---|
| 动哪些文件 | 新增 `internal/backend/migrate.go`（单一迁移器）；删 `routes_media.go:118-140`、`routes_admin.go:1673`、`server.go:278-345` 的分散 DDL |
| 内容 | `PRAGMA user_version` 递进；每步在一个事务里；失败即启动失败。把三处 DDL 编成一个有序列表。**必须先用真实 `runtime/data/muguang.db` 的副本演练** |
| 风险 | **中-高，但风险点很具体**：旧库的列已存在，`ALTER` 必须幂等；`users.uuid` 在新库是 `NOT NULL UNIQUE`，旧库可空 → 迁移必须先回填再建唯一索引（现在 `server.go:305-324` 就是这个顺序，搬过去即可，不要改顺序） |
| 如何验证 | 新增 fixture 测试：用一份 v1.0.0 结构的 `.db` 副本启动 `New()`，断言列/索引/数据完整，再次启动幂等。**这个测试必须先写好，再动代码** |
| 工时 | 1.5 天 |
| 值得吗 | 值。它消除 F7 的竞态，并且让「以后加一列」从「改三个地方」变成「加一个迁移函数」 |

### 阶段依赖图

```
阶段0 (CI) ──┬─→ 阶段1 (config) ──→ 阶段2 (store) ──┬─→ 阶段3 (service)
             │                                        └─→ 阶段7 (migrate)
             ├─→ 阶段4 (transport) ←─ 路由快照测试先行
             ├─→ 阶段5 (provider/task)
             └─→ 阶段6 (obs)          ← 可与任何阶段并行
```

**最小可交付路径**：阶段 0 → 1 → 6。1 + 0.5 + 1 = **2.5 天**，得到 CI 门禁、可测配置、可关联日志。这是投入产出比最高的一条。

**完整路径**：0 → 1 → 2 → 7 → 6 → 4 → 5 → 3，合计约 **13–18 人日**。

---

## 5. 不该重写的地方（以及为什么）

这一节比 §4 重要。**架构评审的价值一半在于说出「不要动什么」。**

### 5.1 HTTP 路由层：不要换成任何框架

`net/http` 1.22 的方法+模式路由（`"GET /api/admin/channels/{id}"`）已经覆盖了本项目的全部需求：方法分派、路径参数、无通配符歧义。96 条平铺注册，`ServeMux` 内部是分段的 trie。

引入 chi/gin/echo 的收益是中间件链语法更顺，代价是：多一个依赖、换一套路径参数 API、`r.PathValue` 全部要改。**收益 < 代价，且与「性能」无关**——perf 域如果测出路由开销，那必然是在 96 条之外的别处。

### 5.2 SQLite（modernc.org/sqlite）：不要换驱动、不要换数据库

纯 Go 驱动让 `CGO_ENABLED=0` 成立，这是六平台交叉编译和「双击即用」的前提。换成 `mattn/go-sqlite3`（cgo）会直接破坏发布流水线；换 Postgres 会破坏「本地单文件」这个产品定义。

WAL + `busy_timeout=5000` + 池大小 `max(4,min(8,NumCPU))`（server.go:159-168）对本地单用户是正确配置。**唯一该改的是 `withTx` 的 `BEGIN IMMEDIATE`**（server.go:435 现在用默认 DEFERRED）——但那是**一行改动**，不是架构问题。

### 5.3 任务队列模型：任务表即队列，不要换 broker

`generations`/`image_generations`/`script_runs` 表 + 1.2s ticker + 内存 `inFlight` 去重（workers.go:242-296）+ 重启 sweeper（:247-255）+ 条件 UPDATE 退款幂等。这套设计对「本地单进程、任务量几十到几百」是**恰好够用且可调试**的。

引入 Redis/Asynq/River 的收益在「多进程消费」，而本项目是单进程。代价是：多一个外部依赖、断网时不可用、用户要装两个东西。**这是把「双击即用」换掉，不做。**

`wkTick` 173 行确实大，但它是一个**调度循环**——把不同 provider 的提交/轮询分支拆出去（阶段 5）即可，不需要换模型。

### 5.4 `internal/desktop`（1,517 行纯 Win32）：一行都不要动

`tray_windows.go` 直接 `syscall` 调 `Shell_NotifyIconW`/`TrackPopupMenu`，`appwindow_windows.go` 用 `EnumWindows` + PID + 创建时间 + 映像名三重校验后 `TerminateProcess`。**无 cgo、无 WebView2、无 Wails**。

为什么不动：这段代码的正确性来自**对 Win32 语义的精确使用**（隐藏消息窗口接收 `TaskbarCreated` 重注册、退出时按正确顺序 `NIM_DELETE`→`DestroyWindow`→`UnregisterClassW`→`DestroyIcon`）。任何「现代化」重写都会引入新的句柄泄漏或销毁顺序问题，而它现在的失败模式是「托盘图标消失」，不是数据损坏。

**风险不对称**：收益零（用户看不见内部），风险高（可能留下僵尸图标/进程）。

### 5.5 `providers.go`：拆文件，但**不要**现在引入 `Provider` 接口

拆成 `video_seedance.go`/`video_ark.go`/`video_openai.go`/`image.go`/`llm.go`/`demo.go` 是零风险的文件移动，收益是「改 seedance 协议不用滚过 3,000 行」。

但抽 `type VideoProvider interface { Submit(...); Poll(...) }` **现在不该做**。原因：接口的价值在于「多实现可替换 + 可 mock」，而这里 4 种协议的 Submit/Poll **签名差异是真实的**（`provPollSeedance` 184 行里做了状态映射、结果 URL 提取、费用解析，每家的映射规则都不同）。强行统一会造出一个带 6 个方法参数、每处 `switch` 里再分型的假接口——**抽象成本高于它节省的重复**。

**正确时机**：当第 5 种视频协议出现时，那时你会知道共同点在哪。现在引入是猜。

### 5.6 单二进制 embed 前端：保留（§1.11 已算账）

15.4 MB 二进制、62 秒冷编译，换零依赖分发。**这笔交易是本产品的核心价值主张**（README:81-87 「双击即用，不需要安装额外运行时或解压依赖」）。任何「前后端分离部署」的提案都在否定这个前提。

唯一值得做的微调：`http.go:23` 让 `backend` 依赖根包。可以改为在 `transport/http/static.go` 里接受一个 `fs.FS` 参数，由 `cmd/muguang` 注入——**这是 30 行改动**，收益是 backend 可脱离 embed 测试静态路由。**低优先，可做可不做。**

### 5.7 `security.go`：加密与会话实现保持原样

scrypt(N=16384,r=8,p=1) 密码哈希（:55）、HS256 JWT + `pwv` 密码版本声明（:160-207）、AES-256-GCM 渠道密钥（:83-141，含 nonce/tag 长度校验 :132）、常量时间比较（:75）。这些都是**教科书正确**的实现，参数选择合理。

`rateWindows`（:291-333）用全局 map + 全局 `rateMu`：单进程下正确，且有过期清理。**不要**因为「看起来不够优雅」就换成 `golang.org/x/time/rate` —— 当前实现在 5000 条上限下有明确的淘汰策略，换库反而要重新论证。

### 5.8 前端（`frontend/`）：不在本 RFC 范围

虽然 `StudioPage.tsx` 1,547 行单组件、37 个 `useState` 是真实问题，但那是 app-ui 域的领域。本 RFC 的约束是「前端一行不改」，所以前端重构与本 RFC 正交。

### 5.9 `Handler()` 的内联结构：**拆两件，留五件**（明确表态，不两头下注）

`Handler()`（`http.go:256-407`，152 行）被判为「传输层吞掉安全层与配置层」。这个描述准确，但**不能推出"应该拆成五层"**。逐项表态：

| # | 内容 | 判断 | 理由（代码为据） |
|---|---|---|---|
| 1 | `apiMux` + `siteMux` 两套 mux（:257/:265） | **保留** | 它们的边界是真实的语义边界：`/api/*` 走 JSON + `no-store`，其余走静态 + `public, max-age`。拆成两个类型只会让「谁先匹配」这件事跨文件。两套 mux 各自 3 行构造，没有维护成本 |
| 2 | `/media/` 路径校验内联（:266-314，48 行） | **拆出去，但只是一次 `http.HandlerFunc` 提取** | 48 行的**安全检查**（`Clean` → 顶层白名单 → 后缀黑名单 → `absClean` 前缀 → `Lstat` → **`EvalSymlinks` 两次** → CSP → `ServeFile`）**每一行都是安全边界**。它现在和 gzip/CSRF 混在同一个函数里，改动风险高。**提取到 `media_files.go` 一个具名函数即可（不改逻辑），不需要分层**。注意：`EvalSymlinks` 两次（:297/:298）是**两次独立系统调用**，可以合并为一次（先 `EvalSymlinks(StorageDir)` 结果缓存，再 `EvalSymlinks(full)`），归 perf |
| 3 | SPA fallback 内联（:323-355，33 行） | **保留** | 这是「磁盘 dist / embed dist / 都没有」三分支的装配逻辑，改动频率接近零。拆出去的唯一收益是 `http.go` 少 33 行——**不构成理由** |
| 4 | 全局响应头（:358-361，4 行） | **保留** | 4 行，每行一个安全头。拆成中间件反而要额外一次函数调用 + 一个闭包，且读代码时要跳一次 |
| 5 | panic 恢复内联（:362-369） | **保留**（但修 `headerWritten`，见 §1.3c） | 恢复逻辑必须**包住整个 mux 链**，内联在返回的 `HandlerFunc` 最外层是**正确的位置**。拆成中间件也对，但收益为零。真正要修的不是位置，是 `http.go:411` 那个恒 false 的 `headerWritten` |
| 6 | LAN 闸门（:370-375，6 行） | **保留**（但配 §F8 的 `networkEnabled` 改造） | 6 行，一个 if。它读的是 `boundHost`（内存），不是 DB，无每请求成本 |
| 7 | **CORS/Origin 校验 + 每请求读库（:378-391，14 行）** | **必须拆** | 见 §F8 证据 B。这不是"内联"的问题，是**每请求一次 DB 读**。改法：`public_base_url` 进 `config` 快照，`Handler()` 读快照。**代码位置可以仍在 `Handler()` 里**——问题在数据来源，不在函数边界 |
| 8 | **`Handler()` 每次重建都跑 DDL（经 `registerMediaRoutes`）** | **必须拆** | 见 §F8 证据 A。`mediaEnsureSchema` 移到阶段 7 的统一迁移器。同样：**这不是"Handler 太长"的问题，是"装配时做了建表"的问题** |
| 9 | gzip 协商包装（:396-401） | **保留** | 6 行，条件明确（仅 GET、非 agent、客户端接受）。`gzipResponseWriter` 已经在 `http.go:130-224` 独立定义了，**结构是清楚的**，只是实例化点内联。无需动 |
| 10 | 路由注册 93 处方法表达式 + 3 处内联闭包 | **保留混用** | 「不要混用」是审美要求，不是工程要求。3 个闭包分别在 `/api/openapi.json`（一行调用）和 SPA fallback（需要捕获 `webFS`）——**后者本身就捕获了局部变量 `webFS`，写成方法表达式反而要传参**。混用在这里是**更简单**的选择 |

**总结这句话**：`Handler()` 的问题**不是"太长"**，是**"三处不该在此刻发生的事"**——建表（DDL）、读配置（DB）、以及一个恒假的 `headerWritten`。修这三处，`Handler()` 从 152 行降到约 145 行，**长度几乎不变，但正确性全变**。

反过来说：**为了"分层好看"把 `Handler()` 拆成 6 个包是不划算的**。这个函数的职责就是"装配一个 HTTP 入口"，它天然要把路由、静态、中间件按顺序串起来。拆包的代价是读者要跳 6 个文件才能回答"一个请求经过了哪些关"，而收益是零（没有第二处调用方、没有独立测试需求、没有替换需求）。**这是本 RFC 唯一一处明确拒绝"分层"的地方，理由是这个规模下分层的边际收益为负。**

---

## 6. 代价评估

| 阶段 | 工时 | 引入的复杂度 | 值不值得 | 不做会怎样 |
|---|---|---|---|---|
| 0 · CI | 0.5 天 | 零（外部配置） | **必须** | 后续每个阶段都是盲改 |
| 1 · config | 1–1.5 天 | 低：多一个包、一个 struct、启动时一次解析 | **值** | `t.Setenv` 清场继续膨胀；每加一个环境变量就多一处测试隐患 |
| 2 · store | 2 天 | 中：多一个包、一次函数搬迁、`App.DB` 变为私有 | **值**（转折点） | `Row` 继续穿 20,000 行；SQL 与业务永久纠缠 |
| 3 · service | 3–4 天 | 中-高：新用例层、需要定义请求/响应 struct | **值，但可延后** | 每次改业务规则都要动 276 行函数，且只能靠 HTTP 测 |
| 4 · transport 拆分 | 3 天 | 低：移动 + 三处行为修正（DDL 时机 / 配置来源 / sleep 改事件） | 值（前提：先写路由快照测试） | 3,906 + 3,656 + 2,278 行三文件继续增长；`Handler()` 每次重绑都重跑 DDL |
| 5 · provider/task 拆分 | 2 天 | 低：纯移动 + `wkStates` 变字段 | 值 | 新增第 5 种协议要滚 3,000 行 |
| 6 · obs | 1 天 | 极低 | **最高性价比** | 用户报障无法定位，继续翻 30 行文本日志 |
| 7 · migrate 收口 | 1.5 天 | 中：迁移器需谨慎设计 | 值 | 请求期 DDL 竞态持续（F7） |

**总账**：
- 最小路径（0+1+6）= **2.5 天**，收益：CI 门禁 + 可测配置 + 请求可追溯。
- 完整路径 = **13–18 天**，收益：分层强制 + 类型安全 + 迁移收口 + 文件可读。
- **这两条路都不改一行 SQL、不改一个 HTTP 契约、不改一个测试断言。** 这是本 RFC 能成立的原因。

**诚实的成本提醒**：阶段 2/3/4/5 会产出**巨大的 diff**（搬移 1,000+ 行/阶段）。对这种 diff，code review 的效率极低——只能靠「纯移动 + 测试全绿 + 路由快照一致」三件事来保证，不能靠人眼逐行看。**这就是为什么阶段 0 必须先行。**

**关于「无限时间」的诚实回答**：如果时间真的无限，我不会做阶段 3（service 分层）。理由：它把 276 行 handler 拆成 5 个跨包调用，收益是"以后改业务规则更容易"，但代价是"以后读一次业务规则要跳 5 个文件"。在**只有一个调用方、只有三个 handler 共享这条链**的规模下，这笔交易**不赚**。我会做的是阶段 0/1/2/7/6——**把错误关进笼子（类型、迁移、日志），但不把正确的东西切成碎片**。阶段 3/4/5 是"如果有 20 人团队、每周三个新协议"才值得的投入。

---

## 7. 给 lead 的交接要点（详细版见 `F:\DSH\.team\reports\arch.md`）

| 需要谁配合 | 事项 | 为什么必须在同一轮 |
|---|---|---|
| **perf** | ① `provClient` 的 Transport 缓存**已经修了**（providers.go:175-214），不要按 `architecture-review.md` R12 再改一遍。② `provDownloadRemote` 只剩**图片**路径整段读（workers.go:1473 → providers.go:1540），视频已流式（`provDownloadToFile`）；建议把图片迁到流式后删掉 `provDownloadRemote`。③ `withTx` 加 `BEGIN IMMEDIATE` 是一行改动——归 perf 还是阶段 7 需定。④ **`http.go:380` 的每请求 `getSetting("public_base_url")` 是本 RFC 阶段 4 要消除的**，perf 不要单独给它加缓存层（会与 config 快照冲突）。⑤ `http.go:358` 的每请求 `crypto/rand` 归 perf，但**不要删 `X-Request-Id`**——阶段 6 要用它贯通日志。⑥ `/media/` 处理器的两次 `EvalSymlinks`（:297/:298）可合并为一次，归 perf | 修同一处会让两个域互相覆盖 |
| **slim** | ① 阶段 5（provider/task 拆文件）与 slim 的「删重复」高度重叠——**slim 只做「删」，拆文件归阶段 5**。② `admin*`/`media*`/`core*` 三套 JS 语义助手（`adminTruthy`/`mediaTruthy`/`coreTruthy` 等）合并应**在阶段 4 之后**做。③ `mediaEnsureSchema`（routes_media.go:118-140）与 `adminEnsureUserActivitySchema`（routes_admin.go:1673）**整段删除**归阶段 7，slim 不要单独动——它们与迁移器是同一件事 | 顺序错了会做两遍 |
| **audit** | ① F7（请求期 DDL 竞态，routes_admin.go:1688/1693）是审计发现 + 阶段 7 修复的交点。② **F8（`Handler()` 重建即跑 DDL）是本 RFC 新增的失效点**，audit 应登记为「schema 建立失败静默」类问题。③ `migrate()` 里的 `row["id"].(int64)` 无检查断言（server.go:317）是崩溃点。④ `headerWritten` 恒 false（http.go:411）→ panic 后二次写 status line（measurement-protocol.md §附带发现已认定归 audit）。⑤ §F8 证据 B：`getSetting` 读失败返回 fallback（server.go:457-459），在 CORS 白名单场景下会**静默放宽配置** —— 这是「失败开放」的一个实例，值得进审计清单 | 一处问题两个域都要写 |
| **lead** | ① `architecture-review.md` 的「93 条路由」应为 **96**（93 方法表达式 + 3 内联闭包）；`provClient` 每请求新建 Transport 的结论已过期。建议加勘误行指向本 RFC。② **时间源假设已写进 §3.6**，请确认是否要我在 CI 里落那条 `time.Microsecond` 禁用的静态检查。③ `go test -race` 未在本机跑（Windows 需 CGO），建议在 ubuntu runner 验证一次 | 否则团队按过期信息工作 |
