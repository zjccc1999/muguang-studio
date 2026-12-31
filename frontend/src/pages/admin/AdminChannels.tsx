import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle, Cable, Check, CheckCircle2, ChevronDown, Eye, KeyRound, Plus,
  PlugZap, Save, Settings2, ShieldCheck, Star, Trash2, Zap
} from 'lucide-react';
import { api, patch, post } from '../../api';
import { useApp } from '../../context';
import { ConfirmDialog, Field, Modal, SelectMenu, Spinner, Switch } from '../../components/ui';
import { useAdminDelete } from '../../components/useAdminDelete';
import type { Channel, VideoModel } from '../../types';
import { PROVIDER_LABELS, PROVIDER_SHORT } from '../../constants';
import { formatDateTime, timeAgo } from '../../utils';
import { videoBilledPerVideo, videoRefTierConfigured } from '../../videoPricing';
import {
  ARK_PRESET, DEMO_IMAGE_MODEL, DEMO_VIDEO_MODEL, OPENAI_PRESET, SEEDANCE_VIDEO_MODELS, ZHENZHEN_IMAGE_MODELS
} from '../../presets';
import '../../styles/admin.css';

const HAPPYWAN_PRESET: VideoModel = {
  kind: 'video', key: 'happywan-standard-r2v', id: 'happywan-standard-r2v', name: 'HappyWan Standard · 参考生视频',
  description: '默认视频模型 · 参考图 / 视频 / 音频生视频 · 9:16 · 最高 1080P（支持 4K 超分）· 4–45 秒',
  durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 45], resolutions: ['480P', '720P', '1080P', '4K'],
  ratios: ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'], modes: ['omniref'], supportsAudio: true, pricePerSecond: 0.25,
  pricePerSecondByResolution: { '480P': 0.15, '720P': 0.25, '1080P': 0.425, '4K': 0.916666 }
};
const VIDEO_RES = ['480P', '720P', '1080P', '2K', '4K'];
const VIDEO_RATIOS = ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'];
const VIDEO_MODES = ['omniref', 'first_last', 'text'];
const IMAGE_RES = ['1K', '1.5K', '2K', '4K', '8K'];
const IMAGE_RATIOS = ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'];
const IMAGE_FORMATS = ['png', 'jpeg', 'webp', 'gif', 'svg'];
const QUALITY_OPTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODE_SHORT: Record<string, string> = { omniref: '全能参考', first_last: '首尾帧', text: '文生视频' };
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

interface ChannelForm {
  name: string; provider: string; baseUrl: string; apiKey: string; clearApiKey: boolean;
  enabled: boolean; isDefault: boolean; priority: number; concurrencyLimit: number; timeoutSeconds: number;
  proxyUrl: string; notes: string;
}

function blankChannelForm(): ChannelForm {
  return { name: '', provider: 'seedance', baseUrl: '', apiKey: '', clearApiKey: false, enabled: true, isDefault: false, priority: 10, concurrencyLimit: 3, timeoutSeconds: 1800, proxyUrl: '', notes: '' };
}
function blankVideoModel(): VideoModel {
  return { kind: 'video', key: '', id: '', name: '新视频模型', description: '', durations: [4, 5, 8, 10], resolutions: ['720P', '1080P'], ratios: ['9:16', '16:9', '自适应'], modes: ['omniref', 'first_last', 'text'], supportsAudio: true, pricePerSecond: 0.3 };
}
function blankImageModel(): VideoModel {
  return { kind: 'image', key: '', id: '', name: '新图片模型', description: '', resolutions: ['1K', '2K'], ratios: ['1:1', '3:4', '16:9', '9:16'], supportsEdit: true, maxRefs: 4, outputFormats: ['png', 'jpeg'], supportsTransparent: false, supportsQuality: false, qualityOptions: ['auto', 'low', 'medium', 'high'], price: 0.1, priceByResolution: { '1K': 0.1, '2K': 0.2 }, durations: [], modes: [], supportsAudio: false, pricePerSecond: 0 };
}

function CheckPills({ options, values, onChange, labels }: { options: string[]; values: string[]; onChange: (next: string[]) => void; labels?: Record<string, string> }) {
  return (
    <div className="check-pills">
      {options.map((opt) => {
        const on = (values || []).includes(opt);
        return <button type="button" key={opt} className={`check-pill ${on ? 'is-on' : ''}`} onClick={() => onChange(on ? values.filter((v) => v !== opt) : [...values, opt])}>{on && <Check size={11}/>}{labels?.[opt] || (opt === 'auto' ? '自适应' : opt === 'jpeg' ? 'JPG' : opt.toUpperCase())}</button>;
      })}
    </div>
  );
}

