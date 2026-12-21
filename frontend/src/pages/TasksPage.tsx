import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  AlertCircle, CheckCircle2, Clapperboard, Clock3, Copy, Download, ListChecks, RefreshCw,
  RotateCcw, Search, X, XCircle
} from 'lucide-react';
import { api, post } from '../api';
import { useApp } from '../context';
import { TaskTable } from '../components/TaskTable';
import { useAdminDelete } from '../components/useAdminDelete';
import {
  ConfirmDialog, EmptyState, Modal, Spinner, StatusPill
} from '../components/ui';
import { MODE_LABELS } from '../constants';
import type { Generation } from '../types';
import {
  elapsedLabel, formatDateTime, formatFullDate, isActiveStatus, mergeById, shallowEqualRecord, statusLabel
} from '../utils';
import { useDebounced, usePolling, useRequestSeq } from '../hooks';

interface TaskStats { total: number; active: number; succeeded: number; failed: number; canceled: number; }

export function TasksContent({ admin = false }: { admin?: boolean }) {
  const { notify, refreshUser, copy } = useApp();
  const location = useLocation();
  const navigate = useNavigate();
  const seq = useRequestSeq();
  const [generations, setGenerations] = useState<Generation[]>([]);
  const [stats, setStats] = useState<TaskStats>({ total: 0, active: 0, succeeded: 0, failed: 0, canceled: 0 });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounced(search, 280);
  const [status, setStatus] = useState('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [preview, setPreview] = useState<Generation | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const openedPreviewRef = useRef<string | null>(null);
  const aliveRef = useRef(true);
  useEffect(() => () => { aliveRef.current = false; }, []);

  const load = useCallback(async (silent = false, signal?: AbortSignal) => {
    const ticket = seq.begin();
    if (!silent) setRefreshing(true);
    try {
      const q = new URLSearchParams({ limit: '150' });
      if (status !== 'all') q.set('status', status);
      if (debouncedSearch.trim()) q.set('search', debouncedSearch.trim());
      const res = await api<{ generations: Generation[]; stats: TaskStats }>(`/generations?${q.toString()}`, { signal });
      if (signal?.aborted || !seq.isLatest(ticket)) return;
      const next = res.generations || [];
      setGenerations((prev) => mergeById(prev, next));
      const nextStats = res.stats || { total: 0, active: 0, succeeded: 0, failed: 0, canceled: 0 };
      setStats((prev) => shallowEqualRecord(prev, nextStats) ? prev : nextStats);
      setPreview((prev) => {
        if (!prev) return prev;
        const found = next.find((g) => g.id === prev.id);
        return found && found !== prev ? found : prev;
      });
    } catch (e: any) {
      if (!signal?.aborted && seq.isLatest(ticket) && !silent) notify(e.message || '任务列表加载失败', 'error');
    } finally {
      if (!signal?.aborted && seq.isLatest(ticket)) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [status, debouncedSearch, notify, seq]);

  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<Generation>({
    path: (gen) => `/generations/${gen.id}`,
    successMessage: () => '生成记录已删除',
    onDeleted: async (gen) => {
      setPreview((prev) => prev?.id === gen.id ? null : prev);
      await load(true);
    }
  });
  const canDelete = admin && isAdmin;

  useEffect(() => {
    setLoading(true);
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [load]);

  const anyActive = generations.some((g) => isActiveStatus(g.status));
  usePolling((signal) => load(true, signal), anyActive ? 2600 : null, [load, anyActive]);

  useEffect(() => {
    const previewId = (location.state as any)?.previewId;
    if (!previewId || openedPreviewRef.current === previewId) return;
    openedPreviewRef.current = previewId;
    const controller = new AbortController();
    api<{ generation: Generation }>(`/generations/${previewId}`, { signal: controller.signal })
      .then((res) => { if (aliveRef.current) setPreview(res.generation); })
      .catch((e: any) => { if (aliveRef.current) notify(e.message || '任务详情读取失败', 'error'); });
    navigate(location.pathname, { replace: true, state: null });
  }, [location.state, location.pathname, navigate, notify]);

  const cancel = useCallback(async (gen: Generation) => {
    setBusyId(gen.id);
    try {
      const res = await post<{ message: string }>(`/generations/${gen.id}/cancel`);
      notify(res.message || '任务已取消');
      void refreshUser();
      await load(true);
      setPreview((prev) => prev?.id === gen.id ? { ...prev, status: 'canceled', stage: '已取消' } : prev);
    } catch (e: any) { notify(e.message, 'error'); }
    finally { setBusyId(null); }
  }, [load, notify, refreshUser]);
  const retry = useCallback(async (gen: Generation) => {
    setBusyId(gen.id);
    try {
      const res = await post<{ generation: Generation }>(`/generations/${gen.id}/retry`);
      notify('已按相同参数重新提交，新任务已进入队列');
      void refreshUser();
      if (status !== 'all') setStatus('all'); else await load(true);
      setPreview((prev) => prev?.id === gen.id ? null : prev);
      return res.generation;
    } catch (e: any) { notify(e.message, 'error'); if (e.status === 402) refreshUser(); }
    finally { setBusyId(null); }
  }, [status, load, notify, refreshUser]);

  const tabs = useMemo(() => [
    { value: 'all', label: '全部任务', count: stats.total, icon: ListChecks },
    { value: 'active', label: '进行中', count: stats.active, icon: Clock3 },
    { value: 'succeeded', label: '已完成', count: stats.succeeded, icon: CheckCircle2 },
    { value: 'failed', label: '失败', count: stats.failed, icon: XCircle },
    { value: 'canceled', label: '已取消', count: stats.canceled, icon: XCircle }
  ], [stats]);

  return (
    <>
      <div className="task-stats-grid">
        <div className="task-stat-card total"><span className="task-stat-icon"><ListChecks size={21}/></span><div><span>任务总数</span><strong>{stats.total}</strong><small>所有提交过的视频生成</small></div></div>
        <div className="task-stat-card active"><span className="task-stat-icon"><Clock3 size={21}/></span><div><span>进行中</span><strong>{stats.active}</strong><small>{stats.active ? '后台正在自动更新进度' : '当前没有运行中的任务'}</small></div></div>
        <div className="task-stat-card success"><span className="task-stat-icon"><CheckCircle2 size={21}/></span><div><span>已完成</span><strong>{stats.succeeded}</strong><small>成片已转存到本机</small></div></div>
        <div className="task-stat-card failed"><span className="task-stat-icon"><AlertCircle size={21}/></span><div><span>失败 / 取消</span><strong>{stats.failed + stats.canceled}</strong><small>失败任务的算力会自动退回</small></div></div>
      </div>

      <div className="tasks-toolbar panel">
        <div className="filter-tabs">
          {tabs.map((t) => {
            const Icon = t.icon;
            return <button key={t.value} type="button" className={`filter-tab ${status === t.value ? 'is-active' : ''}`} onClick={() => setStatus(t.value)}><Icon size={14}/>{t.label}<span>{t.count}</span></button>;
          })}
        </div>
        <div className="toolbar-right">
          <div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索片段、提示词、模型或任务 ID"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')}><X size={14}/></button>}</div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => load()} disabled={refreshing}><RefreshCw size={14} className={refreshing ? 'spin' : ''}/>刷新</button>
        </div>
      </div>

      <div className="tasks-table-panel panel">
        {loading ? <div className="page-loading inner"><Spinner size={22}/><span>正在加载任务…</span></div> : generations.length === 0 ? (
          <EmptyState icon={<ListChecks size={26}/>} title={search || status !== 'all' ? '没有符合条件的任务' : '还没有生成任务'} description={search || status !== 'all' ? '试试换一个关键词或状态筛选。' : '进入任意短剧项目的创作台，选择 API 渠道并提交第一个镜头。'} action={<Link to="/projects" className="btn btn-primary"><Clapperboard size={15}/>去短剧项目</Link>}/>
        ) : (
          <TaskTable generations={generations} admin={canDelete} busyId={busyId} onPreview={setPreview} onCancel={cancel} onRetry={retry} onDelete={canDelete ? requestDelete : undefined}/>
        )}
      </div>

      <Modal
        open={Boolean(preview)} onClose={() => setPreview(null)} size="lg"
        title={preview?.shotTitle || '任务详情'} subtitle={preview ? `${preview.projectTitle || '独立任务'}${preview.shotCode ? ` · ${preview.shotCode}` : ''} · ${formatFullDate(preview.createdAt)}` : ''}
        footer={preview ? (
          <>
            <button type="button" className="btn btn-secondary" onClick={() => { void copy(preview.id, '任务 ID 已复制'); }}><Copy size={14}/>复制任务 ID</button>
            <span style={{ flex: 1 }}/>
            {preview.status === 'succeeded' && preview.videoUrl && !preview.expiredAt && <a className="btn btn-secondary" href={preview.videoUrl} download={`muguang-${preview.id}.mp4`}><Download size={15}/>下载成片</a>}
            {preview.status === 'succeeded' && preview.expiredAt && <small className="task-expired-hint">成片已于 {formatFullDate(preview.expiredAt)} 按保存期限清理</small>}
            <button type="button" className="btn btn-primary" onClick={() => { void retry(preview); setPreview(null); }} disabled={busyId === preview.id}><RotateCcw size={15}/>按相同参数重试</button>
          </>
        ) : null}
      >
        {preview && (
          <div className="task-detail-grid">
            <div className="task-detail-preview">
              {preview.status === 'succeeded' && preview.videoUrl && !preview.expiredAt ? (
                <div className="task-detail-video"><video src={preview.videoUrl} poster={preview.thumbUrl || undefined} controls autoPlay playsInline/></div>
              ) : preview.status === 'succeeded' && preview.expiredAt ? (
                <div className="task-detail-state error"><span><Clock3 size={30}/></span><h4>视频产物已过期</h4><p>成片已于 {formatFullDate(preview.expiredAt)} 按保存期限清理。任务记录、镜头信息和提示词仍然保留。</p></div>
              ) : isActiveStatus(preview.status) ? (
                <div className="task-detail-state active"><Spinner size={30}/><h4>{preview.stage || '任务运行中'}</h4><div className="mini-progress large"><span><i style={{ width: `${Math.max(5, preview.progress)}%` }}/></span><small>{preview.progress}% · 状态每 3 秒自动刷新</small></div></div>
              ) : (
                <div className="task-detail-state error"><span><AlertCircle size={30}/></span><h4>{preview.status === 'canceled' ? '任务已取消' : preview.status === 'failed' ? '生成失败' : statusLabel(preview.status)}</h4><p>{preview.errorMessage || (preview.status === 'canceled' ? '任务在完成前被取消，已退回算力。' : '没有可预览的成片。')}</p>{preview.refunded && preview.creditsCharged > 0 && <small>已退回 {preview.creditsCharged} 算力</small>}</div>
              )}
              <div className="task-detail-prompt"><span>画面描述</span><p>{preview.prompt}</p></div>
            </div>
            <div className="task-detail-side">
              <div className="detail-kv"><span>状态</span><StatusPill status={preview.status} label={statusLabel(preview.status)}/></div>
              <div className="detail-kv"><span>API 渠道</span><strong>{preview.channelName}</strong></div>
              <div className="detail-kv"><span>模型</span><strong>{preview.modelName}</strong></div>
              <div className="detail-kv"><span>生成规格</span><strong>{preview.resolution} · {preview.duration}s · {preview.ratio}</strong></div>
              <div className="detail-kv"><span>创作模式</span><strong>{MODE_LABELS[preview.mode] || preview.mode}</strong></div>
              {preview.voice && <div className="detail-kv"><span>音色参考</span><strong>{preview.voice}</strong></div>}
              <div className="detail-kv"><span>提交人</span><strong>{preview.userName || '—'}</strong></div>
              <div className="detail-kv"><span>任务 ID</span><strong className="mono">{preview.id}</strong></div>
              {preview.providerTaskId && <div className="detail-kv"><span>渠道任务 ID</span><strong className="mono break">{preview.providerTaskId}</strong></div>}
              <div className="detail-kv"><span>耗时</span><strong>{preview.elapsedMs ? elapsedLabel(preview.elapsedMs) : '—'}</strong></div>
              <div className="detail-kv"><span>算力</span><strong>{preview.creditsCharged ? `${preview.creditsCharged} 算力${preview.refunded ? '（已退回）' : ''}` : '未消耗'}</strong></div>
              {preview.actualCost !== null && preview.actualCost !== undefined && <div className="detail-kv"><span>渠道实扣</span><strong>¥{Number(preview.actualCost).toFixed(2)}</strong></div>}
              <div className="detail-logs">
                <h5>任务日志</h5>
                {(preview.logs || []).map((log, i) => (
                  <div className={`detail-log-item level-${log.level}`} key={i}><i/><div><span>{formatDateTime(log.at)}</span><p>{log.message}</p></div></div>
                ))}
                {(!preview.logs || preview.logs.length === 0) && <small className="muted">暂无日志</small>}
              </div>
            </div>
          </div>
        )}
      </Modal>
      {canDelete && <ConfirmDialog open={Boolean(deleting)} title="删除生成记录" description={<>确定删除任务 #{deleting?.id.slice(-6)} 吗？本机保存的成片与封面会一并删除，已有项目与片段保持不变。</>} confirmText="删除记录" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
    </>
  );
}

export default function TasksPage() {
  const { user } = useApp();
  return (
    <div className="page-container tasks-page">
      <div className="page-heading">
        <div>
      <div className="eyebrow">视频任务中心</div>
          <h1>每一个镜头，都在这里落地</h1>
          <p>实时跟踪视频生成任务，查看进度、成片与完整日志；统计仅包含视频任务。</p>
        </div>
      <div className="page-heading-actions"><Link to="/projects" className="btn btn-primary btn-lg"><Clapperboard size={17}/>去创作台生成</Link></div>
      </div>
      <TasksContent admin={user?.role === 'admin'}/>
    </div>
  );
}
