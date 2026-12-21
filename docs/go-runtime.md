# 幕光 Studio（Go 版）使用与运行指南

> 完整的本地 AI 短剧工作台：单个 Go 二进制内嵌 React 前端、内置技能数据、HTTP 后端、SQLite 数据访问、渠道与生成任务 Worker、更新检查及 Agent API。模型调用使用你自行配置的渠道。

- **版本**：`1.0.1`，发布标签 `go-v1.0.1`；后续版本使用 `go-vMAJOR.MINOR.PATCH`。
- **平台**：Windows / Linux / macOS × amd64 / arm64；容器镜像支持 `linux/amd64` 与 `linux/arm64`。
- **约定**：命令以仓库根目录或二进制所在目录为基准；Linux / macOS 使用 `./muguang`，Windows 可执行文件名为 `muguang.exe`。下文统一写作 `muguang`。

## 1. 快速开始与 CLI

### 下载并启动

从 GitHub Release `go-v1.0.1` 下载匹配平台的 `muguang-go-<os>-<arch>`（Windows 带 `.exe`），按同页 `SHA256SUMS.txt` 校验后运行：

```sh
chmod +x muguang-go-linux-amd64
./muguang-go-linux-amd64 start --root /path/to/muguang-data --port 8787
```

Windows PowerShell 示例：

```powershell
.\muguang-go-windows-amd64.exe start --root .\muguang-data --port 8787
```