function VideoModelEditor({ model, index, onChange, onRemove }: { model: VideoModel; index: number; onChange: (m: VideoModel) => void; onRemove: () => void }) {
  const set = (p: Partial<VideoModel>) => onChange({ ...model, ...p });
  const resList = model.resolutions || [];
  const perVideo = videoBilledPerVideo(model);
  const rateMap = perVideo ? (model.pricePerVideoByResolution || {}) : (model.pricePerSecondByResolution || {});
  const baseRate = perVideo ? (model.pricePerVideo || 0) : (model.pricePerSecond || 0);
  const unitLabel = perVideo ? '¥/条' : '¥/秒';
  const refTierOn = !perVideo && videoRefTierConfigured(model);
  const refRateMap = model.pricePerSecondByResolutionWithVideoRef || {};
  const refBaseRate = model.pricePerSecondWithVideoRef ?? 0;
  const toggleRefTier = (on: boolean) => {
    const next: VideoModel = { ...model };
    if (!on) {
      delete next.pricePerSecondWithVideoRef;
      delete next.pricePerSecondByResolutionWithVideoRef;
      onChange(next);
      return;
    }
    next.pricePerSecondWithVideoRef = refBaseRate || baseRate;
    next.pricePerSecondByResolutionWithVideoRef = Object.fromEntries(
      resList.map((r) => [r, refRateMap[r] ?? (model.pricePerSecondByResolution?.[r] ?? baseRate)]),
    );
    onChange(next);
  };
  const switchBilling = (unit: 'second' | 'video') => {
    const next: VideoModel = { ...model };
    delete next.billingUnit;
    delete next.pricePerVideo;
    delete next.pricePerVideoByResolution;
    if (unit === 'video') {
      // 按条计费只有单一单价，参考视频档不适用。
      delete next.pricePerSecondWithVideoRef;
      delete next.pricePerSecondByResolutionWithVideoRef;
      next.billingUnit = 'video';
      next.pricePerVideo = model.pricePerVideo ?? 1;
      next.pricePerVideoByResolution = model.pricePerVideoByResolution || {};
    } else if (!next.pricePerSecond) {
      next.pricePerSecond = 0.3;
    }
    onChange(next);
  };
  return (
    <div className="model-editor">
      <div className="model-editor-head">
        <div><span className="model-editor-no">V{index + 1}</span><strong>{model.name || '未命名视频模型'}</strong>{model.key === 'happywan-standard-r2v' && <em className="mini-badge accent">默认</em>}</div>
        <button type="button" className="icon-btn soft danger-hover" onClick={onRemove} title="移除模型"><Trash2 size={14}/></button>
      </div>
      <div className="form-grid-3">
        <Field label="显示名称" required><input className="input" value={model.name} onChange={(e) => set({ name: e.target.value })} placeholder="例如：HappyWan Standard"/></Field>
        <Field label="模型标识 Key" hint="站内唯一，供前端保存使用"><input className="input" value={model.key} onChange={(e) => set({ key: e.target.value })} placeholder="happywan-standard-r2v"/></Field>
        <Field label="API 模型 ID" hint="{task} 自动替换为 t2v / i2v / multi"><input className="input mono-input" value={model.id} onChange={(e) => set({ id: e.target.value })} placeholder="happywan-standard-r2v"/></Field>
      </div>
      <div className="form-grid-2">
        <Field label="可选时长（秒，逗号分隔）"><input className="input" value={(model.durations || []).join(', ')} onChange={(e) => set({ durations: e.target.value.split(/[,，\s]+/).map((n) => Number.parseInt(n, 10)).filter((n) => Number.isFinite(n) && n > 0) })} placeholder="4, 5, 8, 10, 15"/></Field>
        {perVideo
          ? <Field label="默认每条单价（元 / 条）" hint="按条计费：生成一条视频收一次费，时长不影响价格；未单独设置的分辨率回落到此价"><input className="input" type="number" min={0} step={0.001} value={model.pricePerVideo ?? 0} onChange={(e) => set({ pricePerVideo: Number(e.target.value) || 0 })}/></Field>
          : <Field label="默认每秒单价（元 / 秒）" hint="未单独设置的分辨率回落到此价；仅用于算力预估，实际以渠道账单为准"><input className="input" type="number" min={0} step={0.001} value={model.pricePerSecond} onChange={(e) => set({ pricePerSecond: Number(e.target.value) || 0 })}/></Field>}
      </div>
      <div className="model-check-row"><span>计费方式</span>
        <div className="check-pills">
          <button type="button" className={`check-pill ${!perVideo ? 'is-on' : ''}`} onClick={() => switchBilling('second')}>{!perVideo && <Check size={11}/>}按秒计费</button>
          <button type="button" className={`check-pill ${perVideo ? 'is-on' : ''}`} onClick={() => switchBilling('video')}>{perVideo && <Check size={11}/>}按条计费</button>
        </div>
      </div>
      <div className="model-check-row"><span>支持分辨率</span><CheckPills options={VIDEO_RES} values={resList} onChange={(v) => set({ resolutions: v })}/></div>
      <div className="model-price-grid">
        {resList.map((r) => (
          <label key={r}><span>{r} 单价 {unitLabel}</span><input className="input" type="number" min={0} step={0.001} value={rateMap[r] ?? baseRate} onChange={(e) => {
            const nextVal = Number(e.target.value) || 0;
            if (perVideo) set({ pricePerVideoByResolution: { ...rateMap, [r]: nextVal } });
            else set({ pricePerSecondByResolution: { ...rateMap, [r]: nextVal } });
          }}/></label>
        ))}
        {!resList.length && <small className="muted">先勾选支持的分辨率，再按分辨率设置{perVideo ? '每条' : '每秒'}单价。</small>}
      </div>
      {!perVideo && (
        <>
          <div className="model-check-row"><span>参考视频价</span>
            <div className="check-pills">
              <button type="button" className={`check-pill ${!refTierOn ? 'is-on' : ''}`} onClick={() => toggleRefTier(false)}>{!refTierOn && <Check size={11}/>}统一价</button>
              <button type="button" className={`check-pill ${refTierOn ? 'is-on' : ''}`} onClick={() => toggleRefTier(true)}>{refTierOn && <Check size={11}/>}含参考视频单独计价</button>
            </div>
          </div>
          {refTierOn && (
            <>
              <Field label="参考视频默认每秒单价（元 / 秒）" hint="全能参考模式带参考视频时使用；未单独设置的分辨率回落到此价"><input className="input" type="number" min={0} step={0.001} value={refBaseRate} onChange={(e) => set({ pricePerSecondWithVideoRef: Number(e.target.value) || 0 })}/></Field>
              <div className="model-price-grid">
                {resList.map((r) => (
                  <label key={r}><span>{r} 视频参考单价 ¥/秒</span><input className="input" type="number" min={0} step={0.001} value={refRateMap[r] ?? refBaseRate} onChange={(e) => set({ pricePerSecondByResolutionWithVideoRef: { ...refRateMap, [r]: Number(e.target.value) || 0 } })}/></label>
                ))}
              </div>
            </>
          )}
        </>
      )}
      <div className="model-check-row"><span>支持画幅</span><CheckPills options={VIDEO_RATIOS} values={model.ratios || []} onChange={(v) => set({ ratios: v })}/></div>
      <div className="model-check-row"><span>创作模式</span><CheckPills options={VIDEO_MODES} values={model.modes || []} onChange={(v) => set({ modes: v })} labels={MODE_SHORT}/></div>
      <Field label="模型说明（可选）"><input className="input" value={model.description || ''} onChange={(e) => set({ description: e.target.value })} placeholder="显示在创作台模型简介中的说明"/></Field>
    </div>
  );
}

