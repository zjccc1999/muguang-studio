# 幕光 Studio Go Runtime 1.0.0 使用指南

Go Runtime 1.0.0 是独立的**发行、启动与守护层**，不是把现有业务后端全部改写为 Go。React 前端、Node API、数据库与生成任务逻辑保持原样；Go 程序负责拉起并管理现有的 Muguang Studio Node 便携包、记录运行状态，以及提供联网版本检查。后续可以将 `core` 逐步迁移到 Go，而不改变本指南描述的启动边界。

- **独立版本线**：Go Runtime 从 `1.0.0` 开始，发行标签是 `go-v1.0.0`；Node 版继续使用 `v2.x` 标签，两者互不覆盖。
- **Windows 便携包**：把 `muguang-go-windows-amd64.exe` 放到现有便携包根目录，在该目录运行它即可作为新启动器，不需要改写原有 Node 应用。
- **Linux / macOS**：发行资产只有 Go 启动器二进制。运行前需要本机可用的 Node，以及按下方候选布局放置的应用代码；它不是自带 Node 的完整离线包。
- **前台守护**：`start` 启动 Node 后端并阻塞在该终端，直到 Node 子进程退出或启动器被外部终止；它不会自行转入后台。查询状态和停止服务请另开终端窗口。
- **只检查、不自动更新**：`check-update` 只联网读取发行信息；不会自动下载、替换二进制或重启服务。

## 支持平台与产物

六个目标均由纯 Go 标准库交叉编译，构建时设置 `CGO_ENABLED=0`，不依赖 cgo、目标平台 C 编译器或外部 Go 模块。

| 操作系统 | 架构 | Release 资产 |
| --- | --- | --- |
| Windows | amd64 | `muguang-go-windows-amd64.exe` |
| Windows | arm64 | `muguang-go-windows-arm64.exe` |
| Linux | amd64 | `muguang-go-linux-amd64` |
| Linux | arm64 | `muguang-go-linux-arm64` |
| macOS（Darwin） | amd64 | `muguang-go-darwin-amd64` |
| macOS（Darwin） | arm64 | `muguang-go-darwin-arm64` |

每个 Go 版 Release 同时提供 `SHA256SUMS.txt`，覆盖以上六个二进制。在资产目录校验：

```sh
# Linux
sha256sum --check SHA256SUMS.txt
```

```sh
# macOS
shasum -a 256 -c SHA256SUMS.txt
```

```powershell
# Windows PowerShell：将输出摘要与 SHA256SUMS.txt 中同名条目比对
Get-FileHash -Algorithm SHA256 .\muguang-go-windows-amd64.exe
Get-Content .\SHA256SUMS.txt
```

Linux/macOS 下载后需要可执行权限（`chmod +x <文件名>`）。Windows 现有 Node 便携包是 x64，应使用 `muguang-go-windows-amd64.exe`；`arm64` 资产用于对应的 Windows on Arm 环境，仍需要目标平台可运行的 Node 与应用依赖。

## Windows 便携包快速开始

将新二进制复制到已有 Node 便携包的根目录（与原有 `node`、`app`、`runtime` 同级），不要删除原包内容。在包根目录打开 PowerShell：

```powershell
.\muguang-go-windows-amd64.exe version
.\muguang-go-windows-amd64.exe start
```

`start` 启动 Node 后会等待 `http://127.0.0.1:<port>/api/health` 就绪（默认最多 30 秒，每 250 ms 探测一次），健康后异步打开浏览器并输出：

```text
Muguang Studio started: http://127.0.0.1:<port> (PID <pid>)
```

随后 `start` **继续阻塞并守护该 Node 子进程**，保持这个 PowerShell 窗口运行。需要查询状态或停止时，在另一个 PowerShell 窗口执行：

```powershell
.\muguang-go-windows-amd64.exe status
.\muguang-go-windows-amd64.exe stop
```

