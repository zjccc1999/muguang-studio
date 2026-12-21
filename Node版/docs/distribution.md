# Distribution

幕光 Studio 的发行包包含前端静态资源、Express 后端、必要的生产依赖和启动脚本。用户数据、日志和密钥始终留在运行时目录，发行归档不会带入这些内容。

## Package layout

运行时目录由 `APP_DATA_HOME` 统一管理。默认值是发行包根目录下的 `runtime/`。

```text
runtime/
  data/       SQLite 数据库、master.key、首次管理员密码
  storage/    上传文件、生成文件、缩略图和临时文件
  logs/       后端标准输出和启动器日志
  run/        server.pid、server.port
```

已有 `DATA_DIR` 或 `STORAGE_DIR` 时，它们优先于 `APP_DATA_HOME` 派生路径。启动脚本不会覆盖已有 `.env`，也不会把 `.env`、`data/`、`storage/`、`logs/` 或凭据放入发行包。

## Windows portable package

`muguang-studio-windows-x64-portable.zip` 在 Windows runner 上构建，包含 Node.js 24 x64、与 Windows native addon 匹配的生产 `node_modules` 和 `launch.exe`。

1. 解压到任意目录，中文路径可以直接使用。
2. 双击 `launch.exe`。
3. 浏览器会打开 `http://127.0.0.1:<port>/`。
4. 双击 `Stop Muguang.bat` 停止。`launch.exe --status` 可输出 PID、端口和健康状态。

启动器不需要管理员权限。端口从 `MUGUANG_PORT` 或 `APP_PORT` 读取，若被占用会从该端口向后寻找最多 50 个端口。实际端口写入 `runtime/run/server.port`，PID 写入 `runtime/run/server.pid`。后端标准输出和错误输出写入 `runtime/logs/server.log`。

Windows 便携包没有捆绑 FFmpeg。数据库、图片处理和基础健康检查可以直接运行，视频转存、缩略图探测等路径需要把 `ffmpeg` 与 `ffprobe` 放入 `PATH`，或在 `app/.env` 中设置 `FFMPEG_PATH` 与 `FFPROBE_PATH`。这不影响后端启动和 `/api/health` 检查。

## Linux

Linux 发行包不携带 Windows `node_modules`。在目标机器上运行以下命令，脚本会优先使用系统 Node.js 24，否则按架构下载 Node.js 24 并验证 Node 官方 `SHASUMS256.txt`。

```sh
./scripts/install.sh
./scripts/start.sh
./scripts/stop.sh
```

`install.sh` 使用 `npm ci --omit=dev` 在目标机器安装 native 依赖。源码包不包含任何其他平台的 `node_modules`，因此 sharp 等 native addon 会按目标机器的 ABI 构建或下载。它只在 `.env` 不存在时从 `.env.example` 创建配置文件，不会覆盖已有配置。

## macOS Apple Silicon

Apple Silicon 发行包使用和 Linux 相同的目标机安装流程，并提供 `scripts/install.command` 与 `scripts/start.command` 作为 Finder 双击入口。

```sh
./scripts/install.command
./scripts/start.command
```

本 Windows 工作区无法执行 macOS 原生依赖安装和启动验证。macOS 产物由 GitHub Actions `macos-14` arm64 runner 构建，工作流会断言 `node -p process.arch` 和 `uname -m` 均为 `arm64`。目标 Mac 首次运行时仍应执行 `./scripts/install.sh`，确认 Node 版本与 native 模块加载成功。

## Docker

Docker 使用 Node 24 multi-stage 构建。运行阶段以 UID/GID 10001 的 `muguang` 用户启动，数据通过 `/var/lib/muguang` volume 持久化，镜像带有 `/api/health` healthcheck。

```sh
docker compose up --build -d
docker compose ps
curl http://127.0.0.1:8787/api/health
```

容器默认只绑定本机回环地址。需要局域网访问时，可设置 `MUGUANG_BIND=0.0.0.0`。环境变量来自宿主机 `.env`，compose 不会把宿主机文件复制进镜像层。

## Build releases

发行脚本必须在对应平台执行，以避免打包错误的 native addon。

```sh
node scripts/package-release.mjs --platform windows
node scripts/package-release.mjs --platform linux
node scripts/package-release.mjs --platform macos
```

Windows 平台会编译 `deploy/windows/launcher.cs`。本机检查结果为 Node.js 24.18.0 可用，.NET SDK 不可用，但 .NET Framework `csc.exe` 可用。Linux 和 macOS 包只打包源码与安装脚本，目标机执行 `npm ci --omit=dev`。

每次构建生成 `release/SHA256SUMS.txt` 和逐文件 `.sha256`。GitHub Actions 会把归档和校验文件上传到 Release artifact。

## GitHub release installer

Linux 和 Apple Silicon 用户可以从 Releases 元数据读取最新归档，下载后校验 SHA256 再解压，或通过 `gh release download` 取出发行版安装脚本。

```sh
gh release download --repo zjccc1999/muguang-studio --pattern install-release.sh --dir .
MUGUANG_INSTALL_DIR="$PWD/muguang-studio" sh ./install-release.sh
```

公开仓库可匿名读取 Release 元数据；遇到 API 限流时可提供只读 token。脚本优先使用 `GH_TOKEN`，没有时读取 `gh auth token`。token 只作为 GitHub API 请求头，不会写入发行目录或归档。

Windows PowerShell 可以直接运行以下命令。脚本会下载 Windows x64 zip、验证 `SHA256SUMS.txt`，再解压到安装目录。

```powershell
pwsh -File .\scripts\install-release.ps1
```
