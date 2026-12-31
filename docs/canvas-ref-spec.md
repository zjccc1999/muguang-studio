# 参考站画布外观规格测绘（canvas-ref-spec）

> 测绘对象：`https://api.seedance.nz/canvas/cd90bd7a629f451c9be819670b22e50a`（p2，只读观察）
> 方式：ego-browser 读 DOM / `getComputedStyle` / `getBoundingClientRect`，仅点击选中节点、开关弹窗。未改任何数据、未提交生成。
> 产出物：本文件 + `../.tmp/ref/scout-*.png` 截图 + `../.tmp/ref/*.html|json` 原始 DOM/样式导出。
> 截图链接均相对 `docs/`。

## 0. 环境事实

| 项 | 值 |
|---|---|
| 视口 | `2368 × 1189`，DPR 1，页面无滚动（scrollY 0） |
| 根容器 | `.canvas-editor-root` → `[0,0,2368,1189]`，`display:flex`，`background: rgb(0,0,0)` |
| React Flow 根 | `.react-flow.light.canvas-still-wires`，`[0,0,2368,1189]`，`overflow:hidden`，背景由 `.canvas-editor-root` 的纯黑提供 |
| 字体 | `"Public Sans", sans-serif`；根 16px/24px 400 |
| 数据规模 | 37 条边、4 个 group、4 个 video、约 30 个 image/text/audio 节点 |
| 初始视图 | `.react-flow__viewport` transform `matrix(0.357721,0,0,0.357721,-557.447,-257.096)`（缩放 35.8%） |
| 主题色 | 主橙 `lab(70.814 18.3009 49.1648)`；文字白 `lab(95.3764 0.107527 1.52063)`；深色卡片 `#1f1f1f`；muted 文字 `lab(94.6 0 0 / 0.6)`（即 white/60） |
| 干扰元素 | 真实账号会话里左上「切换侧栏」曾展开导航抽屉、顶部有「创作体验季」促销条，均非画布本体；本报告所有坐标均为视口坐标 |

> 说明：Tailwind v4 暗色主题下，`rounded-lg`=**16px**、`rounded-md`=**12.8px**、`rounded-xl`=**22.4px**、`rounded-[16px]`=16px。下文一律给计算后的 px。

---

## A. Composer（节点下方输入条）——最重要

### A.1 出现条件与定位

- **触发**：单击任意节点 → 节点获得 `.selected`（`z-index:1000`），同时 React Flow 在画布浮层里插入 `div.react-flow__node-toolbar[data-canvas-panel="bottom"].canvas-generation-panel`。
- **DOM 位置**：`.react-flow__node-toolbar` 是 React Flow NodeToolbar，**不属于节点 DOM**，是叠加在画布上的绝对定位 portal，样式按屏幕像素渲染，**不随画布缩放**（35.8% 时节点仅 89px 宽，composer 仍为 640px 宽、14px 字号）。
- **锚定公式**（实测）：
  - 水平：`left = 节点中心 X`，`transform: translate(Xpx, Ypx) translate(-50%, 0%)` → **与节点水平居中**。
  - 垂直：`Y = 节点底边 + 16px`（草稿节点底 851 → 面板顶 867.1；视频节点底 707.3 → 面板顶 723.3）。
  - 示例 style：`position:absolute; transform: translate(689.538px, 867.127px) translate(-50%, 0%); z-index:1001; --panel-width:2272px; --panel-height:926px; translate: clamp(-50% - 44.7px, clamp(50% - 609.5px, 0px, -50% + 1662.5px), 50% + 44.7px)`。
  - `translate` 里的 clamp 是**视口边界避让**：面板宽度会按可用空间收缩，贴边时不再居中。
- **随动**：面板 absolute 跟随所选节点位置；节点拖拽理论跟随（未实际拖拽，遵循 data-id 绑定）。**选中/展开时画布会自动平移（auto-pan）**：本次观测 viewport Y 从 -257 → -549（选中草稿节点后）→ -44（选中视频节点后）→ 展开时再次平移。复刻时至少保证「面板超出视口时自动平移/夹取」。
- **关闭**：`Esc` 或点击空白画布 → `.selected` 移除、`.canvas-generation-panel` 消失。
- **顶部伴随工具条** `.react-flow__node-toolbar[data-canvas-panel="top"]`：位于节点上方，`translate(cx, nodeTop - ~19px) translate(-50%,-100%)`，z-index 1001。
  - 草稿节点：2 个胶囊按钮，容器 174×40 @(603,703)（节点顶 762 → 间距约 19px）。
  - 视频节点：一整条富工具条 689×46 @(753.5,72)。

### A.2 根容器（.canvas-generation-panel）

class 原文（去重后关键片段）：
```
react-flow__node-toolbar nodrag nopan nowheel border-border bg-card text-foreground
canvas-generation-panel z-40 w-max max-w-[min(880px,var(--panel-width))] min-w-[min(640px,var(--panel-width))]
overflow-visible rounded-[16px] border shadow-[0_2px_4px_rgba(0,0,0,.1),0_4px_6px_-1px_rgba(0,0,0,.1)]
dark:border-white/10 dark:bg-[#1f1f1f] dark:text-white
data-canvas-panel="bottom" data-id="node_<id>"
```
| 属性 | 计算值 |
|---|---|
| background | `rgb(31,31,31)`（`#1f1f1f`） |
| border | `1px solid oklab(1 0 0 / 0.1)`（white/10） |
| border-radius | `16px` |
| box-shadow | `rgba(0,0,0,.1) 0 2px 4px 0, rgba(0,0,0,.1) 0 4px 6px -1px` |
| color / font | `#fff`；Public Sans 16px/24px 400 |
| z-index | 1001 |
| transition | `opacity .12s`；内层 `.canvas-node-composer-enter` 负责入场 |
| 宽度 | 草稿=图片：`640px`（min 640）；视频：`654px`（内容撑开，上限 880） |
| 高度 | 见下；草稿节点带底部 alert 条时 235px，视频无 alert 为 201px |

内部根：`.canvas-node-composer-enter.relative` → 唯一子块宽 638px（640−2px 边框）。

### A.3 结构与逐项尺寸

以「图片草稿节点选中」为基准，坐标相对 composer 根（root 640×235），全部为屏幕 px：