`start` 会自动定位当前可执行文件所在目录作为根目录，因此不必把路径写进命令。启动时也可以显式指定根目录、端口，或关闭自动打开浏览器：

```powershell
.\muguang-go-windows-amd64.exe start --root . --port 8787 --no-browser
```

服务启动后，在另一个窗口查询或停止：

```powershell
.\muguang-go-windows-amd64.exe status --root . --json
.\muguang-go-windows-amd64.exe --status
.\muguang-go-windows-amd64.exe --stop
```

如果该根目录已有记录且实例存活并健康，再次执行 `start` 不会重复启动：它立即输出 `Muguang Studio already running: http://127.0.0.1:<port> (PID <pid>)` 并返回 0。若旧进程仍存活但健康检查失败，`start` 返回错误（退出码 1），不会终止该进程，也不改动它的运行记录；应先用 `status` 查看，再按需 `stop` 并检查日志。

`start` 不自行后台化。需要后台运行时，由外部进程管理器（如 systemd、Windows 任务计划）或 shell 的后台与标准输入/输出重定向方式启动 launcher，并确保外部管理能保留该进程；只需服务本身在 launcher 退出后继续存活时，Node 子进程运行在独立会话/进程组中（Unix 使用 `setsid`，Windows 使用独立进程组且不弹新窗口）。按 `Ctrl+C` 时，启动器进程按默认信号处理退出，Node 子进程不会被连带终止；`runtime/run/` 记录保留，可在其他终端继续 `status` / `stop`。

`muguang-go-windows-arm64.exe` 的用法相同，仅文件名和运行架构不同。旧式 `--version`、`--help` 同样可用。启动器不会改写原有 `launch.exe`；原有入口仍保留在包内。

## Linux / macOS：目录布局与 Node 查找

Linux/macOS 的 Go 二进制只负责启动层。`--root` 指定的目录（或默认根目录）下必须能同时找到 Node 与应用入口。默认根目录依次取 `--root`、`MUGUANG_ROOT`；两者都没有时取**可执行文件所在目录**。

### Node 候选路径

启动器按固定顺序查找，先找到哪个就使用哪个；路径相对 `Root`：

| 顺序 | 候选路径 |
| --- | --- |
| 1 | Windows：`Root/node/node.exe`、`Root/node/node`；Linux/macOS：`Root/node/node` |
| 2 | Windows：`Root/node/bin/node.exe`、`Root/node/bin/node`；Linux/macOS：`Root/node/bin/node` |
| 3 | Windows：`Root/.runtime/node/bin/node.exe`、`Root/.runtime/node/bin/node`；Linux/macOS：`Root/.runtime/node/bin/node` |
| 4 | Windows：`Root/runtime/node/bin/node.exe`、`Root/runtime/node/bin/node`；Linux/macOS：`Root/runtime/node/bin/node` |
| 5 | `PATH` 中的 `node`（Windows 由 PATH 解析可执行文件，如 `node.exe`） |

Windows 在每个候选目录先检查 `node.exe`，再检查无扩展名的 `node`。Linux/macOS 不会执行 Windows 的 `node.exe`。只有前四项都不存在时才查找 `PATH`；建议按应用要求确认所选 Node 的版本与原生依赖 ABI 匹配。候选文件必须是普通文件，目录不会被当作 Node。

### 应用入口与运行目录

找到 Node 后，启动器按以下优先级选择入口：

| 顺序 | 入口文件（相对 `Root`） | 传给应用的 `appRoot` |
| --- | --- | --- |
| 1 | `Root/app/server/index.js` | `Root/app` |
| 2 | `Root/server/index.js`（仅当上一项不存在） | `Root` |

入口选定后，Node 子进程的工作目录为对应的 `appRoot`。`Root/runtime` 始终是运行态目录，不会因为入口位于 `Root/app` 而改成 `Root/app/runtime`；候选 Node 路径也始终相对 `Root` 解析，不会相对 `appRoot` 再拼一层。

