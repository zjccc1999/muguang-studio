# 幕光 Studio（Go 版）

[![Go 1.26](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Release go-v1.0.0](https://img.shields.io/badge/release-go--v1.0.0-2ea44f)](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v1.0.0)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux%20%7C%20macOS-0078D4)](#下载与运行)
[![Container](https://img.shields.io/badge/ghcr.io-muguang--studio-2496ED?logo=docker&logoColor=white)](#docker)

> 本地 AI 短剧工作台：一个 Go 单二进制内嵌 React 前端与完整后端，SQLite 保存项目数据，模型渠道自带。

从剧本、分集、分镜和素材，到图片、视频生成与技能创作，再到底层任务队列、管理后台和 Agent API，都在一个本地进程里完成。模型调用使用你自己配置的外部渠道，项目、媒体与密钥留在本机。

## 目录

- [功能亮点](#功能亮点)
- [下载与运行](#下载与运行)
- [Docker](#docker)
- [管理后台与更新](#管理后台与更新)
- [配置与环境变量](#配置与环境变量)
- [安全与数据](#安全与数据)
- [开发与测试](#开发与测试)
- [文档](#文档)

## 功能亮点

| 模块 | 能力 |
| --- | --- |
| 项目与剧本 | 管理项目、分集与镜头；在线编辑或上传剧本；账号使用 4–8 位短数字用户 ID。 |
| 分镜与素材 | 维护角色、场景、道具等素材，支持单文件与批量上传，镜头可复制编排。 |
| 视频与图片 | 使用自配渠道创建视频、图片任务，查看进度与日志，取消、重试，图片结果可另存为素材。 |
| LLM 与技能 | 配置 LLM 渠道与模型，运行内置技能（短剧资产设计、角色服装设计、Flova 情绪分镜），后台可编辑技能与输入项。 |
| 渠道与管理后台 | 管理视频/图片渠道、LLM 渠道、用户、提示词模板、技能、日志、保存期限、局域网访问与用量。 |
| Agent API | 用带 `read` / `write` / `generate` 权限的 Key 接入 `/api/agent/v1`；生成任务与批量上传支持 `Idempotency-Key` 幂等。 |
| 运行与更新 | CLI 启停、状态与健康检查；联网检查 Go Release 并下载更新包；系统设置显示配置目录与 Go 运行时内存采样。 |

## 下载与运行

### 下载

从 GitHub Release [go-v1.0.0](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v1.0.0) 下载对应平台的单个二进制，并附有 `SHA256SUMS.txt` 供校验：

| 平台 | 架构 | 资产 |
| --- | --- | --- |
| Windows | amd64 | `muguang-go-windows-amd64.exe` |
| Windows | arm64 | `muguang-go-windows-arm64.exe` |
| Linux | amd64 | `muguang-go-linux-amd64` |
| Linux | arm64 | `muguang-go-linux-arm64` |
| macOS | amd64 | `muguang-go-darwin-amd64` |
| macOS | arm64 | `muguang-go-darwin-arm64` |

Linux / macOS 首次运行前执行 `chmod +x`。下文以 `muguang` 指代下载后的二进制。

### 启动与停止

```sh
muguang start --root <dir> --port 8787
```

- 启动后访问默认地址 `http://127.0.0.1:8787`；`start` 在前台运行，`Ctrl+C` 或 `SIGTERM` 优雅退出。加 `--no-browser`（或设置 `MUGUANG_NO_BROWSER=1`）可禁止自动打开浏览器。
- 根目录优先级：`--root <dir>` > `MUGUANG_ROOT` > 可执行文件所在目录。端口被占用时，会从首选值向后寻找最多 50 个可绑定端口，实际端口见 `status` 或 `runtime/run/server.port`。
- 首次初始化管理员为 `admin@zjccc` / `zjccc`，可由 `APP_ADMIN_EMAIL` 与 `APP_ADMIN_PASSWORD` 覆盖。未用环境变量覆盖密码时，首启凭据写入 `<数据目录>/initial-admin.txt`（默认 `<root>/runtime/data/initial-admin.txt`）；登录后请修改密码并清理该文件。
- 数据位于 `<root>/runtime/data`（SQLite、`master.key`、更新暂存等），媒体位于 `<root>/runtime/storage`，日志位于 `<root>/runtime/logs/server.log`。

```sh
muguang status --root <dir> --json
muguang stop --root <dir>
muguang version
muguang check-update --json
```

`status --json` 输出运行与健康状态，仅健康时退出码为 0。`check-update` 只检查稳定 `go-vX.Y.Z` 发行并匹配当前平台资产，不下载、不替换文件。

### Docker

```sh
docker compose up -d --build
```

或直接拉取镜像运行：

```sh
docker run -p 8787:8787 -v muguang-data:/data ghcr.io/zjccc1999/muguang-studio:go-v1.0.0
```

也可以使用 `ghcr.io/zjccc1999/muguang-studio:latest`。仓库根目录的 [Dockerfile](Dockerfile) 与 [compose.yaml](compose.yaml) 使用同一镜像定义和持久卷 `/data`：数据与媒体保存在卷内的 `/data/data` 与 `/data/storage`，容器映射 `8787:8787`。升级时保留卷，拉取新镜像并重建容器即可。

## 管理后台与更新

管理员登录后，可在后台看到以下运行与费用信息：

- **配置目录与内存占用**：“系统设置”显示当前配置目录（默认 `<root>/runtime/data`），可调用本机文件管理器打开。内存数据在请求时从 Go 运行时 `runtime.MemStats` 采样：总占用 `memoryUsageMB`（`Sys`）、堆占用 `memoryHeapMB`（`HeapInuse`）、已分配 `memoryAllocMB`（`Alloc`），并附带协程数、Go 版本、CPU 数、OS/架构与 PID。刷新即重新采样，是瞬时运行统计，不是性能基准。
- **版本与更新**：显示当前版本、最新 Go Release、发行说明、匹配资产，并提供“立即检查更新”“下载更新”。更新渠道支持稳定版与尝鲜版；更新内容显示、更新按钮开关、检查间隔（30 分钟 / 1 小时 / 6 小时 / 24 小时）、自动检查、自动下载与自动重启均可保存。当前自动检查、自动下载与自动重启只保存偏好，不运行后台定时任务；实际检查与下载由后台按钮或 CLI 触发。下载只写入 `<数据目录>/updates/`，按 Release 提供的摘要校验 SHA-256，**不会替换正在运行的程序**；升级前请先 `stop` 再手动替换二进制，Docker 部署则拉取新镜像重建容器。
- **每集消耗**：在短剧项目列表点击“每集消耗”，数据来自 `GET /api/projects/{id}/costs`。按分集列出视频生成任务数、成功/失败/进行中/取消数、扣除算力、已退回算力、净消耗（算力与人民币），并汇总项目合计及可选的供应商实际成本。净消耗只统计视频生成任务的实际扣费，已退回部分不计入；`100 算力 = ¥1`，图片任务与尚未结算的估算费用不混入净消耗。

## 配置与环境变量

后端启动时会加载 `<root>/.env`（已存在的环境变量优先）；`APP_HOST`、`APP_DATA_HOME`、`DATA_DIR`、`STORAGE_DIR` 等启动期选项建议直接放在进程环境中。不要将真实密钥写入命令行参数、源码或仓库。

| 变量 | 说明 |
| --- | --- |
| `APP_HOST` | 监听地址，`muguang start` 默认 `127.0.0.1`，其次回退 `HOST`。容器内设为 `0.0.0.0`；桌面端可保持回环，由后台“允许局域网访问”切换。 |
| `APP_PORT` | 首选端口回退；优先级为 `--port` > `MUGUANG_PORT` > `APP_PORT` > `.env` 中的 `APP_PORT` > `8787`。 |
| `APP_DATA_HOME` | 数据根目录；设置后数据与媒体默认位于 `<APP_DATA_HOME>/data`、`<APP_DATA_HOME>/storage`。未设置时使用 `<root>/runtime/data` 与 `<root>/runtime/storage`。 |
| `DATA_DIR` / `STORAGE_DIR` | 分别覆盖数据目录（SQLite、`master.key`、`updates`）与媒体目录，优先于由 `APP_DATA_HOME` 推导的路径。 |
| `APP_SECRET` | 渠道密钥加密的主密钥材料（至少 16 字符）；未设置或过短时回退到 `<数据目录>/master.key`。 |
| `APP_ADMIN_EMAIL` / `APP_ADMIN_PASSWORD` | 首次初始化管理员的邮箱与密码（默认 `admin@zjccc` / `zjccc`），仅在首次建库时生效。 |
| `OUTBOUND_PROXY` | 模型请求的默认 HTTP/HTTPS 代理。优先级：渠道代理 > 后台出站代理设置 > 该变量。 |
| `TRUST_PROXY` | 非空时信任 `X-Forwarded-For` 首个地址作为客户端 IP；仅在可信反向代理之后开启。 |
| `PUBLIC_BASE_URL` | 对外访问基址，参与 Cookie 会话的同源写请求校验；反向代理或自定义域名时设置。 |
| `MUGUANG_GITHUB_TOKEN` | 检查和下载 GitHub Release 的可选读取令牌；依次回退 `GITHUB_TOKEN`、`GH_TOKEN`、`gh auth`、`git credential`，不会打印到日志。 |
| `MUGUANG_ROOT` / `MUGUANG_NO_BROWSER` | `--root` 的默认值 / 设为 `1` 时禁止自动打开浏览器。 |

`MUGUANG_UPDATE_REPO`、`MUGUANG_GITHUB_API` 可覆盖更新仓库与 GitHub API 基址；完整变量、端口与路径优先级见 [Go 运行时与使用指南](docs/go-runtime.md)。

## 安全与数据

- **本地数据**：SQLite（WAL 模式）与媒体文件保存在本机。停止服务后同时备份数据目录、媒体目录与 `<数据目录>/master.key`（或你的 `APP_SECRET`）；丢失密钥后已保存的渠道 API Key 无法解密。Docker 部署备份持久卷 `/data`。
- **凭据保护**：渠道 API Key 以 AES-256-GCM 在本机加密存储，只显示掩码提示；登录密码用 scrypt 加盐哈希，会话 Cookie 为 `HttpOnly`、`SameSite=Lax`。Agent API Key 只以 SHA-256 哈希入库，明文仅在创建时返回一次。
- **Agent API 权限**：`read` 用于读取能力、项目、素材和任务；`write` 用于修改项目、剧本、分镜与素材（含批量上传）；`generate` 用于提交视频/图片/技能生成及取消、重试。生成类请求必须携带 8–128 字符的 `Idempotency-Key`；不开放删除操作；每个 Key 限流 180 次/分钟。
- **CORS / CSRF**：服务不放开跨域资源共享；带登录 Cookie 的写请求若携带 `Origin`，只接受同源或 `PUBLIC_BASE_URL` / 后台 `publicBaseUrl` 声明的来源，否则返回 403。Bearer 方式的 Agent API 不走该 Cookie 规则。服务默认只监听回环地址，管理后台可开启局域网访问；应用不会修改系统防火墙或路由器映射。
- **敏感文件**：`.env`、`runtime/`、`data/`、`storage/`、日志、数据库、`master.key`、`initial-admin.txt` 不要提交到 Git 或放入发布包。

## 开发与测试

需要 Go 1.26（见 [go.mod](go.mod)）；SQLite 驱动为纯 Go，可用 `CGO_ENABLED=0` 构建。

```sh
go test ./...
go vet ./...
sh scripts/verify-go-runtime.sh
```

Windows PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/verify-go-runtime.ps1
```

验收脚本默认离线、仅使用临时目录，检查格式、测试、本机构建、状态 JSON 与六目标交叉编译；设置 `MUGUANG_VERIFY_ONLINE=1` 可额外执行联网更新检查。

完整带界面的构建由仓库根 [scripts/build-go-frontend.mjs](scripts/build-go-frontend.mjs) 在开发环境生成 `webdist/dist`，再执行 `CGO_ENABLED=0 go build -trimpath -o muguang ./cmd/muguang`。`webdist/dist` 不入库；仅执行 `go build` 可编译后端，但在缺少 `webdist/dist/index.html` 时页面会返回 404，`/api/*` 仍可用。仓库内已提交的 `webdist/skills-data` 是内置技能数据，和前端一起由 `//go:embed all:webdist` 打进二进制。

- **发布流水线**：推送 `go-v*` 标签会触发 GitHub Actions，执行 Go 测试、六平台（Windows / Linux / macOS × amd64 / arm64）交叉编译，发布 GitHub Release 与 `SHA256SUMS.txt`，并构建、推送 GHCR 镜像。当前版本 `1.0.0`，标签 `go-v1.0.0`。
- **接口契约**：运行后访问 `GET /api/openapi.json` 获取 OpenAPI；健康检查为 `GET /api/health`。

## 文档

- [Go 运行时与使用指南](docs/go-runtime.md)：完整 CLI、目录结构、环境变量、后台设置、更新校验、Agent API、安全与故障排查。
- [Dockerfile](Dockerfile) 与 [compose.yaml](compose.yaml)：容器构建、卷与运行配置。
- [GitHub Release go-v1.0.0](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v1.0.0)：六平台资产与校验文件。
