// language: TypeScript, file: frontend/src/components/canvas/CvDrawers.tsx
// 画布抽屉 / 浮层：素材库（从资产库添加）、模板库、画布 Agent 对话。
// 视觉皮肤在 styles/canvas-drawers.css（cvd-* 类），对齐参考站画布的深色资产弹窗与右侧 Agent 面板。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent as ReactDragEvent, ReactNode } from 'react';
import {
  Check, ChevronLeft, FileText, Folder, FolderOpen, Home, Layers, Plus,
  RefreshCw, Search, Upload, X,
} from 'lucide-react';
import { EmptyState, Spinner } from '../ui';
import { api } from '../../api';
import { useDebounced } from '../../hooks';
import { assetToRef, RefMedia } from '../studio/refMedia';
import type { Asset, AssetRef, Project, PromptTemplate } from '../../types';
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

const CATEGORY_LABELS: Record<string, string> = {
  character: '角色',
  scene: '场景',
  prop: '道具',
  voice: '音色',
  other: '其他',
};

const ASSET_CATEGORIES: { key: string; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'character', label: '角色' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
  { key: 'voice', label: '音色' },
  { key: 'other', label: '其他' },
];

function categoryLabel(key: string): string {
  return CATEGORY_LABELS[key] || key || '其他';
}

// ---------- 素材库 ----------

interface AssetDrawerProps {
  pickMode: boolean;
  initialType: AssetFilterType;
  hint: string;
  nonce: number;
  version: number;
  uploading: boolean;
  /** 可选：父级持有的全量素材；仅当列表请求失败时作为兜底，正常路径始终按文件夹现取。 */
  assets?: Asset[];
  onClose: () => void;
  onPickAsset: (asset: Asset) => void;
  /** projectId：0 = 通用素材，>0 = 目标项目文件夹。 */
  onUploadFiles: (files: File[], projectId?: number) => void;
}

const ASSET_TABS: { key: AssetFilterType; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'image', label: '图片' },
  { key: 'video', label: '视频' },
  { key: 'audio', label: '音频' },
];

const GENERAL_FOLDER_ID = 0;

// 后端 `?projectId=` 走 `a.project_id = ?`，匹配不到 NULL；通用素材（无项目）必须在客户端按空 projectId 过滤。
function assetInFolder(asset: Asset, folderId: number): boolean {
  const pid = Number(asset.projectId ?? 0) || 0;
  return folderId === GENERAL_FOLDER_ID ? pid === 0 : pid === folderId;
}