推荐布局（保持现有目录内前端、依赖与配置不变）：

```text
Root/
├── muguang-go-linux-amd64        # 或 darwin 版本、任意可执行文件名
├── node/
│   └── node                      # Windows 为 node/node.exe；也可用上表其他候选路径
├── app/
│   ├── server/
│   │   └── index.js              # 首选入口，appRoot = Root/app
│   └── ...                       # 现有应用文件与依赖
└── runtime/                      # 启动器运行态目录
```

对于直接在仓库根目录运行源码的布局，入口是 `Root/server/index.js`，此时 `appRoot = Root`，仍要求 Node 位于上述候选路径之一或已在 `PATH` 中。

### 运行态文件与子进程环境

启动器在 `Root/runtime` 下准备目录并记录运行态；日志只追加，不清空历史：

| 路径（相对 `Root`） | 内容 |
| --- | --- |
| `runtime/run/server.pid` | 受管 Node 子进程的纯十进制 PID 文本 |
| `runtime/run/server.port` | 实际选用的纯十进制端口文本（无换行也可）；进程退出后可保留用于显示上次端口 |
| `runtime/run/server.started` | 启动时刻的 Unix 纳秒十进制时间戳，用作非空的归属记录；当前不参与 `stop` 的终止判定，仅用于记录与陈旧状态清理 |
| `runtime/logs/server.log` | Node 子进程的标准输出与标准错误，追加写入；启动失败时错误会附带末尾最多 2000 字节的日志 |
| `runtime/data/` | 应用数据目录，对应子进程的 `APP_DATA_HOME` / `DATA_DIR` |
| `runtime/storage/` | 上传与生成文件存储目录，对应子进程的 `STORAGE_DIR` |

启动器会为 Node 子进程覆盖以下环境变量：`APP_HOST=127.0.0.1`、`APP_PORT=<实际选用的端口>`、`APP_DATA_HOME=<Root/runtime>`、`DATA_DIR=<Root/runtime/data>`、`STORAGE_DIR=<Root/runtime/storage>`。如果继承的环境中缺少 `SEED_DEMO` 或值为空，则设置为 `SEED_DEMO=0`；已有非空值则保留。端口和其他启动参数以这些实际传入子进程的值为准。

Linux 示例（先切换到实际目录）：

```sh
chmod +x ./muguang-go-linux-amd64
./muguang-go-linux-amd64 version
./muguang-go-linux-amd64 start --root "$PWD" --port 8787 --no-browser
```

服务启动后，在另一个终端查询状态或停止：

```sh
./muguang-go-linux-amd64 status --root "$PWD" --json
./muguang-go-linux-amd64 stop --root "$PWD"
```

macOS 将文件名换成 `muguang-go-darwin-amd64`（Intel）或 `muguang-go-darwin-arm64`（Apple Silicon），命令与选项相同。`--root "$PWD"` 只是显式写法；在应用根目录直接运行 `./muguang-go-linux-amd64 start` 也会以可执行文件目录为根目录。

## 命令行参考

| 命令 | 作用 |
| --- | --- |
| `muguang version` | 输出 `Muguang Studio Go <版本>` 并返回 0；发行二进制由构建注入 `1.0.0`，`--version`、`-version` 为同义写法 |
| `muguang start [--root DIR] [--port N] [--no-browser]` | 前台阻塞：查找 Node 与入口、选择端口、写入运行记录并启动 Node；健康后输出地址与 PID 并守护至子进程退出 |
| `muguang stop [--root DIR]` | 校验记录后终止当前根目录的受管 Node 进程并清理运行态文件；没有存活实例时只清理陈旧记录 |
| `muguang status [--root DIR] [--json]` | 读取 PID/端口并探测健康端点；仅运行且健康时返回 0 |
| `muguang check-update [--json]` | 联网检查稳定 Go Runtime Release；`--json` 输出机器可读 JSON |
| `muguang help` | 输出完整帮助到 stdout 并返回 0；`--help`、`-h` 为同义写法 |
| `muguang` | 不带任何参数时等同 `start` |
| `muguang --stop` / `--status` | 兼容旧启动器的停止、状态开关，可继续带该子命令自己的选项 |