function ImageModelEditor({ model, index, onChange, onRemove }: { model: VideoModel; index: number; onChange: (m: VideoModel) => void; onRemove: () => void }) {
  const set = (p: Partial<VideoModel>) => onChange({ ...model, ...p });
  const resList = model.resolutions || [];
  const priceMap = model.priceByResolution || {};
  return (
    <div className="model-editor image-editor">
      <div className="model-editor-head">
        <div><span className="model-editor-no image">I{index + 1}</span><strong>{model.name || '未命名图片模型'}</strong>{model.key === 'image-2.6-lowprice' && <em className="mini-badge image">GIF</em>}</div>
        <button type="button" className="icon-btn soft danger-hover" onClick={onRemove} title="移除模型"><Trash2 size={14}/></button>
      </div>
      <div className="form-grid-3">
        <Field label="显示名称" required><input className="input" value={model.name} onChange={(e) => set({ name: e.target.value })} placeholder="例如：Banana 3 低价版"/></Field>
        <Field label="模型标识 Key"><input className="input" value={model.key} onChange={(e) => set({ key: e.target.value })} placeholder="nb-3-lowprice"/></Field>
        <Field label="API 模型 ID" hint="提交给贞贞图片接口的完整模型 ID"><input className="input mono-input" value={model.id} onChange={(e) => set({ id: e.target.value })} placeholder="zhenzhen-image-nb-3-lowprice"/></Field>
      </div>
      <Field label="模型说明（可选）"><input className="input" value={model.description || ''} onChange={(e) => set({ description: e.target.value })} placeholder="显示在图片生成工作台的模型简介"/></Field>
      <div className="model-check-row"><span>支持分辨率</span><CheckPills options={IMAGE_RES} values={resList} onChange={(v) => set({ resolutions: v })}/></div>
      <div className="model-price-grid">
        {resList.map((r) => (
          <label key={r}><span>{r} 单价 ¥</span><input className="input" type="number" min={0} step={0.001} value={priceMap[r] ?? model.price ?? 0} onChange={(e) => set({ priceByResolution: { ...priceMap, [r]: Number(e.target.value) || 0 } })}/></label>
        ))}
        {!resList.length && <small className="muted">先勾选支持的分辨率，再设置每张参考单价。</small>}
      </div>
      <div className="model-check-row"><span>支持画幅</span><CheckPills options={IMAGE_RATIOS} values={model.ratios || []} onChange={(v) => set({ ratios: v })}/></div>
      <div className="model-check-row"><span>输出格式</span><CheckPills options={IMAGE_FORMATS} values={model.outputFormats || ['png']} onChange={(v) => set({ outputFormats: v.length ? v : ['png'] })}/></div>
      <div className="image-cap-row">
        <div className="inline-switch-card"><div><strong>参考图编辑</strong><span>允许上传图片编辑 / 多图参考</span></div><Switch checked={Boolean(model.supportsEdit)} onChange={(v) => set({ supportsEdit: v, maxRefs: v ? (model.maxRefs || 4) : 0 })}/></div>
        {model.supportsEdit && <label className="mini-number-field"><span>最多参考图</span><input className="input" type="number" min={1} max={30} value={model.maxRefs || 4} onChange={(e) => set({ maxRefs: Math.max(1, Math.min(30, Number(e.target.value) || 1)) })}/></label>}
        <div className="inline-switch-card"><div><strong>透明背景</strong><span>支持原生透明 PNG</span></div><Switch checked={Boolean(model.supportsTransparent)} onChange={(v) => set({ supportsTransparent: v })}/></div>
        <div className="inline-switch-card"><div><strong>多档画质</strong><span>如低 / 中 / 高 / 极致</span></div><Switch checked={Boolean(model.supportsQuality)} onChange={(v) => set({ supportsQuality: v, qualityOptions: model.qualityOptions?.length ? model.qualityOptions : ['auto', 'low', 'medium', 'high'] })}/></div>
      </div>
      {model.supportsQuality && <div className="model-check-row"><span>画质档位</span><CheckPills options={QUALITY_OPTS} values={model.qualityOptions || []} onChange={(v) => set({ qualityOptions: v.length ? v : ['auto'] })}/></div>}
    </div>
  );
}

