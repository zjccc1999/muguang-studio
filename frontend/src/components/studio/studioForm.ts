// language: TypeScript, file: frontend/src/components/studio/studioForm.ts
// Video-studio form model: the shot⇄form projection, model-capability clamping and
// the option metadata each settings control renders. Pure functions only — no React,
// no network — so every rule here is directly unit-testable.
import type { Channel, Generation, Shot, VideoModel } from '../../types';
import { PROVIDER_SHORT } from '../../constants';
import { generationListSignature, type GenerationRow } from '../../utils';

export const DURATION_MIN = 4;
export const DURATION_PRESETS = [4, 5, 10, 15, 20, 30, 45];
export const RESOLUTIONS = ['480P', '720P', '1080P', '2K', '4K'];
export const RATIOS = ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'];
export const MODES = ['omniref', 'first_last', 'text'];

export const RES_META: Record<string, { name: string; note: string }> = {
  '480P': { name: '流畅试片', note: '低成本快速看效果' },
  '720P': { name: '高清推荐', note: '竖屏短剧日常出片' },
  '1080P': { name: '全高清', note: '正式发布与投流' },
  '2K': { name: '超清', note: '细节与调色空间更充足' },
  '4K': { name: '电影级', note: '大屏与高规格成片' }
};

export const PROMPT_CHIPS = ['镜头缓慢推近', '浅景深', '35mm 胶片颗粒', '自然呼吸感', '逆光轮廓', '环境声清晰'];

export interface StudioDefaults {
  defaultChannelId: number | null;
  defaultVideoModel: string;
  defaultResolution: string;
  defaultRatio: string;
  defaultDuration: number;
}

export const FALLBACK_CFG: StudioDefaults = {
  defaultChannelId: null,
  defaultVideoModel: 'happywan-standard-r2v',
  defaultResolution: '1080P',
  defaultRatio: '9:16',
  defaultDuration: 5
};

export interface FormState {
  title: string;
  channelId: number | null;
  modelKey: string;
  mode: string;
  ratio: string;
  duration: number;
  resolution: string;
  prompt: string;
  negativePrompt: string;
  voice: string;
  references: Shot['references'];
  firstRef: Shot['firstRef'];
  lastRef: Shot['lastRef'];
}

/** Fields that affect the preview column / history / submit button. */
const GENERATION_SIG_FIELDS = ['videoUrl', 'completedAt'] as const;

export function generationListSignatureFor(list: ReadonlyArray<Generation>): string {
  return generationListSignature(list as unknown as GenerationRow[], GENERATION_SIG_FIELDS);
}

/** Duration floor is fixed; the ceiling comes from the model's `durations` (fallback 60s). */
export function durationRange(model: VideoModel | null): { min: number; max: number } {
  const values = (model?.durations || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!values.length) return { min: DURATION_MIN, max: 60 };
  const max = Math.floor(Math.max(...values));
  return { min: DURATION_MIN, max: max >= DURATION_MIN ? max : 60 };
}

export function clampDuration(value: number, model: VideoModel | null, fallback = 5): number {
  const { min, max } = durationRange(model);
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return Math.min(max, Math.max(min, Math.round(fallback)));
  return Math.min(max, Math.max(min, n));
}

/**
 * Picks the channel/model a shot should open with, then reconciles every
 * capability-bound field (mode, duration, resolution, ratio) against that model.
 * A shot saved against a since-removed channel still opens on a usable model.
 */
export function buildForm(shot: Shot, channels: Channel[], cfg: StudioDefaults): FormState {
  const channel = channels.find((c) => c.id === shot.channelId) || channels.find((c) => c.id === cfg.defaultChannelId) || channels[0] || null;
  let model = channel?.models.find((m) => m.key === shot.modelKey) || null;
  if (!model && channel) {
    const preferred = channel.models.find((m) => m.key === cfg.defaultVideoModel || m.id === cfg.defaultVideoModel);
    const desiredMode = shot.mode || 'omniref';
    model = (preferred && preferred.modes.includes(desiredMode) ? preferred : null)
      || channel.models.find((m) => m.modes.includes(desiredMode))
      || preferred || channel.models[0] || null;
  }
  let mode = MODES.includes(shot.mode) ? shot.mode : (model?.modes[0] || 'text');
  if (model && !model.modes.includes(mode)) mode = model.modes[0] || 'text';
  let duration = shot.duration;
  if (model) duration = clampDuration(duration, model, cfg.defaultDuration);
  let resolution = shot.resolution;
  if (model && !model.resolutions.includes(resolution)) resolution = model.resolutions.includes(cfg.defaultResolution) ? cfg.defaultResolution : model.resolutions[0];
  let ratio = shot.ratio;
  if (model && !model.ratios.includes(ratio)) ratio = model.ratios.includes(cfg.defaultRatio) ? cfg.defaultRatio : model.ratios[0];
  if (mode === 'first_last' && model?.ratios.includes('自适应')) ratio = '自适应';
  return {
    title: shot.title || '未命名片段',
    channelId: channel?.id || null,
    modelKey: model?.key || '',
    mode, ratio, duration: duration || 5, resolution: resolution || '720P',
    prompt: shot.prompt || '',
    negativePrompt: shot.negativePrompt || '',
    voice: '',
    references: shot.references || [],
    firstRef: shot.firstRef,
    lastRef: shot.lastRef
  };
}

