import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  db, all, one, run, tx, setSetting, getSetting, mapAsset
} from './db.js';
import { ROOT, STORAGE_DIR, DATA_DIR } from './env.js';
import { hashPassword, encryptSecret, keyHint } from './security.js';
import { ensureDir, nowIso, storagePath, fileExists, newId, jsonParse } from './util.js';
import { characterSvg, sceneSvg, propSvg, svgToPng } from './art.js';
import { renderDemoVideo } from './renderer.js';
import { seedBuiltinSkills } from './skills.js';
import { generateUserUuid } from './userUuid.js';

const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();

export const SAMPLE_SCRIPT = `《长夜将明》第一集 · 雨夜来客

1-1 夜 外 老港口
暴雨砸在潮湿的码头上，探照灯从灯塔顶端缓慢扫过海面。林晚撑着一把黑伞站在积水边，风衣下摆被风掀起。她低头看了一眼手机里那张泛黄的旧照片，又抬头望向不远处仍亮着灯的旧照相馆。她收拢伞，快步穿过雨幕，鞋跟踩碎地上的灯光倒影。
林晚（低声，克制）：雨停之前，我一定要找到那张底片。

1-2 夜 内 旧照相馆
老照相馆里只亮着一盏暖黄台灯，木质柜台上摆满旧相机。门上的铜铃轻响，林晚推门进来，雨水顺着伞尖滴在地板上。柜台后的顾沉抬起头，手里的镜头布停住。两人隔着柜台对视，谁都没有先开口。林晚从口袋里拿出那张旧照片，轻轻推到台灯下。顾沉的目光落在照片上，手指顿了一下，没有立刻去接。
林晚（压着情绪）：十年了，你还是不肯告诉我，那天晚上你拍到了什么。
顾沉（低沉）：有些底片，洗出来，就再也回不去了。

1-3 夜 内 暗房
暗房里只有红灯亮着。顾沉把一张底片夹在放大机下，林晚站在他身侧，屏住呼吸。白光一闪，相纸被放进显影液。水面轻轻晃动，一张模糊的人影慢慢浮现——那人站在老港口的灯塔下，脸朝着镜头。林晚的笑意一点点敛去，手指攥紧托盘边缘。顾沉关掉放大机，暗房重新陷入深红。
林晚（声音发紧）：这个人……那晚不是已经死了吗？
顾沉（很轻）：所以我一直不敢洗。
门外忽然传来三下敲门声，两人同时转头看向暗房门缝里透进来的冷光。`;

function seedUsers() {
  const count = one('SELECT COUNT(*) AS n FROM users')?.n || 0;
  if (count > 0) return;
  const now = nowIso();
  const email = String(process.env.APP_ADMIN_EMAIL || 'admin@zjccc').trim().toLowerCase();
  const password = process.env.APP_ADMIN_PASSWORD || 'zjccc';
  if (password.length < 5) throw new Error('APP_ADMIN_PASSWORD 至少需要 5 个字符');
  const nextUuid = () => generateUserUuid({ isTaken: (candidate) => Boolean(one('SELECT id FROM users WHERE uuid = ?', candidate)) });
  const adminId = Number(run(
    `INSERT INTO users (uuid, name, email, password_hash, role, status, credits, avatar_color, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'admin', 'active', 50000, '#1d3fbf', ?, ?)`,
    nextUuid(), process.env.APP_ADMIN_NAME || '管理员', email, hashPassword(password), now, now
  ).lastInsertRowid);
  if (!process.env.APP_ADMIN_PASSWORD) {
    const file = path.join(DATA_DIR, 'initial-admin.txt');
    fs.writeFileSync(file, `幕光 AI 首次启动管理员\n邮箱 ${email}\n密码 ${password}\n登录后请修改密码并删除本文件。\n`, { mode: 0o600, flag: 'wx' });
    console.log(`[setup] 首次登录信息已保存至 ${file}`);
  }
  if (process.env.SEED_DEMO === '1') {
    run(
      `INSERT INTO users (uuid, name, email, password_hash, role, status, credits, avatar_color, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'creator', 'active', 20000, '#e06645', ?, ?)`,
      nextUuid(), process.env.APP_DEMO_NAME || '演示创作者', process.env.APP_DEMO_EMAIL || 'creator@muguang.local',
      hashPassword(process.env.APP_DEMO_PASSWORD || crypto.randomBytes(18).toString('base64url')), now, now
    );
  }
  return adminId;
}

function seedSettings() {
  const defaults = {
    site_name: '幕光 AI',
    site_tagline: '短剧视频工坊',
    default_resolution: '1080P',
    default_ratio: '9:16',
    default_duration: '5',
    default_video_model: 'happywan-standard-r2v',
    default_channel_id: '',
    allow_registration: 'false',
    default_credits: '20000',
    public_base_url: '',
    outbound_proxy: process.env.OUTBOUND_PROXY || '',
    storage_note: '成片与参考素材默认保存在本机 storage 目录，请定期备份 data 与 storage。'
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (getSetting(key, '__missing__') === '__missing__') setSetting(key, value);
  }
}

const SEEDANCE_MODELS = [
  {
    key: 'seedance-2.5-standard',
    id: 'seedance-2.5-standard-{task}',
    name: 'Seedance 2.5 Standard',
    description: '全模态参考 · 最长 30 秒 · 支持 4K',
    durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30],
    resolutions: ['480P', '720P', '1080P', '2K', '4K'],
    ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref', 'first_last', 'text'],
    supportsAudio: true,
    pricePerSecond: 0.6
  },
  {
    key: 'seedance-2.5-flash',
    id: 'seedance-2.5-flash-{task}',
    name: 'Seedance 2.5 Flash',
    description: '更快出片 · 最长 30 秒 · 480P / 720P',
    durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30],
    resolutions: ['480P', '720P'],
    ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref', 'first_last', 'text'],
    supportsAudio: true,
    pricePerSecond: 0.3
  },
  {
    key: 'seedance-2.0-fast',
    id: 'seedance-2.0-fast-{task}',
    name: 'Seedance 2.0 Fast',
    description: '4–15 秒 · 最高 4K · 高性价比',
    durations: [4, 5, 6, 8, 10, 12, 15],
    resolutions: ['480P', '720P', '1080P', '2K', '4K'],
    ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref', 'first_last', 'text'],
    supportsAudio: true,
    pricePerSecond: 0.25
  },
  {
    key: 'seedance-2.0-mini',
    id: 'seedance-2.0-mini-{task}',
    name: 'Seedance 2.0 Mini',
    description: '轻量快速 · 4–15 秒 · 低成本试片',
    durations: [4, 5, 6, 8, 10, 12, 15],
    resolutions: ['480P', '720P', '1080P', '2K', '4K'],
    ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref', 'first_last', 'text'],
    supportsAudio: true,
    pricePerSecond: 0.12
  }
];