```
root 640×235  bg#1f1f1f br16 bd1 white/10 shadow 0 2px 4px rgba(0,0,0,.1),0 4px 6px -1px rgba(0,0,0,.1)
└─ .canvas-node-composer-enter [1,1,638,233]
   ├─ .canvas-generation-input [1,1,638,143]  flex-col p-3 pb-0 (12px, 底0)  h-[143px]  transition-[height] 200ms ease-out  [contain:inline-size]
   │  ├─ .canvas-generation-tools [13,13,614,40]  mb-1(4px) flex h-10 items-center gap-2(8px)
   │  │  ├─ button[aria-label=提示词助手] 32×32 @[13,17]  grid rounded-lg(16) color #d8d8d8  hover:bg-white/10  icon lucide-sparkles 16
   │  │  ├─ button[aria-label=选择优化方式] 20×28 @[49,19]  radius 12.8  icon lucide-chevron-down 14  (透明度/无边框 ghost)
   │  │  ├─ button[aria-label=一键匹配资产] 32×32 @[77,17]  grid rounded-lg(16)  icon lucide-wand-sparkles 16
   │  │  ├─ button(风格) 61.6×28 @[117,19]  rounded-md(12.8) px 6/10 gap4  fs12.8 fw500 lh19.2  color #fff
   │  │  │    icon lucide-brush 14 + span「风格」25.6×19.2   title="选择风格、色彩和构图"
   │  │  ├─ divider 1×24 @[186.6,21] bg rgb(67,67,67)(#434343)
   │  │  ├─ 附件区 div [195.6,10,395.4,46]  flex-1 min-w-0 overflow-hidden gap-2  inline style="padding-right:6px; min-width:90px"
   │  │  │  ├─ button[添加参考素材（最多 9 张图片）] 38×38 rounded-[10px] bg white/[.08] color #d7d7d7 hover:bg-white/[.12]  icon lucide-plus 20
   │  │  │  └─ button[从素材库选择] 38×38 同上  icon lucide-library-big 20
   │  │  └─ button[aria-label=展开] 28×28 @[599,19] (距右 13px) rounded-lg(16) color #d7d7d7  icon lucide-maximize-2 16
   │  │      展开后 aria-label=收起，输入区 h-[143px]→h-[460px]，根高 235→552，面板整体上移
   │  ├─ .canvas-generation-prompt [13,57,614,87]  flex-1 min-h-0 flex-col ; 内部 relative flex h-full
   │  │  ├─ 占位符 div absolute inset-x-0 top-2(8px)  pointer-events-none  text-sm lh-6(14/24)  color #777
   │  │  │    文案（图片）：「描述你想要的图片。如需 GIF 动图，请在提示词中要求生成循环 GIF。」
   │  │  └─ [role=textbox][contenteditable=true][aria-multiline=true] 614×87  py-2 pr-1 (8px 4px 8px 0)  fs14/24  color #ededed
   │  │       bg transparent  outline:none  overflow-y:auto  no-scrollbar  whitespace:pre-wrap  nodrag nowheel
   │  ├─ p#canvas-run-disabled-<nodeId>  sr-only 1×1  color lab(63.42 56.58 32.99)  fs12 lh16  「提示词为必填」+ circle-alert 14
   │  └─ .canvas-generation-actions [1,144,638,56]  min-h-14(56) p-2(8) gap-1.5(6) flex flex-wrap items-center
   │     ├─ 模型按钮 150.5×32 @[9,156]  flex h-8 items-center gap-1.5 rounded-[10px] px-2  fs14/20 fw400 color #fff  hover:bg-white/8
   │     │    [ logo 16×16 (OpenAI SVG, color #d6d6d6) ] [ span「GPT Image 2.6」92.5×20 ] [ chevron-down 14 color #8d8d8d ]
   │     │    aria-haspopup=dialog aria-expanded=false
   │     ├─ divider 1×24 @[165.5,160] bg rgb(62,62,62)(#3e3e3e)
   │     ├─ 参数按钮 107.1×32 @[172.5,156]  flex h-8 items-center gap-2(8) rounded-[10px] px-2  fs14/20 color #e4e4e4  hover:bg-white/8
   │     │    [ 图标槽 18×18 → 内部 span 16×16 rounded-[4px] border 1.5px dashed current(#d2d2d2) ] [ span「自动 · 1K」65.1×20 ]
   │     ├─ 右侧组 div @[359.6,155,271.4,34] ml-auto flex flex-wrap items-center justify-end gap-2(8px)
   │     │  ├─ divider 1×24 bg white/10
   │     │  ├─ button[aria-label=开始语音输入] 32×32 rounded-[10px] color #c7c7c7 hover:bg-white/8  icon lucide-mic 16  title=开始语音输入 aria-pressed=false
   │     │  ├─ button[title=生成数量] 37.8×32 rounded-[10px] px-2 fs14/20 color #dedede 文字「1×」
   │     │  ├─ 价格胶囊 div 176.6×34 @[454.4,155]  flex items-center rounded-full(9999) bg white/10  padding 4px 4px 4px 12px
   │     │  │    title="最终费用以生成完成后的实际结算为准。"
   │     │  │    [ coin/星环 SVG 16×16 color #d4d4d4 mr-1.5 ] [ span「免费 · 剩余 5 张」mr-2 fs14/20 fw500 color #dedede whitespace-nowrap tabular-nums ]
   │     │  │    [ 发送按钮 26×26 rounded-full bg #fff color #000 grid place-items-center ; 图标 arrow-up 16, stroke-width 1.5 ]
   │     │  │      disabled：opacity .4，cursor not-allowed，aria-label/title=「提示词为必填」aria-describedby 指向上方 p
   │     │  │      enabled（推断，来自 class）：opacity 1，hover:bg-white/60；暗色下 bg-white text-black
   │     │  └─ (整组实际渲染：divider, mic, 1×, 价格+发送 同一行；间距 8px)
   │     └─ ⚠ 注意：实测右侧组实测宽度 271.4，各子项间隙 8px；左侧两个按钮之间的 divider 前后间距来自按钮自身 padding/gap。
   └─ 底部提示条 [1,200,638,34]（仅免费额度/错误类节点出现；无此条时根高 = 201）
        div[data-slot=alert][role=alert] 638×34  bg lab(3.35 -0.16 -1.57)（近 #070909）  border 1px white/10  rounded-[16px]
        padding 8px 10px  gap 2px  grid  fs12/16  color muted-foreground
        └─ div[data-slot=alert-description]「免费生图 · 剩余 5 次」（示例草稿节点文案为「免费生图 · 剩余 5 次」；不同模型/次数会变）
```

> 价格胶囊在图片草稿上是「免费 · 剩余 5 张」；在视频节点上是「¥ 5.1」且没有 alert 条。

**高度公式**（折叠）：`1 边框 + 143 输入区 + 56 操作行 + (34 alert) + 1 边框` = **201 或 235**；展开：输入区 460 → **518 或 552**。

### A.4 草稿 top 工具条（选中草稿节点时节点上方）

- 容器 `.react-flow__node-toolbar.nodrag.nopan.z-40` `data-canvas-panel="top"`，rect `[603,703,174,40]`；内层 `flex flex-wrap items-center justify-center gap-2`。
- 按钮 class：`border-border bg-popover/80 text-foreground flex h-10 items-center gap-1.5 rounded-full border px-3 text-sm backdrop-blur-lg disabled:opacity-50 dark:border-white/10 dark:bg-[#333]/80 dark:text-[#e7e7e7]`
  - 「上传」 icon `lucide-upload size-4`，title=`上传，或用 Ctrl+V 粘贴`
  - 「素材库」 icon `lucide-library-big size-4`，title=`从素材库选择`
  - 高度 40px、圆角全圆、padding 0 12px、gap 6px、字号 14px、暗色底 `rgba(51,51,51,.8)`、边框 white/10、backdrop-blur 16px。

