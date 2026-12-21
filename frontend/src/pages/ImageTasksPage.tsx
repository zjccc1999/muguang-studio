import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  AlertCircle, CheckCircle2, Clock3, Copy, Download, Eye, ImagePlus, Layers3,
  ListChecks, RefreshCw, RotateCcw, Search, Trash2, X, XCircle
} from 'lucide-react';
import { api, post } from '../api';
import { SaveImageAssetModal } from '../components/SaveImageAssetModal';
import { ConfirmDialog, EmptyState, Modal, Spinner, StatusPill } from '../components/ui';
import { useAdminDelete } from '../components/useAdminDelete';
import { useApp } from '../context';
import { useDebounced, usePolling, useRequestSeq } from '../hooks';
import type { ImageGeneration } from '../types';
import { elapsedLabel, formatDateTime, formatFullDate, isActiveStatus, mergeById, shallowEqualRecord, shortPrompt, statusLabel, timeAgo } from '../utils';
import './ImageTasksPage.css';

interface ImageTaskStats { total: number; active: number; succeeded: number; failed: number; canceled: number; }

const EMPTY_STATS: ImageTaskStats = { total: 0, active: 0, succeeded: 0, failed: 0, canceled: 0 };
const STATUS_TABS = [
  { value: 'all', label: '全部图片', count: 'total', icon: ListChecks },
  { value: 'active', label: '进行中', count: 'active', icon: Clock3 },
  { value: 'succeeded', label: '已完成', count: 'succeeded', icon: CheckCircle2 },
  { value: 'failed', label: '失败', count: 'failed', icon: AlertCircle },
  { value: 'canceled', label: '已取消', count: 'canceled', icon: XCircle }
] as const;

function artifactUnavailable(task: ImageGeneration) {
  return Boolean(task.expiredAt) || (task.status === 'succeeded' && !task.imageUrl);
}

interface ImageTaskCardProps {
  task: ImageGeneration;
  busy: boolean;
  actionsBusy: boolean;
  canDelete: boolean;
  onPreview: (task: ImageGeneration) => void;
  onCancel: (task: ImageGeneration) => void;
  onRetry: (task: ImageGeneration) => void;
  onSave: (task: ImageGeneration) => void;
  onDelete: (task: ImageGeneration) => void;
}

