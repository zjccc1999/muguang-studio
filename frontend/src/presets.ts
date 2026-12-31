import type { VideoModel } from './types';

export const SEEDANCE_VIDEO_MODELS: VideoModel[] = [
  {
    kind: 'video', key: 'seedance-2.5-standard', id: 'seedance-2.5-standard-{task}', name: 'Seedance 2.5 Standard',
    description: '全模态参考 · 最长 30 秒 · 支持 4K', durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30],
    resolutions: ['480P', '720P', '1080P', '2K', '4K'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref', 'first_last', 'text'], supportsAudio: true, pricePerSecond: 1.220424,
    pricePerSecondByResolution: { '480P': 0.544879, '720P': 1.220424, '1080P': 1.476582, '2K': 1.576213, '4K': 1.690738 }
  },
  {
    kind: 'video', key: 'seedance-2.5-flash', id: 'seedance-2.5-flash-{task}', name: 'Seedance 2.5 Flash',
    description: '更快出片 · 最长 30 秒 · 480P / 720P', durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30],
    resolutions: ['480P', '720P'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref', 'first_last', 'text'], supportsAudio: true, pricePerSecond: 0.764141,
    pricePerSecondByResolution: { '480P': 0.340098, '720P': 0.764141 }
  },
  {
    kind: 'video', key: 'seedance-2.0-fast', id: 'seedance-2.0-fast-{task}', name: 'Seedance 2.0 Fast',
    description: '4–15 秒 · 最高 4K · 高性价比', durations: [4, 5, 6, 8, 10, 12, 15],
    resolutions: ['480P', '720P', '1080P', '2K', '4K'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref', 'first_last', 'text'], supportsAudio: true, pricePerSecond: 1.016454,
    pricePerSecondByResolution: { '480P': 0.316989, '720P': 0.681214, '1080P': 1.016454 }
  },
  {
    kind: 'video', key: 'seedance-2.0-mini', id: 'seedance-2.0-mini-{task}', name: 'Seedance 2.0 Mini',
    description: '轻量快速 · 4–15 秒 · 低成本试片', durations: [4, 5, 6, 8, 10, 12, 15],
    resolutions: ['480P', '720P', '1080P', '2K', '4K'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref', 'first_last', 'text'], supportsAudio: true, pricePerSecond: 0.754981,
    pricePerSecondByResolution: { '480P': 0.196928, '720P': 0.423481, '1080P': 0.754981 }
  },
  {
    kind: 'video', key: 'seedance-2.0-discount-multi', id: 'seedance-2.0-discount-multi', name: 'Seedance 2.0 满血折扣版 · 多模态参考',
    description: '多模态参考 · 4–15 秒 · 最高 4K · 折扣版', durations: [4, 5, 6, 8, 10, 12, 15],
    resolutions: ['480P', '720P', '1080P', '2K', '4K'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref'], supportsAudio: true, pricePerSecond: 0.596667,
    pricePerSecondByResolution: { '480P': 0.2775, '720P': 0.596667, '1080P': 0.62625, '2K': 0.646667, '4K': 0.696667 }
  },
  {
    kind: 'video', key: 'seedance-2.5-discount-multi', id: 'seedance-2.5-discount-multi', name: 'Seedance 2.5 按秒折扣版 · 多模态参考',
    description: '支持图片、视频和音频 · 480P–4K · 4–30 秒（带参考视频 4–20 秒）· 按秒计费，无参考素材与含参考视频分档计价 · 折扣版', durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30],
    resolutions: ['480P', '720P', '1080P', '2K', '4K'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref'], supportsAudio: true, pricePerSecond: 0.428571,
    pricePerSecondByResolution: { '480P': 0.314286, '720P': 0.428571, '1080P': 0.458571, '2K': 0.478571, '4K': 0.528571 },
    pricePerSecondWithVideoRef: 0.857143,
    pricePerSecondByResolutionWithVideoRef: { '480P': 0.628571, '720P': 0.857143, '1080P': 0.887143, '2K': 0.907143, '4K': 0.957143 }
  },
  {
    kind: 'video', key: 'seedance-2.6-flash-multi', id: 'seedance-2.6-flash-multi', name: 'Seedance 2.6 Flash · 多模态参考',
    description: '多模态参考 · 4–30 秒 · 720P / 1080P · 最多 10 图 5 视频 5 音频', durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30],
    resolutions: ['720P', '1080P'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref'], supportsAudio: true, pricePerSecond: 0.483235,
    pricePerSecondByResolution: { '720P': 0.483235, '1080P': 0.971611 }
  },
  {
    kind: 'video', key: 'seedance-2.6-standard-multi', id: 'seedance-2.6-standard-multi', name: 'Seedance 2.6 Standard · 多模态参考',
    description: '多模态参考 · 4–30 秒 · 最高 4K · 最多 30 图 10 视频 10 音频', durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30],
    resolutions: ['720P', '1080P', '4K'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
    modes: ['omniref'], supportsAudio: true, pricePerSecond: 1.161821,
    pricePerSecondByResolution: { '720P': 1.161821, '1080P': 2.868566, '4K': 4.62672 }
  },
  {
    kind: 'video', key: 'zhenzhen-video-muse', id: 'zhenzhen-video-muse', name: 'Muse Video',
    description: '文生视频 / 最多 9 张参考图 · 2–10 秒 · 720P · 带声音', durations: [4, 5, 6, 8, 10],
    resolutions: ['720P'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '3:2', '2:3', '自适应'],
    modes: ['omniref', 'text'], supportsAudio: true, pricePerSecond: 0.098182,
    pricePerSecondByResolution: { '720P': 0.098182 }
  }
];

export const ZHENZHEN_IMAGE_MODELS: VideoModel[] = [
  {
    kind: 'image', key: 'nb-3-lowprice', id: 'zhenzhen-image-nb-3-lowprice', name: 'Banana 3 低价版',
    description: '文生图 / 参考图编辑（最多 14 张），按张计费，高性价比',
    resolutions: ['1K', '2K', '4K', '8K'], ratios: ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'],
    supportsEdit: true, maxRefs: 14, outputFormats: ['png', 'jpeg'], supportsTransparent: false, supportsQuality: false,
    price: 0.1, priceByResolution: { '1K': 0.1, '2K': 0.18, '4K': 0.32, '8K': 0.65 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  },
  {
    kind: 'image', key: 'nb-3', id: 'zhenzhen-image-nb-3', name: 'Banana 3',
    description: '文生图 / 参考图编辑（最多 14 张），最高 8K 输出',
    resolutions: ['1K', '2K', '4K', '8K'], ratios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'],
    supportsEdit: true, maxRefs: 14, outputFormats: ['png', 'jpeg'], supportsTransparent: false, supportsQuality: false,
    price: 0.18, priceByResolution: { '1K': 0.18, '2K': 0.3, '4K': 0.5, '8K': 0.95 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  },
  {
    kind: 'image', key: 'dola-seedream-5.5', id: 'dola-seedream-5.5-t2i', name: 'Seedream 5.5 海外版',
    description: 'dola-seedream-5.5-t2i · 高真实感文生图，支持 1K–2K 与透明背景',
    resolutions: ['1K', '1.5K', '2K'], ratios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
    supportsEdit: false, maxRefs: 0, outputFormats: ['png', 'jpeg'], supportsTransparent: true, supportsQuality: false,
    price: 0.14, priceByResolution: { '1K': 0.14, '1.5K': 0.14, '2K': 0.25 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  },
  {
    kind: 'image', key: 'seedream-5.5', id: 'seedream-v5.5-t2i', name: 'Seedream 5.5',
    description: 'seedream-v5.5-t2i · 更高真实感，支持 1K–2K 与原生透明背景',
    resolutions: ['1K', '1.5K', '2K'], ratios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
    supportsEdit: false, maxRefs: 0, outputFormats: ['png', 'jpeg'], supportsTransparent: true, supportsQuality: false,
    price: 0.13, priceByResolution: { '1K': 0.13, '1.5K': 0.13, '2K': 0.23 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  },
  {
    kind: 'image', key: 'qwen-image-2.1', id: 'qwen-image-2.1-turbo', name: 'Qwen Image 2.1 Turbo',
    description: '文生图与参考图编辑，最多 4 张参考图，最高 2K',
    resolutions: ['1K', '2K'], ratios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'],
    supportsEdit: true, maxRefs: 4, outputFormats: ['png', 'jpeg'], supportsTransparent: false, supportsQuality: false,
    price: 0.1, priceByResolution: { '1K': 0.1, '2K': 0.18 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  },
  {
    kind: 'image', key: 'image-2.6-lowprice', id: 'zhenzhen-image-g-v2.6-lowprice', name: 'Image 2.6 低价版',
    description: 'PNG 支持 1K / 2K / 4K，GIF 动图 1K；最多 16 张参考图',
    resolutions: ['1K', '2K', '4K'], ratios: ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9'],
    supportsEdit: true, maxRefs: 16, outputFormats: ['png', 'jpeg', 'webp', 'gif', 'svg'], supportsTransparent: false, supportsQuality: true,
    qualityOptions: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
    price: 0.044, priceByResolution: { '1K': 0.044, '2K': 0.12, '4K': 0.24 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  },
  {
    kind: 'image', key: 'nb-pro-lowprice', id: 'zhenzhen-image-nb-pro-lowprice', name: 'Banana Pro 低价版',
    description: '文生图 / 多图编辑（最多 14 张），1K / 2K / 4K，每次一张',
    resolutions: ['1K', '2K', '4K'], ratios: ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],
    supportsEdit: true, maxRefs: 14, outputFormats: ['png'], supportsTransparent: false, supportsQuality: false,
    price: 0.09, priceByResolution: { '1K': 0.09, '2K': 0.12, '4K': 0.15 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  },
  {
    kind: 'image', key: 'kling-v4-image', id: 'kling-v4-image', name: 'Kling 4.0 图片',
    description: '可灵 Kling 4.0 · 文生图 / 最多 10 张参考图（@Image1 引用）· 2K / 4K · PNG',
    resolutions: ['2K', '4K'], ratios: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
    supportsEdit: true, maxRefs: 10, outputFormats: ['png'], supportsTransparent: false, supportsQuality: false,
    price: 0.45, priceByResolution: { '2K': 0.45, '4K': 0.72 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  },
  {
    kind: 'image', key: 'seedream-5.5-i2i', id: 'seedream-v5.5-i2i', name: 'Seedream 5.5 图生图',
    description: 'seedream-v5.5-i2i · 参考图编辑 / 重绘（1–10 张），支持 1K–2K 与透明背景',
    resolutions: ['1K', '1.5K', '2K'], ratios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
    supportsEdit: true, maxRefs: 10, outputFormats: ['png', 'jpeg'], supportsTransparent: true, supportsQuality: false,
    price: 0.18, priceByResolution: { '1K': 0.18, '1.5K': 0.18, '2K': 0.3 },
    durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
  }
];

export const DEMO_VIDEO_MODEL: VideoModel = {
  kind: 'video', key: 'demo-cinematic', id: 'demo-cinematic', name: 'Demo Cinematic · 本地演示',
  description: '本地 FFmpeg 动态样片合成，不调用 AI 模型', durations: [4, 5, 6, 8, 10, 12, 15, 30],
  resolutions: ['480P', '720P', '1080P'], ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'],
  modes: ['omniref', 'first_last', 'text'], supportsAudio: true, pricePerSecond: 0
};
export const DEMO_IMAGE_MODEL: VideoModel = {
  kind: 'image', key: 'demo-image', id: 'demo-image', name: 'Demo Poster · 本地演示',
  description: '本地合成海报样片，不调用 AI 模型；可作为零配置体验', resolutions: ['1K', '2K'],
  ratios: ['1:1', '3:4', '4:3', '9:16', '16:9'], supportsEdit: true, maxRefs: 3, outputFormats: ['png', 'jpeg', 'webp'],
  supportsTransparent: false, supportsQuality: false, price: 0, priceByResolution: { '1K': 0, '2K': 0 },
  durations: [], modes: [], supportsAudio: false, pricePerSecond: 0
};

export const ARK_PRESET = {
  name: 'XRouter · Seedance', provider: 'ark', baseUrl: '', proxyUrl: '', notes: 'Ark 兼容 /api/v3/contents/generations/tasks 协议；请填写渠道控制台给出的 Base URL 与 API Key，并按文档核对模型 ID。',
  models: [{
    kind: 'video' as const, key: 'seedance-2.5', id: 'doubao-seedance-2.5', name: 'Seedance 2.5', description: 'Ark / XRouter 兼容模型',
    durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30], resolutions: ['480P', '720P', '1080P', '2K', '4K'],
    ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'], modes: ['omniref', 'first_last', 'text'],
    supportsAudio: true, pricePerSecond: 0.5
  }]
};

export const OPENAI_PRESET = {
  name: 'OpenAI 兼容视频', provider: 'openai_video', baseUrl: 'https://api.openai.com/v1', proxyUrl: '', notes: 'OpenAI /v1/videos 风格接口，支持 JSON 提交与首帧 multipart 上传。',
  models: [{
    kind: 'video' as const, key: 'sora-2', id: 'sora-2', name: 'Sora 2（OpenAI Videos）', description: 'OpenAI Videos 兼容模型',
    durations: [4, 8, 12], resolutions: ['480P', '720P', '1080P'], ratios: ['9:16', '16:9', '1:1'], modes: ['first_last', 'text'],
    supportsAudio: false, pricePerSecond: 0.5
  }]
};