### A.5 视频节点 composer 变体（选中 `node_0933540b…`「视频生成」）

尺寸 `[771,723.3,654,201]`（节点 `[919.2,72,357.7,635.3]`，底边 707.3 → 间距 16px，中心 1098 对齐）。底部无 alert 条。工具条与操作行与 A.3 同骨架，差异：

**第一行工具 `.canvas-generation-tools`（横排 chips + 参考图缩略图）：**

| 元素 | 尺寸/样式 | 说明 |
|---|---|---|
| 提示词助手 | 32×32，同基础款 | lucide-sparkles |
| 选择优化方式 | 20×28 同基础款 | |
| 一键匹配资产（高亮激活） | 32×32，bg `oklab(0.828 0.0183 0.188 / .15)`，color `lab(86.42 6.13 78.40)`，aria-label=`一键匹配资产 (4)`，文字「4」 | 橙色徽标样式，表示匹配到 4 个资产 |
| 风格 chip「真人实拍」 | 48×28，bg `lab(6.17 -0.28 -2.68)`，color `lab(90.74 0.14 1.90)`，radius 12.8，fs 12.8 fw 500，左侧带 12×12 缩略图 | title=`风格与运镜：真人实拍` |
| 清除风格与运镜 | 28×28 ghost，lucide-x 14，aria-label/title=`清除风格与运镜` | |
| 3D 规划 | 32×32 ghost，文字「3D 规划」12px fw500 | title=`3D 规划` |
| 分镜（5） | 32×28，深色胶囊 bg `lab(6.17…)`，文字色 `lab(90.74…)`，title=`逐个镜头设置运镜和图片` | 文案「分镜（5）」 |
| 参考素材缩略图 ×3 | 40×40，radius 10，bg rgb(52,52,52)，color rgb(189,189,189)，居中数字徽标「3」「1」「2」，title=`@文件名` | 数字=引用序号 |
| 移除参考素材 | 20×20 圆形，bg rgb(17,17,17)，color rgb(221,221,221)，aria-label/title=`移除参考素材` | 叠在缩略图右上/左下角（实测 rect 相对缩略图右移 26px 上方 6px） |
| 「+5」 | 40×40，radius 10，bg rgba(255,255,255,.08)，fs12 fw500 color #e2e2e2，aria-label=`显示全部 8 个参考素材` | 共 8 个 |
| 添加参考素材 | 38×38，radius 10，bg white/8，color #d7d7d7，aria-label=`添加参考素材（最多 50 张图片、10 个视频、10 段音频）` | lucide-plus 20 |
| 从素材库选择 | 38×38 同上 | lucide-library-big 20 |
| 添加音频参考 | 38×38 同上，aria-label=`添加音频参考（可选，最多 10 段）：用于引导人声、音乐或音效` | lucide-audio-lines |
| 展开 | 28×28 @x=1384（右内边距 13px） | aria-label=展开 |

**输入区**：`[784,780.3,628,87]`，14/24 行高，color #ededed；实测已预填原节点提示词（含「前置提示词（参与生成视频）：…」长文本，超出滚动，`no-scrollbar`）。

**操作行 `.canvas-generation-actions`：**

| 按钮 | rect | 样式/文案 |
|---|---|---|
| 模型 | 129×32 | 左侧图标 + 「HappyWan」+ chevron；fs14/20 fw400 color #fff；hover:bg-white/8 |
| 参数 | 245.9×32 | 图标 + 「全能参考 · 9:16 · 1080p · 12s」（含小喇叭/音频图标在 12s 后）；fs14/20 color #e4e4e4 |
| 生成历史 | 36×36 | ghost 圆形 radius 22.4，color #bdbdbd，aria-label=`生成历史`，icon history |
| 麦克风 | 32×32 | 同基础款 |
| 生成数量 | 37.8×32 | 「1×」 |
| 发送按钮 | 26×26 | 白色圆底黑箭头，aria-label/title=`运行此节点`；本次节点已有提示词，按钮为可用态（未点击） |
| 价格胶囊 | — | 「¥ 5.1」（带 coin 图标，不显示“免费”）——视频为付费模型 |

**视频 top 工具条**：`.react-flow__node-toolbar` `[753.5,72,689,46]`，innerText 仅「更多」（其余为纯图标按钮）。截图 `scout-11-video-selected.png` 顶部可见一串约 15 个图标：相机、HD、画幅、声波、取景/聚焦、胶片、字幕「CC」、更多（带下拉 chevron）、外发/导出、点赞、点踩、下载、复制、全屏等；DOM 原文见 `../.tmp/ref/video-toolbar-0.html`。其 `<button>` 为 36×36 圆形 hover:bg-white/15 风格，整条为深色胶囊。

### A.6 弹出层（均为点击后只读观察，已 Esc 关闭）

| 弹层 | rect | 背景/圆角/阴影 | 内容要点 |
|---|---|---|---|
| 模型选择（role=dialog） | `[379,540,680,496]` | bg `rgb(38,38,40)`，radius 18px，padding 8px；ring `oklab(.96 .0003 .004 / .1) 0 0 0 1px`，shadow `rgba(0,0,0,.25) 0 25px 50px -12px` | 左侧分类列 183.5×40/项：所有模型、最近使用、GPT Image、Nano Banana、Seedream、Midjourney、Muse、MiniMax、Qwen、Moss、Kling、Ideogram、MAI、Grok、FLUX、Recraft、图像工具；顶部搜索「搜索模型」+「全部用途」下拉（文生图/图片参考/多图参考/图片编辑/分层/高清/GIF 动图/SVG 矢量图）；右侧模型清单（GPT Image 2.6 / Sunburst / Flare / 2.5 / 2 …），激活项 bg white/12；带免费额度提示条。DOM：`popup-model.html` |
| 比例/清晰度（role=dialog） | `[436,676,320,358]` | bg `lab(21.2467 0 0 / .8)`，radius **20px**，padding 4px；ring + shadow `rgba(0,0,0,.16) 0 4px 16px 0` + inset 高光 `rgba(255,255,255,.16) 0 .5px 0 0 inset` | 「比例」14 个 56×56 圆角块：自动 1:1 16:9 9:16 4:3 3:4 3:2 2:3 5:4 4:5 21:9 9:21 1:2 2:1（每行 5 个，间距 2px；选中 bg `rgb(86,86,86)`，未选中透明，hover 另计）；「清晰度」1K/2K/4K 各 97.3×32，选中 bg `rgb(86,86,86)` radius-md 12.8；底部「设为新图片节点的默认值」260×32 muted 文案 + 32×32 设置按钮。DOM：`popup-size.html` |
| 生成数量（role=dialog） | `[608,637,208,84]` | bg `rgb(41,41,41)`，radius 16px，padding 8px | 标题「生成数量」；选项 1× / 2× / 4×，各 44.5×32，选中 bg white/15（半径约 12.8），未选中透明 |
| 优化方式（role=menu） | `[151,626,288,170]` | bg `rgb(41,41,41)`，radius 16px，padding 4px | 3 项 280×54：①仅润色 / 保留我的措辞，只改不清楚的地方 ②按此模型优化 / 改写成这个模型最容易理解的写法 ③更有创意 / 保留我的想法，加强画面表现（主标题 14px 白，副标题 12px muted） |
| 风格选择（role=dialog） | `[564,164.5,1240,860]` | bg `lab(4.82 -0.23 -2.28)`（≈#050607），radius **28.8px** | 标题「风格」，副标题「生成时自动应用，不会改动你写的提示词。」；顶部三摘要块 394.7×56：「风格 无」选中 bg white/10，「颜色 无」「构图 无」bg white/3；左侧分类 183×32：全部/收藏/最近使用/艺术风格/导演风格/海报设计；内页分区：艺术风格（103 个）4 张卡 163.5×120.6，每卡右上角 28×28 收藏圆钮 bg rgba(0,0,0,.55)；导演风格（200 个）；海报设计（178 个）；右下主按钮「应用」287×40，bg `lab(70.814 18.3009 49.1648)`（主橙），文字白（按钮文字颜色实测为浅色）；右上关闭按钮 28×28。截图 `scout-10-style-dialog.png` |

