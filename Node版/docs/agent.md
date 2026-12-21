# 使用 Agent 操作幕光 Studio

幕光通过本机 MCP stdio adapter 和带权限的 HTTP API，让支持 MCP 的 Agent 平台读取项目、保存剧本、查询素材并提交生成任务。

- 需要 Node.js 24。Windows 便携包内置 Node，可直接使用包内可执行文件。
- 默认配置只新建 `read` 和 `write` 权限，不授予 `generate`。付费提交还要求每次传入 `confirmSpend=true` 与稳定的幂等键。
- 源仓库 `zjccc1999/muguang-studio` 为公开仓库，可直接访问和克隆。
- API Key 属于本机 secret。配置默认放在用户配置目录，创建权限为 `0600`，终端不会回显完整 token。Windows 仍应通过 NTFS ACL 限制其他账号读取。
- Studio 当前使用共享工作区。API Key 权限区分读取、写入和生成，项目列表及素材列表不提供独立租户隔离。

## 完成安装和首次启动

### 从公开仓库安装

GitHub CLI 登录后即可克隆。无交互环境可预先通过运行环境的 secret 管理注入 `GH_TOKEN`。安装器只使用明确提供的 GitHub 凭据，不会读取 DSH 凭据。源码构建路径需要已有 Node.js 24 和 npm，先构建前端，再调用现有安装与启动脚本。

```sh
gh auth login
gh repo clone zjccc1999/muguang-studio
cd muguang-studio
npm ci
npm run build
sh scripts/install.sh
sh scripts/start.sh
```

[install.sh](../scripts/install.sh) 安装生产依赖并优先使用本机 Node.js 24，也可以下载项目指定的 Node 24 运行时。[start.sh](../scripts/start.sh) 使用 `runtime/data` 和 `runtime/storage` 保存运行数据。

### 安装已有发行包

发行资产可从 GitHub Releases 下载，也可以使用 GitHub CLI。下面会下载当前系统对应的 Linux 源码发行包，解压后运行现有安装器。

```sh
gh release download --repo zjccc1999/muguang-studio --pattern muguang-studio-linux-source.tar.gz --pattern SHA256SUMS.txt
sha256sum --check SHA256SUMS.txt --ignore-missing
mkdir -p muguang-studio
tar -xzf muguang-studio-linux-source.tar.gz -C muguang-studio --strip-components=1
cd muguang-studio
sh scripts/install.sh
sh scripts/start.sh
```

macOS Apple Silicon 将下载文件名换为 `muguang-studio-macos-arm64-source.tar.gz`。macOS 的摘要工具可使用 `shasum -a 256`，将结果与 `SHA256SUMS.txt` 中的对应项比较。

现有 [install-release.sh](../scripts/install-release.sh) 也支持 `GH_TOKEN` 或已登录的 `gh` 读取发行元数据。安装目录和版本由 `MUGUANG_INSTALL_DIR` 与 `MUGUANG_VERSION` 控制。若私有资产的浏览器下载地址返回 404，直接使用上述 `gh release download` 路径。安装脚本自身不会被本接入功能修改。

Windows 从私有发行页或 GitHub CLI 下载 `muguang-studio-windows-x64-portable.zip`，解压后双击 `launch.exe` 完成首次初始化。首次启动默认管理员为 `admin@zjccc`，密码为 `zjccc`。如果通过环境变量覆盖，首次登录信息以数据目录中的 `initial-admin.txt` 为准。

## 一条命令生成 MCP 配置

先启动一次 Studio，确保数据库和管理员账号已经初始化。脚本不会创建空数据库，也不会自动接管其他应用的凭据。

使用源码目录直接 `npm start` 时，默认数据位于项目的 `data`。使用 [start.sh](../scripts/start.sh) 时，默认数据位于项目的 `runtime/data`。配置脚本会识别活动的 shell 启动器记录。发现多个候选数据库时会停止，并要求明确指定 `--data-home`。

```sh
node scripts/configure-agent.mjs --data-home ./runtime
```

安装器下载的 Node 不在 PATH 时，在 Linux 或 macOS 使用项目内置运行时。

```sh
.runtime/node/bin/node scripts/configure-agent.mjs --data-home ./runtime
```

Windows 便携版在解压目录打开 PowerShell，使用包内 Node 与 app 下脚本。数据默认识别为便携包的 `runtime`，可显式指定以消除歧义。

```powershell
.\node\node.exe .\app\scripts\configure-agent.mjs --data-home .\runtime
```

默认生成位置如下。

