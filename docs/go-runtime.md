# 幕光 Studio Go 版使用与运行指南

Go 版是仓库根目录当前的主程序。它把 React 前端、内置技能数据、HTTP 后端、SQLite 数据访问、模型渠道、生成任务与 Agent API 打进一个 Go 二进制；运行时不再需要 Node.js，也不启动 `Node版/server`。本指南中的命令以仓库根目录为基准，平台示例以 Windows PowerShell 为主，Linux / macOS 将 `.\muguang.exe` 换成 `./muguang`。

- **Go 版版本线**：源码默认版本为 `1.0.0`，使用 `go-vMAJOR.MINOR.PATCH` 标签与 Go Release。
- **Node 备份**：Node 全功能版 v2.0.9 的源码、配置、脚本、测试与文档位于 [`Node版/`](../Node版/README.md)。GitHub Release `v2.0.9` 保留为唯一的 Node 备份发行；不要用 Go 发布覆盖它，也不要在根目录重新启动 Node 后端。
- **前端构建源**：`Node版/src` 是 Go 版前端的 React 源码位置；`scripts/build-go-frontend.mjs` 从 `Node版` 构建并暂存到根 `webdist`。Node.js 24 只在构建前端时需要。

## 1. 仓库布局

```text
.
├── cmd/muguang/
│   ├── main.go                  # 命令、参数、启动流程
│   ├── process.go               # runtime 布局、PID/端口/健康、停止
│   └── main_test.go
├── internal/backend/            # 完整 Go HTTP 后端
│   ├── schema.sql               # 内嵌数据库结构
│   ├── routes_*.go              # 核心、管理、媒体路由与任务 Worker
│   ├── agent.go                 # Agent API
│   ├── seed.go                  # 内置管理员、技能、模板等种子
│   └── extras.go                # 运行信息、配置目录、更新检查/下载、分集消耗
├── internal/updater/            # Go Release 检查、平台资产与摘要匹配
├── internal/version/            # Version（默认 1.0.0）
├── internal/launcher/           # 旧版启动层实现及测试（独立保留）
├── assets.go                    # //go:embed all:webdist
├── webdist/
│   ├── dist/                    # 构建后的前端（index.html、assets 等）
│   ├── skills-data/             # 内置技能共享数据，随二进制内嵌并入 Git
│   └── placeholder.txt          # 未构建前保证 embed 目录存在
├── Node版/                      # Node v2.0.9 完整备份及前端源码
│   ├── server/                  # Express 后端与 server/skills-data
│   ├── src/、public/、tests/
│   ├── scripts/                 # Node 构建/启动/安装/测试/Agent 脚本
│   ├── docs/、.github/workflows/ # Node 文档与工作流备份
│   └── package.json、Dockerfile、compose.yaml 等
├── scripts/
│   ├── build-go-frontend.mjs    # 构建并暂存 Go 版前端与技能数据
│   ├── package-go-release.mjs   # 生成 Go Release 说明与校验文件
│   ├── verify-go-runtime.ps1
│   └── verify-go-runtime.sh
├── docs/go-runtime.md
├── go.mod / go.sum
└── .github/workflows/go-release.yml
```

`webdist/skills-data` 是 Go 二进制的内嵌技能数据，不是构建缓存；请保留在版本控制中。`webdist/dist` 是脚本生成的构建产物，被 `.gitignore` 忽略。Node 工作流已移到 `Node版/.github/workflows/`，GitHub 只识别仓库根的 `.github/workflows/`，因此根目录只运行 Go 工作流。

## 2. 构建

要求：Go 1.26（`go.mod` 指定）以及 Node.js 24（仅用于前端构建）。Go 版使用 `modernc.org/sqlite`，可用 `CGO_ENABLED=0` 构建。

```powershell
cd Node版
npm ci
cd ..
node scripts/build-go-frontend.mjs
go test ./... -count=1
$env:CGO_ENABLED = '0'
go build -trimpath -o muguang.exe ./cmd/muguang
```

Linux / macOS 对应执行 `cd Node版 && npm ci && cd .. && node scripts/build-go-frontend.mjs && go test ./... -count=1 && CGO_ENABLED=0 go build -trimpath -o muguang ./cmd/muguang`。

`scripts/build-go-frontend.mjs` 的行为：

