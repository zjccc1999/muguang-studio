// language: TypeScript, file: frontend/src/components/canvas/cvTypes.ts
// Shared canvas document / composer / generation types for the 幕光 Studio 2.0 infinite canvas.
import type { AssetRef } from '../../types';

export type CanvasNodeType = 'text' | 'image' | 'video' | 'audio' | 'image_gen' | 'video_gen' | 'panorama';
export type GenNodeType = 'image_gen' | 'video_gen';
export type ComposerMode = 'image' | 'video';
export type VideoMode = 'text' | 'omniref' | 'first_last';
export type GenStatus = 'draft' | 'queued' | 'processing' | 'succeeded' | 'failed' | 'canceled';
export type SaveState = 'saved' | 'dirty' | 'saving';
export type CvTool = 'select' | 'hand';
export type AssetFilterType = 'all' | 'image' | 'video' | 'audio';
export type UploadTarget = 'nodes' | 'refs' | 'assets';

export interface CanvasNode {
  id: string;
  type: CanvasNodeType;
  x: number;
  y: number;
  title?: string;
  // text node
  text?: string;
  // media node (image / video / audio)
  assetId?: number;
  url?: string;
  thumbPath?: string;
  name?: string;
  mediaType?: string;
  // panorama: a 2:1 equirectangular image viewed in 360°; also flags image_gen nodes that should render as panorama
  panorama?: boolean;
  category?: string;
  mime?: string;
  size?: number;
  width?: number;
  height?: number;
  // generation nodes (image_gen / video_gen)
  genId?: string;
  genKind?: ComposerMode;
  genStatus?: GenStatus;
  genProgress?: number;
  genStage?: string;
  genError?: string;
  imageUrl?: string;
  videoUrl?: string;
  thumbUrl?: string;
  prompt?: string;
  negativePrompt?: string;
  mode?: string;
  ratio?: string;
  resolution?: string;
  duration?: number;
  outputFormat?: string;
  quality?: string;
  transparent?: boolean;
  channelId?: number;
  modelKey?: string;
  modelName?: string;
  costCredits?: number;
  references?: AssetRef[];
  createdAt?: string;
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasGroup {
  id: string;
  title: string;
  memberIds: string[];
}

export interface CanvasDoc {
  version: 1;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: Viewport;
  groups: CanvasGroup[];
}

export interface CanvasSummary {
  id: string;
  title: string;
  nodeCount: number;
  edgeCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CanvasFull extends CanvasSummary {
  data?: unknown;
}

export interface ComposerState {
  mode: ComposerMode;
  prompt: string;
  refs: AssetRef[];
  channelId: number | null;
  modelKey: string;
  videoMode: VideoMode | '';
  ratio: string;
  resolution: string;
  duration: number;
  outputFormat: string;
  quality: string;
  transparent: boolean;
  /** 全景 360° 模式：仅 image 模式有效，比例锁定为模型允许的最宽画幅 */
  panorama?: boolean;
  /** 图片生成数量（1–4，缺省 1）；视频模式忽略，固定每次 1 条 */
  count?: number;
}

export interface FlatModel {
  value: string;
  channelId: number;
  model: import('../../types').VideoModel;
}

export interface AgentLogEntry {
  at: string;
  text: string;
}

export interface DrawerState {
  kind: 'assets' | 'templates' | 'agent';
  pickMode: boolean;
  initialType: AssetFilterType;
  hint: string;
  nonce: number;
}

export interface TempLink {
  from: string;
  x: number;
  y: number;
}

export interface HubCounts {
  text: number;
  image: number;
  video: number;
  audio: number;
  assets: number;
  templates: number;
}
