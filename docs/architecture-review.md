# 幕光 Studio（Go 版 1.0.1 基线，已发布为 1.0.2）架构复盘与工程打磨路线图

> 作者：architect（T12）· 只读分析，未改动生产源码  
> 基线：`8c2c939 release: v1.0.1 with updated Flova built-in skill` + 2026-12-22 02:42 前的团队并发工作树改动  
> 约束（沿用操作者口径）：保留 **Go HTTP 核心 + 内嵌 React 前端** 作为唯一业务核心；**不引入 Wails 重写**；版本保持 `1.0.1`；本地应用 `127.0.0.1:8787`。  
> 说明：文中 `file:line` 以基线行号为准；工作树在复盘期间持续变化，标注「工作树状态」的条目为 02:25–02:42 快照，最终以收尾 diff 为准。  
> **Lead 决策（02:14，已并入本文）**：① 多用户模型保持**共享工作区**（登录用户可读/建/改；仅破坏性删除限管理员）；取消/重试/存资产上的 owner-only 校验视为待统一的 P1 一致性项；② 本轮给 `go-release` test job 加 `npm run typecheck`（及既有 build），轻量前端测试列为 P1 建议、不在本轮硬塞；③ OpenAPI/TS 契约列为 P1/P2 路线图，不做重写；④ `frontend/package.json` 版本由 lead 改为 `1.0.1`；workflow 中 `1.0.1` 回退值为当前有意保留；Docker 文档措辞改为与实际一致（`linux/amd64`），由 lead/app-ui 处理。  
> **新增需求（写作时已核对工作树）**：后台设置新增**更新代理** `updateProxy`（存储键 `update_proxy`，解析顺序 `update_proxy → outbound_proxy → MUGUANG_UPDATE_PROXY`；支持 http/https/socks5/socks5h；仅管理员可写；检查与下载共用）；**局域网访问默认开启**（新库种子 `lan_enabled=true`，未显式设为 `false` 时监听 `0.0.0.0`）。后者显著放大了默认口令风险（见 R8）。

---

## 0. 结论摘要

1. **架构方向是对的，不该推倒重来。** 单进程 Go（`net/http` + `go:embed` React）+ SQLite WAL + 数据库任务表 + 内存去重 worker + 纯 Win32 托盘（无 cgo/无 Wails）+ 校验下载的更新器，对本地/单团队创作工具是低依赖、可移植、可运维的形态。真正的问题不在选型，而在**四个巨型文件（路由 3 个 + providers + workers）承载了过多职责**、**迁移/删除/计费的一致性细节**，以及**缺少 HTTP 级与前端回归测试**。
2. **「删掉一半代码」在 4.1 万行的真实体量下不可作为验收目标。** HEAD 去重后全部文本 **41,215 非空行**（生产代码 31,921；测试 5,503；脚本/CI 1,709；技能内容 1,175；文档 492；构建工具 414）。删一半 = 20,608 行：即使删光测试、脚本、技能、文档、构建工具（合计 9,293 行）仍差 **11,315 行生产代码（≈35%）**，只能靠砍功能或把代码压成不可维护形态。现实目标是本轮净瘦身 **1.5k–2.5k 非空行（≈生产代码 5–8%）** + 用可测 KPI 替代口号（见 §4）。
3. **「100× 性能」不适用于 HTTP 热路径，收益点另有其处。** perf-bench 实测（`.tmp/perf/report.md`）读接口 p50 已为 1.6–3.0 ms，基本是 Node `fetch` loopback 下限；真正的 10–37× 收益集中在**缩略图/滤镜算法**（`provScaleDown` 30–37×、`mediaWriteThumb` 缩放段 11–14×，分配 1300 万→几十次）和**静态资源/接口体积**（1,313 KB → 391 KB gzip；初始四文件 538 KB → 151 KB gzip；未启用任何压缩）。go-core 已在工作树落地图像快路径与尺寸上限。
4. **P0/P1（必须本轮或发布前闭环）：** ① 版本化迁移收口（当前 `ALTER TABLE` 散落 3 处，部分错误被吞）；② 成片/图片下载仍是「整段进内存 + 非原子写 + 无像素上限 + 接受 SVG 落盘导致 succeeded 却 404」；③ 删除文件先于删库、删除项目不回收生成媒体（孤儿文件）；④ 扣费/额度事务与全局锁的并发语义；⑤ **共享工作区已定为预期模型**（lead 决策），但取消/重试/存资产仍按 owner-only 校验，需统一/写清；**局域网访问现默认开启**，叠加默认弱口令 `admin@zjccc / zjccc` 升为 **P0**，且 README/docs 仍写“默认只监听回环/局域网默认关闭”需同步；⑥ 删渠道会使在途任务丢失 `provider_task_id` → 本地失败退款、远端继续计费；⑦ CI 不跑前端 `typecheck`/测试（lead 已决定本轮加 `typecheck`+build），前端 0 测试、Go 无 HTTP 路由级测试；⑧ Agent 幂等记录 `agent_requests` 无 TTL 清理。
5. **本次 polish pass 已在工作树看到实质改动：** 会话 `pwv` 绑定密码哈希、master.key 权限/长度校验、GCM nonce/tag 校验、渠道/LLM 默认项与保留策略事务化加锁、Agent 幂等 5xx 不再删除 pending、`UseNumber` 防指纹精度漂移、缩略图快速像素路径 + 解码前尺寸检查、`mediaCount` 合并、seed 死函数 `ensureImageModels` 与 `adminFieldOr`/`withAuthInfo` 移除、新增**更新代理**（`update_proxy` 校验 + updater Transport/Client 复用）、**局域网默认开启**、Go 测试 85→103 个。详见 §6。

---

## 1. 代码体量盘点（基线 HEAD `8c2c939`）

### 1.1 分层统计（非空行口径；`webdist/skills-data` 与 `frontend/skills-data` 逐字节重复，仅计一次）

| 层 | 文件数 | 总行 | 非空行 | 备注 |
|---|---:|---:|---:|---|
| Go 生产（`internal/` 非测试 + `cmd/`） | 24 | 21,511 | **20,457** | 含 `schema.sql`(307) 与 `openapi.json`(1 行，47.9 KB) |
| Go 测试（14 个 `_test.go`） | 14 | 5,829 | **5,503** | 其中 backend 9 文件/3,468；updater 670；cmd 1,072 |
| 前端 TS/TSX（`frontend/src`） | 39 | 8,810 | **8,370** | pages 5,592 / components 1,814 / 根文件 1,017 |
| 前端 CSS（`frontend/src`） | 9 | 2,938 | **2,787** | 1,023 个唯一类选择器 |
| 脚本 / CI / 打包 | 7 | 1,864 | **1,709** | `verify-go-runtime.ps1/.sh` 合计 1,013 非空行 |
| 内嵌技能内容（`frontend/skills-data`） | 10 | 1,478 | **1,175** | `webdist/skills-data` 另存一份完全相同的副本（+1,175） |
| 文档（README + docs） | 2 | 673 | **492** | |
| 前端构建工具（scripts/mjs/html/json） | 7 | 427 | **414** | |
| **合计（去重）** | **114** | **43,852** | **41,215** | 其中可执行生产代码 = Go 20,457 + TS/TSX 8,370 + CSS 2,787 ≈ **31,614**（+ SQL 307） |

`webdist/skills-data` 的 10 个文件经哈希核对与 `frontend/skills-data` **全部逐字节一致**，属于可直接消除的入库重复（见 §4）。

### 1.2 子系统拆分（起始快照）

| 子系统 | 文件 | 非空行 | 说明 |
|---|---:|---:|---|
| `internal/backend`（全部） | 24 | 21,305 | 其中测试 3,468；生产 Go ≈17,529 + schema/openapi 308 |
| `internal/updater` | 2 | 1,034 | 测试 670 / 实现 285 |
| `internal/desktop` | 9 | 1,517 | 纯 Win32：托盘 386、独立窗口 522、其余 win32/测试 |
| `internal/version` | 1 | 7 | `Version = "1.0.1"` |
| `cmd/muguang` | 3 | 2,375 | main 753、process 550、测试 1,072 |
| `frontend/src/pages` | 16 | 5,592 | 含 `ImageTasksPage.css`(53) |
| `frontend/src/components` | 13 | 1,814 | ReferenceLightbox 727 最大 |
| `frontend/src/styles` | 8 | 2,734 | 最大 `reference-lightbox.css` 677 |
| `frontend/src` 根文件 | 11 | 1,017 | types/utils/context/App/api… |
| `frontend/scripts` + 配置 | 7 | 414 | art.js 287、build-go-frontend 138（根 scripts → 见下行） |
| `scripts/` + `.github/` + `packaging/` + Docker | 7 | 1,709 | `build-go-frontend.mjs` 138、`package-go-release.mjs` 212、workflow 254、Dockerfile 57 |

### 1.3 最大文件（非空行，起始快照）

| # | 文件 | 非空行 | 角色/风险 |
|---:|---|---:|---|
| 1 | `internal/backend/routes_admin.go` | 3,768 | 108 个函数；adminAuth + 36 条管理路由 + 设置/保留策略/Agent Key；02:25 已增至 3,844 |
| 2 | `internal/backend/routes_media.go` | 3,493 | 106 个函数；素材/视频/图片/技能 31 条路由 + 存储与缩略图助手 |
| 3 | `internal/backend/providers.go` | 2,632 | 75 个函数；4 种视频协议 + 图片 + LLM + 演示合成 |
| 4 | `internal/backend/routes_core.go` | 2,253 | 63 个函数；登录/项目/分集/镜头/剧本解析（含 GB18030 表 ~237 行） |
| 5 | `internal/backend/workers.go` | 1,810 | 60 个函数；视频/图片/脚本三类任务生命周期 |
| 6 | `frontend/src/pages/StudioPage.tsx` | 1,469 | 单组件 37 个 `useState`、8 个 `useEffect` |
| 7 | `internal/backend/seed.go` | 1,094 | 首次种子/目录升级/演示项目/技能导入 |
| 8 | `cmd/muguang/main_test.go` | 1,072 | |
| 9 | `internal/backend/model_catalog_test.go` | 889 | |
| 10 | `cmd/muguang/main.go` | 753 | CLI、托盘/独立窗口编排、停止/状态/更新 |
| 11 | `frontend/src/components/ReferenceLightbox.tsx` | 727 | 与 677 行 CSS 配套 |
| 12 | `frontend/skills-data/.../emotion-performance-library.md` | 718 | 内容数据（非代码） |