const ImageTaskCard = memo(function ImageTaskCard({ task, busy, actionsBusy, canDelete, onPreview, onCancel, onRetry, onSave, onDelete }: ImageTaskCardProps) {
  const active = isActiveStatus(task.status);
  const expired = Boolean(task.expiredAt);
  const unavailable = artifactUnavailable(task);
  const canCancel = task.status === 'queued' || (task.provider === 'demo' && ['processing', 'submitting'].includes(task.status));
  const actionDisabled = busy || actionsBusy;
  return (
    <article className="image-task-card">
      <button type="button" className={`image-task-media ${task.transparent ? 'is-checker' : ''}`} onClick={() => onPreview(task)} aria-label={`查看${task.modelName}图片任务`}>
        {task.thumbUrl && !unavailable ? <img src={task.thumbUrl} alt="" loading="lazy" decoding="async" fetchPriority="low"/> : <span className="image-task-placeholder">{active ? <Spinner size={24}/> : <ImagePlus size={27}/>}</span>}
        {active && <span className="image-task-progress"><i style={{ width: `${Math.max(5, task.progress || 0)}%` }}/></span>}
        {unavailable && <span className="image-task-expired"><Clock3 size={13}/>{expired ? '产物已过期' : '图片暂不可用'}</span>}
        {task.status === 'succeeded' && !unavailable && <span className="image-task-open"><Eye size={15}/>预览图片</span>}
      </button>
      <div className="image-task-card-body">
        <div className="image-task-card-top"><StatusPill status={task.status}/><small>{timeAgo(task.createdAt)}</small></div>
        <strong className="image-task-model" title={task.modelName}>{task.modelName}</strong>
        <p className="image-task-prompt" title={task.prompt}>{shortPrompt(task.prompt, 82)}</p>
        <div className="image-task-meta"><span>{task.resolution} · {task.ratio === 'auto' ? '自适应' : task.ratio}</span><span>{task.width ? `${task.width} × ${task.height}` : task.outputFormat.toUpperCase()}</span></div>
        {unavailable && <small className="image-task-expired-note">{task.expiredAt ? `产物于 ${formatFullDate(task.expiredAt)} 按保存期限清理` : '图片产物暂不可用'}</small>}
        {task.status === 'failed' && task.errorMessage && <small className="image-task-error" title={task.errorMessage}>{shortPrompt(task.errorMessage, 80)}</small>}
        <div className="image-task-actions">
          <button type="button" className="btn btn-soft btn-xs" onClick={() => onPreview(task)}><Eye size={13}/>详情</button>
          {task.status === 'succeeded' && task.imageUrl && !unavailable && <a className="icon-btn soft" href={task.imageUrl} download={`muguang-${task.id}.${task.outputFormat || 'png'}`} title="下载图片" aria-label="下载图片"><Download size={14}/></a>}
          {task.status === 'succeeded' && task.imageUrl && !unavailable && <button type="button" className="btn btn-soft btn-xs" onClick={() => onSave(task)}><Layers3 size={13}/>保存资产</button>}
          {canCancel && <button type="button" className="btn btn-ghost btn-xs" onClick={() => onCancel(task)} disabled={actionDisabled}>{busy ? <Spinner size={13}/> : <XCircle size={14}/>}取消</button>}
          {!active && !unavailable && <button type="button" className="btn btn-ghost btn-xs" onClick={() => onRetry(task)} disabled={actionDisabled} title="按相同参数重新生成">{busy ? <Spinner size={13}/> : <RotateCcw size={13}/>}重试</button>}
          {task.status === 'succeeded' && unavailable && <button type="button" className="btn btn-ghost btn-xs" onClick={() => onRetry(task)} disabled={actionDisabled} title="重新生成可获取新图片">{busy ? <Spinner size={13}/> : <RotateCcw size={13}/>}重新生成</button>}
          {canDelete && !active && <button type="button" className="icon-btn soft danger-hover" title="删除记录（仅管理员）" aria-label="删除图片记录" onClick={() => onDelete(task)}><Trash2 size={14}/></button>}
        </div>
      </div>
    </article>
  );
});

