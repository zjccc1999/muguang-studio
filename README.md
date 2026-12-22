# 幕光 Studio（Go 版）

[![Go 1.26](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Release go-v1.0.2](https://img.shields.io/badge/release-go--v1.0.2-2ea44f)](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v1.0.2)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux%20%7C%20macOS-0078D4)](#下载与运行)
[![Container](https://img.shields.io/badge/ghcr.io-muguang--studio-2496ED?logo=docker&logoColor=white)](#docker)
[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f)](LICENSE)

> 本地 AI 短剧工作台：一个 Go 单二进制内嵌 React 前端与完整后端，SQLite 保存项目数据，模型渠道自带。

从剧本、分集、分镜和素材，到图片、视频生成与技能创作，再到底层任务队列、管理后台和 Agent API，都在一个本地进程里完成。模型调用使用你自己配置的外部渠道，项目、媒体与密钥留在本机。

## 界面预览

### 工作台首页

![幕光 Studio 工作台首页](docs/screenshots/02-home.png)

| 短剧项目与分集 | 视频创作台 |
| --- | --- |
| ![短剧项目](docs/screenshots/03-projects.png) | ![视频创作台](docs/screenshots/04-studio.png) |

| 内置zhenzhen AI 与模型管理 | 每集消耗明细 |
| --- | --- |
| ![API 渠道与模型](docs/screenshots/05-channels.png) | ![每集消耗](docs/screenshots/08-episode-costs.png) |

### 系统设置：配置目录、内存占用与更新设置

<img src="docs/screenshots/06-admin-settings.png" alt="系统设置" width="820">

<sub>截图来自隔离演示实例（示例项目与示例消耗数据），不包含本机账号、密钥或真实项目数据。更多截图：[登录页](docs/screenshots/01-login.png)、[后台项目管理](docs/screenshots/07-admin-projects.png)。</sub>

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
| 视频与图片 | 使用自配渠道创建视频、图片任务，视频时长支持手动输入（4 秒到模型上限），查看进度与日志，取消、重试，图片结果可另存为素材。 |
| LLM 与技能 | 配置 LLM 渠道与模型，运行内置技能（短剧资产设计、角色服装设计、Flova 情绪分镜），后台可编辑技能与输入项。 |
| 渠道与管理后台 | 管理视频/图片渠道、LLM 渠道、用户、提示词模板、技能、日志、保存期限、局域网访问与用量。 |
| Agent API | 用带 `read` / `write` / `generate` 权限的 Key 接入 `/api/agent/v1`；生成任务与批量上传支持 `Idempotency-Key` 幂等。 |
| 运行与更新 | CLI 启停、状态与健康检查；联网检查 Go Release 并下载更新包；系统设置显示配置目录与 Go 运行时内存采样。 |

## 下载与运行

### 下载

从 GitHub Release [go-v1.0.2](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v1.0.2) 下载对应平台的单个二进制，并附有 `SHA256SUMS.txt` 供校验：

| 平台 | 架构 | 资产 |
| --- | --- | --- |
| Windows | amd64 | `muguang-go-windows-amd64.exe` |
| Windows | arm64 | `muguang-go-windows-arm64.exe` |
| Linux | amd64 | `muguang-go-linux-amd64` |
| Linux | arm64 | `muguang-go-linux-arm64` |
| macOS | amd64 | `muguang-go-darwin-amd64` |
| macOS | arm64 | `muguang-go-darwin-arm64` |

Linux / macOS 首次运行前执行 `chmod +x`。下文以 `muguang` 指代下载后的二进制。

### 应用图标

Windows 版 `muguang-go-windows-amd64.exe` 与 `muguang-go-windows-arm64.exe` 默认内嵌幕光品牌图标，在资源管理器中直接显示；图标资源由 `cmd/muguang/rsrc_windows_*.syso` 在构建时自动链接，无需额外参数或外部文件。

Linux / macOS 的裸 CLI 二进制没有文件管理器图标：Linux 用 [`packaging/icons/muguang.desktop`](packaging/icons/muguang.desktop) 配合 hicolor PNG 安装桌面入口（模板中的 root 路径需替换）；macOS 的 [`packaging/icons/muguang.icns`](packaging/icons/muguang.icns) 供 `.app` 打包使用。各平台图标尺寸、安装命令与 `.syso` 重生成方式见 [packaging/README.md](packaging/README.md)。

### Windows 双击启动

Windows 用户不需要命令行，下载后直接双击即可使用：

1. 从 [go-v1.0.2](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v1.0.2) 下载 `muguang-go-windows-amd64.exe`（Intel/AMD 64 位 Windows 10/11；Windows on Arm 下载 `muguang-go-windows-arm64.exe`）。
2. 把 exe 放到一个固定目录（例如 `D:\muguang-studio\`），**直接双击**。程序会启动内嵌 Go 后端并默认进入桌面托盘模式：后端健康后显示品牌托盘图标，并自动打开独立应用窗口访问 `http://127.0.0.1:8787`；右键托盘图标可选择「打开幕光工作室」「隐藏到托盘」「退出并停止服务」。无需再加 `--tray`，也不需要安装额外运行时或解压依赖。
3. 首次登录默认管理员为 `admin@zjccc` / `zjccc`，登录后请修改密码。数据与媒体保存在 exe 所在目录的 `runtime\data`、`runtime\storage`；移动程序时请把整个目录一起移动或备份。
4. 双击启动仍会保留一个控制台窗口显示日志；运行期间请保持它打开。关闭控制台窗口或按 `Ctrl+C` 会停止服务；日常退出也可用托盘右键菜单「退出并停止服务」。需要再次使用就重新双击。
5. 如果 Windows SmartScreen 提示“已保护你的电脑”，点击“更多信息 → 仍要运行”。当前 exe 未做商业代码签名，这是正常提示。

如果更习惯普通前台 + 默认浏览器模式，可在快捷方式“目标”里加 `--no-tray`：

```text
"D:\muguang-studio\muguang-go-windows-amd64.exe" start --no-tray
```

只驻留托盘、不自动打开独立窗口可加 `--no-browser`；详见下方 [Windows 桌面托盘模式](#windows-桌面托盘模式)。

### 启动与停止

```sh
muguang start --root <dir> --port 8787
```

- 启动后访问默认地址 `http://127.0.0.1:8787`；`start` 在前台运行，`Ctrl+C` 或 `SIGTERM` 优雅退出。Windows 上 `muguang` / `muguang start` 默认进入系统托盘并打开独立应用窗口，无需 `--tray`；`--no-tray` 可回退普通前台 + 默认浏览器模式，`--no-browser`（或 `MUGUANG_NO_BROWSER=1`）只驻留托盘、不自动开窗。非 Windows 平台保持普通前台 + 默认浏览器模式。详见下文[Windows 桌面托盘模式](#windows-桌面托盘模式)。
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

### Windows 桌面托盘模式

Windows 上 `muguang` / `muguang start` 默认就是桌面托盘模式：系统托盘 + 独立应用窗口 + 右键菜单，无需手动加 `--tray`。直接双击 exe 也等同 `start`。

```powershell
# Windows 默认：系统托盘 + 独立应用窗口（无需 --tray）
.\muguang-go-windows-amd64.exe start

# 只驻留托盘，不自动打开独立窗口
.\muguang-go-windows-amd64.exe start --no-browser

# 关闭桌面托盘，回退普通前台 + 默认浏览器模式
.\muguang-go-windows-amd64.exe start --no-tray
# 也可用环境变量关闭默认托盘
$env:MUGUANG_TRAY = '0'; .\muguang-go-windows-amd64.exe start
$env:MUGUANG_NO_TRAY = '1'; .\muguang-go-windows-amd64.exe start

# 兼容旧用法：显式启用（Windows 默认已启用）
.\muguang-go-windows-amd64.exe start --tray
$env:MUGUANG_TRAY = '1'; .\muguang-go-windows-amd64.exe start
```

下载的文件名是 `muguang-go-windows-amd64.exe`；如果改成 `muguang.exe`，下文命令中的文件名也相应替换即可。

- **默认行为与开关**：Windows 默认启用桌面托盘。`--no-tray`、`--tray=false`、`MUGUANG_TRAY=0` 或 `MUGUANG_NO_TRAY=1` 可关闭默认托盘，回退普通前台 + 默认浏览器模式；`--tray` 与 `MUGUANG_TRAY=1` 保留为显式启用（兼容旧脚本）。命令行开关优先于环境变量；显式关闭优先于显式开启。
- **托盘与独立窗口**：后端健康就绪后显示品牌托盘图标，并气泡提示「幕光 Studio 已在托盘运行」。默认自动打开独立应用窗口：优先使用本机 Edge/Chrome 的 `--app=<url>` 模式（`--no-first-run --no-default-browser-check --window-size=1440,900`），浏览器配置隔离在 `<root>/runtime/desktop-profile`；找不到可用浏览器或启动失败时回退默认浏览器（此时“隐藏到托盘”没有可隐藏的窗口，为 no-op，服务与托盘仍正常）。
- **菜单与双击**：右键菜单提供「打开幕光工作室」「隐藏到托盘」「退出并停止服务」；双击托盘图标等同“打开幕光工作室”。“隐藏到托盘”用 `ShowWindow(SW_HIDE)` 隐藏本应用启动的窗口，服务继续运行；再次“打开”会 `SW_SHOW`/`SW_RESTORE` 并置前。
- **关闭窗口不等于退出服务**：点击应用窗口的关闭按钮只关闭该浏览器窗口，Go 服务与托盘图标继续运行；从托盘再次“打开幕光工作室”会重新启动独立窗口（同一隔离 profile）。要真正退出请选托盘菜单「退出并停止服务」：先向本应用启动的窗口发送 `WM_CLOSE`，宽限后仅终止经进程创建时间与映像名校验的本应用进程树残留，再取消后端 context、关闭 HTTP 与数据库、清理运行文件并以退出码 0 结束。`Ctrl+C`/`SIGTERM` 也会收起托盘图标、关闭自启窗口并停止服务。
- **只驻留托盘**：`--no-browser`（或 `MUGUANG_NO_BROWSER=1`）不自动打开独立窗口或浏览器，托盘仍常驻，仍可从托盘菜单或双击随时打开；`--tray --no-browser` 仍兼容。
- **回退普通前台**：`--no-tray` 不创建托盘图标、不注册右键菜单，后端健康后按原行为自动打开默认浏览器（除非同时指定 `--no-browser` / `MUGUANG_NO_BROWSER=1`），`Ctrl+C` 或关闭控制台窗口即可停止。
- **平台与其他行为**：托盘仅 Windows 支持；Linux/macOS 默认保持普通前台模式，传入 `--tray` 或 `MUGUANG_TRAY=1` 时在 stderr 给出提示并回退普通前台模式。同一根目录已有健康实例时，默认托盘启动或 `start --tray` 沿用原有“已运行”逻辑：输出地址并返回 0，允许自动打开时打开普通默认浏览器，不会接管已有托盘、另开独立窗口或重启已有实例。整条链路为纯 Go + Win32 API，无 cgo、无额外外部文件；应用窗口只跟踪本进程启动的浏览器 PID 树，不会操作其他浏览器窗口或日常 Edge/Chrome 进程。`muguang stop` 仍按原有受管进程规则强制终止托盘进程，不会触发托盘菜单的优雅收尾。

### macOS Apple Silicon（M1 / M2 / M3 / M4）

Apple 芯片 Mac 推荐直接使用原生 `arm64` Go 单文件版，不需要安装 Node.js；前端、后端、内置技能和 SQLite 驱动都已包含在二进制中。

```sh
# 1. 创建数据目录并下载 arm64 原生二进制
mkdir -p "$HOME/muguang-studio"
cd "$HOME/muguang-studio"
curl -L -o muguang-go-darwin-arm64 \
  https://github.com/zjccc1999/muguang-studio/releases/download/go-v1.0.2/muguang-go-darwin-arm64

# 2. 校验 SHA-256（与 SHA256SUMS.txt 中的值一致）
curl -L -o SHA256SUMS.txt \
  https://github.com/zjccc1999/muguang-studio/releases/download/go-v1.0.2/SHA256SUMS.txt
grep muguang-go-darwin-arm64 SHA256SUMS.txt
shasum -a 256 muguang-go-darwin-arm64

# 3. 加执行权限并启动（前台运行，Ctrl+C 优雅退出）
chmod +x muguang-go-darwin-arm64
./muguang-go-darwin-arm64 version
./muguang-go-darwin-arm64 start --root "$HOME/muguang-studio"
```

- 启动后浏览器访问 `http://127.0.0.1:8787`；首次默认管理员为 `admin@zjccc` / `zjccc`（可由 `APP_ADMIN_EMAIL`、`APP_ADMIN_PASSWORD` 覆盖），登录后请修改密码。
- 数据与媒体分别位于 `~/muguang-studio/runtime/data`（SQLite、密钥、更新暂存）和 `~/muguang-studio/runtime/storage`（上传素材、图片与视频）。
- **后台运行**：`./muguang-go-darwin-arm64 start --root "$HOME/muguang-studio" --no-browser >/tmp/muguang.log 2>&1 &`，然后手动打开 `http://127.0.0.1:8787`；停止用 `./muguang-go-darwin-arm64 stop --root "$HOME/muguang-studio"`，状态用 `./muguang-go-darwin-arm64 status --root "$HOME/muguang-studio" --json`。
- **Gatekeeper**：当前 macOS 二进制未做 Apple Developer ID 签名/公证。如果提示“无法验证开发者”，执行 `xattr -dr com.apple.quarantine ./muguang-go-darwin-arm64` 后重新启动，或在“系统设置 → 隐私与安全性”点击“仍要打开”。
- **托盘**：系统托盘模式仅 Windows 支持且为默认启动方式；macOS 默认普通前台，传入 `--tray` 或 `MUGUANG_TRAY=1` 会提示并回退普通前台模式，直接用浏览器访问即可。
- **Docker（可选）**：GHCR 镜像目前仅提供 `linux/amd64`。Apple Silicon 上可用 Docker Desktop 的 amd64 模拟：

```sh
docker run --platform linux/amd64 -d --name muguang \
  -p 8787:8787 -v muguang-data:/data \
  ghcr.io/zjccc1999/muguang-studio:latest
```

模拟运行会比原生 `muguang-go-darwin-arm64` 慢，优先推荐原生二进制。

> Intel Mac 把上面命令中的 `muguang-go-darwin-arm64` 替换为 `muguang-go-darwin-amd64` 即可；启动方式相同。

### Linux（amd64 / arm64）

Linux 服务器或桌面同样直接运行单文件二进制，不需要安装 Node.js：

```sh
mkdir -p "$HOME/muguang-studio"
cd "$HOME/muguang-studio"
uname -m   # x86_64 使用 amd64；aarch64 使用 arm64

# 下面以 amd64 为例；ARM64 把文件名替换为 muguang-go-linux-arm64
curl -L -o muguang-go-linux-amd64 \
  https://github.com/zjccc1999/muguang-studio/releases/download/go-v1.0.2/muguang-go-linux-amd64
chmod +x muguang-go-linux-amd64
./muguang-go-linux-amd64 version
./muguang-go-linux-amd64 start --root "$HOME/muguang-studio"
```

- 浏览器访问 `http://127.0.0.1:8787`（无桌面环境可用 `--no-browser`，再通过局域网访问或 SSH 端口转发）。
- 数据与媒体在 `~/muguang-studio/runtime/data` 与 `~/muguang-studio/runtime/storage`；停止用 `./muguang-go-linux-amd64 stop --root "$HOME/muguang-studio"`。
- 后台运行可执行 `./muguang-go-linux-amd64 start --root "$HOME/muguang-studio" --no-browser >/tmp/muguang.log 2>&1 &`。需要开机自启时，建议用 systemd 服务或 Docker 部署。

### Docker

```sh
docker compose up -d --build
```

或直接拉取镜像运行：

```sh
docker run -p 8787:8787 -v muguang-data:/data ghcr.io/zjccc1999/muguang-studio:go-v1.0.2
```

也可以使用 `ghcr.io/zjccc1999/muguang-studio:latest`。仓库根目录的 [Dockerfile](Dockerfile) 与 [compose.yaml](compose.yaml) 使用同一镜像定义和持久卷 `/data`：数据与媒体保存在卷内的 `/data/data` 与 `/data/storage`，容器映射 `8787:8787`。升级时保留卷，拉取新镜像并重建容器即可。

> GHCR 镜像当前构建为 `linux/amd64`；Apple Silicon Mac 请使用上文 `--platform linux/amd64` 命令，或在本地用 `docker buildx build --platform linux/arm64 -t muguang-studio .` 构建原生 arm64 镜像。

## 管理后台与更新

管理员登录后，可在后台看到以下运行与费用信息：

- **配置目录与内存占用**：“系统设置”显示当前配置目录（默认 `<root>/runtime/data`），可调用本机文件管理器打开。内存数据在请求时从 Go 运行时 `runtime.MemStats` 采样：总占用 `memoryUsageMB`（`Sys`）、堆占用 `memoryHeapMB`（`HeapInuse`）、已分配 `memoryAllocMB`（`Alloc`），并附带协程数、Go 版本、CPU 数、OS/架构与 PID。刷新即重新采样，是瞬时运行统计，不是性能基准。
- **版本与更新**：显示当前版本、最新 Go Release、发行说明、匹配资产，并提供“立即检查更新”“下载更新”。更新渠道支持稳定版与尝鲜版；更新内容显示、更新按钮开关、检查间隔（30 分钟 / 1 小时 / 6 小时 / 24 小时）、自动检查、自动下载与自动重启均可保存。当前自动检查、自动下载与自动重启只保存偏好，不运行后台定时任务；实际检查与下载由后台按钮或 CLI 触发。下载只写入 `<数据目录>/updates/`，按 Release 提供的摘要校验 SHA-256，**不会替换正在运行的程序**；升级前请先 `stop` 再手动替换二进制，Docker 部署则拉取新镜像重建容器。
- **每集消耗**：在短剧项目列表点击“每集消耗”，数据来自 `GET /api/projects/{id}/costs`。按分集列出视频生成任务数、成功/失败/进行中/取消数、扣除算力、已退回算力、净消耗（算力与人民币），并汇总项目合计及可选的供应商实际成本。净消耗只统计视频生成任务的实际扣费，已退回部分不计入；`100 算力 = ¥1`，图片任务与尚未结算的估算费用不混入净消耗。

### 内置zhenzhen AI 与模型管理

- **默认渠道**：zhenzhen AI（`https://api.seedance.nz`，provider `seedance`）是内置默认渠道；首次安装或旧库升级会自动启用并设为默认，渠道 ID 写入 `default_channel_id`。API Key 从环境变量 `SEEDANCE_API_KEY` 加密导入，`SEEDANCE_BASE_URL` 可覆盖地址；未提供 Key 时渠道仍为默认，管理员在后台补填即可。
- **内置模型**：默认包含 10 个视频模型（HappyWan Standard、Seedance 2.5 Standard / Flash、Seedance 2.0 Fast / Mini、Seedance 2.0 / 2.5 满血折扣版 · 多模态参考、Seedance 2.6 Flash / Standard · 多模态参考、Muse Video）与 9 个图片模型（Banana 3 低价版 / Banana 3、Seedream 5.5 海外版 / Seedream 5.5 / Seedream 5.5 图生图、Qwen Image 2.1 Turbo、Image 2.6 低价版、Banana Pro 低价版、Kling 4.0 图片）。模型 ID 与站内 Key 已写入种子配置。
- **管理员可增删改**：在“API 渠道 → 编辑配置”中，视频模型与图片模型分栏管理，可逐项删除、修改 Key / API 模型 ID / 名称 / 参数，或添加新模型并保存。修改结果持久化到 SQLite；启动时不会再把管理员删掉的默认模型自动加回。为安全起见，图片模型不再允许 SVG 输出，旧库中的 SVG 选项会自动清理。

### 视频时长手动输入

- 视频创作台的「视频时长」不再是固定下拉：可直接键入整数秒，也可从输入框下拉的 `4..模型上限` 列表选择，或点击 4 / 5 / 10 / 15 / 20 / 30 / 45 秒快捷值（超过模型上限的快捷值自动隐藏）。
- 范围随模型自动判断：默认下限 4 秒，上限 15 秒的模型只能到 15，上限 30 秒到 30，HappyWan 等上限 45 秒到 45；前端和后端都会校验，拒绝 0–3、负数、小数和越界时长。
- 费用按实际选择的秒数计算；旧任务重试时若超过当前模型上限，会自动收敛到上限后计费。

### 手动保存与重新生成

- 视频创作台不再自动保存：修改标题、提示词、参考素材、模型或参数后，顶部显示「有未保存修改」，点击底部「保存提示词」按钮或按 `Ctrl+S` 才会写入当前片段；离开页面或关闭标签前会提示未保存修改。
- 首次点击「生成视频」会先自动保存当前片段，再提交生成；该片段已有生成记录后，主按钮自动变为「重新生成」。
- 生成后可继续修改提示词、模型、时长、分辨率等参数，点击「重新生成」会用当前填写（已保存或手动修改）的内容自动新建一个带编号后缀的片段（例如 `E21-F001` → `E21-F001-1`，再次生成依次为 `-2`）并提交生成，原片段及其成片保持不变。
- 失败任务仍可在右侧预览或片段列表中按原参数重试；分集的新增、重命名、删除均在项目文件夹页操作。

### 视频台分层结构

- 顶部导航「视频台」与「项目」「剧本工坊」分离：点击「视频台」先进入项目文件夹列表，点击项目进入分集文件夹，再点击某一集进入该集的片段创作台。
- 每个分集只显示自己的片段列表，顶部面包屑为「视频台 / 项目 / 当前分集」，可返回分集文件夹；剧本工坊保留在项目维度，不混入视频台的层级。
- 视频台卡片与分集文件夹会显示分集数、片段数、已生成数量和进度。

## 配置与环境变量

后端启动时会加载 `<root>/.env`（已存在的环境变量优先）；`APP_HOST`、`APP_DATA_HOME`、`DATA_DIR`、`STORAGE_DIR` 等启动期选项建议直接放在进程环境中。不要将真实密钥写入命令行参数、源码或仓库。

| 变量 | 说明 |
| --- | --- |
| `APP_HOST` | 监听地址，`muguang start` 依次回退 `HOST`、`127.0.0.1`。后台“允许局域网访问”默认开启并监听 `0.0.0.0`；在后台关闭（或设置 `lan_enabled=false`）后仅监听回环。 |
| `APP_PORT` | 首选端口回退；优先级为 `--port` > `MUGUANG_PORT` > `APP_PORT` > `.env` 中的 `APP_PORT` > `8787`。 |
| `APP_DATA_HOME` | 数据根目录；设置后数据与媒体默认位于 `<APP_DATA_HOME>/data`、`<APP_DATA_HOME>/storage`。未设置时使用 `<root>/runtime/data` 与 `<root>/runtime/storage`。 |
| `DATA_DIR` / `STORAGE_DIR` | 分别覆盖数据目录（SQLite、`master.key`、`updates`）与媒体目录，优先于由 `APP_DATA_HOME` 推导的路径。 |
| `APP_SECRET` | 渠道密钥加密的主密钥材料（至少 16 字符）；未设置或过短时回退到 `<数据目录>/master.key`。 |
| `SEEDANCE_API_KEY` | zhenzhen AI（`https://api.seedance.nz`）的 API Key；首次种子时加密写入内置默认渠道，也可在后台“API 渠道”补填或修改。 |
| `SEEDANCE_BASE_URL` | zhenzhen AI 上游地址覆盖；默认 `https://api.seedance.nz`。 |
| `APP_ADMIN_EMAIL` / `APP_ADMIN_PASSWORD` | 首次初始化管理员的邮箱与密码（默认 `admin@zjccc` / `zjccc`），仅在首次建库时生效。 |
| `OUTBOUND_PROXY` | 模型请求的默认 HTTP/HTTPS 代理。优先级：渠道代理 > 后台出站代理设置 > 该变量。 |
| `MUGUANG_UPDATE_PROXY` | 版本更新检查与下载的代理回退（支持 `http://`、`https://`、`socks5://`、`socks5h://`）；优先级：后台「版本更新代理」> 后台「全局出站代理」> 该变量 > 系统环境代理。 |
| `TRUST_PROXY` | 非空时信任 `X-Forwarded-For` 首个地址作为客户端 IP；仅在可信反向代理之后开启。 |
| `PUBLIC_BASE_URL` | 对外访问基址，参与 Cookie 会话的同源写请求校验；反向代理或自定义域名时设置。 |
| `MUGUANG_GITHUB_TOKEN` | 检查和下载 GitHub Release 的可选读取令牌；依次回退 `GITHUB_TOKEN`、`GH_TOKEN`、`gh auth`、`git credential`，不会打印到日志。 |
| `MUGUANG_ROOT` / `MUGUANG_NO_BROWSER` | `--root` 的默认值 / 设为 `1` 时禁止自动打开浏览器或独立应用窗口（Windows 托盘仍常驻）。 |
| `MUGUANG_TRAY` | Windows 默认已启用托盘；设为 `1` 等同 `--tray`（兼容），设为 `0` 关闭默认托盘并回退普通前台。非 Windows 设为 `1` 会提示并回退前台。 |
| `MUGUANG_NO_TRAY` | 设为 `1` 关闭 Windows 默认桌面托盘，等同 `--no-tray`；命令行开关优先。 |

`MUGUANG_UPDATE_REPO`、`MUGUANG_GITHUB_API` 可覆盖更新仓库与 GitHub API 基址；完整变量、端口与路径优先级见 [Go 运行时与使用指南](docs/go-runtime.md)。

## 安全与数据

- **本地数据**：SQLite（WAL 模式）与媒体文件保存在本机。停止服务后同时备份数据目录、媒体目录与 `<数据目录>/master.key`（或你的 `APP_SECRET`）；丢失密钥后已保存的渠道 API Key 无法解密。Docker 部署备份持久卷 `/data`。
- **凭据保护**：渠道 API Key 以 AES-256-GCM 在本机加密存储，只显示掩码提示；登录密码用 scrypt 加盐哈希，会话 Cookie 为 `HttpOnly`、`SameSite=Lax`。Agent API Key 只以 SHA-256 哈希入库，明文仅在创建时返回一次。
- **数据可见范围（共享工作台）**：本实例是单工作区模型，**所有账号共享同一份数据可见性**——任意登录用户都能在列表与详情中看到全部项目、剧本、分镜、素材与生成记录（含提示词与技能输出）。写操作按所有者隔离：取消、重试、删除等只允许任务所有者或管理员执行，越权返回 403。因此「谁能登录这个实例」等于「谁能读到全部内容」；需要按人隔离数据的部署，应在网络层限制可访问来源，或先改造为多租户模型。
- **Agent API 权限**：`read` 用于读取能力、项目、素材和任务；`write` 用于修改项目、剧本、分镜与素材（含批量上传）；`generate` 用于提交视频/图片/技能生成及取消、重试。生成类请求必须携带 8–128 字符的 `Idempotency-Key`；不开放删除操作；每个 Key 限流 180 次/分钟。
- **CORS / CSRF**：服务不放开跨域资源共享；带登录 Cookie 的写请求若携带 `Origin`，只接受同源或 `PUBLIC_BASE_URL` / 后台 `publicBaseUrl` 声明的来源，否则返回 403。Bearer 方式的 Agent API 不走该 Cookie 规则。局域网访问默认开启（监听 `0.0.0.0`），所有设备仍需登录；管理员可在后台关闭“允许局域网访问”切回仅本机监听。应用不会修改系统防火墙或路由器映射，首次局域网访问请放行系统防火墙端口并尽快修改默认管理员密码。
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

前端源码与构建脚本位于 [frontend/](frontend/)（React + Vite，仅用于生成 Go 版内嵌前端；旧 Node 后端已归档，不再维护）。完整带界面的构建由仓库根 [scripts/build-go-frontend.mjs](scripts/build-go-frontend.mjs) 在开发环境执行 `npm ci` / `npm run build` 生成 `webdist/dist`，再执行 `CGO_ENABLED=0 go build -trimpath -o muguang ./cmd/muguang`。`webdist/dist` 不入库；仅执行 `go build` 可编译后端，但在缺少 `webdist/dist/index.html` 时页面会返回 404，`/api/*` 仍可用。仓库内已提交的 `webdist/skills-data` 是内置技能数据，和前端一起由 `//go:embed all:webdist` 打进二进制。

- **发布流水线**：推送 `go-v*` 标签会触发 GitHub Actions，执行 Go 测试、六平台（Windows / Linux / macOS × amd64 / arm64）交叉编译，发布 GitHub Release 与 `SHA256SUMS.txt`，并构建、推送 GHCR 镜像。当前版本 `1.0.2`，标签 `go-v1.0.2`。
- **接口契约**：运行后访问 `GET /api/openapi.json` 获取 OpenAPI；健康检查为 `GET /api/health`。

## 文档

- [Go 运行时与使用指南](docs/go-runtime.md)：完整 CLI、目录结构、环境变量、后台设置、更新校验、Agent API、安全与故障排查。
- [Dockerfile](Dockerfile) 与 [compose.yaml](compose.yaml)：容器构建、卷与运行配置。
- [GitHub Release go-v1.0.2](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v1.0.2)：六平台资产与校验文件。