### 1.4 函数规模（Go AST，起始 745 个函数 / 02:25 为 789 个）

- 起始：≥100 行 **44 个**（占函数体 6,230 行）、≥50 行 123 个；中位数 17 行。02:25：≥100 行 46 个、≥50 行 128 个（新增主要来自测试与安全修复）。
- 最大函数 Top 10（起始，行数/语句数）：

| 函数 | 行/语句 | 位置 | 观察 |
|---|---|---|---|
| `handleMediaGenerationCreate` | 276/275 | routes_media.go:948 | 单函数完成校验/定价/写库/扣费/镜头同步；事务与校验规则可拆 |
| `serveAgent` | 226/228 | agent.go:170 | 身份→限流→作用域→幂等→转发→投影→回写一体；工作树已重构部分 |
| `adminPutSettings` | 207/188 | routes_admin.go:2068 | 设置归一化/持久化/副作用混杂 |
| `adminNormalizeModels` | 200/200 | routes_admin.go:775 | 跨视频/图片两种模型 schema 的大块校验 |
| `mediaSaveImageToAsset` | 188/187 | routes_media.go:2231 | 事务+文件拷贝+缩略图+幂等表 |
| `handleMediaImageGenerationCreate` | 187/186 | routes_media.go:1569 | 与视频创建高度同构（校验/定价/扣费/入队） |
| `provPollSeedance` | 175/178 | providers.go:896 | 状态映射、结果 URL 提取、费用解析 |
| `adminOverview` | 169/105 | routes_admin.go:446 | 大 SQL CTE，聚合可接受 |
| `wkBuildSkillPrompt` | 168/136 | workers.go:1716 | 技能提示词拼装（数据驱动，可外置模板） |
| `Handler` | 155/158 | http.go:30 | 中间件+静态+媒体+路由总装 |

- 观察：`handleMediaGenerationCreate` 与 `handleMediaImageGenerationCreate`、`handleMediaGenerationRetry` 与 `handleMediaImageGenerationRetry`、三套 `cancel/finalize/fail` 存在结构性重复；它们共享「选渠道→选模型→校验→定价→事务扣费→入队→kick」模式，是后续抽取 `mediaCreateTask(kind)` 的候选（工作树已有 `mediaTaskStats` 合并先例）。

### 1.5 重复簇（可量化去重空间）

| 簇 | 规模（起始） | 位置 | 去重思路 |
|---|---:|---|---|
| JS 语义模拟助手（`admin*` / `core*` / `media*` / `prov*` 四套 truthy、JSString、toInt、Number、stringList、map/slice） | 45 个函数，**591 行** | routes_admin / routes_core / routes_media / providers | 统一 `jsonval` 小包，保留 JS 语义测试；预估净减 **250–350 行** |
| 错误类型与写错误（`adminHTTPError/adminFailError/adminDBFail`、`mediaHTTPError/mediaFailErr`、`ProviderError/provErr`、`coreFailErr`） | 6 类约 55 行 | 四个文件 | 统一 `httpErr{status,msg}` + `writeErr`；预估净减 **60–100 行** |
| 时间解析（`wkParseTime` / `parseTime`） | 2 × 12 行 | workers.go / agent.go | 合并且统一 RFC3339 布局；减 ~15 行 |
| 错误文本截断 `s[:260]` | providers.go:259-263 | 会切中文 UTF-8 | 用 `truncateRunes` |
| 启动引导/wk Launch 包装（`wkLaunchGeneration/Image/Script`） | 3 × 17 行 | workers.go:421-473 | 泛型化 `launchTask(kind,key,fn,failFn)`，减 ~20 行 |
| `skills-data` 双份入库 | 10 文件 **1,175 行** | `frontend/skills-data` = `webdist/skills-data` | 根包直接 `//go:embed all:frontend/skills-data`，删除 `webdist/skills-data` 与脚本同步步骤（-1,175 行） |
| 运行时校验脚本 PS1/SH 两套 | 565 + 448 非空行 = 1,013 | `scripts/verify-go-runtime.*` | 保留薄壳，核心步骤改用 Go 测试或 Node 单一实现；预估减 350–450 行 |
| 测试/构建中的 Make-like 常量重复（版本 `1.0.1` 5 处、Node 版本、target 列表） | — | workflow / Dockerfile / version.go / package.json | 单源化（见 R15） |

### 1.6 死代码与未用导出（起始）

- Go：仅 **6 个** 非测试函数在生产代码中只出现声明（合计约 105 行）：`ensureImageModels`(seed.go,61)、`adminSyncDefaultChannel`(15)、`adminSyncDefaultLlmChannel`(14)、`adminFieldOr`(6)、`mediaNullID`(6)、`withAuthInfo`(3)。02:25 工作树已清理到仅剩 **2 个 / 67 行**（`ensureImageModels`、`mediaNullID`）。没有成片死函数，说明「大量死代码」不是体量问题的根因。
- TS：120 个导出中仅 3 个未被其它模块引用：`FONT_DISPLAY`、`taskCenterForPath`、`episodeRoman`（小项，可能是待用 API）。
- CSS：1,023 个唯一类选择器中 50 个未在 TS/TSX 中以子串出现；其中 `status-* / tone-* / level-* / kind-*` 多为模板拼接的动态类，真正可疑的是 `voice-* / demo-account-* / modal-sm/md/lg/xl / provider-* / duration-field / episode-select / login-divider` 等（约 20–30 条规则，估计 100–250 行）；删除前需视觉回归。

### 1.7 构建产物与前端载荷（`webdist/dist`，52 个文本资产）

| 项 | raw | gzip（实测） | 备注 |
|---|---:|---:|---|
| 全部 JS/CSS/HTML | 1,313 KB | 391 KB | 3.4× 压缩空间；服务端当前**不发** `Content-Encoding` |
| 初始必需四件（entry js/css、once、modulepreload） | 538 KB | 151 KB | `main.tsx` 一次引入 6 个全局 CSS，CSS 178 KB 中很大部分所有路由都要下载 |
| `admin-charts-*.js`（recharts） | 397 KB | 110 KB | 已 `React.lazy` 隔离，仅管理端加载 |
| `StudioPage-*.js` | 72 KB | 24 KB | 已按路由懒加载 |
| HTML 入口 | 0.7 KB | ~0.4 KB | `Cache-Control: no-cache`，无 ETag/304 |

`http.go:98-133` 直接 `w.Write(data)`，没有 gzip/brotli、没有 ETag；`App.json` 也没有压缩。对 loopback 首屏影响小于「浏览器解析 178 KB 阻塞 CSS + 538 KB JS」，但局域网/远程访问时差距放大。

### 1.8 「删掉一半」的诚实算账

| 口径 | 非空行 | 删一半需要 | 现实性 |
|---|---:|---:|---|
| 全部唯一文本 | 41,215 | −20,608 | 删光测试+脚本+技能+文档+构建工具（9,293）后仍差 11,315 行生产代码（35%）→ **不可行** |
| 生产代码（Go 生产 + TS/TSX + CSS + SQL） | 31,921 | −15,961 | 相当于删掉整个前端（11k）+ 全部 admin 路由；违背「保留全部功能」 |
| Go 生产 | 20,457 | −10,229 | 相当于删除 routes_admin + routes_media + providers 三文件；不可能 |
| 本轮现实瘦身目标 | — | **−1,500 ~ −2,500**（≈生产 5–8%） | 仅靠去重、死代码、脚本合并、CSS 清理；不砍功能、不降可维护性 |

结论：**把「删掉一半」改写成「净减 1.5k–2.5k 行 + 若干可测质量 KPI」是诚实且可验收的替代口径**；若操作者坚持字面 50%，唯一路径是功能范围重谈（例如去掉多用户/技能/管理后台），需要显式授权，而不是在重构里偷偷发生。

---

## 2. 架构评估（端到端）

### 2.1 请求链路、路由与鉴权

- 入口：`main.go`（CLI/托盘/独立浏览器窗口）→ `backend.New(Options)`（建目录、打开 SQLite、执行 schema 与迁移、初始化主密钥）→ `App.Run`（seed → 选监听地址 → 启动缩略图回填与 worker → 优雅关闭）。`App.Handler()` 先包全局头/panic 恢复/局域网闸门/CSRF，再按 `/api/*` 进 `apiMux`，`/api/agent/v1/*` 先走 `serveAgent`，其余走静态/SPA。链路清晰、单进程可解释。
- 路由共 **93 条**（02:25 仍为 93），全部经 `net/http` 1.22+ 方法+模式路由。逐条扫描（`.tmp/architect/route-auth.csv`）结果：

