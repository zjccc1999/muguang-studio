# 幕光 Studio Node 版 v2.0.9 发行归档

本目录是 Node 版 v2.0.9 的发行资产归档，固定路径为 `Node版/releases/v2.0.9/`。

Node 版 v2.0.9 是唯一的 Node 版备份发行。仓库根目录现为 Go 主程序；Node 版的源码、脚本、测试和文档保留在 `Node版/`，本归档只保存该版本的发行产物。

## 资产列表

四个主要资产保持原始文件名与字节内容，未重新打包：

| 资产 | 大小（字节） | SHA-256 |
| --- | ---: | --- |
| `muguang-studio-windows-x64-portable.zip` | 65,759,628 | `a5ecf74c5662c0c3cf8a172deefe57ca4d3f7dd9e8d680aae4169f56c8c3007e` |
| `muguang-studio-windows-x64-launch.exe` | 11,776 | `4dfff462a9d2993c36c8db436ee8eb66b17886578b77b5aae77e01a33a70934a` |
| `muguang-studio-linux-source.tar.gz` | 835,829 | `cbdacdc225cfb69c1d324c7a21882dad5a8cc366ebe248d36612a90b589da8bd` |
| `muguang-studio-macos-arm64-source.tar.gz` | 836,018 | `0e9f26b9b7865003ac500aa43bf1f2c3303c0e28b6f1224a146c2ba1bd101972` |

随附校验文件：

- `SHA256SUMS.txt`：汇总以上四个主要资产的 SHA-256，每行格式为 `<hash>  <filename>`。
- `muguang-studio-windows-x64-portable.zip.sha256`
- `muguang-studio-windows-x64-launch.exe.sha256`
- `muguang-studio-linux-source.tar.gz.sha256`
- `muguang-studio-macos-arm64-source.tar.gz.sha256`

每个 `.sha256` 只包含对应资产的哈希与文件名，四个内容均与 `SHA256SUMS.txt` 一致。校验文件本身不在 `SHA256SUMS.txt` 的校验范围内。

## 校验方法

Linux（在归档根目录执行）：

```sh
cd Node版/releases/v2.0.9
sha256sum -c SHA256SUMS.txt
```

macOS：

```sh
cd Node版/releases/v2.0.9
shasum -a 256 -c SHA256SUMS.txt
```

也可以单独校验某个资产，例如：

```sh
sha256sum -c muguang-studio-windows-x64-portable.zip.sha256
```

Windows PowerShell 计算哈希后与上表或 `SHA256SUMS.txt` 对照：

```powershell
Get-FileHash -Algorithm SHA256 .\muguang-studio-windows-x64-portable.zip
```

全部显示 `OK` / `MATCH` 后再解压或运行。

## Windows 便携版

1. 校验 `muguang-studio-windows-x64-portable.zip`。
2. 将 ZIP **完整解压**到本地目录，不要在压缩包内直接运行。
3. 保持解压目录中 `launch.exe`、`node/`、`app/` 的相对位置，双击 `launch.exe` 启动。

本归档顶层的 `muguang-studio-windows-x64-launch.exe` 与 ZIP 内 `muguang-studio-windows-x64/launch.exe` 是同一个启动器（SHA-256 相同）。它必须依赖同目录的 `node/`、`app/` 等完整包结构，单独复制该文件无法运行；只下载 ZIP 并完整解压即可。

停止用 `launch.exe --stop`，查看状态用 `launch.exe --status`。运行产生的数据库、上传素材、日志和配置位于解压目录的 `runtime/`，不属于本归档。

## Linux 与 macOS 源码包

- Linux x64：校验并解压 `muguang-studio-linux-source.tar.gz`，在解压后的目录内执行：

  ```sh
  sh scripts/install.sh
  sh scripts/start.sh
  ```

- macOS Apple Silicon：校验并解压 `muguang-studio-macos-arm64-source.tar.gz`，按 `Node版/README.md` 使用 `install.command` 与 `start.command`（或在目录内执行安装、启动脚本）。该包的目标平台验证状态以 `Node版/README.md` 为准。

两个源码包都提供 Node.js 24 运行时与生产依赖的安装、校验流程；完整步骤、配置与平台验证范围见 [Node 版 README](../../README.md)。其中的链接与相对路径均以 `Node版/` 为项目根目录。
