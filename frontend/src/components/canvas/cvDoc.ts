// language: TypeScript, file: frontend/src/components/canvas/cvDoc.ts
// Pure document helpers for the canvas: node geometry, bezier edges, graph layout, generation status and composer validation.
import type { AssetRef, Channel, VideoModel } from '../../types';
import { videoCreditsFor } from '../../videoPricing';
import type {
  CanvasDoc, CanvasEdge, CanvasFull, CanvasGroup, CanvasNode, CanvasNodeType, CanvasSummary, ComposerMode, ComposerState,
  FlatModel, GenStatus, Viewport, VideoMode,
} from './cvTypes';

export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 2.5;
export const NODE_HEADER_H = 30;
export const TEXT_WIDTH = 300;
export const MEDIA_WIDTH = 320;
export const LAYOUT_COL_GAP = 380;
export const LAYOUT_ROW_GAP = 40;
export const MAX_PROMPT_LEN = 8000;
export const UNDO_LIMIT = 50;

export const MODE_LABELS: Record<string, string> = {
  omniref: '全能参考',
  first_last: '首尾帧',
  text: '文生视频',
};

const NODE_LABELS: Record<CanvasNodeType, string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
  image_gen: '图片生成',
  video_gen: '视频生成',
  panorama: '全景图',
};

const NODE_TYPES: CanvasNodeType[] = ['text', 'image', 'video', 'audio', 'image_gen', 'video_gen', 'panorama'];

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

let uidCounter = 0;
export function uid(prefix: string): string {
  uidCounter = (uidCounter + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}_${uidCounter.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function nodeLabel(type: CanvasNodeType): string {
  return NODE_LABELS[type] || type;
}

export function nodeWidth(type: CanvasNodeType): number {
  return type === 'text' ? TEXT_WIDTH : MEDIA_WIDTH;
}

export function isGenNodeType(type: string): type is 'image_gen' | 'video_gen' {
  return type === 'image_gen' || type === 'video_gen';
}

export function isMediaNodeType(type: string): boolean {
  return type === 'image' || type === 'video' || type === 'audio' || type === 'panorama';
}

// Widest aspect ratio the model accepts — used by panorama (360°) generation, which needs the widest canvas.
export function widestRatio(ratios?: string[] | null): string {
  let best = '';
  let bestVal = 0;
  for (const r of ratios || []) {
    const v = aspectValue(r);
    if (v > bestVal) { bestVal = v; best = r; }
  }
  return best || (ratios && ratios[0]) || '16:9';
}

export function aspectValue(ratio?: string | null): number {
  if (!ratio) return 16 / 9;
  if (ratio === '自适应' || ratio === 'auto') return 16 / 9;
  const m = /^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/.exec(ratio.trim());
  if (!m) return 16 / 9;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!w || !h) return 16 / 9;
  return w / h;
}

export function ratioLabel(ratio?: string | null): string {
  if (!ratio) return '16:9';
  if (ratio === 'auto') return '自适应';
  return ratio;
}

// Approximate rendered card height, used for fit-view bounds and layered auto layout.
export function estimateNodeHeight(node: CanvasNode): number {
  if (node.type === 'text') return 240;
  if (node.type === 'audio') return 132;
  if (node.type === 'panorama') return 206;
  if (node.type === 'image' || node.type === 'video') return 268;
  if (node.type === 'image_gen' && node.panorama) return MEDIA_WIDTH / 2 + 150;
  const a = aspectValue(node.ratio);
  const boxH = a < 1 ? 320 : MEDIA_WIDTH / a;
  return boxH + 150;
}

// ---------- edges ----------

export function bezierDx(x1: number, x2: number): number {
  return clamp(Math.abs(x2 - x1) * 0.5, 40, 160);
}

export function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = bezierDx(x1, x2);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

export function bezierMid(x1: number, y1: number, x2: number, y2: number): { x: number; y: number } {
  const dx = bezierDx(x1, x2);
  const c1x = x1 + dx;
  const c2x = x2 - dx;
  return {
    x: (x1 + 3 * c1x + 3 * c2x + x2) / 8,
    y: (y1 + 3 * y1 + 3 * y2 + y2) / 8,
  };
}

export function nodeInputPoint(node: CanvasNode): { x: number; y: number } {
  return { x: node.x, y: node.y + NODE_HEADER_H };
}

export function nodeOutputPoint(node: CanvasNode): { x: number; y: number } {
  return { x: node.x + nodeWidth(node.type), y: node.y + NODE_HEADER_H };
}

export type ConnectCheck = { ok: boolean; reason?: 'self' | 'duplicate' | 'cycle' };

// Adding from -> to is legal only when to cannot already reach from through existing edges.
export function canConnect(edges: CanvasEdge[], from: string, to: string): ConnectCheck {
  if (!from || !to || from === to) return { ok: false, reason: 'self' };
  if (edges.some((e) => e.from === from && e.to === to)) return { ok: false, reason: 'duplicate' };
  const outgoing = new Map<string, string[]>();
  for (const e of edges) {
    const list = outgoing.get(e.from);
    if (list) list.push(e.to);
    else outgoing.set(e.from, [e.to]);
  }
  const stack: string[] = [to];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop() as string;
    if (cur === from) return { ok: false, reason: 'cycle' };
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of outgoing.get(cur) || []) stack.push(next);
  }
  return { ok: true };
}