1. 优先选择含 `package.json` 的 `Node版/`；也可用 `MUGUANG_FRONTEND_DIR` 显式指定含 `package.json` 的前端目录（相对仓库根）。
2. `Node版/node_modules` 不存在或 `CI=1` 时在 `Node版/` 运行 `npm ci`；已有依赖且非 CI 时跳过安装。设置 `SKIP_NPM_CI=1` 时强制跳过 `npm ci`，但要求 `Node版/node_modules` 已存在。
3. 在选定的前端目录运行 `npm run build`，校验 `dist/index.html` 非空，再用新产物替换根 `webdist/dist`。
4. 若 `Node版/server/skills-data` 存在，则复制到根 `webdist/skills-data`（替换旧目录）；不存在时保留已有 `webdist/skills-data`。
5. 保留 `webdist/placeholder.txt`，不删除 `webdist/skills-data`。

`assets.go` 只写 `//go:embed all:webdist`；`Files` 包含 `webdist/dist` 与 `webdist/skills-data`，`WebFS()` 返回 `webdist/dist`，`SkillsFS()` 返回 `webdist/skills-data`。改前端或技能数据后必须重新执行脚本并重新编译二进制。

### 发布构建

[go-release.yml](../.github/workflows/go-release.yml) 在推送 `go-v*` 标签或手动触发时运行，使用 Ubuntu runner：先构建前端、执行 `go test ./...`，再以 `CGO_ENABLED=0` 交叉编译六个目标（Windows / Linux / macOS × amd64 / arm64），文件名形如 `muguang-go-windows-amd64.exe`、`muguang-go-linux-arm64`、`muguang-go-darwin-arm64`。标签版本通过 `-ldflags -X github.com/zjccc1999/muguang-studio/internal/version.Version=<version>` 注入。`go-v*` 标签的发布任务使用 `GITHUB_TOKEN` 创建 Go Release 并上传六个二进制与 `SHA256SUMS.txt`；不会删除或覆盖 Node `v2.x` Release。需要本地准备发行资产时可使用：

```powershell
node scripts/package-go-release.mjs --dist dist --version 1.0.0 --notes-file release-notes.md
```

仓库的 Go 版验收脚本可重复检查格式、测试、本机构建、状态 JSON 与六目标交叉编译；它们只修改临时目录：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/verify-go-runtime.ps1
```

```sh
sh scripts/verify-go-runtime.sh
```

脚本通过 `GOROOT`、本机 `E:\rust+flutter\go` 或 `PATH` 定位 Go，默认离线（不访问 GitHub）。

## 3. 运行与停止

在仓库根目录构建 `muguang.exe` 后：

```powershell
.\muguang.exe start
```

服务默认监听 `http://127.0.0.1:8787`，健康后自动打开浏览器，并持续在前台运行直到 `Ctrl+C` 或 `SIGTERM`。日志同时写入标准输出与 `runtime/logs/server.log`。要指定目录、首选端口或关闭浏览器：

```powershell
.\muguang.exe start --root . --port 8787 --no-browser
```

在另一个终端查询或停止：

```powershell
.\muguang.exe status --root . --json
.\muguang.exe stop --root .
.\muguang.exe --status
.\muguang.exe --stop
```

默认根目录优先级为 `--root DIR` > `MUGUANG_ROOT` > 可执行文件所在目录；因此将二进制放到任意目录运行即可把该目录作为根，不需要把应用复制到特定子目录。若在仓库根目录直接运行构建出的 `muguang.exe`，运行态会落在仓库根目录的 `runtime/`。

`start` 的行为与边界：

- 同一根目录已有受管且健康实例时，`start` 输出 `Muguang Studio already running: http://127.0.0.1:<port> (PID <pid>)` 并返回 0，不会重复启动；记录进程存活但健康检查失败时报错并返回 1，不会终止旧进程。
- 端口选择顺序：非 0 的 `--port` > `MUGUANG_PORT` > `APP_PORT` > `root/app/.env` 或 `root/.env` 中的 `APP_PORT`（仅纯数字）> `8787`。若首选端口被占用，从首选值开始向后尝试最多 50 个端口（封顶 65535）；实际端口以 `runtime/run/server.port` 或 `status` 为准。
- `--no-browser` 或 `MUGUANG_NO_BROWSER=1` 禁止自动打开浏览器。
- `stop` 只处理当前根目录 `runtime/run/server.pid` 指向且经进程归属检查的 Go 后端进程，不会扫描或批量终止其他进程；没有存活实例时清理陈旧运行记录并返回 0。
- 后台长期运行请交给 systemd、Windows 任务计划、外部进程管理器或 shell 后台/重定向方式；`start` 本身不 fork 到后台。