| 系统 | 默认文件位置 | 访问限制 |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\MuguangStudio\mcp-config.json` | 调用 `chmod 0600`，实际隔离依赖所在用户目录的 NTFS ACL |
| Linux | `$XDG_CONFIG_HOME/muguang-studio/mcp-config.json` 或 `~/.config/muguang-studio/mcp-config.json` | 文件 `0600`，新建目录 `0700` |
| macOS | `$XDG_CONFIG_HOME/muguang-studio/mcp-config.json` 或 `~/.config/muguang-studio/mcp-config.json` | 文件 `0600`，新建目录 `0700` |

成功输出只包含配置路径、Node 路径、adapter 路径和权限元数据。JSON 中使用当前 `process.execPath` 与绝对 adapter 路径，不依赖 Agent 平台的启动目录或 PATH。启动器的活动 `server.port` 记录会用于自动识别端口，显式 `--url` 或 `MUGUANG_URL` 仍优先。Windows 便携版需保留解压目录位置，移动后重新生成配置。

指定文件时默认拒绝覆盖。`--force` 明确允许覆盖。脚本拒绝把含 key 的文件写入源码仓库及其符号链接路径。发行包没有 `.git` 时，可以保存到包外层的运行目录，仍建议使用默认用户目录，避免后续重新打包时带入 secret。

```sh
node scripts/configure-agent.mjs --data-home ./runtime --output "$HOME/.config/muguang-studio/mcp-personal.json"
```

只读接入使用 `--read-only`。允许生成时重新创建一枚新 key，添加 `--allow-generation`，并选择新输出文件或显式 `--force`。

```sh
node scripts/configure-agent.mjs --data-home ./runtime --read-only --output "$HOME/.config/muguang-studio/mcp-readonly.json"
node scripts/configure-agent.mjs --data-home ./runtime --allow-generation --output "$HOME/.config/muguang-studio/mcp-generation.json"
```

生成新配置不会自动撤销旧 key。确认平台切换后按后文撤销旧 key。

## 用户 UUID 与批量上传素材

每个用户都有独立的 `uuid`，界面显示为“用户 ID”。新账号默认生成 4 位随机数字，空间不足时自动扩展到最多 8 位；管理员新建或编辑成员时也可以传入自定义用户 ID，要求长度为 **4–8 位数字**并检查全局唯一。旧数据库升级后会在启动时把旧的缺失值或长 UUID 自动替换为短数字 ID。`/api/auth/me`、`/api/auth/login`、成员列表与管理接口都会返回该字段。普通用户可在右上角头像菜单看到并复制自己的用户 ID。

- 每个已启用的登录账号可以通过 `GET/POST /api/agent-keys` 管理自己的 Agent API Key，`DELETE /api/agent-keys/{id}` 撤销自己的 Key。管理员仍可使用 `/api/admin/agent-keys`，创建时额外传 `userId` 即可为指定用户签发。
- 创建 Key 的响应包含 `key.userId` 与 `key.userUuid`。Bearer `mgk_` Key 访问 `/api/agent/v1/capabilities` 时会返回所属用户的 `userUuid`。完整 token 仅创建时返回一次。
- 共享工作区模式不变；批量上传新建的素材 `createdBy` 始终取 Key 所属用户的 ID，不会接受请求体里的 `userId` 代替。

批量入口是 `POST /api/agent/v1/assets/batch`，需要 `write` 权限，使用 `multipart/form-data`。`files` 可重复提交，一次最多 **50** 个文件，每个文件上限 **250MB**；支持位图、视频和音频，不允许 SVG。其他表单字段为 `projectId`、`category`（`character`、`scene`、`prop`、`voice`、`other`，省略为 `other`）、`tags` 和 `description`。`projectId` 若填写必须指向现存项目；素材名称取各文件的原始文件名。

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

全部成功返回 `201`，部分失败返回 `207`，全部失败返回 `422`。成功响应包含 `assets`、`uploaded`、`failed` 和 `errors`；单个失败不会回滚已成功入库的文件。请求体或分类校验失败、拒绝的请求会清理本次临时文件。OpenAPI 契约位于 `/api/openapi.json` 的 `/assets/batch`。

Agent Key 调用时可附带 `Idempotency-Key`（8–128 位字母、数字、点、下划线、冒号或连字符）。相同 Key、相同文件内容与相同参数重试时返回原响应的状态码和 JSON，并带 `Idempotency-Replayed: true`，不会重复创建素材；同一个幂等键配不同文件或参数返回 `409 idempotency_conflict`。不传幂等键时不会去重。幂等记录按 API Key 隔离。

## 导入 Agent 平台

支持 `mcpServers` JSON 的平台可导入生成文件，或者将 `muguang-studio` 条目合并到自己的 MCP 设置。DSH、Claude Desktop、Cursor、Cline、Roo Code 等平台的配置界面和文件位置不同，选择本地 `stdio` 类型并使用生成文件中的 `command`、`args`、`env` 即可。平台若支持只读环境 secret 引用，可把 `MUGUANG_API_KEY` 交给平台的 secret 管理。

以下只展示文件结构，真实值由脚本填写。不要把该结构连同本机 key 提交到仓库、聊天记录或截图。

```json
{
  "mcpServers": {
    "muguang-studio": {
      "command": "/absolute/node",
      "args": ["/absolute/muguang-studio/scripts/agent-mcp.mjs"],
      "env": {
        "MUGUANG_URL": "http://127.0.0.1:8787",
        "MUGUANG_API_KEY": "由配置脚本写入"
      }
    }
  }
}
```

若平台使用 TOML 或其他格式，照录对应的可执行文件、单元素参数列表和两个环境变量。平台必须保留 stdio 的逐行 JSON 消息传输，不要通过会额外输出横幅的交互式 shell 启动。

接入后先调用 `studio_capabilities`，确认 URL、权限与版本，再调用 `studio_list_channels` 查询实际模型参数。前两个调用不会提交模型任务。

## 连接远程 Studio

远程接入使用已由管理员创建的 `mgk_` Key，或明确提供 Studio 管理员 Cookie。Key 只保存于输出文件，不通过命令行参数传递。

已有 key 时，在当前运行环境注入 `MUGUANG_API_KEY`，并设置 `MUGUANG_URL`，再运行配置脚本。已有 key 的权限保持不变，`--allow-generation` 不会给旧 key 加权。

`--cookie-file` 接受一个仅含单行 Cookie 头值的私密文件，例如 `mg_token=...`。该 Cookie 必须由 Studio 管理员明确提供。脚本只请求 `/api/admin/agent-keys` 创建新 key，不读取浏览器、DSH 或其他程序的会话。

```sh
node scripts/configure-agent.mjs --url https://studio.example.org --cookie-file "$HOME/.config/muguang-studio/admin-cookie.txt" --output "$HOME/.config/muguang-studio/mcp-remote.json"
```

该地址是部署示例，替换为实际 Studio 地址。远程部署应使用 HTTPS。管理员接口校验管理员登录态。普通 `mgk_` key 无法访问管理员接口，即使其所属账号是管理员。

## 管理本机 API Key

本机 CLI 直接读取当前安装的数据库，只依赖 Node.js 内置模块。调用者必须拥有数据库文件的读写权限。该能力等同于该 OS 账号对 Studio 数据文件的管理权限，不需要管理员网页登录。服务器没有对外执行该 CLI 的路由，不能把它部署成开放的远程命令入口。

默认 `--user admin` 选择第一个启用的管理员。也可使用用户 ID、邮箱或名称。`--data-home` 对应包含 `data/muguang.db` 的父目录。`APP_DATA_HOME`、`DATA_DIR`、`DB_FILE` 环境变量也可显式定位。

```sh
node scripts/agent-cli.mjs create --data-home ./runtime --output "$HOME/.config/muguang-studio/agent-key.local.json"
node scripts/agent-cli.mjs list --data-home ./runtime
```

创建命令把完整 token 与 key 元数据写入新私密文件，终端仅输出元数据。创建时可使用 `--read-only`、`--allow-generation`、`--name`、`--expires-at`。列出命令只返回 key ID、前缀、权限及时间。

撤销命令必须传入前述列出结果中的实际 key ID。撤销后正在运行的已提交任务不会自动取消，后续 HTTP 请求会被拒绝。

```sh
printf '输入要撤销的 key ID ' >&2
read -r key_id
node scripts/agent-cli.mjs revoke --data-home ./runtime --id "$key_id"
```

## 调用工具和处理付费任务

所有工具来自后端共享 [AGENT_TOOLS 契约](../server/agentContract.js)，当前共 12 项。adapter 不开放管理员配置、任意 URL、任意本机文件读取或 DELETE。

| 工具 | 权限 | 参数要点 |
| --- | --- | --- |
| `studio_capabilities` | read | 无参数 |
| `studio_list_channels` | read | 无参数，返回真实可用模型参数 |
| `studio_list_skills` | read | 无参数 |
| `studio_list_projects` | read | 无参数 |
| `studio_get_project` | read | 字符串 `id` |
| `studio_create_project` | write | 必填 `title` |
| `studio_save_script` | write | 必填 `id` 和 `scriptText`，可选 `scriptFilename` |
| `studio_list_assets` | read | 可选整数 `projectId`、`category`、`type` |
| `studio_run_skill` | generate | `id`、`skillKey`、付费确认与幂等键 |
| `studio_generate_image` | generate | 模型参数、付费确认与幂等键 |
| `studio_generate_video` | generate | 模型参数、`mode`、付费确认与幂等键 |
| `studio_get_task` | read | `kind` 为 `generations`、`image-generations` 或 `skill-runs`，加字符串 `id` |

保存剧本的完整 MCP 请求示例如下。项目 `7` 需替换为当前工作区实际存在的项目 ID。

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"studio_save_script","arguments":{"id":"7","scriptText":"第一场 夜 外 老港口\n雨落在码头。","scriptFilename":"第一集.txt"}}}
```

