import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowUpRight, ChevronRight, Clapperboard, Coins, Copy, FolderPlus, ImagePlus,
  Layers3, PlayCircle, Plus, RadioTower, Sparkles, Video, WandSparkles
} from 'lucide-react';
import { api } from '../api';
import { useApp } from '../context';
import { CoverArt } from '../components/CoverArt';
import { TaskTable } from '../components/TaskTable';
import { EmptyState, Spinner, StatusPill } from '../components/ui';
import { PROVIDER_SHORT } from '../constants';
import type { Channel, Generation, Project, PromptTemplate, User } from '../types';
import { formatCredits, formatDuration, greeting, todayLabel } from '../utils';

interface DashboardData {
  user: User;
  // The list members are optional: a server that narrows the payload (or a partial
  // response) must render an empty dashboard, never throw during render.
  stats?: { projects: number; videos: number; active: number; failed: number; totalDuration: number; shots: number; readyShots: number };
  projects?: Project[];
  recentGenerations?: Generation[];
  channels?: Channel[];
  defaultChannelId?: number | null;
  templates?: PromptTemplate[];
}

export default function HomePage() {
  const { user, notify, setUser, copy } = useApp();
  const navigate = useNavigate();
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api<DashboardData>('/dashboard', { signal: controller.signal }).then((res) => {
      if (!alive) return;
      setData(res);
      setUser(res.user);
    }).catch((e: any) => {
      if (!alive) return;
      setError(e.message || '首页数据加载失败，请稍后重试');
      notify(e.message || '首页数据加载失败', 'error');
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; controller.abort(); };
  }, [reloadKey]);

  if (loading) {
    return <div className="page-loading"><Spinner size={24}/><span>正在整理你的片场…</span></div>;
  }
  if (!data) {
    return (
      <div className="page-container">
        <div className="panel">
          <EmptyState icon={<Clapperboard size={24}/>} title="片场暂时打不开" description={error || '首页数据暂不可用，请稍后重试。'}
            action={<button type="button" className="btn btn-primary" onClick={() => setReloadKey((key) => key + 1)}>重新加载</button>}/>
        </div>
      </div>
    );
  }

  const projects = data.projects ?? [];
  const channels = data.channels ?? [];
  const recentGenerations = data.recentGenerations ?? [];
  const templates = data.templates ?? [];
  const stats = data.stats ?? { projects: 0, videos: 0, active: 0, failed: 0, totalDuration: 0, shots: 0, readyShots: 0 };
  const latest = projects[0];
  const statCards = [
    { label: '短剧项目', value: stats.projects, sub: `共 ${stats.shots} 个片段`, icon: Layers3, tone: 'blue' },
    { label: '已生成成片', value: stats.videos, sub: `累计 ${formatDuration(stats.totalDuration)} 影像`, icon: Video, tone: 'violet' },
    { label: '生成中任务', value: stats.active, sub: stats.active ? '任务正在片场运转' : '片场目前很安静', icon: RadioTower, tone: 'amber' },
    { label: '可用算力', value: formatCredits(user?.credits), sub: '用于提交新的生成任务', icon: Coins, tone: 'green' }
  ];

  return (
    <div className="page-container home-page">
      <div className="home-greeting">
        <div>
          <div className="eyebrow">{todayLabel()}</div>
          <h1>{greeting()}，{user?.name}<span className="greeting-dot">。</span></h1>
          <p>片场已经就绪，下一束光落在哪里？</p>
        </div>
        <div className="home-greeting-actions">
          <Link to="/projects?new=1" className="btn btn-secondary"><FolderPlus size={16}/>新建短剧项目</Link>
          {latest ? (
            <Link to={`/studio/${latest.id}`} className="btn btn-primary"><Clapperboard size={16}/>继续创作<ArrowUpRight size={15}/></Link>
          ) : (
            <Link to="/projects?new=1" className="btn btn-primary"><Plus size={16}/>开始第一部短剧</Link>
          )}
        </div>
      </div>

      <section className="home-hero">
        <div className="home-hero-glow"/>
        <div className="home-hero-copy">
          <span className="hero-pill"><Sparkles size={13}/>从灵感到成片，只隔一个镜头</span>
          <h2>把文字里的画面，<br/>交给<span>会拍戏的 AI。</span></h2>
          <p>选择 API 渠道与模型，上传角色、场景与音色参考，<br/>在同一个工作流里完成分集、生成、预览和转存。</p>
          <div className="home-hero-actions">
            {latest ? (
              <Link to={`/studio/${latest.id}`} className="btn btn-light btn-lg"><PlayCircle size={18}/>进入《{latest.title}》视频台</Link>
            ) : (
              <Link to="/projects?new=1" className="btn btn-light btn-lg"><FolderPlus size={18}/>新建短剧项目</Link>
            )}
            <Link to="/projects" className="btn btn-hero-ghost btn-lg">浏览全部项目<ChevronRight size={16}/></Link>
          </div>
          <div className="home-hero-meta">
            <span><i/>多模态参考生视频</span>
            <span><i/>首尾帧自然过渡</span>
            <span><i/>480P – 4K 五档画质</span>
          </div>
        </div>
        <div className="home-hero-visual" aria-hidden="true">
          <div className="hero-poster hp-back"><img src="/artwork/scene-shop.svg" alt=""/></div>
          <div className="hero-poster hp-front">
            <img src="/artwork/scene-studio.svg" alt=""/>
            <div className="hp-caption"><span>E01-F002</span><strong>照相馆重逢</strong><small>720P · 生成完成</small></div>
          </div>
          <div className="hero-float-card"><span className="hero-float-icon"><WandSparkles size={15}/></span><div><strong>下一镜，已就绪</strong><small>选择 API 渠道即可开拍</small></div></div>
          <div className="hero-ring r1"/><div className="hero-ring r2"/>
        </div>
      </section>

      <section className="stat-grid">
        {statCards.map((card, i) => {
          const Icon = card.icon;
          return (
            <div key={card.label} className="stat-card" style={{ animationDelay: `${i * 60}ms` }}>
              <span className={`stat-icon tone-${card.tone}`}><Icon size={19}/></span>
              <div><span className="stat-label">{card.label}</span><strong className="stat-value">{card.value}</strong><small>{card.sub}</small></div>
            </div>
          );
        })}
      </section>

      <div className="home-columns">
        <section className="panel recent-panel">
          <div className="panel-head">
            <div><h2>最近项目</h2><p>接着上次的镜头，继续把故事讲完</p></div>
            <Link to="/projects" className="text-link">全部项目<ChevronRight size={15}/></Link>
          </div>
          {projects.length ? (
            <div className="home-project-grid">
              {projects.map((p, i) => (
                <Link to={`/projects/${p.id}/script`} key={p.id} className="home-project-card">
                  <CoverArt project={p} index={i} className="home-project-cover"/>
                  <div className="home-project-info">
                    <div className="home-project-title-row"><h3>{p.title}</h3><StatusPill status={p.status}/></div>
                    <p>{p.genre} · {p.episodeCount} 集 · {p.shotCount} 个片段</p>
                    <div className="home-project-progress">
                      <span><i style={{ width: `${Math.max(6, Math.round(((p.readyCount || 0) / Math.max(1, p.shotCount || 1)) * 100))}%` }}/></span>
                      <small>{p.readyCount || 0}/{p.shotCount || 0} 片段已出片</small>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          ) : <EmptyState icon={<Clapperboard size={24}/>} title="还没有短剧项目" description="从一个名字开始，建立属于你的第一集。" action={<Link to="/projects?new=1" className="btn btn-primary"><FolderPlus size={15}/>新建项目</Link>}/>}
        </section>

        <div className="home-side">
          <section className="panel channel-panel">
            <div className="panel-head compact">
              <div><h2>API 渠道</h2><p>当前可用于生成视频的通道</p></div>
              {user?.role === 'admin' && <Link to="/admin/channels" className="text-link">管理<ChevronRight size={14}/></Link>}
            </div>
            <div className="home-channel-list">
              {channels.map((ch) => (
                <div className="home-channel-row" key={ch.id}>
                  <span className={`provider-logo provider-${ch.provider}`}>{PROVIDER_SHORT[ch.provider]?.slice(0, 1) || 'A'}</span>
                  <div className="home-channel-text">
                    <strong>{ch.name}{ch.id === data.defaultChannelId && <em>默认</em>}</strong>
                    <span>{ch.models.length} 个模型 · {ch.provider === 'demo' ? '本地合成' : ch.hasApiKey ? 'Key 已配置' : '待配置 Key'}</span>
                  </div>
                  <span className={`health-dot ${ch.enabled ? 'ok' : ''}`} title={ch.enabled ? '已启用' : '已停用'}/>
                </div>
              ))}
              {!channels.length && <EmptyState compact icon={<RadioTower size={22}/>} title="暂无可用渠道" description="请管理员先到后台配置 API 渠道。"/>}
            </div>
          </section>
          <section className="panel inspiration-panel">
            <div className="panel-head compact">
              <div><h2>创作灵感</h2><p>点击复制，直接粘进画面描述</p></div>
              <Sparkles size={17} className="panel-spark"/>
            </div>
            <div className="inspiration-list">
              {templates.slice(0, 4).map((t, i) => (
                <div className="inspiration-row" key={t.id}>
                  <span className="inspiration-no">{String(i + 1).padStart(2, '0')}</span>
                  <div className="inspiration-text"><strong>{t.title}</strong><span>{t.description}</span></div>
                  <button type="button" className="icon-btn soft" title="复制提示词" aria-label={`复制提示词 ${t.title}`} onClick={() => { void copy(t.content, '提示词已复制到剪贴板'); }}><Copy size={14}/></button>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      <section className="panel home-tasks-panel">
        <div className="panel-head">
          <div><h2>最近生成</h2><p>最新提交的视频任务与成片</p></div>
          <Link to="/tasks" className="text-link">任务中心<ChevronRight size={15}/></Link>
        </div>
        {recentGenerations.length ? (
          <TaskTable generations={recentGenerations} compact onPreview={(g) => navigate('/tasks', { state: { previewId: g.id } })} onCancel={() => navigate('/tasks')} onRetry={() => navigate('/tasks')}/>
        ) : (
          <EmptyState compact title="还没有生成记录" description="进入项目创作台，选择 API 渠道生成第一支成片。" action={latest ? <Link to={`/studio/${latest.id}`} className="btn btn-primary btn-sm">去创作台</Link> : undefined}/>
        )}
      </section>
      <p className="home-footnote"><ImagePlus size={14}/>成片与参考素材均保存在本机，可在管理后台「系统设置」查看存储位置。</p>
    </div>
  );
}