const DEMO_MODEL = {
  key: 'demo-cinematic',
  id: 'demo-cinematic',
  name: 'Demo Cinematic · 本地演示',
  description: '本地 FFmpeg 动态样片合成，不调用 AI 模型',
  durations: [4, 5, 6, 8, 10, 12, 15, 30],
  resolutions: ['480P', '720P', '1080P'],
  ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
  modes: ['omniref', 'first_last', 'text'],
  supportsAudio: true,
  pricePerSecond: 0
};

export const HAPPYWAN_MODEL = {
  kind: 'video',
  key: 'happywan-standard-r2v',
  id: 'happywan-standard-r2v',
  name: 'HappyWan Standard · 参考生视频',
  description: '默认视频模型 · 参考图 / 视频 / 音频生视频 · 9:16 · 最高 1080P（支持 4K 超分）· 4–45 秒',
  durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 45],
  resolutions: ['480P', '720P', '1080P', '4K'],
  ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
  modes: ['omniref'],
  supportsAudio: true,
  pricePerSecond: 0.5
};

export const IMAGE_MODELS = [
  {
    kind: 'image',
    key: 'nb-3-lowprice',
    id: 'zhenzhen-image-nb-3-lowprice',
    name: 'Banana 3 低价版',
    description: '文生图 / 参考图编辑（最多 14 张），按张计费，高性价比',
    resolutions: ['1K', '2K', '4K', '8K'],
    ratios: ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'],
    supportsEdit: true, maxRefs: 14, outputFormats: ['png', 'jpeg'], supportsTransparent: false, supportsQuality: false,
    price: 0.1, priceByResolution: { '1K': 0.1, '2K': 0.18, '4K': 0.32, '8K': 0.65 }
  },
  {
    kind: 'image',
    key: 'nb-3',
    id: 'zhenzhen-image-nb-3',
    name: 'Banana 3',
    description: '文生图 / 参考图编辑（最多 14 张），最高 8K 输出',
    resolutions: ['1K', '2K', '4K', '8K'],
    ratios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'],
    supportsEdit: true, maxRefs: 14, outputFormats: ['png', 'jpeg'], supportsTransparent: false, supportsQuality: false,
    price: 0.18, priceByResolution: { '1K': 0.18, '2K': 0.3, '4K': 0.5, '8K': 0.95 }
  },
  {
    kind: 'image',
    key: 'dola-seedream-5.5',
    id: 'dola-seedream-5.5-t2i',
    name: 'Seedream 5.5 海外版',
    description: 'dola-seedream-5.5-t2i · 高真实感文生图，支持 1K–2K 与透明背景',
    resolutions: ['1K', '1.5K', '2K'],
    ratios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
    supportsEdit: false, maxRefs: 0, outputFormats: ['png', 'jpeg'], supportsTransparent: true, supportsQuality: false,
    price: 0.14, priceByResolution: { '1K': 0.14, '1.5K': 0.14, '2K': 0.25 }
  },
  {
    kind: 'image',
    key: 'seedream-5.5',
    id: 'seedream-v5.5-t2i',
    name: 'Seedream 5.5',
    description: 'seedream-v5.5-t2i · 更高真实感，支持 1K–2K 与原生透明背景',
    resolutions: ['1K', '1.5K', '2K'],
    ratios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
    supportsEdit: false, maxRefs: 0, outputFormats: ['png', 'jpeg'], supportsTransparent: true, supportsQuality: false,
    price: 0.13, priceByResolution: { '1K': 0.13, '1.5K': 0.13, '2K': 0.23 }
  },
  {
    kind: 'image',
    key: 'qwen-image-2.1',
    id: 'qwen-image-2.1-turbo',
    name: 'Qwen Image 2.1 Turbo',
    description: '文生图与参考图编辑，最多 4 张参考图，最高 2K',
    resolutions: ['1K', '2K'],
    ratios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'],
    supportsEdit: true, maxRefs: 4, outputFormats: ['png', 'jpeg'], supportsTransparent: false, supportsQuality: false,
    price: 0.1, priceByResolution: { '1K': 0.1, '2K': 0.18 }
  },
  {
    kind: 'image',
    key: 'image-2.6-lowprice',
    id: 'zhenzhen-image-g-v2.6-lowprice',
    name: 'Image 2.6 低价版',
    description: 'PNG 支持 1K / 2K / 4K，GIF 动图 1K；最多 16 张参考图',
    resolutions: ['1K', '2K', '4K'],
    ratios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9'],
    supportsEdit: true, maxRefs: 16, outputFormats: ['png', 'jpeg', 'webp', 'gif', 'svg'], supportsTransparent: false, supportsQuality: true,
    qualityOptions: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
    price: 0.044, priceByResolution: { '1K': 0.044, '2K': 0.12, '4K': 0.24 }
  },
  {
    kind: 'image',
    key: 'nb-pro-lowprice',
    id: 'zhenzhen-image-nb-pro-lowprice',
    name: 'Banana Pro 低价版',
    description: '文生图 / 多图编辑（最多 14 张），1K / 2K / 4K，每次一张',
    resolutions: ['1K', '2K', '4K'],
    ratios: ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],
    supportsEdit: true, maxRefs: 14, outputFormats: ['png'], supportsTransparent: false, supportsQuality: false,
    price: 0.09, priceByResolution: { '1K': 0.09, '2K': 0.12, '4K': 0.15 }
  }
];