### A.7 Composer 交互行为

- **选择切换**：同一时刻只有一个 `.canvas-generation-panel`；点另一节点，面板内容与 data-id 换成新节点（草稿图片↔视频结构差异见上）。
- **hover 不显示**：仅 hover 节点（未点击）不出现 composer（`scout-01-hover-draft.png` 对比 `scout-02-click-draft.png`）。
- **展开/收起**：按钮切换 `h-[143px]` ↔ `h-[460px]`，aria-label 展开↔收起，图标不变（maximize-2），根高 +317px，面板底边保持在视口内（自动上移）。
- **输入**：contenteditable，无边框/无 focus ring；占位符是覆盖层（有输入即隐藏由 DOM 结构推断：placeholder 与 textbox 是兄弟层，`pointer-events-none`）。
- **发送按钮禁用逻辑**：空输入时 `disabled` + opacity .4 + title/aria「提示词为必填」；视频节点已填提示词时按钮 aria「运行此节点」且不透明。未点击发送。
- **截图**：`scout-04-composer-draft-full.png`（草稿完整 composer）、`scout-05-composer-expanded.png`（展开态局部）、`scout-11-video-selected.png`（视频节点+富工具条+composer 整体）、`scout-06-model-menu.png`、`scout-07-size-menu.png`、`scout-08-quantity-menu.png`、`scout-09-optimize-menu.png`、`scout-10-style-dialog.png`。

---

## B. 节点卡片

通用结构（所有单节点）：
```
.react-flow__node.react-flow__node-<image|video|audio|text|group>.<nopan>.<selectable> [.<selected>] [.draggable|.parent]
  └─ div[data-slot=context-menu-trigger].select-none.block
     └─ div.group/node.relative.text-foreground.dark:text-[#dadada].z-30   (inline width/height；草稿节点 style="width:250px;height:250px;transition:width 220ms,height 220ms")
        ├─ 标签行 .pointer-events-none.absolute.-top-8.right-1.left-1.flex.h-6.items-center.gap-2
        ├─ 磁吸连接点（左/右各一，span.group/magnet.size-20）
        ├─ 卡片主体（各种 surface）
        ├─ resize 手柄 button.canvas-node-resize-handle（右下）
        └─ 隐藏 input 若干
```

### B.1 外层与选中态（核心）

| 状态 | 计算样式 | 证据 |
|---|---|---|
| 未选中 | wrapper `outline: 1px solid rgba(255,255,255,0.2)`；videoPlain 未选中实测 `[162.8,119.1,327,580.6]` | nodes-chrome.json |
| **选中**（`.react-flow__node.selected`） | wrapper `outline: 2px solid rgb(122,122,122)`；无额外 ring/阴影；`z-index: 1000` | videoSel 实测 `outline=2px solid rgb(122,122,122)`；`.selected` 加在 React Flow 节点根 |
| 节点根 z-index | 未选中 `0`（普通）或 `1`（被引用/连线素材）；选中 `1000` | style 属性 |
| 选中节点示例 | `[919.2,72,357.7,635.3]`，同时出现 top 工具条 + bottom composer | scout-11 |

> 复刻建议：选中 = `outline:2px solid #7a7a7a; outline-offset:0; z-index:1000`（节点根 z 提升），**不是橙色描边**。橙色只用于主 CTA/数字徽标（如「画布 Agent」按钮、风格弹窗「应用」、composer 激活的「一键匹配资产」）。

### B.2 标签行与标题

- 容器：`pointer-events-none absolute -top-8 right-1 left-1 flex h-6 items-center gap-2`（高 24px，位于卡片上方 32px 处）。
- 左：`.group/label.text-muted-foreground.pointer-events-auto.flex.h-6.min-w-0.items-center.gap-1.overflow-hidden.text-sm.dark:text-white/60` → 图标 lucide `size-4`(16px) + `<span class="truncate" title="…">`（fs 14/20，color `oklab(1 0 0 / .6)`）。
  - 类型→图标/标题：图片生成 `lucide-image`；素材图片 `lucide-image` + 文件名（如 `陈大锁_B_三视图.png`）；视频 `lucide-video`「视频生成」；音频 `lucide-music-2` + 文件名（如 `花子婆婆.mp3`）；文本 `lucide-text-align-start`「文本」；分组无此标签行（自有标题 chip）。
- **重命名铅笔**：`button[aria-label=重命名节点][title=重命名节点]` class `nodrag hover:text-foreground grid size-5 shrink-0 place-items-center rounded opacity-0 transition-opacity group-hover/label:opacity-100 focus-visible:opacity-100 dark:hover:text-white`，icon `lucide-pencil size-3.5`（14px）→ **hover 标签文字时才显示**（opacity 0→1），出现在标题右侧。
- 右：`div.pointer-events-auto.ml-auto.flex.max-w-[65%].min-w-0.items-center.justify-end.gap-1.5` → **标签按钮**：`button[aria-label=标签][title=标签][data-testid=canvas-node-tag-trigger]` 28×28（size-7）`grid place-items-center rounded-full border shadow-sm`，暗色 `border-white/15 bg-[#232323] text-white/70 hover:text-white`，icon `lucide-tag size-4`；未选中时 `opacity-0`，**选中时 `opacity-100`**（videoSel 实测 opacity 1；静置 video 为 0）；`aria-haspopup=dialog`。

### B.3 磁吸连接点（span.group/magnet）

- 外层 `span.group/magnet.size-20` = **80×80 设计像素**，在 0.358 缩放下屏幕 28.6×28.6，`rounded-full flex`，水平位于卡片左右边中点（video 节点左磁点屏幕 rect `[891.4,375.3,28.6,28.6]`，节点左边 919.2 → 圆心正好在边线上）。
- 内部小点 `span` 24×24 设计像素（屏幕 8.6），`grid place-items-center`，圆点底色：实测 `bColor rgb(255,255,255)`，`border-radius:100%`，未激活时 `opacity:0`（nodes-chrome 中尾部那个 div）→ hover/选中时显示。
- 覆盖按钮 `button[aria-label=添加连接节点][title=点击或拖动以添加相连节点]` class `nodrag nopan absolute inset-0 z-20 rounded-full outline-none`，透明、铺满 80×80 热区。
- **出现条件**：结构上左右各一常驻 DOM；圆点/加号在 hover 节点或选中节点时可见（选中草稿节点截图里左右各有一个小 ⊕ 圆钮；视频选中截图左右边线中部有白色小箭头/圆点）。未选中且未 hover 时透明。
- 交互（题述观察）：热区按钮 title「点击或拖动以添加相连节点」→ 支持**点击**（弹出添加节点菜单）或**从磁点拖出**连线；本次未真实拖拽（只读）。

