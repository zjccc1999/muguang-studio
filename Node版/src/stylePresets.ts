export interface StylePreset {
  id: string;
  name: string;
  category: string;
  description: string;
  prompt: string;
  image: string;
  filter: string;
  accent: string;
}

export const STYLE_CATEGORIES = ['全部', '真人实拍', '电影风格', '类型题材', '东方国风', '未来幻想', '视觉美学'];

const STYLE_PRESET_DATA: StylePreset[] = [
  { id: 'live-action', name: '真人实拍', category: '真人实拍', description: '真人演员与真实场景，自然专业的院线摄影质感。', prompt: '真人实拍，真实演员与实景，自然专业的院线摄影质感，真实皮肤纹理与自然表演', image: '/media/uploads/seed-scene-studio.jpg', filter: 'saturate(.95) contrast(1.03)', accent: '#e3a85f' },
  { id: 'cinematic', name: '电影质感', category: '电影风格', description: '电影宽银幕构图、体积光与细腻胶片颗粒。', prompt: '电影质感，宽银幕构图，体积光与浅景深，电影级调色，细腻35mm胶片颗粒', image: '/media/uploads/seed-scene-harbor.jpg', filter: 'contrast(1.12) saturate(.86) brightness(.96)', accent: '#5b8dff' },
  { id: 'beautiful-portrait', name: '高美感', category: '真人实拍', description: '精致构图与柔和轮廓光，高级商业人像质感。', prompt: '高美感商业人像，精致构图，柔和轮廓光，细腻通透肤质，高级配色与电影感光影', image: '/media/uploads/seed-character-linwan.jpg', filter: 'brightness(1.12) saturate(1.05) contrast(.98)', accent: '#ef9a7e' },
  { id: 'hk-retro', name: '港风复古', category: '类型题材', description: '90 年代港片霓虹、暖红青绿撞色与柔焦颗粒。', prompt: '90年代港风复古，霓虹招牌与雨夜街道，暖红与青绿撞色，柔焦胶片颗粒，复古港片氛围', image: '/media/uploads/seed-scene-harbor.jpg', filter: 'sepia(.28) hue-rotate(-18deg) saturate(1.45) contrast(1.08)', accent: '#ff7a59' },
  { id: 'film-noir', name: '黑色电影', category: '电影风格', description: '高对比明暗、硬侧光与百叶窗阴影。', prompt: '黑色电影Film Noir，高对比黑白明暗，硬侧光，百叶窗阴影，冷峻悬疑的黑色氛围', image: '/media/uploads/seed-scene-darkroom.jpg', filter: 'grayscale(1) contrast(1.45) brightness(.86)', accent: '#aab3c7' },
  { id: 'film-70s', name: '70年代胶片', category: '电影风格', description: '暖黄褪色、低对比与柯达胶片色偏。', prompt: '70年代复古胶片，暖黄色调，低对比褪色质感，柯达胶片色偏，柔和颗粒与年代温度', image: '/media/uploads/seed-scene-shop.jpg', filter: 'sepia(.42) saturate(.78) contrast(.93) brightness(1.04)', accent: '#e2a14b' },
  { id: 'urban-romance', name: '都市爱情', category: '类型题材', description: '都会夜景、柔和霓虹虚化与细腻情绪。', prompt: '都市爱情剧，现代都会夜景，柔和霓虹光斑虚化，清透自然妆造，细腻克制的情绪氛围', image: '/media/uploads/seed-scene-rooftop.jpg', filter: 'saturate(1.14) brightness(1.04) hue-rotate(-8deg)', accent: '#f58a9d' },
  { id: 'ceo-workplace', name: '霸总职场', category: '类型题材', description: '冷调玻璃幕墙与克制高级的精英气场。', prompt: '都市精英职场，摩天大楼与冷调玻璃幕墙，克制高级的深色正装，干练强势的精英气场', image: '/media/uploads/seed-scene-rooftop.jpg', filter: 'saturate(.7) contrast(1.2) hue-rotate(12deg) brightness(.9)', accent: '#7da4ff' },
  { id: 'ancient-drama', name: '古装剧', category: '东方国风', description: '东方古典服化道、庭院烛光与古风构图。', prompt: '古装剧，东方古典服化道，庭院回廊与烛光，电影级古风构图，细腻华美而有历史质感', image: '/media/uploads/seed-scene-studio.jpg', filter: 'sepia(.35) saturate(1.25) contrast(1.08)', accent: '#d8a253' },
  { id: 'new-chinese', name: '新中式美学', category: '东方国风', description: '留白构图、宋式极简器物与雅致低饱和。', prompt: '新中式美学，大面积留白构图，宋式极简器物与东方光影，雅致低饱和配色，克制高级的东方质感', image: '/media/uploads/seed-scene-shop.jpg', filter: 'grayscale(.35) sepia(.18) saturate(.72) brightness(1.07)', accent: '#b9b08f' },
  { id: 'republic-spy', name: '民国谍战', category: '类型题材', description: '旧上海洋楼、旗袍风衣与冷峻低饱和。', prompt: '民国谍战，旧上海洋楼与旗袍风衣，冷峻低饱和色调，百叶窗光影与潮湿街巷，紧张克制的悬疑氛围', image: '/media/uploads/seed-scene-studio.jpg', filter: 'sepia(.3) saturate(.72) contrast(1.16) brightness(.9)', accent: '#b28c62' },
  { id: 'retro-years', name: '年代怀旧', category: '类型题材', description: '旧街巷、手写招牌与暖黄旧照片烟火气。', prompt: '年代怀旧，旧街巷与手写招牌，暖黄旧照片质感，生活烟火气，褪色颗粒与朴素真挚的年代氛围', image: '/media/uploads/seed-scene-shop.jpg', filter: 'sepia(.36) saturate(.9) brightness(1.03) contrast(.96)', accent: '#d6a563' },
  { id: 'wuxia', name: '武侠', category: '东方国风', description: '竹林客栈、雨夜刀光与冷峻江湖气。', prompt: '武侠电影，竹林客栈与雨夜刀光，衣袂翻飞，低机位与长焦压缩，冷峻凌厉的江湖气与写意动作', image: '/media/uploads/seed-character-guchen.jpg', filter: 'saturate(.66) contrast(1.22) hue-rotate(22deg)', accent: '#79b8a6' },
  { id: 'xianxia', name: '仙侠玄幻', category: '东方国风', description: '云海仙山、流光法术与空灵宏大光影。', prompt: '东方仙侠玄幻，云海仙山与流光法术，飘逸衣袂，空灵神圣的光影与宏大仙气，瑰丽东方幻想', image: '/media/uploads/seed-scene-rooftop.jpg', filter: 'hue-rotate(205deg) saturate(1.3) brightness(1.08)', accent: '#b59aff' },
  { id: 'suspense', name: '悬疑惊悚', category: '类型题材', description: '低照度冷青、局部硬光与压迫构图。', prompt: '悬疑惊悚，低照度冷青色调，局部硬光与深重阴影，压迫感构图，紧张不安的气氛，细节克制', image: '/media/uploads/seed-scene-harbor.jpg', filter: 'saturate(.72) contrast(1.28) hue-rotate(18deg) brightness(.82)', accent: '#4ba9ba' },
  { id: 'folk-horror', name: '中式民俗怪谈', category: '类型题材', description: '红灯笼、旧祠堂雾气与暗红青黑对比。', prompt: '中式民俗怪谈，红灯笼与旧祠堂，潮湿雾气，诡异对称构图，暗红与青黑对比，神秘压抑的民俗氛围', image: '/media/uploads/seed-scene-darkroom.jpg', filter: 'hue-rotate(330deg) saturate(1.4) contrast(1.2) brightness(.82)', accent: '#db5555' },
  { id: 'wasteland', name: '末日废土', category: '未来幻想', description: '荒芜废墟、锈蚀金属与低饱和橙灰。', prompt: '末日废土，荒芜废墟与沙尘，锈蚀金属与破败建筑，低饱和橙灰色调，硬朗自然光，宏大苍凉的末世感', image: '/media/uploads/seed-scene-rooftop.jpg', filter: 'sepia(.55) saturate(.65) contrast(1.12) brightness(.9)', accent: '#c5854e' },
  { id: 'cyberpunk', name: '赛博朋克', category: '未来幻想', description: '雨夜霓虹、全息招牌与青蓝品红对撞。', prompt: '赛博朋克，雨夜霓虹与全息招牌，青蓝与品红强烈对撞，高对比湿润反光，未来都市的科技孤独感', image: '/media/uploads/seed-scene-harbor.jpg', filter: 'hue-rotate(130deg) saturate(1.85) contrast(1.15)', accent: '#3de1ff' },
  { id: 'sci-fi', name: '科幻未来', category: '未来幻想', description: '极简太空舱、冷白蓝光与硬科幻质感。', prompt: '科幻未来，极简太空舱与冷白蓝光，巨型结构与精密材质，干净利落的硬科幻质感，高级冷调', image: '/media/uploads/seed-scene-rooftop.jpg', filter: 'hue-rotate(160deg) saturate(.9) contrast(1.16) brightness(1.04)', accent: '#7cbfff' },
  { id: 'japanese-fresh', name: '日系清新', category: '视觉美学', description: '过曝柔光、淡蓝浅绿与日常松弛感。', prompt: '日系清新，柔和过曝自然光，淡蓝与浅绿色调，低对比，干净通透，日常松弛感与空气感', image: '/media/uploads/seed-scene-shop.jpg', filter: 'brightness(1.16) saturate(.78) hue-rotate(18deg) contrast(.9)', accent: '#9bcfdf' },
  { id: 'gothic-dark', name: '暗黑哥特', category: '电影风格', description: '古堡烛台、深黑酒红与戏剧性光影。', prompt: '暗黑哥特，古堡与烛台，深黑与酒红色调，华丽而阴郁，戏剧性明暗光影，古典神秘气质', image: '/media/uploads/seed-scene-darkroom.jpg', filter: 'hue-rotate(320deg) saturate(1.15) contrast(1.28) brightness(.78)', accent: '#a24867' },
  { id: 'ink-chinese', name: '国风水墨', category: '东方国风', description: '宣纸留白、墨色晕染与工笔细节。', prompt: '国风水墨，宣纸留白，墨色浓淡晕染，工笔细节，东方写意意境，雅致黑白与淡彩', image: '/media/uploads/seed-scene-harbor.jpg', filter: 'grayscale(.82) sepia(.16) contrast(1.1) brightness(1.08)', accent: '#c2c6cd' },
  { id: 'minimal-product', name: '极简产品摄影', category: '视觉美学', description: '纯色背景、柔光反射与精致材质特写。', prompt: '极简商业产品摄影，干净纯色背景，柔和棚拍布光与镜面反射，精致材质细节，高端广告视觉', image: '/media/uploads/seed-prop-camera.jpg', filter: 'brightness(1.1) saturate(.95) contrast(1.04)', accent: '#e9d6c3' },
  { id: '3d-animation', name: '3D动画电影', category: '未来幻想', description: '精细建模、柔和次表面散射与明亮配色。', prompt: '3D动画电影质感，精细角色建模与柔和次表面散射，明亮通透配色，富有表现力的角色表演，高完成度动画电影画面', image: '/media/uploads/seed-character-suhe.jpg', filter: 'saturate(1.35) brightness(1.1) contrast(.95)', accent: '#ffbc70' }
];

export const STYLE_PRESETS: StylePreset[] = STYLE_PRESET_DATA.map((preset) => ({
  ...preset,
  image: preset.image.replace('/media/uploads/seed-', '/artwork/').replace(/\.jpg$/, '.svg')
}));
