// language: TypeScript, file: frontend/src/components/canvas/CvDrawers.tsx
// 画布抽屉 / 浮层：素材库（从资产库添加）、模板库、画布 Agent 对话。
// 视觉皮肤在 styles/canvas-drawers.css（cvd-* 类），对齐参考站画布的深色资产弹窗与右侧 Agent 面板。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Box, Check, FileText, FolderOpen, Images, Layers, Mic, Mountain, Plus,
  RefreshCw, Search, Upload, User, X,
} from 'lucide-react';
import { EmptyState, Spinner } from '../ui';
import { api } from '../../api';
import { useDebounced } from '../../hooks';
import { assetToRef, RefMedia } from '../studio/refMedia';
import type { Asset, AssetRef, PromptTemplate } from '../../types';
import type { AgentLogEntry, AssetFilterType, CanvasNode, ComposerMode, DrawerState } from './cvTypes';
import { CvAgentChat } from './CvAgentChat';
import type { AgentChatMessage } from './cvAgent';
import '../../styles/canvas-drawers.css';

// ---------- shared helpers ----------

// Esc 关闭当前浮层；若更上层的确认弹窗（.modal-overlay）在场，让给它处理。
function useEscapeClose(onClose: () => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('.modal-overlay')) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);
}

function assetTypeLabel(type: string): string {
  return type === 'video' ? '视频' : type === 'audio' ? '音频' : '图片';
}

function formatShortTime(value?: string): string {
  if (!value) return '';
  const d = new Date(value.includes('T') ? value : value.replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() === now.getFullYear() ? `${mm}-${dd}` : `${d.getFullYear()}-${mm}-${dd}`;
}

const CATEGORY_ORDER = ['character', 'scene', 'prop', 'voice', 'other'] as const;
const CATEGORY_META: Record<string, { label: string; icon: ReactNode }> = {
  character: { label: '人物', icon: <User size={15} /> },
  scene: { label: '场景', icon: <Mountain size={15} /> },
  prop: { label: '道具', icon: <Box size={15} /> },
  voice: { label: '音色', icon: <Mic size={15} /> },
  other: { label: '其他', icon: <FolderOpen size={15} /> },
};

function categoryLabel(key: string): string {
  return CATEGORY_META[key]?.label || key || '其他';
}

// ---------- 素材库 ----------

interface AssetDrawerProps {
  pickMode: boolean;
  initialType: AssetFilterType;
  hint: string;
  nonce: number;
  version: number;
  uploading: boolean;
  onClose: () => void;
  onPickAsset: (asset: Asset) => void;
  onUploadFiles: (files: File[]) => void;
}

const ASSET_TABS: { key: AssetFilterType; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'image', label: '图片' },
  { key: 'video', label: '视频' },
  { key: 'audio', label: '音频' },
];