function AssetDrawer(props: AssetDrawerProps) {
  const { pickMode, initialType, hint, nonce, version, uploading, assets: fallbackAssets, onClose, onPickAsset, onUploadFiles } = props;
  const [type, setType] = useState<AssetFilterType>(initialType);
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const debounced = useDebounced(search, 300);
  const [folderId, setFolderId] = useState<number>(GENERAL_FOLDER_ID);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState('');
  const [projectsReload, setProjectsReload] = useState(0);
  const [folderAssets, setFolderAssets] = useState<Asset[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const fallbackRef = useRef(fallbackAssets);
  fallbackRef.current = fallbackAssets;
  useEscapeClose(onClose);

  // 项目文件夹：GET /api/projects -> { projects: Project[] }
  useEffect(() => {
    let cancelled = false;
    setProjectsLoading(true);
    setProjectsError('');
    api<{ projects: Project[] }>('/projects')
      .then((res) => {
        if (cancelled) return;
        setProjects(Array.isArray(res.projects) ? res.projects : []);
        setProjectsLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setProjectsError(e instanceof Error ? e.message : '项目文件夹加载失败');
        setProjects([]);
        setProjectsLoading(false);
      });
    return () => { cancelled = true; };
  }, [nonce, projectsReload]);

  // 当前选中的项目被删除 / 不在列表里时，回到通用素材。
  useEffect(() => {
    if (folderId === GENERAL_FOLDER_ID || projectsLoading) return;
    if (!projects.some((p) => p.id === folderId)) setFolderId(GENERAL_FOLDER_ID);
  }, [folderId, projects, projectsLoading]);

  // 按文件夹现取素材：项目文件夹带 ?projectId=<id>，通用素材不带参数并在客户端过滤空 projectId。
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    const qs = new URLSearchParams();
    if (folderId !== GENERAL_FOLDER_ID) qs.set('projectId', String(folderId));
    const query = qs.toString();
    const suffix = query ? `?${query}` : '';
    api<{ assets: Asset[]; counts?: Record<string, number> }>(`/assets${suffix}`)
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res.assets) ? res.assets : [];
        // 即便后端忽略了 projectId，客户端再按 projectId 收口一次。
        setFolderAssets(list.filter((a) => assetInFolder(a, folderId)));
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        const fallback = fallbackRef.current;
        if (Array.isArray(fallback)) {
          setFolderAssets(fallback.filter((a) => assetInFolder(a, folderId)));
          setError('');
        } else {
          setError(e instanceof Error ? e.message : '素材加载失败');
          setFolderAssets([]);
        }
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [folderId, nonce, version, reload]);

  const searching = debounced.trim().length > 0;

  // 先按类型收口；分类计数只随类型变化，不随搜索词跳动。
  const typeScoped = useMemo(
    () => folderAssets.filter((a) => type === 'all' || a.type === type),
    [folderAssets, type],
  );

  const categoryCounts = useMemo(() => {
    const byCat: Record<string, number> = { all: typeScoped.length };
    for (const a of typeScoped) {
      const key = (a.category || 'other').trim() || 'other';
      byCat[key] = (byCat[key] || 0) + 1;
    }
    return byCat;
  }, [typeScoped]);

  // 分类 / 搜索在当前文件夹结果上纯前端过滤。
  const assets = useMemo(() => {
    const q = debounced.trim().toLowerCase();
    return typeScoped.filter((a) => {
      if (type !== 'all' && a.type !== type) return false;
      if (category !== 'all' && ((a.category || 'other').trim() || 'other') !== category) return false;
      if (!q) return true;
      return `${a.name} ${a.description || ''} ${(a.tags || []).join(' ')}`.toLowerCase().includes(q);
    });
  }, [typeScoped, type, category, debounced]);

  // 切换文件夹时回到「全部分类」，避免停留在空分类上。
  useEffect(() => {
    setCategory('all');
  }, [folderId]);

  const categoryTabs = useMemo(
    () => ASSET_CATEGORIES.filter((c) => c.key === 'all' || (categoryCounts[c.key] || 0) > 0 || c.key === category),
    [categoryCounts, category],
  );

  const typeCounts = useMemo(() => {
    const byType: Record<string, number> = { all: folderAssets.length, image: 0, video: 0, audio: 0 };
    for (const a of folderAssets) {
      if (a.type === 'image' || a.type === 'video' || a.type === 'audio') byType[a.type] += 1;
    }
    return byType;
  }, [folderAssets]);

  const currentProject = folderId !== GENERAL_FOLDER_ID ? projects.find((p) => p.id === folderId) || null : null;
  const folderName = folderId === GENERAL_FOLDER_ID ? '通用素材' : currentProject?.title || '项目文件夹';
  const sectionTitle = searching ? '搜索结果' : folderName;

  const sendFiles = (files: File[]): void => {
    if (!files.length || uploading) return;
    onUploadFiles(files, folderId);
    // 立即刷新一次；父级上传完成后再经 version/nonce 触发一次，拿到真正的新列表。
    setReload((v) => v + 1);
  };

  const hasFiles = (e: ReactDragEvent<HTMLDivElement>): boolean => Array.from(e.dataTransfer.types || []).includes('Files');
  const onDragOver = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!dragOver) setDragOver(true);
  };
  const onDragLeave = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOver(false);
  };
  const onDrop = (e: ReactDragEvent<HTMLDivElement>): void => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    setDragOver(false);
    sendFiles(Array.from(e.dataTransfer.files || []));
  };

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
              <div className="cvd-side-label">素材文件夹</div>
              <button
                type="button"
                className={`cvd-side-item${folderId === GENERAL_FOLDER_ID ? ' is-active' : ''}`}
                aria-pressed={folderId === GENERAL_FOLDER_ID}
                onClick={() => setFolderId(GENERAL_FOLDER_ID)}
                title="通用素材（不绑定项目）"
              >
                {folderId === GENERAL_FOLDER_ID ? <FolderOpen size={16} /> : <Home size={16} />}
                <span>通用素材</span>
                {folderId === GENERAL_FOLDER_ID && !loading && <em>{assets.length}</em>}
              </button>
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`cvd-side-item${folderId === p.id ? ' is-active' : ''}`}
                  aria-pressed={folderId === p.id}
                  onClick={() => setFolderId(p.id)}
                  title={p.title}
                >
                  {folderId === p.id ? <FolderOpen size={16} /> : <Folder size={16} />}
                  <span>{p.title}</span>
                  {folderId === p.id && !loading && <em>{assets.length}</em>}
                </button>
              ))}
              {projectsError && (
                <div className="cvd-side-err">
                  <span>{projectsError}</span>
                  <button type="button" onClick={() => setProjectsReload((v) => v + 1)}>重试</button>
                </div>
              )}
            </div>
            <div className="cvd-side-tip">选择文件夹后，上传的素材会直接归入该文件夹；通用素材不绑定任何项目。</div>
          </nav>

          <div
            className={`cvd-main${dragOver ? ' is-drag' : ''}`}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
          >
            <div className="cvd-folder-head">
              <div className="cvd-folder-path">
                {folderId !== GENERAL_FOLDER_ID ? (
                  <>
                    <button
                      type="button"
                      className="cvd-folder-back"
                      onClick={() => setFolderId(GENERAL_FOLDER_ID)}
                      title="返回通用素材"
                    >
                      <ChevronLeft size={15} /><Home size={13} /><span>通用素材</span>
                    </button>
                    <span className="cvd-folder-sep" aria-hidden="true">/</span>
                    <span className="cvd-folder-now"><FolderOpen size={15} /><strong>{folderName}</strong></span>
                  </>
                ) : (
                  <span className="cvd-folder-now"><Home size={15} /><strong>通用素材</strong></span>
                )}
              </div>
              <span className="cvd-folder-count">{loading ? '加载中…' : `${assets.length} 个素材`}</span>
            </div>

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
              <button type="button" className="cvd-pill cvd-upload" onClick={() => fileRef.current?.click()} disabled={uploading} title={`上传到「${folderName}」`}>
                {uploading ? <Spinner size={14} /> : <Upload size={14} />}<span>{uploading ? '上传中…' : '上传'}</span>
              </button>
              <input
                ref={fileRef}
                type="file"
                multiple
                accept="image/*,video/*,audio/*"
                className="cv-hidden-file"
                onChange={(e) => { if (e.target.files?.length) sendFiles(Array.from(e.target.files)); e.target.value = ''; }}
              />
            </div>

            <div className="cvd-target" title="上传的素材会归入当前文件夹">
              <Upload size={13} /><span>上传到：</span><strong>{folderName}</strong>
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
                    <i>{typeCounts[t.key] ?? 0}</i>
                  </button>
                ))}
              </div>
            </div>

            <div className="cvd-filter-row">
              <span className="cvd-filter-label">素材分类</span>
              <div className="cvd-chips cv-drawer-cat" role="tablist" aria-label="素材分类">
                {categoryTabs.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    role="tab"
                    aria-selected={category === c.key}
                    className={`cvd-chip${category === c.key ? ' is-active' : ''}`}
                    onClick={() => setCategory(c.key)}
                  >
                    {c.label}
                    <i>{categoryCounts[c.key] ?? 0}</i>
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
                    title={searching || category !== 'all' ? '没有匹配的素材' : `「${folderName}」里还没有素材`}
                    description={searching || category !== 'all' ? '换个关键词、分类，或切换文件夹试试' : '上传图片、视频或音频，素材会归入当前文件夹'}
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

            {dragOver && (
              <div className="cvd-dropveil" aria-hidden="true">
                <Upload size={26} />
                <strong>松开以上传到「{folderName}」</strong>
                <span>支持图片、视频与音频</span>
              </div>
            )}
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
  /** projectId：0 = 通用素材，>0 = 目标项目文件夹。 */
  onUploadFiles: (files: File[], projectId?: number) => void;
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
