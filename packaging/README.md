# 幕光 Studio 应用图标与桌面集成

本目录存放各平台的应用图标和 Linux 桌面入口模板；Windows 可执行文件的资源文件位于 `cmd/muguang/`。

## 文件清单

| 文件 | 用途 |
| --- | --- |
| [`icons/muguang.ico`](icons/muguang.ico) | Windows 多尺寸图标（16 / 20 / 24 / 32 / 40 / 48 / 64 / 128 / 256，32 位 RGBA）。与 `internal/desktop/assets/muguang.ico` 字节完全一致，同时用于托盘和 exe 资源。 |
| [`icons/muguang-256.png`](icons/muguang-256.png) | 从上述 ICO 的 256×256 帧无损导出的 PNG；Linux 图标主题、文档和启动器使用。 |
| [`icons/muguang-512.png`](icons/muguang-512.png) | 由品牌 SVG `frontend/public/favicon.svg` 矢量渲染的 512×512 PNG；高分屏和商店素材使用。 |
| [`icons/muguang.icns`](icons/muguang.icns) | macOS Apple icon，内含 11 个 PNG 分块：16 / 32 / 64 / 128 / 256 / 512 / 1024 及 16@2x、32@2x、128@2x、256@2x（`icp4`–`icp6`、`ic07`–`ic14`）。 |
| [`icons/muguang.desktop`](icons/muguang.desktop) | Linux 桌面入口模板：`Icon=muguang`、`Categories=AudioVideo;Video;Graphics;`、`Exec=muguang start --root /path/to/muguang-root`。 |
| [`../cmd/muguang/rsrc_windows_amd64.syso`](../cmd/muguang/rsrc_windows_amd64.syso) | Windows amd64 的 PE 图标资源对象，Go 构建时自动链接。 |
| [`../cmd/muguang/rsrc_windows_arm64.syso`](../cmd/muguang/rsrc_windows_arm64.syso) | Windows arm64 的 PE 图标资源对象，Go 构建时自动链接。 |

视觉来源统一为幕光品牌图标（蓝底圆角、白色播放三角、橙色圆点）。`muguang-256.png` 与 `muguang.ico` 直接取自现有托盘图标；`muguang-512.png` 与 `muguang.icns` 由官方 SVG 以 sharp（libvips/librsvg）按各目标尺寸分别渲染，保证高分屏边缘清晰。

## Windows：exe 默认带 Explorer 图标

`cmd/muguang/` 下的两个 `.syso` 会被 Go 工具链按 `GOOS_GOARCH` 自动选中：

- `GOOS=windows GOARCH=amd64` 只链接 `rsrc_windows_amd64.syso`；
- `GOOS=windows GOARCH=arm64` 只链接 `rsrc_windows_arm64.syso`；
- Linux、macOS 构建会忽略这两个文件，不需要额外开关。

因此正常发布命令即可让 exe 带图标，不需要修改构建参数，也不依赖运行时的外部图标文件：

```sh
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -o dist/muguang-go-windows-amd64.exe ./cmd/muguang
GOOS=windows GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -o dist/muguang-go-windows-arm64.exe ./cmd/muguang
```

资源对象只包含 `RT_GROUP_ICON`（ID 1）和 9 个 `RT_ICON`（16–256 共 9 个尺寸，32bpp）；不添加 manifest 或版本信息，也不改变控制台子系统（CUI）和任何 Go 逻辑。托盘图标仍由 `internal/desktop/tray_windows.go` 内嵌 `internal/desktop/assets/muguang.ico` 提供，与 exe 图标是同一份美术。

### 重新生成 `.syso`

`.syso` 已提交，日常构建和 CI 无需安装生成工具。更新图标后，用 `go-winres v0.3.3` 重新生成（仅作为临时工具，不加入 `go.mod`/`go.sum`）：

```sh
go install github.com/tc-hib/go-winres@v0.3.3
"$(go env GOPATH)/bin/go-winres" simply \
  --icon packaging/icons/muguang.ico \
  --arch amd64,arm64 \
  --manifest none \
  --out cmd/muguang/rsrc
```

