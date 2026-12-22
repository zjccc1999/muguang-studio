// language: TSX, file: frontend/src/pages/admin/AdminLogs.tsx
// Admin · global audit log table with debounced search and IP geolocation.
import { useEffect, useState } from 'react';
import { AlertCircle, Search, X } from 'lucide-react';
import { api } from '../../api';
import { useApp } from '../../context';
import { useIpGeo, useRequestSeq } from '../../hooks';
import { EmptyState, Spinner } from '../../components/ui';
import type { ActivityLog } from '../../types';
import { formatFullDate } from '../../utils';
import '../../styles/admin.css';
// ================= Logs =================
export function AdminLogs() {
  const { notify } = useApp();
  const seq = useRequestSeq();
  const [logs, setLogs] = useState<ActivityLog[]>([]); const [loading, setLoading] = useState(true); const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  async function load(signal?: AbortSignal) {
    const ticket = seq.begin();
    try {
      const r = await api<{ logs: ActivityLog[] }>(`/admin/logs?limit=200${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}`, { signal });
      if (signal?.aborted || !seq.isLatest(ticket)) return;
      setLogs(r.logs || []); setError('');
    } catch (e: any) {
      if (!signal?.aborted && seq.isLatest(ticket)) { setError(e.message || '操作日志加载失败，请稍后重试'); notify(e.message || '操作日志加载失败', 'error'); }
    } finally {
      if (!signal?.aborted && seq.isLatest(ticket)) setLoading(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => { void load(controller.signal); }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search]);
  const geo = useIpGeo(logs.map((l) => l.ip), 60);
  return (
    <div className="admin-page">
      <div className="assets-toolbar panel"><div className="assets-toolbar-row"><div><strong>操作审计日志</strong><span className="muted small" style={{ marginLeft: 10 }}>记录登录、项目、素材、渠道与任务操作</span></div><div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索操作人、动作或详情" aria-label="搜索操作日志"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')} aria-label="清除搜索"><X size={13}/></button>}</div></div></div>
      <div className="admin-table-card">
        {loading ? <div className="page-loading inner"><Spinner size={20}/></div> : logs.length > 0 && (
          <table className="admin-table">
            <thead><tr><th>时间</th><th>操作人</th><th>IP 地址</th><th>动作</th><th>对象</th><th>详情</th></tr></thead>
            <tbody>{logs.map((l) => <tr key={l.id}><td><span className="mono small">{formatFullDate(l.createdAt)}</span></td><td><strong>{l.userName}</strong></td><td><span className="log-ip-chip mono">{l.ip || '—'}</span>{l.ip && geo[l.ip] && <small className="log-geo" title={`ip.sb：${geo[l.ip].sources?.ipSb?.location || geo[l.ip].sources?.ipSb?.error || '—'} ｜ ipip.net：${geo[l.ip].sources?.ipip?.location || geo[l.ip].sources?.ipip?.error || '—'}`}>{geo[l.ip].location}{geo[l.ip].isp ? ` · ${geo[l.ip].isp}` : ''}</small>}</td><td><span className="log-action-chip">{l.action}</span></td><td><span className="mono small muted">{l.targetType}{l.targetId ? ` #${l.targetId.slice(0, 10)}` : ''}</span></td><td><span className="muted small">{l.detail || '—'}</span></td></tr>)}</tbody>
          </table>
        )}
        {!loading && logs.length === 0 && <EmptyState compact icon={error ? <AlertCircle size={22}/> : undefined} title={error ? '日志暂时打不开' : '没有找到日志'} description={error || '换一个关键词试试。'} action={error ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => { void load(); }}>重试</button> : undefined}/>}
      </div>
    </div>
  );
}