旧式写法：

```powershell
.\muguang-go-windows-amd64.exe --version
.\muguang-go-windows-amd64.exe --status
.\muguang-go-windows-amd64.exe --stop
.\muguang-go-windows-amd64.exe --help
```

```sh
./muguang-go-linux-amd64 --version
./muguang-go-linux-amd64 --status
./muguang-go-linux-amd64 --stop
./muguang-go-linux-amd64 --help
```

旧式顶层开关只识别第一个参数，其后的参数交给对应子命令，例如 `--status --json --root DIR` 等价于 `status --json --root DIR`；顶层旧式开关之间不组合。未知命令、未知参数或多余位置参数会向 stderr 输出错误并提示 `Run 'muguang help' for usage.`，返回码为 2。需要脚本判断启停或检查更新是否成功时，应检查进程返回码；不要把 stderr 的诊断文本当作 JSON 解析。

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功、`status` 判定运行且健康、已有健康实例无需重复启动，或帮助已显示；`stop` 在服务本来未运行时也返回 0 并提示未运行 |
| `1` | 操作失败、无法启动/停止、检查更新失败，或 `status` 判定服务未运行/不健康 |
| `2` | 未知命令、未知选项、未知参数或多余位置参数等用法错误 |

`start` 启动失败时向 stderr 输出 `muguang: <原因>` 并返回 1。健康检查通过后，如果 Node 子进程正常退出（退出码 0），`start` 清理 PID/启动时刻记录并返回 0，保留 `server.port`；若子进程以非零退出码结束，`start` 清理同样的记录并把该子进程退出码作为自己的退出码返回，不额外打印启动错误。脚本若用固定白名单判断 `start` 返回码，应留意这一点。

`start` 默认自动打开浏览器；加 `--no-browser` 或设置 `MUGUANG_NO_BROWSER=1` 可关闭。`status --json`、`check-update --json` 适合脚本调用，错误诊断不应混入标准输出 JSON。

### 启动、就绪与失败处理

- 启动前若发现 `server.pid` 可解析、进程存活且健康探测（最多 2 秒）成功，`start` 输出 `Muguang Studio already running: ...` 并立即返回 0；默认仍会打开该实例的页面。若进程存活但端口无效或不健康，`start` 返回错误、退出码 1，不终止进程，也不修改 PID/端口记录。
- 不存在存活实例时，`start` 先清理本根目录的陈旧记录，再查找入口与 Node、选择端口。实际端口会在启动 Node 前写入 `server.port`。
- Node 子进程就绪判定为 `GET http://127.0.0.1:<port>/api/health` 返回 2xx，单次探测超时 1 秒、每 250 ms 重试一次，总时限默认 30 秒。健康后输出 `Muguang Studio started: ...` 并异步打开浏览器；打开浏览器失败不影响服务。
- 启动阶段若超时，`start` 会终止本次启动的子进程树（Unix 向进程组发信号，Windows 使用任务树终止）；若子进程在就绪前已自行退出，则直接记录其退出结果。两种情况都会删除 `server.pid` 与 `server.started`、保留 `server.port`，并返回包含 `runtime/logs/server.log` 末尾最多 2000 字节的错误信息。已经记录在案的其他存活进程不会被当作启动失败对象清理。
- 健康后 `start` 阻塞等待子进程退出，本身不做守护进程 fork/后台化，也不实现服务重启。`Ctrl+C` 时 launcher 进程按默认信号处理退出，Node 不会被连带终止：Unix 子进程使用独立会话（`setsid`），Windows 使用独立进程组且不弹新窗口。之后 `runtime/run` 记录仍在，可用 `status` / `stop` 接管或停止 Node。

