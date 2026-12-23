# 环境变量与安全

> 本文是主 [README](../README.md) 的子文档。完整变量优先级、端口解析、路径推导见 [Go 运行时与使用指南](go-runtime.md)。

## 目录

- [配置与环境变量](#配置与环境变量)
- [安全与数据](#安全与数据)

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

`MUGUANG_UPDATE_REPO`、`MUGUANG_GITHUB_API` 可覆盖更新仓库与 GitHub API 基址；完整变量、端口与路径优先级见 [Go 运行时与使用指南](go-runtime.md)。

## 安全与数据

- **本地数据**：SQLite（WAL 模式）与媒体文件保存在本机。停止服务后同时备份数据目录、媒体目录与 `<数据目录>/master.key`（或你的 `APP_SECRET`）；丢失密钥后已保存的渠道 API Key 无法解密。Docker 部署备份持久卷 `/data`。
- **凭据保护**：渠道 API Key 以 AES-256-GCM 在本机加密存储，只显示掩码提示；登录密码用 scrypt 加盐哈希，会话 Cookie 为 `HttpOnly`、`SameSite=Lax`。Agent API Key 只以 SHA-256 哈希入库，明文仅在创建时返回一次。
- **数据可见范围（共享工作台）**：本实例是单工作区模型，**所有账号共享同一份数据可见性**——任意登录用户都能在列表与详情中看到全部项目、剧本、分镜、素材与生成记录（含提示词与技能输出）。写操作按所有者隔离：取消、重试、删除等只允许任务所有者或管理员执行，越权返回 403。因此「谁能登录这个实例」等于「谁能读到全部内容」；需要按人隔离数据的部署，应在网络层限制可访问来源，或先改造为多租户模型。
- **Agent API 权限**：`read` 用于读取能力、项目、素材和任务；`write` 用于修改项目、剧本、分镜与素材（含批量上传）；`generate` 用于提交视频/图片/技能生成及取消、重试。生成类请求必须携带 8–128 字符的 `Idempotency-Key`；不开放删除操作；每个 Key 限流 180 次/分钟。
- **外部地址防护**：生成任务下载上游返回的结果地址前会校验目标——指向回环或内网主机的地址，只有与该渠道自身 `Base URL` 同主机时才允许，避免借渠道读取本机与局域网服务。自建（内网）渠道不受影响。
- **CORS / CSRF**：服务不放开跨域资源共享；带登录 Cookie 的写请求若携带 `Origin`，只接受同源或 `PUBLIC_BASE_URL` / 后台 `publicBaseUrl` 声明的来源，否则返回 403。Bearer 方式的 Agent API 不走该 Cookie 规则。局域网访问默认开启（监听 `0.0.0.0`），所有设备仍需登录；管理员可在后台关闭“允许局域网访问”切回仅本机监听。应用不会修改系统防火墙或路由器映射，首次局域网访问请放行系统防火墙端口并尽快修改默认管理员密码。
- **敏感文件**：`.env`、`runtime/`、`data/`、`storage/`、日志、数据库、`master.key`、`initial-admin.txt` 不要提交到 Git 或放入发布包。

---

← 返回 [主 README](../README.md)　|　相关：[平台安装与运行](platforms.md)　|　[添加视频模型与图片模型](adding-models.md)
