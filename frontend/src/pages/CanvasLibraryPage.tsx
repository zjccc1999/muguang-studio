// language: TypeScript, file: frontend/src/pages/CanvasLibraryPage.tsx
// Canvas project gallery: lists saved canvases with lazily fetched DOM thumbnails, search, create, rename, duplicate and delete.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, ArrowUpRight, Copy, Frame, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { api, del, patch, post } from '../api';
import { useApp } from '../context';
import { ConfirmDialog, EmptyState, Field, Modal, Spinner } from '../components/ui';
import { formatDateTime, timeAgo } from '../utils';
import '../styles/canvas-library.css';

interface CanvasItem {
  id: string;
  title: string;
  nodeCount: number;
  edgeCount: number;
  createdAt: string;
  updatedAt: string;
}

type NodeKind = 'text' | 'image' | 'video' | 'audio' | 'gen';

interface ThumbNode {
  kind: NodeKind;
  left: number;
  top: number;
  width: number;
  height: number;
}

type PreviewState =
  | { status: 'ready'; nodes: ThumbNode[] }
  | { status: 'empty' }
  | { status: 'failed' };

const THUMB_CONCURRENCY = 6;
const THUMB_MAX_NODES = 48;

const DEFAULT_SIZE: Record<NodeKind, [number, number]> = {
  text: [260, 150],
  image: [260, 260],
  video: [320, 200],
  audio: [280, 96],
  gen: [280, 236],
};

function nodeKind(type: unknown): NodeKind {
  switch (String(type || '')) {
    case 'image': return 'image';
    case 'video': return 'video';
    case 'audio': return 'audio';
    case 'image_gen':
    case 'video_gen':
    case 'gen':
    case 'panorama': return 'gen';
    default: return 'text';
  }
}

