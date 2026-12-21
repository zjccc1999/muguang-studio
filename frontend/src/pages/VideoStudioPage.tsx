import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Clapperboard, FolderKanban, FolderOpen, Images, ListChecks, Sparkles } from 'lucide-react';
import { api } from '../api';
import type { Episode, Project, ProjectDetail } from '../types';
import { CoverArt } from '../components/CoverArt';
import { EmptyState, Spinner } from '../components/ui';

function episodeProgress(ep: Episode) {
  const total = ep.shots.length;
  const ready = ep.shots.filter((s) => s.status === 'succeeded').length;
  const active = ep.shots.filter((s) => s.status === 'generating' || s.status === 'queued' || s.status === 'submitting' || s.status === 'processing').length;
  const failed = ep.shots.filter((s) => s.status === 'failed').length;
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
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    setLoading(true);
    api<ProjectDetail>(`/projects/${projectId}`).then((d) => { if (alive) setDetail(d); })
      .catch((e: any) => { if (alive) setError(e.message || '加载项目失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [projectId]);

  if (loading) return <div className="video-studio-page"><div className="page-loading inner"><Spinner size={22}/><span>正在打开项目文件夹…</span></div></div>;
  if (error || !detail) return <div className="video-studio-page"><EmptyState icon={<FolderOpen size={28}/>} title="项目打不开" description={error || '项目不存在或已删除'} action={<Link to="/studio" className="btn btn-primary">返回视频台</Link>}/></div>;

  const { project, episodes } = detail;
  const totalShots = episodes.reduce((n, e) => n + e.shots.length, 0);
  const readyShots = episodes.reduce((n, e) => n + e.shots.filter((s) => s.status === 'succeeded').length, 0);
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
          <div className="video-episode-summary"><span>{episodes.length} 个分集文件夹</span><span>{totalShots} 个片段</span><span>{readyShots} 个已生成</span></div>
        </div>
        <div className="video-studio-top-actions">
          <Link to={`/projects/${projectId}/script`} className="btn btn-secondary btn-sm"><Sparkles size={14}/>剧本工坊</Link>
        </div>
      </div>
      {episodes.length === 0 ? <EmptyState icon={<FolderOpen size={28}/>} title="还没有分集文件夹" description="在剧本工坊或项目管理里为这个项目新增分集。" action={<Link to={`/projects/${projectId}/script`} className="btn btn-primary">去剧本工坊</Link>}/>
        : <>
          <div className="video-section-heading"><div><h2>分集文件夹</h2><p>点击某一集，进入该集的片段列表和视频创作台。</p></div><span>{episodes.length} 集</span></div>
          <div className="video-episode-grid">
            {episodes.map((ep) => {
              const meta = episodeProgress(ep);
              return (
                <Link to={`/studio/${projectId}/episodes/${ep.id}`} key={ep.id} className="video-episode-folder">
                  <div className="video-episode-folder-top">
                    <span className="video-episode-folder-icon"><FolderOpen size={22}/></span>
                    <span className="video-episode-number">第 {ep.number} 集</span>
                    <span className="video-episode-arrow"><ArrowRight size={16}/></span>
                  </div>
                  <div className="video-episode-folder-body">
                    <h3>{ep.title}</h3>
                    <p>{meta.total} 个片段 · {meta.ready} 个已完成{meta.active ? ` · ${meta.active} 个进行中` : ''}{meta.failed ? ` · ${meta.failed} 个失败` : ''}</p>
                    <div className="video-episode-progress"><i style={{ width: `${Math.max(meta.pct, meta.total ? 4 : 0)}%` }}/></div>
                  </div>
                  <div className="video-episode-folder-foot"><span><ListChecks size={13}/>{meta.ready}/{meta.total} 片段已生成</span><strong>进入片段<ArrowRight size={13}/></strong></div>
                </Link>
              );
            })}
          </div>
        </>}
    </div>
  );
}