const DEMO_IMAGE_MODEL = {
  kind: 'image',
  key: 'demo-image',
  id: 'demo-image',
  name: 'Demo Poster · 本地演示',
  description: '本地合成海报样片，不调用 AI 模型；可作为零配置体验',
  resolutions: ['1K', '2K'],
  ratios: ['1:1', '3:4', '4:3', '9:16', '16:9'],
  supportsEdit: true, maxRefs: 3, outputFormats: ['png', 'jpeg', 'webp'], supportsTransparent: false, supportsQuality: false,
  price: 0, priceByResolution: { '1K': 0, '2K': 0 }
};

function seedChannels() {
  const count = one('SELECT COUNT(*) AS n FROM channels')?.n || 0;
  if (count > 0) return;
  const now = nowIso();
  const apiKey = String(process.env.SEEDANCE_API_KEY || '').trim();
  const baseUrl = String(process.env.SEEDANCE_BASE_URL || 'https://api.seedance.nz').trim();
  const realReady = Boolean(apiKey);
  run(
    `INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
     VALUES (?, 'seedance', ?, ?, ?, ?, ?, ?, 1, 3, 1800, ?, ?, ?)`,
    '真真 AI · Seedance',
    baseUrl,
    realReady ? encryptSecret(apiKey) : '',
    realReady ? keyHint(apiKey) : '',
    JSON.stringify([...SEEDANCE_MODELS, HAPPYWAN_MODEL, ...IMAGE_MODELS]),
    realReady ? 1 : 0,
    realReady ? 1 : 0,
    'Seedance 异步 /v1/videos 接口；支持文生、首尾帧与多模态参考。模型 ID 中 {task} 会按模式自动替换为 t2v / i2v / multi。',
    now,
    now
  );
  run(
    `INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
     VALUES (?, 'ark', ?, '', '', ?, 0, 0, 20, 2, 1800, ?, ?, ?)`,
    '火山方舟 · Ark 兼容',
    'https://ark.cn-beijing.volces.com/api/v3',
    JSON.stringify([{
      key: 'ark-seedance-2.5',
      id: 'doubao-seedance-2-5-261111',
      name: 'Seedance 2.5 · Ark',
      durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30],
      resolutions: ['480P', '720P', '1080P', '4K'],
      ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
      modes: ['omniref', 'first_last', 'text'],
      supportsAudio: true,
      pricePerSecond: 0.6
    }]),
    '适用于火山方舟及所有兼容 /api/v3/contents/generations/tasks 协议的中转渠道（如 XRouter）。请按渠道文档核对模型 ID。',
    now,
    now
  );
  run(
    `INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
     VALUES (?, 'openai_video', ?, '', '', ?, 0, 0, 30, 2, 1800, ?, ?, ?)`,
    'OpenAI 兼容视频',
    'https://api.openai.com/v1',
    JSON.stringify([{
      key: 'sora-2',
      id: 'sora-2',
      name: 'Sora 2（OpenAI Videos）',
      durations: [4, 8, 12],
      resolutions: ['480P', '720P', '1080P'],
      ratios: ['9:16', '16:9', '1:1'],
      modes: ['first_last', 'text'],
      supportsAudio: false,
      pricePerSecond: 0.5
    }]),
    '适用于 OpenAI /v1/videos 风格接口。JSON 提交，首帧参考图以 multipart input_reference 上传。',
    now,
    now
  );
  const demoId = Number(run(
    `INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
     VALUES (?, 'demo', '', '', '', ?, 1, ?, 50, 1, 600, ?, ?, ?)`,
    '本地演示通道',
    JSON.stringify([DEMO_MODEL, DEMO_IMAGE_MODEL]),
    realReady ? 0 : 1,
    '本地 FFmpeg 合成动态样片，用于零配置体验完整任务流程，不调用外部 AI 模型。',
    now,
    now
  ).lastInsertRowid);
  if (!getSetting('default_channel_id', '')) setSetting('default_channel_id', String(realReady ? 1 : demoId));
  if (realReady) {
    try {
      const r = db.prepare('SELECT id FROM channels WHERE provider = ? LIMIT 1').get('seedance');
      if (r) setSetting('default_channel_id', String(r.id));
    } catch {}
  }
}

