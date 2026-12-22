// language: TSX, file: frontend/src/pages/admin/AdminProjects.tsx
// Admin · cross-project table: rename, per-episode cost, jump-off links, admin-only delete.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Clapperboard, Coins, FolderOpen, Pencil, Plus, Search, Sparkles, Trash2, X } from 'lucide-react';
import { api } from '../../api';
import { useApp } from '../../context';
import { useRequestSeq } from '../../hooks';
import { RenameProjectModal } from '../../components/RenameProjectModal';
import { ProjectCostModal } from '../../components/ProjectCostModal';
import { ConfirmDialog, EmptyState, Spinner, StatusPill } from '../../components/ui';
import { useAdminDelete } from '../../components/useAdminDelete';
import type { Project } from '../../types';
import { shortPrompt, timeAgo } from '../../utils';
import '../../styles/admin.css';
// ================= Projects (admin view) =================
export function AdminProjects() {
  const { notify } = useApp();
  const seq = useRequestSeq();
  const [projects, setProjects] = useState<Project[]>([]); const [loading, setLoading] = useState(true); const [search, setSearch] = useState('');
  const [renaming, setRenaming] = useState<Project | null>(null);
  const [costProject, setCostProject] = useState<Project | null>(null);
  async function load(signal?: AbortSignal) {
    const ticket = seq.begin();
    try {
      const r = await api<{ projects: Project[] }>(`/projects${search.trim() ? `?search=${encodeURIComponent(search.trim())}` : ''}`, { signal });
      if (signal?.aborted || !seq.isLatest(ticket)) return;
      setProjects(r.projects || []);
    } catch (e: any) {
      if (!signal?.aborted && seq.isLatest(ticket)) notify(e.message || '项目列表加载失败', 'error');
    } finally {
      if (!signal?.aborted && seq.isLatest(ticket)) setLoading(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => { void load(controller.signal); }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search]);
  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<Project>({
    path: (project) => `/projects/${project.id}`,
    successMessage: (project) => `已删除《${project.title}》`,
    onDeleted: async () => { await load(); }
  });
  return (
    <div className="admin-page">
      <div className="assets-toolbar panel"><div className="assets-toolbar-row"><div><strong>全部短剧项目</strong><span className="muted small" style={{ marginLeft: 10 }}>共 {projects.length} 个 · 剧本工坊与视频创作台共用同一份项目数据</span></div><div className="toolbar-right"><div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索项目名称、题材或梗概" aria-label="搜索全部项目"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')} aria-label="清除搜索"><X size={13}/></button>}</div><Link to="/projects?new=1" className="btn btn-primary btn-sm"><Plus size={15}/>新建项目</Link></div></div></div>
      <div className="admin-table-card">
        {loading ? <div className="page-loading inner"><Spinner size={20}/></div> : projects.length > 0 && (
          <table className="admin-table">
            <thead><tr><th>项目</th><th>题材 / 画幅</th><th>分集与片段</th><th>成片进度</th><th>负责人</th><th>最近更新</th><th className="align-right">操作</th></tr></thead>
            <tbody>{projects.map((p) => <tr key={p.id}><td><div className="user-cell"><div className="project-mini-cover"><Clapperboard size={17}/></div><div><button type="button" className="project-cost-link" title={`查看《${p.title}》每集消耗`} onClick={() => setCostProject(p)}><strong>{p.title}</strong><span>{shortPrompt(p.synopsis, 40)}</span></button></div></div></td><td><strong>{p.genre}</strong><small className="block-muted">{p.aspectRatio} · {p.style}</small></td><td><span>{p.episodeCount} 集 · {p.shotCount} 个片段</span></td><td><div className="table-progress"><span><i style={{ width: `${Math.round(((p.readyCount || 0) / Math.max(1, p.shotCount || 1)) * 100)}%` }}/></span><small>{p.readyCount || 0}/{p.shotCount || 0}</small></div></td><td><span className="muted small">{p.ownerName || '—'}</span></td><td><StatusPill status={p.status}/><small className="block-muted">{timeAgo(p.updatedAt)}</small></td><td><div className="task-actions"><button type="button" className="btn btn-soft btn-xs" aria-label={`改名项目《${p.title}》`} onClick={() => setRenaming(p)}><Pencil size={13}/>改名</button><button type="button" className="btn btn-soft btn-xs" aria-label={`查看项目《${p.title}》每集消耗`} onClick={() => setCostProject(p)}><Coins size={13}/>每集消耗</button><Link to={`/projects/${p.id}/script`} className="btn btn-soft btn-xs"><FileTextIcon/>剧本工坊</Link><Link to={`/studio/${p.id}`} className="btn btn-secondary btn-xs"><Clapperboard size={13}/>视频台</Link>{isAdmin && <button type="button" className="btn btn-secondary btn-xs danger-hover" title="删除项目（仅管理员）" aria-label={`删除项目《${p.title}》`} onClick={() => requestDelete(p)}><Trash2 size={14}/>删除</button>}</div></td></tr>)}</tbody>
          </table>
        )}
        {!loading && projects.length === 0 && <EmptyState compact title="没有找到项目" description="换一个关键词试试。"/>}
      </div>
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除短剧项目" description={<>确定要删除《{deleting?.title}》吗？该项目的分集与片段会一并移除，已有生成成片会保留在任务中心。此操作不可撤销。</>} confirmText="确认删除" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
      <RenameProjectModal project={renaming} onClose={() => setRenaming(null)} onSaved={() => load()}/>
      <ProjectCostModal project={costProject} onClose={() => setCostProject(null)}/>
    </div>
  );
}
function FileTextIcon() { return <Sparkles size={13}/>; }