// Layered left-to-right layout: roots at x=0, each node in the column of its longest-path depth.
export function layoutNodes(nodes: CanvasNode[], edges: CanvasEdge[]): CanvasNode[] {
  if (nodes.length === 0) return nodes;
  const ids = new Set(nodes.map((n) => n.id));
  const incoming = new Map<string, string[]>();
  for (const n of nodes) incoming.set(n.id, []);
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) continue;
    incoming.get(e.to)!.push(e.from);
  }
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const calcDepth = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let d = 0;
    for (const parent of incoming.get(id) || []) d = Math.max(d, calcDepth(parent) + 1);
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  const columns = new Map<number, CanvasNode[]>();
  for (const n of nodes) {
    const d = calcDepth(n.id);
    const col = columns.get(d);
    if (col) col.push(n);
    else columns.set(d, [n]);
  }
  const pos = new Map<string, { x: number; y: number }>();
  for (const [d, col] of columns) {
    let y = 0;
    for (const n of col) {
      pos.set(n.id, { x: d * LAYOUT_COL_GAP, y });
      y += estimateNodeHeight(n) + LAYOUT_ROW_GAP;
    }
  }
  return nodes.map((n) => {
    const p = pos.get(n.id);
    return p ? { ...n, x: p.x, y: p.y } : n;
  });
}

// ---------- document (de)serialization ----------

export function emptyViewport(): Viewport {
  return { x: 0, y: 0, zoom: 1 };
}

export function emptyDoc(): CanvasDoc {
  return { version: 1, nodes: [], edges: [], viewport: emptyViewport(), groups: [] };
}

function sanitizeNode(raw: unknown): CanvasNode | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  if (typeof r.type !== 'string' || !NODE_TYPES.includes(r.type as CanvasNodeType)) return null;
  const type = r.type as CanvasNodeType;
  const x = Number(r.x);
  const y = Number(r.y);
  const node: CanvasNode = { ...(r as unknown as CanvasNode), id: r.id, type, x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 };
  if (isGenNodeType(type)) {
    if (!node.genStatus) node.genStatus = node.genId ? normalizeGenStatus(undefined) : 'draft';
    else if (node.genStatus !== 'draft') node.genStatus = normalizeGenStatus(node.genStatus);
    // An active job without a pollable id can never finish — surface it as retryable instead of spinning forever.
    if ((node.genStatus === 'queued' || node.genStatus === 'processing') && (typeof node.genId !== 'string' || !node.genId)) {
      node.genStatus = 'failed';
      node.genError = '任务标识丢失，请重新生成';
    }
  }
  return node;
}