const TEMPLATES = [
  {
    title: '雨夜电影感入场', category: '氛围', description: '适合悬疑、都市情感的冷调电影镜头',
    content: '暴雨夜的老街，湿润路面倒映霓虹招牌。镜头贴地缓慢向前推进，穿深色风衣的人物撑黑伞从景深处走入，风掀起衣角。冷青与琥珀对比色，35mm 胶片颗粒，浅景深，低机位，电影级体积光，环境声只有雨声和远处的船笛。',
    featured: 1
  },
  {
    title: '双人对视 · 情绪拉扯', category: '人物', description: '用空间与眼神制造克制的戏剧张力',
    content: '室内近景，两个人隔着一张旧木桌对视，谁都没有先开口。暖黄台灯在侧脸勾出轮廓，窗外冷蓝雨幕虚化。镜头从其中一人握紧的手指特写，缓慢上摇到克制的眼神，呼吸声与雨滴声清晰，电影感暗调，真实皮肤质感。',
    featured: 1
  },
  {
    title: '悬疑证物特写', category: '镜头', description: '用微距推近与光影变化放大秘密',
    content: '极近特写，一双戴白手套的手拿起一张旧底片，对着暗房的红灯端详。底片上的影像在光线下逐渐清晰，镜头以极慢速度推近，背景虚化成深红色光斑。微距摄影，胶片质感，颗粒细腻，氛围压抑而神秘。',
    featured: 1
  },
  {
    title: '治愈系日常光影', category: '氛围', description: '温暖自然光，适合家庭与治愈题材',
    content: '夏日傍晚的小镇杂货铺门口，暖色夕阳穿过树叶落在旧木柜台上，风铃轻轻晃动，玻璃瓶里的橘子汽水冒着细密气泡。镜头缓慢横移，生活气息的细碎声音，柔和自然光，低饱和暖色胶片，真实而松弛。',
    featured: 1
  },
  {
    title: '人物出场 · 慢动作回眸', category: '人物', description: '万能角色高光镜头，可用角色参考图锁定长相',
    content: '参考图中的人物在逆光中缓慢回头，发丝被风轻轻吹动，眼神从平静转为笃定。镜头以半速慢动作环绕四分之一圈，背景霓虹被拉成柔和光斑。人物特征稳定，服装一致，电影级轮廓光，真实肤质，浅景深。',
    featured: 0
  },
  {
    title: '城市空镜 · 时间流逝', category: '空镜', description: '适合做转场或旁白铺底',
    content: '固定机位拍摄黄昏到入夜的城市天台，云层快速流动，远处楼宇的灯光一盏接一盏亮起，车流在街道上拖出细长光轨。延时摄影感，稳定构图，冷暖过渡自然，轻微胶片颗粒，无人物。',
    featured: 0
  },
  {
    title: '动作场面 · 手持跟拍', category: '动作', description: '紧凑节奏与物理动感的动作镜头',
    content: '中景手持跟拍，人物在狭窄走廊里急促转身，外套下摆扫过画面，脚步落地有力。镜头随动作轻微晃动但主体始终清晰，环境光忽明忽暗，快速推近至手部关键动作特写，真实运动模糊，电影级动作设计，无多余人物。',
    featured: 0
  },
  {
    title: '首尾帧 · 时空过渡', category: '首尾帧', description: '配合首帧与尾帧图片使用，让画面自然演变',
    content: '从首帧画面开始，镜头平稳向前推进，环境中的风、光线与细微尘埃自然流动；主体动作连贯，情绪逐步递进，最终自然落到尾帧的构图与姿态。过渡顺滑，不跳切，人物外观保持一致，电影级光影连续性。',
    featured: 0
  }
];

function seedTemplates() {
  const count = one('SELECT COUNT(*) AS n FROM prompt_templates')?.n || 0;
  if (count > 0) return;
  const now = nowIso();
  for (const t of TEMPLATES) {
    run(
      'INSERT INTO prompt_templates (title, category, description, content, is_featured, usage_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      t.title, t.category, t.description, t.content, t.featured, 12 + Math.floor(Math.random() * 48), now, now
    );
  }
}

async function ensureArt(filePath, svg) {
  if (!fileExists(filePath)) await svgToPng(svg, filePath);
}

function insertAsset({ projectId = null, name, type = 'image', category = 'other', filePath, mime, size = 0, width = null, height = null, duration = null, tags = [], description = '', isSystem = 1, createdBy = null }) {
  const now = nowIso();
  const info = run(
    `INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, mime, size, width, height, duration, tags_json, description, is_system, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    projectId, name, type, category, filePath, mime, size, width, height, duration, JSON.stringify(tags), description, isSystem, createdBy, now, now
  );
  return Number(info.lastInsertRowid);
}

async function seedAssets() {
  if (process.env.SEED_DEMO !== '1') return;
  const uploads = storagePath('uploads');
  ensureDir(uploads);
  const files = [
    ['character-linwan.jpg', characterSvg({ name: '林晚', role: '28 岁 · 调查记者 · 清冷坚韧', theme: 'midnight', variant: 0, width: 800, height: 1000 }), '林晚', 'image', 'character', ['女主', '风衣', '清冷'], '深色风衣、低马尾，习惯把情绪藏在镜头之后。'],
    ['character-guchen.jpg', characterSvg({ name: '顾沉', role: '31 岁 · 摄影师 · 克制寡言', theme: 'ember', variant: 1, width: 800, height: 1000 }), '顾沉', 'image', 'character', ['男主', '摄影师', '沉稳'], '黑色高领毛衣，旧银盐相机从不离身。'],
    ['character-suhe.jpg', characterSvg({ name: '苏禾', role: '24 岁 · 咖啡师 · 温柔明朗', theme: 'sand', variant: 2, width: 800, height: 1000 }), '苏禾', 'image', 'character', ['治愈', '短发', '暖色'], '亚麻衬衫与浅色围裙，笑起来眼睛会弯。'],
    ['character-lubo.jpg', characterSvg({ name: '陆伯', role: '62 岁 · 旧书店老板 · 温和通透', theme: 'jade', variant: 3, width: 800, height: 1000 }), '陆伯', 'image', 'character', ['长辈', '书店', '胡须'], '灰白鬓角，旧呢帽，总在柜台后修表。'],
    ['scene-harbor.jpg', sceneSvg({ name: '雨夜老港口', kind: 'harbor', theme: 'midnight', width: 1200, height: 820 }), '雨夜老港口', 'image', 'scene', ['外景', '雨夜', '灯塔'], '灯塔光束扫过潮湿码头，远处船笛低鸣。'],
    ['scene-studio.jpg', sceneSvg({ name: '旧照相馆', kind: 'studio', theme: 'ember', width: 1200, height: 820 }), '旧照相馆', 'image', 'scene', ['内景', '暖光', '照相馆'], '木质柜台、旧相机与一整面泛黄的样片墙。'],
    ['scene-darkroom.jpg', sceneSvg({ name: '暗房', kind: 'darkroom', theme: 'plum', width: 1200, height: 820 }), '暗房', 'image', 'scene', ['内景', '红光', '暗房'], '红灯下晾着未干的胶片，空气里有定影液的味道。'],
    ['scene-shop.jpg', sceneSvg({ name: '外婆杂货铺', kind: 'shop', theme: 'jade', width: 1200, height: 820 }), '外婆杂货铺', 'image', 'scene', ['外景', '治愈', '夏日'], '小镇街角的木门杂货铺，午后阳光落在柜台上。'],
    ['scene-rooftop.jpg', sceneSvg({ name: '天台夜色', kind: 'rooftop', theme: 'cobalt', width: 1200, height: 820 }), '天台夜色', 'image', 'scene', ['外景', '黄昏', '城市'], '城市天台，夕阳沉入楼宇，万家灯火逐渐亮起。'],
    ['prop-camera.jpg', propSvg({ name: '银盐相机', subtitle: 'VINTAGE CAMERA', theme: 'plum', shape: 'camera' }), '银盐相机', 'image', 'prop', ['相机', '复古', '关键道具'], '顾沉随身携带的旧相机，底片仓里藏着秘密。'],
    ['prop-film.jpg', propSvg({ name: '旧底片', subtitle: 'OLD NEGATIVE', theme: 'cobalt', shape: 'film' }), '旧底片', 'image', 'prop', ['底片', '线索', '关键道具'], '一张摄于十年前的底片，边缘有被潮气侵蚀的痕迹。'],
    ['prop-watch.jpg', propSvg({ name: '黄铜怀表', subtitle: 'POCKET WATCH', theme: 'sand', shape: 'watch' }), '黄铜怀表', 'image', 'prop', ['怀表', '时间', '关键道具'], '停在零点零七分的怀表，表盖内侧刻着一个字母。']
  ];
  for (const [file, svg, name, type, category, tags, description] of files) {
    const dest = path.join(uploads, `seed-${file}`);
    await ensureArt(dest, svg);
    if (one('SELECT id FROM assets WHERE name = ? AND category = ?', name, category)) continue;
    const stat = fs.statSync(dest);
    insertAsset({
      projectId: null,
      name, type, category, filePath: `/media/uploads/seed-${file}`, mime: 'image/jpeg', size: stat.size,
      tags, description
    });
  }
}

function assetByName(name) {
  const row = one('SELECT * FROM assets WHERE name = ? ORDER BY id LIMIT 1', name);
  if (!row) return null;
  const a = mapAsset(row);
  return {
    assetId: a.id, name: a.name, mediaType: a.type, category: a.category, filePath: a.filePath,
    url: a.filePath, mime: a.mime, color: '#3457f5', size: a.size
  };
}

function addProject({ title, synopsis, genre, style, aspectRatio, coverTheme, status, coverAsset, days, ownerId = 2 }) {
  const now = daysAgo(days);
  return Number(run(
    `INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, cover_asset, status, owner_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    title, synopsis, genre, style, aspectRatio, coverTheme, coverAsset, status, ownerId, now, now
  ).lastInsertRowid);
}

