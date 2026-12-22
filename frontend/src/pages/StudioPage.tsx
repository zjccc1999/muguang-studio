import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AlertCircle, ArrowLeft, ArrowRight, AtSign, AudioLines, Check, ChevronRight, Clock3, Copy,
  Download, FileText, Film, FolderOpen, Image as ImageIcon, Images, Info, Layers3,
  Maximize2, Play, Plus, RefreshCw, RotateCcw, Save, Search, SlidersHorizontal, Sparkles, Trash2,
  UploadCloud, Video, WandSparkles, X
} from 'lucide-react';
import { api, patch, post } from '../api';
import { useApp } from '../context';
import { usePolling } from '../hooks';
import {
  CATEGORY_LABELS, MODE_HINTS, MODE_LABELS, PROVIDER_SHORT
} from '../constants';
import type { Asset, AssetRef, Channel, Episode, Generation, ProjectDetail, PromptTemplate, Shot, VideoModel } from '../types';
import {
  aspectCss, categoryLabel, copyText, creditsToYuan, formatDateTime, isActiveStatus, previewWidth, statusLabel, timeAgo
} from '../utils';
import { AssetThumb, Waveform } from '../components/AssetThumb';
import {
  ConfirmDialog, EmptyState, Modal, ProgressRing, SelectMenu, Spinner
} from '../components/ui';
import { StylePickerModal, applyPresetToPrompt } from '../components/StylePicker';
import { ReferenceLightbox, type LightboxItem } from '../components/ReferenceLightbox';
import { MAX_STUDIO_REFS, RefMedia, assetToRef, mergeRefs, normalizeRef, refOriginalSrc, refThumbSrc } from '../components/studio/refMedia';
import { useAdminDelete } from '../components/useAdminDelete';
import { STYLE_PRESETS, type StylePreset } from '../stylePresets';
import '../styles/studio-refs.css';

const RESOLUTIONS = ['480P', '720P', '1080P', '2K', '4K'];
const RATIOS = ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'];
const MODES = ['omniref', 'first_last', 'text'];
const DURATION_MIN = 4;
const RES_META: Record<string, { name: string; note: string }> = {
  '480P': { name: '流畅试片', note: '低成本快速看效果' },
  '720P': { name: '高清推荐', note: '竖屏短剧日常出片' },
  '1080P': { name: '全高清', note: '正式发布与投流' },
  '2K': { name: '超清', note: '细节与调色空间更充足' },
  '4K': { name: '电影级', note: '大屏与高规格成片' }
};
const PROMPT_CHIPS = ['镜头缓慢推近', '浅景深', '35mm 胶片颗粒', '自然呼吸感', '逆光轮廓', '环境声清晰'];
const DURATION_PRESETS = [4, 5, 10, 15, 20, 30, 45];
const FALLBACK_CFG = { defaultChannelId: null as number | null, defaultVideoModel: 'happywan-standard-r2v', defaultResolution: '1080P', defaultRatio: '9:16', defaultDuration: 5 };

interface FormState {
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
  references: AssetRef[];
  firstRef: AssetRef | null;
  lastRef: AssetRef | null;
}

// 参与预览区/历史/提交按钮渲染的字段指纹：轮询结果指纹相同就跳过 setState，避免整页每 2.5s 重渲染。
function generationListSignature(list: Generation[]): string {
  let sig = '';
  for (const g of list) {
    const logs = g.logs || [];
    const last = logs.length ? logs[logs.length - 1] : null;
    sig += `${g.id}~${g.status}~${g.progress}~${g.stage}~${g.updatedAt}~${g.completedAt || ''}~${g.thumbUrl || ''}~${g.videoUrl || ''}~${g.errorMessage || ''}~${g.elapsedMs ?? ''}~${logs.length}~${last ? `${last.at}:${last.message}` : ''}||`;
  }
  return sig;
}

function buildForm(shot: Shot, channels: Channel[], cfg: typeof FALLBACK_CFG): FormState {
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
    references: ((shot.references || []).map(normalizeRef).filter(Boolean) as AssetRef[]).slice(0, MAX_STUDIO_REFS),
    firstRef: normalizeRef(shot.firstRef),
    lastRef: normalizeRef(shot.lastRef)
  };
}

function constrainToModel(prev: FormState, channel: Channel | null, model: VideoModel | null, defaults?: { resolution?: string; ratio?: string; duration?: number; defaultResolution?: string; defaultRatio?: string; defaultDuration?: number }): FormState {
  if (!channel || !model) return { ...prev, channelId: channel?.id || null, modelKey: model?.key || '' };
  let mode = model.modes.includes(prev.mode) ? prev.mode : (model.modes[0] || 'text');
  const fallbackDuration = defaults?.duration ?? defaults?.defaultDuration ?? 5;
  const fallbackResolution = defaults?.resolution || defaults?.defaultResolution || '1080P';
  const fallbackRatio = defaults?.ratio || defaults?.defaultRatio || '9:16';
  const duration = clampDuration(prev.duration, model, fallbackDuration);
  const resolution = model.resolutions.includes(prev.resolution) ? prev.resolution : (model.resolutions.includes(fallbackResolution) ? fallbackResolution : model.resolutions[0]);
  let ratio = model.ratios.includes(prev.ratio) ? prev.ratio : (model.ratios.includes(fallbackRatio) ? fallbackRatio : model.ratios[0]);
  if (mode === 'first_last' && model.ratios.includes('自适应')) ratio = '自适应';
  return { ...prev, channelId: channel.id, modelKey: model.key, mode, duration, resolution, ratio };
}

// 时长从 4 秒连续到模型 durations 的最大值；模型未配置有效时长（或最大值小于 4）时回退到 4–60 秒。
function durationRange(model: VideoModel | null): { min: number; max: number } {
  const values = (model?.durations || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!values.length) return { min: DURATION_MIN, max: 60 };
  const max = Math.floor(Math.max(...values));
  return { min: DURATION_MIN, max: max >= DURATION_MIN ? max : 60 };
}

function clampDuration(value: number, model: VideoModel | null, fallback = 5): number {
  const { min, max } = durationRange(model);
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return Math.min(max, Math.max(min, Math.round(fallback)));
  return Math.min(max, Math.max(min, n));
}