export function normalizeDoc(raw: unknown): CanvasDoc {
  let data: unknown = raw;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { data = null; }
  }
  if (!data || typeof data !== 'object') return emptyDoc();
  const obj = data as Record<string, unknown>;
  const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : [];
  const nodes: CanvasNode[] = [];
  const ids = new Set<string>();
  for (const rn of rawNodes) {
    const n = sanitizeNode(rn);
    if (n && !ids.has(n.id)) { ids.add(n.id); nodes.push(n); }
  }
  const rawEdges = Array.isArray(obj.edges) ? obj.edges : [];
  const edges: CanvasEdge[] = [];
  const edgeIds = new Set<string>();
  const edgeKeys = new Set<string>();
  for (const re of rawEdges) {
    if (!re || typeof re !== 'object') continue;
    const r = re as Record<string, unknown>;
    if (typeof r.from !== 'string' || typeof r.to !== 'string') continue;
    if (!ids.has(r.from) || !ids.has(r.to) || r.from === r.to) continue;
    const key = `${r.from}->${r.to}`;
    if (edgeKeys.has(key)) continue;
    let id = typeof r.id === 'string' && r.id ? r.id : uid('edge');
    if (edgeIds.has(id)) id = uid('edge');
    edgeIds.add(id);
    edgeKeys.add(key);
    edges.push({ id, from: r.from, to: r.to });
  }
  const rv = (obj.viewport && typeof obj.viewport === 'object' ? obj.viewport : {}) as Record<string, unknown>;
  const vx = Number(rv.x);
  const vy = Number(rv.y);
  const vz = Number(rv.zoom);
  const viewport: Viewport = {
    x: Number.isFinite(vx) ? vx : 0,
    y: Number.isFinite(vy) ? vy : 0,
    zoom: Number.isFinite(vz) && vz > 0 ? clamp(vz, MIN_ZOOM, MAX_ZOOM) : 1,
  };
  const rawGroups = Array.isArray(obj.groups) ? obj.groups : [];
  const groups: CanvasGroup[] = [];
  const groupIds = new Set<string>();
  const claimed = new Set<string>();
  for (const rg of rawGroups) {
    if (!rg || typeof rg !== 'object') continue;
    const r = rg as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id || groupIds.has(r.id)) continue;
    const mids: string[] = [];
    for (const m of Array.isArray(r.memberIds) ? r.memberIds : []) {
      if (typeof m !== 'string' || !ids.has(m) || claimed.has(m) || mids.includes(m)) continue;
      mids.push(m);
    }
    if (mids.length === 0) continue;
    for (const m of mids) claimed.add(m);
    groupIds.add(r.id);
    const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim().slice(0, 40) : '分组';
    groups.push({ id: r.id, title, memberIds: mids });
  }
  return { version: 1, nodes, edges, viewport, groups };
}

export function serializeDoc(nodes: CanvasNode[], edges: CanvasEdge[], viewport: Viewport, groups: CanvasGroup[] = []): CanvasDoc {
  return { version: 1, nodes, edges, viewport: { x: viewport.x, y: viewport.y, zoom: viewport.zoom }, groups };
}

export function summaryOf(canvas: CanvasFull): CanvasSummary {
  return {
    id: canvas.id,
    title: canvas.title,
    nodeCount: canvas.nodeCount ?? 0,
    edgeCount: canvas.edgeCount ?? 0,
    createdAt: canvas.createdAt,
    updatedAt: canvas.updatedAt,
  };
}

// ---------- generation status ----------

export function normalizeGenStatus(raw?: string | null): GenStatus {
  const s = String(raw || '').toLowerCase();
  if (s === 'draft') return 'draft';
  if (s === 'succeeded' || s === 'success' || s === 'completed' || s === 'complete' || s === 'done') return 'succeeded';
  if (s === 'failed' || s === 'failure' || s === 'error') return 'failed';
  if (s === 'canceled' || s === 'cancelled') return 'canceled';
  if (s === 'processing' || s === 'running' || s === 'in_progress') return 'processing';
  return 'queued';
}

