import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CirclePlus, Clapperboard, FolderKanban, FolderOpen, Images, ListChecks, Pencil, Sparkles, Trash2 } from 'lucide-react';
import { api, patch, post } from '../api';
import { useApp } from '../context';
import type { Episode, Project, ProjectDetail } from '../types';
import { CoverArt } from '../components/CoverArt';
import { ConfirmDialog, EmptyState, Modal, Spinner } from '../components/ui';
import { useAdminDelete } from '../components/useAdminDelete';

// Shot rows are persisted as draft / generating / ready / failed; "succeeded" is accepted for older payloads.
function isShotReady(status: string) {
  return status === 'ready' || status === 'succeeded';
}

function episodeProgress(ep: Episode) {
  let ready = 0, active = 0, failed = 0;
  for (const s of ep.shots) {
    if (isShotReady(s.status)) ready++;
    else if (s.status === 'generating' || s.status === 'queued' || s.status === 'submitting' || s.status === 'processing') active++;
    else if (s.status === 'failed') failed++;
  }
  const total = ep.shots.length;
  return { total, ready, active, failed, pct: total ? Math.round((ready / total) * 100) : 0 };
}

export function VideoStudioHome() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    api<{ projects: Project[] }>('/projects').then((res) => { if (alive) setProjects(res.projects || []); })
      .catch((e: any) => { if (alive) setError(e.message || '加载项目失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  return (
    <div className="video-studio-page">
      <div className="video-studio-top">
        <div>
          <div className="video-studio-eyebrow"><Clapperboard size={14}/>VIDEO STUDIO</div>
          <h1>视频台</h1>
          <p>先选一个项目文件夹，再进入分集文件夹，打开某一集处理里面的片段。</p>
        </div>
        <Link to="/projects" className="btn btn-secondary btn-sm"><FolderKanban size={14}/>项目管理</Link>
      </div>
      {error && <div className="studio-notice warning"><span>{error}</span></div>}
      {loading ? <div className="page-loading inner"><Spinner size={22}/><span>正在读取项目文件夹…</span></div>
        : projects.length === 0 ? <EmptyState icon={<FolderOpen size={28}/>} title="还没有项目文件夹" description="先到项目管理创建一个短剧项目，视频台会按项目自动分成文件夹。" action={<Link to="/projects" className="btn btn-primary">去项目管理</Link>}/>
        : <div className="video-project-grid">
          {projects.map((p, i) => (
            <Link to={`/studio/${p.id}`} key={p.id} className="video-project-folder">
              <CoverArt project={p} index={i} className="video-project-cover"/>
              <div className="video-project-folder-body">
                <div className="video-folder-kicker"><FolderOpen size={14}/>项目文件夹</div>
                <h2>{p.title}</h2>
                <p>{p.synopsis || '还没有填写故事梗概。'}</p>
                <div className="video-folder-meta">
                  <span><Images size={13}/>{p.episodeCount ?? 0} 集</span>
                  <span><Clapperboard size={13}/>{p.shotCount ?? 0} 个片段</span>
                  <span className="video-folder-open">打开分集<ArrowRight size={13}/></span>
                </div>
              </div>
            </Link>
          ))}
        </div>}
    </div>
  );
}

export function VideoStudioEpisodesPage() {
  const { id } = useParams();
  const projectId = Number(id);
  const navigate = useNavigate();
  const { notify } = useApp();
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [episodeTitle, setEpisodeTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const createOpenRef = useRef(false);
  const [renameTarget, setRenameTarget] = useState<Episode | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [renaming, setRenaming] = useState(false);
  const renameBusyRef = useRef(false);
  const episodeDeletion = useAdminDelete<Episode>({
    path: (ep) => `/episodes/${ep.id}`,
    successMessage: () => '分集已删除',
    onDeleted: (ep) => {
      setDetail((prev) => prev ? { ...prev, episodes: prev.episodes.filter((e) => e.id !== ep.id) } : prev);
    },
  });
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    api<ProjectDetail>(`/projects/${projectId}`).then((d) => { if (alive) setDetail(d); })
      .catch((e: any) => { if (alive) setError(e.message || '加载项目失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [projectId]);

  function openCreateEpisode() {
    // Match the server: the next episode number is MAX(number) + 1, which can differ from the count after deletions.
    const nextNumber = (detail?.episodes || []).reduce((max, ep) => Math.max(max, Number(ep.number) || 0), 0) + 1;
    if (creatingRef.current || createOpenRef.current) return;
    setEpisodeTitle(`第${nextNumber}集 · 新篇章`);
    createOpenRef.current = true;
    setCreateOpen(true);
  }
  function closeCreateEpisode() {
    if (creatingRef.current) return;
    createOpenRef.current = false;
    setCreateOpen(false);
  }
  async function createEpisode() {
    if (creatingRef.current) return;
    const title = episodeTitle.trim();
    if (!title) { notify('请先填写分集标题', 'error'); return; }
    creatingRef.current = true;
    setCreating(true);
    try {
      const d = await post<ProjectDetail>(`/projects/${projectId}/episodes`, { title });
      setCreateOpen(false);
      createOpenRef.current = false;
      // Stay on the project folder so the new episode card is visible in place.
      setDetail(d);
      notify('已新增分集');
    } catch (e: any) { notify(e.message || '新增分集失败', 'error'); }
    finally { creatingRef.current = false; setCreating(false); }
  }
  function openRenameEpisode(ep: Episode) {
    if (renameBusyRef.current) return;
    setRenameTarget(ep);
    setRenameTitle(ep.title);
  }
  function closeRenameEpisode() {
    if (renameBusyRef.current) return;
    setRenameTarget(null);
  }
  async function submitRenameEpisode() {
    if (renameBusyRef.current || !renameTarget) return;
    const title = renameTitle.trim();
    if (!title) { notify('请填写分集标题', 'error'); return; }
    renameBusyRef.current = true;
    setRenaming(true);
    const target = renameTarget;
    try {
      await patch(`/episodes/${target.id}`, { title });
      setDetail((prev) => prev ? { ...prev, episodes: prev.episodes.map((e) => e.id === target.id ? { ...e, title } : e) } : prev);
      setRenameTarget(null);
      notify('分集标题已更新');
    } catch (e: any) { notify(e.message || '重命名失败', 'error'); }
    finally { renameBusyRef.current = false; setRenaming(false); }
  }

  if (loading) return <div className="video-studio-page"><div className="page-loading inner"><Spinner size={22}/><span>正在打开项目文件夹…</span></div></div>;
  if (error || !detail) return <div className="video-studio-page"><EmptyState icon={<FolderOpen size={28}/>} title="项目打不开" description={error || '项目不存在或已删除'} action={<Link to="/studio" className="btn btn-primary">返回视频台</Link>}/></div>;

  const { project, episodes } = detail;
  const totalShots = episodes.reduce((n, e) => n + e.shots.length, 0);
  const readyShots = episodes.reduce((n, e) => n + e.shots.filter((s) => isShotReady(s.status)).length, 0);
  return (
    <div className="video-studio-page">
      <div className="video-studio-breadcrumb-row">
        <button type="button" className="icon-btn soft" onClick={() => navigate('/studio')} aria-label="返回视频台"><ArrowLeft size={16}/></button>
        <div className="video-studio-breadcrumb"><Link to="/studio">视频台</Link><span>/</span><strong>{project.title}</strong></div>
      </div>
      <div className="video-studio-top">
        <div>
          <div className="video-studio-eyebrow"><FolderOpen size={14}/>PROJECT FOLDER</div>
          <h1>{project.title}</h1>
          <p>{project.synopsis || '还没有填写故事梗概。'}</p>
          <div className="video-episode-summary-row">
            <div className="video-episode-summary"><span>{episodes.length} 个分集文件夹</span><span>{totalShots} 个片段</span><span>{readyShots} 个已生成</span></div>
            <button type="button" className="video-add-episode-btn" onClick={openCreateEpisode} aria-label="新增分集" title="新增分集（不自动创建片段）"><CirclePlus size={15}/>新增分集</button>
          </div>
        </div>
        <div className="video-studio-top-actions">
          <Link to={`/projects/${projectId}/script`} className="btn btn-secondary btn-sm"><Sparkles size={14}/>剧本工坊</Link>
        </div>
      </div>
      {episodes.length === 0 ? <EmptyState icon={<FolderOpen size={28}/>} title="还没有分集文件夹" description="点击上方「新增分集」创建第一集，也可以到剧本工坊补充剧本。" action={<Link to={`/projects/${projectId}/script`} className="btn btn-primary">去剧本工坊</Link>}/>
        : <>
          <div className="video-section-heading"><div><h2>分集文件夹</h2><p>点击某一集，进入该集的片段列表和视频创作台。</p></div><span>{episodes.length} 集</span></div>
          <div className="video-episode-grid">
            {episodes.map((ep) => {
              const meta = episodeProgress(ep);
              const cannotDelete = episodes.length <= 1 || episodeDeletion.busy || Boolean(episodeDeletion.target);
              return (
                <div className="video-episode-folder" key={ep.id}>
                  <Link to={`/studio/${projectId}/episodes/${ep.id}`} className="video-episode-folder-link" aria-label={`进入分集 ${ep.title}`}>
                    <div className="video-episode-folder-top">
                      <span className="video-episode-folder-icon"><FolderOpen size={22}/></span>
                      <span className="video-episode-number">第 {ep.number} 集</span>
                    </div>
                    <div className="video-episode-folder-body">
                      <h3 title={ep.title}>{ep.title}</h3>
                      <p>{meta.total} 个片段 · {meta.ready} 个已完成{meta.active ? ` · ${meta.active} 个进行中` : ''}{meta.failed ? ` · ${meta.failed} 个失败` : ''}</p>
                      <div className="video-episode-progress"><i style={{ width: `${Math.max(meta.pct, meta.total ? 4 : 0)}%` }}/></div>
                    </div>
                    <div className="video-episode-folder-foot"><span><ListChecks size={13}/>{meta.ready}/{meta.total} 片段已生成</span><strong>进入片段<ArrowRight size={13}/></strong></div>
                  </Link>
                  <div className="video-episode-card-actions">
                    <button type="button" className="video-episode-action" title="重命名分集" aria-label={`重命名分集：${ep.title}`} onClick={() => openRenameEpisode(ep)}><Pencil size={14}/></button>
                    {episodeDeletion.isAdmin && <button type="button" className="video-episode-action danger" disabled={cannotDelete} title={episodes.length <= 1 ? '每个项目至少保留一个分集' : '删除分集（仅管理员）'} aria-label={`删除分集：${ep.title}（仅管理员）`} onClick={() => { if (ep.shots.some((s) => s.status === 'generating' || s.status === 'queued' || s.status === 'submitting' || s.status === 'processing')) { notify('该分集仍有片段在生成中，请等待任务结束后再删除', 'info'); return; } episodeDeletion.requestDelete(ep); }}><Trash2 size={14}/></button>}
                  </div>
                </div>
              );
            })}
          </div>
        </>}
      <Modal
        open={createOpen} onClose={closeCreateEpisode} size="sm"
        title="新增分集" subtitle="只新增分集文件夹，不会自动创建片段；进入分集后再按需添加片段。"
        footer={<><button type="button" className="btn btn-secondary" onClick={closeCreateEpisode} disabled={creating}>取消</button><button type="button" className="btn btn-primary" onClick={createEpisode} disabled={creating || !episodeTitle.trim()}>{creating && <Spinner size={15}/>}创建分集</button></>}
      >
        <label className="form-field"><span className="form-label">分集标题</span><input className="input" autoFocus aria-label="分集标题" value={episodeTitle} disabled={creating} onChange={(e) => setEpisodeTitle(e.target.value)} maxLength={40} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); createEpisode(); } }}/></label>
      </Modal>
      {renameTarget && <Modal
        open onClose={closeRenameEpisode} size="sm"
        title="重命名分集" subtitle="只修改分集标题，不影响其中的片段。"
        footer={<><button type="button" className="btn btn-secondary" onClick={closeRenameEpisode} disabled={renaming}>取消</button><button type="button" className="btn btn-primary" onClick={submitRenameEpisode} disabled={renaming || !renameTitle.trim()}>{renaming && <Spinner size={15}/>}保存标题</button></>}
      >
        <label className="form-field"><span className="form-label">分集标题</span><input className="input" autoFocus aria-label="分集标题" value={renameTitle} disabled={renaming} onChange={(e) => setRenameTitle(e.target.value)} maxLength={50} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submitRenameEpisode(); } }}/></label>
      </Modal>}
      {episodeDeletion.isAdmin && <ConfirmDialog
        open={Boolean(episodeDeletion.target)}
        title="删除分集"
        description={<>确定删除「{episodeDeletion.target?.title}」吗？分集内的片段会一并删除，已有生成成片仍保留在任务中心。</>}
        confirmText="删除分集（仅管理员）"
        loading={episodeDeletion.busy}
        onClose={episodeDeletion.cancelDelete}
        onConfirm={episodeDeletion.confirmDelete}
      />}
    </div>
  );
}
