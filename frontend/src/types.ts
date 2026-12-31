export type Role = 'admin' | 'creator';

export interface User {
  id: number;
  uuid: string;
  name: string;
  email: string;
  role: Role;
  status: 'active' | 'disabled';
  credits: number;
  avatarColor: string;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string | null;
  lastLoginIp?: string;
  projectCount?: number;
  generationCount?: number;
}

export interface VideoModel {
  kind?: 'video' | 'image';
  key: string;
  id: string;
  name: string;
  description?: string;
  durations: number[];
  resolutions: string[];
  ratios: string[];
  modes: string[];
  supportsAudio: boolean;
  pricePerSecond: number;
  /** Per-resolution CNY per-second overrides (keys upper-case, e.g. "720P"). Falls back to pricePerSecond. */
  pricePerSecondByResolution?: Record<string, number>;
  /** Flat CNY per second when a generation includes a reference video (视频参考档). Absent = same as pricePerSecond. */
  pricePerSecondWithVideoRef?: number;
  /** Per-resolution CNY per-second overrides for generations that include a reference video. Falls back to pricePerSecondWithVideoRef. */
  pricePerSecondByResolutionWithVideoRef?: Record<string, number>;
  /** "video" = one flat CNY price per generated video (按条, duration-independent); otherwise per second. */
  billingUnit?: 'second' | 'video' | string;
  /** Flat CNY price per generated video when billingUnit is "video". */
  pricePerVideo?: number;
  /** Per-resolution CNY per-video overrides (keys upper-case). Falls back to pricePerVideo. */
  pricePerVideoByResolution?: Record<string, number>;
  supportsEdit?: boolean;
  maxRefs?: number;
  outputFormats?: string[];
  supportsTransparent?: boolean;
  supportsQuality?: boolean;
  qualityOptions?: string[];
  price?: number;
  priceByResolution?: Record<string, number>;
}

export interface Channel {
  id: number;
  name: string;
  provider: string;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyHint: string;
  models: VideoModel[];
  enabled: boolean;
  isDefault: boolean;
  priority: number;
  concurrencyLimit: number;
  timeoutSeconds: number;
  proxyUrl: string;
  notes: string;
  walletBalance?: number | null;
  lastTestAt?: string | null;
  lastTestOk?: boolean | null;
  lastTestMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Project {
  id: number;
  title: string;
  synopsis: string;
  genre: string;
  style: string;
  aspectRatio: string;
  coverTheme: string;
  coverAsset: string;
  status: string;
  ownerId?: number;
  ownerName?: string;
  scriptText?: string;
  scriptFilename?: string;
  scriptUpdatedAt?: string | null;
  episodeCount?: number;
  shotCount?: number;
  readyCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AssetRef {
  assetId?: number;
  name: string;
  mediaType: 'image' | 'video' | 'audio' | string;
  category?: string;
  filePath?: string;
  url?: string;
  thumbPath?: string;
  mime?: string;
  size?: number;
  width?: number | null;
  height?: number | null;
  slot?: 'first' | 'last';
  color?: string;
}

export interface Shot {
  id: number;
  episodeId: number;
  code: string;
  title: string;
  prompt: string;
  negativePrompt: string;
  mode: 'omniref' | 'first_last' | 'text' | string;
  ratio: string;
  duration: number;
  resolution: string;
  channelId: number | null;
  modelKey: string;
  voice: string;
  references: AssetRef[];
  firstRef: AssetRef | null;
  lastRef: AssetRef | null;
  sortOrder: number;
  status: string;
  generationCount?: number;
  latestThumb?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Episode {
  id: number;
  projectId: number;
  number: number;
  title: string;
  shots: Shot[];
  createdAt: string;
}

export interface Asset {
  id: number;
  projectId: number | null;
  projectTitle?: string;
  name: string;
  type: 'image' | 'video' | 'audio' | string;
  category: string;
  filePath: string;
  thumbPath: string;
  mime: string;
  size: number;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  tags: string[];
  description: string;
  isSystem: boolean;
  createdBy?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface GenerationLog {
  at: string;
  level: string;
  message: string;
}

export interface Generation {
  id: string;
  projectId: number | null;
  projectTitle?: string;
  episodeId: number | null;
  episodeNumber?: number | null;
  shotId: number | null;
  shotCode?: string;
  shotTitle?: string;
  userId: number | null;
  userName?: string;
  channelId: number | null;
  channelName: string;
  provider: string;
  modelId: string;
  modelKey: string;
  modelName: string;
  mode: string;
  prompt: string;
  negativePrompt: string;
  duration: number;
  resolution: string;
  ratio: string;
  references: AssetRef[];
  voice: string;
  options: Record<string, any>;
  status: 'queued' | 'submitting' | 'processing' | 'succeeded' | 'failed' | 'canceled' | string;
  progress: number;
  stage: string;
  providerTaskId: string;
  videoUrl: string;
  thumbUrl: string;
  errorMessage: string;
  costEstimate: number;
  actualCost: number | null;
  currency: string;
  creditsCharged: number;
  refunded: boolean;
  elapsedMs: number | null;
  logs: GenerationLog[];
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  expiredAt?: string | null;
  updatedAt: string;
}

export interface PromptTemplate {
  id: number;
  title: string;
  category: string;
  description: string;
  content: string;
  isFeatured: boolean;
  usageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AppConfig {
  siteName: string;
  siteTagline: string;
  defaultChannelId: number | null;
  defaultVideoModel?: string;
  defaultResolution: string;
  defaultRatio: string;
  defaultDuration: number;
  allowRegistration: boolean;
  resolutions?: string[];
  ratios?: string[];
  modes?: string[];
  categories?: string[];
  storage?: { root: string; data: string };
}

export interface ProjectDetail {
  project: Project;
  episodes: Episode[];
}

export interface ActivityLog {
  id: number;
  userId?: number | null;
  userName: string;
  action: string;
  targetType: string;
  targetId: string;
  detail: string;
  ip?: string;
  createdAt: string;
}

export interface ImageGeneration {
  id: string;
  userId: number | null;
  userName?: string;
  channelId: number | null;
  channelName: string;
  provider: string;
  modelId: string;
  modelKey: string;
  modelName: string;
  prompt: string;
  resolution: string;
  ratio: string;
  outputFormat: string;
  quality: string;
  transparent: boolean;
  references: AssetRef[];
  status: 'queued' | 'submitting' | 'processing' | 'succeeded' | 'failed' | 'canceled' | string;
  progress: number;
  stage: string;
  providerTaskId: string;
  imageUrl: string;
  thumbUrl: string;
  width: number | null;
  height: number | null;
  errorMessage: string;
  costEstimate: number;
  actualCost: number | null;
  currency: string;
  creditsCharged: number;
  refunded: boolean;
  elapsedMs: number | null;
  logs: GenerationLog[];
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  expiredAt?: string | null;
  updatedAt: string;
}