/** Detail payloads arrive as a parsed object from GET, but tolerate a JSON string as well. */
function parseDoc(data: unknown): Record<string, any> | null {
  if (!data) return null;
  let doc: unknown = data;
  if (typeof doc === 'string') {
    try { doc = JSON.parse(doc); } catch { return null; }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  return doc as Record<string, any>;
}

/** Normalize raw canvas nodes into 0-100% boxes fitted inside the 16:10 preview surface. */
function buildThumb(data: unknown): ThumbNode[] {
  const doc = parseDoc(data);
  const raw = Array.isArray(doc?.nodes) ? doc!.nodes : [];
  const items: { kind: NodeKind; x: number; y: number; w: number; h: number }[] = [];
  for (const n of raw) {
    if (!n || typeof n !== 'object') continue;
    const kind = nodeKind((n as any).type);
    const x = Number((n as any).x);
    const y = Number((n as any).y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const w = Number((n as any).width);
    const h = Number((n as any).height);
    const [dw, dh] = DEFAULT_SIZE[kind];
    items.push({
      kind, x, y,
      w: Number.isFinite(w) && w > 0 ? Math.min(w, 1600) : dw,
      h: Number.isFinite(h) && h > 0 ? Math.min(h, 1600) : dh,
    });
    if (items.length >= THUMB_MAX_NODES) break;
  }
  if (!items.length) return [];

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const it of items) {
    minX = Math.min(minX, it.x); minY = Math.min(minY, it.y);
    maxX = Math.max(maxX, it.x + it.w); maxY = Math.max(maxY, it.y + it.h);
  }
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const padX = 7, padY = 9;
  const safeW = 100 - padX * 2;
  const safeH = 100 - padY * 2;

  return items.map((it) => {
    const left = padX + ((it.x - minX) / spanX) * safeW;
    const top = padY + ((it.y - minY) / spanY) * safeH;
    const width = Math.max(6, (it.w / spanX) * safeW);
    const height = Math.max(8, (it.h / spanY) * safeH);
    return {
      kind: it.kind,
      left: Math.min(left, 100 - padX - 4),
      top: Math.min(top, 100 - padY - 4),
      width: Math.min(width, 100 - left - 2),
      height: Math.min(height, 100 - top - 2),
    };
  });
}

function ThumbPlaceholder({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <div className="cl-placeholder">
      {icon}
      <span>{label}</span>
    </div>
  );
}

function CanvasThumb({ item, state }: { item: CanvasItem; state?: PreviewState }) {
  if (state?.status === 'ready' && state.nodes.length > 0) {
    return (
      <div className="cl-thumb" aria-hidden="true">
        {state.nodes.map((n, i) => (
          <span
            key={i}
            className={`cl-node is-${n.kind}`}
            style={{ left: `${n.left}%`, top: `${n.top}%`, width: `${n.width}%`, height: `${n.height}%` } as CSSProperties}
          />
        ))}
      </div>
    );
  }
  if (state?.status === 'failed') {
    return <ThumbPlaceholder icon={<AlertTriangle size={18}/>} label="预览暂不可用"/>;
  }
  if (state?.status === 'empty' || item.nodeCount === 0) {
    return <ThumbPlaceholder icon={<Frame size={20}/>} label="空白画布"/>;
  }
  return <ThumbPlaceholder icon={<Spinner size={17}/>} label="预览生成中…"/>;
}

export default function CanvasLibraryPage() {
  const { notify } = useApp();
  const navigate = useNavigate();

  const [canvases, setCanvases] = useState<CanvasItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const loadSeqRef = useRef(0);

  // Thumbnails are cached by canvas id; the ref is the source of truth so re-renders never refetch.
  const previewsRef = useRef<Record<string, PreviewState>>({});
  const [previews, setPreviews] = useState<Record<string, PreviewState>>({});
  const [dupId, setDupId] = useState<string | null>(null);

  const [renaming, setRenaming] = useState<CanvasItem | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const renameBusyRef = useRef(false);

  const [deleting, setDeleting] = useState<CanvasItem | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const deleteBusyRef = useRef(false);

  const load = useCallback(async (opts?: { silent?: boolean }) => {
    const ticket = ++loadSeqRef.current;
    if (!opts?.silent) setLoading(true);
    setError('');
    try {
      const res = await api<{ canvases: CanvasItem[] }>('/canvases');
      if (loadSeqRef.current !== ticket) return;
      setCanvases(Array.isArray(res?.canvases) ? res.canvases : []);
    } catch (e: any) {
      if (loadSeqRef.current !== ticket) return;
      if (!opts?.silent) setError(typeof e?.message === 'string' && e.message ? e.message : '加载画布失败，请稍后重试');
    } finally {
      if (loadSeqRef.current === ticket) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Lazy thumbnail fetch: only ids without a cached result, at most THUMB_CONCURRENCY requests in flight.
  useEffect(() => {
    const pending = canvases
      .filter((c) => c.nodeCount > 0 && !(c.id in previewsRef.current))
      .map((c) => c.id)
      .reverse();
    if (!pending.length) return;
    let cancelled = false;
    let active = 0;

    const commit = (id: string, state: PreviewState) => {
      previewsRef.current = { ...previewsRef.current, [id]: state };
      setPreviews(previewsRef.current);
    };

    const pump = () => {
      while (!cancelled && active < THUMB_CONCURRENCY && pending.length) {
        const id = pending.pop()!;
        active++;
        api<{ canvas?: { data?: unknown } }>(`/canvases/${encodeURIComponent(id)}`)
          .then((res): PreviewState => {
            const nodes = buildThumb(res?.canvas?.data);
            return nodes.length ? { status: 'ready', nodes } : { status: 'empty' };
          })
          .catch((): PreviewState => ({ status: 'failed' }))
          .then((state) => { commit(id, state); })
          .finally(() => { active--; if (!cancelled) pump(); });
      }
    };
    pump();
    return () => { cancelled = true; };
  }, [canvases]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return canvases;
    return canvases.filter((c) => (c.title || '').toLowerCase().includes(q));
  }, [canvases, search]);

  async function createCanvas() {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    try {
      const res = await post<{ canvas?: CanvasItem }>('/canvases', { title: '未命名画布', data: { nodes: [], edges: [] } });
      const id = res?.canvas?.id;
      if (!id) throw new Error('新建画布失败');
      navigate(`/canvas/${encodeURIComponent(id)}`);
    } catch (e: any) {
      notify(typeof e?.message === 'string' && e.message ? e.message : '新建画布失败', 'error');
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  function openRename(item: CanvasItem) {
    setRenaming(item);
    setRenameValue(item.title || '');
  }

  const closeRename = () => {
    if (renameBusyRef.current) return;
    setRenaming(null);
  };

  async function submitRename() {
    if (renameBusyRef.current || !renaming) return;
    const next = renameValue.trim();
    if (!next) { notify('画布名称不能为空', 'error'); return; }
    renameBusyRef.current = true;
    setRenameBusy(true);
    const id = renaming.id;
    try {
      const res = await patch<{ canvas?: CanvasItem }>(`/canvases/${encodeURIComponent(id)}`, { title: next });
      const updated = res?.canvas;
      setCanvases((list) => list.map((c) => (c.id === id ? { ...c, ...(updated || {}), title: updated?.title || next } : c)));
      notify(`已重命名为「${updated?.title || next}」`, 'success');
      setRenaming(null);
    } catch (e: any) {
      notify(typeof e?.message === 'string' && e.message ? e.message : '重命名失败', 'error');
    } finally {
      renameBusyRef.current = false;
      setRenameBusy(false);
    }
  }

  async function duplicateCanvas(item: CanvasItem) {
    if (dupId) return;
    setDupId(item.id);
    try {
      const res = await post<{ canvas?: CanvasItem }>(`/canvases/${encodeURIComponent(item.id)}/duplicate`);
      notify(res?.canvas?.title ? `已复制为「${res.canvas.title}」` : '已复制画布', 'success');
      await load({ silent: true });
    } catch (e: any) {
      notify(typeof e?.message === 'string' && e.message ? e.message : '复制画布失败', 'error');
    } finally {
      setDupId(null);
    }
  }

  const closeDelete = () => {
    if (deleteBusyRef.current) return;
    setDeleting(null);
  };

  async function confirmDelete() {
    if (deleteBusyRef.current || !deleting) return;
    deleteBusyRef.current = true;
    setDeleteBusy(true);
    const target = deleting;
    try {
      await del(`/canvases/${encodeURIComponent(target.id)}`);
      setCanvases((list) => list.filter((c) => c.id !== target.id));
      const nextPreviews = { ...previewsRef.current };
      delete nextPreviews[target.id];
      previewsRef.current = nextPreviews;
      setPreviews(nextPreviews);
      notify(`已删除「${target.title}」`, 'success');
      setDeleting(null);
      void load({ silent: true });
    } catch (e: any) {
      notify(typeof e?.message === 'string' && e.message ? e.message : '删除画布失败', 'error');
    } finally {
      deleteBusyRef.current = false;
      setDeleteBusy(false);
    }
  }

  const hasSearch = Boolean(search.trim());
  const countLabel = hasSearch ? `${filtered.length} / ${canvases.length} 张画布` : `共 ${canvases.length} 张画布`;

  return (
    <div className="page-container canvas-library-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">画布项目</div>
          <h1>画布</h1>
          <p>把文字、图片与生成节点铺在同一片空间里，随时回到任意一张画布继续创作。</p>
        </div>
        <div className="page-heading-actions">
          <button type="button" className="btn btn-primary btn-lg" onClick={() => void createCanvas()} disabled={creating}>
            {creating ? <Spinner size={16}/> : <Plus size={17}/>}新建画布
          </button>
        </div>
      </div>

      {!loading && !error && canvases.length > 0 && (
        <div className="cl-toolbar">
          <span className="cl-count">{countLabel}</span>
          <div className="search-box cl-search">
            <Search size={16}/>
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索画布标题" aria-label="搜索画布"/>
            {search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')} aria-label="清除搜索"><X size={14}/></button>}
          </div>
        </div>
      )}

      {loading ? (
        <div className="page-loading"><Spinner size={22}/><span>正在加载画布…</span></div>
      ) : error ? (
        <div className="panel">
          <EmptyState
            icon={<AlertTriangle size={26}/>}
            title="画布加载失败"
            description={error}
            action={<button type="button" className="btn btn-secondary" onClick={() => void load()}><RefreshCw size={15}/>重新加载</button>}
          />
        </div>
      ) : canvases.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<Frame size={26}/>}
            title="还没有画布"
            description="新建一张画布，把灵感、素材与生成结果铺开在同一片空间里。"
            action={<button type="button" className="btn btn-primary" onClick={() => void createCanvas()} disabled={creating}>{creating ? <Spinner size={16}/> : <Plus size={16}/>}新建画布</button>}
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<Search size={26}/>}
            title="没有找到匹配的画布"
            description={`没有标题包含「${search.trim()}」的画布，换一个关键词试试。`}
            action={<button type="button" className="btn btn-secondary" onClick={() => setSearch('')}>清除搜索</button>}
          />
        </div>
      ) : (
        <div className="cl-grid">
          {filtered.map((item) => {
            const state = previews[item.id];
            const isDup = dupId === item.id;
            return (
              <article key={item.id} className="cl-card" onClick={() => navigate(`/canvas/${encodeURIComponent(item.id)}`)}>
                <div className="cl-preview-wrap">
                  <Link to={`/canvas/${encodeURIComponent(item.id)}`} className="cl-preview" aria-label={`打开画布「${item.title}」`} onClick={(e) => e.stopPropagation()}>
                    <div className="cl-surface">
                      <CanvasThumb item={item} state={state}/>
                    </div>
                  </Link>
                  <div className="cl-card-actions" onClick={(e) => e.stopPropagation()}>
                    <button type="button" className="cl-act" onClick={() => navigate(`/canvas/${encodeURIComponent(item.id)}`)}><ArrowUpRight size={13}/>打开</button>
                    <button type="button" className="cl-act" onClick={() => openRename(item)}><Pencil size={13}/>重命名</button>
                    <button type="button" className="cl-act" onClick={() => void duplicateCanvas(item)} disabled={isDup}>{isDup ? <Spinner size={13}/> : <Copy size={13}/>}复制</button>
                    <button type="button" className="cl-act is-danger" onClick={() => setDeleting(item)}><Trash2 size={13}/>删除</button>
                  </div>
                </div>
                <div className="cl-body">
                  <Link to={`/canvas/${encodeURIComponent(item.id)}`} className="cl-title-link" onClick={(e) => e.stopPropagation()}>
                    <h3 className="cl-title" title={item.title}>{item.title || '未命名画布'}</h3>
                  </Link>
                  <div className="cl-meta">
                    <span>{item.nodeCount} 个节点</span>
                    <i/>
                    <span title={formatDateTime(item.updatedAt, true)}>更新于 {timeAgo(item.updatedAt)}</span>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Modal
        open={Boolean(renaming)}
        onClose={closeRename}
        title="重命名画布"
        subtitle="给这张画布一个容易记住的名字。"
        size="sm"
        footer={(
          <>
            <button type="button" className="btn btn-secondary" onClick={closeRename} disabled={renameBusy}>取消</button>
            <button type="button" className="btn btn-primary" onClick={() => void submitRename()} disabled={renameBusy || !renameValue.trim()}>
              {renameBusy && <Spinner size={15}/>}保存
            </button>
          </>
        )}
      >
        <Field label="画布名称" required>
          <input
            className="input"
            autoFocus
            maxLength={60}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void submitRename(); } }}
            placeholder="例如：第一集 · 分镜板"
          />
        </Field>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleting)}
        title="删除画布"
        description={<>确定要删除「{deleting?.title}」吗？画布里的节点与连线会一并移除，此操作不可撤销。</>}
        confirmText="确认删除"
        loading={deleteBusy}
        onClose={closeDelete}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