| 鉴权组合 | 条数 | 代表 |
|---|---:|---|
| `adminAuth`（登录 + admin 角色） | 36 | `/api/admin/*`、Agent Key 管理 |
| `requireUser` | 24 | 项目/分集/镜头/剧本、配置、看板 |
| `mediaAuth`（Agent 注入身份或登录） | 22 | 生成、素材、技能运行 |
| `mediaAuth + requireAdmin` | 4 | DELETE 生成/图片/技能/素材 |
| `requireUser + requireAdmin` | 3 | DELETE 项目/分集/镜头 |
| 公开/认证端点自身 | 4 | health、public config、login、logout |

  没有发现「漏鉴权」的路由；删除全部管理员限定；Agent 网关对 DELETE 一律 `agent_route_forbidden`，按 path 正则映射 read/write/generate 作用域（`agent.go:44-72`）。
- Agent 网关：`mgk_` 前缀 + SHA-256 哈希入库、过期/撤销/停用用户校验、180 次/分限流、`Idempotency-Key`（8–128 字符）指纹化（JSON 规范化 / multipart 字段+文件哈希）、失败 4xx 释放 pending、5xx 保留 pending 防重复计费（工作树已改）、响应做渠道/配置脱敏投影。设计成熟。缺口：`agent_requests` 无 TTL 清理；崩溃遗留的 pending 永久 409（fail-closed 但需人工/后台清理）；`/assets/batch` 幂等路径会把最多 300MB 请求体读进内存做指纹。
- 会话/CSRF：scrypt 密码哈希；HS256 JWT 7 天，`HttpOnly; SameSite=Lax` Cookie 或 Bearer；每次请求重查用户状态与角色（不信任 token 里的 role）；CSRF 对「带 Cookie、无 Authorization、非 GET/HEAD/OPTIONS、且有 Origin」的写请求校验 Origin 白名单；工作树已加 `pwv`（密码哈希指纹）让改密/重置撤销旧 JWT，但**无 `pwv` 的旧 token 在有效期内仍可用**（注释已说明，属迁移期可接受）。
- **鉴权模型（lead 02:14 定稿：共享工作区）**：项目/分集/镜头的读改（`routes_core.go:992/1009` 等）与素材修改（`routes_media.go:3221`）只要求登录；素材上传可挂到任意项目；删除（项目/分集/镜头/素材/生成/图片/技能）全部管理员限定。这是**有意的共享工作区**：登录成员共同创作、各自扣各自算力、不可删除。Agent capabilities 的 `workspace: "shared"` 与此一致。**遗留的 P1 一致性项**：取消（`routes_media.go:1259`）、重试（`1304`）、存资产（`2431`）三处仍按 `user_id` 做 owner-only 校验，与「共享工作区」矛盾——要么统一放开为登录用户（管理员可代操作）并把新任务的算力归属写清，要么在 UI/文档明示“只有创建者能取消/重试/保存到资产库”。本轮不引入 project ACL/多租户。
- **局域网默认开启（新需求）**：工作树 `seed.go:385` 新库默认 `{"lan_enabled","true"}`，`http.go:346-351 initialListenHost` 除设置显式为 `"false"` 外一律返回 `0.0.0.0`；未启用时非回环请求被 403 的逻辑仍保留。影响：全新安装第一次启动即对局域网开放（且会启动尝试绑定 `0.0.0.0`，若与其他网卡策略冲突需回退）；**默认口令 `admin@zjccc / zjccc` 从“本地弱口令”升级为可被局域网直接登录的 P0 风险**；同时 README:281 与 `docs/go-runtime.md:278/283` 仍写“默认只监听回环 / 局域网默认关闭”，必须同步修改。另建议首次启动若仍用默认口令则强制改密，或仅生成随机初始密码写 `initial-admin.txt`。

### 2.2 数据层（SQLite）

- 连接：`modernc.org/sqlite` 纯 Go（可 `CGO_ENABLED=0`），DSN 对路径做 URI 百分号编码（`server.go:129-156`），每连接 `foreign_keys=ON&busy_timeout=5000&journal_mode=WAL`，连接池 `max(4,min(8,NumCPU))`，`file::memory:` 特判为 1。并发只读测试与 DSN 测试存在。
- 表结构：`users/projects/episodes/shots/assets/generations/image_generations/prompt_templates/settings/activity_logs/llm_channels/script_runs/skills/agent_keys/agent_requests/image_asset_saves`，外键策略大体合理（项目删除 → 分集/镜头/脚本 CASCADE，生成/素材 SET NULL）。索引 25+ 个，覆盖按状态/镜头/项目/用户/时间列表；perf 实测热查询 0.004–0.3 ms，无 N+1。
- **迁移风险（P0）**：没有 `PRAGMA user_version` 或迁移表；Schema 演化分散在 **3 处**且执行时机不同：
  1. `server.go:278-323 migrate()`：`PRAGMA table_info` + `ALTER TABLE` 补 6 列、uuid 回填、唯一索引；
  2. `routes_media.go:112-130 mediaEnsureSchema()`：构造路由时补 `expired_at` 列与 `image_asset_saves` 表，`ALTER` 错误被 `_, _ =` 吞掉；
  3. `routes_admin.go:1635-1660 adminEnsureUserActivitySchema()`：按请求补 `activity_retention_*` 列（调用点才迁移）。
  新库 `CREATE TABLE IF NOT EXISTS` 定义与旧库迁移结果已经不同（如 `users.uuid` 新库 `NOT NULL UNIQUE` vs 旧库可空+索引；`activity_retention_*` 不在 schema.sql）。建议单一 `Migrate(ctx)`：`user_version` 递进、每步事务、失败即启动失败并 rollback，附 v0/v1.0.0→当前 fixture 测试；移除请求期 DDL。
- 写事务：`withTx`（`server.go:411-430`）无显式 `BEGIN IMMEDIATE`，默认 DEFERRED。扣费写法「先 `SELECT credits` 再 `UPDATE credits = credits - ?`」。WAL 下两个并发提交可能触发 `SQLITE_BUSY`（读快照升级写锁失败）→ 返回 500 而不是干净排队；且 UPDATE 未带 `credits >= ?` 条件。应改为 `BEGIN IMMEDIATE` 或条件 UPDATE + RowsAffected 检查，并加并发提交压测（2 个用户/同一用户 10 并发）。
- 保留/清理：`expired_at` 字段、活动日志保留策略、用户级保留天数由 admin 维护；生成/图片/脚本的保留清理是否由 worker 真正执行需补核对（当前仅有字段映射与设置，未见定期物理清理任务，建议归入 P2 生命周期治理）。
- 外键后果：删渠道 → `generations.channel_id` SET NULL（见 §2.3）；删项目 → 生成/素材 `project_id` NULL（见 R4 孤儿文件）。

### 2.3 任务队列与 Worker

- 模型：任务表即队列（`generations` / `image_generations` / `script_runs`），状态 `queued → submitting → processing → succeeded/failed/canceled`；`ensureWorkers` 只在进程内 `sync.Once` 做一次重启恢复（把 demo 的 submitting/processing 重新排队，把无 `provider_task_id` 的 submitting 重排，把 processing 的 script_runs 标失败），随后 1.2s ticker 扫描；每次最多取 20 条 queued；同一任务 key 通过内存 `inFlight` 去重；轮询间隔 ≥2.8s；`transient` 连续 5 次可重试错误才失败；终态更新经包级 `taskStateMu` 串行，取消后拒绝非取消状态的覆盖；退款用「事务内条件 UPDATE `refunded=0 → 1` + 加回 credits」保证幂等。对于单进程本地工具，这套设计足够可靠且易调试。
- 重启语义：`submitting` 且 `provider_task_id IS NULL` 的任务会被重排 → 若远端其实已接收成功但本地还没写回 task id（崩溃窗口），会产生**远端重复任务**（可能重复计费）。无法完全消除，但应缩小窗口：提交成功后立即落 `provider_task_id`（当前先记日志再 patch，中间有取消/崩溃窗口），并在文档/UI 说明「重启可能重新提交」；如果 provider 支持 client token 幂等键，应传 `__generationId`（payload 已带）。
- 取消语义：仅 queued 与 demo 任务可取消并退款；外部渠道已提交只返回 409（设计合理、文案已说明）。`startRealGeneration` 在取消竞态下 `wkPatchGeneration` 返回 canceled 而不保存 `provider_task_id` → 远端 task 成为本地不可见的孤儿（见 R9）。
- `taskStateMu`、`coreStructureMu`、`userMutationMu` 都是包级变量（跨 `App` 实例共享），且 `wkStates` 以 `*App` 为 key 永不释放。单进程单实例没问题，测试多实例/未来多 App 会互相阻塞或泄漏；可接受但应记录为「进程级单例」假设。
- 删渠道（R7）：`adminDeleteChannel` 直接 DELETE；在途任务下个 tick 因查不到渠道直接 `failGeneration` 并退款，远端任务继续跑并计费。应改为：有活动任务时拒绝删除，或软删除（`enabled=0`、置 `deleted_at`），worker 允许用已软删渠道完成轮询、只禁止新提交。
- 重试归属（R19）：`handleMediaGenerationRetry` 新建任务的 `user_id` 取**当前操作者**并扣当前操作者算力；管理员重试他人任务时变成管理员自己的任务（原项目/镜头不变，镜头 `status=generating`）。若共享工作区是预期，可接受，但需在文案/响应里说明；否则应扣原任务 owner 或仅允许本人重试。

### 2.4 Provider 适配层