export function isActiveGenStatus(status?: string | null): boolean {
  return status === 'queued' || status === 'processing';
}

// ---------- node -> reference ----------

export function refKey(ref: AssetRef): string {
  if (ref.assetId) return `asset:${ref.assetId}`;
  return `url:${ref.url || ref.filePath || ref.name || ''}`;
}

export function nodeToAssetRef(node: CanvasNode | null | undefined): AssetRef | null {
  if (!node) return null;
  if (node.type === 'image' || node.type === 'video' || node.type === 'audio' || node.type === 'panorama') {
    const url = node.url || '';
    if (!node.assetId && !url) return null;
    const mediaType = node.type === 'panorama' ? 'image' : node.type;
    return {
      assetId: node.assetId,
      name: node.name || (node.type === 'image' || node.type === 'panorama' ? (node.type === 'panorama' ? '全景图' : '图片') : node.type === 'video' ? '视频' : '音频'),
      mediaType,
      category: node.category,
      filePath: url,
      url,
      thumbPath: node.thumbPath || '',
      mime: node.mime,
      size: node.size,
    };
  }
  if (node.type === 'image_gen' && node.genStatus === 'succeeded') {
    const url = node.imageUrl || node.thumbUrl || '';
    if (!node.assetId && !url) return null;
    return { assetId: node.assetId, name: node.name || node.title || '图片生成', mediaType: 'image', url, filePath: url, thumbPath: node.thumbUrl || '' };
  }
  if (node.type === 'video_gen' && node.genStatus === 'succeeded') {
    const url = node.videoUrl || '';
    if (!node.assetId && !url) return null;
    return { assetId: node.assetId, name: node.name || node.title || '视频生成', mediaType: 'video', url, filePath: url, thumbPath: node.thumbUrl || '' };
  }
  return null;
}