interface PresetDef { key: string; label: string; hint: string; name: string; provider: string; baseUrl: string; notes: string; videoModels: VideoModel[]; imageModels: VideoModel[] }
const PRESETS: PresetDef[] = [
  { key: 'zhenzhen', label: '真真 AI · 视频 + 图片', hint: `HappyWan + Seedance + ${ZHENZHEN_IMAGE_MODELS.length} 个图片模型`, name: '真真 AI · Seedance', provider: 'seedance', baseUrl: 'https://api.seedance.nz', notes: 'Seedance / HappyWan 视频与真真图片模型统一渠道，使用 /v1/videos、/v1/video/generations 与 /v1/image/generations 接口。', videoModels: [HAPPYWAN_PRESET, ...SEEDANCE_VIDEO_MODELS], imageModels: ZHENZHEN_IMAGE_MODELS },
  { key: 'ark', label: 'Ark / XRouter 兼容', hint: 'Seedance 火山方舟协议', name: ARK_PRESET.name, provider: ARK_PRESET.provider, baseUrl: ARK_PRESET.baseUrl, notes: ARK_PRESET.notes, videoModels: ARK_PRESET.models, imageModels: [] },
  { key: 'openai', label: 'OpenAI Videos 兼容', hint: '/v1/videos 风格接口', name: OPENAI_PRESET.name, provider: OPENAI_PRESET.provider, baseUrl: OPENAI_PRESET.baseUrl, notes: OPENAI_PRESET.notes, videoModels: OPENAI_PRESET.models, imageModels: [] },
  { key: 'demo', label: '本地演示通道', hint: '不调用外部 AI，用于体验流程', name: '本地演示通道', provider: 'demo', baseUrl: '', notes: '本地 FFmpeg / 海报合成，不调用外部 AI 模型。', videoModels: [DEMO_VIDEO_MODEL], imageModels: [DEMO_IMAGE_MODEL] }
];