export default function ImageTasksPage() {
  const { notify, refreshUser, copy } = useApp();
  const location = useLocation();
  const navigate = useNavigate();
  const seq = useRequestSeq();
  const [generations, setGenerations] = useState<ImageGeneration[]>([]);
  const [stats, setStats] = useState<ImageTaskStats>(EMPTY_STATS);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounced(search, 280);
  const [status, setStatus] = useState('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImageGeneration | null>(null);
  const [saveTarget, setSaveTarget] = useState<ImageGeneration | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const openedPreviewRef = useRef<string | null>(null);
  const aliveRef = useRef(true);
  const busyRef = useRef<string | null>(null);
  useEffect(() => () => { aliveRef.current = false; }, []);

  const load = useCallback(async (silent = false, signal?: AbortSignal) => {
    const ticket = seq.begin();
    if (!silent) setRefreshing(true);
    try {
      const query = new URLSearchParams({ limit: '150' });
      if (status !== 'all') query.set('status', status);
      if (debouncedSearch.trim()) query.set('search', debouncedSearch.trim());
      const result = await api<{ generations: ImageGeneration[]; stats: ImageTaskStats }>(`/image-generations?${query}`, { signal });
      if (signal?.aborted || !seq.isLatest(ticket)) return;
      const next = result.generations || [];
      setGenerations((prev) => mergeById(prev, next));
      const nextStats = result.stats || EMPTY_STATS;
      setStats((prev) => shallowEqualRecord(prev, nextStats) ? prev : nextStats);
      setPreview((current) => {
        if (!current) return current;
        const found = next.find((item) => item.id === current.id);
        return found && found !== current ? found : current;
      });
    } catch (error: any) {
      if (!signal?.aborted && seq.isLatest(ticket) && !silent) notify(error.message || '图片任务加载失败', 'error');
    } finally {
      if (!signal?.aborted && seq.isLatest(ticket)) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [status, debouncedSearch, notify, seq]);

  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<ImageGeneration>({
    path: (task) => `/image-generations/${task.id}`,
    successMessage: () => '图片记录已删除',
    onDeleted: async (task) => {
      setPreview((current) => current?.id === task.id ? null : current);
      await load(true);
    }
  });
  const canManageTasks = isAdmin;

  useEffect(() => {
    setLoading(true);
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [load, refreshKey]);

  const anyActive = generations.some((item) => isActiveStatus(item.status));
  usePolling((signal) => load(true, signal), anyActive ? 2600 : null, [load, anyActive]);

  useEffect(() => {
    const previewId = (location.state as { previewId?: string } | null)?.previewId;
    if (!previewId || openedPreviewRef.current === previewId) return;
    openedPreviewRef.current = previewId;
    const controller = new AbortController();
    api<{ generation: ImageGeneration }>(`/image-generations/${previewId}`, { signal: controller.signal })
      .then((result) => { if (aliveRef.current) setPreview(result.generation); })
      .catch((error: any) => { if (aliveRef.current) notify(error.message || '图片任务详情读取失败', 'error'); });
    navigate(location.pathname, { replace: true, state: null });
  }, [location.state, location.pathname, navigate, notify]);

  const runAction = useCallback(async (task: ImageGeneration, action: 'cancel' | 'retry') => {
    if (busyRef.current) return;
    busyRef.current = task.id;
    setBusyId(task.id);
    try {
      if (action === 'cancel') {
        const result = await post<{ message: string }>(`/image-generations/${task.id}/cancel`);
        notify(result.message || '图片任务已取消');
        void refreshUser();
        setPreview((current) => current?.id === task.id ? { ...current, status: 'canceled', stage: '已取消' } : current);
        await load(true);
      } else {
        await post<{ generation: ImageGeneration }>(`/image-generations/${task.id}/retry`);
        notify('已按相同参数重新提交图片任务');
        void refreshUser();
        setPreview((current) => current?.id === task.id ? null : current);
        if (status !== 'all') setStatus('all'); else await load(true);
      }
    } catch (error: any) {
      notify(error.message, 'error');
      if (error.status === 402) refreshUser();
    } finally {
      busyRef.current = null;
      setBusyId(null);
    }
  }, [status, load, notify, refreshUser]);

  const handleCancel = useCallback((task: ImageGeneration) => { void runAction(task, 'cancel'); }, [runAction]);
  const handleRetry = useCallback((task: ImageGeneration) => { void runAction(task, 'retry'); }, [runAction]);
  const handlePreview = useCallback((task: ImageGeneration) => setPreview(task), []);
  const handleSave = useCallback((task: ImageGeneration) => setSaveTarget(task), []);

  const tabs = useMemo(() => STATUS_TABS.map((tab) => ({ ...tab, valueCount: stats[tab.count] })), [stats]);

  return (
    <div className="page-container tasks-page image-tasks-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">图片任务中心</div>
          <h1>每张图片，都能在这里回看</h1>
          <p>单独跟踪图片生成进度、结果与保存期限，不混入视频任务统计。</p>
        </div>
        <div className="page-heading-actions"><Link to="/images" className="btn btn-primary btn-lg"><ImagePlus size={17}/>去图片生成</Link></div>
      </div>

      <div className="task-stats-grid image-task-stats">
        <div className="task-stat-card total"><span className="task-stat-icon"><ImagePlus size={21}/></span><div><span>图片任务总量</span><strong>{stats.total}</strong><small>仅统计图片生成记录</small></div></div>
        <div className="task-stat-card active"><span className="task-stat-icon"><Clock3 size={21}/></span><div><span>进行中</span><strong>{stats.active}</strong><small>{stats.active ? '页面可见时自动更新进度' : '当前没有运行中的任务'}</small></div></div>
        <div className="task-stat-card success"><span className="task-stat-icon"><CheckCircle2 size={21}/></span><div><span>已完成</span><strong>{stats.succeeded}</strong><small>图片产物可预览或下载</small></div></div>
        <div className="task-stat-card failed"><span className="task-stat-icon"><AlertCircle size={21}/></span><div><span>失败 / 取消</span><strong>{stats.failed + stats.canceled}</strong><small>失败任务可按原参数重试</small></div></div>
      </div>

      <div className="tasks-toolbar panel image-tasks-toolbar">
        <div className="filter-tabs">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return <button type="button" key={tab.value} className={`filter-tab ${status === tab.value ? 'is-active' : ''}`} onClick={() => setStatus(tab.value)}><Icon size={14}/>{tab.label}<span>{tab.valueCount}</span></button>;
          })}
        </div>
        <div className="toolbar-right">
          <div className="search-box"><Search size={16}/><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索提示词、模型或任务 ID" aria-label="搜索图片任务"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')} aria-label="清除搜索"><X size={14}/></button>}</div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRefreshKey((key) => key + 1)} disabled={refreshing}><RefreshCw size={14} className={refreshing ? 'spin' : ''}/>刷新</button>
        </div>
      </div>

      <div className="image-task-grid-panel panel">
        {loading ? <div className="page-loading inner"><Spinner size={22}/><span>正在加载图片任务…</span></div> : generations.length === 0 ? (
          <EmptyState icon={<ImagePlus size={26}/>} title={search || status !== 'all' ? '没有符合条件的图片任务' : '还没有图片生成任务'} description={search || status !== 'all' ? '试试换一个关键词或状态筛选。' : '进入图片生成工作台，提交首个图片任务后可在这里查看。'} action={<Link to="/images" className="btn btn-primary"><ImagePlus size={15}/>去图片生成</Link>}/>
        ) : (
          <div className="image-task-grid">
            {generations.map((task) => (
              <ImageTaskCard
                key={task.id}
                task={task}
                busy={busyId === task.id}
                actionsBusy={busyId !== null}
                canDelete={canManageTasks}
                onPreview={handlePreview}
                onCancel={handleCancel}
                onRetry={handleRetry}
                onSave={handleSave}
                onDelete={requestDelete}
              />
            ))}
          </div>
        )}
      </div>

      <Modal open={Boolean(preview)} onClose={() => setPreview(null)} size="lg" title={preview?.modelName || '图片任务详情'} subtitle={preview ? `${preview.channelName} · ${formatFullDate(preview.createdAt)}` : ''}
        footer={preview ? (
          <>
            <button type="button" className="btn btn-secondary" onClick={() => { void copy(preview.id, '任务 ID 已复制'); }}><Copy size={14}/>复制任务 ID</button>
            <span style={{ flex: 1 }}/>
            {preview.status === 'succeeded' && preview.imageUrl && !artifactUnavailable(preview) && <a className="btn btn-secondary" href={preview.imageUrl} download={`muguang-${preview.id}.${preview.outputFormat || 'png'}`}><Download size={15}/>下载图片</a>}
            {preview.status === 'succeeded' && preview.imageUrl && !artifactUnavailable(preview) && <button type="button" className="btn btn-primary" onClick={() => { setSaveTarget(preview); setPreview(null); }}><Layers3 size={15}/>保存到资产库</button>}
            {!isActiveStatus(preview.status) && <button type="button" className="btn btn-primary" onClick={() => void runAction(preview, 'retry')} disabled={busyId === preview.id || busyId !== null}>{busyId === preview.id ? <Spinner size={14}/> : <RotateCcw size={15}/>}按相同参数重试</button>}
          </>
        ) : null}>
        {preview && (
          <div className="image-task-detail-grid">
            <div className={`image-task-detail-preview ${preview.transparent ? 'is-checker' : ''}`}>
              {preview.imageUrl && !artifactUnavailable(preview) ? <img src={preview.imageUrl} alt="图片任务生成结果"/> : isActiveStatus(preview.status) ? <div className="task-detail-state active"><Spinner size={28}/><h4>{preview.stage || '图片任务运行中'}</h4><div className="mini-progress large"><span><i style={{ width: `${Math.max(5, preview.progress || 0)}%` }}/></span><small>{preview.progress || 0}% · 页面可见时自动更新</small></div></div> : <div className="task-detail-state error"><span><AlertCircle size={28}/></span><h4>{preview.expiredAt ? '图片产物已过期' : statusLabel(preview.status)}</h4><p>{preview.expiredAt ? `图片已于 ${formatFullDate(preview.expiredAt)} 按保存期限清理。任务记录、提示词与规格仍然保留。` : preview.errorMessage || '当前没有可预览的图片文件。'}</p>{preview.refunded && preview.creditsCharged > 0 && <small>已退回 {preview.creditsCharged} 算力</small>}</div>}
            </div>
            <div className="image-task-detail-side">
              <div className="detail-kv"><span>状态</span><StatusPill status={preview.status} label={preview.expiredAt ? '产物已过期' : statusLabel(preview.status)}/></div>
              <div className="detail-kv"><span>API 渠道</span><strong>{preview.channelName}</strong></div>
              <div className="detail-kv"><span>模型</span><strong>{preview.modelName}</strong></div>
              <div className="detail-kv"><span>生成规格</span><strong>{preview.resolution} · {preview.ratio === 'auto' ? '自适应' : preview.ratio} · {preview.outputFormat.toUpperCase()}{preview.quality ? ` · ${preview.quality}` : ''}</strong></div>
              <div className="detail-kv"><span>尺寸</span><strong>{preview.width ? `${preview.width} × ${preview.height}` : '—'}</strong></div>
              <div className="detail-kv"><span>耗时</span><strong>{preview.elapsedMs ? elapsedLabel(preview.elapsedMs) : '—'}</strong></div>
              <div className="detail-kv"><span>算力</span><strong>{preview.creditsCharged ? `${preview.creditsCharged}${preview.refunded ? '（已退回）' : ''}` : '未消耗'}</strong></div>
              <div className="detail-kv"><span>任务 ID</span><strong className="mono">{preview.id}</strong></div>
              {preview.providerTaskId && <div className="detail-kv"><span>渠道任务 ID</span><strong className="mono break">{preview.providerTaskId}</strong></div>}
              <div className="task-detail-prompt"><span>图片描述</span><p>{preview.prompt}</p></div>
              <div className="detail-logs"><h5>任务日志</h5>{(preview.logs || []).map((log, index) => <div className={`detail-log-item level-${log.level}`} key={`${log.at}-${index}`}><i/><div><span>{formatDateTime(log.at)}</span><p>{log.message}</p></div></div>)}{(!preview.logs || preview.logs.length === 0) && <small className="muted">暂无日志</small>}</div>
            </div>
          </div>
        )}
      </Modal>
      <SaveImageAssetModal generation={saveTarget} onClose={() => setSaveTarget(null)}/>
      {canManageTasks && <ConfirmDialog open={Boolean(deleting)} title="删除图片记录" description={<>确定删除图片任务 #{deleting?.id.slice(-6)} 吗？本机保存的图片与缩略图会一并删除，已保存到资产库的独立副本不受影响。</>} confirmText="删除记录" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
    </div>
  );
}
