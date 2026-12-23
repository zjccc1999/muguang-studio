# 平台安装与运行

> 本文是主 [README](../README.md) 的子文档：下载、各平台启动方式、Windows 桌面托盘模式、Docker。
> CLI 命令全表、目录结构、环境变量、更新机制见 [Go 运行时与使用指南](go-runtime.md)。

## 目录

- [下载](#下载)
- [应用图标](#应用图标)
- [Windows 双击启动](#windows-双击启动)
- [启动与停止](#启动与停止)
- [Windows 桌面托盘模式](#windows-桌面托盘模式)
- [macOS Apple Silicon（M1 / M2 / M3 / M4）](#macos-apple-siliconm1--m2--m3--m4)
- [Linux（amd64 / arm64）](#linuxamd64--arm64)
- [Docker](#docker)

## 下载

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

校验方式（以 Linux amd64 为例）：

```sh
curl -L -O https://github.com/zjccc1999/muguang-studio/releases/download/go-v1.0.2/SHA256SUMS.txt
grep muguang-go-linux-amd64 SHA256SUMS.txt
sha256sum muguang-go-linux-amd64
```

## 应用图标

Windows 版 `muguang-go-windows-amd64.exe` 与 `muguang-go-windows-arm64.exe` 默认内嵌幕光品牌图标，在资源管理器中直接显示；图标资源由 `cmd/muguang/rsrc_windows_*.syso` 在构建时自动链接，无需额外参数或外部文件。

Linux / macOS 的裸 CLI 二进制没有文件管理器图标：Linux 用 [`packaging/icons/muguang.desktop`](../packaging/icons/muguang.desktop) 配合 hicolor PNG 安装桌面入口（模板中的 root 路径需替换）；macOS 的 [`packaging/icons/muguang.icns`](../packaging/icons/muguang.icns) 供 `.app` 打包使用。各平台图标尺寸、安装命令与 `.syso` 重生成方式见 [packaging/README.md](../packaging/README.md)。

## Windows 双击启动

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

## 启动与停止

```sh
muguang start --root <dir> --port 8787
```

- 启动后访问默认地址 `http://127.0.0.1:8787`；`start` 在前台运行，`Ctrl+C` 或 `SIGTERM` 优雅退出。Windows 上 `muguang` / `muguang start` 默认进入系统托盘并打开独立应用窗口，无需 `--tray`；`--no-tray` 可回退普通前台 + 默认浏览器模式，`--no-browser`（或 `MUGUANG_NO_BROWSER=1`）只驻留托盘、不自动开窗。非 Windows 平台保持普通前台 + 默认浏览器模式。详见下文 [Windows 桌面托盘模式](#windows-桌面托盘模式)。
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

## Windows 桌面托盘模式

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

## macOS Apple Silicon（M1 / M2 / M3 / M4）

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

## Linux（amd64 / arm64）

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

## Docker

```sh
docker compose up -d --build
```

或直接拉取镜像运行：

```sh
docker run -p 8787:8787 -v muguang-data:/data ghcr.io/zjccc1999/muguang-studio:go-v1.0.2
```

也可以使用 `ghcr.io/zjccc1999/muguang-studio:latest`。仓库根目录的 [Dockerfile](../Dockerfile) 与 [compose.yaml](../compose.yaml) 使用同一镜像定义和持久卷 `/data`：数据与媒体保存在卷内的 `/data/data` 与 `/data/storage`，容器映射 `8787:8787`。升级时保留卷，拉取新镜像并重建容器即可。

> GHCR 镜像当前构建为 `linux/amd64`；Apple Silicon Mac 请使用上文 `--platform linux/amd64` 命令，或在本地用 `docker buildx build --platform linux/arm64 -t muguang-studio .` 构建原生 arm64 镜像。

---

← 返回 [主 README](../README.md)　|　下一步：[添加视频模型与图片模型](adding-models.md)