### B.4 resize 手柄

- `button.canvas-node-resize-handle.nodrag.nopan.text-foreground.absolute.-right-4.-bottom-4.z-30`，aria-label=`调整节点大小`，title=`拖动调整大小，双击恢复原始大小。`
- 尺寸：32×32 设计像素（`size-8`；0.358 缩放下屏幕 10×10），`-right-4 -bottom-4` 即中心落在卡片右下角外侧（选中 video：按钮屏幕 `[1272.6,703,10,10]`，节点右下 `(1276.9,707.3)`，中心基本重合）；内部 `svg.pointer-events-none.size-full` 斜线图标，色 `rgb(255,255,255)`。
- 选中草稿节点时可见；未选中视频实测 opacity 未单列，但结构常驻。

### B.5 图片文件节点（image 素材）

- 抽样 `node_69872bb5…`（陈大锁_B_三视图.png）：wrapper 屏幕 `158×89`（设计 442×250 @0.358）；里面 `div` 表面 bg `rgb(31,31,31)`、radius `16px`、`overflow:hidden`；`img` 同尺寸、`object-fit: contain`、`background: rgb(0,0,0)`、radius 16（截图见 `scout-04-composer-draft-full.png` 上方小图：三视图白底图按 contain 居中，黑底）。
- 该节点外圈有 `box-shadow: rgba(255,255,255,0.45) 0px 0px 0px 2px`（一个 2px 浅白环，推测为已连线/被引用高亮；未选中态）。卡片四周另有 1.8×1.8 屏幕（约 5px 设计）的白色小圆点 = 磁点中心。
- 标签：「陈大锁_B_三视图.png」。

### B.6 图片生成草稿节点（「尝试：」）

- wrapper 屏幕 89×89（设计 250×250）；`div.group/node` inline `width:250px;height:250px;transition:width 220ms,height 220ms`；外层 `.react-flow__node-image.selected`。
- 内部：无图时显示图片占位 icon（lucide-image，灰色），左侧竖排「尝试：」+ 4 个快捷项按钮：
  - 文案（按 DOM 顺序）：**图生图 / 增强 / 高清 / 分层**
  - 每个 `button.nodrag.text-foreground/85.hover:bg-muted.flex.h-8.max-w-full.items-center.gap-2.self-start…`：高 32 设计 px，fs 约 13–14px，左侧小图标（16px 设计）+ 文字。屏幕 rect 示例：图生图 `[651,786,29,11]`、增强 `[651,799,24,11]`、高清 `[651,811,24,11]`、分层 `[651,824,24,11]`（均在 0.358 缩放下；换算设计宽约 81/67/67/67px，行距 36 设计 px）。
  - 4 项下方为空白可点击区域（之前我点击节点中心误触了节点内部的素材添加入口并弹出「从资产库添加」弹窗——说明草稿卡内部还有上传/选库入口；精确元素未逐一取到）。
- 另一个草稿节点 `node_6420b837` 仅文本「图片生成」（空草稿，无「尝试」列表）。两者选中后 composer 结构同 A.3（后者未逐项验证）。

### B.7 视频节点

- 尺寸设计约 `913×1616`（屏幕 327×581 或 357.7×635.3，按素材比例不同宽度略异），wrapper 未选中 `outline:1px rgba(255,255,255,.2)`；选中 `outline:2px solid rgb(122,122,122)`。
- 层次：`div.bg-[#1f1f1f].rounded-[16px].overflow-hidden` → `div.bg-black.rounded-[16px].overflow-hidden` → `<video>` `object-fit: contain` 铺满；圆角 16px、overflow hidden。
- **底部渐变条**：`div.pointer-events-none.absolute.inset-x-0.bottom-0.bg-gradient-to-t.from-black/85.via-black/40.to-transparent`，计算高度 24.3px（约 68 设计 px），`padding-top:32px`（设计），`background-image: linear-gradient(to top, rgba(0,0,0,.85) 0%, rgba(0,0,0,.4) 50%, rgba(0,0,0,0) 100%)`；**未选中时 opacity 0，hover/选中 opacity 1**（videoPlain opacity 0，videoSel opacity 1）。
- 渐变条内控件（设计 px，屏幕为 ×0.358）：播放按钮 `grid size-6 place-items-center rounded-full hover:bg-white/15`（24×24，图标 play）；时间文字「0:00」「0:14」（当前/总时长，tabular-nums，白/灰）；全屏按钮「进入全屏」24×24；进度 `input[type=range][aria-label=媒体播放进度]` class `h-1 min-w-0 flex-1 cursor-pointer accent-white`。
- 左上角另有静音按钮 `button[aria-label=取消静音]` class `nodrag nopan pointer-events-auto grid size-8 place-items-center rounded-full bg-black/65 …`（设计 32×32，屏幕 11.4，位于卡片内约 (3,3) 设计 px）。
- 选中时：间隙 16px 下方接 A.5 的视频 composer；上方接 689×46 富工具条。

### B.8 音频节点

- 抽样 `node_3ea1d0b4…`（花子婆婆.mp3）：屏幕 158.8×89.4 → 设计 444×250；卡片 `bg rgb(31,31,31)`（#1f1f1f），radius 16px，overflow hidden；祖先 wrapper outline 未选中 1px white/20。
- 内部 `div.flex.bg-[#1f1f1f].rounded-[16px].overflow-hidden.text-white`：
  - `audio`（隐藏）
  - 波形区 `div[aria-label=音频波形定位]` 屏幕 144.5×59.4（设计 404×166），`border-radius:12.8px`，内部为波形柱（灰色波形，带白色播放进度）。
  - 底部控制行：屏幕高 22.9（设计 64），`padding: 0 20px`，`display:flex`：后退 10 秒按钮（`aria-label=后退 10 秒`，文字/图标「10」+ 逆时针箭头，color `rgb(189,189,189)` 系 muted）、播放按钮 `bg-foreground text-background grid size-10 place-items-center rounded-full`（设计 40×40）、前进 10 秒、进度 range（aria-label 媒体播放进度，accent-white）、时间「00:00」「00:02」。
  - 跨页/多段徽标：右上角 `div.pointer-events-none.absolute.top-2.right-2.left-14.z-20.flex.flex-col.items-end.gap-1.5`，文字「2/2」（fs 约 12px，白色半透明胶囊/无底，屏幕 rect 136×12）。
- 标签：`lucide-music-2` + 「花子婆婆.mp3」；卡片内容文本「花子婆婆.mp3 00:00 10 10 00:02」。