- 覆盖：视频 `seedance`（含 HappyWan/Muse 及 v2 目录路由）、`ark`、`openai_video`、`demo`（本地合成占位 MP4/海报）；图片：Seedream 系列、Kling、Qwen、NB 系列（含 zhenzhen 目录 v2）；LLM：`openai`、`openai_responses`、`anthropic`（`provCallLlm`、`fetchLlmModels`、`testProviderChannel`）。全部为包内函数 + `switch`，没有 `Provider` 接口抽象；对当前集中维护是务实选择，但 75 个函数 2,632 行在一个文件里，新增协议成本高。建议至少按 kind 拆文件（`providers_video.go / _image.go / _llm.go / _demo.go`）并抽出内部接口 `VideoProvider{Submit,Poll}`，不必引入复杂注册表。
- 质量亮点：错误分类 `ProviderError{Retryable}`、网络错误统一 `provNetError`、模型目录键值匹配支持 `{task}` 占位、`testProviderChannel` 会区分鉴权/余额/模型列表；对 `base_url` 做根路径归一（`/v1`、`/api/v3`、`/v1/videos`）。
- 问题：`provClient`（`providers.go:175-191`）**每次请求新建 `http.Transport`**（`Proxy: nil` 只认显式渠道/系统 `outbound_proxy`），轮询每 2.8s 一轮、每轮新建 TCP+TLS 且 idle conn 永不回收 → 增加延迟与 FD 抖动。应按 `proxy+timeout` 缓存 Transport 或全局共享 transport 并动态设置代理。`provDownloadRemote`（`providers.go:1386-1414`）把视频（≤1GiB）整段读入内存；`finalizeDownloaded` 再整段持有并 `os.WriteFile`（非原子）→ 并发 3 个 500MB 视频即可吃掉 >3GB 堆。图片同样整段读入并 `image.Decode` 无像素上限。
- SSRF 面：远端参考 URL 由客户端提供（`mediaCleanRefs`/`coreCleanRefs` 仅做 `^https?://` 正则）后直接转给上游 Provider，服务器自己不抓取它；`provRemoteOrPublicURL` 仅用前缀排除 `127.0.0.1/localhost`，但该判断实际未被服务端 fetch 使用，风险主要是「让上游访问内网」。渠道 base_url / LLM 地址由管理员配置（受信）。若未来增加服务端下载远端参考，需要 IP 级解析+拒绝私网+DNS pinning，不能沿用前缀黑名单。
- 细节 bug：`provErrorFromPayload` 按字节截断 `s[:260]` 可能切断中文 UTF-8；`extras.go` 更新器下载前用 `os.ReadFile(dest)` 验证已存在文件（最大 512MB 入内存），可改流式 sha256。

### 2.5 资产 / 缩略图 / 媒体管线

- 上传：`mediaParseMultipart` 流式落盘（`io.Copy` + `LimitReader`），单文件 250MB、批量 50 文件、表单字段 64 个/64KB/合计 256KB；扩展名白名单 14 种 + MIME→扩展映射，拒绝 SVG；文件名随机化 `时间戳_随机ID.ext`；图片存储类型按扩展名决定而非嗅探。`mediaSaveUploadedAsset` 同事务（INSERT + 缩略图更新，实际两次语句）后回读。
- 缩略图：perf 报告指出旧实现每输出像素 8×8 次 `At()` 接口转换，产生千万级分配（20MB PNG 端到端 430–475ms）；go-core 工作树已换成按图像类型直读 Pix 的快速实现 + `DecodeConfig` 尺寸校验 + 并行；待 perf-bench 复测。启动时 `startAssetThumbBackfill` 单次回填缺失缩略图（有取消/幂等测试）。
- 静态媒体服务（`http.go:40-89`）防护扎实：路径 `Clean`、顶层白名单（uploads/outputs/thumbs/audio/covers/tmp）、后缀黑名单（svg/html/htm/xhtml/xml）、`Lstat` 后 `EvalSymlinks` 双重 containment、CSP `default-src 'none'; media-src 'self'; img-src 'self'; style-src 'unsafe-inline'; sandbox`、nosniff、mp4 Accept-Ranges、缓存 1h/1d。**缺口**：最终图片转存仍可能接受 Content-Type `svg`（`workers.go:1438-1444`）→ 写入 `.svg` 后 `/media/` 404，记录却 succeeded；落盘图片不校验 magic 与保存扩展一致。
- 删除：DB 与文件不在同一事务，基线是**先删文件后删行**（R4）；工作树 02:35 已改为视频/图片/素材先删行再 best-effort 清文件（删项目仍只删行 → 成片/缩略图/图片文件留在 `storage/outputs`、`storage/thumbs` 成为不可达孤儿；没有周期性 GC）。建议 `media_delete` 统一：事务删行 → 提交后 best-effort 清理 → 定期 `sweepOrphans` 对照 DB 引用的文件清单（DB 为真相源）。
- 保留期：`expired_at` 列与展示已存在，但未见按保留策略物理清理生成记录/文件的 worker；管理端「活动日志保留」与生成保留是两套逻辑，需要统一生命周期章节。

### 2.6 前端（React 19 + Vite 7）

- 结构：`App.tsx` 全量路由 `React.lazy` 分包；`AppProvider` 管用户/配置/通知；`api<T>()` 统一 fetch、401 广播 `muguang:auth-expired`、错误信息规范化；`hooks.ts` 提供 `useDebounced/useClickOutside/usePolling/useRequestSeq`，`polling.ts` 实现隐藏页暂停、单飞（飞行中不发第二个请求）、AbortController 取消、按可见性恢复；`ErrorBoundary` 按路由 key 重置。这些是高于平均水准的细节，且工作树正在把删除确认/错误处理抽到 `useAdminDelete` 等公共模块。
- 风险点：
  1. `StudioPage.tsx` 是 1,500+ 行的单组件，37 个 `useState` + 多个 ref 协同（dirtyRef、draftVersionsRef、shotDraftsRef、saveFlightsRef…）；自动保存（900ms 防抖、每镜头串行保存队列、版本号校验）+ 2.5s 指纹轮询逻辑正确但难以回归测试。建议按 `useStudioForm / useShotAutosave / useShotGenerations / useAssetPicker` 抽 hooks，组件只做编排（工作树已开始抽 `components/studio/`）。
  2. `main.tsx` 一次性 import 6 个全局 CSS → 每个路由都下载 178KB CSS（含仅管理端使用的 admin.css 和仅少量路由使用的 reference-lightbox.css/studio.css）。按路由/组件 import CSS 可显著削减首屏，Vite 已能自动拆出路由 CSS。
  3. 类型 `frontend/src/types.ts` 手写（293 行），`api<T>()` 只做编译期断言；与后端契约无自动校验；`as any`/`: any` 约 123 处、内联 style 49 处（AdminMisc 37 个 `any` 最集中）。
  4. 无前端测试：无 `test` script、无任何 `*.test.tsx`；UI 回归依赖人工/ego 截图。
- 性能：懒加载分包已做好；首屏 gzip 151KB、全部文本 gzip 391KB；缩略图已全面接入资产网格（服务端 `thumbPath`）。剩余收益主要来自 CSS 路由化、静态预压缩与减少轮询触发的整页树重渲染（`StudioPage` hooks 拆分后可用 selector/子组件 memo 精准化）。

### 2.7 嵌入、构建、发布、桌面与更新

- 嵌入：`assets.go` `//go:embed all:webdist`，`WebFS()` 取 `webdist/dist`（无 index 时回退 `<root>/dist`），`SkillsFS()` 取 `webdist/skills-data`。`webdist/dist` 是构建产物被 gitignore；`webdist/skills-data` 却入库且与 `frontend/skills-data` 重复 10 文件 1,175 行。可直接改为根包同时 embed `frontend/skills-data`（单一真相），Dockerfile 里 `rm -rf webdist/skills-data && cp -a frontend/skills-data ...` 与 build 脚本同步逻辑一并删除。
- 版本：`internal/version.Version = "1.0.1"`；workflow 的 `workflow_dispatch` 分支硬编码 `version="1.0.1"` 两处（`go-release.yml:122/238`）——lead 确认**当前有意保留**作为手动触发回退值；Dockerfile 默认 `ARG VERSION=1.0.1` 两处；`frontend/package.json` 基线为 `"version": "2.0.9"`（旧 Node 版遗留），**工作树已由 lead 改为 `1.0.1`**。剩余建议：文档里“当前版本 1.0.1”与发布资产已一致，长期可再做 tag 驱动 + 构建时校验，避免手动回退值随版本递增漂移。
- 发布流水线（`.github/workflows/go-release.yml`）：仅 `tags: go-v*` 或手动触发 → **PR/分支没有 CI**；`test` job 构建前端 + `go test ./...`。**Lead 02:14 决定：本轮在该 test job 增加 `npm run typecheck`（保留既有 build）**；截至本文快照 workflow 尚未改动，落盘后需复核。仍缺：`on: pull_request/push`、`go vet`、`gofmt -l`、`go test -race`、前端测试、构建体积预算。`build` job 六目标交叉编译（win/linux/darwin × amd64/arm64）+ embed 断言（index.html、skills、无 node_modules 泄漏）；`publish` 生成 SHA256SUMS 并 `gh release create`；`docker` job 只构建 `linux/amd64`（`go-release.yml:272`），而 `docs/go-runtime.md:335` 声称推送 amd64+arm64 双架构镜像 → **以实际为准修正文档措辞为 `linux/amd64`**（lead/app-ui 处理；如确实需要 arm64 镜像再把 `platforms` 补上）。workflow 顶层 `permissions: contents: write` 过宽，应按 job 最小化。
- 桌面壳（`internal/desktop`，1,517 非空行）：纯 `syscall` 调 Win32（`Shell_NotifyIconW`、隐藏消息窗口、`TrackPopupMenu`、`EnumWindows`/进程快照校验），独立应用窗口通过 `msedge.exe/chrome.exe --app=URL --user-data-dir=<root>/runtime/desktop-profile` 启动并跟踪 PID，退出时只终止已验证的进程。无 cgo、无外部文件、无 Wails/WebView2 依赖，符合约束；限制是依赖系统已装 Edge/Chrome 或回退默认浏览器（文档已写明）。非 Windows 返回 `ErrUnsupported`，CLI/文档正常降级。
- 更新器（`internal/updater` + `extras.go`）：校验仓库/版本格式、依赖 release 的 `digest` 摘要（必须 64 位 hex）、HTTPS 下载且 host 白名单、重定向仅 HTTPS 且跨主机剥离 Authorization、流式写临时文件并同步 sha256、限 512MB、成功后 `Rename`、已有合法文件跳过；CLI `check-update` 支持 token 并且错误脱敏。安全强度好。**新增更新代理**（工作树已落地）：管理员在后台设置 `updateProxy` → 存储 `update_proxy`（`routes_admin.go:305 adminNormalizeUpdateProxy` 仅接受 http/https/socks5/socks5h、要求 host 与合法端口，creator 写入被拒绝，`go_security_edge_test.go` 覆盖）；解析顺序 `update_proxy → outbound_proxy → MUGUANG_UPDATE_PROXY`（`extras.go:92 updateProxyURL`）；`updater.ParseProxyURL / NewProxyTransport / NewHTTPClient` 同时服务 `Check` 与 `adminDownloadUpdate` 的下载客户端；空值时保持 Go 环境代理（`HTTP_PROXY/HTTPS_PROXY/NO_PROXY`）语义。**缺口**：设置项 `auto_check_updates / auto_download_updates / auto_restart_after_update` 只有存储与 UI（`extras.go:68-79`，AdminMisc 文案承诺“按下方间隔查询 GitHub Releases”），后端没有定时调度器、前端也没有定时调用 → 打开开关不会发生任何自动检查/下载。`downloadOnly` 恒为 true、无替换二进制逻辑（UI 已注明偏好），需要把自动检查/自动下载真正实现（调度器调用 `checkUpdates`，按 `update_proxy` 走代理），或移除开关与误导文案。