function AssetDrawer(props: AssetDrawerProps) {
  const { pickMode, initialType, hint, nonce, version, uploading, onClose, onPickAsset, onUploadFiles } = props;
  const [type, setType] = useState<AssetFilterType>(initialType);
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const debounced = useDebounced(search, 300);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [typeCounts, setTypeCounts] = useState<Record<string, number> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  useEscapeClose(onClose);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    const qs = new URLSearchParams();
    if (type !== 'all') qs.set('type', type);
    if (category !== 'all') qs.set('category', category);
    if (debounced.trim()) qs.set('search', debounced.trim());
    const query = qs.toString();
    const suffix = query ? `?${query}` : '';
    api<{ assets: Asset[]; counts?: Record<string, number> }>(`/assets${suffix}`)
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res.assets) ? res.assets : [];
        setAssets(list);
        setCounts(res.counts && typeof res.counts === 'object' ? res.counts : {});
        if (!query) {
          // 仅在未筛选的全量结果上统计各类型数量，避免把筛选后的数字当成总数展示。
          const byType: Record<string, number> = { all: list.length, image: 0, video: 0, audio: 0 };
          for (const a of list) {
            if (a.type === 'image' || a.type === 'video' || a.type === 'audio') byType[a.type] += 1;
          }
          setTypeCounts(byType);
        }
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : '素材加载失败');
        setAssets([]);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [type, category, debounced, nonce, version, reload]);

  // 侧栏文件夹：后端 counts 为全量分类计数；只展示真实存在素材的分类（外加当前选中项）。
  const categoryKeys = useMemo(() => {
    const known: string[] = CATEGORY_ORDER.filter((k) => (counts[k] ?? 0) > 0 || k === category);
    const extra = Object.keys(counts).filter((k) => !(CATEGORY_ORDER as readonly string[]).includes(k) && (counts[k] ?? 0) > 0);
    return [...known, ...extra];
  }, [counts, category]);

  const totalAll = useMemo(() => {
    const sum = Object.values(counts).reduce((s, n) => s + (Number(n) || 0), 0);
    if (sum > 0) return sum;
    return typeCounts ? typeCounts.all : assets.length;
  }, [counts, typeCounts, assets.length]);

  const searching = debounced.trim().length > 0;
  const sectionTitle = searching ? '搜索结果' : category === 'all' ? '全部文件' : categoryLabel(category);

  return (
    <div className="cvd-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="cv-drawer cvd-modal cvd-assets" role="dialog" aria-modal="true" aria-label="从资产库添加">
        <header className="cvd-head">
          <div className="cvd-head-text">
            <div className="cvd-eyebrow">{pickMode ? '选择参考素材' : '个人素材库'}</div>
            <h2 className="cvd-head-title">从资产库添加</h2>
            <p className="cvd-head-sub">{pickMode ? '点选一张素材作为本次生成的参考。' : '点选卡片即可添加到画布，也可以上传新的素材。'}</p>
          </div>
          <button type="button" className="cvd-close" onClick={onClose} title="关闭素材库" aria-label="关闭素材库"><X size={18} /></button>
        </header>

        <div className="cvd-cols">
          <nav className="cvd-side" aria-label="素材文件夹">
            <div className="cvd-side-group">
              <div className="cvd-side-label">资料库</div>
              <button
                type="button"
                className={`cvd-side-item${category === 'all' ? ' is-active' : ''}`}
                aria-pressed={category === 'all'}
                onClick={() => setCategory('all')}
              >
                <Images size={16} /><span>全部文件</span><em>{totalAll}</em>
              </button>
            </div>
            {categoryKeys.length > 0 && (
              <div className="cvd-side-group">
                <div className="cvd-side-label">文件夹</div>
                {categoryKeys.map((k) => (
                  <button
                    key={k}
                    type="button"
                    className={`cvd-side-item${category === k ? ' is-active' : ''}`}
                    aria-pressed={category === k}
                    onClick={() => setCategory(k)}
                  >
                    {CATEGORY_META[k]?.icon || <FolderOpen size={15} />}
                    <span>{categoryLabel(k)}</span>
                    <em>{counts[k] ?? 0}</em>
                  </button>
                ))}
              </div>
            )}
            <div className="cvd-side-tip">支持图片、视频与音频。上传后的素材会自动出现在这里。</div>
          </nav>

          <div className="cvd-main">
            <div className="cvd-toolbar">
              <div className="cvd-search">
                <Search size={15} />
                <input
                  className="cvd-search-input"
                  value={search}
                  placeholder="搜索素材名称"
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label="搜索素材"
                />
                {search && <button type="button" className="cvd-search-clear" onClick={() => setSearch('')} title="清除搜索" aria-label="清除搜索"><X size={13} /></button>}
              </div>
              <button type="button" className="cvd-pill cvd-upload" onClick={() => fileRef.current?.click()} disabled={uploading} title="上传图片、视频、音频">
                {uploading ? <Spinner size={14} /> : <Upload size={14} />}<span>{uploading ? '上传中…' : '上传'}</span>
              </button>
              <input
                ref={fileRef}
                type="file"
                multiple
                accept="image/*,video/*,audio/*"
                className="cv-hidden-file"
                onChange={(e) => { if (e.target.files?.length) onUploadFiles(Array.from(e.target.files)); e.target.value = ''; }}
              />
            </div>

            {hint && <div className="cvd-hint">{hint}</div>}

            <div className="cvd-filter-row">
              <span className="cvd-filter-label">文件类型</span>
              <div className="cvd-chips" role="tablist" aria-label="素材类型">
                {ASSET_TABS.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={type === t.key}
                    className={`cvd-chip${type === t.key ? ' is-active' : ''}`}
                    onClick={() => setType(t.key)}
                  >
                    {t.label}
                    {typeCounts && <i>{typeCounts[t.key] ?? 0}</i>}
                  </button>
                ))}
              </div>
            </div>

            <div className="cvd-scroll">
              <div className="cvd-sec-head">
                <h3>{sectionTitle}</h3>
                <span>{loading ? '加载中…' : `${assets.length} 个素材`}</span>
              </div>

              {loading && (
                <div className="cvd-loading"><Spinner size={20} /><span>加载素材中…</span></div>
              )}

              {!loading && error && (
                <div className="cvd-error">
                  <span>{error}</span>
                  <button type="button" className="cvd-pill" onClick={() => setReload((v) => v + 1)}><RefreshCw size={13} /><span>重试</span></button>
                </div>
              )}

              {!loading && !error && assets.length === 0 && (
                <div className="cvd-empty">
                  <EmptyState
                    compact
                    icon={<FolderOpen size={26} />}
                    title={searching ? '没有匹配的素材' : '还没有素材'}
                    description={searching ? '换个关键词，或切换文件夹试试' : '上传图片、视频或音频，随时拖入画布或作为参考'}
                    action={<button type="button" className="cvd-btn-accent" onClick={() => fileRef.current?.click()}><Upload size={13} /><span>上传素材</span></button>}
                  />
                </div>
              )}

              {!loading && !error && assets.length > 0 && (
                <div className="cvd-grid">
                  {assets.map((a) => {
                    const ref: AssetRef = assetToRef(a);
                    const date = formatShortTime(a.createdAt);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        className="cvd-card"
                        title={pickMode ? `添加「${a.name}」为参考素材` : `添加「${a.name}」到画布`}
                        onClick={() => onPickAsset(a)}
                      >
                        <span className="cvd-card-thumb">
                          <RefMedia item={ref} alt={a.name} iconSize={32} />
                          <span className={`cvd-card-kind kind-${a.type}`}>{assetTypeLabel(a.type)}</span>
                          <span className="cvd-card-hover" aria-hidden="true">
                            <span className="cvd-card-hover-btn">{pickMode ? <Check size={16} /> : <Plus size={16} />}</span>
                          </span>
                        </span>
                        <span className="cvd-card-info">
                          <span className="cvd-card-name">{a.name}</span>
                          <span className="cvd-card-meta">
                            <span>{assetTypeLabel(a.type)}</span>
                            <i>·</i><span>{categoryLabel(a.category)}</span>
                            {date && (<><i>·</i><span>{date}</span></>)}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

// ---------- 模板库 ----------

interface TemplateDrawerProps {
  nonce: number;
  onClose: () => void;
  onUseTemplate: (tpl: PromptTemplate) => void;
}

function TemplateDrawer({ nonce, onClose, onUseTemplate }: TemplateDrawerProps) {
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('all');
  const [reload, setReload] = useState(0);
  useEscapeClose(onClose);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    api<{ templates: PromptTemplate[] }>('/prompt-templates')
      .then((res) => { if (!cancelled) { setTemplates(Array.isArray(res.templates) ? res.templates : []); setLoading(false); } })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : '模板加载失败');
        setTemplates([]);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [nonce, reload]);

  // 现有模板的 category 字段 → 筛选 chips（纯前端视图过滤）。
  const cats = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of templates) {
      const c = (t.category || '').trim();
      if (c) map.set(c, (map.get(c) || 0) + 1);
    }
    return Array.from(map, ([name, count]) => ({ name, count }));
  }, [templates]);

  const activeCat = cat !== 'all' && cats.some((c) => c.name === cat) ? cat : 'all';

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return templates.filter((t) => {
      if (activeCat !== 'all' && t.category !== activeCat) return false;
      if (!s) return true;
      return `${t.title} ${t.category || ''} ${t.description || ''} ${t.content || ''}`.toLowerCase().includes(s);
    });
  }, [templates, q, activeCat]);

  return (
    <div className="cvd-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="cv-drawer cvd-modal cvd-tpl" role="dialog" aria-modal="true" aria-label="模板库">
        <header className="cvd-head">
          <div className="cvd-head-text">
            <div className="cvd-eyebrow">提示词模板</div>
            <h2 className="cvd-head-title">模板库 <em className="cvd-count">{templates.length}</em></h2>
            <p className="cvd-head-sub">挑选一个成熟的提示词结构，一键放到画布。</p>
          </div>
          <button type="button" className="cvd-close" onClick={onClose} title="关闭模板库" aria-label="关闭模板库"><X size={18} /></button>
        </header>

        <div className="cvd-tpl-bar">
          <div className="cvd-search">
            <Search size={15} />
            <input className="cvd-search-input" value={q} placeholder="搜索提示词模板" onChange={(e) => setQ(e.target.value)} aria-label="搜索模板" />
            {q && <button type="button" className="cvd-search-clear" onClick={() => setQ('')} title="清除搜索" aria-label="清除搜索"><X size={13} /></button>}
          </div>
        </div>

        <div className="cvd-filter-row cvd-tpl-filters">
          <span className="cvd-filter-label">分类</span>
          <div className="cvd-chips" role="tablist" aria-label="模板分类">
            <button
              type="button"
              role="tab"
              aria-selected={activeCat === 'all'}
              className={`cvd-chip${activeCat === 'all' ? ' is-active' : ''}`}
              onClick={() => setCat('all')}
            >
              全部<i>{templates.length}</i>
            </button>
            {cats.map((c) => (
              <button
                key={c.name}
                type="button"
                role="tab"
                aria-selected={activeCat === c.name}
                className={`cvd-chip${activeCat === c.name ? ' is-active' : ''}`}
                onClick={() => setCat(c.name)}
              >
                {c.name}<i>{c.count}</i>
              </button>
            ))}
          </div>
        </div>

        <div className="cvd-scroll cvd-tpl-scroll">
          {loading && <div className="cvd-loading"><Spinner size={20} /><span>加载模板中…</span></div>}

          {!loading && error && (
            <div className="cvd-error">
              <span>{error}</span>
              <button type="button" className="cvd-pill" onClick={() => setReload((v) => v + 1)}><RefreshCw size={13} /><span>重试</span></button>
            </div>
          )}

          {!loading && !error && filtered.length === 0 && (
            <div className="cvd-empty">
              <EmptyState compact icon={<Layers size={26} />} title={q.trim() ? '没有匹配的模板' : '还没有提示词模板'} description={q.trim() ? '换个关键词或分类试试' : '在提示词模板中创建后，可一键放到画布'} />
            </div>
          )}

          {!loading && !error && filtered.length > 0 && (
            <div className="cvd-tpl-grid">
              {filtered.map((t) => (
                <article className="cvd-tpl-card" key={t.id}>
                  <div className="cvd-tpl-top">
                    <span className="cvd-tpl-title">{t.title}</span>
                    {t.category && <span className="cvd-tpl-cat">{t.category}</span>}
                  </div>
                  {t.description && <p className="cvd-tpl-desc">{t.description}</p>}
                  <p className="cvd-tpl-content">{t.content}</p>
                  <div className="cvd-tpl-foot">
                    <button type="button" className="cvd-btn-accent" onClick={() => onUseTemplate(t)}>
                      <FileText size={13} /><span>放到画布</span>
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

// ---------- 画布 Agent · 对话 ----------

export type AgentAction = 'layout' | 'fit' | 'useText' | 'videoFromRef' | 'imageFromRef' | 'clear';

interface AgentDrawerProps {
  messages: AgentChatMessage[];
  busy: boolean;
  modelName?: string;
  log: AgentLogEntry[];
  onClose: () => void;
  onSend: (text: string) => void;
  onAction: (action: AgentAction) => void;
}

function AgentDrawer(props: AgentDrawerProps) {
  const { messages, busy, modelName, log, onClose, onSend, onAction } = props;
  useEscapeClose(onClose);

  // 对话面板里的次要快捷操作直接复用画布既有的本地动作。
  const handleQuickAction = (action: 'layout' | 'fit' | 'clear'): void => {
    onAction(action);
  };

  return (
    <aside className="cv-drawer cvd-agent" role="complementary" aria-label="画布 Agent">
      <button
        type="button"
        className="cvd-close cv-agent-close"
        onClick={onClose}
        title="关闭画布 Agent"
        aria-label="关闭画布 Agent"
      >
        <X size={16} />
      </button>
      <CvAgentChat
        messages={messages}
        busy={busy}
        modelName={modelName}
        onSend={onSend}
        onQuickAction={handleQuickAction}
        log={log}
      />
    </aside>
  );
}

// ---------- switcher ----------

export interface CvDrawersProps {
  drawer: DrawerState | null;
  assetVersion: number;
  uploading: boolean;
  nodes: CanvasNode[];
  edgeCount: number;
  selectedNode: CanvasNode | null;
  mode: ComposerMode;
  modelName: string;
  assetCount: number;
  templateCount: number;
  log: AgentLogEntry[];
  agentMessages?: AgentChatMessage[];
  agentBusy?: boolean;
  agentModelName?: string;
  onAgentSend?: (text: string) => void;
  onClose: () => void;
  onPickAsset: (asset: Asset) => void;
  onUploadFiles: (files: File[]) => void;
  onUseTemplate: (tpl: PromptTemplate) => void;
  onAgentAction: (action: AgentAction) => void;
}

export default function CvDrawers(props: CvDrawersProps) {
  const { drawer } = props;
  if (!drawer) return null;
  if (drawer.kind === 'assets') {
    return (
      <AssetDrawer
        key={drawer.nonce}
        pickMode={drawer.pickMode}
        initialType={drawer.initialType}
        hint={drawer.hint}
        nonce={drawer.nonce}
        version={props.assetVersion}
        uploading={props.uploading}
        onClose={props.onClose}
        onPickAsset={props.onPickAsset}
        onUploadFiles={props.onUploadFiles}
      />
    );
  }
  if (drawer.kind === 'templates') {
    return <TemplateDrawer key={drawer.nonce} nonce={drawer.nonce} onClose={props.onClose} onUseTemplate={props.onUseTemplate} />;
  }
  return (
    <AgentDrawer
      messages={props.agentMessages ?? []}
      busy={!!props.agentBusy}
      modelName={props.agentModelName}
      log={props.log}
      onClose={props.onClose}
      onSend={props.onAgentSend ?? (() => {})}
      onAction={props.onAgentAction}
    />
  );
}