### B.9 文本节点

- 抽样 `node_1ac741ee…`（空文本节点）：屏幕 89.4×89.4 → 设计 250×250；卡片 `bg #1f1f1f`，radius 16，overflow hidden；内容容器 `padding:16px`，`font-size:14px; line-height:24px; color:rgb(218,218,218)`（#dadada）；空时无文字显示（见截图 `scout-04-composer-draft-full.png` 中间上方「文本」小卡）；标签 `lucide-text-align-start` + 「文本」。
- 截图里同一位置更高缩放下是深灰圆角方块，无占位字。

### B.10 分组（group）节点

- `.react-flow__node-group.parent` 尺寸由 style 给出（例：历史组 1-2a style width 2202px height 1998px → 屏幕 787.7×714.7）。
- 外框：`div.border-border.relative.h-full.min-h-48.w-full.min-w-80.rounded-xl.border.shadow-[0_18px_55px_rgba(0,0,0,0.28)]`，计算：`background: lab(11.217 -0.0964 -1.5458 / .9)`（约半透明深灰绿 #141719/.9），`border:1px solid rgb(52,54,56)`，`border-radius:22.4px`，`box-shadow: rgba(0,0,0,.28) 0 18px 55px 0`，`color: lab(95.3764…)`，`font-size:12px; line-height:18px`。
- 点阵背景层：绝对铺满内缩 0.3px，`opacity:.25`，`background-image: radial-gradient(rgba(255,255,255,.22) 1px, rgba(0,0,0,0) 1px)`（稀疏点阵），`border-radius:22.4px`。
- 标题 chip：左上，`span` 文字如「1-1b」「1-1C」「1-2a」「1-2b」，`padding:0 4px; font-size:12px; line-height:16px; color: oklab(1 0 0 / .65)`，位置屏幕 `[588.9,22.8,11.9,5.7]`（0.358 缩放），无显眼底块（半透明深色小胶囊）。

---

## C. 连线（edges）

- 边节点：`g.react-flow__edge.react-flow__edge-canvas.nopan.selectable`，`role=group`，`tabindex=0`，`aria-label="Edge from node_… to node_…"`，`data-id=edge_…`；共 37 条。
- 结构：`<g class="canvas-edge-hover-target"><path id="edge_…" class="react-flow__edge-path" fill="none" style="stroke: var(--…)" d="M… C…"/></g>`（三次贝塞尔曲线，水平切线）。
- `.react-flow__edge-path` 计算样式（默认未选中）：
  - `stroke: rgba(255, 255, 255, 0.38)`
  - `stroke-width: 2.5px`
  - `opacity: 0.25`
  - `fill: none`
  - `stroke-dasharray: none`，`animation: none`（静态、无流动虚线；对应根类 `canvas-still-wires` 的「静止连线」）
  - 视觉结果：黑底上极淡的灰白细线，截图 `scout-00-current.png` 中呈柔和的蛛网状曲线。
- **hover/选中态未取到**（时间原因，未逐条 hover 边）：DOM 里有 `g.canvas-edge-hover-target` 包装（说明设计了更宽的 hover 命中区），推测 hover/选中会提高 opacity/描边宽度/变橙；复刻时建议 hover 目标 `stroke rgba(255,255,255,.75); stroke-width 3.5; opacity .9`，选中用主橙——**此三值为推断，非实测**。

---

## D. 画布 Chrome

### D.1 左上胶囊（画布标题栏）

- rect `[16,16,282,48]`；class `bg-card/95 border-border absolute top-4 left-4 z-20 flex h-12 max-w-[calc(100%-2rem)] items-center rounded-[16px] border px-1 shadow-xl backdrop-blur-lg dark:border-white/10 …`。
- 计算：bg `lab(14.1977 0 0 / .65)`，radius 16px，border 1px 透明（暗色下极淡），backdrop-blur；内边距左右 4px。
- 内部（左→右）：
  | 元素 | rect | 样式 |
  |---|---|---|
  | 「返回画布列表」按钮（chevron-left + 文字） | [21,16,74,48] | fs14 fw500 color rgb(187,187,187)，透明底，radius 22.4 |
  | 画布标题「东京」按钮 | [112,20,68,40] | fs14 fw500 color rgb(221,221,221)，title=`东京 · 双击重命名`（双击可改名） |
  | 「运行提醒」图标按钮 | [197,24,32,32] | bell/铃铛 icon 16，aria-label/title=`运行提醒` |
  | 「画布设置」图标按钮 | [229,24,32,32] | settings icon 16，aria-label/title=`画布设置` |
- 最左侧还有小头像/logo（位于按钮内，截图可见）。截图：`scout-11-video-selected.png` 未含左上；`scout-00-current.png` 左上角被展开的导航抽屉覆盖，可参考 `chrome-30-tl.png`（同目录、另一路采集）。

### D.2 右上按钮组

- 容器 `[1875,16,476.6,40]`，透明底，`flex items-center gap-2`。
- 按钮（左→右，均为胶囊 radius 9999、高 36，除余额/分享 40）：
  | 文案 | rect | 背景 / 文字 | 说明 |
  |---|---|---|---|
  | 画布 Agent | [1875,18,118,36] | bg `lab(70.814 18.3009 49.1648)` 主橙；文字 `lab(3.04 1.12 2.47)`（近黑）fw500 14px | title=`画布 Agent (Ctrl+I)`；橙色主 CTA |
  | 连接 MCP | [2001,18,109,36] | bg `lab(6.17 -0.28 -2.68)`（近黑）；文字 `lab(90.74 0.14 1.90)` fw500 14px | aria/title=连接 MCP，带链接 icon |
  | 反馈 | [2118,18,82,36] | bg `oklch(0.2149 0.0206 255.78)`（深蓝灰）；文字白 fw600 | aria=`发送反馈`，title=`报告问题或提出建议`（含蓝色「NEW」小徽标） |
  | ¥ 11.41 | [2208,16,96,40] | bg rgb(23,23,23)；文字 rgb(204,204,204) 14px；radius 12px | aria/title=`当前余额: ¥ 11.41`，左侧钱包/币 icon |
  | 分享画布（纯图标） | [2312,16,40,40] | bg rgb(23,23,23)；圆形；icon share | aria/title=`分享画布` |
- 右上另有一个模板发布气泡（`absolute top-full right-0 z-30 mt-3 w-72`）：`做出了别人也能用的作品？发布为模板，他人基于它创作时你可获得奖励。` + 关闭/发布（发布 bg 主橙，48×28 radius 12.8）。属 onboarding 浮层，非画布常驻。

### D.3 左侧竖轨 `.canvas-tool-rail`

