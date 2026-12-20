export const MODE_LABELS: Record<string, string> = {
  omniref: '全能参考',
  first_last: '首尾帧生视频',
  text: '文生视频'
};

export const MODE_HINTS: Record<string, string> = {
  omniref: '上传或选择角色、场景、道具、视频与音频参考，让模型锁定一致性。',
  first_last: '给定首帧（必填）与尾帧（可选），让画面在两端之间自然演变。',
  text: '只需一段画面描述，由模型自由构图与表演。'
};

export const CATEGORY_LABELS: Record<string, string> = {
  all: '全部',
  character: '角色',
  scene: '场景',
  prop: '道具',
  voice: '音色',
  other: '其他'
};

export const TYPE_LABELS: Record<string, string> = {
  image: '图片',
  video: '视频',
  audio: '音频'
};

export const PROVIDER_LABELS: Record<string, string> = {
  seedance: 'Seedance 异步视频',
  ark: 'Ark / XRouter 兼容',
  openai_video: 'OpenAI Videos 兼容',
  demo: '本地演示渲染'
};

export const PROVIDER_SHORT: Record<string, string> = {
  seedance: 'Seedance',
  ark: 'Ark',
  openai_video: 'OpenAI',
  demo: '演示'
};

export const PROJECT_STATUS: Record<string, string> = {
  draft: '草稿',
  in_progress: '制作中',
  completed: '已完成',
  archived: '已归档'
};

export const GEN_STATUS: Record<string, string> = {
  queued: '排队中',
  submitting: '提交中',
  processing: '生成中',
  succeeded: '已完成',
  failed: '生成失败',
  canceled: '已取消',
  draft: '草稿',
  generating: '生成中',
  ready: '已就绪'
};

export const THEME_OPTIONS = [
  { key: 'midnight', label: '午夜港', colors: ['#0b1736', '#1b6a7c', '#ffbc72'] },
  { key: 'ember', label: '琥珀夜', colors: ['#2a0c0c', '#a13c28', '#ffc981'] },
  { key: 'jade', label: '松石绿', colors: ['#081c1b', '#267063', '#eed38a'] },
  { key: 'plum', label: '暮山紫', colors: ['#190b28', '#6a2a75', '#ffbe91'] },
  { key: 'cobalt', label: '群青蓝', colors: ['#071442', '#274bae', '#ffd173'] },
  { key: 'sand', label: '落日沙', colors: ['#2c1c11', '#95683e', '#ffebbd'] }
];

export const THEME_MAP: Record<string, { a: string; b: string; c: string; d: string; ink: string }> = {
  midnight: { a: '#071126', b: '#153f58', c: '#54c6d6', d: '#ffbd73', ink: '#f6f1e7' },
  ember: { a: '#210b0b', b: '#6f231e', c: '#f17a4f', d: '#ffd18c', ink: '#fff4e8' },
  jade: { a: '#081c1b', b: '#1c5147', c: '#69c4a2', d: '#eed38a', ink: '#f4f7ee' },
  plum: { a: '#160a25', b: '#522366', c: '#db73a7', d: '#ffca8f', ink: '#fff1f6' },
  cobalt: { a: '#07153f', b: '#2448b3', c: '#7da9ff', d: '#ffd173', ink: '#f4f6ff' },
  sand: { a: '#2a1b11', b: '#8b5d36', c: '#e6b77a', d: '#ffebbd', ink: '#fff8ec' }
};

export const FONT_DISPLAY = "'Noto Serif SC', 'Songti SC', 'SimSun', serif";