/**
 * Re-clamps an existing form onto a newly selected channel/model. `defaults`
 * accepts both spellings the call sites use (`duration` from the shot,
 * `defaultDuration` from config) so a stored value always beats the constant.
 */
export function constrainToModel(
  prev: FormState,
  channel: Channel | null,
  model: VideoModel | null,
  defaults?: { resolution?: string; ratio?: string; duration?: number; defaultResolution?: string; defaultRatio?: string; defaultDuration?: number }
): FormState {
  if (!channel || !model) return { ...prev, channelId: channel?.id || null, modelKey: model?.key || '' };
  const mode = model.modes.includes(prev.mode) ? prev.mode : (model.modes[0] || 'text');
  const fallbackDuration = defaults?.duration ?? defaults?.defaultDuration ?? 5;
  const fallbackResolution = defaults?.resolution || defaults?.defaultResolution || '1080P';
  const fallbackRatio = defaults?.ratio || defaults?.defaultRatio || '9:16';
  const duration = clampDuration(prev.duration, model, fallbackDuration);
  const resolution = model.resolutions.includes(prev.resolution) ? prev.resolution : (model.resolutions.includes(fallbackResolution) ? fallbackResolution : model.resolutions[0]);
  let ratio = model.ratios.includes(prev.ratio) ? prev.ratio : (model.ratios.includes(fallbackRatio) ? fallbackRatio : model.ratios[0]);
  if (mode === 'first_last' && model.ratios.includes('自适应')) ratio = '自适应';
  return { ...prev, channelId: channel.id, modelKey: model.key, mode, duration, resolution, ratio };
}

/** The PATCH body for a shot. Empty titles are rejected by the API, so autosave keeps a placeholder. */
export function shotPatchFromForm(f: FormState) {
  return {
    title: f.title.trim().slice(0, 50) || '未命名片段',
    prompt: f.prompt, negativePrompt: f.negativePrompt, mode: f.mode, ratio: f.ratio,
    duration: f.duration, resolution: f.resolution, channelId: f.channelId, modelKey: f.modelKey,
    voice: '',
    // Persist all three buckets regardless of the active mode, so switching modes never wipes saved refs/frames.
    references: f.references,
    firstRef: f.firstRef,
    lastRef: f.lastRef
  };
}

/** Channel/model option lists, resolution support flags and the duration preset row. */
export function settingsOptions(
  channels: Channel[],
  channel: Channel | null,
  model: VideoModel | null,
  defaultChannelId: number | null
) {
  const channelOptions = channels.map((c) => ({
    value: c.id, label: c.name,
    tag: PROVIDER_SHORT[c.provider] || c.provider,
    sublabel: `${c.models.length} 个模型${c.id === defaultChannelId ? ' · 默认渠道' : ''}`
  }));
  const modelOptions = (channel?.models || []).map((m) => ({
    value: m.key, label: m.name,
    sublabel: `${m.resolutions.join(' / ')} · ${DURATION_MIN}–${durationRange(m).max}s`
  }));
  const bounds = durationRange(model);
  const presets = model
    ? Array.from(new Set([...DURATION_PRESETS.filter((d) => d >= bounds.min && d <= bounds.max), bounds.max])).sort((a, b) => a - b)
    : [];
  const resolutionOptions = RESOLUTIONS.map((r) => {
    const supported = Boolean(model?.resolutions.includes(r));
    return { value: r, label: `${r} · ${RES_META[r].name}`, tag: supported ? undefined : '不支持', disabled: !supported, sublabel: RES_META[r].note, hint: '当前模型不支持该分辨率' };
  });
  return { channelOptions, modelOptions, resolutionOptions, durationBounds: bounds, durationPresets: presets };
}