- rect 实测 `[15,423,54,409]`（初始 `[15,394,54,409]`，随顶部抽屉收起略移；始终贴左 15px）。
- 样式：bg `lab(9.76693 0 0 / 0.95)`，radius `28px`，border `1px solid rgb(48,48,48)`，阴影 `0 10px 30px rgba(0,0,0,.35)` 类，backdrop-blur；z-20；另有 class `canvas-tool-rail canvas-chrome-beside-tool`。
- 内部 9 个按钮（自上而下，均 40×40 或 38×38 圆形 icon 容器，间距约 4px；图标为白色 lucide 系）：
  | # | aria-label / title | rect | 背景 | 外观（截图） |
  |---|---|---|---|---|
  | 1 | 添加节点 | [22,432,40,40] | **rgb(241,241,241) 白底黑 +** | 最显眼的大圆 + 号 |
  | 2 | 搜索节点 | [23,476,38,38] | rgb(48,48,48) 深灰圆 | 放大镜 |
  | 3 | 素材库 | [23,518,38,38] | 透明 | 图片/相册 icon |
  | 4 | 模板 | [23,560,38,38] | 透明 | 叠层/模板 icon |
  | 5 | 生成历史 | [23,602,38,38] | 透明 | 圆圈时钟/历史 icon |
  | 6 | 角色编辑器 | [23,644,38,38] | 透明 | 人形 icon |
  | 7 | 角色与参考素材 | [23,686,38,38] | 透明 | 图片人像 icon |
  | 8 | 全部功能 | [23,728,38,38] | 透明 | 九宫格/四个方块 icon |
  | 9 | 我的账号（title=zjccc666） | [22,783,40,40] | 圆形头像，底部渐层深紫/黑，白色字母「Z」fs18 | 底部头像按钮；截图里显示为紫底白 Z |

### D.4 左下工具条

- 容器 `.canvas-chrome-beside-tool.border-border.bg-card/95.absolute.bottom-[15px].left-[15px].z-20.flex.h-10.w-[359px].max-w-[calc(100%-30px)].items-center.gap-0.5.rounded-[…]`，rect `[15,1134,359,40]`；bg `#1f1f1f` 系 95% 不透明，h 40px，w 359px，圆角胶囊（约 20px/全圆），边框 white/10。
- 内部（左→右，来自截图 `scout-00-current.png` 左下）：约 7 个 32×32 图标按钮（全屏/适应画布、撤销、重做、网格/对齐、连线样式、全屏 等；精确 aria 未逐个取到），随后是缩放区：`input[type=range][aria-label=画布缩放]` rect `[226,1152,141,4]`，class `accent-foreground h-1 min-w-0 flex-1 dark:accent-[#eee]`，实测值 `0.36`（范围约 0.05–2），右侧可能有百分比/缩放按钮。背景分组为深色药丸，激活项略亮。

---

## E. 弹窗与面板（尽力而为）

### E.1 素材库选择弹窗（从 composer 顶部「素材库」/草稿节点内部入口打开）

- 截图：`scout-12-asset-dialog.png`（完整 1044×1031 裁切）、`scout-02-click-draft.png`（另一入口「从资产库添加」全屏截图，1024 宽模态，标题和内容略不同）。
- 外层 role=dialog：rect `[672,89,1024,1011]`（另有旧版观测 `[665,68,705×440 预估]`？以本次 DOM 为准：**1024×1011**）。
- 背景 `lab(4.81934 -0.233479 -2.28286)`（≈#06080a 近黑），radius **22.4px**，border 0，阴影 ring + 大阴影，文字白。
- 结构（从上到下/左右）：
  - 标题栏：左上「从我的素材中选择」+ 副标题「你的文件、角色和官方素材库，与画布中的素材库相同。选中的素材会加入本次生成的输入。」；右上关闭按钮 ⨯（约 28×28，icon x，浅灰）。
  - 主体左右两栏：
    - **左侧栏（约 180px 宽）**：分组标题小字「个人素材库」；条目各 179×32、radius 16px、fs14，激活项 bg `lab(6.17…)`、其余透明：全部文件（带文件夹 icon，激活）、收藏、最近创作、我的角色库；分组「内置素材库」：人物、人脸、服装、姿势、动物、场景、道具、神兽生物、风格参考图（每项左侧 lucide 线性 icon）；底部「在“素材库”中管理」（带外链 icon）。
    - **右侧主区**：顶部搜索框 `input[placeholder=搜索素材][aria-label=搜索素材]` rect `[896,165,706,32]`，bg `oklab(0.4 -0.0014 -0.0079 / .186)`（≈白/18 深灰），radius 约 16px（全圆），左侧放大镜 icon；右侧「上传」按钮 70×32 同样式；再下一行筛选 chips：`全部`（激活，白底黑字，46×22，rounded-full，fs12）、`服装 1`、`其他 82`（透明底）；旧入口截图还显示第二行「图片 76 / 视频 7 / 音频 4」文件类型 chips 与「文件夹」标签；标题「全部文件 76」。
    - **资产卡片网格**：每列 184×212，4 列，列距 12px、行距 12px；卡片 radius 22.4px，overscroll；缩略图白底/暗底铺满，左上角小胶囊标签「图片/视频」（fs12，深色半透明底，白字）；右上角收藏圆钮 28×28（aria=`将 <名称> 加入收藏`，bg `oklab(0.118 0 0 / .85)`）；底部渐变遮罩上的文件名（fs13/14 白字，单行省略号，如 `黑账本.png`、`凛的滑板.png`、`小梅（花子婆婆的老式自行车）…`）。
    - 右侧有细滚动条（主区列表虚拟滚动/滚动加载；共 76 个文件，文件夹计数 服装 1/其他 82 与文件计数 76 是不同维度；未全部枚举）。
- DOM 导出：`../.tmp/ref/asset-dialog.html`。

### E.2 画布 Agent 右侧面板（点右上橙色「画布 Agent」按钮，Ctrl+I）

- 截图：`scout-13-agent-panel.png`（360×1189 裁切）；DOM：`../.tmp/ref/agent-panel.html`。
- 容器：rect `[2008,0,360,1189]`（贴右满高抽屉），`position:absolute; z-index:30`；bg `rgb(20,20,20)`；`border-radius: 28.8px 0 0 28.8px`（左侧大圆角）；`border-left:1px`（border-border）；`box-shadow: 0 25px 50px -12px rgba(0,0,0,.25)` 类 + `backdrop-blur-xl`；flex column；`overflow:hidden`；class `border-border bg-card/95 text-card-foreground absolute z-30 flex flex-col overflow-hidden border-l shadow-2xl backdrop-blur-xl dark:border-white/10 …`。
- 内容（顶部）：
  - 「新建对话」按钮（顶栏）
  - 问候语「嗨，zjccc666！」+ 标题「今天想创作点什么？」（大号白字，约 20px）
  - 推荐操作卡（3 个）：**继续创作** —「继续这个项目」「从已选节点继续」；**头脑风暴** —「探索新方向」「在这个画布上尝试不同的创作方向」；**生成媒体** —「在当前画布创建所需媒体工作流。确认后会自动创建节点、连线并执行媒体生成。」
  - 额度行：「免费体验」「今日剩余免费回复：0 / 100」「您的 7 天试用已结束，可选择付费对话继续。」
  - 主按钮「使用付费对话」；模型行「deepseek/deepseek-v4.1-flash-1214」「思考不可用」「手动确认」
  - 底部输入区：`textarea[aria-label=Agent 消息]` rect `[2018,1024,341,80]`，placeholder **「随心输入描述创意或需求，/ 使用技能，添加画布内容，@ 引用参考或使用应用」**，深色圆角输入框（约 20px 圆角，bg 深灰 #1b1b1b 系，白字 14px），下方/右侧带发送按钮与附件等小图标（未逐一取到；`agent-panel.html` 可查）。
