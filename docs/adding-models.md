# 添加视频模型与图片模型

> 本文是主 [README](../README.md) 的子文档，讲怎么给幕光 Studio 加一个上游模型。
> 目录、环境变量、CLI 见 [Go 运行时与使用指南](go-runtime.md)；后台其他功能见 [使用功能详解](features.md)。

模型不是独立配置项，而是**挂在渠道下面的一组条目**。所以「加模型」= 编辑一个渠道的模型列表。

```
渠道（一个上游 API）            models 列表
├─ provider: seedance      →   ├─ kind: video  · 模型 A
├─ baseUrl: https://...    →   ├─ kind: video  · 模型 B
├─ apiKey: 加密存储         →   └─ kind: image  · 模型 C
└─ 并发/超时/代理
```

## 目录

- [支持的渠道协议](#支持的渠道协议)
- [在后台操作（推荐）](#在后台操作推荐)
- [添加视频模型](#添加视频模型)
- [添加图片模型](#添加图片模型)
- [计费怎么算](#计费怎么算)
- [常见报错](#常见报错)
- [两个容易踩的坑](#两个容易踩的坑)

## 支持的渠道协议

`provider` 只能是这四个之一，填别的会返回 `400 不支持的渠道协议`：

| provider | 用途 |
| --- | --- |
| `seedance` | Seedance / zhenzhen AI 系异步视频接口（内置默认渠道用的就是它） |
| `ark` | 火山方舟（Ark）协议 |
| `openai_video` | OpenAI 视频接口风格 |
| `demo` | 本地演示渠道：不调用任何外部服务，用于离线试用与联调。免填 Base URL 与 API Key |

## 在后台操作（推荐）

1. 用管理员账号登录，进入 **后台 → API 渠道**。
2. 选一个已有渠道点「编辑配置」，或点「新增渠道」。
3. 表单里的**视频模型**与**图片模型**是两个分栏，各自有「添加模型」。
4. 填完点保存。模型列表整体写入 SQLite，重启不会丢失，**也不会把管理员删掉的默认模型自动加回来**。
5. 保存后建议先点一次渠道的连通性测试，再回到创作台提交一个最便宜的任务验证端到端。

走 API 的话是这两个端点（需要管理员会话）：

```
POST  /api/admin/channels            新建渠道（含 models）
PATCH /api/admin/channels/{id}       修改渠道（含 models，整体替换）
```

请求体字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 渠道名称，1–40 个字符 |
| `provider` | 是 | 见上表，默认 `seedance` |
| `baseUrl` | 是（`demo` 除外） | 必须以 `http://` 或 `https://` 开头，结尾的 `/` 会自动去掉 |
| `apiKey` | 视渠道 | 以 AES-256-GCM 加密入库，只回显掩码；`demo` 渠道忽略此字段 |
| `models` | 是 | 至少一个模型，否则 `400 至少需要配置一个模型` |
| `enabled` | 否 | 是否启用 |
| `isDefault` | 否 | 设为默认渠道（首个渠道会自动成为默认） |
| `priority` | 否 | 数值越小越优先 |
| `concurrencyLimit` | 否 | 该渠道的并发上限 |
| `timeoutSeconds` | 否 | 单次请求超时 |
| `proxyUrl` | 否 | 该渠道专用的出站代理，优先级高于后台全局代理 |
| `notes` | 否 | 备注 |

## 添加视频模型

```json
{
  "kind": "video",
  "key": "my-model-v1",
  "id": "vendor-model-id-{task}",
  "name": "我的视频模型",
  "description": "文生视频 / 首尾帧 / 多模态参考 · 4–15 秒 · 720P",
  "durations": [4, 5, 6, 8, 10, 12, 15],
  "resolutions": ["480P", "720P"],
  "ratios": ["9:16", "16:9", "1:1"],
  "modes": ["text", "first_last", "omniref"],
  "supportsAudio": true,
  "billingUnit": "second",
  "pricePerSecond": 0.3,
  "pricePerSecondByResolution": { "480P": 0.2, "720P": 0.3 }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `kind` | 否 | `video`；**省略时默认就是 video** |
| `id` | **是** | 发给上游的模型 ID。缺了会报 `第 N 个模型缺少模型 ID` |
| `key` | 否 | 站内唯一标识；不填则等于 `id`。**同一渠道内不能重复** |
| `name` | 否 | 创作台显示名；不填则等于 `id` |
| `description` | 否 | 选择模型时的副标题 |
| `durations` | 否 | 可选时长（整数秒）。接受数组，也接受 `"4,5,8,10"` 这种逗号字符串。空则默认 `[5,10]` |
| `resolutions` | 否 | 白名单：`480P` `720P` `1080P` `2K` `4K` |
| `ratios` | 否 | 白名单：`9:16` `16:9` `1:1` `4:3` `3:4` `21:9` `自适应` |
| `modes` | 否 | 白名单：`text`（文生视频）`first_last`（首尾帧）`omniref`（多模态参考）。决定创作台显示哪些参考图入口 |
| `supportsAudio` | 否 | 默认 `true`；只有显式 `false` 才关闭 |
| `billingUnit` | 否 | `second`（默认，按秒）或 `video`（按条）。上游按条计费的模型必须设为 `video`，此时用 `pricePerVideo` / `pricePerVideoByResolution` |
| `pricePerSecond` | 否 | **每秒**基础单价（元 / 秒），用于估算与扣费；某分辨率没有单独定价时回落到它 |
| `pricePerSecondByResolution` | 否 | 按分辨率覆盖的每秒单价（元 / 秒），如 `{ "480P": 0.2, "720P": 0.3 }`。键不区分大小写，只保留 `resolutions` 里有的分辨率；取值必须在 0–1000000 之间，不合法整次保存返回 400。**同名分辨率优先于 `pricePerSecond`**；全部键都无效时该字段不会保存 |
| `pricePerSecondWithVideoRef` | 否 | **含参考视频时**的每秒基础单价（元 / 秒），仅按秒计费且全能参考模式带参考视频时生效（如 Seedance 2.5 按秒折扣版：无参考素材与视频参考两档价）。不填 / 留空 = 不区分，沿用 `pricePerSecond`；`billingUnit=video` 时忽略。取值 0–1000000，不合法整次保存返回 400 |
| `pricePerSecondByResolutionWithVideoRef` | 否 | 含参考视频时按分辨率覆盖的每秒单价（元 / 秒），规则同上；同名分辨率优先于 `pricePerSecondWithVideoRef`。只在同时给出 `pricePerSecondWithVideoRef` 时保存 |
| `pricePerVideo` | `billingUnit=video` 时否 | **每条视频**基础单价（元 / 条）；某分辨率没有单独定价时回落到它 |
| `pricePerVideoByResolution` | 否 | 按分辨率覆盖的每条视频单价（元 / 条）。键不区分大小写，优先于 `pricePerVideo`；按条计费时视频时长不参与价格计算 |

### `id` 里的 `{task}` 占位符

`id` 可以带 `{task}`，后端会按创作台选择的模式替换后发给上游：

| 创作台模式 | `{task}` 替换为 |
| --- | --- |
| 文生视频（`text`） | `t2v` |
| 首尾帧（`first_last`） | `i2v` |
| 多模态参考（`omniref`） | `multi` |

例如 `id` 写成 `vendor-model-{task}`，文生视频时上游收到 `vendor-model-t2v`。上游对三种模式用同一个模型 ID 的话，就不要写占位符。

## 添加图片模型

```json
{
  "kind": "image",
  "key": "my-image-v1",
  "id": "vendor-image-id",
  "name": "我的图片模型",
  "description": "文生图 / 参考图编辑 · 1K–2K · PNG",
  "resolutions": ["1K", "2K"],
  "ratios": ["1:1", "9:16", "16:9"],
  "supportsEdit": true,
  "maxRefs": 4,
  "outputFormats": ["png", "jpeg"],
  "supportsTransparent": false,
  "supportsQuality": false,
  "price": 0.2,
  "priceByResolution": { "1K": 0.2, "2K": 0.35 }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `kind` | **是** | **必须显式写 `image`**；不写会被当成视频模型 |
| `id` | **是** | 上游模型 ID |
| `key` / `name` / `description` | 否 | 同视频模型 |
| `resolutions` | 否 | 白名单：`1K` `1.5K` `2K` `4K` `8K`；空则默认 `1K` |
| `ratios` | 否 | 白名单：`auto` `1:1` `2:3` `3:2` `3:4` `4:3` `4:5` `5:4` `9:16` `16:9` `21:9` `1:4` `4:1` `1:8` `8:1`；空则默认 `1:1` |
| `outputFormats` | 否 | 白名单：`png` `jpeg` `webp` `gif`（**SVG 已禁用**）；空则默认 `png` |
| `supportsEdit` | 否 | 是否支持参考图编辑。开启后创作台显示参考图入口 |
| `maxRefs` | 否 | 最多参考图张数，0–30；`supportsEdit` 为真且未填时默认 4 |
| `supportsTransparent` | 否 | 是否支持透明背景 |
| `supportsQuality` | 否 | 是否显示质量档位 |
| `qualityOptions` | 否 | 质量档位列表；不填默认 `auto` `low` `medium` `high` |
| `price` | 否 | 基础单价（人民币）；必须在 0–1000000 之间 |
| `priceByResolution` | 否 | 按分辨率覆盖单价；**同名键优先于 `price`** |

## 计费怎么算

统一按 **`100 算力 = ¥1`**（即 1 算力 = ¥0.01）。

- **视频**：`billingUnit=second`（默认）时，先按分辨率取价——优先 `pricePerSecondByResolution[选择的分辨率]`，取不到才用 `pricePerSecond`；再乘以 `实际秒数`。例：`pricePerSecond = 0.3`、`pricePerSecondByResolution = { "480P": 0.2 }`，选 480P 拍 10 秒 → ¥2 → 200 算力；选 720P 拍 10 秒 → ¥3 → 300 算力。时长会被夹到该模型 `durations` 允许的上限之内；旧任务重试时超出上限也会先收敛再计费，并按原任务的 `resolution` 重新取价。
- **含参考视频的视频**：模型配置了 `pricePerSecondWithVideoRef` 时，全能参考模式（`omniref`）的参考素材里只要含至少 1 段视频，就改取参考视频档——优先 `pricePerSecondByResolutionWithVideoRef[分辨率]`，取不到用 `pricePerSecondWithVideoRef`，再乘秒数；只有图片 / 音频参考或文生、首尾帧模式仍走基础档。例：Seedance 2.5 按秒折扣版 720P 10 秒，无参考视频 ¥4.29 → 429 算力，带参考视频 ¥8.57 → 857 算力。任务重试沿用原任务的参考素材重新判断档位。创作台底部预估、画布节点算力与后端扣费走同一套规则。
- **按条视频**：`billingUnit=video` 时，优先取 `pricePerVideoByResolution[选择的分辨率]`，取不到才用 `pricePerVideo`；每生成一条视频只收一次，4–30 秒等上游固定价模型不会按时长放大费用。例：720P 为 ¥6.2、1080P 为 ¥10.6，则无论选择 4 秒还是 30 秒，分别都是 620 或 1060 算力。
- **图片**：优先取 `priceByResolution[选择的分辨率]`，取不到才用 `price`。上例选 2K → ¥0.35 → 35 算力。

扣费在提交任务时一次性预扣，失败或取消时按任务记录退回（幂等，不会重复退）。净消耗统计只算**实际扣费且未退回**的部分。

## 常见报错

| 报错 | 原因 |
| --- | --- |
| `400 至少需要配置一个模型` | `models` 是空数组，或整个字段没传 |
| `400 第 N 个模型缺少模型 ID` | 第 N 项的 `id` 为空 |
| `400 模型标识重复：xxx` | 同一渠道里两个模型用了相同 `key`（不填 `key` 时取 `id`，所以两个相同 `id` 也会撞） |
| `400 不支持的渠道协议` | `provider` 不在四个支持值里 |
| `400 Base URL 需以 http:// 或 https:// 开头` | 少了协议头，或者写成了 `ftp://` |
| `400 渠道名称需为 1–40 个字符` | 渠道名太长或为空 |
| `400 不支持的图片输出格式：xxx` | `outputFormats` 里写了 `svg` 之类不在白名单的值 |
| `400 图片模型价格必须在 0–1000000 之间` | 价格是负数、NaN 或过大 |
| `400 视频模型每秒价格必须在 0–1000000 之间` | `pricePerSecond` 或 `pricePerSecondByResolution` 里某项是负数、NaN 或过大 |
| `400 视频模型参考视频每秒价格必须在 0–1000000 之间` | `pricePerSecondWithVideoRef` 或 `pricePerSecondByResolutionWithVideoRef` 里某项是负数、NaN 或过大 |
| `400 视频模型每条价格必须在 0–1000000 之间` | `billingUnit=video` 时，`pricePerVideo` 或 `pricePerVideoByResolution` 里某项是负数、NaN 或过大 |

## 两个容易踩的坑

**1. 非法枚举值是「静默丢弃」，不是报错。**

`resolutions`、`ratios`、`modes`、`outputFormats` 这些字段，后端只保留白名单内的值，其余**直接丢掉、不报错**。所以写成 `"modes": ["img2vid"]` 不会收到 400，而是保存后创作台根本看不到对应入口。

> 保存后回后台再看一眼模型配置，确认枚举值还在。

**2. 图片模型忘了写 `"kind": "image"`。**

`kind` 省略时默认是 `video`。漏了这个字段，你的图片模型会以视频模型的身份出现——`resolutions` 里的 `1K`/`2K` 也不在视频白名单里，会被丢掉，最后得到一个几乎不可用的条目。

---

← 返回 [主 README](../README.md)　|　相关：[使用功能详解](features.md)　|　[环境变量与安全](configuration.md)
