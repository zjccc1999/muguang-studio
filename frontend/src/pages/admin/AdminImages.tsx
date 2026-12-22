// language: TSX, file: frontend/src/pages/admin/AdminImages.tsx
// Admin · all image-generation tasks: stat cards, filters, re-render grid, detail modal.
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle, CheckCircle2, Download, Eye, Image as ImageIcon, Plus, RefreshCw, RotateCcw, Search, Trash2, X
} from 'lucide-react';
import { api, post } from '../../api';
import { useApp } from '../../context';
import { usePolling, useRequestSeq } from '../../hooks';
import { ConfirmDialog, EmptyState, Modal, Spinner, StatusPill } from '../../components/ui';
import { useAdminDelete } from '../../components/useAdminDelete';
import type { ImageGeneration } from '../../types';
import { formatDateTime, formatFullDate, isActiveStatus, mergeById, shallowEqualRecord, shortPrompt, statusLabel, timeAgo } from '../../utils';
import '../../styles/admin.css';
// ================= Images (admin view) =================
export function AdminImages() {
  const { notify, refreshUser, copy } = useApp();
  const seq = useRequestSeq();
  const [items, setItems] = useState<ImageGeneration[]>([]); const [stats, setStats] = useState<any>({}); const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<ImageGeneration | null>(null); const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState('all'); const [search, setSearch] = useState('');
  const busyRef = useRef(false);
  const anyActive = items.some((i) => isActiveStatus(i.status));

  async function load(silent = false, signal?: AbortSignal) {
    const ticket = seq.begin();
    try {
      const q = new URLSearchParams({ limit: '150' });
      if (status !== 'all') q.set('status', status);
      if (search.trim()) q.set('search', search.trim());
      const r = await api<{ generations: ImageGeneration[]; stats: any }>(`/image-generations?${q}`, { signal });
      if (signal?.aborted || !seq.isLatest(ticket)) return;
      const next = r.generations || [];
      setItems((prev) => mergeById(prev, next));
      const nextStats = r.stats || {};
      setStats((prev) => shallowEqualRecord(prev, nextStats) ? prev : nextStats);
      setPreview((p) => {
        if (!p) return p;
        const found = next.find((x) => x.id === p.id);
        return found && found !== p ? found : p;
      });
    } catch (e: any) {
      if (!signal?.aborted && seq.isLatest(ticket) && !silent) notify(e.message || '图片任务加载失败', 'error');
    } finally {
      if (!signal?.aborted && seq.isLatest(ticket)) setLoading(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => { void load(false, controller.signal); }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [status, search]);
  usePolling((signal) => load(true, signal), anyActive ? 2600 : null, [status, search]);

  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<ImageGeneration>({
    path: (g) => `/image-generations/${g.id}`,
    successMessage: () => '图片记录已删除',
    onDeleted: async (g) => {
      setPreview((current) => current?.id === g.id ? null : current);
      await load(true);
    }
  });

  async function retry(g: ImageGeneration) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(g.id);
    try {
      await post<{ generation: ImageGeneration }>(`/image-generations/${g.id}/retry`);
      notify('已按相同参数重新提交图片任务');
      void refreshUser();
      setPreview((current) => current?.id === g.id ? null : current);
      if (status !== 'all') setStatus('all'); else await load(true);
    } catch (e: any) {
      notify(e.message, 'error');
      if (e.status === 402) refreshUser();
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  }

  return (
    <div className="admin-page">
      <div className="task-stats-grid">
        <div className="task-stat-card total"><span className="task-stat-icon"><ImageIcon size={20}/></span><div><span>图片任务总量</span><strong>{stats.total || 0}</strong><small>视频之外的贞贞图片任务</small></div></div>
        <div className="task-stat-card active"><span className="task-stat-icon"><RefreshCw size={20}/></span><div><span>进行中</span><strong>{stats.active || 0}</strong><small>自动刷新进度</small></div></div>
        <div className="task-stat-card success"><span className="task-stat-icon"><CheckCircle2 size={20}/></span><div><span>已完成</span><strong>{stats.succeeded || 0}</strong><small>已转存到本机</small></div></div>
        <div className="task-stat-card failed"><span className="task-stat-icon"><AlertCircle size={20}/></span><div><span>失败 / 取消</span><strong>{(stats.failed || 0) + (stats.canceled || 0)}</strong><small>失败自动退算力</small></div></div>
      </div>
      <div className="assets-toolbar panel"><div className="assets-toolbar-row"><div className="filter-tabs small">{[['all', '全部'], ['active', '进行中'], ['succeeded', '已完成'], ['failed', '失败']].map(([v, l]) => <button type="button" key={v} className={`filter-tab ${status === v ? 'is-active' : ''}`} onClick={() => setStatus(v)}>{l}</button>)}</div><div className="toolbar-right"><div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索提示词、模型或任务 ID" aria-label="搜索图片任务"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')} aria-label="清除搜索"><X size={13}/></button>}</div><Link to="/images" className="btn btn-primary btn-sm"><Plus size={15}/>去图片生成</Link></div></div></div>
      {loading ? <div className="page-loading inner"><Spinner size={22}/></div> : items.length === 0 ? <div className="panel"><EmptyState compact icon={<ImageIcon size={24}/>} title="还没有图片任务" description="前往「图片生成」工作台，使用 Banana 3、Seedream 5.5 等模型生成第一张图。"/></div> : (
        <div className="admin-image-grid">
          {items.map((g) => (
            <article className="admin-image-card" key={g.id}>
              <div className={`admin-image-thumb ${g.transparent ? 'is-checker' : ''}`} role="button" tabIndex={0} aria-label={`查看图片任务 ${g.id.slice(-6)}`} onClick={() => setPreview(g)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPreview(g); } }}>
                {g.thumbUrl ? <img src={g.thumbUrl} alt="" loading="lazy" decoding="async" fetchPriority="low"/> : <div className="admin-image-placeholder">{isActiveStatus(g.status) ? <Spinner size={22}/> : <ImageIcon size={24}/>}</div>}
                {isActiveStatus(g.status) && <span className="admin-image-progress" aria-hidden="true"><i style={{ width: `${Math.max(5, g.progress || 0)}%` }}/></span>}
              </div>
              <div className="admin-image-info">
                <div className="admin-image-top"><StatusPill status={g.status}/><small>{timeAgo(g.createdAt)}</small></div>
                <strong>{g.modelName}</strong>
                <p>{shortPrompt(g.prompt, 42)}</p>
                <div className="admin-image-meta"><span>{g.resolution} · {g.ratio === 'auto' ? '自适应' : g.ratio} · {g.outputFormat.toUpperCase()}</span><span>{g.elapsedMs ? `${(g.elapsedMs / 1000).toFixed(1)}s` : ''}</span></div>
                <div className="admin-image-actions"><button type="button" className="btn btn-soft btn-xs" onClick={() => setPreview(g)}><Eye size={13}/>详情</button>{g.status === 'succeeded' && g.imageUrl && <a className="icon-btn soft" href={g.imageUrl} download title="下载图片" aria-label="下载图片"><Download size={14}/></a>}<button type="button" className="icon-btn soft" title="重试" aria-label="重试" onClick={() => { void retry(g); }} disabled={busyId === g.id}>{busyId === g.id ? <Spinner size={13}/> : <RotateCcw size={14}/>}</button>{isAdmin && !isActiveStatus(g.status) && <button type="button" className="icon-btn soft danger-hover" title="删除记录（仅管理员）" aria-label="删除图片记录" onClick={() => requestDelete(g)}><Trash2 size={14}/></button>}</div>
              </div>
            </article>
          ))}
        </div>
      )}
      <Modal open={Boolean(preview)} onClose={() => setPreview(null)} size="lg" title={preview ? preview.modelName : '图片任务'} subtitle={preview ? `${preview.channelName} · ${formatFullDate(preview.createdAt)}` : ''}
        footer={preview ? <><button type="button" className="btn btn-secondary" onClick={() => { void copy(preview.id, '任务 ID 已复制'); }}>复制任务 ID</button><span style={{ flex: 1 }}/>{preview.imageUrl && <a className="btn btn-primary" href={preview.imageUrl} target="_blank" rel="noreferrer"><Eye size={15}/>查看原图</a>}</> : null}>
        {preview && <div className="admin-image-modal-grid">
          <div className={`admin-image-modal-preview ${preview.transparent ? 'is-checker' : ''}`}>{preview.imageUrl ? <img src={preview.imageUrl} alt=""/> : isActiveStatus(preview.status) ? <div className="task-detail-state active"><Spinner size={28}/><h4>{preview.stage}</h4></div> : <div className="task-detail-state error"><h4>{statusLabel(preview.status)}</h4><p>{preview.errorMessage}</p></div>}</div>
          <div className="admin-image-modal-info">
            <div className="detail-kv"><span>状态</span><StatusPill status={preview.status}/></div><div className="detail-kv"><span>模型 ID</span><strong className="mono small">{preview.modelId}</strong></div><div className="detail-kv"><span>规格</span><strong>{preview.resolution} · {preview.ratio === 'auto' ? '自适应' : preview.ratio} · {preview.outputFormat.toUpperCase()}{preview.quality ? ` · ${preview.quality}` : ''}</strong></div><div className="detail-kv"><span>尺寸</span><strong>{preview.width ? `${preview.width} × ${preview.height}` : '—'}</strong></div><div className="detail-kv"><span>耗时</span><strong>{preview.elapsedMs ? (preview.elapsedMs / 1000).toFixed(1) + ' 秒' : '—'}</strong></div><div className="detail-kv"><span>算力</span><strong>{preview.creditsCharged} {preview.refunded ? '（已退回）' : ''}</strong></div><div className="detail-kv"><span>提交人</span><strong>{preview.userName || '—'}</strong></div>
            <div className="task-detail-prompt"><span>画面描述</span><p>{preview.prompt}</p></div>
            <div className="detail-logs"><h5>任务日志</h5>{(preview.logs || []).map((log, i) => <div className={`detail-log-item level-${log.level}`} key={i}><i/><div><span>{formatDateTime(log.at)}</span><p>{log.message}</p></div></div>)}</div>
          </div>
        </div>}
      </Modal>
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除图片记录" description="确定删除这条图片任务与本机保存的图片文件吗？此操作不可撤销。" confirmText="删除记录" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
    </div>
  );
}