// Upstream media flowing into a generation node through incoming edges.
export function upstreamRefs(nodes: CanvasNode[], edges: CanvasEdge[], nodeId: string): AssetRef[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: AssetRef[] = [];
  const seen = new Set<string>();
  for (const e of edges) {
    if (e.to !== nodeId) continue;
    const src = byId.get(e.from);
    if (!src) continue;
    if (isMediaNodeType(src.type) || (isGenNodeType(src.type) && src.genStatus === 'succeeded')) {
      const ref = nodeToAssetRef(src);
      if (!ref) continue;
      const key = refKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

// ---------- models / composer ----------

export function flatModels(channels: import('../../types').Channel[], mode: ComposerMode): FlatModel[] {
  const out: FlatModel[] = [];
  for (const ch of channels || []) {
    if (!ch || ch.enabled === false) continue;
    for (const m of ch.models || []) {
      if (!m || !m.key) continue;
      const isImage = m.kind === 'image';
      if (mode === 'image' ? !isImage : isImage) continue;
      out.push({ value: `${ch.id}::${m.key}`, channelId: ch.id, model: m });
    }
  }
  return out;
}

export function autoPickVideoMode(modes: string[], refCount: number): VideoMode | '' {
  if (!modes || modes.length === 0) return '';
  if (refCount === 0) {
    if (modes.includes('text')) return 'text';
    if (modes.includes('omniref')) return 'omniref';
    if (modes.includes('first_last')) return 'first_last';
    return (modes[0] as VideoMode) || '';
  }
  if (modes.includes('omniref')) return 'omniref';
  if (modes.includes('first_last')) return 'first_last';
  return (modes[0] as VideoMode) || '';
}

export function pickModelDefaults(model: VideoModel, mode: ComposerMode, prev?: Partial<ComposerState>): Partial<ComposerState> {
  if (mode === 'image') {
    const formats = model.outputFormats?.length ? model.outputFormats : ['png'];
    let format = prev?.outputFormat && formats.includes(prev.outputFormat) ? prev.outputFormat : (formats.includes('png') ? 'png' : formats[0]);
    const resolution = prev?.resolution && model.resolutions.includes(prev.resolution)
      ? prev.resolution
      : (model.resolutions.includes('1K') ? '1K' : (model.resolutions[0] || '1K'));
    const preferred = prev?.panorama ? ['21:9', '16:9', '4:3'] : ['3:4', '1:1', '9:16', '16:9'];
    const ratio = prev?.panorama
      ? widestRatio(model.ratios)
      : prev?.ratio && model.ratios.includes(prev.ratio)
      ? prev.ratio
      : (preferred.find((r) => model.ratios.includes(r)) || model.ratios[0] || '1:1');
    const qualityOpts = model.qualityOptions?.length ? model.qualityOptions : ['auto', 'low', 'medium', 'high'];
    const quality = model.supportsQuality ? (prev?.quality && qualityOpts.includes(prev.quality) ? prev.quality : 'auto') : '';
    const transparent = Boolean(model.supportsTransparent && prev?.transparent && formats.includes('png'));
    if (transparent && format !== 'png') format = 'png';
    return { resolution, ratio, outputFormat: format || 'png', quality, transparent };
  }
  const resolution = prev?.resolution && model.resolutions.includes(prev.resolution) ? prev.resolution : (model.resolutions[0] || '');
  const preferredRatios = ['16:9', '9:16', '1:1'];
  const ratio = prev?.ratio && model.ratios.includes(prev.ratio)
    ? prev.ratio
    : (preferredRatios.find((r) => model.ratios.includes(r)) || model.ratios[0] || '16:9');
  const duration = prev?.duration && model.durations.includes(prev.duration) ? prev.duration : (model.durations[0] || 5);
  return { resolution, ratio, duration };
}

export function imageCredits(model: VideoModel, resolution: string): number {
  const price = Number(model.priceByResolution?.[resolution] ?? model.price ?? 0);
  return Math.ceil((Number.isFinite(price) ? price : 0) * 100);
}

// Resolution-aware (pricePerSecondByResolution wins), mirrors backend mediaVideoPriceWithVideoRef
// via videoPricing.ts. hasVideoRef selects the reference-video tier on models that publish one.
export function videoCredits(model: VideoModel, duration: number, resolution?: string | null, hasVideoRef = false): number {
  return videoCreditsFor(model, duration, resolution, hasVideoRef);
}

export interface ComposerCheck {
  hint: string;
  canSubmit: boolean;
  costCredits: number;
}

/** Image generation count: clamped to 1..4, defaults to 1 when absent or invalid. */
export function effectiveImageCount(count?: number): number {
  const n = Number(count ?? 1);
  if (!Number.isFinite(n)) return 1;
  return Math.min(4, Math.max(1, Math.round(n)));
}

export function checkComposer(c: ComposerState, model: VideoModel | null, hasModels: boolean): ComposerCheck {
  if (!model) {
    return { hint: hasModels ? '请选择可用模型' : '暂无可用模型，请先在管理后台配置渠道', canSubmit: false, costCredits: 0 };
  }
  const promptOk = c.prompt.trim().length >= 2;
  const imgRefs = c.refs.filter((r) => r.mediaType === 'image');
  if (c.mode === 'image') {
    // Single cost site for image mode: N images cost N × per-image credits (video stays 1×).
    const cost = imageCredits(model, c.resolution) * effectiveImageCount(c.count);
    if (imgRefs.length > 0) {
      const max = Math.max(0, model.maxRefs ?? 0);
      if (!model.supportsEdit || max === 0) return { hint: '当前模型不支持参考图编辑', canSubmit: false, costCredits: cost };
      if (imgRefs.length > max) return { hint: `当前模型最多支持 ${max} 张参考图`, canSubmit: false, costCredits: cost };
    }
    if (!promptOk) return { hint: '', canSubmit: false, costCredits: cost };
    return { hint: '', canSubmit: true, costCredits: cost };
  }
  const dur = Number(c.duration) || 0;
  const modes = model.modes || [];
  let effectiveRefs: AssetRef[] = c.refs;
  if (c.videoMode === 'omniref') {
    // omniref sends every reference upstream, so a video clip switches the model to its reference-video tier.
  } else if (c.videoMode === 'first_last') {
    effectiveRefs = imgRefs.slice(0, 2);
  } else {
    effectiveRefs = [];
  }
  const hasVideoRef = c.videoMode === 'omniref' && effectiveRefs.some((r) => r.mediaType === 'video');
  const cost = videoCredits(model, dur, c.resolution, hasVideoRef);
  if (!c.videoMode || !modes.includes(c.videoMode)) return { hint: '当前模型不支持所选生成模式', canSubmit: false, costCredits: cost };
  if (c.videoMode === 'omniref') {
    if (c.refs.length < 1) return { hint: '全能参考模式至少需要 1 个参考素材', canSubmit: false, costCredits: cost };
  } else if (c.videoMode === 'first_last') {
    if (imgRefs.length < 1) return { hint: '首尾帧模式需要 1–2 张图片参考', canSubmit: false, costCredits: cost };
  }
  if (c.videoMode !== 'text' && typeof model.maxRefs === 'number' && model.maxRefs > 0 && effectiveRefs.length > model.maxRefs) {
    return { hint: `当前模型最多支持 ${model.maxRefs} 个参考素材`, canSubmit: false, costCredits: cost };
  }
  if (!model.durations.includes(dur)) return { hint: '当前模型不支持所选时长', canSubmit: false, costCredits: cost };
  if (!model.ratios.includes(c.ratio)) return { hint: '当前模型不支持所选画幅', canSubmit: false, costCredits: cost };
  if (!model.resolutions.includes(c.resolution)) return { hint: '当前模型不支持所选分辨率', canSubmit: false, costCredits: cost };
  if (!promptOk) return { hint: '', canSubmit: false, costCredits: cost };
  return { hint: '', canSubmit: true, costCredits: cost };
}

export function createDefaultComposer(mode: ComposerMode = 'image'): ComposerState {
  return {
    mode, prompt: '', refs: [], channelId: 0, modelKey: '', videoMode: '', ratio: '', resolution: '',
    duration: 5, outputFormat: 'png', quality: '', transparent: false, panorama: false,
  };
}

// Keeps the composer consistent with the loaded channels: valid model for the mode (edit-capable when
// image refs exist), valid params, and an effective video mode.
export function reconcileComposer(c: ComposerState, channels: Channel[]): ComposerState {
  if (!channels || channels.length === 0) return c;
  const list = flatModels(channels, c.mode);
  let next = c;
  let sel = list.find((f) => f.channelId === c.channelId && f.model.key === c.modelKey) || null;
  if (!sel) {
    const imgRefs = c.refs.filter((r) => r.mediaType === 'image').length;
    if (c.mode === 'image' && imgRefs > 0) sel = list.find((f) => f.model.supportsEdit) || null;
    if (!sel) sel = list[0] || null;
    if (!sel) {
      return c.channelId === 0 && c.modelKey === '' ? c : { ...c, channelId: 0, modelKey: '' };
    }
    next = { ...c, channelId: sel.channelId, modelKey: sel.model.key, ...pickModelDefaults(sel.model, c.mode, c) };
  }
  if (next.mode === 'image') {
    const imgRefs = next.refs.filter((r) => r.mediaType === 'image').length;
    if (imgRefs > 0 && !sel.model.supportsEdit) {
      const editable = list.find((f) => f.model.supportsEdit);
      if (editable) {
        sel = editable;
        next = { ...next, channelId: editable.channelId, modelKey: editable.model.key, ...pickModelDefaults(editable.model, 'image', next) };
      }
    }
    const patch: Partial<ComposerState> = {};
    if (next.quality && !sel.model.supportsQuality) patch.quality = '';
    if (next.transparent && !sel.model.supportsTransparent) patch.transparent = false;
    if (next.panorama) {
      const widest = widestRatio(sel.model.ratios);
      if (widest && next.ratio !== widest) patch.ratio = widest;
    }
    if (Object.keys(patch).length) next = { ...next, ...patch };
  } else {
    const modes = sel.model.modes || [];
    const auto = autoPickVideoMode(modes, next.refs.length);
    if (!next.videoMode || !modes.includes(next.videoMode)) next = { ...next, videoMode: auto };
  }
  return next;
}

// ---------- per-node composer ----------

export function composerModeForNode(type: CanvasNodeType): ComposerMode {
  if (type === 'video_gen' || type === 'video' || type === 'audio') return 'video';
  return 'image';
}

// Default composer draft for a node: generation nodes inherit their stored settings, media nodes carry
// themselves as the first reference, text nodes seed the prompt from their content.
export function buildNodeComposer(node: CanvasNode, channels: Channel[]): ComposerState {
  const mode = composerModeForNode(node.type);
  let c = createDefaultComposer(mode);
  if (isGenNodeType(node.type)) {
    const hit = flatModels(channels, mode).find((f) => f.channelId === node.channelId && f.model.key === node.modelKey);
    if (hit) c = { ...c, channelId: hit.channelId, modelKey: hit.model.key };
    if (node.references && node.references.length > 0) c = { ...c, refs: clone(node.references) };
    if (node.type === 'image_gen' && node.panorama) c = { ...c, panorama: true };
    c = reconcileComposer(c, channels);
    c.prompt = (node.prompt || '').slice(0, MAX_PROMPT_LEN);
    const model = flatModels(channels, mode).find((f) => f.channelId === c.channelId && f.model.key === c.modelKey)?.model;
    if (model) {
      if (node.ratio && model.ratios.includes(node.ratio) && !(c.panorama)) c.ratio = node.ratio;
      if (node.resolution && model.resolutions.includes(node.resolution)) c.resolution = node.resolution;
      if (mode === 'video') {
        if (node.duration && model.durations.includes(node.duration)) c.duration = node.duration;
        if (node.mode && (model.modes || []).includes(node.mode)) c.videoMode = node.mode as VideoMode;
      } else if (node.outputFormat && (model.outputFormats || []).includes(node.outputFormat)) {
        c.outputFormat = node.outputFormat;
      }
    }
    return c;
  }
  if (isMediaNodeType(node.type)) {
    const ref = nodeToAssetRef(node);
    if (ref) c = { ...c, refs: [ref] };
    return reconcileComposer(c, channels);
  }
  if (node.type === 'text') {
    c.prompt = (node.text || '').trim().slice(0, MAX_PROMPT_LEN);
    return reconcileComposer(c, channels);
  }
  return c;
}

// Upstream materials flowing into a node through incoming edges: auto-included on submit and offered as @ mentions.
export function composerUpstreamRefs(nodes: CanvasNode[], edges: CanvasEdge[], nodeId: string): AssetRef[] {
  return upstreamRefs(nodes, edges, nodeId);
}

// Where the composer attaches under a node, in world coordinates.
export function composerAnchorTop(node: CanvasNode): number {
  return node.y + estimateNodeHeight(node) + 14;
}

export function composerWidth(node: CanvasNode): number {
  return Math.round(Math.max(460, Math.min(680, nodeWidth(node.type) * 2)));
}

// ---------- misc ----------

export function errorMessage(e: unknown, fallback: string): string {
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message?: unknown }).message;
    if (typeof m === 'string' && m.trim()) return m;
  }
  return fallback;
}

export function clockString(d: Date): string {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function clockSeconds(d: Date): string {
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${clockString(d)}:${ss}`;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  return Boolean(el.closest('input, textarea, select, [contenteditable="true"]'));
}

export function extFromMime(mime: string | undefined, mediaType: string): string {
  const m = (mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('webm')) return 'webm';
  if (m.includes('quicktime')) return 'mov';
  if (m.includes('mp4')) return mediaType === 'audio' ? 'm4a' : 'mp4';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('wav')) return 'wav';
  if (m.includes('ogg')) return 'ogg';
  if (mediaType === 'video') return 'mp4';
  if (mediaType === 'audio') return 'mp3';
  return 'png';
}
