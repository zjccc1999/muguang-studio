import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AlertCircle, ArrowLeft, ArrowRight, Check, Clock3, Copy, Download, ExternalLink, Folder, FolderOpen, Image as ImageIcon,
  Images, Info, Layers, Library, Pencil, Plus, RefreshCw, RotateCcw, Search, Sparkles, Trash2,
  UploadCloud, WandSparkles, X
} from 'lucide-react';
import { api, post } from '../api';
import { useApp } from '../context';
import { usePolling } from '../hooks';
import { CATEGORY_LABELS, PROVIDER_SHORT } from '../constants';
import type { Asset, AssetRef, Channel, ImageGeneration, Project, VideoModel } from '../types';
import {
  categoryLabel, copyText, creditsToYuan, formatDateTime, isActiveStatus, shortPrompt, statusLabel, timeAgo
} from '../utils';
import { AssetThumb } from '../components/AssetThumb';
import {
  ConfirmDialog, EmptyState, Modal, ProgressRing, SelectMenu, Spinner, StatusPill, Switch
} from '../components/ui';
import { StylePickerModal, applyPresetToPrompt } from '../components/StylePicker';
import { STYLE_PRESETS, type StylePreset } from '../stylePresets';
import { SaveImageAssetModal } from '../components/SaveImageAssetModal';
import { RefMedia, assetToRef, mergeRefs } from '../components/studio/refMedia';
import { useAdminDelete } from '../components/useAdminDelete';

const FORMAT_LABELS: Record<string, string> = { png: 'PNG', jpeg: 'JPG', webp: 'WebP', gif: 'GIF', svg: 'SVG' };
const RES_NOTES: Record<string, string> = { '1K': '轻量快速', '1.5K': '均衡画质', '2K': '高清主推', '4K': '超清细节', '8K': '旗舰巨幅' };
const QUALITY_LABELS: Record<string, string> = { auto: '自动', low: '快速', medium: '均衡', high: '精细', xhigh: '极致', max: '最高' };
const PROMPT_CHIPS = ['电影感冷调光影', '柔和自然光', '35mm 胶片颗粒', '高级产品摄影，极简背景', '细腻皮肤质感', '超广角构图'];
const STYLE_TIPS: { title: string; desc: string; prompt: string }[] = [
  { title: '竖屏短剧海报', desc: '人物特写 + 电影光影', prompt: '竖版电影短剧海报，暴雨夜的旧港口，黑色风衣女人撑伞回望，冷青与琥珀对比光，35mm 胶片颗粒，大面积留白，电影级构图' },
  { title: '产品主图', desc: '干净背景 + 商业布光', prompt: '高端护肤品玻璃精华瓶，摆在纯白柔光展台上，水珠与浅色石材，柔和侧逆光，极简商业摄影，高清细节' },
  { title: '角色设定', desc: '半身肖像 + 统一气质', prompt: '电影感人物设定照，清冷利落的年轻女记者，深色风衣，低马尾，自然肤质，冷蓝背景与暖色轮廓光，半身构图' }
];

interface ImageForm {
  channelId: number | null;
  modelKey: string;
  prompt: string;
  resolution: string;
  ratio: string;
  outputFormat: string;
  quality: string;
  transparent: boolean;
  references: AssetRef[];
}

function pickDefaults(model: VideoModel, prev?: Partial<ImageForm>) {
  const modelFormats = model.outputFormats?.length ? model.outputFormats : ['png'];
  let format = prev?.outputFormat && modelFormats.includes(prev.outputFormat) ? prev.outputFormat : (modelFormats.includes('png') ? 'png' : modelFormats[0]);
  const resolution = prev?.resolution && model.resolutions.includes(prev.resolution) ? prev.resolution : (model.resolutions.includes('1K') ? '1K' : model.resolutions[0]);
  const preferredRatios = ['3:4', '1:1', '9:16', '16:9'];
  const ratio = prev?.ratio && model.ratios.includes(prev.ratio) ? prev.ratio : (preferredRatios.find((r) => model.ratios.includes(r)) || model.ratios[0]);
  const quality = model.supportsQuality ? (prev?.quality && (model.qualityOptions || []).includes(prev.quality) ? prev.quality : 'auto') : '';
  // Transparent output is PNG-only: keep the flag only when this model can actually emit PNG, and switch the format to PNG.
  const transparent = Boolean(model.supportsTransparent && prev?.transparent && modelFormats.includes('png'));
  if (transparent && format !== 'png') format = 'png';
  const limit = model.supportsEdit ? Math.max(0, model.maxRefs ?? 0) : 0;
  const refs = model.supportsEdit ? (prev?.references || []).slice(0, limit) : [];
  return { resolution, ratio, outputFormat: format, quality, transparent, references: refs };
}

function ratioGlyph(ratio: string) {
  if (ratio === 'auto') return 'auto';
  const [w, h] = ratio.split(':').map(Number);
  if (!w || !h) return 'square';
  if (w === h) return 'square';
  const v = w / h;
  if (v > 1.8) return 'wide';
  if (v >= 1.2) return 'landscape';
  if (v <= 0.55) return 'tall';
  if (v < 0.83) return 'portrait';
  return 'landscape';
}

function formatRatioLabel(ratio: string) {
  return ratio === 'auto' ? '自适应' : ratio;
}

function dimsLabel(gen: ImageGeneration) {
  return `${gen.width || '—'} × ${gen.height || '—'}`;
}

// Fields that affect rendered history/result rows; identical signature lets a 2.6s poll skip the whole setState.
function imageGenerationListSignature(list: ImageGeneration[]): string {
  let sig = '';
  for (const g of list) {
    const logs = g.logs || [];
    const last = logs.length ? logs[logs.length - 1] : null;
    sig += `${g.id}~${g.status}~${g.progress}~${g.stage}~${g.updatedAt}~${g.completedAt || ''}~${g.thumbUrl || ''}~${g.imageUrl || ''}~${g.errorMessage || ''}~${g.elapsedMs ?? ''}~${logs.length}~${last ? `${last.at}:${last.message}` : ''}~${g.expiredAt || ''}~${g.width || ''}~${g.height || ''}~${g.creditsCharged || 0}~${g.refunded ? 1 : 0}~${g.outputFormat || ''}~${g.transparent ? 1 : 0}||`;
  }
  return sig;
}