### status 输出

`status --json` 输出形如以下结构（真实值来自当前根目录的运行时记录；省略字段表示 `omitempty` 未输出）：

```json
{
  "running": true,
  "healthy": true,
  "pid": 12345,
  "port": 8787,
  "url": "http://127.0.0.1:8787",
  "launcherVersion": "1.0.0"
}
```

| JSON 字段 | 类型与含义 |
| --- | --- |
| `running` | 布尔；`server.pid` 可解析且该 PID 的进程存活 |
| `healthy` | 布尔；仅当 `running` 为真且 1 秒内对 `url/api/health` 的 GET 返回 2xx 时为真 |
| `pid` | 整数，仅 `running` 为真时输出 |
| `port` | 整数，读取 `server.port` 得到合法端口（1..65535）时输出；陈旧 PID 但端口文件仍在时也会输出 |
| `url` | 字符串，仅 `port` 有效时输出 `http://127.0.0.1:<port>` |
| `launcherVersion` | 字符串，始终输出当前 Go Runtime 版本 |

`status` 不修改任何记录，也不输出文件系统或探活错误细节。PID 已退出、不存在或 `server.pid` 非法时，`running=false`、`healthy=false`，JSON 省略 `pid`；若旧 `server.port` 还在，`port` 与 `url` 仍会显示上次端口。文本模式对应输出 `running=...`、`healthy=...`、`pid=...`、`port=...`、`url=...`、`version=...`，其中 `version` 即 `launcherVersion` 的值。无论文本还是 JSON，只要 `healthy=false`，进程退出码就是 1。

### stop 的归属检查与清理

`stop` 只查看当前根目录的 `runtime/run/server.pid`，不会扫描端口或按名称批量结束 Node：

1. 没有 PID 文件、PID 文本非法，或记录的进程已不存活：不结束任何进程，清理本根目录的 `server.pid`、`server.started`、`server.port`，返回 `false, nil`，CLI 输出 `Muguang Studio is not running` 并返回 0。
2. 记录进程仍存活时先校验进程名：Windows 使用 `tasklist` 的镜像名，Linux 读取 `/proc/<pid>/comm`（不可用时回退 `ps`），macOS 使用 `ps -p <pid> -o comm=`；取 basename 后必须包含 `node`（不区分大小写）。校验失败说明 PID 文件陈旧或指向了非 Node 进程，此时返回错误（CLI 退出码 1），**不终止进程、不删除任何记录**。
3. 校验通过后才终止：Unix 向该子进程所在进程组发送 `SIGTERM`，最多等待 5 秒，再发送 `SIGKILL` 并最多等待 3 秒；Windows 先结束该 PID，最多等待 3 秒，必要时回退 `taskkill /PID <pid> /T /F` 再等待最多 3 秒。成功终止后删除 `server.pid`、`server.started`、`server.port`，CLI 输出 `Muguang Studio stopped` 并返回 0。终止失败则返回错误并保留记录。

进程名检查只确认 PID 仍像一个 Node 进程，不能证明它一定是最初写入该 PID 文件的子进程。不要手工编辑 `runtime/run` 文件，并应使用操作系统文件权限限制谁可以写 `runtime` 目录，避免 PID 被复用或伪造后误终止其他 Node 进程。

## 环境变量