function addEpisode(projectId, number, title) {
  return Number(run('INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, ?, ?, ?)', projectId, number, title, nowIso()).lastInsertRowid);
}

function addShot(episodeId, code, title, prompt, opts = {}) {
  const now = nowIso();
  return Number(run(
    `INSERT INTO shots (episode_id, code, title, prompt, negative_prompt, mode, ratio, duration, resolution, channel_id, model_id, voice, references_json, first_ref_json, last_ref_json, sort_order, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    episodeId, code, title, prompt, opts.negativePrompt || '模糊、变形、多余手指、低分辨率、水印、字幕、过度曝光', opts.mode || 'omniref',
    opts.ratio || '9:16', opts.duration || 5, opts.resolution || '720P', opts.channelId || null, opts.modelKey || '', opts.voice || '',
    JSON.stringify(opts.references || []), opts.firstRef ? JSON.stringify(opts.firstRef) : '', opts.lastRef ? JSON.stringify(opts.lastRef) : '',
    opts.sortOrder || 0, 'draft', now, now
  ).lastInsertRowid);
}

function seedProjects() {
  if (process.env.SEED_DEMO !== '1') return;
  const count = one('SELECT COUNT(*) AS n FROM projects')?.n || 0;
  if (count > 0) return;
  const linwan = assetByName('林晚'); const guchen = assetByName('顾沉'); const suhe = assetByName('苏禾');
  const harbor = assetByName('雨夜老港口'); const studio = assetByName('旧照相馆'); const darkroom = assetByName('暗房');
  const shop = assetByName('外婆杂货铺'); const rooftop = assetByName('天台夜色'); const film = assetByName('旧底片'); const camera = assetByName('银盐相机');
  const p1 = addProject({
    title: '长夜将明', genre: '悬疑 · 情感', style: '电影感 · 冷调霓虹 · 35mm 颗粒', aspectRatio: '9:16', coverTheme: 'midnight', status: 'in_progress',
    coverAsset: harbor?.url || '', days: 5.2,
    synopsis: '一场暴雨把旧港口的老照相馆重新照亮。调查记者林晚在冲洗一张十年前底片时，发现照片里站着一个本不该出现的人。'
  });
  run("UPDATE assets SET project_id = ? WHERE name IN ('林晚','顾沉','雨夜老港口','旧照相馆','暗房','银盐相机','旧底片')", p1);
  const e11 = addEpisode(p1, 1, '第一集 · 雨夜来客');
  addShot(e11, 'E01-F001', '雨夜入港',
    '暴雨夜的老港口，灯塔光束缓慢扫过潮湿的集装箱。镜头从贴近积水路面的低机位向前推进，一个穿深色风衣的年轻女人撑黑伞走入画面，风掀起衣角。冷青色调，35mm 胶片颗粒，电影级浅景深，环境声只有雨声与远处的船笛。',
    { mode: 'omniref', references: [linwan, harbor].filter(Boolean), voice: '林晚 · 清冷', duration: 6, resolution: '720P', sortOrder: 1 });
  addShot(e11, 'E01-F002', '照相馆重逢',
    '老照相馆内，暖黄台灯与窗外的冷蓝雨幕形成对比。林晚抬头，看见门口站着多年未见的顾沉，两人隔着摆满旧相机的木桌对视。镜头先给握紧的手部特写，再缓慢上摇至克制的眼神，真实呼吸与雨声，暗调电影质感。',
    { mode: 'first_last', firstRef: studio, lastRef: guchen, duration: 5, resolution: '720P', ratio: '自适应', sortOrder: 2 });
  addShot(e11, 'E01-F003', '底片里的秘密',
    '暗房红灯下，顾沉把旧底片举到灯前。镜头极慢推近，底片上模糊的人影逐渐清晰，他的手停顿了一瞬。微距摄影，红色安全灯与深蓝阴影交错，细小尘埃在光里浮动，悬疑氛围，胶片颗粒细腻。',
    { mode: 'omniref', references: [guchen, darkroom, film].filter(Boolean), duration: 8, resolution: '1080P', sortOrder: 3 });
  addShot(e11, 'E01-F004', '灯塔之下',
    '黎明前的老港口，灯塔的光束最后一次扫过海面。女人独自站在防波堤尽头，手里攥着那张旧底片，风吹起她的风衣下摆。广角远景转中景，低饱和冷色调，海雾弥漫，缓慢推近，克制而辽阔。',
    { mode: 'text', duration: 5, resolution: '720P', ratio: '9:16', sortOrder: 4 });
  const e12 = addEpisode(p1, 2, '第二集 · 暗房回声');
  addShot(e12, 'E02-F001', '冲洗',
    '暗房里，显影液中的相纸慢慢浮现出一张脸。林晚俯身看着托盘，眼神从专注变成难以置信。俯拍特写，红色灯光，水面轻微晃动，镜头从相纸反光缓慢上移到她的眼睛。',
    { mode: 'omniref', references: [linwan, darkroom, film].filter(Boolean), duration: 5, resolution: '720P', sortOrder: 1 });
  addShot(e12, 'E02-F002', '门外的脚步',
    '照相馆即将打烊，门外忽然传来三下克制的敲门声。林晚停在门后，手握住黄铜门把，没有立刻打开。镜头从门缝透进的冷光推近到她的侧脸，暖光与冷光在脸上交界，悬疑张力。',
    { mode: 'first_last', firstRef: studio, lastRef: linwan, duration: 5, resolution: '720P', ratio: '自适应', sortOrder: 2 });
  addShot(e12, 'E02-F003', '潮汐之前',
    '台风登陆前的港口，乌云压得很低，海浪反复拍打石阶。照相馆二楼的窗户亮着一盏暖灯，窗帘后有人影走过。航拍缓慢拉升，冷蓝海面与一点暖光对照，情绪克制而紧张。',
    { mode: 'omniref', references: [harbor].filter(Boolean), duration: 5, resolution: '720P', sortOrder: 3 });

  const p2 = addProject({
    title: '外婆的杂货铺', genre: '治愈 · 家庭', style: '暖色胶片 · 自然光 · 生活流', aspectRatio: '9:16', coverTheme: 'jade', status: 'in_progress',
    coverAsset: shop?.url || '', days: 2.4,
    synopsis: '在大城市疲惫不堪的苏禾回到小镇，接过外婆留下的杂货铺。一瓶汽水、一只风铃和一本赊账本，让她重新认识了这个夏天。'
  });
  run("UPDATE assets SET project_id = ? WHERE name IN ('苏禾','外婆杂货铺')", p2);
  const e21 = addEpisode(p2, 1, '第一集 · 回到小镇');
  addShot(e21, 'E01-F001', '风铃响了',
    '夏日午后的小镇杂货铺，暖色阳光穿过树叶落在旧木柜台上，门上的玻璃风铃轻轻响起。苏禾推门走进来，手里拎着行李，抬头看见熟悉的一切，轻轻呼出一口气。镜头从风铃特写缓慢下摇到她微笑的眼睛，暖色胶片，自然光。',
    { mode: 'omniref', references: [suhe, shop].filter(Boolean), duration: 5, resolution: '480P', sortOrder: 1 });
  addShot(e21, 'E01-F002', '一罐橘子糖',
    '杂货铺的老木柜台上，一只透明玻璃罐里装满橘子色水果糖。苏禾的指尖拂过罐盖，阳光在玻璃上折射出细碎光斑。微距特写，慢推，怀旧暖色调，画面安静温柔。',
    { mode: 'text', duration: 4, resolution: '480P', sortOrder: 2 });
  const e22 = addEpisode(p2, 2, '第二集 · 夏夜汽水');
  addShot(e22, 'E01-F001', '傍晚的汽水',
    '傍晚的杂货铺门口，苏禾坐在竹椅上打开一瓶橘子汽水，气泡细细升起。远处孩子追逐的笑声，风吹过门口的风铃。中景缓慢横移，夕阳把她的发梢染成金色，治愈系暖调胶片。',
    { mode: 'omniref', references: [suhe, shop].filter(Boolean), duration: 5, resolution: '720P', sortOrder: 1 });

  const p3 = addProject({
    title: '零点来电', genre: '都市 · 奇幻', style: '冷峻霓虹 · 高对比 · 手持', aspectRatio: '16:9', coverTheme: 'cobalt', status: 'draft',
    coverAsset: rooftop?.url || '', days: 0.6,
    synopsis: '每晚零点，陆川都会接到一通来自“明天的自己”的电话。对方只提醒他一件事：不要接下一通电话。'
  });
  const e31 = addEpisode(p3, 1, '第一集 · 未知号码');
  addShot(e31, 'E01-F001', '零点整',
    '城市天台，手机屏幕在零点整亮起，来电显示是一串不存在的号码。陆川站在护栏边犹豫两秒，按下接听。镜头从手机特写拉远到城市夜景，霓虹反射在他的眼镜片上，冷蓝与品红色调，手持微晃，悬疑感。',
    { mode: 'text', duration: 5, resolution: '720P', ratio: '16:9', sortOrder: 1 });
}

function seedGenerationRow(row) {
  const now = nowIso();
  run(
    `INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, negative_prompt, duration, resolution, ratio, references_json, voice, options_json, status, progress, stage, provider_task_id, remote_video_url, video_url, local_video_path, thumb_url, error_message, cost_estimate, actual_cost, currency, credits_charged, refunded, elapsed_ms, logs_json, created_at, started_at, completed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.projectId ?? null, row.episodeId ?? null, row.shotId ?? null, row.userId ?? 2, row.channelId ?? null, row.channelName || '本地演示通道',
    row.provider || 'demo', row.modelId || 'demo-cinematic', row.modelKey || 'demo-cinematic', row.modelName || 'Demo Cinematic · 本地演示',
    row.mode || 'omniref', row.prompt || '', row.negativePrompt || '', row.duration || 5, row.resolution || '720P', row.ratio || '9:16',
    JSON.stringify(row.references || []), row.voice || '', JSON.stringify(row.options || { generateAudio: true }),
    row.status || 'succeeded', row.progress ?? 100, row.stage || '生成完成', row.providerTaskId || '', row.remoteVideoUrl || '',
    row.videoUrl || '', row.localVideoPath || '', row.thumbUrl || '', row.errorMessage || '', row.costEstimate || 0,
    row.actualCost ?? 0, 'CNY', row.creditsCharged || 0, 1, row.elapsedMs || 16000, JSON.stringify(row.logs || []),
    row.createdAt || now, row.startedAt || row.createdAt || now, row.completedAt || now, row.updatedAt || row.completedAt || now
  );
}

async function seedDemoMedia() {
  if (process.env.SEED_DEMO !== '1') return;
  if (getSetting('seed_media_ready', '') === '1') return;
  const demoChannel = one("SELECT * FROM channels WHERE provider = 'demo' ORDER BY id LIMIT 1");
  if (!demoChannel) return;
  const projects = all('SELECT * FROM projects ORDER BY id');
  if (projects.length < 2) return;
  const p1 = projects[0]; const p2 = projects[1];
  const shots = all(
    `SELECT s.*, e.project_id AS project_id, e.number AS episode_number FROM shots s JOIN episodes e ON e.id = s.episode_id ORDER BY e.project_id, e.number, s.sort_order, s.id`
  );
  const findShot = (projectId, code, nth = 0) => shots.filter((s) => s.project_id === projectId && s.code === code)[nth];
  const s1 = findShot(p1.id, 'E01-F001', 0);
  const s2 = findShot(p1.id, 'E01-F002', 0);
  const s3 = findShot(p2.id, 'E01-F001', 0);
  const seeds = [
    { id: 'seed_rain_night_01', shot: s1, project: p1, duration: 6, resolution: '720P', ratio: '9:16', days: 2.2, refs: s1 ? JSON.parse(s1.references_json || '[]') : [], voice: s1?.voice || '', prompt: s1?.prompt || '', title: s1?.title || '雨夜入港', thumbAt: 0.6 },
    { id: 'seed_studio_reunion_02', shot: s2, project: p1, duration: 5, resolution: '720P', ratio: '9:16', days: 1.3, refs: [JSON.parse(s2?.first_ref_json || 'null'), JSON.parse(s2?.last_ref_json || 'null')].filter(Boolean), voice: '', prompt: s2?.prompt || '', title: s2?.title || '照相馆重逢', thumbAt: 0.5 },
    { id: 'seed_shop_breeze_03', shot: s3, project: p2, duration: 5, resolution: '480P', ratio: '9:16', days: 0.4, refs: s3 ? JSON.parse(s3.references_json || '[]') : [], voice: '', prompt: s3?.prompt || '', title: s3?.title || '风铃响了', thumbAt: 0.5 }
  ];
  for (const seed of seeds) {
    if (!seed.shot || !seed.project) continue;
    const createdAt = daysAgo(seed.days);
    const startedAt = daysAgo(seed.days - 0.0002);
    const completedAt = new Date(new Date(createdAt).getTime() + 18000).toISOString();
    const outputPath = storagePath('outputs', `${seed.id}.mp4`);
    const tmpDir = storagePath('tmp', `seed_${seed.id}`);
    const genForRender = {
      id: seed.id, projectId: seed.project.id, duration: seed.duration, resolution: seed.resolution, ratio: seed.ratio,
      references: seed.refs, prompt: seed.prompt, voice: seed.voice, projectTitle: seed.project.title, shotTitle: seed.title
    };
    try {
      if (!fileExists(outputPath)) {
        await renderDemoVideo({
          gen: genForRender, outputPath, tmpDir,
          options: { coverTheme: seed.project.cover_theme, projectTitle: seed.project.title, shotTitle: seed.title, shotCode: seed.shot.code, ratio: seed.ratio }
        });
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      seedGenerationRow({
        ...seed, projectId: seed.project.id, episodeId: seed.shot.episode_id, shotId: seed.shot.id,
        channelId: demoChannel.id, channelName: demoChannel.name, modelKey: DEMO_MODEL.key, modelId: DEMO_MODEL.id, modelName: DEMO_MODEL.name,
        mode: seed.shot.mode, prompt: seed.prompt, references: seed.refs, voice: seed.voice, status: 'succeeded', progress: 100,
        stage: '生成完成', videoUrl: `/media/outputs/${seed.id}.mp4`, localVideoPath: `outputs/${seed.id}.mp4`, thumbUrl: `/media/thumbs/${seed.id}.jpg`,
        elapsedMs: 18000, createdAt, startedAt, completedAt, updatedAt: completedAt,
        logs: [
          { at: startedAt, level: 'info', message: '本地演示通道开始合成（不调用外部 AI 模型）' },
          { at: completedAt, level: 'info', message: '动态样片已合成并转存到本地' }
        ]
      });
      run("UPDATE shots SET status = 'ready', updated_at = ? WHERE id = ?", completedAt, seed.shot.id);
    } catch (error) {
      console.warn('[seed] demo media skipped:', seed.id, error?.message || error);
    }
  }
  // 一条合理的历史失败记录，让任务中心与转化率统计有真实对照
  if (s2 && !one("SELECT id FROM generations WHERE id = 'seed_failed_demo_04'")) {
    const createdAt = daysAgo(3.4);
    seedGenerationRow({
      id: 'seed_failed_demo_04', projectId: p1.id, episodeId: s2.episode_id, shotId: s2.id, channelId: demoChannel.id,
      modelKey: DEMO_MODEL.key, modelId: DEMO_MODEL.id, modelName: DEMO_MODEL.name, mode: 'first_last', prompt: s2.prompt, duration: 5,
      resolution: '720P', ratio: '自适应', references: [], status: 'failed', progress: 100, stage: '生成失败',
      errorMessage: '演示失败记录：参考素材格式不受当前模型支持，请更换 JPG / PNG 图片后重试。', elapsedMs: 2400,
      createdAt, startedAt: createdAt, completedAt: createdAt, updatedAt: createdAt, refunded: 1,
      logs: [{ at: createdAt, level: 'error', message: '任务失败：参考素材格式不受当前模型支持' }]
    });
  }
  setSetting('seed_media_ready', '1');
}

export async function seedDatabase() {
  seedUsers();
  seedSettings();
  seedChannels();
  ensureImageModels();
  ensureVideoDefaults();
  seedLlmChannels();
  seedBuiltinSkills();
  seedTemplates();
  await seedAssets();
  seedProjects();
  ensureSampleScript();
  ensureAssetFolders();
  ensureNoBuiltinVoices();
  await seedDemoMedia();
  const ch = one("SELECT id FROM channels WHERE is_default = 1 LIMIT 1") || one("SELECT id FROM channels ORDER BY id LIMIT 1");
  if (ch && !getSetting('default_channel_id', '')) setSetting('default_channel_id', String(ch.id));
}

export function ensureImageModels() {
  for (const row of all('SELECT * FROM channels')) {
    let models = jsonParse(row.models_json, []);
    let changed = false;
    const isZhenzhen = row.provider === 'seedance' && (String(row.base_url || '').includes('seedance.nz') || String(row.name || '').includes('真真'));
    if (isZhenzhen) {
      if (!models.some((m) => m.id === HAPPYWAN_MODEL.id || m.key === HAPPYWAN_MODEL.key)) {
        models.unshift(HAPPYWAN_MODEL); changed = true;
      }
      for (const model of IMAGE_MODELS) {
        if (!models.some((m) => (m.kind || 'video') === 'image' && (m.id === model.id || m.key === model.key))) {
          models.push(model); changed = true;
        }
      }
    }
    if (row.provider === 'demo') {
      if (!models.some((m) => m.key === DEMO_IMAGE_MODEL.key)) { models.push(DEMO_IMAGE_MODEL); changed = true; }
      // 演示通道默认放入全部视频模型；若历史数据缺少视频模型，不再改写
    }
    if (changed) run('UPDATE channels SET models_json = ?, updated_at = ? WHERE id = ?', JSON.stringify(models), nowIso(), row.id);
  }
}

export function ensureVideoDefaults() {
  if (getSetting('default_video_defaults_v2', '') === '1') return;
  setSetting('default_video_model', 'happywan-standard-r2v');
  setSetting('default_resolution', '1080P');
  setSetting('default_ratio', '9:16');
  setSetting('default_duration', '5');
  setSetting('default_video_defaults_v2', '1');
}

export function ensureSampleScript() {
  if (getSetting('sample_script_v1', '') === '1') return;
  const p = one("SELECT id, script_text FROM projects WHERE title = '长夜将明' ORDER BY id LIMIT 1");
  if (p && !String(p.script_text || '').trim()) {
    run("UPDATE projects SET script_text = ?, script_filename = ?, script_updated_at = ? WHERE id = ?", SAMPLE_SCRIPT, '长夜将明_第一集_示例剧本.txt', nowIso(), p.id);
  }
  setSetting('sample_script_v1', '1');
}

export function ensureAssetFolders() {
  if (getSetting('asset_folders_v1', '') === '1') return;
  const p3 = one("SELECT id FROM projects WHERE title = '零点来电' ORDER BY id LIMIT 1");
  if (p3) run("UPDATE assets SET project_id = ? WHERE name = '天台夜色' AND project_id IS NULL", p3.id);
  setSetting('asset_folders_v1', '1');
}

export function ensureNoBuiltinVoices() {
  if (getSetting('no_builtin_voices_v1', '') === '1') return;
  const rows = all("SELECT * FROM assets WHERE is_system = 1 AND category = 'voice'");
  for (const row of rows) {
    if (String(row.file_path || '').startsWith('/media/uploads/')) {
      const file = path.join(STORAGE_DIR, 'uploads', path.basename(row.file_path));
      if (fileExists(file)) { try { fs.unlinkSync(file); } catch {} }
    }
    run('DELETE FROM assets WHERE id = ?', row.id);
  }
  // 不再使用内置音色：清空历史片段与任务里的音色字段
  run("UPDATE shots SET voice = '' WHERE voice != ''");
  run("UPDATE generations SET voice = '' WHERE voice != ''");
  setSetting('no_builtin_voices_v1', '1');
}

export function seedLlmChannels() {
  const count = one('SELECT COUNT(*) AS n FROM llm_channels')?.n || 0;
  if (count > 0) return;
  const now = nowIso();
  const envKey = String(process.env.LLM_API_KEY || '').trim();
  const currentKey = envKey;
  const baseUrl = String(process.env.LLM_BASE_URL || 'https://api.openai.com/v1').trim();
  const model = String(process.env.LLM_MODEL || '').trim();
  const protocol = String(process.env.LLM_PROTOCOL || 'openai').trim();
  const ready = Boolean(currentKey);
  const models = model ? [{ id: model, name: model }] : [];
  run(
    `INSERT INTO llm_channels (name, protocol, base_url, api_key_enc, api_key_hint, models_json, default_model, enabled, is_default, temperature, max_tokens, reasoning_effort, timeout_seconds, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0.7, 32000, 'low', 600, ?, ?, ?)`,
    process.env.LLM_CHANNEL_NAME || '大语言模型', protocol, baseUrl,
    ready ? encryptSecret(currentKey) : '', ready ? keyHint(currentKey) : '',
    JSON.stringify(models), model, ready ? 1 : 0, ready ? 1 : 0,
    '在后台配置 Base URL、API Key 和模型。仅从显式 LLM_* 环境变量导入配置，不读取其他应用凭据。',
    now, now
  );
}