// History rows are memoized so typing a prompt or opening the picker does not re-render up to 80 cards.
const ImageHistoryItem = memo(function ImageHistoryItem({ gen, selected, isAdmin, minuteBucket: _minuteBucket, onSelect, onDelete }: {
  gen: ImageGeneration; selected: boolean; isAdmin: boolean; minuteBucket: number;
  onSelect: (id: string) => void; onDelete: (gen: ImageGeneration) => void;
}) {
  const active = isActiveStatus(gen.status);
  return (
    <div
      className={`image-history-item ${selected ? 'is-selected' : ''}`}
      onClick={() => onSelect(gen.id)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(gen.id); }
      }}
    >
      <div className={`image-history-thumb ${gen.transparent ? 'is-checker' : ''}`}>
        {gen.thumbUrl ? <img src={gen.thumbUrl} alt="" loading="lazy" decoding="async"/> : active ? <Spinner size={17}/> : gen.status === 'failed' ? <AlertCircle size={18}/> : <ImageIcon size={18}/>}
        {active && <span className="image-history-progress"><i style={{ width: `${Math.max(6, gen.progress)}%` }}/></span>}
      </div>
      <div className="image-history-info">
        <div>
          <strong>{shortPrompt(gen.prompt, 22)}</strong>
          {isAdmin && !active && <button type="button" className="history-del" title="删除记录（仅管理员）" aria-label={`删除图片记录（仅管理员）：${shortPrompt(gen.prompt, 16)}`} onClick={(e) => { e.stopPropagation(); onDelete(gen); }}><Trash2 size={12}/></button>}
        </div>
        <span>{gen.modelName}</span>
        <div className="image-history-meta"><StatusPill status={gen.status} label={gen.expiredAt ? '产物已过期' : active ? `${gen.progress}%` : statusLabel(gen.status)}/><small>{timeAgo(gen.createdAt)}</small></div>
      </div>
    </div>
  );
}, (prev, next) => (
  prev.selected === next.selected && prev.isAdmin === next.isAdmin && prev.minuteBucket === next.minuteBucket
  && prev.onSelect === next.onSelect && prev.onDelete === next.onDelete
  && prev.gen.id === next.gen.id && prev.gen.status === next.gen.status && prev.gen.progress === next.gen.progress
  && prev.gen.thumbUrl === next.gen.thumbUrl && prev.gen.prompt === next.gen.prompt && prev.gen.modelName === next.gen.modelName
  && prev.gen.expiredAt === next.gen.expiredAt && prev.gen.createdAt === next.gen.createdAt && prev.gen.transparent === next.gen.transparent
));

const ImagePickerItem = memo(function ImagePickerItem({ asset, picked, order, onToggle }: {
  asset: Asset; picked: boolean; order: number; onToggle: (id: number) => void;
}) {
  return (
    <button type="button" className={`picker-item ${picked ? 'is-selected' : ''}`} aria-pressed={picked} onClick={() => onToggle(asset.id)}>
      <AssetThumb asset={asset} showType={false}/>
      <span className="picker-check">{picked ? order : ''}</span>
      <div className="picker-item-info"><strong>{asset.name}</strong><span>{categoryLabel(asset.category)} · 图片</span></div>
    </button>
  );
});