输出即 `cmd/muguang/rsrc_windows_amd64.syso` 与 `cmd/muguang/rsrc_windows_arm64.syso`。如需校验，可用 Python `pefile` 检查生成的 exe：资源类型应只有 `3`（`RT_ICON`）和 `14`（`RT_GROUP_ICON`），图标组包含 9 个尺寸；在 Windows 上也可用 `[System.Drawing.Icon]::ExtractAssociatedIcon()` 直接读取 exe 图标。

## Linux：图标主题 + `.desktop` 启动器

Linux 的 ELF 二进制本身不能携带文件管理器图标，需要把 PNG 安装到 hicolor 图标主题并在 `.desktop` 中引用。示例（用户级安装）：

```sh
install -Dm755 dist/muguang-go-linux-amd64 ~/.local/bin/muguang
install -Dm644 packaging/icons/muguang-256.png ~/.local/share/icons/hicolor/256x256/apps/muguang.png
install -Dm644 packaging/icons/muguang-512.png ~/.local/share/icons/hicolor/512x512/apps/muguang.png
install -Dm644 packaging/icons/muguang.desktop ~/.local/share/applications/muguang.desktop
# 编辑 ~/.local/share/applications/muguang.desktop，把 /path/to/muguang-root 改成绝对数据目录
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" 2>/dev/null || true
```

模板中的 `Exec` 为：

```ini
Exec=muguang start --root /path/to/muguang-root
```

`/path/to/muguang-root` 是占位符，安装前必须替换为可写的绝对目录。`.desktop` 的 `Exec` 不能可靠地展开 `~` 或 `$HOME`，所以没有使用 `%h` 一类写法；如果 `muguang` 不在 `PATH` 中，把 `Exec` 第一项改成二进制的绝对路径即可。`Icon=muguang` 按 freedesktop 图标主题规则解析到 `hicolor/*/apps/muguang.png`，`TryExec` 与 `StartupNotify=false` 适配后台启动本地服务的场景。

## macOS：CLI 二进制与 `.icns`

macOS 的 Mach-O 命令行二进制没有可嵌入的 Finder 图标资源，直接分发裸二进制时 Finder 仍显示通用可执行文件图标；如需在 Finder/Dock/启动台中显示品牌图标，需要把二进制放进 `.app`：

```text
Muguang.app/
├── Contents/
│   ├── Info.plist                 # CFBundleIconFile = muguang.icns；CFBundleExecutable = muguang
│   ├── MacOS/muguang              # muguang-go-darwin-arm64 或 amd64
│   └── Resources/muguang.icns     # packaging/icons/muguang.icns
```

`muguang.icns` 可直接用于 App Bundle、DMG 背景工程或 `iconutil -c iconset packaging/icons/muguang.icns` 检视；当前 Go Release 流水线只产出六个裸二进制，不会自动生成 `.app`。若后续增加 macOS 打包步骤，把此文件复制为 `Contents/Resources/muguang.icns` 并在 `Info.plist` 中声明即可。

## 已验证行为

- `GOOS=windows GOARCH=amd64` 与 `GOOS=windows GOARCH=arm64` 交叉编译通过；PE 资源目录仅含 `RT_ICON` 与 `RT_GROUP_ICON`，图标组 9 个条目（16 / 20 / 24 / 32 / 40 / 48 / 64 / 128 / 256）全部指向有效图像数据；用 Windows Shell 的 `ExtractAssociatedIcon` 实际提取到 32×32 品牌图标。
- 带 `-trimpath -s -w` 的 CI 同款 Windows 构建同样保留完整图标资源。
- `linux/amd64`、`linux/arm64`（ELF）与 `darwin/amd64`、`darwin/arm64`（Mach-O）交叉编译通过；Go 的 `IgnoredOtherFiles` 确认这两个 `.syso` 不参与非 Windows 构建。