function shotPatchFromForm(f: FormState) {
  return {
    // Empty titles are rejected by the API; keep autosave alive while the field is being cleared.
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

const MODE_ICONS: Record<string, any> = { omniref: Layers3, first_last: Images, text: FileText };

const PickerItemCard = memo(function PickerItemCard({ asset, selected, onToggle }: { asset: Asset; selected: boolean; onToggle: (asset: Asset) => void }) {
  return (
    <button type="button" className={`picker-item ${selected ? 'is-selected' : ''}`} aria-pressed={selected} onClick={() => onToggle(asset)}>
      <AssetThumb asset={asset} showType={false}/>
      <span className="picker-check">{selected && <Check size={14}/>}</span>
      <div className="picker-item-info"><strong>{asset.name}</strong><span>{categoryLabel(asset.category)} · {asset.type === 'image' ? '图片' : asset.type === 'video' ? '视频' : '音频'}</span></div>
    </button>
  );
});

export default function StudioPage() {
  const { id, episodeId: episodeParam } = useParams();
  const projectId = Number(id);
  const routeEpisodeId = Number(episodeParam) || 0;
  const navigate = useNavigate();
  const { user, config, notify, refreshUser } = useApp();
  const isAdmin = user?.role === 'admin';
  const cfg = useMemo(() => ({
    defaultChannelId: config?.defaultChannelId ?? FALLBACK_CFG.defaultChannelId,
    defaultVideoModel: config?.defaultVideoModel || FALLBACK_CFG.defaultVideoModel,
    defaultResolution: config?.defaultResolution || FALLBACK_CFG.defaultResolution,
    defaultRatio: config?.defaultRatio || FALLBACK_CFG.defaultRatio,
    defaultDuration: config?.defaultDuration || FALLBACK_CFG.defaultDuration
  }), [config]);

  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [defaultChannelId, setDefaultChannelId] = useState<number | null>(cfg.defaultChannelId);
  const [activeEpisodeId, setActiveEpisodeId] = useState<number | null>(null);
  const [activeShotId, setActiveShotId] = useState<number | null>(null);
  const [form, setForm] = useState<FormState>({
    title: '', channelId: null, modelKey: '', mode: 'omniref', ratio: '9:16', duration: 5, resolution: '720P',
    prompt: '', negativePrompt: '', voice: '', references: [], firstRef: null, lastRef: null
  });
  const [durationText, setDurationText] = useState('5');
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [generations, setGenerations] = useState<Generation[]>([]);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [gensLoading, setGensLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [duplicatingId, setDuplicatingId] = useState<number | null>(null);
  const [saveState, setSaveState] = useState<'saved' | 'dirty' | 'saving' | 'error'>('saved');
  const [promptError, setPromptError] = useState(false);
  const [showNegative, setShowNegative] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionStart, setMentionStart] = useState(0);
  const [stylePickerOpen, setStylePickerOpen] = useState(false);
  const [appliedStyleId, setAppliedStyleId] = useState<string | null>(null);
  const [refreshingGens, setRefreshingGens] = useState(false);
  const [lightbox, setLightbox] = useState<{ kind: 'refs' | 'frames'; index: number } | null>(null);

  const [picker, setPicker] = useState<{ open: boolean; target: 'refs' | 'first' | 'last'; selected: number[]; category: string; folder: string; assets: Asset[]; loading: boolean }>({ open: false, target: 'refs', selected: [], category: 'all', folder: 'all', assets: [], loading: false });
  const pickerSelectedSet = useMemo(() => new Set(picker.selected), [picker.selected]);
  const [pickerProjects, setPickerProjects] = useState<{ id: number; title: string }[]>([]);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [templateSearch, setTemplateSearch] = useState('');
  const [templateCategory, setTemplateCategory] = useState('全部');
  const [addingShot, setAddingShot] = useState(false);
  const [uploadingRef, setUploadingRef] = useState(false);

  const dirtyRef = useRef(false);
  const saveBusyRef = useRef(false);
  const generationBusyRef = useRef(false);
  const duplicateBusyRef = useRef(false);
  const addShotBusyRef = useRef(false);
  const saveFlightsRef = useRef(new Map<number, Promise<void>>());
  const draftVersionsRef = useRef<Record<number, number>>({});
  const formRef = useRef(form);
  formRef.current = form;
  const activeShotIdRef = useRef<number | null>(null);
  const activeEpisodeIdRef = useRef<number | null>(null);
  const shotDraftsRef = useRef<Record<number, any>>({});
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetRef = useRef<'refs' | 'first' | 'last'>('refs');
  const gensRefreshBusyRef = useRef(false);
  const lastGenerationSigRef = useRef('');
  const completionRefreshedRef = useRef(true);
  const pendingGensRef = useRef(new Map<string, Generation>());
  const pickerReqRef = useRef(0);

  // Admin-only deletions share the app-wide contract: hidden for creators, role re-checked on confirm, synchronous busy guard.
  const shotDeletion = useAdminDelete<Shot>({
    path: (shot) => `/shots/${shot.id}`,
    successMessage: () => '片段已删除',
    onDeleted: async (shot) => {
      delete shotDraftsRef.current[shot.id];
      const d = await api<ProjectDetail>(`/projects/${projectId}`);
      // If the shot being edited survived, stay on it instead of jumping to the first shot of the episode.
      const activeStillExists = d.episodes.some((e) => e.shots.some((s) => s.id === activeShotIdRef.current));
      const firstRemaining = d.episodes.find((e) => e.id === shot.episodeId)?.shots[0];
      applyLoadedDetail(d, channels, activeStillExists ? activeShotIdRef.current ?? undefined : firstRemaining?.id, shot.episodeId);
    },
  });

  useEffect(() => { activeShotIdRef.current = activeShotId; }, [activeShotId]);
  useEffect(() => { activeEpisodeIdRef.current = activeEpisodeId; }, [activeEpisodeId]);
  useEffect(() => { setLightbox(null); }, [activeShotId]);
  useEffect(() => { setMentionQuery(null); }, [form.mode, activeShotId]);
  useEffect(() => {
    setLightbox((prev) => (prev && ((prev.kind === 'refs' && form.mode !== 'omniref') || (prev.kind === 'frames' && form.mode !== 'first_last')) ? null : prev));
  }, [form.mode]);

  const activeEpisode = detail?.episodes.find((e) => e.id === activeEpisodeId) || detail?.episodes[0] || null;
  const activeShot = useMemo(() => {
    if (!activeEpisode) return null;
    return activeEpisode.shots.find((s) => s.id === activeShotId) || activeEpisode.shots[0] || null;
  }, [activeEpisode, activeShotId]);
  const channel = channels.find((c) => c.id === form.channelId) || null;
  const model = channel?.models.find((m) => m.key === form.modelKey) || channel?.models[0] || null;
  const preview = generations.find((g) => g.id === previewId) || generations[0] || null;
  const anyActive = generations.some((g) => isActiveStatus(g.status));
  // Once a shot has been submitted at least once, the primary action becomes "重新生成" (branches a new shot).
  const hasGeneratedBefore = Boolean(activeShot && (generations.length > 0 || activeShot.status !== 'draft'));

  // 资产选择器派生数据缓存：点选/轮询引起的重渲染不再反复扫描 100+ 素材 × 文件夹。
  const pickerFolderAssets = useMemo(() => {
    const folder = picker.folder;
    if (folder === 'all') return picker.assets;
    if (folder === 'general') return picker.assets.filter((a) => !a.projectId);
    const pid = Number(folder.replace('project:', ''));
    return picker.assets.filter((a) => a.projectId === pid);
  }, [picker.assets, picker.folder]);
  const pickerAssets = useMemo(
    () => picker.category === 'all' ? pickerFolderAssets : pickerFolderAssets.filter((a) => a.category === picker.category),
    [pickerFolderAssets, picker.category]
  );
  const pickerProjectCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const a of picker.assets) if (a.projectId) counts.set(a.projectId, (counts.get(a.projectId) || 0) + 1);
    return counts;
  }, [picker.assets]);
  const pickerGeneralCount = useMemo(() => picker.assets.filter((a) => !a.projectId).length, [picker.assets]);

  // 镜头切换、模型切换或外部（预设/载入参数）改动时长时，同步输入框文本；用户正在输入的同值文本保持原样。
  const durationSyncKey = `${activeShotId ?? 0}|${model?.key ?? ''}`;
  useEffect(() => {
    setDurationText((text) => {
      const trimmed = text.trim();
      const parsed = Number(trimmed);
      if (trimmed !== '' && Number.isInteger(parsed) && parsed === form.duration) return text;
      return String(form.duration);
    });
  }, [durationSyncKey, form.duration]);

  function applyLoadedDetail(d: ProjectDetail, chs: Channel[], preferredShotId?: number, preferredEpisodeId?: number, cfgOverride: typeof FALLBACK_CFG = cfg) {
    setDetail(d);
    let ep: Episode | undefined;
    if (preferredShotId) {
      ep = d.episodes.find((e) => e.shots.some((s) => s.id === preferredShotId));
    }
    if (!ep && preferredEpisodeId) ep = d.episodes.find((e) => e.id === preferredEpisodeId);
    if (!ep) {
      ep = d.episodes.find((e) => e.shots.some((s) => s.status === 'generating'))
        || d.episodes.find((e) => e.shots.length > 0)
        || d.episodes[0];
    }
    if (!ep) {
      setActiveEpisodeId(null);
      setActiveShotId(null);
      activeShotIdRef.current = null;
      activeEpisodeIdRef.current = null;
      return;
    }
    setActiveEpisodeId(ep.id);
    activeEpisodeIdRef.current = ep.id;
    const shot = (preferredShotId ? ep.shots.find((s) => s.id === preferredShotId) : null) || ep.shots[0];
    if (!shot) {
      setActiveShotId(null);
      activeShotIdRef.current = null;
      return;
    }
    const draft = shotDraftsRef.current[shot.id];
    const merged = { ...shot, ...(draft || {}) };
    setActiveShotId(shot.id);
    activeShotIdRef.current = shot.id;
    setForm(buildForm(merged, chs, cfgOverride));
    // An in-memory draft is an unsaved manual edit; keep it dirty until the user saves it explicitly.
    dirtyRef.current = Boolean(draft);
    setSaveState(draft ? 'dirty' : 'saved');
    setPromptError(false);
    setLightbox(null);
    setAppliedStyleId(null);
  }

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setNotFound(false);
    Promise.all([
      api<ProjectDetail>(`/projects/${projectId}`),
      api<{ channels: Channel[]; defaultChannelId: number | null }>('/channels')
    ]).then(([d, ch]) => {
      if (!alive) return;
      const videoChannels = ch.channels.map((c) => ({ ...c, models: c.models.filter((m) => (m.kind || 'video') === 'video') })).filter((c) => c.models.length > 0);
      setChannels(videoChannels);
      setDefaultChannelId(ch.defaultChannelId);
      // The /channels response is the server's current default channel; prefer it over a possibly stale config snapshot.
      applyLoadedDetail(d, videoChannels, undefined, routeEpisodeId || undefined, { ...cfg, defaultChannelId: ch.defaultChannelId ?? cfg.defaultChannelId });
    }).catch((e) => {
      if (!alive) return;
      if (e.status === 404) setNotFound(true); else notify(e.message, 'error');
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [projectId, routeEpisodeId]);

  const refreshDetail = useCallback(async () => {
    try {
      const d = await api<ProjectDetail>(`/projects/${projectId}`);
      setDetail(d);
    } catch {}
  }, [projectId]);

  // 合并「刚提交、尚未出现在列表响应里」的本地任务；只有指纹变化才真正 setGenerations。始终返回当前有效列表。
  const applyGenerations = useCallback((next: Generation[], force = false): Generation[] => {
    const fetched = next || [];
    const seen = new Set(fetched.map((g) => g.id));
    const pending = pendingGensRef.current;
    for (const id of Array.from(pending.keys())) if (seen.has(id)) pending.delete(id);
    const extra = Array.from(pending.values()).filter((g) => !seen.has(g.id));
    const merged = extra.length ? [...extra, ...fetched] : fetched;
    const sig = generationListSignature(merged);
    if (force || sig !== lastGenerationSigRef.current) {
      lastGenerationSigRef.current = sig;
      setGenerations(merged);
    }
    return merged;
  }, []);

  // load generations on shot change
  useEffect(() => {
    if (!activeShotId) return;
    let alive = true;
    setGenerations([]);
    // Keep only pending generations that belong to the shot being loaded; drop entries from previously viewed shots.
    for (const [id, gen] of pendingGensRef.current) if (gen.shotId !== activeShotId) pendingGensRef.current.delete(id);
    lastGenerationSigRef.current = '';
    completionRefreshedRef.current = true;
    setPreviewId(null);
    setGensLoading(true);
    api<{ generations: Generation[] }>(`/shots/${activeShotId}/generations`).then((res) => {
      if (!alive) return;
      const list = applyGenerations(res.generations, true);
      completionRefreshedRef.current = !list.some((g) => isActiveStatus(g.status));
      setPreviewId(list[0]?.id || null);
    }).catch(() => {}).finally(() => { if (alive) setGensLoading(false); });
    return () => { alive = false; };
  }, [activeShotId]);

  // poll while active — 指纹没变就跳过 setState；从「生成中」落到终态时只刷新一次详情与算力。
  usePolling(async (signal) => {
    const shotId = activeShotIdRef.current;
    if (!shotId) return;
    const res = await api<{ generations: Generation[] }>(`/shots/${shotId}/generations`, { signal });
    if (signal.aborted || activeShotIdRef.current !== shotId) return;
    const list = applyGenerations(res.generations);
    const hasActive = list.some((g) => isActiveStatus(g.status));
    if (hasActive) completionRefreshedRef.current = false;
    else if (!completionRefreshedRef.current) {
      completionRefreshedRef.current = true;
      refreshDetail();
      refreshUser();
    }
  }, activeShotId && anyActive ? 2500 : null, [activeShotId]);

  // 手动刷新：只重新读取生成状态，不打断正在跑的任务。
  const refreshGenerations = useCallback(async () => {
    const shotId = activeShotIdRef.current;
    if (!shotId || gensRefreshBusyRef.current) return;
    gensRefreshBusyRef.current = true;
    setRefreshingGens(true);
    try {
      const res = await api<{ generations: Generation[] }>(`/shots/${shotId}/generations`);
      if (activeShotIdRef.current !== shotId) return;
      const list = applyGenerations(res.generations || []);
      setPreviewId((prev) => list.some((g) => g.id === prev) ? prev : (list[0]?.id || null));
      const hasActive = list.some((g) => isActiveStatus(g.status));
      completionRefreshedRef.current = hasActive;
      if (!hasActive) { refreshDetail(); refreshUser(); }
    } catch (e: any) {
      notify(e?.message || '刷新失败，请稍后重试', 'error');
    } finally {
      gensRefreshBusyRef.current = false;
      setRefreshingGens(false);
    }
  }, [applyGenerations, notify, refreshDetail, refreshUser]);

  function saveShotDraft(shotId: number, snapshot: any, version: number): Promise<void> {
    const previous = saveFlightsRef.current.get(shotId) || Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      try {
        const res = await patch<{ shot: Shot }>(`/shots/${shotId}`, snapshot);
        setDetail((prev) => prev ? {
          ...prev,
          episodes: prev.episodes.map((ep) => ({ ...ep, shots: ep.shots.map((s) => s.id === shotId ? { ...s, ...res.shot, generationCount: s.generationCount, latestThumb: s.latestThumb } : s) }))
        } : prev);
        if ((draftVersionsRef.current[shotId] || 0) === version) {
          delete shotDraftsRef.current[shotId];
          if (activeShotIdRef.current === shotId) { dirtyRef.current = false; setSaveState('saved'); }
        } else if (activeShotIdRef.current === shotId) {
          // The user kept editing while the request was in flight; the newer text is still unsaved.
          setSaveState('dirty');
        }
      } catch (error) {
        if (activeShotIdRef.current === shotId) setSaveState('error');
        throw error;
      }
    });
    saveFlightsRef.current.set(shotId, pending);
    const clear = () => { if (saveFlightsRef.current.get(shotId) === pending) saveFlightsRef.current.delete(shotId); };
    pending.then(clear, clear);
    return pending;
  }

  const updateForm = useCallback((patchFields: Partial<FormState>) => {
    const shotId = activeShotIdRef.current;
    if (shotId) draftVersionsRef.current[shotId] = (draftVersionsRef.current[shotId] || 0) + 1;
    setForm((prev) => {
      const next = { ...prev, ...patchFields };
      if (activeShotIdRef.current) shotDraftsRef.current[activeShotIdRef.current] = shotPatchFromForm(next);
      return next;
    });
    dirtyRef.current = true;
    setSaveState((prev) => prev === 'saving' ? prev : 'dirty');
  }, []);

  // Manual-save mode never persists implicitly. Warn before closing/reloading or following a link with unsaved edits.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const onClickCapture = (event: MouseEvent) => {
      if (!dirtyRef.current || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target as Element | null;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = anchor.getAttribute('href') || '';
      if (!href || href.startsWith('#') || anchor.target === '_blank') return;
      if (!window.confirm('当前片段有未保存的修改，确定离开吗？未保存的修改将丢失。')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClickCapture, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClickCapture, true);
    };
  }, []);

  const copyPromptToClipboard = useCallback(async (text: string) => {
    try { await copyText(text); notify('画面描述已复制'); }
    catch { notify('复制失败，请检查浏览器权限', 'error'); }
  }, [notify]);
  const loadGenerationSettings = useCallback((gen: Generation) => {
    const ch = channels.find((c) => c.id === gen.channelId);
    const m = ch?.models.find((x) => x.key === gen.modelKey);
    if (ch && m) {
      const next = constrainToModel({
        ...formRef.current, prompt: gen.prompt, negativePrompt: gen.negativePrompt, channelId: ch.id, modelKey: m.key,
        mode: gen.mode, duration: gen.duration, resolution: gen.resolution, ratio: gen.ratio, voice: ''
      }, ch, m, cfg);
      updateForm(next);
      setAppliedStyleId(null);
      setMentionQuery(null);
      notify('已载入该版本的参数与提示词');
    } else notify('原渠道或模型已不可用，无法载入该版本参数', 'info');
  }, [channels, cfg, notify, updateForm]);

  // Explicit save only: writes the active shot snapshot to the backend when the user clicks 保存提示词 or presses Ctrl+S.
  async function saveCurrentShot(overrideSnapshot?: any): Promise<boolean> {
    const shotId = activeShotIdRef.current;
    if (!shotId) return true;
    if (saveBusyRef.current) {
      if (!overrideSnapshot) return true;
      try { await saveFlightsRef.current.get(shotId); } catch { return false; }
    }
    try {
      if (overrideSnapshot || dirtyRef.current || shotDraftsRef.current[shotId]) {
        const snapshot = overrideSnapshot || shotDraftsRef.current[shotId] || shotPatchFromForm(formRef.current);
        const version = draftVersionsRef.current[shotId] || 0;
        saveBusyRef.current = true;
        setSaveState('saving');
        await saveShotDraft(shotId, snapshot, version);
      } else {
        await saveFlightsRef.current.get(shotId);
      }
      return true;
    } catch (error: any) { notify(error.message || '片段保存失败，请重试', 'error'); return false; }
    finally { saveBusyRef.current = false; }
  }

  function chooseShot(shot: Shot, episodeId = shot.episodeId, fromList?: Channel[]) {
    if (shot.id === activeShotIdRef.current) return;
    const draft = shotDraftsRef.current[shot.id];
    const merged = { ...shot, ...(draft || {}) };
    setActiveEpisodeId(episodeId);
    setActiveShotId(shot.id);
    activeShotIdRef.current = shot.id;
    activeEpisodeIdRef.current = episodeId;
    const next = buildForm(merged, fromList || channels, cfg);
    setForm(next);
    // Unsaved edits stay as an in-memory draft when switching back to this shot; nothing is written until manual save.
    dirtyRef.current = Boolean(draft);
    setSaveState(draft ? 'dirty' : 'saved');
    setPromptError(false);
    setAppliedStyleId(null);
  }

  function handleChannelChange(channelId: number) {
    const ch = channels.find((c) => c.id === channelId);
    if (!ch) return;
    const m = ch.models.find((x) => x.key === form.modelKey && x.modes.includes(form.mode))
      || ch.models.find((x) => (x.key === cfg.defaultVideoModel || x.id === cfg.defaultVideoModel) && x.modes.includes(form.mode))
      || ch.models.find((x) => x.modes.includes(form.mode))
      || ch.models.find((x) => x.key === cfg.defaultVideoModel || x.id === cfg.defaultVideoModel)
      || ch.models[0];
    updateForm(constrainToModel({ ...form, channelId: ch.id, modelKey: m?.key || '' }, ch, m || null, cfg));
  }
  function handleModelChange(modelKey: string) {
    if (!channel) return;
    const m = channel.models.find((x) => x.key === modelKey) || channel.models[0];
    updateForm(constrainToModel({ ...form, modelKey: m?.key || '' }, channel, m || null, cfg));
  }
  function handleModeChange(mode: string) {
    if (!model || !model.modes.includes(mode)) return;
    let ratio = form.ratio;
    if (mode === 'first_last' && model.ratios.includes('自适应')) ratio = '自适应';
    if (mode === 'omniref' && ratio === '自适应' && !model.ratios.includes('自适应')) ratio = model.ratios[0];
    updateForm({ mode, ratio });
  }
  function handleDurationInput(raw: string) {
    setDurationText(raw);
    if (!model) return;
    const trimmed = raw.trim();
    const parsed = Number(trimmed);
    const { min, max } = durationRange(model);
    if (trimmed !== '' && Number.isInteger(parsed) && parsed >= min && parsed <= max && parsed !== form.duration) {
      updateForm({ duration: parsed });
    }
  }
  function commitDuration(raw: string) {
    if (!model) { setDurationText(String(form.duration)); return; }
    const trimmed = raw.trim();
    const parsed = Number(trimmed);
    const next = trimmed === '' || !Number.isFinite(parsed)
      ? clampDuration(form.duration, model, form.duration)
      : clampDuration(parsed, model, form.duration);
    setDurationText(String(next));
    if (next !== form.duration) updateForm({ duration: next });
  }
  function pickDuration(value: number) {
    if (!model) return;
    const next = clampDuration(value, model, form.duration);
    setDurationText(String(next));
    if (next !== form.duration) updateForm({ duration: next });
  }

  const submitRefs = (): AssetRef[] => {
    if (form.mode === 'text') return [];
    if (form.mode === 'first_last') {
      const refs: AssetRef[] = [];
      if (form.firstRef) refs.push({ ...form.firstRef, slot: 'first' });
      if (form.lastRef) refs.push({ ...form.lastRef, slot: 'last' });
      return refs;
    }
    return form.references;
  };

  async function handleGenerate() {
    if (generationBusyRef.current || submitting) return;
    const shotId = activeShotIdRef.current;
    if (!shotId || !activeShot) return;
    if (!channel || !model) { notify('暂无可用 API 渠道，请先到管理后台配置并启用渠道', 'error'); return; }
    if (form.prompt.trim().length < 2) {
      setPromptError(true);
      notify('请先写下画面描述，再开始生成', 'error');
      promptRef.current?.focus();
      return;
    }
    if (form.prompt.trim().length > 8000) { notify('画面描述不能超过 8000 个字符', 'error'); return; }
    if (form.mode === 'omniref' && form.references.length === 0) { notify('全能参考模式至少需要选择一个参考素材', 'error'); return; }
    if (form.mode === 'first_last' && !form.firstRef) { notify('首尾帧模式需要先设置一张首帧图片', 'error'); return; }
    // 以输入框当前文本为准，避免失焦提交与点击生成的时序差导致提交未 clamp 的值。
    const submitDuration = clampDuration(
      durationText.trim() === '' ? Number.NaN : Number(durationText.trim()),
      model, form.duration
    );
    // Ctrl+Enter skips the input's blur-commit; normalize the field and saved value to what is actually submitted.
    if (submitDuration !== form.duration) updateForm({ duration: submitDuration });
    if (durationText !== String(submitDuration)) setDurationText(String(submitDuration));
    setPromptError(false);
    generationBusyRef.current = true;
    setSubmitting(true);
    try {
      const regenerate = hasGeneratedBefore;
      const snapshot = shotPatchFromForm({ ...form, duration: submitDuration });
      let targetShotId = shotId;
      let targetCode = '';
      if (regenerate) {
        // 重新生成：用当前（已保存或手动修改）的提示词与参数新建一个片段，原片段及其成片保持不变。
        const episodeId = activeShot.episodeId;
        const created = await post<{ shot: Shot }>(`/episodes/${episodeId}/shots`, { title: snapshot.title || '新片段' });
        targetShotId = created.shot.id;
        const savedRes = await patch<{ shot: Shot }>(`/shots/${targetShotId}`, snapshot);
        targetCode = savedRes.shot.code;
        // 修改已写入新片段；清除旧片段的未保存草稿，旧片段保留原先保存的版本。
        delete shotDraftsRef.current[shotId];
        delete draftVersionsRef.current[shotId];
        const fresh = await api<ProjectDetail>(`/projects/${projectId}`);
        setDetail(fresh);
        chooseShot(savedRes.shot, episodeId, channels);
      } else {
        // 首次「生成视频」：先自动保存当前片段，再提交生成。
        const saved = await saveCurrentShot(snapshot);
        if (!saved) return;
      }
      const res = await post<{ generation: Generation }>('/generations', {
        shotId: targetShotId, channelId: channel.id, modelKey: model.key, mode: form.mode,
        prompt: form.prompt.trim(), negativePrompt: form.negativePrompt.trim(),
        duration: submitDuration, resolution: form.resolution, ratio: form.ratio,
        references: submitRefs(), voice: '', options: { generateAudio: true }
      });
      pendingGensRef.current.set(res.generation.id, res.generation);
      // The user may have switched shots while the request was in flight; never prepend into another shot's history.
      if (activeShotIdRef.current === targetShotId) {
        completionRefreshedRef.current = false;
        setGenerations((prev) => {
          const next = [res.generation, ...prev.filter((g) => g.id !== res.generation.id)];
          lastGenerationSigRef.current = generationListSignature(next);
          return next;
        });
        setPreviewId(res.generation.id);
      }
      setDetail((prev) => prev ? {
        ...prev,
        episodes: prev.episodes.map((ep) => ({ ...ep, shots: ep.shots.map((s) => s.id === targetShotId ? { ...s, status: 'generating' } : s) }))
      } : prev);
      notify(regenerate
        ? `已新建片段 ${targetCode} 并提交到「${channel.name}」，生成过程会实时同步`
        : (channel.provider === 'demo' ? '演示渲染已开始，几秒后即可在右侧预览' : `已提交到「${channel.name}」，生成过程会实时同步`));
      refreshUser();
    } catch (e: any) {
      notify(e.message || '提交失败', 'error');
      if (e.status === 402) refreshUser();
    } finally {
      generationBusyRef.current = false;
      setSubmitting(false);
    }
  }

  const submitGenerationRetry = useCallback(async (gen: Generation) => {
    const res = await post<{ generation: Generation }>(`/generations/${gen.id}/retry`);
    if (activeShotIdRef.current === gen.shotId) {
      completionRefreshedRef.current = false;
      pendingGensRef.current.set(res.generation.id, res.generation);
      setGenerations((prev) => {
        const next = [res.generation, ...prev.filter((g) => g.id !== res.generation.id)];
        lastGenerationSigRef.current = generationListSignature(next);
        return next;
      });
      setPreviewId(res.generation.id);
    }
    notify('已按相同参数重新提交任务');
    refreshUser();
    setDetail((prev) => prev ? { ...prev, episodes: prev.episodes.map((ep) => ({ ...ep, shots: ep.shots.map((s) => s.id === gen.shotId ? { ...s, status: 'generating' } : s) })) } : prev);
  }, [notify, refreshUser]);

  const handleRetryGeneration = useCallback(async (gen: Generation) => {
    if (generationBusyRef.current) return;
    generationBusyRef.current = true;
    setSubmitting(true);
    try {
      await submitGenerationRetry(gen);
    } catch (e: any) { notify(e.message, 'error'); if (e.status === 402) refreshUser(); }
    finally { generationBusyRef.current = false; setSubmitting(false); }
  }, [notify, refreshUser, submitGenerationRetry]);

  async function retryFailedShot(shot: Shot) {
    if (generationBusyRef.current) return;
    generationBusyRef.current = true;
    setSubmitting(true);
    try {
      const res = await api<{ generations: Generation[] }>(`/shots/${shot.id}/generations`);
      const failed = res.generations.find((g) => g.status === 'failed');
      if (!failed) { notify('没有找到可再次生成的失败任务，请进入片段检查', 'info'); return; }
      await submitGenerationRetry(failed);
    } catch (error: any) {
      notify(error.message, 'error');
      if (error.status === 402) refreshUser();
    } finally { generationBusyRef.current = false; setSubmitting(false); }
  }

  function appendPrompt(text: string) {
    const next = form.prompt.trim() ? `${form.prompt.replace(/[，。；,\s]+$/, '')}，${text}` : text;
    updateForm({ prompt: next });
    setPromptError(false);
  }

  // ----- reference handling -----
  function addRefs(refs: AssetRef[], target: 'refs' | 'first' | 'last' = 'refs'): { added: number; overflow: number } {
    if (target === 'first') { updateForm({ firstRef: refs[0] || null }); return { added: refs[0] ? 1 : 0, overflow: 0 }; }
    if (target === 'last') { updateForm({ lastRef: refs[0] || null }); return { added: refs[0] ? 1 : 0, overflow: 0 }; }
    const result = mergeRefs(formRef.current.references, refs, MAX_STUDIO_REFS);
    if (result.added > 0) updateForm({ references: result.refs });
    return { added: result.added, overflow: result.overflow };
  }
  function removeRef(target: 'refs' | 'first' | 'last', index: number) {
    if (target === 'first') updateForm({ firstRef: null });
    else if (target === 'last') updateForm({ lastRef: null });
    else updateForm({ references: formRef.current.references.filter((_, i) => i !== index) });
  }
  function triggerUpload(target: 'refs' | 'first' | 'last') {
    uploadTargetRef.current = target;
    if (fileInputRef.current) {
      fileInputRef.current.accept = target === 'refs' ? 'image/*,video/*,audio/*' : 'image/*';
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  }
  async function handleRefFiles(files: FileList | null) {
    if (!files || !files.length || uploadingRef) return;
    const target = uploadTargetRef.current;
    const uploadShotId = activeShotIdRef.current;
    const limit = target === 'refs' ? Math.min(8, MAX_STUDIO_REFS - formRef.current.references.length) : 1;
    if (limit <= 0) { notify(`参考素材最多 ${MAX_STUDIO_REFS} 项，请先移除部分素材`, 'info'); return; }
    const queue = Array.from(files).slice(0, limit);
    if (target === 'refs' && files.length > limit) notify(`一次最多上传 ${limit} 个参考素材，超出的文件已忽略`, 'info');
    setUploadingRef(true);
    const uploaded: AssetRef[] = [];
    try {
      for (const file of queue) {
        try {
          const fd = new FormData();
          fd.append('file', file);
          fd.append('projectId', String(projectId));
          fd.append('category', 'other');
          fd.append('name', file.name.replace(/\.[^.]+$/, '').slice(0, 60));
          const res = await api<{ asset: Asset }>('/assets', { method: 'POST', body: fd });
          uploaded.push(assetToRef(res.asset));
        } catch (e: any) { notify(`「${file.name}」上传失败：${e.message}`, 'error'); }
      }
      if (uploaded.length) {
        // Uploaded assets always land in the library; only attach them if the editor is still on the same shot.
        if (activeShotIdRef.current !== uploadShotId) {
          notify(`已上传 ${uploaded.length} 个素材到资产库，但编辑的片段已切换，未自动加入参考列表`, 'info');
          return;
        }
        const { added, overflow } = addRefs(uploaded, target);
        if (added) notify(`已添加 ${added} 个参考素材`);
        if (overflow) notify(`参考素材最多 ${MAX_STUDIO_REFS} 项，已忽略超出的 ${overflow} 项`, 'info');
      }
    } finally {
      setUploadingRef(false);
    }
  }
  function closePicker() {
    pickerReqRef.current += 1;
    setPicker((p) => ({ ...p, open: false }));
  }
  async function openPicker(target: 'refs' | 'first' | 'last') {
    const req = pickerReqRef.current + 1;
    pickerReqRef.current = req;
    const preselect = target === 'first' ? (form.firstRef?.assetId ? [form.firstRef.assetId] : []) : target === 'last' ? (form.lastRef?.assetId ? [form.lastRef.assetId] : []) : form.references.map((r) => r.assetId).filter(Boolean) as number[];
    const defaultFolder = projectId ? `project:${projectId}` : 'all';
    setPicker({ open: true, target, selected: preselect, category: 'all', folder: defaultFolder, assets: picker.assets, loading: picker.assets.length === 0 });
    try {
      const [assetsRes, projectsRes] = await Promise.all([
        api<{ assets: Asset[] }>('/assets'),
        api<{ projects: { id: number; title: string }[] }>('/projects')
      ]);
      if (req !== pickerReqRef.current) return;
      const filtered = target === 'refs' ? assetsRes.assets : assetsRes.assets.filter((a) => a.type === 'image');
      setPickerProjects(projectsRes.projects || []);
      setPicker((p) => ({ ...p, assets: filtered, folder: p.folder || defaultFolder, loading: false }));
    } catch (e: any) {
      if (req !== pickerReqRef.current) return;
      notify(e.message, 'error');
      setPicker((p) => ({ ...p, loading: false }));
    }
  }
  const togglePick = useCallback((asset: Asset) => {
    setPicker((p) => {
      if (p.target === 'refs') {
        const has = p.selected.includes(asset.id);
        if (has) return { ...p, selected: p.selected.filter((x) => x !== asset.id) };
        if (p.selected.length >= MAX_STUDIO_REFS) return p;
        return { ...p, selected: [...p.selected, asset.id] };
      }
      return { ...p, selected: p.selected.includes(asset.id) ? [] : [asset.id] };
    });
  }, []);
  function confirmPicker() {
    const currentRefs = formRef.current.references;
    const existing = new Map<number, AssetRef>();
    for (const r of currentRefs) if (r.assetId) existing.set(r.assetId, r);
    const refs: AssetRef[] = [];
    for (const aid of picker.selected) {
      const asset = picker.assets.find((a) => a.id === aid);
      const ref = existing.get(aid) || (asset ? assetToRef(asset) : null);
      if (ref) refs.push(ref);
    }
    if (picker.target === 'refs') {
      // Selected assets replace the asset-backed list; local refs without an assetId are preserved after it.
      const localOnly = currentRefs.filter((r) => !r.assetId);
      updateForm({ references: mergeRefs(refs, localOnly, MAX_STUDIO_REFS).refs });
    } else if (picker.target === 'first') updateForm({ firstRef: refs[0] || null });
    else updateForm({ lastRef: refs[0] || null });
    pickerReqRef.current += 1;
    setPicker((p) => ({ ...p, open: false }));
  }
  async function autoMatchAssets() {
    if (form.mode === 'first_last') { notify('首尾帧模式请直接设置首帧与尾帧图片', 'info'); return; }
    try {
      const res = await api<{ assets: Asset[] }>('/assets');
      const prompt = form.prompt;
      const matched = res.assets
        .filter((a) => (a.projectId === projectId || !a.projectId))
        .sort((a, b) => Number(b.projectId === projectId) - Number(a.projectId === projectId))
        .filter((a) => a.type !== 'audio' && a.category !== 'voice' && (prompt.includes(a.name) || a.tags.some((t) => t.length >= 2 && prompt.includes(t))));
      if (!matched.length) {
        notify('没有匹配到素材：在描述里写清「林晚」「雨夜老港口」等资产名称后再试', 'info');
        return;
      }
      const { added, overflow } = addRefs(matched.slice(0, 9).map(assetToRef));
      if (added) notify(`已根据画面描述匹配并添加 ${added} 个资产`);
      else if (overflow) notify(`参考素材已达 ${MAX_STUDIO_REFS} 项上限，请先移除部分素材`, 'info');
      else notify('匹配到的资产都已在参考列表中', 'info');
    } catch (e: any) { notify(e.message, 'error'); }
  }

  // ----- templates -----
  async function openTemplates() {
    setTemplateOpen(true);
    if (!templates.length) {
      try { const res = await api<{ templates: PromptTemplate[] }>('/prompt-templates'); setTemplates(res.templates); } catch (e: any) { notify(e.message, 'error'); }
    }
  }
  function useTemplate(t: PromptTemplate) {
    updateForm({ prompt: t.content });
    setPromptError(false);
    setTemplateOpen(false);
    setAppliedStyleId(null);
    setMentionQuery(null);
    notify(`已应用提示词模板「${t.title}」`);
    post(`/prompt-templates/${t.id}/use`).catch(() => {});
  }

  // ----- shot management (episode create/rename/delete live on the project folder page) -----
  async function addShot() {
    if (!activeEpisodeId || addShotBusyRef.current) return;
    addShotBusyRef.current = true;
    setAddingShot(true);
    try {
      const res = await post<{ shot: Shot }>(`/episodes/${activeEpisodeId}/shots`, { title: '新片段' });
      const d = await api<ProjectDetail>(`/projects/${projectId}`);
      setDetail(d);
      const ep = d.episodes.find((e) => e.id === res.shot.episodeId);
      const shot = ep?.shots.find((s) => s.id === res.shot.id) || res.shot;
      chooseShot(shot, shot.episodeId, channels);
      notify('已添加新片段');
    } catch (e: any) { notify(e.message, 'error'); }
    finally { addShotBusyRef.current = false; setAddingShot(false); }
  }
  async function duplicateShot(shot: Shot) {
    if (duplicateBusyRef.current) return;
    duplicateBusyRef.current = true;
    setDuplicatingId(shot.id);
    try {
      if (dirtyRef.current || shotDraftsRef.current[shot.id]) {
        notify('当前片段有未保存的修改，请先点击「保存提示词」再复制片段', 'info');
        return;
      }
      await saveFlightsRef.current.get(shot.id);
      const res = await post<{ shot: Shot }>(`/shots/${shot.id}/duplicate`);
      const d = await api<ProjectDetail>(`/projects/${projectId}`);
      setDetail(d);
      const ep = d.episodes.find((e) => e.id === res.shot.episodeId);
      const next = ep?.shots.find((s) => s.id === res.shot.id) || res.shot;
      chooseShot(next, next.episodeId, channels);
      notify('片段副本已创建');
    } catch (e: any) { notify(e.message, 'error'); }
      finally { duplicateBusyRef.current = false; setDuplicatingId(null); }
  }
  function openDeleteShot(shot: Shot) {
    shotDeletion.requestDelete(shot);
  }

  function copyEpisodePrompts() {
    if (!activeEpisode) return;
    const text = activeEpisode.shots.map((s) => `【${s.code} · ${s.title}】\n${s.prompt || '（暂无描述）'}`).join('\n\n');
    copyText(text).then(() => notify('已复制本集全部片段提示词')).catch(() => notify('复制失败，请检查浏览器权限', 'error'));
  }

  if (loading) return <div className="page-loading studio-loading"><Spinner size={24}/><span>正在布置片场…</span></div>;
  if (notFound || !detail) {
    return <div className="page-container"><div className="panel"><EmptyState icon={<FolderOpen size={26}/>} title="项目不存在或已被删除" description="回到项目列表，重新选择一个短剧项目。" action={<Link to="/projects" className="btn btn-primary">返回项目列表</Link>}/></div></div>;
  }
  if (!activeEpisode || !activeShot) {
    return (
      <div className="page-container"><div className="panel">
        {activeEpisode
          ? <EmptyState icon={<Film size={26}/>} title="这个分集还没有片段" description="新增分集不再自动创建片段；点击下方按钮添加一个片段即可开始创作。" action={<button type="button" className="btn btn-primary" onClick={addShot} disabled={addingShot}>{addingShot ? <Spinner size={15}/> : <Plus size={15}/>}添加片段</button>}/>
          : <EmptyState icon={<FolderOpen size={26}/>} title="这个项目还没有分集" description="先回到项目文件夹页新增分集，再进入分集按需添加片段。" action={<Link to={`/studio/${projectId}`} className="btn btn-primary">返回项目文件夹</Link>}/>}
      </div></div>
    );
  }

  const cost = (model?.pricePerSecond || 0) * form.duration;
  const creditsCost = Math.ceil(cost * 100);
  const fallbackRatio = detail.project.aspectRatio || '9:16';
  const appliedStyle = STYLE_PRESETS.find((s) => s.id === appliedStyleId) || null;
  const channelOptions = channels.map((c) => ({
    value: c.id, label: c.name, tag: PROVIDER_SHORT[c.provider] || c.provider,
    sublabel: `${c.models.length} 个模型${c.id === defaultChannelId ? ' · 默认渠道' : ''}`
  }));
  const modelOptions = (channel?.models || []).map((m) => ({
    value: m.key, label: m.name, sublabel: `${m.resolutions.join(' / ')} · ${DURATION_MIN}–${durationRange(m).max}s`
  }));
  const durationBounds = durationRange(model);
  const durationPresets = model
    ? Array.from(new Set([...DURATION_PRESETS.filter((d) => d >= durationBounds.min && d <= durationBounds.max), durationBounds.max])).sort((a, b) => a - b)
    : [];
  const resolutionOptions = RESOLUTIONS.map((r) => {
    const supported = Boolean(model?.resolutions.includes(r));
    return { value: r, label: `${r} · ${RES_META[r].name}`, tag: supported ? undefined : '不支持', disabled: !supported, sublabel: RES_META[r].note, hint: '当前模型不支持该分辨率' };
  });
  const pickerCategories = picker.target === 'refs' ? ['all', 'character', 'scene', 'prop', 'voice', 'other'] : ['all', 'character', 'scene', 'prop'];
  const currentProjectTitle = detail.project.title;
  const pickerFolders = [
    ...(projectId ? [{ key: `project:${projectId}`, label: `当前项目 · ${currentProjectTitle}`, count: pickerProjectCounts.get(projectId) || 0 }] : []),
    ...pickerProjects.filter((p) => p.id !== projectId).map((p) => ({ key: `project:${p.id}`, label: p.title, count: pickerProjectCounts.get(p.id) || 0 })),
    { key: 'general', label: '通用素材', count: pickerGeneralCount },
    { key: 'all', label: '全部素材', count: picker.assets.length }
  ];
  const templateCategories = ['全部', ...Array.from(new Set(templates.map((t) => t.category)))];
  const filteredTemplates = templates.filter((t) => (templateCategory === '全部' || t.category === templateCategory) && (!templateSearch.trim() || `${t.title}${t.description}${t.content}`.toLowerCase().includes(templateSearch.trim().toLowerCase())));
  const mentionItems: { token: string; short: string; name: string; kind: string }[] = [];
  if (form.mode === 'omniref') {
    let ci = 0, cv = 0, ca = 0;
    for (const ref of form.references) {
      if (ref.mediaType === 'video') { cv++; mentionItems.push({ token: `@视频${cv}（${ref.name}）`, short: `@视频${cv}`, name: ref.name, kind: 'video' }); }
      else if (ref.mediaType === 'audio') { ca++; mentionItems.push({ token: `@音频${ca}（${ref.name}）`, short: `@音频${ca}`, name: ref.name, kind: 'audio' }); }
      else { ci++; mentionItems.push({ token: `@图${ci}（${ref.name}）`, short: `@图${ci}`, name: ref.name, kind: 'image' }); }
    }
  } else if (form.mode === 'first_last') {
    if (form.firstRef) mentionItems.push({ token: `@首帧（${form.firstRef.name}）`, short: '@首帧', name: form.firstRef.name, kind: 'image' });
    if (form.lastRef) mentionItems.push({ token: `@尾帧（${form.lastRef.name}）`, short: '@尾帧', name: form.lastRef.name, kind: 'image' });
  }
  // 灯箱数据只在打开时按当前模式构建：素材编号与 mentionItems 完全一致；首尾帧只列出已设置的帧。
  const lightboxItems: LightboxItem[] = [];
  if (lightbox?.kind === 'refs' && form.mode === 'omniref') {
    let ci = 0, cv = 0, ca = 0;
    form.references.forEach((ref, i) => {
      let badge: string;
      let mediaLabel: string;
      if (ref.mediaType === 'video') { cv++; badge = `@视频${cv}`; mediaLabel = '参考视频'; }
      else if (ref.mediaType === 'audio') { ca++; badge = `@音频${ca}`; mediaLabel = '参考音频'; }
      else { ci++; badge = `@图${ci}`; mediaLabel = '参考图'; }
      const cat = ref.category && ref.category !== 'other' ? categoryLabel(ref.category) : '';
      lightboxItems.push({
        key: `${ref.assetId || ref.url || ref.filePath || ref.name}-${i}`,
        name: ref.name, mediaType: ref.mediaType, src: refOriginalSrc(ref),
        // 视频/音频不一定有缩略图（后端只给图片回填）：有 thumbPath 才给缩略图与海报，否则交给灯箱的类型占位。
        thumb: ref.mediaType === 'image' ? refThumbSrc(ref) : (ref.mediaType === 'video' && ref.thumbPath ? ref.thumbPath : undefined),
        poster: ref.mediaType === 'video' && ref.thumbPath ? ref.thumbPath : undefined,
        badge, caption: `${cat || '参考素材'} · ${mediaLabel}`
      });
    });
  } else if (lightbox?.kind === 'frames' && form.mode === 'first_last') {
    ([['first', form.firstRef, '首帧'], ['last', form.lastRef, '尾帧']] as const).forEach(([slot, ref, label]) => {
      if (!ref) return;
      lightboxItems.push({
        key: `${slot}-${ref.assetId || ref.url || ref.filePath || ref.name}`,
        name: ref.name, mediaType: ref.mediaType || 'image', src: refOriginalSrc(ref),
        thumb: refThumbSrc(ref), badge: label, caption: `${label} · 参考图`
      });
    });
  }
  const mentionOptions = mentionQuery === null ? [] : mentionItems.filter((it) => {
    const q = mentionQuery.toLowerCase();
    return !q || it.name.toLowerCase().includes(q) || it.short.replace('@', '').toLowerCase().includes(q) || it.token.toLowerCase().includes(q);
  });

  function addMention(item: { token: string; short: string; name: string }) {
    const el = promptRef.current;
    const value = form.prompt;
    const focused = Boolean(el && document.activeElement === el);
    const selStart = focused && el ? (el.selectionStart ?? value.length) : value.length;
    const selEnd = focused && el ? Math.max(selStart, el.selectionEnd ?? selStart) : selStart;
    // Only replace the "@query" span when the caret is still inside the query that opened the suggestion list.
    const querySpanValid = focused && mentionQuery !== null && mentionStart >= 0 && mentionStart <= selStart
      && /^@[^\s@]{0,12}$/.test(value.slice(mentionStart, selStart));
    const start = querySpanValid ? mentionStart : selStart;
    const end = Math.max(start, selEnd);
    const before = value.slice(0, start);
    const after = value.slice(end);
    const needSpace = before && !/[\s，。；：、,.!?！？]$/.test(before) ? ' ' : '';
    const inserted = `${needSpace}${item.token} `;
    const next = before + inserted + after.replace(/^\s+/, '');
    updateForm({ prompt: next });
    setMentionQuery(null);
    setPromptError(false);
    const pos = (before + inserted).length;
    requestAnimationFrame(() => {
      const node = promptRef.current;
      node?.focus();
      node?.setSelectionRange(pos, pos);
    });
  }
  function syncMention(value: string, caret: number) {
    const before = value.slice(0, caret);
    const m = mentionItems.length ? before.match(/@([^\s@]{0,12})$/) : null;
    if (m) {
      setMentionQuery(m[1]);
      setMentionStart(caret - m[0].length);
    } else if (mentionQuery !== null) setMentionQuery(null);
  }
  function handlePromptChange(value: string, caret: number) {
    updateForm({ prompt: value });
    if (promptError && value.trim().length >= 2) setPromptError(false);
    syncMention(value, caret);
  }
  function applyStyle(style: StylePreset | null) {
    updateForm({ prompt: applyPresetToPrompt(form.prompt, appliedStyle, style, '。') });
    setAppliedStyleId(style?.id || null);
    setPromptError(false);
    notify(style ? `已套用「${style.name}」预设风格` : '已清除预设风格', 'info');
  }
  return (
    <div
      className="studio-page"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
          e.preventDefault();
          void saveCurrentShot();
        }
      }}
    >
      <input ref={fileInputRef} type="file" hidden onChange={(e) => { handleRefFiles(e.target.files); e.target.value = ''; }}/>
      <div className="studio-topbar">
        <div className="studio-breadcrumb">
          <button type="button" className="icon-btn soft" onClick={() => { if (dirtyRef.current && !window.confirm('当前片段有未保存的修改，确定离开吗？未保存的修改将丢失。')) return; navigate(`/studio/${projectId}`); }} title="返回分集文件夹" aria-label="返回分集文件夹"><ArrowLeft size={16}/></button>
          <Link to="/studio">视频台</Link><ChevronRight size={14}/><Link to={`/studio/${projectId}`}>{detail.project.title}</Link><ChevronRight size={14}/><span className="current">{activeEpisode.title}</span>
        </div>
        <div className="studio-top-actions">
          <span className={`save-state ${saveState}`}>
            {saveState === 'saving' ? <Spinner size={13}/> : saveState === 'error' ? <AlertCircle size={14}/> : saveState === 'dirty' ? <Clock3 size={14}/> : <Check size={14}/>}
            {saveState === 'saving' ? '正在保存…' : saveState === 'error' ? '保存失败' : saveState === 'dirty' ? '有未保存修改' : '已保存'}
          </span>
          <Link to={`/projects/${projectId}/script`} className="btn btn-soft btn-sm"><Sparkles size={14}/>剧本 · 提示词</Link>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => duplicateShot(activeShot)} disabled={duplicatingId !== null}>{duplicatingId === activeShot.id ? <Spinner size={14}/> : <Copy size={14}/>}复制当前片段</button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={copyEpisodePrompts}><Copy size={14}/>复制本集提示词</button>
        </div>
      </div>

      <div className="studio-grid">
        {/* left list */}
        <aside className="studio-sidebar panel">
          <div className="studio-side-head">
            <div><h3>片段列表</h3><span>{detail.project.title}</span></div>
            <span className="count-badge">{activeEpisode.shots.length} 镜</span>
          </div>
          <div className="episode-picker episode-locked-bar">
            <div className="episode-locked-title">
              <span className="episode-locked-icon"><FolderOpen size={15}/></span>
              <div><strong>{activeEpisode.title}</strong><small>第 {activeEpisode.number} 集 · {activeEpisode.shots.length} 个片段</small></div>
            </div>
          </div>
          <div className="shot-list">
            {activeEpisode.shots.map((shot, index) => (
              <div
                key={shot.id}
                role="button"
                tabIndex={0}
                className={`shot-item ${shot.id === activeShot.id ? 'is-active' : ''} ${shot.status === 'failed' ? 'is-failed' : ''}`}
                onClick={() => chooseShot(shot)}
                onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); chooseShot(shot); } }}
              >
                <div className="shot-item-top">
                  <span className="shot-index">{String(index + 1).padStart(2, '0')}</span>
                  <div className="shot-item-text"><strong>{shot.code}</strong><span>{shot.title}</span></div>
                  <span className={`shot-dot status-${shot.status}`} title={statusLabel(shot.status)}/>
                </div>
                <div className="shot-item-meta">
                  <span>{MODE_LABELS[shot.mode] || shot.mode}</span><i/>
                  <span>{shot.duration}s · {shot.resolution}</span>
                  <div className="shot-hover-actions">
                    <button type="button" title="复制片段" aria-label={`复制片段 ${shot.title}`} disabled={duplicatingId !== null} onClick={(e) => { e.stopPropagation(); duplicateShot(shot); }}>{duplicatingId === shot.id ? <Spinner size={12}/> : <Copy size={12}/>}</button>
                    {isAdmin && <button type="button" className="danger" title="删除片段（仅管理员）" aria-label={`删除片段 ${shot.title}（仅管理员）`} onClick={(e) => { e.stopPropagation(); openDeleteShot(shot); }}><Trash2 size={12}/></button>}
                  </div>
                </div>
                {shot.status === 'failed' && <div className="shot-failed-actions"><span><AlertCircle size={12}/>失败 · 点击按原参数重试</span><button type="button" className="btn btn-soft btn-xs" disabled={submitting} onClick={(e) => { e.stopPropagation(); retryFailedShot(shot); }}>{submitting ? <Spinner size={12}/> : <RotateCcw size={12}/>}重试</button></div>}
              </div>
            ))}
          </div>
          <button type="button" className="add-shot-btn" onClick={addShot} disabled={addingShot} aria-label="添加片段">{addingShot ? <Spinner size={16}/> : <Plus size={16}/>}添加片段</button>
          <div className="studio-side-foot"><Info size={13}/><span>修改后请点击「保存提示词」手动保存</span></div>
        </aside>

        {/* center editor */}
        <section className="studio-editor">
          {channels.length === 0 && (
            <div className="studio-notice warning"><AlertCircle size={17}/><div><strong>还没有可用的 API 渠道</strong><span>请先让管理员在「管理后台 → API 渠道」添加并启用渠道，再回来生成视频。</span></div></div>
          )}
          <div className="studio-card settings-card">
            <div className="studio-card-head">
              <div className="card-title"><span className="card-icon"><SlidersHorizontal size={16}/></span><div><h3>生成设置</h3><p>选择 API 渠道与模型，参数会随模型能力自动适配</p></div></div>
              {channel && model && <span className="model-cap-chip">{DURATION_MIN}–{durationBounds.max}s · {model.resolutions.join(' / ')}</span>}
            </div>
            <div className="settings-grid">
              <div className="setting-field span-channel">
                <label>API渠道 <em>*</em></label>
                <SelectMenu value={form.channelId} onChange={handleChannelChange} options={channelOptions} placeholder="选择 API 渠道" ariaLabel="API 渠道" disabled={!channels.length}/>
              </div>
              <div className="setting-field span-model">
                <label>模型 <em>*</em></label>
                <SelectMenu value={form.modelKey} onChange={handleModelChange} options={modelOptions} placeholder="选择模型" ariaLabel="模型" disabled={!channel}/>
              </div>
              <div className="setting-field">
                <label htmlFor="video-duration">视频时长{model && <small className="duration-range">{DURATION_MIN}–{durationBounds.max} 秒</small>}</label>
                <div className="duration-control">
                  <input
                    id="video-duration"
                    type="number"
                    className="input duration-input"
                    aria-label="视频时长"
                    min={durationBounds.min}
                    max={durationBounds.max}
                    step={1}
                    inputMode="numeric"
                    list="video-duration-list"
                    value={durationText}
                    disabled={!model}
                    onChange={(e) => handleDurationInput(e.target.value)}
                    onBlur={() => commitDuration(durationText)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
                  />
                  <span className="duration-suffix" aria-hidden="true">秒</span>
                  <datalist id="video-duration-list">
                    {Array.from({ length: Math.max(0, durationBounds.max - durationBounds.min + 1) }, (_, i) => { const v = durationBounds.min + i; return <option key={v} value={v} label={`${v} 秒`}/>; })}
                  </datalist>
                </div>
                {durationPresets.length > 0 && (
                  <div className="duration-presets" role="group" aria-label="常用时长">
                    {durationPresets.map((d) => (
                      <button key={d} type="button" className={`duration-preset ${form.duration === d ? 'is-active' : ''}`} onClick={() => pickDuration(d)} title={`使用 ${d} 秒`} aria-label={`使用 ${d} 秒`}>{d}</button>
                    ))}
                  </div>
                )}
              </div>
              <div className="setting-field">
                <label>分辨率</label>
                <SelectMenu value={form.resolution} onChange={(v) => updateForm({ resolution: String(v) })} options={resolutionOptions as any} ariaLabel="分辨率" disabled={!model}/>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-row-label"><span>画面比例</span><small>{form.mode === 'first_last' ? '首尾帧将自动适配首帧比例' : '输出视频的画幅'}</small></div>
              <div className="ratio-group">
                {RATIOS.map((r) => {
                  const supported = !model || model.ratios.includes(r);
                  const disabled = !model || !supported || (form.mode === 'first_last' && r !== '自适应');
                  const [w, h] = r === '自适应' ? [0, 0] : r.split(':').map(Number);
                  const cls = r === '自适应' ? 'auto' : w > h ? 'landscape' : w === h ? 'square' : w / h < 0.65 ? 'tall' : 'portrait';
                  return (
                    <button key={r} type="button" disabled={disabled} title={!supported ? '当前模型不支持该画幅' : undefined} className={`ratio-btn ${form.ratio === r ? 'is-active' : ''}`} onClick={() => updateForm({ ratio: r })}>
                      {r === '自适应' ? <span className="ratio-auto">A</span> : <span className={`ratio-glyph ${cls}`}/>}<span>{r === '自适应' ? '自适应' : r}</span>
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="setting-row mode-setting">
              <div className="setting-row-label"><span>创作模式</span><small>决定参考素材如何参与生成</small></div>
              <div className="mode-tabs">
                {MODES.map((m) => {
                  const Icon = MODE_ICONS[m];
                  const supported = !model || model.modes.includes(m);
                  return (
                    <button key={m} type="button" disabled={!supported} title={!supported ? '当前模型不支持该创作模式' : undefined} className={`mode-tab ${form.mode === m ? 'is-active' : ''}`} onClick={() => handleModeChange(m)}>
                      <Icon size={16}/><span><strong>{MODE_LABELS[m]}</strong><small>{m === 'omniref' ? '多图 / 视频 / 音频' : m === 'first_last' ? '首帧 → 尾帧' : '纯文字描述'}</small></span>
                    </button>
                  );
                })}
              </div>
              <div className="mode-hint"><Info size={13}/><span>{MODE_HINTS[form.mode]}</span></div>
            </div>
          </div>

          <div className="studio-card prompt-card">
            <div className="studio-card-head prompt-card-head">
              <div className="card-title">
                <span className="card-icon"><Film size={16}/></span>
                <div className="shot-title-wrap"><span className="code-chip accent">{activeShot.code}</span><input className="shot-title-input" value={form.title} maxLength={50} onChange={(e) => updateForm({ title: e.target.value })} placeholder="片段标题" aria-label="片段标题"/></div>
              </div>
              <button type="button" className="btn btn-soft btn-sm" onClick={openTemplates}><Sparkles size={14}/>提示词模板</button>
            </div>

            <div className="materials-block">
              <div className="block-label-row">
                <div><strong>{form.mode === 'first_last' ? '首尾帧图片' : '素材与参考'}</strong><span>{form.mode === 'omniref' ? `已选 ${form.references.length} 项` : form.mode === 'first_last' ? '首帧必填，尾帧可选' : '无需上传素材'}</span></div>
                {form.mode === 'omniref' && <div className="block-label-actions"><button type="button" className="text-btn" onClick={autoMatchAssets}><WandSparkles size={13}/>自动匹配资产</button><button type="button" className="text-btn" onClick={() => openPicker('refs')}><Images size={13}/>从资产库选择</button></div>}
              </div>
              {form.mode === 'omniref' && (
                <div className="ref-shelf">
                  <button type="button" className="ref-upload-tile" onClick={() => triggerUpload('refs')} disabled={uploadingRef}>
                    {uploadingRef ? <Spinner size={20}/> : <UploadCloud size={20}/>}<span>{uploadingRef ? '上传中…' : '上传素材'}</span><small>图片 / 视频 / 音频</small>
                  </button>
                  {form.references.map((ref, i) => (
                    <div className={`ref-card type-${ref.mediaType}`} key={`${ref.assetId || ref.url}-${i}`} title={ref.name}>
                      <button type="button" className="ref-card-open" onClick={() => setLightbox({ kind: 'refs', index: i })} aria-label={`放大查看 ${ref.name}`} title={`点击放大查看 ${ref.name}`}>
                        {ref.mediaType === 'image' ? <RefMedia item={ref} iconSize={24} alt={ref.name}/> : (
                          <span className="ref-placeholder">{ref.mediaType === 'video' ? (ref.thumbPath ? <RefMedia item={ref} iconSize={26}/> : <Film size={26}/>) : <AudioLines size={26}/>}<Waveform bars={12}/></span>
                        )}
                        <span className="ref-zoom-chip" aria-hidden="true"><Maximize2 size={12}/></span>
                      </button>
                      <div className="ref-card-info"><strong>{ref.name}</strong><span>{ref.mediaType === 'video' ? '参考视频' : ref.mediaType === 'audio' ? '参考音频' : (ref.category && ref.category !== 'other' ? categoryLabel(ref.category) : '参考图')}</span></div>
                      <button type="button" className="ref-remove" onClick={() => removeRef('refs', i)} aria-label={`移除 ${ref.name}`}><X size={12}/></button>
                    </div>
                  ))}
                  {form.references.length === 0 && <div className="ref-shelf-empty"><ImageIcon size={18}/><span>还没有参考素材。上传，或点击右上角「自动匹配资产」。</span></div>}
                </div>
              )}
              {form.mode === 'first_last' && (
                <div className="frame-slots">
                  {(['first', 'last'] as const).map((slot) => {
                    const ref = slot === 'first' ? form.firstRef : form.lastRef;
                    return (
                      <div className={`frame-slot ${ref ? 'has-image' : ''} ${slot}`} key={slot}>
                        <div className="frame-slot-label"><strong>{slot === 'first' ? '首帧' : '尾帧'} {slot === 'first' ? <em>*</em> : <small>可选</small>}</strong><span>{slot === 'first' ? '视频从这里开始' : '画面最终落到这里'}</span></div>
                        {ref ? (
                          <div className="frame-slot-preview">
                            <button type="button" className="frame-slot-open" onClick={() => setLightbox({ kind: 'frames', index: slot === 'first' ? 0 : (form.firstRef ? 1 : 0) })} aria-label={slot === 'first' ? '放大查看首帧' : '放大查看尾帧'} title="点击放大查看">
                              <RefMedia item={ref} iconSize={24} alt={ref.name}/>
                              <span className="frame-zoom-chip" aria-hidden="true"><Maximize2 size={12}/><span>点击放大</span></span>
                            </button>
                            <div className="frame-slot-over"><span>{ref.name}</span><button type="button" className="icon-btn light" onClick={() => removeRef(slot, 0)} title="移除" aria-label={slot === 'first' ? '移除首帧' : '移除尾帧'}><X size={14}/></button></div>
                          </div>
                        ) : (
                          <div className="frame-slot-empty"><ImageIcon size={24}/><span>选择一张图片作为{slot === 'first' ? '首帧' : '尾帧'}</span></div>
                        )}
                        <div className="frame-slot-actions">
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => triggerUpload(slot)} disabled={uploadingRef}><UploadCloud size={14}/>{uploadingRef ? '上传中…' : '上传图片'}</button>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => openPicker(slot)}><Images size={14}/>资产库选择</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {form.mode === 'text' && (
                <div className="text-mode-note"><span><FileText size={19}/></span><div><strong>文生视频模式</strong><p>无需参考素材。把主体、动作、场景、光线与镜头运动写进画面描述，模型会自由发挥。</p></div></div>
              )}
            </div>

            <div className="prompt-block">
              <div className="prompt-label-row">
                <label htmlFor="prompt-textarea">画面描述 <em>*</em></label>
                <div className="prompt-tools">
                  {appliedStyle && <span className="style-trigger-chip"><span>{appliedStyle.name}</span><button type="button" title="清除预设风格" onClick={() => applyStyle(null)}><X size={11}/></button></span>}
                  <button type="button" className="style-trigger-btn" onClick={() => setStylePickerOpen(true)}><Sparkles size={12}/>预设风格</button>
                  {PROMPT_CHIPS.slice(0, 3).map((c) => <button key={c} type="button" className="prompt-chip" onClick={() => appendPrompt(c)}>+ {c}</button>)}
                  <span className={`char-count ${form.prompt.length > 7600 ? 'is-warn' : ''}`}>{form.prompt.length} / 8000</span>
                </div>
              </div>
              {mentionItems.length > 0 && (
                <div className="mention-bar">
                  <span className="mention-title"><AtSign size={13}/>引用素材</span>
                  <div className="mention-chips">
                    {mentionItems.map((it) => (
                      <button type="button" key={it.token} className={`mention-chip kind-${it.kind}`} onMouseDown={(e) => e.preventDefault()} onClick={() => addMention(it)} title={`在画面描述中插入 ${it.token}`}>
                        <b>{it.short}</b><span>{it.name}</span>
                      </button>
                    ))}
                  </div>
                  <small>点击插入，或在描述里输入 @ 选择</small>
                </div>
              )}
              {mentionQuery !== null && (
                <div className="mention-suggest">
                  <span><AtSign size={12}/>选择要引用的素材</span>
                  {mentionOptions.length ? mentionOptions.map((it) => (
                    <button type="button" key={it.token} onMouseDown={(e) => e.preventDefault()} onClick={() => addMention(it)}><b>{it.short}</b>{it.name}</button>
                  )) : <small>没有匹配的素材，继续输入或按 Esc 关闭</small>}
                </div>
              )}
              <textarea
                id="prompt-textarea"
                ref={promptRef}
                className={`prompt-textarea ${promptError ? 'has-error' : ''}`}
                rows={7}
                maxLength={8000}
                value={form.prompt}
                onChange={(e) => handlePromptChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
                onSelect={(e) => syncMention(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
                onBlur={() => setMentionQuery(null)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (mentionQuery !== null && mentionOptions.length && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey))) { e.preventDefault(); addMention(mentionOptions[0]); return; }
                  if (mentionQuery !== null && e.key === 'Escape') { setMentionQuery(null); return; }
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') handleGenerate();
                }}
                placeholder="描述这个镜头：谁、在哪里、正在做什么；输入 @ 可引用上方素材，例如「@图1（林晚）回头看向 @图2（雨夜老港口）」。&#10;再写清光线、景别、运镜、情绪和声音……"
              />
              {promptError && <div className="field-error"><AlertCircle size={13}/>请填写画面描述后再生成</div>}
              <div className="prompt-foot">
                <button type="button" className="negative-toggle" onClick={() => setShowNegative((v) => !v)}>{showNegative ? '收起' : '添加'}负面提示词 <ChevronRight size={13} className={showNegative ? 'rotate' : ''}/></button>
                <div className="prompt-chips-more">
                  {PROMPT_CHIPS.slice(3).map((c) => <button key={c} type="button" className="prompt-chip" onClick={() => appendPrompt(c)}>+ {c}</button>)}
                </div>
              </div>
              {showNegative && (
                <textarea className="input textarea negative-input" rows={2} maxLength={2000} aria-label="负面提示词" value={form.negativePrompt} onChange={(e) => updateForm({ negativePrompt: e.target.value })} placeholder="不希望出现在画面中的内容，例如：水印、字幕、多余手指、过度曝光……"/>
              )}
            </div>
          </div>

          <div className="generate-bar">
            <div className="generate-estimate">
              {channel && model ? (
                <>
                  <div className="estimate-main">
                    <span className="estimate-icon"><WandSparkles size={17}/></span>
                    <div>
                      <strong>{channel.provider === 'demo' || cost === 0 ? '本地演示 · 不消耗算力' : `预计 ${creditsCost} 算力 · ${creditsToYuan(creditsCost)}`}</strong>
                      <span>{channel.name} · {model.name} · {form.duration}s · {form.resolution} · {form.ratio}</span>
                    </div>
                  </div>
                  <small>预估按渠道配置单价计算，实际扣费以 API 渠道结算为准</small>
                </>
              ) : <div className="estimate-empty">选择 API 渠道后即可开始生成</div>}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-xl manual-save-btn"
              onClick={() => { void saveCurrentShot(); }}
              disabled={saveState === 'saved' || saveState === 'saving'}
              title="保存当前片段的标题、提示词、参考素材和参数（Ctrl+S）"
              aria-label="保存提示词"
            >
              {saveState === 'saving' ? <Spinner size={16}/> : <Save size={16}/>}<span>{saveState === 'saving' ? '正在保存…' : '保存提示词'}</span>
            </button>
            <button type="button" className="btn btn-primary btn-xl generate-btn" onClick={handleGenerate} disabled={submitting || !channel || !model} title={hasGeneratedBefore ? '用当前提示词与参数新建一个片段并生成视频' : '自动保存当前提示词并生成视频'}>
              {submitting ? <Spinner size={18}/> : hasGeneratedBefore ? <RotateCcw size={18}/> : <Sparkles size={18}/>}<span>{submitting ? '正在提交…' : hasGeneratedBefore ? '重新生成' : '生成视频'}</span>{!submitting && <kbd>Ctrl ↵</kbd>}
            </button>
          </div>
        </section>

        {/* right preview */}
        <aside className="studio-preview panel">
          <PreviewPane
            generations={generations} preview={preview} previewId={preview?.id ?? null} setPreviewId={setPreviewId}
            loading={gensLoading} fallbackRatio={fallbackRatio} onRetry={handleRetryGeneration} retrying={submitting}
            onRefresh={refreshGenerations} refreshing={refreshingGens}
            onCopyPrompt={copyPromptToClipboard}
            onUseSettings={loadGenerationSettings}
          />
        </aside>
      </div>

      {/* asset picker */}
      {picker.open && <Modal
        open={picker.open} onClose={closePicker} size="xl"
        title={picker.target === 'refs' ? '从资产库选择参考素材' : picker.target === 'first' ? '选择首帧图片' : '选择尾帧图片'}
        subtitle={picker.target === 'refs' ? `按项目文件夹选择参考素材，默认显示当前项目；可多选角色、场景、道具、视频与音频，最多 ${MAX_STUDIO_REFS} 项。` : '按项目文件夹选择首尾帧图片，默认显示当前项目；只能选择一张图片。'}
        footer={<><span className="picker-count">已选择 <strong>{picker.selected.length}</strong>{picker.target === 'refs' ? ` / ${MAX_STUDIO_REFS}` : ''} 项</span><button type="button" className="btn btn-secondary" onClick={closePicker}>取消</button><button type="button" className="btn btn-primary" onClick={confirmPicker} disabled={picker.loading || (picker.target !== 'refs' && picker.selected.length === 0)}><Check size={15}/>确认选择</button></>}
      >
        <div className="picker-folder-bar">
          {pickerFolders.map((folder) => (
            <button key={folder.key} type="button" className={`picker-folder-tab ${picker.folder === folder.key ? 'is-active' : ''}`} onClick={() => setPicker((p) => ({ ...p, folder: folder.key }))}>
              <FolderOpen size={14}/><strong>{folder.label}</strong><span>{folder.count}</span>
            </button>
          ))}
        </div>
        <div className="picker-toolbar">
          <div className="filter-tabs small">
            {pickerCategories.map((c) => <button key={c} type="button" className={`filter-tab ${picker.category === c ? 'is-active' : ''}`} onClick={() => setPicker((p) => ({ ...p, category: c }))}>{CATEGORY_LABELS[c] || c}</button>)}
          </div>
          <span className="muted small">{picker.target === 'refs' && picker.selected.length >= MAX_STUDIO_REFS ? `已选 ${MAX_STUDIO_REFS} 项，已达上限，取消勾选后可更换` : picker.selected.length > 0 ? `已选 ${picker.selected.length} 项` : '点击素材进行选择'}</span>
        </div>
        {picker.loading ? <div className="page-loading inner"><Spinner size={22}/><span>正在加载资产库…</span></div> : pickerAssets.length === 0 ? <EmptyState compact icon={<Images size={24}/>} title="这个项目文件夹里还没有匹配素材" description="可以切换其他项目文件夹或通用素材，也可以在资产库上传，或关闭窗口后从本地上传参考。"/> : (
          <div className="picker-grid">
            {pickerAssets.map((asset) => (
              <PickerItemCard key={asset.id} asset={asset} selected={pickerSelectedSet.has(asset.id)} onToggle={togglePick}/>
            ))}
          </div>
        )}
      </Modal>}

      {/* templates */}
      {templateOpen && <Modal open onClose={() => setTemplateOpen(false)} size="xl" title="提示词模板库" subtitle="从团队沉淀的镜头模板开始，再改成这个故事里的画面。">
        <div className="template-toolbar">
          <div className="search-box"><Search size={16}/><input value={templateSearch} onChange={(e) => setTemplateSearch(e.target.value)} placeholder="搜索模板标题或内容"/></div>
          <div className="filter-tabs small">{templateCategories.map((c) => <button key={c} type="button" className={`filter-tab ${templateCategory === c ? 'is-active' : ''}`} onClick={() => setTemplateCategory(c)}>{c}</button>)}</div>
        </div>
        <div className="template-grid">
          {filteredTemplates.map((t) => (
            <div className="template-card" key={t.id}>
              <div className="template-card-top"><span className="template-cat">{t.category}</span>{t.isFeatured && <span className="template-feature"><Sparkles size={12}/>精选</span>}</div>
              <h3>{t.title}</h3>
              <p className="template-desc">{t.description}</p>
              <p className="template-content">{t.content}</p>
              <div className="template-card-foot"><span>已使用 {t.usageCount} 次</span><button type="button" className="btn btn-soft btn-sm" onClick={() => useTemplate(t)}>使用模板<ArrowRight size={14}/></button></div>
            </div>
          ))}
          {filteredTemplates.length === 0 && <div className="template-empty"><EmptyState compact icon={<Search size={22}/>} title="没有找到匹配的提示词模板"/></div>}
        </div>
      </Modal>}

      <ConfirmDialog
        open={isAdmin && Boolean(shotDeletion.target)} title="删除片段"
        description={<>确定删除「{shotDeletion.target?.code} · {shotDeletion.target?.title}」吗？该片段的历史生成记录会保留在任务中心，但不会再显示在当前分集里。</>}
        confirmText="删除片段" loading={shotDeletion.busy} onClose={shotDeletion.cancelDelete} onConfirm={shotDeletion.confirmDelete}
      />
      {stylePickerOpen && <StylePickerModal open onClose={() => setStylePickerOpen(false)} onApply={applyStyle} currentStyleId={appliedStyleId} targetLabel="画面描述"/>}
      {lightbox && lightboxItems.length > 0 && <ReferenceLightbox
        items={lightboxItems}
        index={lightbox && lightboxItems.length ? Math.min(lightbox.index, lightboxItems.length - 1) : null}
        onIndexChange={(i) => setLightbox((prev) => (prev ? { ...prev, index: i } : prev))}
        onClose={() => setLightbox(null)}
      />}
    </div>
  );
}

// ---------- preview pane ----------
// Memoized: typing in the editor, opening pickers/templates or settling autosave no longer re-renders the preview column.
const PreviewPane = memo(function PreviewPane({
  generations, preview, previewId, setPreviewId, loading, fallbackRatio, onRetry, retrying, onRefresh, refreshing, onCopyPrompt, onUseSettings
}: {
  generations: Generation[]; preview: Generation | null; previewId: string | null; setPreviewId: (id: string) => void;
  loading: boolean; fallbackRatio: string; onRetry: (gen: Generation) => void | Promise<void>;
  retrying?: boolean; onRefresh: () => void | Promise<void>; refreshing?: boolean;
  onCopyPrompt: (text: string) => void | Promise<void>; onUseSettings: (gen: Generation) => void;
}) {
  const [busy, setBusy] = useState(false);
  const ratio = preview && !['自适应', 'adaptive', 'auto'].includes(preview.ratio) ? preview.ratio : fallbackRatio;
  const width = previewWidth(ratio, fallbackRatio, 462, 380);
  const active = preview ? isActiveStatus(preview.status) : false;
  const stageStyle: CSSProperties = { width, maxWidth: '100%', aspectRatio: aspectCss(ratio, fallbackRatio) };
  async function retry() {
    if (!preview || busy || retrying) return;
    setBusy(true);
    try { await onRetry(preview); } finally { setBusy(false); }
  }
  return (
    <>
      <div className="preview-head">
        <div><h3>视频预览</h3><p>{preview ? `${preview.resolution} · ${preview.duration} 秒 · ${preview.ratio}` : '生成完成后会出现在这里'}</p></div>
        <div className="preview-head-actions">
          {preview && <span className={`preview-status status-${preview.status}`}><i/>{statusLabel(preview.status)}</span>}
          <button type="button" className={`preview-refresh-btn ${refreshing ? 'is-refreshing' : ''}`} onClick={() => void onRefresh()} disabled={refreshing} title="刷新生成进度" aria-label="刷新生成进度">
            <RefreshCw size={14} className={refreshing ? 'spin' : ''}/>
          </button>
        </div>
      </div>
      <div className={`preview-stage ${active ? 'is-generating' : ''}`}>
        {!preview && !loading && (
          <div className="preview-empty">
            <div className="preview-empty-art"><span className="pe-frame f1"/><span className="pe-frame f2"/><span className="pe-play"><Play size={20} fill="currentColor"/></span></div>
            <strong>第一支成片，正等着被拍出来</strong>
            <p>设置参数、写下画面描述，点击「生成视频」。<br/>完成后可在这里播放、下载与切换历史版本。</p>
          </div>
        )}
        {preview && preview.status === 'succeeded' && preview.videoUrl && (
          <div className="preview-frame" style={stageStyle}>
            <video key={preview.id} src={preview.videoUrl} poster={preview.thumbUrl || undefined} controls playsInline preload="metadata"/>
            <div className="preview-frame-top">
              <span className="preview-version-chip">v{generations.length - generations.findIndex((g) => g.id === preview.id)}</span>
              <a className="preview-download-btn" href={preview.videoUrl} download={`muguang-${preview.id}.mp4`} title="下载成片"><Download size={16}/><span>下载</span></a>
            </div>
          </div>
        )}
        {preview && active && (
          <div className="preview-progress-view" style={{ minHeight: Math.min(462, Math.round(width * 1.3)) }}>
            <div className="film-orbit" aria-hidden="true"><span/><span/><span/><i/><i/></div>
            <ProgressRing value={preview.progress} size={92} stroke={5} label={<><strong>{preview.progress || 0}%</strong><small>生成中</small></>}/>
            <h4>{preview.stage || '正在生成视频'}</h4>
            <p>{preview.provider === 'demo' ? '本地演示通道正在合成动态样片，通常几秒内完成。' : '任务已交给模型处理，可以离开页面，生成会在后台继续。'}</p>
            <div className="preview-progress-meta"><span>{preview.channelName}</span><i/><span>{preview.modelName}</span></div>
            <div className="preview-progress-track"><span style={{ width: `${Math.max(4, preview.progress || 0)}%` }}/></div>
            <small className="preview-progress-tip"><Clock3 size={12}/>已等待约 {Math.max(1, Math.round((Date.now() - new Date(preview.createdAt).getTime()) / 1000))} 秒 · 成片会自动转存到本机</small>
            <button type="button" className="preview-progress-refresh" onClick={() => void onRefresh()} disabled={refreshing} title="刷新生成进度" aria-label="刷新生成进度">
              <RefreshCw size={12} className={refreshing ? 'spin' : ''}/>{refreshing ? '正在刷新…' : '刷新进度'}
            </button>
          </div>
        )}
        {preview && ['failed', 'canceled'].includes(preview.status) && (
          <div className="preview-error-view">
            <span className="preview-error-icon"><AlertCircle size={26}/></span>
            <h4>{preview.status === 'canceled' ? '这次生成已取消' : '这次没有生成成功'}</h4>
            <p>{preview.status === 'canceled' ? '算力已退回，可以调整参数后重新提交。' : (preview.errorMessage || '渠道返回失败，请检查参数或稍后重试。')}</p>
            <div className="preview-error-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={retry} disabled={busy || retrying}>{busy || retrying ? <Spinner size={14}/> : <RotateCcw size={14}/>}按相同参数重试</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onUseSettings(preview)}><SlidersHorizontal size={14}/>载入参数</button>
            </div>
          </div>
        )}
      </div>

      {preview && (
        <div className="preview-detail">
          <div className="preview-detail-top">
            <div className="preview-model-line">
              <span className={`provider-badge provider-${preview.provider}`}>{PROVIDER_SHORT[preview.provider] || preview.provider}</span>
              <div><strong>{preview.modelName}</strong><span>{preview.channelName} · {formatDateTime(preview.createdAt)}</span></div>
            </div>
            <div className="preview-detail-actions">
              <button type="button" className="icon-btn soft" title="复制画面描述" onClick={() => onCopyPrompt(preview.prompt)}><Copy size={14}/></button>
              <button type="button" className="icon-btn soft" title="载入这版的参数" onClick={() => onUseSettings(preview)}><RotateCcw size={14}/></button>
              {preview.videoUrl && preview.status === 'succeeded' && <a className="icon-btn soft" href={preview.videoUrl} download={`muguang-${preview.id}.mp4`} title="下载成片"><Download size={14}/></a>}
            </div>
          </div>
          <div className="preview-spec-row">
            <span><b>{preview.resolution}</b>分辨率</span>
            <span><b>{preview.duration}s</b>时长</span>
            <span><b>{preview.ratio}</b>画幅</span>
            <span><b>{MODE_LABELS[preview.mode] || preview.mode}</b>模式</span>
          </div>
          {preview.status === 'succeeded' && (preview.logs?.length || 0) > 0 && (
            <div className="preview-note"><Check size={13}/><span>成片已保存在本机 · {preview.elapsedMs ? `耗时约 ${Math.max(1, Math.round(preview.elapsedMs / 1000))} 秒` : '可随时下载'}</span></div>
          )}
        </div>
      )}

      <div className="history-block">
        <div className="history-head">
          <div><h4>生成记录</h4><span>{generations.length ? `共 ${generations.length} 个版本` : '尚未生成'}</span></div>
          {generations.length > 0 && <small>点击卡片切换预览</small>}
        </div>
        {loading ? <div className="history-loading"><Spinner size={16}/>加载生成记录…</div> : generations.length === 0 ? <div className="history-empty">还没有历史版本。每次生成的成片都会保留在这里。</div> : (
          <div className="history-strip">
            {generations.map((gen, i) => {
              const selected = gen.id === previewId;
              return (
                <button type="button" key={gen.id} className={`history-card ${selected ? 'is-selected' : ''}`} onClick={() => setPreviewId(gen.id)} title={gen.prompt}>
                  <div className="history-thumb">
                    {gen.thumbUrl ? <img src={gen.thumbUrl} alt="" loading="lazy" decoding="async" draggable={false}/> : <span className={`history-fallback provider-${gen.provider}`}>{isActiveStatus(gen.status) ? <Spinner size={18}/> : gen.status === 'failed' ? <AlertCircle size={18}/> : <Video size={18}/>}</span>}
                    {isActiveStatus(gen.status) && gen.thumbUrl && <span className="history-active-cover"><Spinner size={16}/></span>}
                    <span className="history-version">v{generations.length - i}</span>
                    {gen.status === 'succeeded' && <span className="history-play"><Play size={11} fill="currentColor"/></span>}
                  </div>
                  <div className="history-info"><strong>{gen.resolution} · {gen.duration}s</strong><span>{statusLabel(gen.status)} · {timeAgo(gen.createdAt)}</span></div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
});