退出码：`0` 成功、帮助或状态健康；`1` 操作失败、状态不健康或检查更新失败；`2` 未知命令、未知参数或多余参数。`status` 的 JSON 保留 `launcherVersion` 字段以兼容旧脚本，其值为当前 Go 版版本。

## 4. 运行态目录与备份

```text
runtime/
├── run/
│   ├── server.pid        # 当前受管 Go 后端 PID
│   ├── server.port       # 实际使用的端口
│   └── server.started    # 启动时间戳（纳秒）
├── logs/
│   └── server.log        # 标准输出与错误，追加写入
├── data/
│   ├── muguang.db        # SQLite 数据库（WAL 模式）
│   ├── master.key        # 未提供 APP_SECRET 时生成的本地加密主密钥
│   ├── initial-admin.txt # 首次初始化管理员凭据
│   └── updates/          # Go Release 更新包的下载暂存目录
└── storage/
    ├── uploads/ outputs/ thumbs/ tmp/ covers/ audio/
```

Go 后端进程的配置目录是 `runtime/data`，媒体目录是 `runtime/storage`；数据库、上传与生成文件、技能数据和加密密钥均保存在本机，不进入发布包。首次启动默认管理员为 `admin@zjccc` / `zjccc`，可用环境变量 `APP_ADMIN_EMAIL`、`APP_ADMIN_PASSWORD` 覆盖，首次信息仍写入 `runtime/data/initial-admin.txt`。登录后应修改密码并妥善处理首次凭据文件。

停止服务后备份整个 `runtime/data` 与 `runtime/storage`；尤其保留 `master.key` 或 `APP_SECRET`，否则已保存的渠道 API Key 无法解密。`.env`、`runtime/`、`data/`、`storage/`、`logs/`、`*.db`、密钥与 `initial-admin.txt` 不应提交到 Git。

## 5. 环境变量

| 变量 | 作用 |
| --- | --- |
| `MUGUANG_ROOT` | 默认根目录；`--root` 优先于它，两者都未提供时使用可执行文件所在目录 |
| `MUGUANG_PORT` | 首选端口（纯十进制 1..65535）；仅非 0 的 `--port` 优先于它 |
| `APP_PORT` | 次选端口；仅在 `--port` 与有效 `MUGUANG_PORT` 都未指定时生效 |
| `MUGUANG_NO_BROWSER=1` | 等同 `--no-browser`，只关闭自动打开浏览器 |
| `MUGUANG_UPDATE_REPO` | Go 更新检查的 GitHub 仓库（默认 `zjccc1999/muguang-studio`）；CLI `check-update --repo` 可覆盖 |
| `MUGUANG_GITHUB_API` | GitHub API 基址；CLI `check-update --api-base` 可覆盖 |
| `MUGUANG_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` | 私有仓库 Release 读取凭据，按顺序回退；不会打印到输出或写入日志 |
| `APP_SECRET` | 可选的渠道密钥加密主密钥；未设置时使用 `runtime/data/master.key` |
| `APP_ADMIN_EMAIL` / `APP_ADMIN_PASSWORD` / `APP_ADMIN_NAME` | 覆盖首次初始化管理员邮箱、密码、姓名 |

端口与环境仅影响启动；`status --json`、`check-update --json` 只输出 JSON 到 stdout，错误诊断走 stderr。不要把真实 token 写入命令行参数、源码、文档或仓库。

## 6. 更新检查与后台“版本与更新”

Go 更新流程只读取 GitHub Releases，不自动安装：