| 变量 | 作用与优先级 |
| --- | --- |
| `MUGUANG_ROOT` | 默认根目录；`--root` 优先，两者都未设置时使用可执行文件目录（无法取得时回退当前目录） |
| `MUGUANG_NO_BROWSER=1` | 禁止 `start` 自动打开浏览器，等同 `--no-browser` |
| `MUGUANG_PORT` | 首选端口，纯十进制 1..65535；只传非 0 的 `start --port` 优先级更高，非法值忽略并继续向后查找 |
| `APP_PORT` | 次选端口，纯十进制 1..65535；仅在 `--port` 与有效的 `MUGUANG_PORT` 都未指定时生效 |
| `MUGUANG_GITHUB_TOKEN` | 仅供 `check-update` 访问私有仓库发行信息的环境变量凭据 |
| `GITHUB_TOKEN` / `GH_TOKEN` | 未配置 `MUGUANG_GITHUB_TOKEN` 时使用的通用 GitHub token 环境变量 |

端口选择顺序为：非 0 的 `start --port` → 有效的 `MUGUANG_PORT` → 有效的 `APP_PORT` → `Root/app/.env` 中的纯数字 `APP_PORT=` → `Root/.env` 中的同一项 → 默认 `8787`。命令行参数优先于环境变量，环境变量优先于 `.env` 文件；环境变量与 `.env` 中的非数字、空值或超出 1..65535 的值会被忽略。`.env` 只读取 `APP_PORT` 行（允许行首 `export ` 与空白、允许 UTF-8 BOM），带引号或附加内容的值不算纯数字。

上面的结果只是**首选端口**。实际启动时，`SelectPort` 从首选值开始，在 `首选值..首选值+50`（封顶 65535）范围内依次尝试绑定 `127.0.0.1` 的 TCP4 端口，使用第一个可绑定端口；整段都被占用则报错并以 1 退出。因此实际端口可能高于配置值，始终以 `runtime/run/server.port` 或 `status` 的 `port` / `url` 为准。实际端口会写入 `server.port`，并通过 `APP_PORT` 传给 Node 子进程。

`MUGUANG_NO_BROWSER` 只控制启动器是否拉起浏览器，不会关闭服务或改变前端能力。PowerShell 示例：

```powershell
$env:MUGUANG_NO_BROWSER = '1'
.\muguang-go-windows-amd64.exe start --port 8787
```

不要把 token 写进命令行参数、源码、文档或打包进便携包；`check-update` 不接受 token 选项，也不会打印 token。它支持以下获取方式：

- 环境变量 `MUGUANG_GITHUB_TOKEN`，或通用的 `GITHUB_TOKEN` / `GH_TOKEN`；
- 本机已登录的 GitHub CLI（`gh auth login`）凭据；
- 本机 `git` credential（例如已配置的 HTTPS 凭据）。

仓库 `zjccc1999/muguang-studio` 为私有仓库，凭据需要能读取该仓库的 Releases。最简单的本机准备方式：

```sh
gh auth login
./muguang-go-linux-amd64 check-update
```

```powershell
gh auth login
.\muguang-go-windows-amd64.exe check-update
```

无可用凭据、凭据失效或权限不足时，命令向 stderr 返回明确错误并以非零状态退出，而不是崩溃或挂起；诊断中的 token 会被脱敏，检查失败不会改动当前二进制、应用目录或运行状态。需要由密钥管理器或运行环境注入 token 时，只需在运行环境中设置对应环境变量，例如 `MUGUANG_GITHUB_TOKEN`；本文不提供任何真实令牌值。

## 检查新版本（check-update）

`check-update` 只针对 Go Runtime 的发行线：

1. 查询仓库 Release 元数据，只识别标签严格匹配稳定格式 `go-vMAJOR.MINOR.PATCH` 的版本，例如 `go-v1.0.0`；Node 版 `v2.x`、草稿、预发布或其他命名不会被视为 Go Runtime 更新。
2. 在匹配到的版本中选出最新稳定版本，并与当前二进制的版本比较，给出是否可更新。
3. 按当前运行时的 `GOOS`/`GOARCH`（例如 `windows/amd64`）匹配对应资产，报告资产名、下载地址，以及 GitHub Release API 为该资产提供的 `digest`（`sha256:<64位十六进制>`，去掉前缀后以小写输出；API 未提供或格式不符时该字段留空）。命令不会下载 `SHA256SUMS.txt`，需要核对摘要时请另行下载发布页的校验文件。

