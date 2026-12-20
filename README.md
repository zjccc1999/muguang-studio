# 幕光 Studio 2.0

在本机管理短剧项目、剧本、角色与场景素材，连接自己的模型渠道，完成提示词、图片和视频创作。项目数据与媒体保存在本机，生成任务按配置调用外部供应商。

私有仓库位于 [zjccc1999/muguang-studio](https://github.com/zjccc1999/muguang-studio)，克隆和下载发行包需要有访问权限的 GitHub 身份。

## Go Runtime 1.0.0（跨平台启动器）

Go Runtime 是独立于 Node 版的 **1.0.0** 发行线，定位为跨平台便携启动器与守护进程：替代 Windows 原 C# `launch.exe` 的启动能力，并提供 Linux、macOS、Windows 的 amd64 / arm64 二进制。它**不是**把整个业务后端重写为 Go：React 前端、Express/Node 后端与 SQLite 数据兼容继续保留，后续可按模块渐进迁移。

| 发行线 | 版本 | Release 标签 | 负责范围 |
| --- | --- | --- | --- |
| Node 全功能版 | v2.0.9 | `v*` | React 前端、Express/Node 后端、SQLite 数据与现有安装方式 |
| Go Runtime 启动层 | 1.0.0 | `go-v1.0.0`（`go-v*`） | 拉起并守护现有 Node 应用、记录运行状态、检查新版本 |

- **纯 Go 标准库**，以 `CGO_ENABLED=0` 交叉编译，六个资产：`muguang-go-windows-amd64.exe`、`muguang-go-windows-arm64.exe`、`muguang-go-linux-amd64`、`muguang-go-linux-arm64`、`muguang-go-darwin-amd64`、`muguang-go-darwin-arm64`。
- **Windows 便携包**：把 `muguang-go-windows-amd64.exe` 放到现有便携包根目录（与 `app/`、`node/` 同级），在该目录运行即可，无需删除原 `launch.exe`。**Linux / macOS**：资产只有启动器，需要本机可用的 Node，并按 [Go Runtime 文档](docs/go-runtime.md) 的布局放置应用与 Node（如 `root/node/node`、`root/node/bin/node`）。
- **自动发布**：[go-release.yml](.github/workflows/go-release.yml) 在推送 `go-v*` 标签后自动测试，在 Ubuntu 交叉编译六个平台、生成 `SHA256SUMS.txt`，再由 `GITHUB_TOKEN` 以 `github-actions[bot]` 身份发布 Go 版资产；与 Node 版 `v*` 发布流程相互独立，互不覆盖。

```powershell
.\muguang-go-windows-amd64.exe version
.\muguang-go-windows-amd64.exe start --root . --port 8787 --no-browser
.\muguang-go-windows-amd64.exe status --root . --json
.\muguang-go-windows-amd64.exe stop --root .
.\muguang-go-windows-amd64.exe check-update --json
```

- **CLI**：`muguang version`、`muguang start [--root DIR] [--port N] [--no-browser]`、`muguang stop [--root DIR]`、`muguang status [--root DIR] [--json]`、`muguang check-update [--json]`；兼容旧式 `--stop`、`--status`、`--help`、`--version`。
- **环境变量**：`MUGUANG_ROOT` 指定根目录，`MUGUANG_NO_BROWSER=1` 关闭自动打开浏览器，`MUGUANG_PORT` / `APP_PORT` 指定端口，`MUGUANG_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` 提供检查更新凭据。
- **检查新版本**：`check-update` 只识别稳定的 `go-vX.Y.Z` Release（忽略 draft 与 prerelease），匹配当前 OS/arch 的资产及 SHA256 digest 并提示结果；**不会自动下载或替换**二进制。私有仓库需要预先配置 token、`gh` 或 `git` 凭据，命令不会输出凭据。

完整布局、端口优先级与退出行为见 [Go Runtime 使用指南](docs/go-runtime.md)。

## 选择安装方式

| 方式 | 启动入口 | 数据位置 |
| --- | --- | --- |
| Windows x64 便携 ZIP | 完整解压后双击 `launch.exe` | 解压目录下的 `runtime` |
| Linux 源码发行包 | 安装后运行 [start.sh](scripts/start.sh) | 默认 `runtime`，尊重 `APP_DATA_HOME` |
| macOS Apple Silicon 源码发行包 | [install.command](scripts/install.command) 与 [start.command](scripts/start.command) | 默认 `runtime`，目标平台验证待跑 |
| Docker Compose | `docker compose up --build -d` | 持久卷 `muguang-data` |
| 源码运行 | Node.js 24、`npm ci`、构建后 `npm start` | 默认项目目录，可设 `APP_DATA_HOME` |

### Windows 便携版

从私有 Releases 下载 `muguang-studio-windows-x64-portable.zip`，完整解压后双击 `launch.exe`。ZIP 包含 Node.js、应用和生产依赖，启动器会打开浏览器。

请保留 `launch.exe`、`node`、`app` 的相对位置。`launch.exe` 依赖同目录的完整包结构，单独复制这个文件无法运行。模型调用仍需要网络和自己的渠道配置。

使用包内停止入口或 `launch.exe --stop` 停止服务，`launch.exe --status` 查看状态。实际端口记录在运行目录的 `run/server.port`。

### Linux 与 macOS 源码发行包

Linux 下载 `muguang-studio-linux-source.tar.gz`，macOS Apple Silicon 下载 `muguang-studio-macos-arm64-source.tar.gz`。校验随包提供的 `SHA256SUMS.txt` 后解压，在目录内运行。

```sh
sh scripts/install.sh
sh scripts/start.sh
```

安装器优先使用 Node.js 24，也可下载并校验项目指定的 Node 运行时，在目标系统安装生产依赖。macOS 还提供 Finder 双击入口 [install.command](scripts/install.command) 与 [start.command](scripts/start.command)。这些平台的验证状态见下文，发行流程详见 [分发说明](docs/distribution.md)。

### Docker Compose

```sh
docker compose up --build -d
docker compose ps
```

[Dockerfile](Dockerfile) 使用 Node.js 24 多阶段构建，运行进程为 UID/GID 10001 的非 root 用户，内置 FFmpeg。[compose.yaml](compose.yaml) 将数据保存在 `/var/lib/muguang` 持久卷，宿主机默认只发布 `127.0.0.1:8787`。更新容器时保留该卷。

### 从源码运行

需要 Node.js 24、npm 和有仓库权限的 GitHub CLI。可以先执行 `gh auth login`，自动化环境通过 secret 管理注入 `GH_TOKEN`。

```sh
gh repo clone zjccc1999/muguang-studio
cd muguang-studio
npm ci
npm run build
npm start
```

默认访问 `http://127.0.0.1:8787`。开发模式使用 `npm run dev`。本地视频处理、缩略图和媒体探测需要可用的 FFmpeg 与 ffprobe，源码和便携环境应确认它们在 PATH 中。

## 首次登录并配置模型

首次启动默认管理员账号为 `admin@zjccc`，密码为 `zjccc`。如果通过 `APP_ADMIN_EMAIL` 或 `APP_ADMIN_PASSWORD` 覆盖，应用会使用覆盖值。首次初始化信息仍会写入数据目录中的 `initial-admin.txt`。源码直启通常位于 `data/initial-admin.txt`，启动器默认位于 `runtime/data/initial-admin.txt`，Docker 位于卷内 `/var/lib/muguang/data/initial-admin.txt`。

1. 使用首次登录信息进入后台，修改密码并妥善处理首次凭据文件。
2. 在 API 渠道中填入自己的 Base URL 和 API Key，测试连接并选择可用模型。
3. 在大语言 API 配置中可点击“获取可用模型”，按当前表单的协议、地址和已输入或已保存的 Key 查询模型，勾选后保存。
4. 新建项目，上传或编辑剧本，再进入图片生成或项目视频台。

视频、图片与大语言模型的能力、计费和可用性由实际渠道决定。供应商 Key 加密保存在本机，前端不返回明文。不会自动读取 DSH 或其他应用的凭据。

## 接入 Agent

支持 MCP stdio 的平台可以操作项目、保存剧本、查询素材与任务。以下命令适用于已有 Node.js 24、npm 和 GitHub CLI 的 Linux/macOS shell，完成私有仓库克隆、构建、安装、启动和 MCP 配置生成。

```sh
gh repo clone zjccc1999/muguang-studio
cd muguang-studio
npm ci
npm run build
sh scripts/start.sh
node scripts/configure-agent.mjs --data-home ./runtime
```

Windows 便携包首次启动后，在解压目录打开 PowerShell。

```powershell
.\node\node.exe .\app\scripts\configure-agent.mjs --data-home .\runtime
```

脚本默认创建 `read` 和 `write` 权限的 key，配置保存到用户配置目录，包含绝对 Node 与 adapter 路径。默认没有 `generate` 权限，不会输出完整 token。支持 `--output` 指定仓库外新文件，覆盖已有文件必须显式使用 `--force`。

将生成的 `mcpServers` 条目导入平台后，先调用 `studio_capabilities` 和 `studio_list_channels`。需要付费生成时，由管理员显式使用 `--allow-generation` 创建 key，每次调用仍必须提供布尔值 `confirmSpend=true` 和 `idempotencyKey`。超时重试同一任务要保持相同键与参数。

12 个工具、只读配置、远程服务、管理员 Cookie、本机 key 创建和撤销命令见 [Agent 接入文档](docs/agent.md)。

## 每用户 API Key 与批量上传素材接口

每个用户都有独立的 `uuid`（页面显示为“用户 ID”）：新账号默认生成 4 位随机数字，空间不足时自动扩展到最多 8 位；管理员可通过 `/api/admin/users` 新建或修改，要求 4–8 位数字并检查全局唯一。`/api/auth/me`、`/api/auth/login` 与成员管理接口都会返回该字段；旧数据库升级后首次启动会把旧 UUID 自动替换为短数字 ID。普通用户可在右上角头像菜单直接看到并复制自己的用户 ID。

### 获取用户自己的 Agent API Key

登录用户通过 `GET/POST /api/agent-keys` 管理自己的 Key，通过 `DELETE /api/agent-keys/{id}` 撤销。管理员可用 `/api/admin/agent-keys`，在 JSON 中额外传 `userId` 为指定用户签发。

```sh
curl -X POST http://127.0.0.1:8787/api/agent-keys \
  -H "Authorization: Bearer $USER_LOGIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"素材批量上传","scopes":["read","write"]}'
```

响应中的 `token` 以 `mgk_` 开头，只在创建时返回一次；`key.userId` 与 `key.userUuid` 标明所属用户。后续 API 调用使用请求头 `Authorization: Bearer $MUGUANG_API_KEY`。

### 批量上传素材

`POST /api/agent/v1/assets/batch`，需要 `write` 权限，请求类型 `multipart/form-data`。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `files` | 是 | 可重复提交多个文件，单次最多 **50** 个，每个上限 **250MB**；支持位图、视频和音频，不允许 SVG |
| `projectId` | 否 | 所属项目 ID；若填写必须指向现有项目 |
| `category` | 否 | `character`（角色）、`scene`（场景）、`prop`（道具）、`voice`（音色）、`other`（其他）；省略为 `other` |
| `tags` | 否 | 逗号分隔，最多 12 个 |
| `description` | 否 | 素材说明，最多 500 字 |

素材名称取各文件的原始文件名，支持中文；`createdBy` 取 Key 所属用户，不接受客户端伪造的 `userId`。

```sh
curl -X POST http://127.0.0.1:8787/api/agent/v1/assets/batch \
  -H "Authorization: Bearer $MUGUANG_API_KEY" \
  -H "Idempotency-Key: batch-character-0001" \
  -F "files=@角色甲_三视图.png" \
  -F "files=@角色乙_三视图.png" \
  -F "projectId=9" \
  -F "category=character" \
  -F "tags=东京,人物" \
  -F "description=人物三视图批量导入"
```

响应 JSON 包含 `assets`（成功入库的素材数组，含 `id`、`name`、`projectId`、`category`、`filePath` 等）、`uploaded`（成功数）、`failed`（失败数）和 `errors`（逐文件失败原因）。

| 状态码 | 含义 |
| --- | --- |
| `201` | 全部文件上传成功 |
| `207` | 部分文件成功、部分失败；已成功入库的文件不会回滚 |
| `422` | 全部文件失败，`code` 为 `batch_upload_failed` |
| `400` / `401` / `403` | 参数或分类错误 / Key 无效或过期 / 缺少 `write` 权限 |
| `409` | `idempotency_conflict` 或 `request_in_progress` |

可选请求头 `Idempotency-Key` 为 8–128 位字母、数字、点、下划线、冒号或连字符。相同 Key、相同文件内容和参数重试时返回原响应，并带 `Idempotency-Replayed: true`，不会重复入库；同一个幂等键配不同内容返回 `409 idempotency_conflict`。不传幂等键时不会自动去重，幂等记录按 API Key 隔离。

完整 OpenAPI 契约见 `GET /api/openapi.json` 中的 `/assets/batch`；更多鉴权与接入说明见 [Agent 接入文档](docs/agent.md)。

## 完成日常创作

| 任务 | 入口 | 可用操作 |
| --- | --- | --- |
| 编写剧本 | 项目 → 剧本工坊 | 上传 TXT、MD、Fountain、DOCX，在线编辑，运行提示词技能 |
| 生成和整理图片 | 图片生成 | 参考图、风格、模型参数，完成后保存到资产库 |
| 按项目管理素材 | 资产库与素材选择器 | 按项目总文件夹或通用素材浏览，筛选角色、场景、道具等分类 |
| 创作视频 | 项目 → 视频台 | 全能参考、首尾帧、文生视频，素材 `@` 引用与自动保存 |
| 跟踪任务 | `/tasks/images`、`/tasks/videos` | 分别查看图片和视频进度、日志、结果与重试 |

- 普通用户和管理员都可以在项目卡片或列表点击“改名”。管理员还可以在后台项目列表直接改名。名称限制为 1–40 个字符，改名保留分集、片段、素材、任务和负责人。
- 管理员后台项目列表提供“删除”按钮，需要二次确认。普通用户没有删除权限，项目删除后素材归入通用素材，已生成成片保留在任务中心。
- 图片生成结果可以保存到根目录的通用素材，也可保存到指定项目的角色、场景、道具或其他分类。资产库会创建独立副本，后续不随原生成产物的保存期限自动删除。
- 图片素材选择器先按项目文件夹组织，也支持通用素材和跨文件夹选择，引用编号按选择顺序确定。
- 复制镜头采用 `E01-F001-1`、`E01-F001-2` 等编号，保留提示词、`@` 引用、参考素材与原镜头参数。
- 失败任务的主按钮可按原参数重试，生成重试仍可能产生新的渠道费用。

## 使用和编辑技能

内置三个技能，管理员可以编辑技能内容、输入项与启停状态，也可新增自定义技能。每次执行读取当前保存的规范。

| 技能 | 输出用途 | 内置参考 |
| --- | --- | --- |
| AI 短剧资产设计师 | 角色、道具、场景提示词 | 人物五格设定板、道具三视图 |
| 角色服装设计师 | 服装方案与绘图提示词 | 时代、身份与场景约束 |
| Flova 情绪分镜导演 | 最长 45 秒、1–18 镜的表演分镜 | 50 条表演库、镜头语言、多语言对白时长 |

技能原始规范与参考文件在 [skills-data](server/skills-data/)，管理员修改保存在本机数据库。内置技能可停用，历史运行记录保留。Flova 情绪分镜导演启动时会比对内置文件的 SHA-256 指纹，内置规范更新后会自动同步到已有数据库；同步后若管理员在后台改过该技能内容，后续内置更新会保留管理员的自定义版本。

## 管理保存期限与空间

管理员在系统设置中分别设置生成产物与日志的保存期限，两者均支持 **7、15、30、90、365 天或永久保存**，默认各 30 天。

- 产物期限覆盖生成视频、生成图片、缩略图和技能输出文本。到期后会实际删除文件或输出内容，后台按计划分批执行。
- 首次启用或缩短期限后有 24 小时宽限。设置同样适用于已有产物，运行中的任务不会被清理。
- 项目源剧本、上传素材和已存为资产库独立副本的素材不会因产物到期自动删除。任务基本状态与费用审计等记录继续保留。
- 日志全局期限覆盖操作记录及已结束任务的日志。管理员在用户管理中点击头像，可独立设置该用户的操作记录期限，或选择继承全局期限。任务日志仍使用全局设置。

永久保存只关闭对应自动到期清理，管理员主动删除和外部文件维护仍会生效。

## 开启同一局域网访问

默认仅监听本机回环地址。管理员在系统设置中开启“允许局域网访问”并保存，即时切换监听，页面会显示可用局域网地址。同一局域网的其他设备打开该地址后仍须登录，后台和创作操作继续检查账号权限。

应用不会自动修改防火墙、路由器或端口映射。Docker 还需显式发布所需宿主机地址，例如设置 `MUGUANG_BIND=0.0.0.0`，并确认容器内的局域网开关与发布配置一致。

操作记录可显示 IP 归属地。外部 IP 服务可能不可达或限流，查询失败不影响主体功能，回环和私网地址在本地标注。

## 备份与验证

运行目录由 `APP_DATA_HOME` 指定，已有 `DATA_DIR` 与 `STORAGE_DIR` 可分别覆盖数据和媒体位置。停止服务后，备份实际数据目录、媒体目录与本机应用配置，尤其保留加密所需的 `master.key`。详细目录结构见 [分发说明](docs/distribution.md)。

数据库、上传与生成文件、API Key、MCP secret 配置、运行日志和首次管理员凭据均不应提交到 Git 或放入分发包。

```sh
npm run check
npm test
npm run build
npm run benchmark
npm run analyze
```

性能基准使用独立合成数据。本轮首页最近项目查询约 123 倍、项目列表约 31 倍、用户统计约 39 倍、大项目详情约 1.3 倍，用户日志首屏约 0.95 倍。登录页所需 JS gzip 从 309,494 降到 102,535 字节，约减少 66.9%。这些数值的口径、回退项和复测命令见 [性能说明](docs/performance.md)，不代表整站或模型生成速度的承诺。

## 平台验证范围

| 平台或交付形态 | 当前证据 | 状态 |
| --- | --- | --- |
| Windows x64 源码与便携启动器 | 本机 Node.js 24 环境的构建、启动与回归验证 | 本机已验证，发行 CI 以实际结果为准 |
| Linux x64/arm64 源码发行包 | 已提供目标平台安装与启动脚本 | 目标平台 CI 待跑 |
| Docker Compose | 已提供非 root 镜像、FFmpeg、持久卷和健康检查配置 | 镜像构建与容器运行 CI 待跑 |
| macOS Apple Silicon 源码发行包 | 已提供 arm64 安装流程及 `.command` 入口 | 未在目标 Mac 实测，CI 待跑 |

测试数量随功能迭代变化，以当前命令输出及对应平台 CI 结果为准。