提交生成前，需要明确确认本次花费并读取当前渠道能力。`confirmSpend` 必须是布尔值 `true`，字符串 `"true"` 会被拒绝。`idempotencyKey` 必须为 8–128 字符，仅允许字母、数字、点、下划线、冒号和连字符。

一次有意创建的任务对应一个唯一幂等键。网络超时后重试相同任务时，必须保留相同的键与完全一致的参数。adapter 会稳定排序对象键，避免相同参数仅因 JSON 字段顺序不同而冲突，数组顺序保持不变。相同键配不同参数会得到 `idempotency_conflict`。adapter 不自动重试，也不会自动生成新键。提交成功后使用返回任务 ID 轮询 `studio_get_task`。

付费控制字段只用于 adapter 校验。转发时，`idempotencyKey` 放入 `Idempotency-Key` 请求头，`confirmSpend` 和该键都不会混入模型请求体。后端再次检查 `generate` 权限与持久化幂等记录。

## 调整超时与消息限制

adapter 从环境变量读取以下设置。只需要接入已有 API 时，无需安装任何 npm 依赖。

| 环境变量 | 默认值 | 范围与作用 |
| --- | --- | --- |
| `MUGUANG_URL` | `http://127.0.0.1:8787` | Studio 根地址，也接受 `/api/agent/v1` 后缀 |
| `MUGUANG_API_KEY` | 必填 | 有效的 `mgk_` key |
| `MUGUANG_TIMEOUT_MS` | `30000` | 10–300000 毫秒，覆盖 HTTP 头与响应体读取 |
| `MUGUANG_MAX_INPUT_BYTES` | `1048576` | 单条输入行上限，256–3145728 字节 |
| `MUGUANG_MAX_RESPONSE_BYTES` | `1048576` | 单次 HTTP 响应体上限，256–8388608 字节 |