### 2.8 可观测性与日志

- 现状：只有 stdlib `log.Printf`（`logf`）写 stderr；无请求日志（方法/路径/状态/耗时/请求 ID 只回填了响应头 `X-Request-Id` 未记录）、无结构化字段、无日志文件/轮转（`runtime/logs` 存在但由启动重定向？需确认）、无指标端点；`/api/admin/overview` 是业务聚合，`runtimeInfo()` 只给 `runtime.MemStats` 与 goroutine 数。很多错误是 `_ = a.execSQL(...)` / `_, _ =` 静默吞掉（如 `logActivity`、`refund*`、`agent_requests` 回写）。
- 影响：本地排障靠控制台；多用户/长跑后磁盘/队列/退款异常无审计轨迹。建议：`log/slog` JSON/text 可选，统一字段 `request_id/method/path/status/duration_ms/user_id/task_id`；请求日志中间件 + 慢请求阈值；把关键吞错点改为带上下文的 `logf`；提供 `/api/admin/diagnostics`（队列长度、最老 queued 年龄、DB 大小/WAL、worker inFlight、最近错误计数）与日志 tail（已有 adminLogs 业务审计，不等同运行日志）。

### 2.9 契约与测试

- Go：HEAD 14 个测试文件 / 85 个 `Test`（5,503 非空行），02:25 已增至 16 文件 / 103 测试。覆盖风格偏「安全/边界审计 + 纯函数/助手」：价格溢出、并发末管理员保护、取消 vs 成功退款竞态、模型目录提交/轮询路由、时长解析、缩略图回填、SQLite DSN/池、multipart 限额、路径穿越/CSP、Agent Key 过期与能力、更新校验。**没有** 基于 `httptest` 的 93 条路由级集成测试（鉴权矩阵、CRUD 生命周期、状态码/JSON 字段契约），也没有 `-race` 的 CI 执行；`go vet` 不在 workflow。
- 前端：0 测试；`typecheck` 存在但 CI 暂未跑——lead 已决定本轮加入 `go-release` test job；轻量前端测试（vitest）作为 P1 建议单独立项，本轮不做；无组件快照/E2E（团队用 ego 手动回归截图，`.tmp/qa/`）。
- 契约：`internal/backend/openapi.json` 仅描述 23 条 **Agent API** 路径（`/capabilities`、`/config`、`/channels`、`/projects` 等），不含 93 条内部 API 与前端；`frontend/src/types.ts` 手写维护。结果是后端字段改名/新枚举只能靠人工联调发现。建议：短期加路由级 smoke 测试（覆盖所有 93 条路径的未认证 401/403、管理员/普通用户/Agent scope 矩阵、核心 CRUD 流）；中期从 OpenAPI 生成 TS 类型或扩展 OpenAPI 到全部 `/api/*` 并在 CI 做「路由表 vs 文档/类型」差异检查。

### 2.10 多用户与规模

- 单进程 + SQLite WAL + 全内存去重 map + 1.2s ticker 的规模上限：本地 1–5 个并发用户、数十个项目、万级生成记录没有问题（索引覆盖良好）；瓶颈会先出现在：① 每次打开 Studio 页 2.5s 轮询 `/shots/{id}/generations` 与任务页轮询列表（每请求 5 条 COUNT 统计已合并为 1 条）；② 搜索 `LIKE '%q%'` 全表扫（有 ESCAPE，无 FTS）；③ 生成文件全量缓冲的内存峰值；④ 后台 1.2s tick 对三张任务表的轮询查询（可加 `(status, created_at)`/`(status, updated_at)` 部分索引，go-core 已计划 7 个索引）；⑤ `settings` 每次 `getSetting` 单查（小表，可加进程内缓存 + 写失效，但需处理多实例/外部修改）。
- 扩展到多用户/大库的路径：多用户模型已按 lead 决策**定稿为共享工作区**（不做 project ACL/多租户；若要对外开放到不可信网络，应改为反代 + 鉴权或届时重评 ACL）；长期再把任务执行/文件处理拆出独立进程（仍可 Go、仍单核心，不需要 Wails），SQLite 继续做单机真相源或迁 Postgres；当前不必预支复杂度。

---

## 3. Top-10 架构改进行动（按优先级）

| # | 优先级 | 行动 | 影响 | 成本 | 风险/注意 | 主责 |
|---|---|---|---|---|---|---|
| 1 | **P0** | **版本化迁移收口**：新增 `migrations []func(tx)` + `PRAGMA user_version`，`New()` 内一次性执行；把 `server.go:278`、`routes_media.go:112`（含被吞的 ALTER 错误）、`routes_admin.go:1635` 三处 DDL 全部并入；请求期不再 DDL；补「v1.0.0 旧库 → 当前」「新库 == 迁移库结构」测试 | 消除升级丢列/静默失败、启动顺序隐患；数据完整性 | 中（1–2 天） | 旧库列已存在需幂等；新增列后补索引；务必先用真实 `runtime/data` 副本验证 | go-security / go-core |
| 2 | **P0** | **媒体下载/转存流式化 + 原子写 + 上限**：`provDownloadRemote` 改 `io.Copy` 到 `storage/tmp` 临时文件并统计大小/可选 hash；`finalizeDownloaded/finalizeImage` 不再持有整段 `[]byte`；<br>`image.DecodeConfig` 先行 + 像素/边长上限（如 64MP / 16384 边长）再解码；**删除 SVG 分支**（`workers.go:1438`）；按 magic 校验实际格式，未知回退 png/jpg；并发下载信号量（如 2–3） | 峰值内存从「任务数 × 1GiB」降到常量缓冲；避免解压炸弹；修复 succeeded 但 404 坏记录 | 中（1–2 天） | 需保留 URL→本地路径/eslint 契约；取消时清理临时文件；缩略图解码失败要有兜底 | go-core |
| 3 | **P0** | **删除一致性与孤儿回收**：`routes_media.go:1428/2665/3358` 改为「事务删行 → 提交后 best-effort 删文件」；`handleCoreDeleteProject`（`routes_core.go:1091`）先收集该项目 generations/images 的 `local_*_path` 与 thumbs 再级联删行并清理；提供 `sweepOrphans`（对照 DB 引用与 `storage/{outputs,uploads,thumbs}`，带 dry-run）供启动/管理端手动触发 | 杜绝「记录在、文件没」与磁盘无限增长 | 中 | 正在运行的任务/并发上传的文件需按 mtime 宽限与白名单排除；symlink 安全复用 `mediaContainedPath` | go-core |
| 4 | **P1** | **写事务与额度原子性**：`withTx` 支持 `BEGIN IMMEDIATE`；扣费 `UPDATE users SET credits=credits-? WHERE id=? AND credits>=?` 并检查 RowsAffected（0 → 402）；写连接数与 busy 重试策略明确；补并发提交/取消/重试/退款 race 测试（`go test -race`） | 消除并发下 500 / 双重扣退可能；提升信任 | 低–中 | SQLite 单写者，事务内不做网络 IO；保持 `taskStateMu` 顺序 | go-security |
| 5 | **P0** | **共享工作区定稿 + 凭据基线**（lead 已定）：文档/设置/Agent capabilities 明示「登录成员共享项目/素材；仅管理员可删除；算力按操作者扣减」；统一 cancel/retry/save-asset 的 owner-only 校验（要么放开并写清算力归属，要么文案说明仅创建者）；**因局域网默认开启**：首次启动强制改密或随机初始密码写 `initial-admin.txt`，默认口令未改时拒绝开启 LAN；可选：首次访问非回环时管理端横幅告警 | 消除「谁都能改但只有创建者能取消/重试」的困惑；堵住默认口令被局域网扫描登录的 P0 风险 | 中 | 共享模型下不需要 ACL 测试，但要补「普通用户 → 删除 403 / 管理员 200」与默认口令强制改密测试；同步 README/docs 的监听描述 | lead / go-security |
| 6 | **P1** | **Worker/渠道健壮性**：渠道有活动任务时禁止删除或软删除；worker 允许用软删渠道完成轮询；`startRealGeneration` 在取消竞态下仍保存 `provider_task_id`（或记录 cancel-orphan 日志）；`provClient` 按 `proxy+timeout` 缓存 Transport；重试归属规则明确（本人 / 管理员代扣说明）；`agent_requests` 定期清理（如 7–30 天）+ 清理过期 pending（或管理端重置） | 减少「本地失败退款、远端继续计费」与连接泄漏；幂等表可控增长 | 中 | 软删需迁移 `channels.deleted_at` 或复用 enabled 标志；与 #1 迁移一起做 | go-core / go-security |
| 7 | **P1** | **CI 质量门**：按 lead 决定，本轮先在 `go-release` `test` job 加 `npm run typecheck`（保留 build）；随后增加 `on: pull_request/push`、`gofmt -l`、`go vet ./...`、`go test -race ./...`（前端 vitest 单列为 P1 建议、本轮不做）；构建后校验 dist 体积预算（如初始 gzip ≤ 170KB，总文本 gzip ≤ 450KB 起步，逐步收紧）；tag-only 发布/推送逻辑保持不变；按 job 收窄权限 | 阻止回归，尤其保护高并发改动的路由/前端 | 低（CI 几分钟） | `-race` 需 CGO（ubuntu runner 默认有 gcc）；Windows 专属测试保持 build tag/条件跳过；typecheck 先清现存类型错误再设门禁 | lead / go-core |
| 8 | **P1** | **契约单源 + 路由级测试**：先用 `httptest` 建 93 条路由的 auth 矩阵 smoke（未登录 401、普通用户对 admin 403、Agent scope 403、DELETE 禁用）与「创建项目→分集→镜头→提交 demo 生成→轮询成功→下载」端到端；随后把 OpenAPI 扩到全量或由路由测试生成契约，TS 类型由 schema 生成/校验 | 大文件（routes_*）持续重构时的安全网；前后端字段漂移提前暴露 | 中 | 测试用 `t.TempDir()` + `:memory:` 或临时 sqlite；不要依赖 8787/真实数据 | go-security / go-core / app-ui |
| 9 | **P1** | **前端载荷与可维护性**：`main.tsx` 按路由/组件 import CSS（admin.css 仅 AdminShell，reference-lightbox/studio/script-image 随页）；静态资源预压缩（构建期 `.gz/.br` 或启动时压缩缓存）+ `Content-Encoding` + `Vary` + ETag/304；拆分 `StudioPage` 为 hooks + 子组件（已有 `components/studio/` 起步）；后端 `App.json` 对 >1KB 响应可选 gzip；`/api/projects/{id}` 拆分 `scriptText`（避免每次 120KB 载荷） | 首屏 gzip 538KB→约 300KB 级（CSS 路由化后进一步下降）；可读性/可测性提升 | 中 | CSS 作用域迁移需逐路由视觉回归（ego/截图）；gzip 注意已 `Content-Encoding` 的响应不二次压缩；API 拆字段需前端同步 | app-ui / studio-ui / go-core |
| 10 | **P2** | **长期整洁化**：合并 JS 语义助手到单个 `jsonval` 文件、统一 HTTP 错误类型、`providers.go` 按 kind 拆分并抽出内部接口、`skills-data` 单一来源删除重复 1,175 行、PS1/SH 校验脚本合一、`version`/文档/CI 对齐、实现或移除自动更新调度器、删除死函数/死 CSS、为 `agent batch` 幂等改流式/落盘指纹 | 净减 ~1.8k–2.5k 行；降低新增协议/路由的边际成本 | 中–高（分批） | 每批独立 PR + 测试护栏（先做 #7/#8）；`providers.go` 拆文件无行为变化 | 全员 |