- 关闭：再点右上按钮或面板内关闭（本次未单独定位关闭按钮；视图只读未影响数据）。

---

## F. 交互行为笔记

1. **选中即出 composer**：鼠标单击节点主体（非按钮处）→ `.selected` + 下方 composer + 上方 top 工具条；画布自动平移使面板完整可见（视口 transform Y 发生变化）。hover 不出现（`scout-01` vs `scout-02`）。
2. **相对位置**：composer 始终水平居中于节点，位于节点底边下 16px；不随节点内部内容高度变化（由节点外框 rect 决定）。面板按屏幕像素固定绘制，缩放画布时节点变小而面板不变（所以 35.8% 下 composer 比节点宽 7 倍；100% 时节点 250px、composer 640px，比例 2.56×）。
3. **拖拽跟随**：composer 是 React Flow 的 absolute NodeToolbar，data-id 绑定节点；节点拖动时位置随节点同步（本次只读未实际拖拽，按 DOM 机制推断）。
4. **连线创建**：磁点热区 title「点击或拖动以添加相连节点」→ 可点击或从节点左右磁点拖出连线；未选中时磁点隐藏（透明），hover/选中显示。
5. **标签 hover**：hover 标题文字区域出现铅笔「重命名节点」（opacity 0→1，140ms 过渡）；标签按钮（tag 圆钮）在选中时 opacity 1 显示在标签行最右。
6. **视频控件浮现**：底部渐变控制条 hover/选中才 opacity 1；视频节点右上无额外按钮，全屏/播放/静音在底部条与左上角。
7. **点空白 / Esc**：取消选中并隐藏 composer 与 top 工具条；不改变节点数据。
8. **展开按钮**：输入区 143→460px，面板向上生长（底边贴近视口下缘）。

---

## G. 复刻速查（给主管写 CSS 用）

```
/* composer 根 */
.canvas-composer{
  position:absolute; /* 锚点：节点中心X, 节点底+16px；translateX(-50%) */
  z-index:1001; width:640px; /* 内容多时 654，最大 880 */
  background:#1f1f1f; color:#fff; border:1px solid rgba(255,255,255,.10);
  border-radius:16px; box-shadow:0 2px 4px rgba(0,0,0,.1),0 4px 6px -1px rgba(0,0,0,.1);
  font-family:"Public Sans",sans-serif; overflow:visible;
}
/* 输入区 */ padding:12px 12px 0; height:143px; /* 展开 460px */
/* 工具行 */ height:40px; margin-bottom:4px; gap:8px;
/* 小图标钮 */ width:32px;height:32px;border-radius:16px;color:#d8d8d8; /* hover bg rgba(255,255,255,.10) */
/* 风格胶囊 */ height:28px;padding:0 10px 0 6px;gap:4px;font:500 12.8px/19.2px;border-radius:12.8px;
/* 分隔线 */ width:1px;height:24px;background:#434343; /* 操作行内 #3e3e3e；右侧 white/10 */
/* 参考图钮 */ width:38px;height:38px;border-radius:10px;background:rgba(255,255,255,.08);color:#d7d7d7; /* hover .12 */
/* 占位符 */ font:400 14px/24px;color:#777; margin-top:8px;
/* 文本框 */ font:400 14px/24px;color:#ededed;padding:8px 4px 8px 0;background:transparent;border:0;outline:0;
/* 操作行 */ min-height:56px;padding:8px;gap:6px;
/* 模型/参数钮 */ height:32px;padding:0 8px;border-radius:10px;font:400 14px/20px;color:#e4e4e4; /* hover rgba(255,255,255,.08) */
/* 麦克风/数量 */ height:32px;border-radius:10px;color:#dedede;
/* 价格胶囊 */ height:34px;border-radius:9999px;background:rgba(255,255,255,.10);padding:4px 4px 4px 12px;font:500 14px/20px #dedede;
/* 发送 */ width:26px;height:26px;border-radius:50%;background:#fff;color:#000; /* disabled opacity:.4 */
/* 底部提示条 */ height:34px;border-radius:16px;background:#070a0a;padding:8px 10px;font:400 12px/16px;color:rgba(255,255,255,.55);
/* 节点选中 */ .node.selected{outline:2px solid #7a7a7a;z-index:1000}
/* 连线 */ stroke:rgba(255,255,255,.38);stroke-width:2.5;opacity:.25;fill:none; /* 无虚线、无动画 */
/* 主橙 */ background:lab(70.814 18.3009 49.1648);
```

## H. 未取到/存疑项（诚实标注）

- 连线的 hover / 选中态样式没有实测（仅默认态数值确定；`canvas-edge-hover-target` 包装存在）。
- 草稿节点内部「尝试：」4 项的图标 SVG 名称/精确颜色未逐个导出（只拿到按钮 class、尺寸、文字）；上方素材添加入口的完整 DOM 未取。
- 音频节点「胶囊」：实测是 444×250 圆角 16 波形卡，未见额外独立浮层胶囊；顶部右侧有「2/2」小徽标。波形柱颜色/动画未测。
- 左下工具条每个图标按钮的 aria-label 未逐个拿到（缩放滑块已测）；顶部左侧被真实账号的导航抽屉覆盖，部分按钮依靠 DOM 与后续截图。
- 画布 Agent 面板的发送按钮/底部工具栏细节未逐项导出（整体容器、输入框、placeholder、文案已测；见 `agent-panel.html`）。
- 模型选择弹窗只记录了结构与主要文案，完整模型清单/分组折叠状态未全部展开。
- 所有「hover 才出现」的样式（重命名铅笔、标签钮、视频渐变条、磁点）以 opacity 0→1 为准；实际过渡时长多为 `transition-opacity .15s` 类，未逐项取 ms。

## I. 原始导出文件索引（.tmp/ref/）

| 文件 | 内容 |
|---|---|
| `composer-tree.json` | 草稿 composer 57 个节点的 rect + 计算样式全量 |
| `toolbar-1.html` / `.pretty.html` | 草稿 composer 根 DOM（17KB） |
| `toolbar-0.pretty.html` | 草稿 top 工具条（上传/素材库） |
| `video-toolbar-1.html` / `.pretty.html` | 视频 composer DOM（40KB） |
| `video-toolbar-0.html` | 视频 top 富工具条 DOM |
| `nodes-chrome.json` | 各类型节点树、边、chrome 的 rect/样式/HTML（404KB） |
| `popup-model.html` / `popup-size.html` / `popup-quantity.html` / `popup-optimize.html` / `popup-style.html` | 各弹出层原始 DOM |
| `asset-dialog.html` / `agent-panel.html` | 素材弹窗 / Agent 面板 DOM |
| `scout-00…14-*.png` | 本报告所有截图 |
| `.tmp/ego/scout-01…15.mjs` | 只读采集脚本 |