1. `muguang check-update [--json]` 仅匹配稳定标签 `go-vX.Y.Z`，忽略 draft 与 prerelease，比较当前版本并选择与当前 `GOOS/GOARCH` 匹配的 Go 资产；文本模式输出当前版本、最新版本、标签、Release 链接与匹配资产信息，JSON 字段参考 `internal/updater` 的 `Result`（含 `currentVersion`、`latestVersion`、`tag`、`updateAvailable`、`assetName`、`downloadUrl`、`assetSha256` 等）。无稳定 Go Release 时提示“无可用 Go 发行版”并返回 0。
2. 管理员后台通过 `POST /api/admin/updates/check` 检查，支持设置中的更新渠道（稳定版仅正式 Go Release；尝鲜版允许 prerelease，仍忽略 draft），返回发布说明与匹配资产信息。
3. `POST /api/admin/updates/download` 仅在发现可用更新且存在当前平台资产时，把资产下载到 `runtime/data/updates/` 并校验 Release API 提供的 SHA-256 摘要；不会替换二进制、停止服务或重启。下载文件大小上限 512 MiB。

管理员“系统设置”页面的“版本与更新”面板可查看当前/最新版本、发行标签、更新内容，并可保存：更新渠道、何时显示更新内容、更新按钮开关、自动检查更新、检查间隔（30 分钟 / 1 小时 / 6 小时 / 24 小时）、自动下载更新、自动重启更新。当前 Go 后端的后台实现会持久化这些字段并将渠道用于手动检查；**自动检查、自动下载、自动重启目前只保存偏好，没有后台定时器，也不会自动替换运行中的程序**。升级时请自行停止服务、下载并校验对应资产后手动替换二进制，再重新 `start`。凭据解析、验证失败诊断和 token 脱敏均在命令内处理；凭据顺序为 `MUGUANG_GITHUB_TOKEN`、`GITHUB_TOKEN`、`GH_TOKEN`、已登录 `gh`、本机 `git` 凭据。

## 7. 后台设置：配置目录、内存与分集消耗

Go 后端在 `GET /api/admin/settings` 返回 `runtime`、`storage`、`settings` 等数据，相关维护能力如下：

### 配置目录与内存占用

- `storage.configDir` 与 `storage.dataDir` 指向当前配置目录 `runtime/data`；`storage.dbFile`、`storage.storageDir` 分别给出数据库与媒体目录。管理员页面“配置目录与内存占用”可显示这些路径。
- “打开目录”调用 `POST /api/admin/open-config-dir`，由本机 `explorer.exe`（Windows）、`open`（macOS）或 `xdg-open`（Linux）打开配置目录；无桌面会话或缺少 `xdg-open` 时返回错误，服务本身不受影响。
- `runtime.memory` 在请求时采样 Go `runtime.MemStats`：`memoryUsageMB` 为运行时从系统取得的内存总量（`Sys`），`memoryHeapMB` 为 `HeapInuse`，另有 `memoryAllocMB`、`memorySource: "go_runtime"`、`goroutines`、`goVersion`、`cpus`、`os`、`arch`、`pid`。页面刷新即重新采样；这是瞬时运行统计，不代表性能基准或承诺。

### 更新设置

见上一节。面板还会显示当前版本号，手动检查/下载按钮受 `updateButtonEnabled` 等偏好控制；后台设置保存不会自动重启服务。

### 分集消耗

- 入口：管理员后台项目列表每行的“每集消耗”（普通项目页面的费用弹窗同样读取该接口），对应 `GET /api/projects/{id}/costs`，需要登录。
- 响应按分集列出 `number`、`title`、`shotCount`、`generationCount`、`succeededCount`、`failedCount`、`activeCount`、`canceledCount`、`creditsCharged`、`creditsRefunded`、`netCredits`、`netYuan`、`costYuan`、`estimatedCredits`、`estimatedYuan`，以及当存在供应商实际成本时的 `providerActualCost`；`totals` 汇总项目合计。
- 口径：只统计视频生成任务的实际扣费；`creditsCharged` 为任务扣除算力，`creditsRefunded` 为已退回任务的原扣费，`netCredits = creditsCharged - creditsRefunded`；`100 算力 = ¥1.00`。成功、失败、进行中、取消的任务数分别列出；图片任务与尚未结算的预估费用不混入该净消耗。退款任务保留原扣费记录，但净消耗会扣除退回部分。

其余后台设置（站点信息、默认创作参数、网络与出站代理、本机存储位置、生成产物与日志保存期限、每日清理、用户与技能管理）继续由 Go 后端 `/api/admin/*` 提供；保存期限仍遵守原有宽限与分批清理规则。