**另外两项明确不做**：① 不引入 Wails/WebView2 或第二套前端运行时；② 不在本轮为「多节点/云原生」重写任务系统——先把单机可靠性与测试补齐。

---

## 4. 代码瘦身：现实目标与度量

### 4.1 可执行瘦身清单（按「净减非空行」估算）

| 项 | 动作 | 预估净减 | 风险 |
|---|---|---:|---|
| S1 | `skills-data` 单一来源：删 `webdist/skills-data`（10 文件），`assets.go` 直接 `//go:embed all:frontend/skills-data`，改 `SkillsFS()`、`build-go-frontend.mjs` 同步段、Dockerfile 拷贝段、workflow embed 断言 | **−1,175** | 低（embed 路径断言需同步改；CI 可验证文件数/内容） |
| S2 | JS 语义助手统一（四套 → 一套 `jsonval`），保留等价性表驱动测试 | −250 ~ −350 | 中（JS 语义边界：null/NaN/数组/对象 stringify） |
| S3 | HTTP 错误族统一 + 写错误助手 | −60 ~ −100 | 低 |
| S4 | 删死函数（`ensureImageModels`、`mediaNullID` 等；工作树已清 4 个） | −67（HEAD 口径 −105） | 极低 |
| S5 | 运行时校验脚本 PS1/SH 合一（薄壳 + Go/Node 核心） | −350 ~ −450 | 中（Windows/Linux 验收行为需逐项对照） |
| S6 | CSS 清理：真正未用的 20–30 条规则 + 路由化后的重复覆盖；删除被替换的旧样式 | −150 ~ −300 | 中（需截图回归） |
| S7 | 合并 `wkLaunch*`/重试样板/共享 `mediaCreateTask` 公共段 | −120 ~ −200 | 中（行为测试） |
| S8 | `frontend/scripts/art.js`（287 行）等一次性生成工具如需保留则不动；不属于运行时 | 0 | — |
| **合计** | | **≈ −2,170 ~ −2,640**（保守可交付 −1.5k ~ −2.0k） | |

> 瘦身≠压缩：不能用删注释/合并行/超长单行等「行数化妆术」。验收同时看可读函数数、≥100 行函数数（目标从 46 降到 ≤40）与测试覆盖上升。

### 4.2 替代「删掉一半」的验收 KPI（可量化）

| 维度 | 起点（基线/实测） | 本轮目标 | 度量方式 |
|---|---:|---:|---|
| 唯一文本非空行 | 41,215 | ≤ 39,700（去重 + 清理落地后） | `git ls-files` 计数脚本（`.tmp/architect/loc-head.csv` 口径） |
| 生产代码非空行（Go 生产 + TS/TSX + CSS） | 31,614 | ≤ 30,300 | 同上，排除测试/技能/文档 |
| Go 生产 ≥100 行函数 | 44（02:25：46） | ≤ 40 | `goast.go` AST 统计 |
| 重复助手簇 | 45 函数 / 591 行 | 单套，≤ 300 行 | 代码审阅 |
| 死函数 | 6 / 105 行 | 0 | 单引用扫描 + `golangci-lint unused`（可选） |
| 初始首屏 gzip | 151 KB | ≤ 130 KB（CSS 路由化后）；总文本 gzip ≤ 391KB（开启压缩后实际传输） | 构建体积报告 / perf-bench 复测 |
| Go 测试函数 | 85 | ≥ 103（02:25 已达）并新增 ≥ 10 条 HTTP/路由级 | `go test ./... -list '^Test'` |
| 前端测试 | 0 | ≥ 1 个 runner + 关键 helpers/hooks 单测（如 ≥20 例） | `vitest` |
| CI 质量门 | 仅 tag：build + go test | PR 触发：typecheck + gofmt + vet + test -race + 前端测试 + 体积预算 | workflow 检查 |

---

## 5. 边界用例与逻辑风险登记（按严重度）

> 行号 = 基线 HEAD；「工作树」列是 02:25 快照，团队仍在修改，收尾时需复核。  
> 级别：P0 发布前必须；P1 本轮应修或有明确书面决策；P2 计划内治理。

