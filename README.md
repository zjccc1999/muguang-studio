# 幕光 Studio（Go 版）

[![Go 1.26](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)](https://go.dev/)
[![Release go-v2.0.0](https://img.shields.io/badge/release-go--v2.0.0-2ea44f)](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v2.0.0)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux%20%7C%20macOS-0078D4)](docs/platforms.md)
[![Container](https://img.shields.io/badge/ghcr.io-muguang--studio-2496ED?logo=docker&logoColor=white)](docs/platforms.md#docker)
[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f)](LICENSE)

> 本地 AI 短剧与视觉创作工作台：一个 Go 单二进制内嵌 React 前端与完整后端，SQLite 保存项目数据，模型渠道自带。

从剧本、分集、分镜和素材，到图片、视频生成，自由画布（节点式工作流 + 画布 Agent），再到底层任务队列、管理后台和 Agent API，都在一个本地进程里完成。模型调用使用你自己配置的外部渠道，项目、媒体与密钥留在本机。

## 2.0.0 更新亮点

- **画布工作区**：顶栏「画布」进入多画布项目库（新建 / 打开 / 重命名 / 复制 / 删除）；画布内是自由节点工作流——文本、图片、视频、全景 360°、音频节点与图片 / 视频生成草稿，双击空白处添加节点，支持拖拽、框选多选、打组、对齐分布、小地图、缩放、快捷键、右键菜单、JSON 导入导出与自动保存。
- **画布 Agent**：在画布里直接对话，让 Agent 创建、整理和编排节点。
- **图片生成增强**：草稿底栏可选生成数量（1–4 张，逐张独立提交）与多图参考；图片节点浮动工具条提供修改图片、下载、收藏、裁剪（自由 / 固定比例）与切分（2×2–5×5 或自定义行列）。
- **视频生成增强**：模型按分辨率 / 参考档位分别定价；草稿底栏提供参考素材、风格与运镜 / 3D 规划 / 分镜提示 chips。
- **素材库互通**：画布与工作台共用同一套资产库，按「通用素材 + 项目文件夹」归档上传，并按角色 / 场景 / 道具 / 音色 / 其他分类筛选。
- **图片工作台**：精简页头，突出模型选择、提示词、参考图与生成结果。

## 界面预览

![幕光 Studio 工作台首页](docs/screenshots/02-home.png)

| 短剧项目与分集 | 视频创作台 |
| --- | --- |
| ![短剧项目](docs/screenshots/03-projects.png) | ![视频创作台](docs/screenshots/04-studio.png) |

| 内置zhenzhen AI 与模型管理 | 每集消耗明细 |
| --- | --- |
| ![API 渠道与模型](docs/screenshots/05-channels.png) | ![每集消耗](docs/screenshots/08-episode-costs.png) |

<sub>截图来自隔离演示实例（示例项目与示例消耗数据），不包含本机账号、密钥或真实项目数据。更多截图：[登录页](docs/screenshots/01-login.png)、[后台项目管理](docs/screenshots/07-admin-projects.png)、[系统设置](docs/screenshots/06-admin-settings.png)。</sub>

## 功能亮点

| 模块 | 能力 |
| --- | --- |
| 项目与剧本 | 管理项目、分集与镜头；在线编辑或上传剧本；账号使用 4–8 位短数字用户 ID。 |
| 分镜与素材 | 维护角色、场景、道具、音色等素材，支持单文件与批量上传；素材按通用素材或项目文件夹归档，可与画布共用并按分类筛选，镜头可复制编排。 |
| 画布工作区 | 多画布项目管理；节点式自由画布，支持文本 / 图片 / 视频 / 全景 360° / 音频节点与生成草稿；双击空白添加节点、框选多选、打组、对齐分布、小地图、快捷键、右键菜单、JSON 导入导出、自动保存；画布 Agent 对话；图片工具条（修改图片 / 下载 / 收藏 / 裁剪 / 切分）；生成数量 1–4 张；视频草稿可选风格与运镜 / 3D 规划 / 分镜提示。 |
| 视频与图片 | 使用自配渠道创建视频、图片任务：视频支持参考素材、按分辨率 / 参考档位定价、时长手动输入（4 秒到模型上限）；图片支持文生图、图生图、多图参考与一次生成多张；查看进度与日志，取消、重试，图片结果可另存为素材。 |
| LLM 与技能 | 配置 LLM 渠道与模型，运行内置技能（短剧资产设计、角色服装设计、Flova 情绪分镜），后台可编辑技能与输入项。 |
| 渠道与管理后台 | 管理视频/图片渠道、LLM 渠道、用户、提示词模板、技能、日志、保存期限、局域网访问与用量。 |
| Agent API | 用带 `read` / `write` / `generate` 权限的 Key 接入 `/api/agent/v1`；生成任务与批量上传支持 `Idempotency-Key` 幂等。 |
| 运行与更新 | CLI 启停、状态与健康检查；联网检查 Go Release 并下载更新包；系统设置显示配置目录与 Go 运行时内存采样。 |

## 30 秒上手（Windows）

1. 从 [go-v2.0.0](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v2.0.0) 下载 `muguang-go-windows-amd64.exe`。
2. 放到一个固定目录（例如 `D:\muguang-studio\`），**直接双击**。后端起来后托盘出现品牌图标，并自动打开应用窗口访问 `http://127.0.0.1:8787`。
3. 首次登录 `admin@zjccc` / `zjccc`，登录后立刻改密码。数据与媒体就在 exe 同目录的 `runtime\data`、`runtime\storage`。

默认进入托盘模式；关闭窗口不等于退出服务，日常退出请用托盘菜单「退出并停止服务」。

**macOS / Linux / Docker / 托盘开关 / 各平台校验与目录细节** → [平台安装与运行](docs/platforms.md)

## 接上你自己的模型

内置的 zhenzhen AI 渠道开箱可用；要用自己的上游，在 **后台 → API 渠道 → 编辑配置** 里加视频模型或图片模型，填模型 ID、可用时长/分辨率/比例、每秒单价即可。

字段含义、示例 JSON、`{task}` 占位符、常见报错 → [添加视频模型与图片模型](docs/adding-models.md)

## 文档

| 文档 | 内容 |
| --- | --- |
| [平台安装与运行](docs/platforms.md) | 下载与校验、Windows 双击与托盘模式、macOS / Linux 步骤、Docker |
| [添加视频模型与图片模型](docs/adding-models.md) | 渠道与模型的关系、字段表、示例 JSON、计费规则、报错排查 |
| [使用功能详解](docs/features.md) | 管理后台与更新、内置 zhenzhen AI、视频时长输入、手动保存与重新生成、视频台分层 |
| [环境变量与安全](docs/configuration.md) | 全部环境变量、数据与凭据保护、数据可见范围、Agent API 权限、CORS/CSRF |
| [Go 运行时与使用指南](docs/go-runtime.md) | 完整 CLI、端口与路径优先级、运行目录与备份、更新机制、Agent API、故障排查 |
| [架构重审 RFC](docs/rfc-rewrite.md) | 现状架构、失效点、七阶段迁移路径，以及明确「不该动」的部分 |
| [packaging/README.md](packaging/README.md) | 各平台图标尺寸、安装命令、`.syso` 重生成 |
| [Dockerfile](Dockerfile) / [compose.yaml](compose.yaml) | 容器构建、持久卷与运行配置 |
| [Release go-v2.0.0](https://github.com/zjccc1999/muguang-studio/releases/tag/go-v2.0.0) | 六平台资产与 `SHA256SUMS.txt` |

## 安全要点

- 渠道 API Key 以 AES-256-GCM 本机加密，只回显掩码；登录密码 scrypt 加盐哈希；Agent Key 只存 SHA-256。
- **数据可见范围是共享的**：任意登录用户都能看到全部项目、剧本与生成记录，写操作才按所有者隔离。部署给外部人员前请先读 [数据可见范围](docs/configuration.md#安全与数据)。
- `.env`、`runtime/`、`master.key`、`initial-admin.txt` 不要提交到 Git 或塞进发布包。

## 开发与测试

需要 Go 1.26（见 [go.mod](go.mod)）；SQLite 驱动为纯 Go，可用 `CGO_ENABLED=0` 构建。

```sh
go test ./...        # 全量测试
go vet ./...         # 静态检查
gofmt -l ./cmd ./internal
```

Windows 上另有验收脚本：`powershell -ExecutionPolicy Bypass -File scripts/verify-go-runtime.ps1`（默认离线、只用临时目录，检查格式/测试/构建/状态 JSON/六目标交叉编译）。

前端源码在 [frontend/](frontend/)（React + Vite，仅用于生成内嵌前端）。带界面的完整构建：

```sh
node scripts/build-go-frontend.mjs                       # 生成 webdist/dist
CGO_ENABLED=0 go build -trimpath -o muguang ./cmd/muguang
```

`webdist/dist` 不入库；只跑 `go build` 能编出后端，但页面会 404（`/api/*` 仍可用）。推送 `go-v*` 标签会触发 GitHub Actions：测试（含 `-race`）→ 六平台交叉编译 → 发布 Release 与 `SHA256SUMS.txt` → 推送 GHCR 镜像。接口契约见 `GET /api/openapi.json`，健康检查为 `GET /api/health`。

更完整的构建、发布与故障排查见 [Go 运行时与使用指南](docs/go-runtime.md)。

## 许可

[MIT](LICENSE)