## 8. Agent 与接口

Go 后端提供 `/api/openapi.json` 作为当前 HTTP API 契约，并实现 `/api/agent/v1` Agent 接口与 `/api/auth/*`、项目管理、分集/镜头、素材、图片与视频生成、技能、后台管理等路由。`/api/health` 可用于健康检查。Node 版原有的 Agent 使用说明、MCP 配置脚本与批量上传文档保留在 [`Node版/docs/agent.md`](../Node版/docs/agent.md)，但其中的命令需在 `Node版/` 目录运行或改用 Go 版 HTTP API；不要把 Node 脚本路径当作 Go 版运行时依赖。默认监听回环地址；管理员可在后台打开局域网访问（仍须登录与权限），应用不会自动修改系统防火墙或路由器端口映射。

## 9. Node 版备份与迁移注意

- 迁移后根目录不再保留 `package.json`、`src/`、`server/`、`tests/` 等 Node 源文件；它们在 [`Node版/`](../Node版/README.md)。Node 版仍可独立构建、测试、运行：在 `Node版/` 内使用 Node.js 24 执行 `npm ci && npm run build && npm start`，或使用其中的 `scripts/install.sh` 等安装脚本。`Node版/` 内的相对链接和脚本均以其自身为根目录。
- Node 版原先的 `docs/agent.md`、`docs/distribution.md`、`docs/performance.md` 与 `README` 主体迁入 `Node版/`；本文档取代原根 `docs/go-runtime.md`。根目录只保留 Go 版文档与 Go 构建/验收/发布脚本。
- Node 版工作流 `ci.yml`、`release.yml` 移到 `Node版/.github/workflows/` 仅作历史备份，不会在 GitHub 触发；GitHub 上保留 `v2.0.9` 作为唯一 Node Release，Go 版发布使用 `go-v*` 标签与根 `.github/workflows/go-release.yml`。本地迁移不修改远端 Release、不创建标签、不推送。
- `Node版/server/skills-data` 同时被复制到根 `webdist/skills-data` 作为 Go 内嵌数据；修改技能共享数据时需同步更新并重新构建 Go 二进制，避免两处不一致。

## 10. 常见问题

| 现象 | 排查 |
| --- | --- |
| 构建 Go 时报 `pattern all:webdist: no matching files found` | 确认根存在 `webdist/placeholder.txt` 与 `webdist/skills-data`；先运行 `node scripts/build-go-frontend.mjs` 或检查是否误删 embed 目录 |
| Go 页面返回 404 或旧前端 | `webdist/dist/index.html` 不存在或未重新嵌入；在 `Node版` 完成 `npm ci` 后重跑构建脚本并重新 `go build` |
| `build-go-frontend.mjs` 报 `SKIP_NPM_CI=1 but ... node_modules does not exist` | 先到 `Node版/` 执行 `npm ci`，或去掉 `SKIP_NPM_CI` 让脚本自动安装 |
| `start` 提示 existing process alive but not healthy | 先 `status --root . --json` 与查看 `runtime/logs/server.log`；不要手工删运行文件，确认后用 `stop` |
| 端口不是 8787 | 检查 `--port`、`MUGUANG_PORT`、`APP_PORT`、`.env` 中 `APP_PORT` 的实际优先级，以及首选端口被占用后的向后搜索；以 `runtime/run/server.port` 为准 |
| 更新检查提示无凭据 | 私有仓库 Release 需要可读权限的 `gh auth login`，或在运行环境注入 `MUGUANG_GITHUB_TOKEN`（或 `GITHUB_TOKEN` / `GH_TOKEN`） |
| 后台发现新版本但点击更新不可用 | 当前平台没有匹配的 Go 资产，或 `updateButtonEnabled`/按钮被关闭；也可用 `check-update --json` 查看 `assetName` 与错误诊断 |
| 打开配置目录失败 | 无桌面会话或 Linux 缺少 `xdg-open`；直接按 `storage.configDir` 路径在本机打开即可 |
| Node 版在子目录运行失败 | 确认在 `Node版/` 下已执行 `npm ci`，Node 版本满足 package.json（Node.js 24）要求；旧发行版启动脚本的路径说明见 `Node版/README.md` |