默认文本输出当前版本、最新 Go Runtime 版本、是否可更新、标签与 Release 链接；当存在可用更新时，进一步列出匹配当前 OS/arch 的资产名、下载地址和 SHA256（若该版本没有匹配资产则会明确提示）。如果仓库里还没有稳定的 Go Runtime Release，文本模式显示「无可用 Go 发行版」并正常返回 0，不会声称已是最新；`--json` 输出结构化的同一组信息，字段包含 `currentVersion`、`latestVersion`、`tag`、`updateAvailable` 以及可选的 `releaseName`/`releaseUrl`/`publishedAt`/`notes`/`assetName`/`downloadUrl`/`assetSha256`，适合脚本消费。不同平台不会互相匹配，例如 Windows amd64 只匹配 `muguang-go-windows-amd64.exe`。

```powershell
.\muguang-go-windows-amd64.exe check-update
.\muguang-go-windows-amd64.exe check-update --json
```

```sh
./muguang-go-darwin-arm64 check-update
./muguang-go-darwin-arm64 check-update --json
```

该命令**只检查新版本**：不会下载资产、不会执行校验文件、不会替换当前二进制或应用目录，也不会自动重启。需要升级时，由使用者自行下载对应资产、核对 `SHA256SUMS.txt`、停止服务并手动替换。

## 版本与自动发布

Go Runtime 1.0.0 使用注释标签 `go-v1.0.0` 发布，版本号与 Node 版 `v2.x` 完全分开。推送该标签后，[Go Runtime Release 工作流](../.github/workflows/go-release.yml) 自动执行：

1. `test`：在 `ubuntu-latest` 上检出代码，使用 `go.mod` 指定的 Go 版本，运行 `go test ./...`。
2. `build`：测试通过后，在 `ubuntu-latest` 上以 `CGO_ENABLED=0` 交叉编译六个目标（Windows/Linux/macOS × amd64/arm64）；版本从标签名去掉 `go-v` 得到，通过 `-ldflags` 中的 `-s -w -X github.com/zjccc1999/muguang-studio/internal/version.Version=...` 注入，再逐个上传构建产物。
3. `publish`：仅当引用的 ref 是 `refs/tags/go-v*` 时运行，下载并核对六个二进制，生成按文件名排序的 `dist/SHA256SUMS.txt`，在临时目录生成发布说明，通过 GitHub CLI 调用 GitHub API 创建 Release，标题为 `Muguang Studio Go <版本>`，附加六个二进制和校验文件，并设为 Latest。发布使用工作流自动提供的 `GITHUB_TOKEN`（`contents: write`），因此 Release 作者显示为 `github-actions[bot]`，不需要也不引用自定义发布 secret。

手动触发 `workflow_dispatch` 时，若在普通分支 ref 上运行，只执行测试与六平台构建，不创建 Release，版本按 `1.0.0` 注入；若手动选择 `go-v*` 形式的标签 ref 运行，则会走同一套校验并发布该标签版本。相同标签已有 Release 时 `gh release create` 会失败，工作流不会删除或覆盖旧 Release，也不会删除任何 Node `v2.x` 旧 Release；需要先人工确认同名 Release 的处置，再重新触发发布。

## 安全边界