export default function ImageStudioPage() {
  const { notify, refreshUser } = useApp();
  const location = useLocation();
  const navigate = useNavigate();
  const [channels, setChannels] = useState<Channel[]>([]);
  const [defaultChannelId, setDefaultChannelId] = useState<number | null>(null);
  const [form, setForm] = useState<ImageForm>({
    channelId: null, modelKey: '', prompt: '', resolution: '1K', ratio: '3:4', outputFormat: 'png', quality: '', transparent: false, references: []
  });
  const [generations, setGenerations] = useState<ImageGeneration[]>([]);
  const [stats, setStats] = useState({ total: 0, active: 0, succeeded: 0, failed: 0, canceled: 0 });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [promptError, setPromptError] = useState(false);
  const [uploadingRef, setUploadingRef] = useState(false);
  const [usingRef, setUsingRef] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerAssets, setPickerAssets] = useState<Asset[]>([]);
  const [pickerProjects, setPickerProjects] = useState<Project[]>([]);
  const [pickerFolder, setPickerFolder] = useState<string | null>(null);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerSelected, setPickerSelected] = useState<number[]>([]);
  const [pickerCategory, setPickerCategory] = useState('all');
  const [pickerLoading, setPickerLoading] = useState(false);
  const [stylePickerOpen, setStylePickerOpen] = useState(false);
  const [appliedStyleId, setAppliedStyleId] = useState<string | null>(null);
  const [saveAssetImage, setSaveAssetImage] = useState<ImageGeneration | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const hadActiveRef = useRef(false);
  const formRef = useRef(form);
  formRef.current = form;
  const pendingCreatedRef = useRef(new Map<string, { gen: ImageGeneration; at: number }>());
  const historySigRef = useRef('');
  const statsSigRef = useRef('');
  const submitBusyRef = useRef(false);
  const retryBusyRef = useRef(false);
  const usingRefBusyRef = useRef(false);
  const pickerReqRef = useRef(0);

  const channel = channels.find((c) => c.id === form.channelId) || null;
  const model = channel?.models.find((m) => m.key === form.modelKey) || channel?.models[0] || null;
  const modelRef = useRef<VideoModel | null>(model);
  modelRef.current = model;
  const selected = generations.find((g) => g.id === selectedId) || generations[0] || null;
  const anyActive = generations.some((g) => isActiveStatus(g.status));
  const maxRefs = model?.maxRefs || 0;
  // 图生图模型（如 seedream-v5.5-i2i）必须至少上传一张参考图，不能退回文生图。
  const refsRequired = Boolean(model && /i2i/i.test(model.id));
  const modelFormats = model?.outputFormats?.length ? model.outputFormats : ['png'];
  const price = model ? Number(model.priceByResolution?.[form.resolution] ?? model.price ?? 0) : 0;
  const creditsCost = Math.ceil(price * 100);
  const isGif = form.outputFormat === 'gif';
  const appliedStyle = STYLE_PRESETS.find((s) => s.id === appliedStyleId) || null;

  const {
    isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete,
  } = useAdminDelete<ImageGeneration>({
    path: (gen) => `/image-generations/${gen.id}`,
    successMessage: () => '图片记录已删除',
    onDeleted: async (gen) => {
      pendingCreatedRef.current.delete(gen.id);
      if (selected?.id === gen.id) setSelectedId(null);
      await loadHistory(true);
    },
  });

  function setupWithChannels(chs: Channel[], defaults: number | null, hist: ImageGeneration[]) {
    setChannels(chs);
    setDefaultChannelId(defaults);
    const firstChannel = chs.find((c) => c.id === defaults) || chs[0] || null;
    const firstModel = firstChannel?.models[0] || null;
    if (firstChannel && firstModel) {
      setForm((prev) => ({ ...prev, channelId: firstChannel.id, modelKey: firstModel.key, ...pickDefaults(firstModel, prev) }));
    }
    historySigRef.current = imageGenerationListSignature(hist);
    setGenerations(hist);
    setSelectedId(hist[0]?.id || null);
  }

  async function loadHistory(silent = false) {
    if (!silent) setHistoryLoading(true);
    const startedAt = Date.now();
    try {
      const res = await api<{ generations: ImageGeneration[]; stats: typeof stats }>('/image-generations?limit=80');
      const fetched = res.generations || [];
      const seen = new Set(fetched.map((g) => g.id));
      // Keep locally-created tasks only while this response may predate their POST; a later list that omits them wins.
      for (const [id, entry] of Array.from(pendingCreatedRef.current.entries())) {
        if (seen.has(id) || entry.at < startedAt) pendingCreatedRef.current.delete(id);
      }
      const extra = Array.from(pendingCreatedRef.current.values()).filter((e) => !seen.has(e.gen.id));
      const merged = extra.length ? [...extra.map((e) => e.gen), ...fetched] : fetched;
      const historySig = imageGenerationListSignature(merged);
      if (historySig !== historySigRef.current) {
        historySigRef.current = historySig;
        setGenerations(merged);
      }
      if (res.stats) {
        const nextStats = extra.length ? {
          ...res.stats, total: res.stats.total + extra.length,
          active: res.stats.active + extra.filter((e) => isActiveStatus(e.gen.status)).length
        } : res.stats;
        const statsSig = `${nextStats.total}|${nextStats.active}|${nextStats.succeeded}|${nextStats.failed}|${nextStats.canceled}`;
        if (statsSig !== statsSigRef.current) {
          statsSigRef.current = statsSig;
          setStats(nextStats);
        }
      }
      const stillActive = merged.some((g) => isActiveStatus(g.status));
      if (hadActiveRef.current && !stillActive) {
        hadActiveRef.current = false;
        refreshUser();
      }
      if (stillActive) hadActiveRef.current = true;
      setSelectedId((prev) => (prev && merged.some((g) => g.id === prev)) ? prev : (merged[0]?.id || null));
    } catch (e: any) { if (!silent) notify(e.message, 'error'); }
    finally { setHistoryLoading(false); }
  }

  useEffect(() => {
    let alive = true;
    Promise.all([
      api<{ channels: Channel[]; defaultChannelId: number | null }>('/channels'),
      api<{ generations: ImageGeneration[]; stats: typeof stats }>('/image-generations?limit=80')
    ]).then(([ch, hist]) => {
      if (!alive) return;
      const imageChannels = ch.channels.map((c) => ({ ...c, models: c.models.filter((m) => m.kind === 'image') })).filter((c) => c.models.length > 0);
      if (hist.generations.some((g) => isActiveStatus(g.status))) hadActiveRef.current = true;
      setStats(hist.stats);
      setupWithChannels(imageChannels, ch.defaultChannelId, hist.generations);
    }).catch((e) => notify(e.message, 'error')).finally(() => { if (alive) { setLoading(false); setHistoryLoading(false); } });
    return () => { alive = false; };
  }, []);

  usePolling(() => {
    hadActiveRef.current = true;
    return loadHistory(true);
  }, anyActive ? 2600 : null);

  useEffect(() => {
    if (loading) return;
    const stateDraft = (location.state as any)?.draftPrompt;
    let draft = stateDraft ? String(stateDraft) : '';
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem('muguang_image_draft');
      if (raw) sessionStorage.removeItem('muguang_image_draft');
    } catch {}
    if (!draft && raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.prompt && Date.now() - Number(parsed.at || 0) < 30 * 60 * 1000) draft = String(parsed.prompt);
      } catch {}
    }
    if (draft) {
      setForm((prev) => ({ ...prev, prompt: draft }));
      setPromptError(false);
      notify('已载入技能生成的提示词，可继续调整模型与画幅', 'info');
    }
    if (stateDraft) navigate(location.pathname, { replace: true, state: null });
  }, [loading]);

  const updateForm = useCallback((p: Partial<ImageForm>) => { setForm((prev) => ({ ...prev, ...p })); }, []);
  function applyStyle(style: StylePreset | null) {
    updateForm({ prompt: applyPresetToPrompt(form.prompt, appliedStyle, style, '，') });
    setAppliedStyleId(style?.id || null);
    setPromptError(false);
    notify(style ? `已套用「${style.name}」预设风格，可继续修改描述` : '已清除预设风格', 'info');
  }

  function applyModelDefaults(m: VideoModel, channelId?: number) {
    const prev = formRef.current;
    const defaults = pickDefaults(m, prev);
    if (prev.references.length > defaults.references.length) {
      if (!m.supportsEdit) notify('该模型仅支持文生图，已清空参考图', 'info');
      else notify(`该模型最多支持 ${defaults.references.length} 张参考图，已保留前 ${defaults.references.length} 张`, 'info');
    }
    const next: Partial<ImageForm> = { modelKey: m.key, ...defaults };
    if (channelId !== undefined) next.channelId = channelId;
    updateForm(next);
  }
  function handleChannelChange(channelId: number) {
    const ch = channels.find((c) => c.id === channelId);
    if (!ch) return;
    const m = ch.models.find((x) => x.key === formRef.current.modelKey) || ch.models[0];
    applyModelDefaults(m, ch.id);
  }
  function handleModelChange(modelKey: string) {
    if (!channel) return;
    const m = channel.models.find((x) => x.key === modelKey) || channel.models[0];
    applyModelDefaults(m);
  }
  function handleFormat(fmt: string) {
    if (!model || !modelFormats.includes(fmt)) return;
    if (fmt === 'gif') {
      if (!model.resolutions.includes('1K')) { notify('当前模型不支持 GIF 动图所需的 1K 输出', 'error'); return; }
      updateForm({ outputFormat: fmt, resolution: '1K', ratio: 'auto', transparent: false });
      return;
    }
    // Leaving GIF: it forced the "auto" ratio, which fixed-ratio models do not accept.
    const nextRatio = form.ratio === 'auto' && !model.ratios.includes('auto')
      ? (['3:4', '1:1', '9:16', '16:9'].find((r) => model.ratios.includes(r)) || model.ratios[0] || form.ratio)
      : form.ratio;
    updateForm({ outputFormat: fmt, ratio: nextRatio, transparent: fmt === 'png' ? form.transparent : false });
  }
  function handleTransparent(on: boolean) {
    if (!model?.supportsTransparent) return;
    if (on && form.outputFormat !== 'png') {
      if (!modelFormats.includes('png')) { notify('当前模型无法输出透明 PNG', 'error'); return; }
      updateForm({ transparent: true, outputFormat: 'png' });
      notify('透明背景需要 PNG，已自动切换输出格式', 'info');
    } else updateForm({ transparent: on });
  }

  function addRefs(refs: AssetRef[]): { added: number; overflow: number } {
    const cur = modelRef.current;
    if (!cur?.supportsEdit) return { added: 0, overflow: 0 };
    const limit = cur.maxRefs || 0;
    const result = mergeRefs(formRef.current.references, refs, limit);
    if (result.added > 0) updateForm({ references: result.refs });
    if (result.overflow > 0) notify(`该模型最多支持 ${limit} 张参考图`, 'info');
    return { added: result.added, overflow: result.overflow };
  }
  function removeRef(i: number) { updateForm({ references: formRef.current.references.filter((_, idx) => idx !== i) }); }

  async function handleRefFiles(files: FileList | null) {
    if (!files || !files.length || uploadingRef) return;
    const curModel = modelRef.current;
    if (!curModel?.supportsEdit) { notify('当前模型仅支持文生图', 'error'); return; }
    const limit = curModel.maxRefs || 0;
    const remaining = Math.max(0, limit - formRef.current.references.length);
    if (!remaining) { notify(`已达到 ${limit} 张参考图上限`, 'info'); return; }
    const candidates = Array.from(files).filter((f) => f.type.startsWith('image/'));
    const list = candidates.slice(0, remaining);
    if (!list.length) { notify('请选择 JPG / PNG / WebP 图片作为参考图', 'error'); return; }
    if (candidates.length > remaining) notify(`该模型最多支持 ${limit} 张参考图，本次最多再添加 ${remaining} 张`, 'info');
    setUploadingRef(true);
    const uploaded: AssetRef[] = [];
    try {
      for (const file of list) {
        try {
          const fd = new FormData();
          fd.append('file', file);
          fd.append('category', 'other');
          fd.append('name', file.name.replace(/\.[^.]+$/, '').slice(0, 60));
          const res = await api<{ asset: Asset }>('/assets', { method: 'POST', body: fd });
          uploaded.push(assetToRef(res.asset));
        } catch (e: any) { notify(`「${file.name}」上传失败：${e.message}`, 'error'); }
      }
      // Commit once after all uploads: the old per-file addRefs read a stale form closure and dropped earlier files.
      if (uploaded.length) {
        const { added } = addRefs(uploaded);
        if (added) notify(`已添加 ${added} 张参考图`);
        else if (!modelRef.current?.supportsEdit) notify('当前模型仅支持文生图，上传的图片未加入参考图', 'info');
      }
    } finally {
      setUploadingRef(false);
    }
  }
  function closePicker() {
    pickerReqRef.current += 1;
    setPickerOpen(false);
    setPickerLoading(false);
  }
  async function openPicker() {
    if (!modelRef.current?.supportsEdit) { notify('当前模型仅支持文生图，无法使用参考图', 'info'); return; }
    const req = pickerReqRef.current + 1;
    pickerReqRef.current = req;
    setPickerOpen(true);
    setPickerSelected(formRef.current.references.map((r) => r.assetId).filter(Boolean) as number[]);
    setPickerCategory('all');
    setPickerFolder(null);
    setPickerSearch('');
    setPickerLoading(true);
    try {
      const [res, projects] = await Promise.all([api<{ assets: Asset[] }>('/assets?type=image'), api<{ projects: Project[] }>('/projects')]);
      if (req !== pickerReqRef.current) return;
      setPickerAssets(res.assets);
      setPickerProjects(projects.projects || []);
    } catch (e: any) {
      if (req === pickerReqRef.current) notify(e.message, 'error');
    } finally { if (req === pickerReqRef.current) setPickerLoading(false); }
  }
  function confirmPicker() {
    const existing = new Map<number, AssetRef>();
    for (const r of formRef.current.references) if (r.assetId) existing.set(r.assetId, r);
    const refs: AssetRef[] = [];
    for (const id of pickerSelected) {
      const a = pickerAssets.find((x) => x.id === id);
      const ref = existing.get(id) || (a ? assetToRef(a) : null);
      if (ref) refs.push(ref);
    }
    const limit = modelRef.current?.maxRefs || 0;
    if (refs.length > limit) { notify(`该模型最多支持 ${limit} 张参考图`, 'error'); return; }
    updateForm({ references: refs });
    closePicker();
  }
  const togglePickerAsset = useCallback((id: number) => {
    setPickerSelected((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      const limit = modelRef.current?.maxRefs || 0;
      return prev.length >= limit ? prev : [...prev, id];
    });
  }, []);

  async function handleGenerate() {
    if (submitBusyRef.current || submitting) return;
    if (!channel || !model) { notify('暂无可用的图片生成渠道，请先到管理后台配置', 'error'); return; }
    if (form.prompt.trim().length < 2) { setPromptError(true); notify('请先写下画面描述，再开始生成', 'error'); promptRef.current?.focus(); return; }
    if (form.prompt.trim().length > 8000) { notify('画面描述不能超过 8000 个字符', 'error'); return; }
    if (model.supportsEdit && refsRequired && form.references.length === 0) { notify(`「${model.name}」至少需要一张参考图，请先上传或从资产库选择`, 'error'); return; }
    setPromptError(false);
    submitBusyRef.current = true;
    setSubmitting(true);
    try {
      const refs = model.supportsEdit ? form.references : [];
      const res = await post<{ generation: ImageGeneration }>('/image-generations', {
        channelId: channel.id, modelKey: model.key, prompt: form.prompt.trim(), resolution: isGif ? '1K' : form.resolution,
        ratio: isGif ? 'auto' : form.ratio, outputFormat: form.outputFormat, quality: form.quality, transparent: form.transparent, references: refs
      });
      pendingCreatedRef.current.set(res.generation.id, { gen: res.generation, at: Date.now() });
      setGenerations((prev) => {
        const next = [res.generation, ...prev.filter((g) => g.id !== res.generation.id)];
        historySigRef.current = imageGenerationListSignature(next);
        return next;
      });
      setStats((s) => ({ ...s, total: s.total + 1, active: s.active + (isActiveStatus(res.generation.status) ? 1 : 0) }));
      setSelectedId(res.generation.id);
      hadActiveRef.current = true;
      notify(`已提交到「${channel.name}」，图片生成过程会实时同步`);
      refreshUser();
    } catch (e: any) {
      notify(e.message || '提交失败', 'error');
      if (e.status === 402) refreshUser();
    } finally { submitBusyRef.current = false; setSubmitting(false); }
  }
  async function handleRetry(gen: ImageGeneration) {
    if (retryBusyRef.current) return;
    retryBusyRef.current = true;
    setBusyId(gen.id);
    try {
      const res = await post<{ generation: ImageGeneration }>(`/image-generations/${gen.id}/retry`);
      pendingCreatedRef.current.set(res.generation.id, { gen: res.generation, at: Date.now() });
      setGenerations((prev) => {
        const next = [res.generation, ...prev.filter((g) => g.id !== res.generation.id)];
        historySigRef.current = imageGenerationListSignature(next);
        return next;
      });
      const active = isActiveStatus(res.generation.status);
      setStats((s) => ({ ...s, total: s.total + 1, active: s.active + (active ? 1 : 0) }));
      setSelectedId(res.generation.id);
      hadActiveRef.current = true;
      notify('已按相同参数重新提交图片任务');
      refreshUser();
    } catch (e: any) { notify(e.message, 'error'); if (e.status === 402) refreshUser(); }
    finally { retryBusyRef.current = false; setBusyId(null); }
  }
  async function useAsReference(gen: ImageGeneration) {
    if (usingRef || usingRefBusyRef.current) return;
    if (gen.expiredAt || !gen.imageUrl) { notify('图片产物已过期或不可用，无法作为参考图载入', 'info'); return; }
    const curModel = modelRef.current;
    if (!curModel?.supportsEdit) { notify('当前模型仅支持文生图，请先切换到支持参考图的模型', 'info'); return; }
    const limit = curModel.maxRefs || 0;
    if (formRef.current.references.length >= limit) { notify(`已达到 ${limit} 张参考图上限`, 'info'); return; }
    usingRefBusyRef.current = true;
    setUsingRef(true);
    try {
      const res = await fetch(gen.imageUrl);
      if (!res.ok) throw new Error(`下载原图失败（${res.status}）`);
      const blob = await res.blob();
      const ext = gen.outputFormat === 'jpeg' ? 'jpg' : (gen.outputFormat || 'png');
      const file = new File([blob], `继续编辑-${gen.id.slice(-5)}.${ext}`, { type: blob.type || 'image/png' });
      const fd = new FormData();
      fd.append('file', file);
      fd.append('category', 'other');
      fd.append('name', `参考图 · ${shortPrompt(gen.prompt, 16)}`);
      const uploaded = await api<{ asset: Asset }>('/assets', { method: 'POST', body: fd });
      const { added } = addRefs([assetToRef(uploaded.asset)]);
      if (!added) return;
      updateForm({ prompt: '' });
      notify('已作为参考图加入，在左侧写下你想怎么修改');
      window.setTimeout(() => promptRef.current?.focus(), 80);
    } catch (e: any) { notify(`载入参考图失败：${e.message}`, 'error'); }
    finally { usingRefBusyRef.current = false; setUsingRef(false); }
  }

  const channelOptions = channels.map((c) => ({ value: c.id, label: c.name, tag: PROVIDER_SHORT[c.provider] || c.provider, sublabel: `${c.models.length} 个图片模型${c.id === defaultChannelId ? ' · 默认渠道' : ''}` }));
  const modelOptions = (channel?.models || []).map((m) => ({ value: m.key, label: m.name, sublabel: `${m.resolutions.join(' / ')} · ${m.supportsEdit ? `支持参考图${m.maxRefs ? `（最多 ${m.maxRefs} 张）` : ''}` : '文生图'}`, tag: m.key === 'nb-3-lowprice' ? '低价' : undefined }));
  const qualityOptions = (model?.qualityOptions?.length ? model.qualityOptions : ['auto', 'low', 'medium', 'high']).map((q) => ({ value: q, label: QUALITY_LABELS[q] || q, sublabel: q }));
  const pickerBuckets = useMemo(() => {
    const out = new Map<string, Asset[]>();
    for (const asset of pickerAssets) {
      const key = asset.projectId ? String(asset.projectId) : 'general';
      const bucket = out.get(key) || [];
      bucket.push(asset); out.set(key, bucket);
    }
    return out;
  }, [pickerAssets]);
  const pickerFolders = [
    ...pickerProjects.map((project) => ({ key: String(project.id), title: project.title, subtitle: `${project.genre} · 项目总文件夹` })),
    { key: 'general', title: '通用素材', subtitle: '根目录素材，可用于所有项目' }
  ].filter((folder) => !pickerSearch.trim() || folder.title.toLowerCase().includes(pickerSearch.trim().toLowerCase()));
  const pickerFolderAssets = pickerFolder ? pickerBuckets.get(pickerFolder) || [] : [];
  const pickerFiltered = pickerFolderAssets.filter((asset) => (pickerCategory === 'all' || asset.category === pickerCategory) && (!pickerSearch.trim() || `${asset.name} ${asset.description} ${asset.tags.join(' ')}`.toLowerCase().includes(pickerSearch.trim().toLowerCase())));
  const pickerCats = ['all', 'character', 'scene', 'prop', 'other'];
  const pickerFolderName = pickerFolder === 'general' ? '通用素材' : pickerProjects.find((project) => String(project.id) === pickerFolder)?.title || '';
  const formatLabel = FORMAT_LABELS[form.outputFormat] || form.outputFormat.toUpperCase();
  // GIF always runs in the backend-forced "auto" ratio, even on models that do not list it for still images.
  const ratioChoices = model?.ratios?.length
    ? (isGif && !model.ratios.includes('auto') ? ['auto', ...model.ratios] : model.ratios)
    : [];
  const selectGeneration = useCallback((id: string) => setSelectedId(id), []);
  const minuteBucket = Math.floor(Date.now() / 60000);

  if (loading) return <div className="page-loading"><Spinner size={24}/><span>正在布置图片工作台…</span></div>;

  return (
    <div className="page-container image-studio-page">
      <input ref={fileInputRef} type="file" hidden accept="image/*" multiple onChange={(e) => { handleRefFiles(e.target.files); e.target.value = ''; }}/>
      <div className="page-heading image-heading">
        <div>
          <div className="eyebrow">图片生成 · ZHENZHEN AI</div>
          <h1>把脑海里的画面，定格成一张好图</h1>
            <p>接入真真 AI 图片模型：Banana 3、Seedream 5.5（文生图 / 图生图）、Kling 4.0、Image 2.6、Qwen Image 2.1 与 Banana Pro，支持文生图和多图参考编辑。</p>
        </div>
        <div className="page-heading-actions">
          <div className="image-head-stats"><span><strong>{stats.succeeded}</strong> 已生成</span><i/><span><strong>{stats.active}</strong> 生成中</span><i/><span><strong>{channels.length}</strong> 可用渠道</span></div>
        </div>
      </div>

      {channels.length === 0 && (
        <div className="studio-notice warning"><AlertCircle size={17}/><div><strong>还没有可用的图片生成渠道</strong><span>请使用管理员账号登录，在「管理后台 → API 渠道」配置渠道并添加图片模型。</span></div></div>
      )}

      <div className="image-workspace">
        {/* left controls */}
        <section className="image-controls">
          <div className="image-panel card">
            <div className="image-card-head"><div><span className="step-no">01</span><div><h3>选择模型</h3><p>不同模型的画质、比例与参考图能力不同</p></div></div><Sparkles size={17}/></div>
            <label className="image-field"><span>API 渠道</span><SelectMenu value={form.channelId} onChange={handleChannelChange} options={channelOptions} placeholder="选择 API 渠道" ariaLabel="API 渠道" disabled={!channels.length}/></label>
            <label className="image-field"><span>图片模型</span><SelectMenu value={form.modelKey} onChange={handleModelChange} options={modelOptions} placeholder="选择图片模型" ariaLabel="图片模型" disabled={!channel}/></label>
            {model && (
              <div className="model-brief">
                <div className="model-brief-top"><span className={`provider-logo provider-${channel?.provider}`}>{PROVIDER_SHORT[channel?.provider || '']?.slice(0, 1) || 'Z'}</span><div><strong>{model.name}</strong><code>{model.id}</code></div></div>
                <p>{model.description}</p>
                <div className="model-cap-tags">
                  <span>{model.resolutions.join(' / ')}</span>
                  <span>{model.supportsEdit ? `参考图 ≤ ${model.maxRefs}` : '仅文生图'}</span>
                  {model.supportsTransparent && <span>透明背景</span>}
                  {model.supportsQuality && <span>多档画质</span>}
                </div>
              </div>
            )}
          </div>

          <div className="image-panel card">
            <div className="image-card-head"><div><span className="step-no">02</span><div><h3>画面规格</h3><p>画幅、分辨率与输出格式</p></div></div><Layers size={17}/></div>
            <div className="image-field">
              <span>画面比例 {isGif && <small>GIF 动图自动画幅</small>}</span>
              <div className={`image-ratio-grid ${ratioChoices.length > 10 ? 'many' : ''}`}>
                {ratioChoices.map((r) => (
                  <button key={r} type="button" aria-pressed={form.ratio === r} disabled={isGif && r !== 'auto'} className={`image-ratio-btn ${form.ratio === r ? 'is-active' : ''}`} onClick={() => updateForm({ ratio: r })} title={isGif && r !== 'auto' ? 'GIF 动图使用自适应画幅' : undefined}>
                    {r === 'auto' ? <span className="ratio-auto">A</span> : <span className={`ratio-glyph ${ratioGlyph(r)}`}/>}<b>{formatRatioLabel(r)}</b>
                  </button>
                ))}
              </div>
            </div>
            <div className="image-field">
              <span>输出分辨率 {isGif && <small>GIF 固定 1K</small>}</span>
              <div className="image-res-row">
                {(model?.resolutions || []).map((r) => (
                  <button key={r} type="button" disabled={isGif && r !== '1K'} title={isGif && r !== '1K' ? 'GIF 动图固定 1K 输出' : undefined} className={`image-res-btn ${form.resolution === r ? 'is-active' : ''}`} onClick={() => updateForm({ resolution: r })}><strong>{r}</strong><small>{RES_NOTES[r] || ''}</small></button>
                ))}
              </div>
            </div>
            <div className="image-spec-grid">
              <div className="image-field">
                <span>输出格式</span>
                <div className="format-pills">
                  {modelFormats.map((f) => {
                    const unavailable = f === 'gif' && !model?.resolutions.includes('1K');
                    return <button key={f} type="button" aria-pressed={form.outputFormat === f} disabled={unavailable} title={unavailable ? 'GIF 动图需要 1K 输出，当前模型不支持' : undefined} className={`format-pill ${form.outputFormat === f ? 'is-active' : ''}`} onClick={() => handleFormat(f)}>{FORMAT_LABELS[f] || f.toUpperCase()}</button>;
                  })}
                </div>
              </div>
              {model?.supportsQuality && (
                <div className="image-field">
                  <span>生成质量</span>
                  <SelectMenu value={form.quality || 'auto'} onChange={(v) => updateForm({ quality: String(v) })} options={qualityOptions} ariaLabel="生成质量"/>
                </div>
              )}
            </div>
            {model?.supportsTransparent && (
              <div className="image-switch-row">
                <div><strong>透明背景</strong><span>输出原生透明 PNG，方便二次排版与合成</span></div>
                <Switch checked={form.transparent} onChange={handleTransparent} label="透明背景"/>
              </div>
            )}
            {isGif && <div className="inline-tip"><Info size={13}/><span>GIF 动图以 1K 输出，画幅由模型自适应；2K / 4K 请切换为 PNG 或 JPG。</span></div>}
          </div>

          <div className="image-panel card">
            <div className="image-card-head">
              <div><span className="step-no">03</span><div><h3>参考图 <small>{model?.supportsEdit ? `${refsRequired ? '必填' : '可选'} · 最多 ${maxRefs} 张` : '当前模型不支持'}</small></h3><p>上传多张图进行编辑、融合或风格参考</p></div></div>
              {model?.supportsEdit && form.references.length > 0 && <button type="button" className="text-btn" onClick={() => updateForm({ references: [] })}><X size={13}/>清空</button>}
            </div>
            {!model?.supportsEdit ? (
              <div className="no-edit-note"><ImageIcon size={18}/><span>「{model?.name || '当前模型'}」是纯文生图模型，只需填写画面描述。切换其他模型可启用参考图编辑。</span></div>
            ) : (
              <>
                <div className="ref-upload-row">
                  <button type="button" className="image-upload-btn" onClick={() => fileInputRef.current?.click()} disabled={uploadingRef || form.references.length >= maxRefs}>
                    {uploadingRef ? <Spinner size={17}/> : <UploadCloud size={17}/>}<span>{uploadingRef ? '上传中…' : '上传参考图'}</span>
                  </button>
                  <button type="button" className="image-upload-btn secondary" onClick={openPicker} disabled={form.references.length >= maxRefs}><Images size={16}/><span>从资产库选择</span></button>
                </div>
                {form.references.length > 0 ? (
                  <div className="image-ref-grid">
                    {form.references.map((ref, i) => (
                      <div className="image-ref-card" key={`${ref.assetId || ref.url}-${i}`} title={ref.name}>
                        <RefMedia item={ref} iconSize={20} alt={ref.name}/>
                        <span className="image-ref-no">{i + 1}</span>
                        <button type="button" onClick={() => removeRef(i)} aria-label={`移除 ${ref.name}`}><X size={12}/></button>
                        <p>{ref.name}</p>
                      </div>
                    ))}
                    {form.references.length < maxRefs && (
                      <button type="button" className="image-ref-add" onClick={() => fileInputRef.current?.click()} disabled={uploadingRef}><Plus size={18}/><span>{uploadingRef ? '上传中…' : '继续添加'}</span></button>
                    )}
                  </div>
                ) : <p className="ref-empty-hint">{refsRequired ? `请上传 1–${maxRefs} 张参考图；在描述里用「图 1」「图 2」指代对应图片。` : '不添加参考图时为文生图；添加后可在描述里用「图 1」「图 2」指代对应图片。'}</p>}
                {model && ['gif', 'svg'].includes(form.outputFormat) && form.references.length > 0 && <div className="inline-tip warn"><Info size={13}/><span>{formatLabel} 输出如被渠道判定仅支持文生图，会自动返回提示，建议改用 PNG 进行参考图编辑。</span></div>}
              </>
            )}
          </div>

          <div className="image-panel card prompt-card image-prompt-card">
            <div className="image-card-head"><div><span className="step-no">04</span><div><h3>画面描述</h3><p>写清主体、场景、构图、光线与风格</p></div></div><div className="prompt-head-tools">{appliedStyle && <span className="style-trigger-chip"><span>{appliedStyle.name}</span><button type="button" title="清除预设风格" onClick={() => applyStyle(null)}><X size={11}/></button></span>}<button type="button" className="style-trigger-btn" onClick={() => setStylePickerOpen(true)}><Sparkles size={12}/>预设风格</button></div></div>
            <textarea
              ref={promptRef} className={`prompt-textarea image-prompt ${promptError ? 'has-error' : ''}`} rows={6} maxLength={8000} aria-label="画面描述" value={form.prompt}
              onChange={(e) => { updateForm({ prompt: e.target.value }); if (promptError && e.target.value.trim().length >= 2) setPromptError(false); }}
              onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') handleGenerate(); }}
              placeholder="例如：雨夜的旧港口，一位穿黑色风衣的年轻女人撑着伞站在灯塔下，镜头低机位，冷青与琥珀对比色，35mm 胶片颗粒，电影感构图……"
            />
            {promptError && <div className="field-error"><AlertCircle size={13}/>请填写画面描述后再生成</div>}
            <div className="image-prompt-tips">
              {PROMPT_CHIPS.map((c) => <button key={c} type="button" className="prompt-chip" onClick={() => updateForm({ prompt: form.prompt.trim() ? `${form.prompt.replace(/[，。；,\s]+$/, '')}，${c}` : c })}>+ {c}</button>)}
            </div>
          </div>

          <div className="image-generate-card">
            <div className="image-estimate">
              <div><span>预计消耗</span><strong>{price === 0 ? '本地演示 · 0 算力' : `${creditsCost} 算力 · ${creditsToYuan(creditsCost)}`}</strong></div>
              <small>{channel && model ? `${model.name} · ${isGif ? '1K' : form.resolution} · ${formatRatioLabel(isGif ? 'auto' : form.ratio)} · ${formatLabel}` : '请选择模型'}</small>
            </div>
            <button type="button" className="btn btn-primary btn-xl image-generate-btn" onClick={handleGenerate} disabled={submitting || !channel || !model}>
              {submitting ? <Spinner size={18}/> : <WandSparkles size={18}/>}<span>{submitting ? '正在提交…' : '生成图片'}</span>{!submitting && <kbd>Ctrl ↵</kbd>}
            </button>
            <p className="image-estimate-note">预估按渠道配置单价计算，实际扣费以贞贞 AI 渠道结算为准</p>
          </div>
        </section>

        {/* center result */}
        <section className="image-result-panel panel">
          <div className="image-result-head">
            <div><h2>生成结果</h2><p>{selected ? `${selected.channelName} · ${formatDateTime(selected.createdAt)}` : '你的图片会出现在这里'}</p></div>
            <div className="image-result-actions">
              {selected?.status === 'succeeded' && selected.imageUrl && !selected.expiredAt && (
                <>
                  <button type="button" className="btn btn-soft btn-sm" onClick={() => setSaveAssetImage(selected)}><Library size={14}/>保存到资产库</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => { copyText(selected.prompt).then(() => notify('画面描述已复制')).catch(() => notify('复制失败，请检查浏览器权限', 'error')); }}><Copy size={14}/>复制描述</button>
                  <a className="btn btn-secondary btn-sm" href={selected.imageUrl} target="_blank" rel="noreferrer"><ExternalLink size={14}/>查看原图</a>
                  <a className="btn btn-primary btn-sm" href={selected.imageUrl} download={`muguang-${selected.id}.${selected.outputFormat === 'jpeg' ? 'jpg' : selected.outputFormat}`}><Download size={14}/>下载{FORMAT_LABELS[selected.outputFormat] || selected.outputFormat?.toUpperCase()}</a>
                </>
              )}
            </div>
          </div>
          <div className={`image-stage ${selected?.transparent ? 'is-checker' : ''}`}>
            {!selected && (
              <div className="image-result-empty">
                <div className="result-empty-art"><span className="re-sheet a"/><span className="re-sheet b"/><span className="re-sheet c"/><span className="re-spark"><Sparkles size={22}/></span></div>
                <h3>第一张图，从一句描述开始</h3>
                <p>在左侧选好模型、画幅与分辨率，写下你想要的画面。<br/>也可以选一张参考图，让模型按你的想法修改。</p>
                <div className="image-example-row">
                  {STYLE_TIPS.map((tip) => (
                    <button key={tip.title} type="button" className="image-example-card" onClick={() => { updateForm({ prompt: tip.prompt }); setPromptError(false); promptRef.current?.focus(); }}>
                      <span className="image-example-icon"><Sparkles size={15}/></span><strong>{tip.title}</strong><small>{tip.desc}</small><em>套用示例<ArrowRight size={12}/></em>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {selected && isActiveStatus(selected.status) && (
              <div className="image-progress-view">
                <div className="image-progress-orb"><ProgressRing value={selected.progress} size={106} stroke={6} label={<><strong>{selected.progress || 0}%</strong><small>生成中</small></>}/></div>
                <h3>{selected.stage || '正在生成图片'}</h3>
                <p>任务已交给「{selected.modelName}」，完成后会自动保存到本机。<br/>可以离开页面，任务会在后台继续运行。</p>
                <div className="image-progress-meta"><span>{selected.resolution}</span><i/><span>{formatRatioLabel(selected.ratio)}</span><i/><span>{FORMAT_LABELS[selected.outputFormat] || selected.outputFormat.toUpperCase()}</span></div>
                <div className="image-progress-bar"><span style={{ width: `${Math.max(4, selected.progress || 0)}%` }}/></div>
                <small><Clock3 size={12}/>已等待约 {Math.max(1, Math.round((Date.now() - new Date(selected.createdAt).getTime()) / 1000))} 秒 · 生成过程每 3 秒自动同步</small>
              </div>
            )}
            {selected && selected.status === 'succeeded' && selected.imageUrl && !selected.expiredAt && (
              <div className="image-result-frame">
                <img key={selected.id} src={selected.imageUrl} alt={shortPrompt(selected.prompt, 40)} decoding="async"/>
                <div className="image-result-badge"><span className={`provider-badge provider-${selected.provider}`}>{PROVIDER_SHORT[selected.provider] || selected.provider}</span><span>{selected.modelName}</span></div>
                {selected.transparent && <span className="transparent-badge">透明 PNG</span>}
              </div>
            )}
            {selected && ['failed', 'canceled'].includes(selected.status) && (
              <div className="image-error-view">
                <span className="image-error-icon"><AlertCircle size={28}/></span>
                <h3>{selected.status === 'canceled' ? '这次生成已取消' : '这张图没有生成成功'}</h3>
                <p>{selected.status === 'canceled' ? '任务已取消，算力已退回。' : (selected.errorMessage || '渠道返回失败，请检查描述、参考图或稍后重试。')}</p>
                <button type="button" className="btn btn-primary" onClick={() => handleRetry(selected)} disabled={busyId === selected.id}>{busyId === selected.id ? <Spinner size={15}/> : <RotateCcw size={15}/>}按相同参数重试</button>
              </div>
            )}
            {selected && selected.status === 'succeeded' && (selected.expiredAt || !selected.imageUrl) && (
              <div className="image-result-empty" role="status">
                <span className="image-example-icon"><ImageIcon size={28}/></span>
                <h3>{selected.expiredAt ? '图片产物已过期' : '图片产物暂不可用'}</h3>
                <p>{selected.expiredAt ? '图片已按保留策略清理，任务仍保留为成功记录。提示词与参数可以继续复用。' : '任务已完成，当前没有可预览的图片文件。'}</p>
              </div>
            )}
          </div>
          {selected && (
            <div className="image-result-info">
              <div className="image-result-specs">
                <div><span>模型</span><strong>{selected.modelName}</strong></div>
                <div><span>画幅 / 分辨率</span><strong>{formatRatioLabel(selected.ratio)} · {selected.resolution}</strong></div>
                <div><span>尺寸</span><strong>{selected.status === 'succeeded' ? dimsLabel(selected) : '—'}</strong></div>
                <div><span>格式</span><strong>{FORMAT_LABELS[selected.outputFormat] || selected.outputFormat.toUpperCase()}{selected.transparent ? ' · 透明' : ''}</strong></div>
                <div><span>耗时</span><strong>{selected.elapsedMs ? `${(selected.elapsedMs / 1000).toFixed(1)} 秒` : '—'}</strong></div>
                <div><span>消耗</span><strong>{selected.creditsCharged ? `${selected.creditsCharged} 算力` : '未消耗'}{selected.refunded ? '（已退回）' : ''}</strong></div>
              </div>
              <div className="image-result-prompt"><span>画面描述</span><p>{selected.prompt}</p></div>
              {selected.references.length > 0 && (
                <div className="image-result-refs"><span>参考图</span><div>{selected.references.map((r, i) => <div key={i} title={r.name}><RefMedia item={r} iconSize={16} alt={r.name}/><b>图 {i + 1}</b></div>)}</div></div>
              )}
              {selected.status === 'succeeded' && model?.supportsEdit && (
                <div className="image-iterate-bar">
                  <div><strong><Pencil size={14}/>想在这张图的基础上继续改？</strong><span>把它作为参考图载入，再写一句修改指令即可继续编辑。</span></div>
                  <button type="button" className="btn btn-soft" onClick={() => useAsReference(selected)} disabled={usingRef || Boolean(selected.expiredAt) || !selected.imageUrl}>{usingRef ? <Spinner size={14}/> : <Layers size={15}/>}作为参考图继续编辑</button>
                </div>
              )}
              {selected.logs?.length > 0 && (
                <details className="image-log-details"><summary>查看任务日志（{selected.logs.length}）</summary><div>{selected.logs.map((log, i) => <p key={i} className={`level-${log.level}`}><span>{formatDateTime(log.at)}</span>{log.message}</p>)}</div></details>
              )}
            </div>
          )}
        </section>

        {/* right history */}
        <aside className="image-history-panel panel">
          <div className="image-history-head">
            <div><h3>图片记录</h3><span>共 {stats.total} 张 · {stats.succeeded} 张已完成</span></div>
            <button type="button" className="icon-btn soft" onClick={() => loadHistory()} title="刷新记录" aria-label="刷新记录"><RefreshCw size={14} className={historyLoading ? 'spin' : ''}/></button>
          </div>
          {historyLoading && generations.length === 0 ? <div className="history-loading"><Spinner size={16}/>加载图片记录…</div> : generations.length === 0 ? (
            <div className="image-history-empty"><span><ImageIcon size={22}/></span><p>还没有图片记录</p><small>生成第一张图后，会按时间保留在这里，随时回看与复用。</small></div>
          ) : (
            <div className="image-history-list">
              {generations.map((gen) => (
                <ImageHistoryItem key={gen.id} gen={gen} selected={selected?.id === gen.id} isAdmin={isAdmin} minuteBucket={minuteBucket} onSelect={selectGeneration} onDelete={requestDelete}/>
              ))}
            </div>
          )}
        </aside>
      </div>

      {pickerOpen && <Modal
        open onClose={closePicker} size="xl" title="从资产库选择参考图" subtitle={`选择 1–${maxRefs} 张图片作为编辑原图或多图参考；顺序即「图 1、图 2…」。`}
        footer={<><span className="picker-count">已选择 <strong>{pickerSelected.length}</strong> / {maxRefs} 张</span><button type="button" className="btn btn-secondary" onClick={closePicker}>取消</button><button type="button" className="btn btn-primary" onClick={confirmPicker} disabled={pickerLoading}><Check size={15}/>确认选择</button></>}
      >
        <div className="picker-toolbar">
          {pickerFolder ? <div className="picker-folder-crumb"><button type="button" className="btn btn-secondary btn-sm" onClick={() => { setPickerFolder(null); setPickerSearch(''); setPickerCategory('all'); }}><ArrowLeft size={13}/>全部项目文件夹</button><FolderOpen size={15}/><strong>{pickerFolderName}</strong></div> : <span className="picker-folder-crumb"><FolderOpen size={17}/><strong>项目总文件夹</strong></span>}
          <div className="search-box"><Search size={14}/><input value={pickerSearch} onChange={(event) => setPickerSearch(event.target.value)} placeholder={pickerFolder ? '在此文件夹搜索图片' : '搜索项目文件夹'} aria-label={pickerFolder ? '在此文件夹搜索图片' : '搜索项目文件夹'}/></div>
        </div>
        {pickerFolder && <div className="picker-toolbar"><div className="filter-tabs small">{pickerCats.map((c) => <button key={c} type="button" className={`filter-tab ${pickerCategory === c ? 'is-active' : ''}`} onClick={() => setPickerCategory(c)}>{CATEGORY_LABELS[c] || c}<small> {pickerFolderAssets.filter((asset) => c === 'all' || asset.category === c).length}</small></button>)}</div><span className="muted small">可跨文件夹选择，编号按点选顺序</span></div>}
        {pickerLoading ? <div className="page-loading inner"><Spinner size={22}/><span>正在加载资产库…</span></div> : !pickerFolder ? <div className="picker-folder-grid">
          {pickerFolders.map((folder) => {
            const images = pickerBuckets.get(folder.key) || [];
            const selectedCount = images.filter((asset) => pickerSelected.includes(asset.id)).length;
            return <button className="picker-folder-card" type="button" key={folder.key} onClick={() => { setPickerFolder(folder.key); setPickerSearch(''); setPickerCategory('all'); }}>
              <div className={`picker-folder-cover count-${Math.min(images.length, 4)}`}>{images.length ? images.slice(0, 4).map((asset) => <img key={asset.id} src={asset.thumbPath || asset.filePath} alt="" loading="lazy" decoding="async"/>) : <FolderOpen size={32}/>}<span><Folder size={13}/>项目文件夹</span></div>
              <div className="picker-folder-copy"><strong>{folder.title}</strong><small>{folder.subtitle}</small><span>{images.length} 张图片{selectedCount > 0 && <b>已选 {selectedCount}</b>}</span></div>
            </button>;
          })}
          {pickerFolders.length === 0 && <EmptyState compact icon={<FolderOpen size={24}/>} title="没有匹配的项目文件夹"/>}
        </div> : pickerFiltered.length === 0 ? <EmptyState compact icon={<Images size={24}/>} title="此文件夹没有匹配的图片" description="返回选择其他项目文件夹，或在资产库上传角色、场景和道具。"/> : (
          <div className="picker-grid image-picker-grid">
            {pickerFiltered.map((asset) => {
              const picked = pickerSelected.includes(asset.id);
              return <ImagePickerItem key={asset.id} asset={asset} picked={picked} order={picked ? pickerSelected.indexOf(asset.id) + 1 : 0} onToggle={togglePickerAsset}/>;
            })}
          </div>
        )}
      </Modal>}

      <ConfirmDialog open={isAdmin && Boolean(deleting)} title="删除图片记录" description={<>确定删除图片任务 #{deleting?.id.slice(-6)} 吗？本机保存的图片文件与缩略图会一并删除，此操作不可撤销。</>} confirmText="删除记录（仅管理员）" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>
      {stylePickerOpen && <StylePickerModal open onClose={() => setStylePickerOpen(false)} onApply={applyStyle} currentStyleId={appliedStyleId} targetLabel="画面描述"/>}
      <SaveImageAssetModal generation={saveAssetImage} onClose={() => setSaveAssetImage(null)}/>
    </div>
  );
}