环境变量优先于项目 `.env`。可通过配置 CLI 的 `--env-file` 或 `APP_ENV_FILE` 指定本应用的环境文件。读取过程只消费应用与 Agent 的明确白名单字段，不读取 DSH、模型供应商或 GitHub secret。生成的 MCP 条目只写入 Studio URL 与 Agent key。

stdio 支持 `initialize`、`tools/list`、`tools/call`、`ping` 和单向 notification。每行一个 JSON-RPC 2.0 消息，stdout 只包含 JSON，错误诊断写入 stderr。通知不返回响应，也不执行缺少请求 ID 的工具调用。批量 JSON-RPC 数组与旧式 `Content-Length` framing 不受支持。

HTTP 重定向会直接拒绝，不会向跳转地址转发 API Key。HTML、无效 JSON、标量 JSON 或超大响应会被丢弃。成功工具响应提供文本 `content` 和对象型 `structuredContent`，工具错误返回 `isError=true`，JSON-RPC 协议错误使用标准 error 对象。错误正文与返回值中疑似 `mgk_` key 会被脱敏。

## 验证接入

以下测试只使用回环 HTTP mock 与独立临时 SQLite 数据库，不访问真实供应商，也不生成真实付费任务。

```sh
node --test tests/agent-mcp.test.mjs
```

覆盖工具数量与发现、项目读取、剧本字段、付费拒绝、同键重放、参数和枚举校验、路径限制、响应大小、超时、通知、逐行传输、stdout、配置权限、覆盖保护、Cookie 创建以及本机 key 的创建、列出和撤销。

| 现象 | 排查动作 | 处理后验证 |
| --- | --- | --- |
| 本机数据库不存在或账号未初始化 | 先启动 Studio，确认 `APP_DATA_HOME` 与启动器一致 | 再运行配置命令 |
| 发现多个数据库 | 明确设置 `--data-home` 或 `DB_FILE` | `studio_list_projects` 核对当前工作区 |
| `agent_unauthorized` | 确认 key 未撤销、未过期且所属账号启用 | `studio_capabilities` |
| `insufficient_scope` | 创建具备所需权限的新 key 并更新配置 | 再读取 capabilities 中 scopes |
| `spend_confirmation_required` | 本次获得明确付费确认后传布尔值 `true` | 同一任务沿用原幂等键 |
| `request_timeout` 或 `request_in_progress` | 先核实任务列表，避免另造新键提交 | 查询原任务结果 |
| `invalid_response` | 确认根地址未指向登录页、代理错误页或静态站 | `studio_capabilities` |
| `response_too_large` | 缩小查询或适度提高响应上限 | 重试读取 |
| 输出文件已存在 | 使用新路径，或明确允许后加 `--force` | 平台重新载入配置 |