- **凭据最小化**：`MUGUANG_GITHUB_TOKEN` 仅从进程环境读取，仅用于访问 GitHub Release 元数据；不要把真实值写进命令历史、仓库配置、文档或便携包。优先使用只具备私有仓库只读能力的令牌。自动发布只使用 GitHub Actions 自动签发的短期 `GITHUB_TOKEN`，发布步骤直接调用 runner 自带的 `gh` CLI，不引用第三方 release action。
- **PID 记录与归属校验**：受管进程记录在 `Root/runtime/run/server.pid`，`server.started` 只是 Unix 纳秒启动时间戳，不参与终止判定。`stop` 只读取当前根目录的 PID 文件，且只在该 PID 存活、进程名 basename 包含 `node` 时终止。记录缺失、PID 非法或进程已不存活时不杀进程，只清理本根目录的陈旧文件；进程存活但名称校验失败时报错并保留记录，不杀未知进程。
- **归属校验的边界**：进程名匹配不是内核级身份认证，无法区分被复用的同一 PID 是否属于另一个同样名为 `node` 的进程。请勿手工编辑 `runtime/run` 文件，并用操作系统文件权限限制可写 `runtime` 目录的账号；不要把 PID 文件指向不可信来源。
- **不按名称批量清理**：启动器不会按端口或全局进程名扫描、批量结束任意 `node` 进程；终止对象仅限当前根目录记录指向且通过校验的那一个 PID，以及它的受管子进程组/进程树。
- **不自动更新**：`check-update` 只读查询并报告结果，二进制和前端、Node 应用、用户数据都不会被自动下载或替换。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| Linux/macOS 报找不到 Node | 把 Node 放到 `Root/node/node`（Windows 为 `node/node.exe`）或表中其他候选路径，或安装到 `PATH` 后重试 |
| 找到 Node 但找不到应用入口 | 确认存在 `Root/app/server/index.js`（首选）或 `Root/server/index.js`（备选），并检查 `--root` / `MUGUANG_ROOT` 是否指向正确根目录 |
| 执行 `start` 后终端一直停在那里 | 正常：`start` 是前台守护。保持该终端或改用外部进程管理器后台运行；另开窗口执行 `status` / `stop`。若按了 `Ctrl+C`，launcher 退出但 Node 仍可能存活，请用 `status` 确认并执行 `stop` 真正停止服务 |
| `start` 提示 `already running` 后立即退出 | 已有记录且实例健康，启动器没有重复启动；直接使用该地址，或在新窗口 `status` / `stop` |
| `start` 报 existing process alive but not healthy | 旧进程仍存活但健康端点异常，启动器拒绝重复启动且不会杀旧进程。先用 `status` 与 `runtime/logs/server.log` 排查，再决定是否 `stop` |
| 启动失败并附带日志尾部 | 错误已包含 `runtime/logs/server.log` 末尾最多 2000 字节；检查 Node/入口布局、端口占用及后端启动日志。默认健康等待上限为 30 秒，超时会终止本次启动的子进程树并保留 `server.port` |
| `stop` 报 PID alive but process name does not contain "node" | PID 文件可能陈旧或被系统复用；启动器拒绝终止并保留记录。核对 PID 与 `runtime` 目录写权限，不要用强制结束未知进程的方式绕过 |
| `status` 显示未运行但仍显示端口 | `server.port` 是上次成功选用的端口，进程退出后按设计保留用于显示；`stop` 会清理陈旧 PID、启动时间戳与端口文件 |
| 端口不是预期的值 | 按 `--port` → `MUGUANG_PORT` → `APP_PORT` → `.env` 的 `APP_PORT` → `8787` 检查优先级；若首选端口被占用，实际端口会向后搜索最多 50，以 `status` 或 `server.port` 为准 |
| `check-update` 提示凭据错误或权限不足 | 使用可读私有仓库的账号执行 `gh auth login`，或在运行环境中注入 `MUGUANG_GITHUB_TOKEN`（或 `GITHUB_TOKEN` / `GH_TOKEN`） |
| 已登录 gh 但检查不到 Node 新版 | 正常：`check-update` 只看 `go-vMAJOR.MINOR.PATCH`；Node 版 `v2.x` 不参与比较 |
| Windows 上浏览器没有自动弹出 | 检查是否设置了 `MUGUANG_NO_BROWSER=1` 或传入 `--no-browser`；服务不受影响，可用 `status` 查询端口后手动访问回环地址 |