| ID | 级别 | 问题与证据（基线） | 后果 | 处理 / 状态（02:25） |
|---|---|---|---|---|
| R1 | P0 | 迁移分散三处：`server.go:278-323`、`routes_media.go:112-130`（`ALTER ... expired_at` 错误被吞）、`routes_admin.go:1635-1660`；无版本号；新库与旧库列约束不一致 | 升级路径静默失败/新老库行为分叉，启动后请求期 DDL 并发风险 | 尚未统一；#1。工作树 server.go 有 4 行小改，未收口 |
| R2 | P0 | `providers.go:1408` `io.ReadAll(LimitReader(body, 1GiB+1))`；`workers.go:870-942` 整段 `[]byte` + 非原子 `os.WriteFile`；`workers.go:1460-1466` `image.Decode` 无像素上限 | 大视频/多图/解压炸弹使堆暴涨或 OOM；半写文件被当成功产物 | **部分修复**（02:35：原子写✓、类型校验✓、缩略图/上传尺寸✓；**流式下载与 finalizeImage 解码像素上限仍未做**，providers.go:1509-1536 仍整段读） |
| R3 | P1 | `workers.go:1438-1449` 接受远程 `Content-Type` 含 `svg` → 写 `.svg` 并置 succeeded；`http.go:54-60` 对 `/media/*.svg` 返回 404 | 任务显示成功但成片/图片 URL 404；SVG 活跃内容虽被拦但属无效状态 | **已修**（02:35 workers.go:1477 拒绝 svg/html/xml，未知格式回落；建议再补 magic 校验） |
| R4 | P1 | 先删文件后删 DB：`routes_media.go:1428-1433`（视频）、`2665-2670`（图片）、`3358-3366`（素材）；`routes_core.go:1091-1117` 删项目只删行 | DB 删除失败 → 记录指向不存在的文件；删项目 → 成片/缩略图永久孤儿占盘 | **部分修复**（02:35：视频/图片/素材删除已改为先删行后清文件）；**删项目孤儿媒体仍未处理**；#3 |
| R5 | P1 | **共享工作区是 lead 02:14 定稿的预期模型**：`routes_core.go:992/1009`（读/改项目仅需登录）、`routes_media.go:3221`（改素材仅需登录，系统素材另判）、创建生成可挂任意 shot/project 均为有意共享；仅删除 admin-only。但 `routes_media.go:1259`（取消）、`1304`（重试）、`2431`（存资产）仍按 owner 校验，与模型不一致 | 同一团队成员却只有创建者能取消/重试/存资产，行为不可预期；管理员代重试还会计入管理员算力并改变归属 | 决策已定（不引入 ACL）；需统一三处校验或文档/UI 明确“仅创建者可取消/重试/存资产”；#5 |
| R6 | P1 | 扣费事务读后写默认 DEFERRED：`routes_media.go:1159-1174`（创建）、`1353-1368`（重试）；`withTx` 无 IMMEDIATE；UPDATE 无 `credits >= ?` | 并发提交/重试可能 `SQLITE_BUSY` → 500；极端下需靠条件更新兜底防超扣 | 未确认修复（routes_media 正在被编辑）；#4 |
| R7 | P1 | `adminDeleteChannel`（routes_admin.go，基线 ~1103-1132）直接 DELETE，不检查活动任务；tasks 的 `channel_id` 外键 SET NULL | 在途任务下个 tick 失败+退款，但远端任务继续生成/计费；`provider_task_id` 丢失无法回收 | **已修（拒绝路径）**：02:35 删除前统计活动任务 >0 即拒绝；软删/允许轮询未做（拒绝已消除孤儿） |
| R8 | **P0** | 默认管理员 `admin@zjccc` / `zjccc`（`seed.go:287-294`），写在 `runtime/data/initial-admin.txt`；可被 `APP_ADMIN_PASSWORD` 覆盖但非强制。**叠加新需求「局域网默认开启」**（工作树 `seed.go:385 lan_enabled=true`、`http.go:346-351 initialListenHost` 默认 `0.0.0.0`） | 全新安装首次启动即对局域网开放，且默认口令可被直接登录；这是从「本地弱口令」升级为可远程利用的入口 | **未修**；#5（P0）：首次启动强制改密/随机初始密码；未改默认口令时拒绝启用 LAN；同步文档 |
| R9 | P1 | Worker 提交-取消竞态：`workers.go:743-790` 提交成功后 `wkPatchGeneration` 若遇已 cancel 返回原行且不落 `provider_task_id`；重启 sweeper（`workers.go:232-246`）重排「submitting 且无 task id」 | 远端孤儿任务/重复提交与重复计费；本地无记录可查询 | 未修；#6（先落 task id 或记录 orphan；利用 provider 幂等键） |
| R10 | P1 | `agent.go:293-321, 385-395`：`agent_requests` 记录无 TTL/清理；5xx 现在保留 pending（防重复扣费），但进程崩溃/pending 永久 → 同 key 永远 409；batch 幂等把 300MB 读入内存（`agent.go:264-276`）；`response_json` 长期增长 | 幂等表无限增长；某 key 永久不可用需清库；大上传内存尖峰 | 部分修复：5xx/UseNumber/作用域去重 + 已完成记录按 created_at 清理（agent.go:433）已在工作树；pending 崩溃遗留与 batch 300MB 内存未做 |
| R11 | P2 | 自动更新开关无实现：`extras.go:68-79` 只读写设置，无调度器；`AdminMisc.tsx:496-499` 文案称「按下方间隔查询」；`auto_restart_after_update` 仅存偏好 | 用户以为已开自动检查/下载，实际从不发生 | 未修；实现 ticker 或移除开关/改文案 |
| R12 | P2 | `providers.go:175-191` 每次调用新建 Transport；idle conn 不回收、每轮 poll 重新握手；`Proxy: nil` 忽略 `HTTP_PROXY`（只认渠道/设置/OUTBOUND_PROXY，文档已写） | 轮询延迟/连接与 FD 抖动；对期望系统代理的用户意外直连 | 未修；#6 |
| R13 | P2 | `internal/backend/openapi.json` 仅 23 条 Agent 路径；`frontend/src/types.ts` 手写；`api<T>()` 纯断言；无契约差异检查 | 后端字段/枚举改动前端到运行期才发现；Agent 文档与实现也可能漂移 | 未修；#8 |
| R14 | P2 | CI 仅 tag/手动触发；`test` job 无 `go vet`、`-race`、前端测试；顶层 `permissions: contents: write`。`npm run typecheck` 已由 lead 决定本轮补入 `go-release` test job（截至 02:25 快照 workflow 尚未改） | 破坏性改动可直接进 tag 流程；前端类型错误只能等构建（vite build 不跑 tsc） | 部分决策：本轮加 typecheck；PR 触发/vet/race/vitest 留 #7 |
| R15 | P2 | 版本/文档漂移：`frontend/package.json:3` = `2.0.9`（lead 负责改 `1.0.1`）；`go-release.yml:122/238` 与 `Dockerfile:18/33` 的 `1.0.1` 回退值为当前有意保留；`docs/go-runtime.md:335` 写 Docker amd64+arm64，实际 `go-release.yml:272` 仅 `linux/amd64`；`README.md:281`、`docs/go-runtime.md:278/283` 仍写「默认只监听回环 / 局域网默认关闭」与新默认 `lan_enabled=true` 矛盾 | 发布审计/用户预期混乱；文档承诺未兑现 | package.json 已改 `1.0.1`（工作树已确认✓）；文档 Docker/监听措辞仍待 lead/app-ui 修改 |
| R16 | P2 | 前端单体：`StudioPage.tsx:211` 单组件数百行、37 个 useState；`main.tsx:4-9` 全量 6 个全局 CSS；~123 处 any；0 测试 | 自动保存/轮询/选择器耦合，回归靠手测；首屏下载全部 CSS | 工作树已拆 `components/studio/`、`useAdminDelete`、`AdminOverview.tsx`；http.go 已加 gzip 响应压缩（02:35）；CSS 路由化与前端测试未做 |
| R17 | P2 | 死代码/重复：见 §1.5–1.6；`mediaEnsureSchema` 内建表 DDL 在建路由时执行；`headerWritten(w)` 恒 false（`http.go:188`），panic 发生在已写响应后会二次 `fail(500)`（日志会报 superfluous WriteHeader）；`http.Server` 仅设 `ReadHeaderTimeout`（无 Read/Write/Idle 超时，`http.go:326`） | 维护噪声、慢客户端占连接（本地低风险） | 部分清理（死函数 6→2、gzip 压缩已加、删除先删行后清文件）；迁移/超时 `ReadTimeout` 等其余未动 |
| R18 | P2 | 边界细节：`providers.go:259-263` 按字节截 260（切中文）；`extras.go:245-250` 更新已下载文件整读校验；`handleMediaGenerationRetry` 管理员重试扣管理员额度并归属管理员（R19 已在 §2.3 说明）；`adminTestChannelRoute` 同步测试最长可阻塞至渠道超时 | 偶发乱码/内存浪费/职责混淆/请求悬挂 | 未修；小步修复 |
| R19 | P2 | 生成/图片/技能 `expiredAt` 只有字段与展示映射，未发现保留期物理清理 worker（活动日志保留是另一套） | 数据与磁盘只增不减 | 未修；纳入统一生命周期/GC |
| R20 | P3 | 性能小项：`mediaListGenerations` 无搜索索引（LIKE 全表）；`/api/projects/{id}` 总带完整 `scriptText`（实测 120KB/次）；`getSetting` 每次读库；`adminOverview` CTE 全表聚合 | 数据量大后管理页/项目页变慢 | go-core 已合并 `mediaGenerationStats` 单 SQL、计划 7 索引；其余列入 #9/#10 |
| R21 | **P0** | **局域网默认开启的安全与文档连带**：工作树 `seed.go:385`（默认 `lan_enabled=true`）、`http.go:346-351 initialListenHost`（除显式 `"false"` 外绑定 `0.0.0.0`）；`README.md:281`、`docs/go-runtime.md:278/283` 未同步（仍称默认回环/关闭）；HTTP 服务仅 `ReadHeaderTimeout`（`http.go:326`），无 `ReadTimeout/WriteTimeout/IdleTimeout`，暴露到局域网后慢连接占用风险上升；登录限流 20 次/分/IP 在 NAT 局域网内共享出口时可能误伤 | 新装实例暴露面扩大到整个局域网；用户被文档误导以为仅本机；慢客户端/暴力尝试成本降低 | 需求已定；本轮至少完成：强制改密/随机初始密码（R8）、文档同步、Server 超时补齐（`ReadTimeout`/`IdleTimeout` 分档）；#5 |
| R22 | P2 | 更新代理（新功能）复核通过：`adminNormalizeUpdateProxy`（仅 http/https/socks5/socks5h、host/端口校验、仅管理员可写）、`updateProxyURL` 回退顺序、`updater.NewProxyTransport/NewHTTPClient` 同时用于 check 与 download；测试 `TestAdminUpdateProxySettingValidationAndPersistence` 覆盖 | 无阻断问题；仅提示 `update_proxy` 凭据可能含 `user:pass@`，设置读取接口/日志中不要回显完整值 | 已落地；建议回显时掩码，且 CLI `check-update` 是否读取 DB 设置需按文档口径确认 |

---

## 6. 本次 polish pass 对比：已变更 vs 仍待完成

**基线到 02:35 工作树可见变化（未提交、仍在进行）：** `git diff --shortstat` 已增至 51 文件、+3,627/−1,711（58 条目，含未跟踪的新文件 `components/studio/`、`useAdminDelete.ts`、`AdminOverview.tsx`、`admin_delete_test.go`、`go_security_edge_test.go` 等）。02:25 分类净变化：Go 生产 +589 非空行（增长来自安全/事务/缩略图快路径/流式化实现与测试）、Go 测试 +60（文件 14→16、测试函数 85→103）、前端 TS/TSX +407、CSS +5。注意：**行数仍在变**；「净减」目标主要靠尚未合并的 S1/S2/S5/S6。