export default function AdminChannels() {
  const { notify } = useApp();
  const [channels, setChannels] = useState<Channel[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Channel | null>(null);
  const [form, setForm] = useState<ChannelForm>(blankChannelForm());
  const [videoModels, setVideoModels] = useState<VideoModel[]>([]);
  const [imageModels, setImageModels] = useState<VideoModel[]>([]);
  const [activeTab, setActiveTab] = useState<'video' | 'image'>('video');
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testBusy, setTestBusy] = useState<number | null>(null);
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const [presetOpen, setPresetOpen] = useState(false);
  const savingRef = useRef(false);
  const testRef = useRef<number | null>(null);
  const toggleRef = useRef<number | null>(null);

  async function load() {
    try { const res = await api<{ channels: Channel[] }>('/admin/channels'); setChannels(res.channels); }
    catch (e: any) { notify(e.message, 'error'); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  function openCreate() {
    setEditing(null); setForm(blankChannelForm()); setVideoModels([]); setImageModels([]); setActiveTab('video'); setShowKey(false); setPresetOpen(false); setModalOpen(true);
  }
  function openEdit(ch: Channel) {
    setEditing(ch);
    setForm({ name: ch.name, provider: ch.provider, baseUrl: ch.baseUrl, apiKey: '', clearApiKey: false, enabled: ch.enabled, isDefault: ch.isDefault, priority: ch.priority, concurrencyLimit: ch.concurrencyLimit, timeoutSeconds: ch.timeoutSeconds, proxyUrl: ch.proxyUrl || '', notes: ch.notes || '' });
    const all = clone(ch.models || []);
    setVideoModels(all.filter((m) => (m.kind || 'video') === 'video'));
    setImageModels(all.filter((m) => m.kind === 'image'));
    setActiveTab(all.some((m) => m.kind === 'image') && !all.some((m) => (m.kind || 'video') === 'video') ? 'image' : 'video');
    setShowKey(false); setPresetOpen(false); setModalOpen(true);
  }
  function applyPreset(p: PresetDef) {
    setForm((f) => ({ ...f, name: p.name, provider: p.provider, baseUrl: p.baseUrl, notes: p.notes }));
    setVideoModels(clone(p.videoModels)); setImageModels(clone(p.imageModels));
    setActiveTab(p.videoModels.length ? 'video' : 'image'); setPresetOpen(false);
    notify(`已套用「${p.label}」模板，请核对 Base URL、API Key 与模型 ID`, 'info');
  }
  function updateVideo(index: number, model: VideoModel) { setVideoModels((list) => list.map((m, i) => i === index ? model : m)); }
  function updateImage(index: number, model: VideoModel) { setImageModels((list) => list.map((m, i) => i === index ? model : m)); }

  async function save() {
    if (savingRef.current) return;
    if (!form.name.trim()) { notify('请填写渠道名称', 'error'); return; }
    if (form.provider !== 'demo' && !/^https?:\/\//i.test(form.baseUrl.trim())) { notify('Base URL 需以 http:// 或 https:// 开头', 'error'); return; }
    if (videoModels.length + imageModels.length === 0) { notify('至少需要配置一个视频模型或图片模型', 'error'); return; }
    for (const m of videoModels) { if (!m.name?.trim() || !m.id?.trim()) { notify('视频模型需要填写显示名称与 API 模型 ID', 'error'); return; } if (!m.durations?.length || !m.resolutions?.length || !m.ratios?.length || !m.modes?.length) { notify(`视频模型「${m.name || m.id}」的时长、分辨率、画幅、模式不能为空`, 'error'); return; } }
    for (const m of imageModels) { if (!m.name?.trim() || !m.id?.trim()) { notify('图片模型需要填写显示名称与 API 模型 ID', 'error'); return; } if (!m.resolutions?.length || !m.ratios?.length || !m.outputFormats?.length) { notify(`图片模型「${m.name || m.id}」的分辨率、画幅、输出格式不能为空`, 'error'); return; } }
    const combined = [...videoModels.map((m) => ({ ...m, kind: 'video', key: (m.key || m.id).trim(), id: m.id.trim(), name: m.name.trim() })), ...imageModels.map((m) => ({ ...m, kind: 'image', key: (m.key || m.id).trim(), id: m.id.trim(), name: m.name.trim() }))];
    const keys = new Set<string>();
    for (const m of combined) { if (keys.has(m.key)) { notify(`模型标识重复：${m.key}`, 'error'); return; } keys.add(m.key); }
    savingRef.current = true;
    setSaving(true);
    try {
      const payload: any = { ...form, name: form.name.trim(), baseUrl: form.provider === 'demo' ? '' : form.baseUrl.trim(), models: combined };
      if (!payload.apiKey) delete payload.apiKey;
      if (form.provider === 'demo') payload.apiKey = '';
      await (editing ? patch<{ channel: Channel }>(`/admin/channels/${editing.id}`, payload) : post<{ channel: Channel }>('/admin/channels', payload));
      notify(editing ? '渠道配置已保存' : 'API 渠道已创建');
      setModalOpen(false); await load();
    } catch (e: any) { notify(e.message, 'error'); }
    finally { savingRef.current = false; setSaving(false); }
  }
  async function test(ch: Channel) {
    if (testRef.current !== null) return;
    testRef.current = ch.id;
    setTestBusy(ch.id);
    try {
      const res = await post<{ ok: boolean; message: string; channel: Channel }>(`/admin/channels/${ch.id}/test`);
      setChannels((list) => list.map((c) => c.id === ch.id ? res.channel : c));
      notify(res.message, res.ok ? 'success' : 'error');
    } catch (e: any) { notify(e.message, 'error'); }
    finally { testRef.current = null; setTestBusy(null); }
  }
  async function toggleEnabled(ch: Channel, enabled: boolean) {
    if (toggleRef.current !== null) return;
    toggleRef.current = ch.id;
    setTogglingId(ch.id);
    try { await patch(`/admin/channels/${ch.id}`, { enabled }); notify(`${ch.name} 已${enabled ? '启用' : '停用'}`); await load(); }
    catch (e: any) { notify(e.message, 'error'); }
    finally { toggleRef.current = null; setTogglingId(null); }
  }
  async function makeDefault(ch: Channel) {
    try { await patch(`/admin/channels/${ch.id}`, { isDefault: true }); notify(`已将「${ch.name}」设为默认渠道`); await load(); }
    catch (e: any) { notify(e.message, 'error'); }
  }
  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<Channel>({
    path: (ch) => `/admin/channels/${ch.id}`,
    successMessage: (ch) => `已删除渠道「${ch.name}」`,
    onDeleted: async () => { await load(); }
  });

  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>正在加载 API 渠道…</span></div>;
  return (
    <div className="admin-page">
      <div className="admin-action-row">
        <div className="admin-info-strip"><ShieldCheck size={17}/><div><strong>仅管理员可配置 API 链接与密钥</strong><span>普通创作者看不到本页面；API Key 使用 AES-256-GCM 加密保存在本机，页面不会回显完整密钥。</span></div></div>
        <button type="button" className="btn btn-primary" onClick={openCreate}><Plus size={16}/>新增 API 渠道</button>
      </div>

      <div className="channel-list">
        {channels.map((ch) => {
          const vCount = ch.models.filter((m) => (m.kind || 'video') === 'video').length;
          const iCount = ch.models.filter((m) => m.kind === 'image').length;
          return (
            <article className={`admin-channel-card ${ch.isDefault ? 'is-default' : ''} ${!ch.enabled ? 'is-disabled' : ''}`} key={ch.id}>
              <div className="channel-card-main">
                <div className={`channel-logo provider-${ch.provider}`}><span>{PROVIDER_SHORT[ch.provider]?.slice(0, 2) || 'AI'}</span></div>
                <div className="channel-card-info">
                  <div className="channel-name-line">
                    <h3>{ch.name}</h3>
                    {ch.isDefault && <span className="default-chip"><Star size={11} fill="currentColor"/>默认渠道</span>}
                    <span className="provider-chip">{PROVIDER_LABELS[ch.provider] || ch.provider}</span>
                    {!ch.enabled && <span className="disabled-chip">已停用</span>}
                  </div>
                  <div className="channel-endpoint-line">
                    <span className="mono">{ch.provider === 'demo' ? '本地渲染 · 无需 Base URL' : ch.baseUrl}</span>
                    <i/>
                    <span className="key-line"><KeyRound size={12}/>{ch.hasApiKey ? `API Key ${ch.apiKeyHint}` : '未配置 API Key'}</span>
                  </div>
                  <div className="channel-model-chips">
                    <span className="model-kind-label video">视频 {vCount}</span>
                    {ch.models.filter((m) => (m.kind || 'video') === 'video').slice(0, 5).map((m) => <span key={m.key} className="channel-model-chip video" title={m.id}>{m.name}</span>)}
                    {vCount > 5 && <span className="channel-model-more">+{vCount - 5}</span>}
                    {iCount > 0 && <>
                      <span className="model-kind-label image">图片 {iCount}</span>
                      {ch.models.filter((m) => m.kind === 'image').slice(0, 4).map((m) => <span key={m.key} className="channel-model-chip image" title={m.id}>{m.name}</span>)}
                      {iCount > 4 && <span className="channel-model-more">+{iCount - 4}</span>}
                    </>}
                  </div>
                </div>
                <div className="channel-enable-col">
                  <Switch checked={ch.enabled} onChange={(v) => toggleEnabled(ch, v)} disabled={togglingId === ch.id} label="启用渠道"/>
                  <span>{ch.enabled ? '已启用' : '已停用'}</span>
                </div>
              </div>
              <div className="channel-card-foot">
                <div className={`channel-test-line ${ch.lastTestOk === true ? 'ok' : ch.lastTestOk === false ? 'fail' : ''}`}>
                  {ch.lastTestOk === true ? <CheckCircle2 size={14}/> : ch.lastTestOk === false ? <AlertCircle size={14}/> : <PlugZap size={14}/>}
                  <span>{ch.lastTestMessage || '尚未测试连接'}</span>
                  {ch.lastTestAt && <small>{timeAgo(ch.lastTestAt)}</small>}
                  {ch.walletBalance !== null && ch.walletBalance !== undefined && ch.provider === 'seedance' && <em>钱包余额 ¥{Number(ch.walletBalance).toFixed(2)}</em>}
                </div>
                <div className="channel-card-actions">
                  {!ch.isDefault && ch.enabled && <button type="button" className="btn btn-ghost btn-sm" onClick={() => makeDefault(ch)}><Star size={14}/>设为默认</button>}
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => test(ch)} disabled={testBusy === ch.id}>{testBusy === ch.id ? <Spinner size={14}/> : <Zap size={14}/>}测试连接</button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => openEdit(ch)}><Settings2 size={14}/>编辑配置</button>
                  {isAdmin && <button type="button" className="icon-btn soft danger-hover" onClick={() => requestDelete(ch)} title="删除渠道（仅管理员）" aria-label={`删除渠道 ${ch.name}`}><Trash2 size={15}/></button>}
                </div>
              </div>
              <div className="channel-card-meta">
                <span>并发上限 {ch.concurrencyLimit}</span><i/><span>超时 {ch.timeoutSeconds}s</span><i/><span>优先级 {ch.priority}</span><i/><span>更新于 {formatDateTime(ch.updatedAt)}</span>
              </div>
            </article>
          );
        })}
        {channels.length === 0 && <div className="panel"><div className="admin-empty"><Cable size={26}/><h3>还没有 API 渠道</h3><p>新增一个渠道，填入 Base URL 与 API Key 后即可开始生成。</p><button type="button" className="btn btn-primary" onClick={openCreate}>新增 API 渠道</button></div></div>}
      </div>

      <Modal
        open={modalOpen} onClose={saving ? () => {} : () => setModalOpen(false)} size="xl"
        title={editing ? `编辑渠道 · ${editing.name}` : '新增 API 渠道'} subtitle="配置 Base URL、API Key 以及该渠道支持的视频模型与图片模型。"
        footer={<><span className="modal-foot-note"><ShieldCheck size={13}/>API Key 加密存储，不会在页面中回显</span><button type="button" className="btn btn-secondary" onClick={() => setModalOpen(false)} disabled={saving}>取消</button><button type="button" className="btn btn-primary" onClick={save} disabled={saving}>{saving ? <Spinner size={15}/> : <Save size={15}/>}保存渠道配置</button></>}
      >
        <div className="channel-modal">
          <div className="preset-bar">
            <div><strong>快速套用模板</strong><span>会替换当前表单里的名称、地址与模型列表，API Key 需自行填写</span></div>
            <div className="preset-dropdown">
              <button type="button" className="btn btn-soft" onClick={() => setPresetOpen((v) => !v)}><Zap size={15}/>套用渠道模板<ChevronDown size={14}/></button>
              {presetOpen && (
                <div className="preset-menu">
                  {PRESETS.map((p) => (
                    <button type="button" key={p.key} onClick={() => applyPreset(p)}><div><strong>{p.label}</strong><span>{p.hint}</span></div><em>{p.videoModels.length} 视频 · {p.imageModels.length} 图片</em></button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="channel-basic-grid">
            <Field label="渠道名称" required><input className="input" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="例如：真真 AI · Seedance"/></Field>
            <Field label="渠道协议" required hint="决定提交和轮询的接口格式">
              <SelectMenu value={form.provider} onChange={(v) => setForm((f) => ({ ...f, provider: String(v) }))} options={Object.entries(PROVIDER_LABELS).map(([value, label]) => ({ value, label }))}/>
            </Field>
            <Field label="Base URL" required hint="只填到域名或 /v1，不要带 /videos、/images 等具体路径">
              <input className="input mono-input" value={form.baseUrl} onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))} placeholder={form.provider === 'demo' ? '本地演示通道无需填写' : 'https://api.seedance.nz'} disabled={form.provider === 'demo'}/>
            </Field>
            <Field label="API Key" required={!editing && form.provider !== 'demo'} hint={editing ? `当前已保存：${editing.apiKeyHint || '未配置'}；留空表示不修改` : '只保存在服务端，不返回给浏览器'}>
              <div className="input-with-action">
                <input className="input mono-input" type={showKey ? 'text' : 'password'} autoComplete="off" value={form.apiKey} onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value, clearApiKey: false }))} placeholder={form.provider === 'demo' ? '本地演示通道无需 Key' : editing?.hasApiKey ? '留空保持当前 Key；输入新值则替换' : 'sk-...'} disabled={form.provider === 'demo'}/>
                <button type="button" className="input-tail-btn" onClick={() => setShowKey((v) => !v)} aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}><Eye size={16}/></button>
              </div>
              {editing?.hasApiKey && form.provider !== 'demo' && <label className="clear-key-check"><input type="checkbox" checked={form.clearApiKey} onChange={(e) => setForm((f) => ({ ...f, clearApiKey: e.target.checked, apiKey: e.target.checked ? '' : f.apiKey }))}/>清除已保存的 API Key</label>}
            </Field>
          </div>
          <div className="channel-advanced-grid">
            <Field label="并发上限"><input className="input" type="number" min={1} max={20} value={form.concurrencyLimit} onChange={(e) => setForm((f) => ({ ...f, concurrencyLimit: Number(e.target.value) || 1 }))}/></Field>
            <Field label="任务超时（秒）"><input className="input" type="number" min={60} max={86400} value={form.timeoutSeconds} onChange={(e) => setForm((f) => ({ ...f, timeoutSeconds: Number(e.target.value) || 1800 }))}/></Field>
            <Field label="优先级（越小越靠前）"><input className="input" type="number" value={form.priority} onChange={(e) => setForm((f) => ({ ...f, priority: Number(e.target.value) || 10 }))}/></Field>
            <Field label="渠道代理（可选）" hint="留空则使用系统设置中的出站代理"><input className="input" value={form.proxyUrl} onChange={(e) => setForm((f) => ({ ...f, proxyUrl: e.target.value }))} placeholder="http://127.0.0.1:7890"/></Field>
          </div>
          <div className="channel-switch-row">
            <div className="inline-switch-card"><div><strong>启用该渠道</strong><span>停用后前台创作台与图片生成不再显示</span></div><Switch checked={form.enabled} onChange={(v) => setForm((f) => ({ ...f, enabled: v }))}/></div>
            <div className="inline-switch-card"><div><strong>设为默认渠道</strong><span>新片段与图片生成优先使用</span></div><Switch checked={form.isDefault} onChange={(v) => setForm((f) => ({ ...f, isDefault: v }))}/></div>
          </div>
          <Field label="渠道备注（可选）"><textarea className="input textarea" rows={2} value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} placeholder="接口限制、计费说明或注意事项"/></Field>
          <div className="channel-models-section">
            <div className="channel-model-tabs">
              <button type="button" className={activeTab === 'video' ? 'is-active' : ''} onClick={() => setActiveTab('video')}><span className="tab-dot video"/>视频模型<em>{videoModels.length}</em></button>
              <button type="button" className={activeTab === 'image' ? 'is-active' : ''} onClick={() => setActiveTab('image')}><span className="tab-dot image"/>图片模型<em>{imageModels.length}</em></button>
              <span className="channel-models-hint">{activeTab === 'video' ? '用于短剧创作台，按分集 / 片段生成视频' : '用于「图片生成」工作台，支持文生图与参考图编辑'}</span>
            </div>
            {activeTab === 'video' ? (
              <div className="model-editor-list">
                {videoModels.map((m, i) => <VideoModelEditor key={i} model={m} index={i} onChange={(next) => updateVideo(i, next)} onRemove={() => setVideoModels((list) => list.filter((_, idx) => idx !== i))}/>)}
                {videoModels.length === 0 && <div className="model-empty-note">还没有视频模型。Seedance 等渠道可以只配置图片模型，也可点击下方添加视频模型。</div>}
                <button type="button" className="btn btn-secondary add-model-btn" onClick={() => setVideoModels((list) => [...list, blankVideoModel()])}><Plus size={15}/>添加视频模型</button>
              </div>
            ) : (
              <div className="model-editor-list">
                {imageModels.map((m, i) => <ImageModelEditor key={i} model={m} index={i} onChange={(next) => updateImage(i, next)} onRemove={() => setImageModels((list) => list.filter((_, idx) => idx !== i))}/>)}
                {imageModels.length === 0 && <div className="model-empty-note">还没有图片模型。可一键套用「真真 AI · 视频 + 图片」模板，自动带入 Banana 3、Seedream 5.5、Qwen Image、Image 2.6 与 Banana Pro 七个模型。</div>}
                <button type="button" className="btn btn-secondary add-model-btn" onClick={() => setImageModels((list) => [...list, blankImageModel()])}><Plus size={15}/>添加图片模型</button>
              </div>
            )}
          </div>
        </div>
      </Modal>
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除 API 渠道" description={<>确定删除「{deleting?.name}」吗？该渠道的 API Key 与模型配置会一并删除，历史任务不受影响，但进行中的任务将失败并退回算力。</>} confirmText="确认删除" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
    </div>
  );
}
