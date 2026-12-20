# 幕光 Studio（Go 版）

仓库根目录当前是 **Go 版主程序**：一个 Go 二进制内嵌 React 前端、内置技能数据与完整 HTTP 后端，直接提供界面和 API。运行时不依赖 Node.js 或旧启动器，数据保存在本机 `runtime/data` 与 `runtime/storage`，模型调用仍使用你自己的渠道配置与网络。

旧 Node 全功能版 v2.0.9 的代码、配置、脚本、测试与文档整体保留在 [Node版/](Node版/README.md)。GitHub Release `v2.0.9` 保留为唯一的 Node 备份发行；Go 版使用独立的 `go-v*` 发行标签，两条发行线互不覆盖。

## 仓库结构

```text
.
├── cmd/muguang/                 # CLI、进程记录、启停与健康检查
├── internal/backend/            # 完整 Go 后端：HTTP、SQLite、渠道、生成任务、Agent API、后台设置
├── internal/updater/            # Go 版 GitHub Release 检查与资产匹配
├── internal/version/            # Go 版版本号（默认 1.0.0）
├── assets.go                    # go:embed all:webdist，提供前端与技能数据
├── webdist/
│   ├── dist/                    # React 构建产物（由构建脚本生成）
│   ├── skills-data/             # 内置技能共享数据（入库）
│   └── placeholder.txt
├── Node版/                      # Node v2.0.9 备份源码、配置、脚本、测试、文档
├── scripts/
│   ├── build-go-frontend.mjs    # 从 Node版 构建前端并暂存到 webdist
│   ├── package-go-release.mjs   # 准备 Go Release 资产与 SHA256SUMS
│   └── verify-go-runtime.*      # Go 版跨平台验收脚本
├── docs/go-runtime.md           # Go 版使用、构建、后台设置与更新说明
└── .github/workflows/go-release.yml
```

`Node版/` 既保存 Node 全功能版备份，也作为 Go 版前端的构建项目；Go 二进制不会启动 `Node版/server`。`webdist/dist` 由 `Node版/src` 构建，`webdist/skills-data` 由 `Node版/server/skills-data` 复制并随 Go 二进制内嵌。

## 构建

需要 Go 1.26（见 [go.mod](go.mod)）以及仅用于构建前端的 Node.js 24。首次构建会下载 Go 模块和 npm 依赖。

```sh
# 在仓库根目录
cd Node版
npm ci
cd ..
node scripts/build-go-frontend.mjs
go test ./... -count=1
CGO_ENABLED=0 go build -trimpath -o muguang ./cmd/muguang
```

- `build-go-frontend.mjs` 会进入 `Node版/` 执行 `npm run build`，校验 `dist/index.html`，将产物复制到根 `webdist/dist`，并把 `Node版/server/skills-data` 复制到 `webdist/skills-data`。
- 若 `Node版/node_modules` 不存在（或 `CI=1`），脚本会先在 `Node版/` 执行 `npm ci`；已有依赖时设置 `SKIP_NPM_CI=1` 可跳过安装。
- 修改前端后重新运行该脚本，再构建 Go 二进制；`go:embed` 在编译时读取 `webdist`。
- [go-release.yml](.github/workflows/go-release.yml) 在推送 `go-v*` 标签时执行测试、六平台交叉编译与 Go Release 发布。`Node版/.github/workflows/` 只是 Node 工作流备份，GitHub 不会从子目录触发。

## 运行

```powershell
.\muguang.exe start
.\muguang.exe status --root . --json
.\muguang.exe stop --root .
```

Linux / macOS 将命令换成 `./muguang`。`start` 在前台运行内嵌后端，默认打开浏览器；终端保持运行，`Ctrl+C` 或 `SIGTERM` 会结束服务。默认地址为 `http://127.0.0.1:8787`，`/api/health` 返回健康状态。

- 根目录优先级：`--root DIR` > `MUGUANG_ROOT` > 可执行文件所在目录。在仓库根目录构建并运行即可直接使用当前目录。
- 端口优先级：`--port N` > `MUGUANG_PORT` > `APP_PORT` > `.env` 中的 `APP_PORT` > `8787`；被占用时从首选值向后寻找最多 50 个可绑定端口，实际端口写入 `runtime/run/server.port`。
- `--no-browser` 或 `MUGUANG_NO_BROWSER=1` 禁止自动打开浏览器。
- `muguang version` 显示版本；`muguang check-update --json` 只检查稳定 `go-vX.Y.Z` Go Release 并报告匹配资产，不自动下载或替换；`muguang help` 列出完整命令。

运行态布局：

```text
runtime/
├── run/        server.pid、server.started、server.port
├── logs/       server.log（追加写入）
├── data/       muguang.db、master.key、initial-admin.txt、updates/
└── storage/    uploads/、outputs/、thumbs/、tmp/、covers/、audio/
```

首次初始化管理员为 `admin@zjccc` / `zjccc`（可由 `APP_ADMIN_EMAIL` 与 `APP_ADMIN_PASSWORD` 覆盖），首次凭据文件为 `runtime/data/initial-admin.txt`。停止服务后备份 `runtime/data`（尤其 `master.key`）、`runtime/storage` 与本机配置；这些运行数据与凭据不应提交到 Git。

## 后台设置：配置目录、内存、更新与分集消耗

管理员在“系统设置”中可查看或管理以下内容，接口位于 `/api/admin/settings` 等路径：

- **配置目录与内存占用**：显示当前 Go 后端配置目录 `runtime/data`，可调用本机文件管理器打开该目录。内存数据在请求时从 Go 运行时采样，包括总占用 `memoryUsageMB`、堆占用 `memoryHeapMB`、协程数、Go 版本、OS/架构与 PID；点击刷新会重新采样，这些是运行统计，不是性能承诺。
- **版本与更新设置**：显示当前版本与最新 Go Release，支持“立即检查更新”和“下载更新”。更新只识别 Go 发行；下载按当前 OS/架构匹配资产并保存到 `runtime/data/updates/`，发行元数据提供摘要时校验 SHA-256，**不会自动替换正在运行的程序**。渠道（稳定版/尝鲜版）、内容显示策略、更新按钮开关、自动检查更新、检查间隔（30 分钟 / 1 小时 / 6 小时 / 24 小时）、自动下载更新、自动重启更新均可保存；当前 Go 后端会持久化这些设置并用于检查请求的渠道，但自动检查、自动下载、自动重启只保存偏好，实际操作由按钮或 CLI 触发，替换二进制前需停止服务并手动操作。
- **分集消耗**：在后台项目列表点击“每集消耗”查看 `GET /api/projects/{id}/costs` 的汇总。按分集列出片段数、视频生成任务数、成功/失败数、扣除算力、已退回算力与净消耗（算力与人民币），并给出项目合计与可选的供应商实际成本。费用只统计视频生成任务的实际扣费，已退回部分不计入净消耗，图片任务与尚未结算的估算费用不混入；`100 算力 = ¥1.00`。

完整命令、环境变量、运行目录、更新流程与迁移说明见 [Go 版使用指南](docs/go-runtime.md)。更多业务操作（模型渠道、创作、技能、保存期限、Agent 等）与 Node 版原有说明保留在 [Node版/README.md](Node版/README.md)，Go 版的 HTTP 契约可从运行中的 `GET /api/openapi.json` 获取。