服务默认监听 `http://127.0.0.1:8787`，健康后自动打开浏览器，并持续在前台运行直到 `Ctrl+C` 或 `SIGTERM`。日志同时写入标准输出与 `<root>/runtime/logs/server.log`。Windows 上 `muguang` / `muguang start` 默认进入桌面托盘模式（系统托盘 + 独立应用窗口 + 右键菜单），无需 `--tray`；`--no-tray` 可回退普通前台 + 默认浏览器模式，`--no-browser` 或 `MUGUANG_NO_BROWSER=1` 只驻留托盘、不自动开窗。非 Windows 平台保持普通前台 + 默认浏览器模式。详见下文 [Windows 桌面托盘模式](#windows-桌面托盘模式)。

首次建库时创建管理员：默认邮箱 `admin@zjccc`、密码 `zjccc`，可由 `APP_ADMIN_EMAIL`、`APP_ADMIN_PASSWORD` 覆盖，姓名可由 `APP_ADMIN_NAME` 覆盖（默认“管理员”）。密码少于 5 个字符会初始化失败。未通过 `APP_ADMIN_PASSWORD` 覆盖密码时，首次凭据写入 `<数据目录>/initial-admin.txt`；登录后请修改密码并清理该文件。新账号会分配 4–8 位数字用户 ID，管理员可在成员管理中修改。

### 命令一览

| 命令 | 作用 |
| --- | --- |
| `muguang` 或 `muguang start [--root DIR] [--port N] [--no-browser] [--no-tray] [--tray]` | 在当前进程内启动完整后端并阻塞运行。Windows 默认进入系统托盘并打开独立应用窗口；`--no-tray` 回退普通前台 + 默认浏览器，`--no-browser` 只驻留托盘。非 Windows 默认普通前台 + 默认浏览器。 |
| `muguang status [--root DIR] [--json]` | 读取运行状态与 `/api/health`；仅 `healthy` 时退出码为 0。 |
| `muguang stop [--root DIR]` | 停止该根目录记录并校验归属的受管实例，清理运行记录。 |
| `muguang version` | 输出 Go 版版本号。 |
| `muguang check-update [--json] [--repo OWNER/REPO] [--api-base URL]` | 检查稳定 Go Release 与当前平台资产；只检查，不下载、不替换。 |
| `muguang help` | 输出完整帮助。 |

兼容的顶层开关：`--stop`、`--status`、`--help`、`-h`、`--version`、`-version`。

`check-update --json` 输出字段包括 `currentVersion`、`latestVersion`、`tag`、`releaseName`、`releaseUrl`、`publishedAt`、`notes`、`updateAvailable`、`downloadUrl`、`assetName`、`assetSha256`；没有可用稳定 Go 发行版时返回 `updateAvailable: false` 并以 0 退出。错误诊断写入标准错误。

### 根目录、端口与进程规则

- **根目录**：`--root DIR` > `MUGUANG_ROOT` > 可执行文件所在目录。将二进制放到任意目录即可把该目录作为根；在仓库根目录直接运行则使用 `<仓库>/runtime`。
- **端口**：非 0 的 `--port` > 有效的 `MUGUANG_PORT` > `APP_PORT` > `<root>/app/.env` 中的 `APP_PORT` > `<root>/.env` 中的 `APP_PORT` > `8787`。环境与文件中的值须为 1–65535 的纯十进制数字；无效首选端口回退 `8787`。首选端口被占用时，从首选值向后搜索最多 50 个端口（不超过 65535），实际端口写入 `<root>/runtime/run/server.port`。
- **重复启动**：同一根目录已有受管且健康的实例时，`start` 输出已有地址并返回 0，不重复启动；Windows 默认托盘启动或 `start --tray` 也沿用该逻辑，允许自动打开时打开普通默认浏览器，不会接管已有托盘或另开独立窗口。记录进程存活但健康检查失败时报错并返回 1，不会终止旧进程。
- **停止**：`stop` 只处理当前根目录运行记录中、通过名称或健康端点确认归属的 Go 后端进程；不会扫描或批量终止其他进程。无存活实例时清理陈旧记录并返回 0。Windows 使用进程终止与 `taskkill /T /F` 回退；Unix 先发送 `SIGTERM`，超时后 `SIGKILL`。
- **后台常驻**：`start` 本身不 fork 到后台。长期运行请交给 systemd、Windows 任务计划、外部进程管理器或容器（`restart: unless-stopped`）。

退出码：`0` 成功、健康或显示帮助；`1` 操作失败、状态不健康或检查更新失败；`2` 未知命令、未知参数或多余位置参数。

### Windows 桌面托盘模式

Windows 上 `muguang` / `muguang start` 默认就是桌面托盘模式：系统托盘 + 独立应用窗口 + 右键菜单，无需手动加 `--tray`；直接双击 exe 也等同 `start`。

```powershell
# Windows 默认：系统托盘 + 独立应用窗口（无需 --tray）
.\muguang.exe start

# 只驻留托盘，不自动打开独立窗口
.\muguang.exe start --no-browser

# 关闭桌面托盘，回退普通前台 + 默认浏览器模式
.\muguang.exe start --no-tray
$env:MUGUANG_TRAY = '0'; .\muguang.exe start
$env:MUGUANG_NO_TRAY = '1'; .\muguang.exe start

# 兼容旧用法：显式启用（Windows 默认已启用）
.\muguang.exe start --tray
$env:MUGUANG_TRAY = '1'; .\muguang.exe start
```

- **启用条件与优先级**：Windows 默认启用桌面托盘。`--no-tray`、`--tray=false`、`MUGUANG_TRAY=0` 或 `MUGUANG_NO_TRAY=1` 关闭默认托盘，回退普通前台 + 默认浏览器模式；`--tray` 与 `MUGUANG_TRAY=1` 保留为显式启用（兼容旧脚本）。命令行开关优先于环境变量；显式关闭优先于显式开启（例如 `--no-tray` 覆盖 `MUGUANG_TRAY=1`，`--tray` 覆盖 `MUGUANG_TRAY=0` / `MUGUANG_NO_TRAY=1`）。Linux / macOS 默认保持普通前台模式；显式使用 `--tray` 或 `MUGUANG_TRAY=1` 时会在 stderr 输出 `--tray is only supported on Windows; falling back to foreground mode`，按普通前台模式继续启动；`--no-tray`、`MUGUANG_TRAY=0`、`MUGUANG_NO_TRAY=1` 在非 Windows 上静默保持普通前台。`start --help` 只打印帮助，不启动服务、托盘或浏览器；`version` / `status` / `stop` / `check-update` 不受影响。
- **启动顺序**：Go 后端先写入原有 `runtime/run` 记录并开始监听；待 `/api/health` 返回健康后，注册托盘图标、气泡提示「幕光 Studio 已在托盘运行」，再按是否需要自动打开独立应用窗口。默认自动打开独立窗口；`--no-browser` 或 `MUGUANG_NO_BROWSER=1` 仅抑制自动开窗，托盘仍常驻，可随时从菜单打开。
- **独立应用窗口**：优先查找并启动 Edge（`msedge.exe`）或 Chrome（`chrome.exe`）——常见安装位置为 `Program Files (x86)`、`Program Files`、`ProgramW6432`、`LOCALAPPDATA` 下的 `Microsoft\Edge\Application`、`Google\Chrome\Application`，最后查 `PATH`。启动参数为 `--app=<url> --user-data-dir=<root>\runtime\desktop-profile --no-first-run --no-default-browser-check --window-size=1440,900 --disable-background-mode`。配置目录在 `<root>/runtime/desktop-profile`，与用户日常浏览器隔离，可随时删除（服务停止时）。浏览器窗口属于独立进程树；找不到浏览器或启动失败时回退 `openBrowser` 打开默认浏览器，此时托盘仍可用，但“隐藏到托盘”为 no-op，无法隐藏默认浏览器窗口。
- **托盘交互**：左键双击图标等同菜单「打开幕光工作室」；右键菜单包含「打开幕光工作室」「隐藏到托盘」「退出并停止服务」。
  - **打开幕光工作室**：若本应用窗口已存在（包括被隐藏），用 `ShowWindow(SW_SHOW)`（最小化时 `SW_RESTORE`）并 `SetForegroundWindow`；若用户已点窗口关闭按钮，旧句柄失效，则用同一隔离 profile 重新启动窗口。若已关闭但浏览器进程短暂残留，会等待并清理仅属于本应用的残留进程后重开。
  - **隐藏到托盘**：`ShowWindow(SW_HIDE)` 仅隐藏本应用启动的窗口，后端、托盘图标与后台任务继续运行；没有可用窗口时 no-op。Windows 不提供受支持的“拦截任意外部浏览器窗口关闭按钮”机制，因此点击窗口 X 只关窗口，服务继续常驻。
  - **退出并停止服务**：先关闭本应用启动的窗口——对属于本应用进程树的 `Chrome_WidgetWin_*` 顶层窗口 `PostMessage(WM_CLOSE)`，宽限等待（约 3 秒）；仍存活的进程仅在重新读取并核对 **PID + 创建时间 + 映像名** 后才 `TerminateProcess`（只处理启动浏览器后记录的根进程及同映像子进程，绝不会结束日常 Edge/Chrome 或其他窗口）；随后 `cancel()` 后端 context、等待 `app.Run` 的 HTTP 优雅关闭与 `app.Close`，清理 `runtime/run` 文件，`muguang start` 以 0 退出。
- **外部取消**：`Ctrl+C` / `SIGTERM`（context 取消）或后端意外退出通过 `Options.Done` 投递私有窗口消息唤醒托盘循环，不调用 `OnQuit`，由 `runBackendWithTray` 统一关闭应用窗口、取消并等待后端、删除托盘图标与窗口类后退出。托盘消息窗口为隐藏顶层窗口，收到 `TaskbarCreated` 会重新 `NIM_ADD`；退出时先 `NIM_DELETE`，再 `DestroyWindow`、`UnregisterClassW`、`DestroyIcon`（仅自加载图标）。
- **实现位置**：`internal/desktop`（纯 Go、无 cgo，不依赖外部图标/资源文件）：`tray_windows.go` 负责 `Shell_NotifyIconW`、隐藏消息窗口、`TrackPopupMenu` 菜单与 `GetMessageW/DispatchMessageW` 消息循环，`appwindow_windows.go` 负责 Edge/Chrome 查找、独立 profile 启动、`EnumWindows` 窗口发现、进程创建时间校验与安全关闭；`tray_other.go` / `appwindow_other.go` 在非 Windows 返回 `ErrUnsupported`。托盘会话的 `Options` 提供 `Title/URL/Root/IconPath`、`Done` 与 `OnReady/OnOpen/OnHide/OnQuit` 回调。
- **已知限制**：同一根目录已有健康实例时，默认托盘启动或 `start --tray` 沿用“already running”逻辑（输出地址并返回 0；允许自动打开时打开普通默认浏览器，而不是接管已有托盘或另开独立窗口），不会为已有实例接管托盘或重启。`muguang stop` 仍按既有受管进程规则直接终止托盘进程（强杀不会执行菜单退出回调，可能留下本应用启动的独立浏览器进程，需要手动关闭）；日常退出请优先使用托盘菜单或 `Ctrl+C`。Windows 双击/命令行启动仍会保留控制台窗口显示日志，关闭控制台窗口或 `Ctrl+C` 会停止服务。无交互桌面会话中 Shell 可能不显示图标，但进程仍正常提供 HTTP 服务；气泡通知受 Windows 通知设置/专注助手影响。`runtime/desktop-profile` 是可再生的隔离浏览器配置，不属于业务数据备份范围。

## 2. 运行目录与备份

默认布局：

```text
<root>/
└── runtime/
    ├── run/
    │   ├── server.pid          # 受管后端 PID
    │   ├── server.port         # 实际监听端口
    │   └── server.started      # 启动时间戳（纳秒）
    ├── logs/
    │   └── server.log          # 标准输出与错误，追加写入
    ├── desktop-profile/        # Windows 桌面托盘模式：独立浏览器配置（可再生，可删除）
    ├── data/                   # 配置与数据目录（可由 DATA_DIR 覆盖）
    │   ├── muguang.db          # SQLite 数据库（WAL 模式）
    │   ├── master.key          # 本地加密主密钥（未用 APP_SECRET 时生成）
    │   ├── initial-admin.txt   # 首次管理员凭据（默认密码时写入）
    │   └── updates/            # Go Release 更新包下载暂存
    └── storage/                # 媒体目录（可由 STORAGE_DIR 覆盖）
        ├── uploads/
        ├── outputs/
        ├── thumbs/
        ├── tmp/
        ├── covers/
        └── audio/
```

- 设置 `APP_DATA_HOME=<home>` 后，数据目录默认变为 `<home>/data`，媒体目录变为 `<home>/storage`；`DATA_DIR`、`STORAGE_DIR` 可分别覆盖。`runtime/run` 与 `runtime/logs` 仍在 `<root>/runtime` 下。
- 管理员“系统设置”显示的**配置目录**就是数据目录，默认 `<root>/runtime/data`。
- 停止服务后再备份数据目录、媒体目录以及 `master.key`（或你的 `APP_SECRET`）。若丢失主密钥，数据库中已加密的渠道 API Key 无法解密。
- `.env`、`runtime/`、`data/`、`storage/`、`logs/`、`*.db`、`*.key`、`initial-admin.txt` 等运行数据与凭据不应提交到 Git，也不应打入发布包。

## 3. 环境变量

| 变量 | 说明 |
| --- | --- |
| `MUGUANG_ROOT` | 默认根目录；`--root` 优先。 |
| `MUGUANG_PORT` | 首选端口；非 0 的 `--port` 优先于它。 |
| `APP_PORT` | 端口回退，优先级低于 `MUGUANG_PORT`、高于 `.env` 与 `8787`。 |
| `APP_HOST` / `HOST` | 监听地址；`muguang start` 依次取 `APP_HOST`、`HOST`、`127.0.0.1`。后台“允许局域网访问”默认开启：未显式关闭时监听 `0.0.0.0`，在后台关闭（`lan_enabled=false`）后仅监听回环。 |
| `MUGUANG_NO_BROWSER` | 设为 `1` 等同 `--no-browser`，只关闭自动打开浏览器或独立应用窗口；Windows 托盘仍常驻。 |
| `MUGUANG_TRAY` | Windows 默认已启用托盘；设为 `1` 等同 `muguang start --tray`（兼容），设为 `0` 关闭默认托盘并回退普通前台。非 Windows 设为 `1` 会提示并回退前台。 |
| `MUGUANG_NO_TRAY` | 设为 `1` 关闭 Windows 默认桌面托盘，等同 `--no-tray`；命令行开关优先于环境变量。 |
| `APP_ENV_FILE` | 指定后端加载的 `.env` 文件；默认 `<root>/.env`。已存在的进程环境变量不会被覆盖。 |
| `APP_DATA_HOME` | 数据根目录；推导出 `<home>/data` 与 `<home>/storage`，可被下两项分别覆盖。 |
| `DATA_DIR` | 数据目录的显式覆盖（SQLite、`master.key`、`updates` 等）。 |
| `STORAGE_DIR` | 媒体目录的显式覆盖（上传、输出、缩略图、音频等）。 |
| `APP_SECRET` | 渠道密钥加密的主密钥材料；长度至少 16 字符才生效，否则读取或生成 `<数据目录>/master.key`。 |
| `APP_ADMIN_EMAIL` / `APP_ADMIN_PASSWORD` / `APP_ADMIN_NAME` | 首次建库管理员的邮箱、密码、姓名；只对首次初始化生效。 |
| `OUTBOUND_PROXY` | 模型请求的默认出站代理；仅接受 `http://` / `https://` 代理地址，未写协议时按 `http://` 处理。首次初始化写入后台设置 `outbound_proxy`。 |
| `TRUST_PROXY` | 非空时信任 `X-Forwarded-For` 的首个地址作为客户端 IP；未设置时只使用 TCP 对端地址。只应在可信反向代理之后开启。 |
| `PUBLIC_BASE_URL` | 对外访问基址；参与 Cookie 会话的同源写请求校验，也用于需要公开回调地址的渠道请求。 |
| `COOKIE_SECURE` | 设为 `1` 时登录 Cookie 追加 `Secure` 属性；请只在 HTTPS 访问时开启。 |
| `MUGUANG_GITHUB_TOKEN` | 检查/下载 GitHub Release 的可选读取令牌；之后依次回退 `GITHUB_TOKEN`、`GH_TOKEN`、`gh auth token`、本机 `git credential`。令牌不会打印或写入日志。 |
| `MUGUANG_UPDATE_REPO` | 更新检查仓库，默认 `zjccc1999/muguang-studio`；CLI 的 `--repo` 可覆盖。 |
| `MUGUANG_GITHUB_API` | GitHub API 基址，默认 `https://api.github.com`；CLI 的 `--api-base` 可覆盖。 |
| `MUGUANG_UPDATE_PROXY` | 版本更新检查/下载的代理回退，支持 `http://`、`https://`、`socks5://`、`socks5h://`；优先级低于后台「版本更新代理」与「全局出站代理」。 |

优先级说明：

- `APP_HOST`、`APP_DATA_HOME`、`DATA_DIR`、`STORAGE_DIR` 属于启动期选项，CLI 会在加载 `<root>/.env` 之前读取它们，请直接放在进程环境中或由容器注入；如果只写在 `<root>/.env` 中，不会改变 CLI 的监听地址与目录选择。CLI 从 `.env` 文件额外解析的是 `APP_PORT`。
- 出站代理：渠道自身的 `proxy_url` > 后台设置 `outboundProxy` > `OUTBOUND_PROXY`。版本更新（检查 Release 与下载更新包）单独使用 `updateProxy`：后台「版本更新代理」> 后台「全局出站代理」> `MUGUANG_UPDATE_PROXY` > 系统环境代理（如 `HTTPS_PROXY`）；均未配置时直连。
- 校验脚本的 `MUGUANG_VERIFY_ONLINE=1` 只影响验收脚本是否执行联网更新检查，不影响服务运行。

不要把真实 token、API Key 或密码写入命令行参数、源码、文档或仓库。

## 4. 管理后台：系统设置与用量

### 4.1 配置目录与内存占用

- `GET /api/admin/settings` 返回 `settings`、`retention`、`network`、`channels`、`runtime`、`storage`。其中 `runtime.configDir` 与 `storage.configDir` / `storage.dataDir` 指向当前配置目录，`storage.storageDir` 指向媒体目录，`storage.dbFile` 指向 SQLite 文件。
- 页面“配置目录与内存占用”可显示这些路径并刷新采样。`runtime.memory` 在每次请求时读取 Go `runtime.MemStats`：
  - `memoryUsageMB`：`Sys`，Go 运行时从系统取得的内存总量；
  - `memoryHeapMB`：`HeapInuse`；
  - `memoryAllocMB`：`Alloc`；
  - `memorySource`：`"go_runtime"`；
  - 另有 `goroutines`、`goVersion`、`cpus`、`os`、`arch`、`pid`。
  这些是瞬时运行统计，不代表性能基准或承诺。
- “打开目录”调用 `POST /api/admin/open-config-dir`，按平台使用 `explorer.exe`、`open` 或 `xdg-open`。无桌面会话或缺少 `xdg-open` 时返回错误，服务本身不受影响。

### 4.2 每集消耗

管理员在短剧项目列表点击“每集消耗”，对应 `GET /api/projects/{id}/costs`（需要登录）。响应包含 `project`、`currency: "CNY"`、`creditsPerYuan: 100`、`episodes`、`totals`、`note`。

每个分集条目包含：`id`、`projectId`、`number`、`title`、`shotCount`、`generationCount`、`succeededCount`、`failedCount`、`activeCount`、`canceledCount`、`creditsCharged`、`creditsRefunded`、`netCredits`、`netYuan`、`costYuan`、`estimatedCredits`、`estimatedYuan`，以及存在供应商实际成本时的 `providerActualCost`。`totals` 汇总分集数、任务数、成功/失败/进行中数量、扣除算力、已退回算力、净算力、净人民币、估算算力/人民币与可选供应商实际成本。

统计口径：

- 仅统计视频生成任务（`generations`）的实际扣费，并按分集汇总；没有生成任务的分集也会列出零值。
- `creditsRefunded` 为已退回任务的原扣费，`netCredits` 为未退款任务扣费之和，即 `creditsCharged - creditsRefunded`；已退回部分不计入净消耗。
- `100 算力 = ¥1.00`，`netYuan`、`costYuan` 均为 `netCredits / 100` 四舍五入到两位小数。
- `estimatedCredits` / `estimatedYuan` 来自 `cost_estimate`，只作估算展示，不混入净消耗；图片任务不在该统计内。
- `activeCount` 统计 `queued`、`submitting`、`processing`；`canceledCount` 统计 `canceled`。供应商实际成本只在存在非空 `actual_cost` 时返回。

### 4.3 其他后台能力

后台还提供站点信息、默认创作参数、公开访问地址、出站代理、局域网访问开关、生成产物与日志保存期限、渠道与 LLM 渠道管理及连通测试、用户管理、提示词模板、技能编辑、Agent Key、日志与 IP 归属地查询等。产物与日志保存期限支持 7、15、30、90、365 天或永久（0），默认各 30 天；首次初始化、启用或缩短期限后有 24 小时宽限，清理分批执行，不删除运行中的任务。

### 4.4 内置真真 AI 与模型增删改

- 内置渠道为「真真 AI · Seedance」，Base URL 默认 `https://api.seedance.nz`，provider 为 `seedance`；`SEEDANCE_API_KEY` 会在首次种子时加密写入，`SEEDANCE_BASE_URL` 可覆盖地址。首次安装或旧库升级会自动把该渠道设为启用与默认渠道，并在设置中写入 `default_channel_id`。
- 默认视频模型：HappyWan Standard、Seedance 2.5 Standard、Seedance 2.5 Flash、Seedance 2.0 Fast、Seedance 2.0 Mini；默认图片模型：Banana 3 低价版、Banana 3、Seedream 5.5 海外版、Seedream 5.5、Qwen Image 2.1 Turbo、Image 2.6 低价版、Banana Pro 低价版。
- 管理员在“API 渠道 → 编辑配置”里可对视频模型与图片模型逐项删除、修改（Key、API 模型 ID、显示名、参数等）或新增，并保存到 `channels.models_json`。启动迁移只在首次启用时设置默认渠道，不会把管理员已删除的模型重新加回。
- 图片模型只接受 `png / jpeg / webp / gif` 输出格式；SVG 输出已从模型选项和旧库配置中移除，媒体路由也不会以内联活动文档方式提供 SVG/HTML/XML。

## 5. 更新机制

### 5.1 命令行检查

`muguang check-update [--json]` 只匹配稳定标签 `go-vX.Y.Z` 的 GitHub Release，忽略 draft；CLI 固定只检查稳定版。选择版本最高且与当前 `GOOS/GOARCH` 匹配的资产（`muguang-go-<os>-<arch>[.exe]`），输出当前版本、最新版本、标签、Release 链接、发布说明与资产信息。没有稳定 Go 发行版时提示“无可用 Go 发行版”并返回 0。`check-update` 不下载、不替换二进制。

### 5.2 后台“版本与更新”

- `POST /api/admin/updates/check`：按后台保存的渠道检查。`stable` 仅正式 Go Release；`beta` 允许 prerelease，仍忽略 draft。响应包含 `currentVersion`、`latestVersion`、`tag`、`releaseName`、`releaseUrl`、`publishedAt`、`notes`、`updateAvailable`、`assetName`、`downloadUrl`、`assetSha256`、`channel`。
- `POST /api/admin/updates/download`：仅当发现可用更新且当前平台有匹配资产、Release 提供合法 64 位 SHA-256 摘要时下载。下载 URL 必须是 HTTPS 且主机属于 GitHub 发布域名集合；文件写入 `<数据目录>/updates/<资产名>`，上限 512 MiB；下载完成后、保存为正式文件前按摘要校验 SHA-256。已有同摘要文件时直接返回 `alreadyDownloaded: true`。
- **下载不会停止服务、替换二进制或重启。** 需要升级时先 `muguang stop --root <dir>`，备份并把下载文件与 Release 的 SHA-256 校验后手动替换二进制，再 `start`。Docker 部署拉取新镜像并重建容器即可，数据卷保持不变。

后台可保存的更新偏好：

| 字段 | 取值 | 默认值 |
| --- | --- | --- |
| `updateChannel` | `stable` / `beta` | `stable` |
| `updateNotesMode` | `before` / `always` / `never` | `before` |
| `updateButtonEnabled` | 布尔值，是否显示更新按钮 | `true` |
| `autoCheckUpdates` | 布尔值 | `false` |
| `updateCheckIntervalMinutes` | `30` / `60` / `360` / `1440` | `360` |
| `autoDownloadUpdates` | 布尔值 | `false` |
| `autoRestartAfterUpdate` | 布尔值 | `false` |

**当前实现会持久化这些偏好并将渠道用于手动检查，但没有后台定时器执行自动检查、自动下载或自动重启；它们只保存偏好。** 替换正在运行的程序仍需按上面的手动步骤进行。后台响应还包含 `downloadOnly: true`、`currentVersion`、`updatesDir`、`lastCheckAt`、`latestVersion`、`lastError`、`lastDownloadPath`。

## 6. Docker 与镜像

仓库根 [Dockerfile](../Dockerfile) 为多阶段构建：先在前端构建阶段生成 React 产物，再用 `golang:1.26-bookworm` 以 `CGO_ENABLED=0` 编译 Go 二进制，并将前端与 `webdist/skills-data` 通过 `go:embed` 打入最终二进制。运行镜像基于 `debian:bookworm-slim`，仅包含运行时证书、时区数据、`curl` 与二进制，以 UID/GID `1000:1000` 的非 root 用户运行。

镜像默认配置：

- 工作目录 `/data`，`VOLUME ["/data"]`，`EXPOSE 8787`。
- 环境变量：`APP_DATA_HOME=/data`、`DATA_DIR=/data/data`、`STORAGE_DIR=/data/storage`、`APP_HOST=0.0.0.0`、`APP_PORT=8787`、`MUGUANG_NO_BROWSER=1`。
- 入口：`muguang`，默认参数 `start --root /data --port 8787 --no-browser`。
- 健康检查：`curl -fsS http://127.0.0.1:8787/api/health`，间隔 30 秒、超时 5 秒、重试 3 次、启动宽限 20 秒。
- 持久卷 `/data` 内保存配置与数据（`/data/data`）、媒体（`/data/storage`）及运行文件与日志（`/data/runtime`）。使用默认密码时，首次凭据文件位于 `/data/data/initial-admin.txt`。

使用 Compose：

```sh
docker compose up -d --build
docker compose ps
docker compose logs -f muguang
docker compose down
```

[compose.yaml](../compose.yaml) 定义服务 `muguang`，镜像名 `ghcr.io/zjccc1999/muguang-studio:latest`，`restart: unless-stopped`，映射 `8787:8787`，挂载命名卷 `muguang-data:/data`，并设置 `TZ=Asia/Shanghai` 及上述容器环境变量。`docker compose down` 不删除命名卷；需要清空数据时才显式删除卷。

直接运行发布镜像：

```sh
docker run -d --name muguang-studio -p 8787:8787 -v muguang-data:/data \
ghcr.io/zjccc1999/muguang-studio:go-v1.0.1
```

`ghcr.io/zjccc1999/muguang-studio:latest` 同样可用；若 GHCR 包为私有，先执行 `docker login ghcr.io`。镜像构建目标为 `linux/amd64` 与 `linux/arm64`。升级时保留卷，拉取新标签后重建容器；升级前停止旧容器并备份卷。若用宿主机目录绑定挂载 `/data`，需确保 UID/GID 1000 可写。

## 7. Agent API 与 OpenAPI

- HTTP API 契约：运行后读取 `GET /api/openapi.json`；健康检查 `GET /api/health`。
- Agent 入口：`/api/agent/v1`，使用 `Authorization: Bearer mgk_...`。Agent Key 只接受 Bearer，不接受管理员登录 Cookie。Key 在创建时只返回一次完整明文，数据库只保存 SHA-256 哈希、前缀、权限与可选过期时间；撤销后立即失效。
- 登录用户通过 `GET/POST /api/agent-keys` 管理自己的 Key，`DELETE /api/agent-keys/{id}` 撤销；管理员可用 `/api/admin/agent-keys` 并传 `userId` 为指定用户签发。创建时未指定 `scopes` 则默认 `["read","write"]`，至少需要一个有效权限。
- 每个 Key 限流 180 次/分钟，超限返回 `429` 与 `Retry-After`，响应头含 `X-RateLimit-Limit: 180`。
- `GET /api/agent/v1/capabilities`（需要 `read`）返回版本、所属用户短数字 ID、`scopes`、`deletion: false`、`openapi` 路径与生成任务要求。

| 权限 | 范围 |
| --- | --- |
| `read` | `GET /capabilities`、`/openapi.json`、`/config`、`/skills`、`/channels`、`/dashboard`，以及项目、素材、视频任务、图片任务、技能运行记录的读取。 |
| `write` | 创建或修改项目；修改分集、镜头、素材；复制镜头；上传/保存素材（含 `assets/batch` 批量上传）；上传或修改剧本；把图片任务结果另存为素材。 |
| `generate` | 创建视频任务、图片任务、项目技能任务，以及取消、重试这些任务。 |

### 幂等与批量上传

- 以下 POST 必须携带 `Idempotency-Key` 请求头，格式为 8–128 位字母、数字、`.`、`_`、`:`、`-`：`/projects/{id}/skill-runs`、`/generations`、`/image-generations`、`/assets/batch`，以及生成/技能任务的 `/retry`。
- 相同 Key 与相同请求内容重复提交时返回首次完成结果并带 `Idempotency-Replayed: true`；相同 Key 配不同指纹返回 `409 idempotency_conflict`；首次请求仍处于待核实状态时返回 `409 request_in_progress`，应先查询任务列表而不是重复创建。幂等记录按 Agent Key 隔离。
- 批量上传：`POST /api/agent/v1/assets/batch`，`multipart/form-data`，字段 `files` 可重复，单次最多 50 个文件、每个上限 250 MB，支持位图、视频与音频，不允许 SVG。可选字段 `projectId`（必须指向现有项目）、`category`（`character` / `scene` / `prop` / `voice` / `other`，省略为 `other`）、`tags`（最多 12 个）、`description`（最多 500 字）。全部成功返回 201，部分成功返回 207，全部失败返回 422 `batch_upload_failed`；已入库文件不因其他文件失败而回滚。

```sh
curl -s http://127.0.0.1:8787/api/openapi.json
curl -s http://127.0.0.1:8787/api/agent/v1/capabilities \
  -H "Authorization: Bearer $MUGUANG_AGENT_KEY"
```

## 8. 安全与数据保护

- **数据位置**：SQLite（WAL、外键、5 秒 busy timeout）与媒体保存在本机数据目录和媒体目录；默认开启“允许局域网访问”并监听 `0.0.0.0`，所有设备访问仍需登录。管理员可在后台关闭该开关，即时切回 `127.0.0.1`；不会自动修改防火墙或路由器端口映射，首次使用请放行系统防火墙端口并修改默认管理员密码。容器中通过 `APP_HOST=0.0.0.0` 监听并由 Docker 发布端口。
- **密码与会话**：登录密码使用 scrypt 加盐哈希；登录令牌为 HS256 签名的 7 天会话令牌，写入 `HttpOnly`、`SameSite=Lax` 的 Cookie（`COOKIE_SECURE=1` 时加 `Secure`），也支持 `Authorization: Bearer`。退出时清除 Cookie。
- **渠道密钥**：渠道 API Key 使用 AES-256-GCM 加密后入库，前端只返回掩码提示，不返回明文。主密钥取自 `APP_SECRET`（至少 16 字符），否则读取或生成 `<数据目录>/master.key`（权限 0600）。迁移、恢复或备份时必须保留同一主密钥。
- **Agent Key**：明文以 `mgk_` 开头，只显示一次；存储的是 SHA-256 哈希与前缀。支持过期时间与撤销；Agent 身份无法访问管理员专属接口，也不开放删除。
- **CORS / CSRF**：服务不设置跨域放行头。带 Cookie 会话的写请求（非 GET/HEAD/OPTIONS）若携带 `Origin` 且没有 `Authorization`，只接受来源等于 `PUBLIC_BASE_URL`、后台 `publicBaseUrl`、`http(s)://<请求 Host>` 之一，否则返回 403。Bearer 请求不依赖 Cookie，因此不受此规则约束。API 响应带 `Cache-Control: no-store`，全站带 `X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`、`X-Frame-Options: SAMEORIGIN`。
- **局域网访问**：默认开启（监听 `0.0.0.0`）；显式关闭后仅监听回环，非回环来源请求返回 403 “管理员尚未启用局域网访问”。反向代理部署时按需设置 `TRUST_PROXY`、`PUBLIC_BASE_URL`、`COOKIE_SECURE`。
- **备份**：停止服务后备份数据目录、媒体目录与主密钥；Docker 备份 `/data` 卷。`.env`、数据库、媒体、日志、`master.key`、`initial-admin.txt` 不应提交到版本控制。

## 9. 构建、测试与发布

### 本地验证

要求 Go `1.26.0`（见 `go.mod`）；SQLite 驱动 `modernc.org/sqlite` 为纯 Go，可用 `CGO_ENABLED=0` 构建。

```sh
go test ./...
go vet ./...
sh scripts/verify-go-runtime.sh
```

托盘与独立应用窗口的真实交互测试默认跳过（不弹窗、不依赖桌面会话）。Windows 桌面会话可按需显式运行：

```powershell
$env:MUGUANG_DESKTOP_INTEGRATION = '1'
go test -count=1 -v -run 'TestIntegration' ./internal/desktop
```

该测试会短暂创建托盘图标、打开并隐藏/显示/关闭一个 `about:blank` 的 Edge/Chrome 独立窗口，并验证退出菜单路径、`Done` 外部取消与窗口生命周期；常规 `go test ./...` 只运行纯逻辑单测（CLI 启动模式解析：Windows 默认托盘、`--no-tray`、`--no-browser` 等，菜单命令映射、NOTIFYICONDATA/WNDCLASSEXW/MSG 布局、启动参数、profile 路径、窗口选择等）。

Windows PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/verify-go-runtime.ps1
```

验收脚本默认离线，仅写入临时目录并在结束后清理，检查格式、测试、本机构建、`status --json` 与六目标交叉编译；设置 `MUGUANG_VERIFY_ONLINE=1` 时额外执行 `check-update --json` 联网检查（可能需要 `MUGUANG_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` 或 `gh auth`）。

### 前端资源与二进制构建

`assets.go` 使用 `//go:embed all:webdist` 嵌入 `webdist/dist`（前端）与 `webdist/skills-data`（内置技能数据），`webdist/skills-data` 已入库，请保留。`webdist/dist` 是生成的构建产物，被 `.gitignore` 忽略，不随源码入库。

- 前端源码位于 `frontend/`（React + Vite，仅用于 Go 版内嵌前端；旧 Node 后端已归档不再维护）。完整带界面的构建：开发环境先运行 `scripts/build-go-frontend.mjs`（从 `frontend/` 安装依赖并构建，同步 `frontend/skills-data`），生成并校验 `webdist/dist/index.html`，然后执行：

  ```sh
  CGO_ENABLED=0 go build -trimpath -o muguang ./cmd/muguang
  ```

- 仅执行 `go build ./cmd/muguang` 也能编译：`webdist/placeholder.txt` 与 `webdist/skills-data` 保证 embed 目录非空，但若既没有内嵌的 `webdist/dist/index.html`，也没有 `<root>/dist/index.html`，页面路由会返回 404，`/api/*` 与 `/media/*` 不受影响。发布二进制已内嵌前端，可直接使用。
- 重新构建前端需要完整前端开发环境；普通用户请直接下载 Release 资产或拉取镜像。

### 发布流水线

[.github/workflows/go-release.yml](../.github/workflows/go-release.yml) 在推送 `go-v*` 标签或手动触发时运行：

1. **测试**：准备前端环境与 Go 1.26，构建前端并暂存 `webdist/dist`，确认 `go:embed` 包含 `webdist/dist/index.html` 和 `webdist/skills-data`，执行 `go test ./...`。
2. **交叉编译**：`CGO_ENABLED=0` 编译六个目标（Windows / Linux / macOS × amd64 / arm64），文件名 `muguang-go-<os>-<arch>[.exe]`，版本由 `go-vX.Y.Z` 标签经 `-ldflags -X .../internal/version.Version` 注入。
3. **发布**：标签构建通过 `gh release create` 创建 GitHub Release，上传六个二进制与 `SHA256SUMS.txt`，并标记为 latest。手动触发不创建 Release，只验证测试与构建。
4. **容器镜像**：在测试与六平台构建通过后，用 Buildx 构建 `linux/amd64`、`linux/arm64` 镜像。仅在 `go-v*` 标签推送时登录 GHCR 并推送 `ghcr.io/<owner>/muguang-studio:go-v<version>` 与 `:latest`；手动触发只本地构建、不推送。

需要本地准备发行资产时，可在已生成前端资源后使用 `scripts/package-go-release.mjs`；此处不展开其参数。当前版本 `1.0.1` 对应标签 `go-v1.0.1`。

### 应用图标与桌面入口

- **Windows**：`cmd/muguang/rsrc_windows_amd64.syso` 与 `rsrc_windows_arm64.syso` 仅含 `RT_ICON` / `RT_GROUP_ICON`（来自 `packaging/icons/muguang.ico`，16–256 共 9 个尺寸），由 Go 工具链按目标架构自动链接。`GOOS=windows GOARCH=amd64|arm64 go build ./cmd/muguang` 与发布流水线产出的 exe 因此默认带 Explorer 图标，无需额外构建参数、步骤或运行时文件；其他平台构建忽略这两个 `.syso`。托盘图标仍由 `internal/desktop/assets/muguang.ico` 内嵌提供。
- **Linux**：ELF 二进制不带文件图标；把 `packaging/icons/muguang-256.png`、`muguang-512.png` 安装到 hicolor 主题的 `apps/muguang.png`，再复制 `packaging/icons/muguang.desktop` 到 `~/.local/share/applications/`，并将 `Exec` 中的 `/path/to/muguang-root` 替换为可写的绝对数据目录（`Icon=muguang`、`Categories=AudioVideo;Video;Graphics;`）。
- **macOS**：裸 Mach-O CLI 二进制无法自带 Finder 图标；`packaging/icons/muguang.icns`（16–1024 的 1x/@2x 共 11 个分块）用于 App Bundle 的 `Contents/Resources/muguang.icns` 与 `Info.plist` 的 `CFBundleIconFile`；当前发布流水线只产出裸二进制，不生成 `.app`。
- 完整文件清单、安装示例与 `.syso` 重生成命令见 [packaging/README.md](../packaging/README.md)。

## 10. 常见问题

| 现象 | 排查 |
| --- | --- |
| 页面返回 404 或仍是旧界面 | 页面资源未内嵌或未重新构建。确认 `webdist/dist/index.html` 存在且已重新运行 `scripts/build-go-frontend.mjs` 后 `go build`；或直接使用 Release 二进制。`/api/health` 仍可用说明后端在运行。 |
| `start` 提示记录进程存活但不健康 | 先 `muguang status --root <dir> --json` 并查看 `<root>/runtime/logs/server.log`；不要手工删除运行文件，确认后执行 `muguang stop --root <dir>`。 |
| 端口不是 8787 | 按 `--port` > `MUGUANG_PORT` > `APP_PORT` > `.env` > `8787` 检查，或查看首选端口被占用后的顺延结果；以 `runtime/run/server.port` 与 `status` 为准。 |
| 更新检查提示无权限、限流或凭据错误 | 公开仓库可匿名读取 Release；遇到 API 限流或企业网络限制时，可执行 `gh auth login`，或在进程环境中注入 `MUGUANG_GITHUB_TOKEN`（或 `GITHUB_TOKEN` / `GH_TOKEN`）。不要把令牌写入命令行或提交到仓库。 |
| 后台发现新版本但无法下载 | 确认 Release 发布了当前平台的 `muguang-go-<os>-<arch>` 资产且带合法 SHA-256 摘要；下载地址必须来自 GitHub 发布域名。查看 `lastError` 或 `check-update --json` 的 `assetName`。 |
| 更新已经下载，但程序版本没变 | 预期行为：下载只保存到 `<数据目录>/updates/`，不替换运行程序。停止服务、备份并校验后手动替换二进制；Docker 改为拉取新镜像重建容器。 |
| 后台设置里自动更新没有自动执行 | 当前自动检查、自动下载与自动重启仅保存偏好，没有后台定时任务；使用后台按钮或 CLI 触发检查与下载。 |
| 打开配置目录失败 | 无桌面会话或 Linux 缺少 `xdg-open`；直接按“系统设置”显示的配置目录路径在本机打开，服务不受影响。 |
| Docker 启动后访问不到 8787 | 查看 `docker compose ps` 与 `docker compose logs muguang`；确认端口映射为 `8787:8787`、容器内 `APP_HOST=0.0.0.0`，健康检查为 `healthy`。宿主机端口被占用时改用其他宿主机端口，例如 `-p 18787:8787`。 |
| 容器挂载目录无写权限 | 镜像以 UID/GID 1000 运行。优先使用命名卷；若绑定宿主机目录，确保该目录对 UID/GID 1000 可写。 |
| 保存的渠道 API Key 无法使用 | `APP_SECRET` 变更或 `master.key` 丢失会导致无法解密。恢复原密钥或从备份恢复数据目录与 `master.key`。 |
| Agent API 返回 401 / 403 | Key 必须以 `Authorization: Bearer mgk_...` 发送，确认未过期、未撤销，并具备对应 scope（`read` / `write` / `generate`）。 |
| Agent API 返回 409 | `idempotency_conflict` 表示同一 `Idempotency-Key` 搭配了不同请求；`request_in_progress` 表示首次请求状态待核实，先查询任务列表，不要换新 Key 重复创建计费任务。 |