已落到工作树的实质修复（抽查 diff 确认）：
- `security.go`：`pwv` 密码版本声明（改密/重置后旧 token 失效）、`master.key` 长度校验与 `chmod 0600`、GCM nonce/tag 长度校验、`keyHint` 极短 key 掩码修正、清除 Cookie 的 `Secure` 一致性。
- `routes_admin.go` / `routes_core.go`：默认渠道/LLM 渠道切换与设置更新迁入事务+锁（`adminSetDefaultChannelLocked`、`adminSyncDefaultLlmChannelLocked`、`adminInitRetentionTx` 等）；移除 `adminFieldOr`；`coreStructureMu` 临界区修正（编辑视图）。
- `agent.go`：5xx 保留 pending 防重复扣费、4xx 释放；指纹解析改 `UseNumber` + 尾随数据拒绝；作用域数组去重；`strconvItoa` 改 `strconv.Itoa`；移除死函数 `withAuthInfo`。
- `routes_media.go` / `providers.go`：缩略图/滤镜按图像类型直读 + 尺寸/像素校验 + 上传图片嗅探（`mediaInspectUploadedImage`）；`mediaGenerationStats` 合并单条聚合；Muse 视频 v2 提交路由；Agent extra 字段。
- `extras.go` / `updater.go` / `routes_admin.go`：**更新代理**（`updateProxy` → `update_proxy`；`adminNormalizeUpdateProxy` 校验；`updateProxyURL` 回退 `outbound_proxy` → `MUGUANG_UPDATE_PROXY`；`updater.ParseProxyURL/NewProxyTransport/NewHTTPClient`；检查与下载均走该代理；新增设置校验/持久化测试）。
- `seed.go` / `http.go`：**局域网访问默认开启**（新库 `lan_enabled=true`；`initialListenHost` 默认 `0.0.0.0`）；删 `ensureImageModels`（死代码）。
- `updater.go` + 测试、`admin_delete_test.go`、`go_security_edge_test.go`：新增失败关闭/删除/安全边界用例。
- `workers.go` / `routes_media.go` / `routes_admin.go`（02:35 追加核对）：`wkWriteFileAtomic` 原子落盘；finalizeImage 拒绝 svg/html/xml；视频/图片/素材删除改为先删 DB 行再清文件；`adminDeleteChannel` 增加活动任务守卫；`http.go` 增加 gzip 响应压缩；`agent.go:433` 增加已完成 `agent_requests` 清理。
- 前端：错误处理/删除确认收敛（`useAdminDelete`、`api.ts`、`utils.ts`）、`StudioPage` 拆出 `components/studio/`、`AdminOverview` 独立文件、任务页/项目页整理；`frontend/package.json` 版本已改 `1.0.1`。

仍未闭环（截至 02:35 快照，以最终集成复核为准）：R1 迁移收口、R2 流式下载与 image 解码像素上限（原子写/类型校验已修）、R4 删项目孤儿媒体、R5 共享工作区三处 owner 校验统一、R6 扣费 `BEGIN IMMEDIATE`/条件更新复核、R9 提交-取消竞态、**R8 默认口令 + R21 LAN 默认开启的强制改密/Server 超时/文档同步（P0）**、R10 pending 遗留与 batch 300MB 内存、R11 自动更新调度、R12 Transport 缓存、R14 CI（typecheck 已决策待落盘）、R15 文档 Docker/监听措辞、R16 CSS 路由化与前端测试（P1 建议）、S1 skills 去重等。

**收尾快照（02:42，`git diff --shortstat`）：** 52 文件、+3,795/−1,767；加上未跟踪的新代码文件（`components/studio/refMedia.tsx`、`useAdminDelete.ts`、`AdminOverview.tsx`、`admin_delete_test.go`、`edge_qa_test.go`、`go_core_edge_test.go`、`go_security_edge_test.go`）后，非空行相对 HEAD：**Go 生产 +978（20,457→21,435）、Go 测试 +3,276（5,503→8,779；18 个测试文件、120 个 `Test`）、前端 TS/TSX +1,006（8,370→9,376）、CSS −23（2,787→2,764）**。即：本轮目前是**以约 +5.2k 非空行的测试/健壮性/功能增量换取质量提升**，净瘦身项（S1/S2/S5/S6）尚未合并——若最终验收要求「净减」，需要在收尾前落地 §4.1 的 S1（−1,175，最大单项）、S5（−~400）与 S2（−~300），并接受本轮「新增测试/加固」带来的合理增长。

---

## 7. 测试 / 发布 / 验收建议（可直接照做）

1. **质量门（本轮先补 `typecheck`，PR 流水线随后）**
   - 本轮（lead 决定）：在 `go-release.yml` 的 `test` job 中构建前端前执行 `npm ci && npm run typecheck`（保留既有 `npm run build`）；发布 job 保持 tag-only。
   - 随后新增 PR/push CI：`npm run test`（vitest，P1 建议）与构建体积报告；后端 `gofmt -l cmd internal`、`go vet ./...`、`go test -race ./...`（ubuntu，CGO 开；Windows 专属用 build tag/条件跳过）；给 `test`/`build` 收紧 `permissions: contents: read`。
   - 契约（P1/P2 路线图）：路由级测试输出的路由清单与期望 93 条/未来全量 `openapi.json` 对比，新增/删除路由必须同步。
2. **HTTP 路由测试最小集（本仓库最高收益的测试投资）**
   - 鉴权矩阵：对 93 条路由 × {未登录, 普通用户, 管理员} 断言 401/403/2xx；**按共享工作区定稿**：普通用户可读写项目/素材/生成，所有 DELETE 必须 403、管理员 204/200；Agent 端点按 scope（read/write/generate/缺失）断言；若三处 owner-only 校验统一放开/保留，同步更新对应断言。
   - 业务冒烟：登录 → 创建项目/分集/镜头 → 提交 demo 视频/图片 → 等待 worker 完成（demo 约 <1s，可注入更快等待）→ 断言产物路径与 `/media` 200 → 删除（断言 403 非管理员、200 管理员）。
   - 幂等/并发：同 `Idempotency-Key` 并发两请求只有一个任务；不同 body 同 key → 409；5xx 后同 key 返回 409（不重复扣费）；扣费并发 10 请求不超扣。
   - 升级 fixture：从带旧 schema 的 sqlite 文件启动 `New()`，断言迁移后列/索引/数据完整且二次启动幂等。
   - 新需求：新库首次 `Run` 监听 `0.0.0.0`（`lan_enabled=true`），显式写入 `lan_enabled=false` 时回 `127.0.0.1`；未启用时非回环请求 403；默认口令用户首次登录的强制改密路径；`updateProxy` 校验/持久化/检查与下载走代理（已有 `TestAdminUpdateProxySettingValidationAndPersistence`）。
3. **前端轻量测试**：引入 `vitest`（+ `@testing-library/react` 可选）；先测 `api.ts` 错误归一化/401 事件、`polling.ts` 单飞/暂停/取消、`utils.ts` 格式化、`useRequestSeq` 乱序保护；`StudioPage` 拆出的 hooks 各 2–3 例（自动保存防抖与串行、版本过期不覆盖）。
4. **性能预算（perf-bench 复测脚本沿用）**：缩略图端到端（20MB PNG 上传 p50 ≤ 350ms，缩放段 ≤ 25ms/图）；`/api/assets` 等列表 p95 ≤ 30ms（1k 资产）；首屏 gzip ≤ 130KB（CSS 路由化 + 压缩后传输 ≤ 151KB）；进程 RSS 空载 ≤ 渲染基线 + 少量；500MB 成片转存时 RSS 增量 ≤ 32MB（验证流式化）。
5. **发布清单（1.0.1 不变）**：`/api/health` 报 `1.0.1`；六平台二进制 + SHA256SUMS；真实旧库副本升级演练；`verify-go-runtime.ps1/.sh` 通过；`frontend/package.json` 版本已改 `1.0.1`；`README.md`/`docs/go-runtime.md` 的 Docker 镜像措辞为 `linux/amd64` 且局域网默认开启/默认口令风险说明与实现一致；`updateProxy` 设置项在后台帮助/README 有说明（含回退 `outbound_proxy`）。

---

## 附录 A：方法与产物（均在 `.tmp/architect/`，不改生产源码）

- 行数统计：按 `git ls-files` 的 HEAD 内容逐文件计数（总行/非空行），分类汇总 → `loc-head.csv`、`loc-summary-head.csv`；起始工作树逐文件表 `loc-files.csv`。
- Go 函数级：自写 AST 工具 `.tmp/architect/goast.go`（Go 1.26.6，`parser`/`token`）统计 745（当前 789）个函数的行跨度与语句数 → `functions.csv` / `functions-current.csv`；单引用死函数扫描 → `single-ref-funcs.csv`。
- 路由鉴权：解析基础路由文件 `mux.HandleFunc` 的 93 条注册 → `routes.txt`；按 handler 函数体匹配鉴权助手 → `route-auth.csv`，另人工核对了 delete/admin-only 与 Agent scope 映射。
- 外部证据：perf-bench `.tmp/perf/report.md`（API/SQLite/缩略图/包体实测与原型数据）；工作树 diff（`git diff`）用于核对队友已落地修复。
- 局限：未运行生产构建/测试套件（并发改动中，避免与 QA/perf 的构建互相干扰）；所有性能数字引用 perf 实测或本机 gzip 计算；团队工作树仍在变动，收尾时应以最终 `git diff` 重新核对 §5 状态与净瘦身行数。
