import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowRight, Clapperboard, Coins, Ellipsis, FolderOpen, FolderPlus, Grid3X3, List, Pencil, Plus, Search, Trash2, X
} from 'lucide-react';
import { api, patch, post } from '../api';
import { useApp } from '../context';
import { CoverArt } from '../components/CoverArt';
import { RenameProjectModal } from '../components/RenameProjectModal';
import { ProjectCostModal } from '../components/ProjectCostModal';
import { useAdminDelete } from '../components/useAdminDelete';
import { ConfirmDialog, EmptyState, Field, Modal, SelectMenu, Spinner, StatusPill } from '../components/ui';
import { PROJECT_STATUS, THEME_OPTIONS } from '../constants';
import type { Project } from '../types';
import { formatDateTime, timeAgo } from '../utils';
import { useRequestSeq } from '../hooks';

const GENRES = ['悬疑 · 情感', '治愈 · 家庭', '都市 · 奇幻', '古装 · 权谋', '甜宠 · 职场', '科幻 · 冒险', '剧情'];
const ASPECTS = ['9:16', '16:9', '3:4', '4:3', '1:1', '21:9'];
const PAGE_SIZE = 36;
const STATUS_TABS = [
  { value: 'all', label: '全部' }, { value: 'in_progress', label: '制作中' }, { value: 'completed', label: '已完成' }, { value: 'draft', label: '草稿' }, { value: 'archived', label: '已归档' }
];

interface ProjectFormData {
  title: string; synopsis: string; genre: string; style: string; aspectRatio: string; coverTheme: string; status: string;
}
const emptyForm: ProjectFormData = { title: '', synopsis: '', genre: '悬疑 · 情感', style: '电影感 · 自然光影 · 细腻颗粒', aspectRatio: '9:16', coverTheme: 'midnight', status: 'in_progress' };

function ProjectModal({ open, editing, onClose, onSaved }: { open: boolean; editing: Project | null; onClose: () => void; onSaved: (p: Project) => void }) {
  const { notify } = useApp();
  const [form, setForm] = useState<ProjectFormData>(emptyForm);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  useEffect(() => {
    if (!open) return;
    if (editing) setForm({ title: editing.title, synopsis: editing.synopsis, genre: editing.genre, style: editing.style, aspectRatio: editing.aspectRatio, coverTheme: editing.coverTheme, status: editing.status });
    else setForm(emptyForm);
  }, [open, editing]);
  const set = (patch: Partial<ProjectFormData>) => setForm((f) => ({ ...f, ...patch }));
  async function save() {
    if (savingRef.current) return;
    if (!form.title.trim()) { notify('请先给短剧起个名字', 'error'); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      const payload = { ...form, title: form.title.trim() };
      const res = editing ? await patch<{ project: Project }>(`/projects/${editing.id}`, payload) : await post<{ project: Project }>('/projects', payload);
      notify(editing ? '项目信息已更新' : '短剧项目已创建');
      onSaved(res.project);
      onClose();
    } catch (e: any) { notify(e.message, 'error'); }
    finally { savingRef.current = false; setSaving(false); }
  }
  return (
    <Modal open={open} onClose={saving ? () => {} : onClose} size="lg" title={editing ? '编辑短剧项目' : '新建短剧项目'} subtitle="先定下故事的基调，之后可以随时回来修改。"
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>取消</button><button type="button" className="btn btn-primary" onClick={save} disabled={saving}>{saving && <Spinner size={15}/>}{editing ? '保存修改' : '创建并进入创作台'}</button></>}>
      <div className="project-form-grid">
        <div className="project-form-main">
          <Field label="短剧名称" required>
            <input className="input" value={form.title} maxLength={40} onChange={(e) => set({ title: e.target.value })} placeholder="例如：长夜将明"/>
          </Field>
          <Field label="故事梗概" hint="一两句话写清楚主角、目标与冲突，帮助后续片段保持统一。">
            <textarea className="input textarea" rows={3} value={form.synopsis} onChange={(e) => set({ synopsis: e.target.value })} placeholder="一场暴雨，把十年前的秘密重新带回港口……"/>
          </Field>
          <div className="form-grid-2">
            <Field label="题材类型">
              <SelectMenu value={form.genre} onChange={(v) => set({ genre: v })} options={GENRES.map((g) => ({ value: g, label: g }))}/>
            </Field>
            <Field label="项目状态">
              <SelectMenu value={form.status} onChange={(v) => set({ status: v })} options={Object.entries(PROJECT_STATUS).map(([value, label]) => ({ value, label }))}/>
            </Field>
          </div>
          <Field label="视觉风格" hint="会作为整部短剧的默认影像气质。">
            <input className="input" value={form.style} maxLength={80} onChange={(e) => set({ style: e.target.value })} placeholder="电影感 · 冷调霓虹 · 35mm 颗粒"/>
          </Field>
          <div className="form-field">
            <span className="form-label">主画幅</span>
            <div className="ratio-pick-row">
              {ASPECTS.map((r) => {
                const [w, h] = r.split(':').map(Number);
                const cls = w > h ? 'landscape' : w === h ? 'square' : w / h < 0.65 ? 'tall' : 'portrait';
                return <button key={r} type="button" className={`ratio-pick ${form.aspectRatio === r ? 'is-active' : ''}`} onClick={() => set({ aspectRatio: r })}><span className={`ratio-glyph ${cls}`}/><b>{r}</b></button>;
              })}
            </div>
          </div>
        </div>
        <div className="project-form-side">
          <span className="form-label">封面主色</span>
          <CoverArt project={{ title: form.title || '未命名短剧', genre: form.genre, coverTheme: form.coverTheme, coverAsset: '', aspectRatio: form.aspectRatio }} className="project-preview-cover force-portrait"/>
          <div className="theme-swatches">
            {THEME_OPTIONS.map((t) => (
              <button key={t.key} type="button" title={t.label} className={`theme-swatch ${form.coverTheme === t.key ? 'is-active' : ''}`} onClick={() => set({ coverTheme: t.key })} style={{ background: `linear-gradient(135deg, ${t.colors[0]}, ${t.colors[1]} 62%, ${t.colors[2]})` }}><span>{t.label}</span></button>
            ))}
          </div>
          <p className="form-hint">封面会随名称与主色自动生成，也可以稍后在资产库设置项目封面。</p>
        </div>
      </div>
    </Modal>
  );
}

export default function ProjectsPage() {
  const { notify } = useApp();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const seq = useRequestSeq();
  const [projects, setProjects] = useState<Project[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [modalOpen, setModalOpen] = useState(searchParams.get('new') === '1');
  const [editing, setEditing] = useState<Project | null>(null);
  const [menuId, setMenuId] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<Project | null>(null);
  const [costProject, setCostProject] = useState<Project | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  async function load(signal?: AbortSignal) {
    const ticket = seq.begin();
    try {
      const q = new URLSearchParams();
      if (search.trim()) q.set('search', search.trim());
      if (status !== 'all') q.set('status', status);
      const res = await api<{ projects: Project[]; counts: Record<string, number> }>(`/projects?${q.toString()}`, { signal });
      if (signal?.aborted || !seq.isLatest(ticket)) return;
      setProjects(res.projects || []);
      setCounts(res.counts || {});
    } catch (e: any) {
      if (!signal?.aborted && seq.isLatest(ticket)) notify(e.message, 'error');
    } finally {
      if (!signal?.aborted && seq.isLatest(ticket)) setLoading(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => { void load(controller.signal); }, 220);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [search, status]);
  useEffect(() => {
    if (searchParams.get('new') !== '1') return;
    setEditing(null);
    setModalOpen(true);
    const next = new URLSearchParams(searchParams);
    next.delete('new');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  useEffect(() => {
    const close = () => setMenuId(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, []);
  useEffect(() => { setVisibleCount(PAGE_SIZE); }, [search, status]);

  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<Project>({
    path: (project) => `/projects/${project.id}`,
    successMessage: (project) => `已删除《${project.title}》`,
    onDeleted: async () => { await load(); }
  });

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const shown = useMemo(() => [...projects].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')), [projects]);
  const visibleProjects = useMemo(() => shown.slice(0, visibleCount), [shown, visibleCount]);

  async function changeStatus(p: Project, next: string) {
    try {
      await patch(`/projects/${p.id}`, { status: next });
      notify(`《${p.title}》已标记为${PROJECT_STATUS[next]}`);
      setMenuId(null);
      await load();
    } catch (e: any) { notify(e.message, 'error'); }
  }

  return (
    <div className="page-container projects-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">短剧项目</div>
          <h1>你的故事片场</h1>
          <p>共 {total} 部短剧 · 每一部都可以按分集与片段拆解，逐个镜头打磨。</p>
        </div>
        <div className="page-heading-actions">
          <button type="button" className="btn btn-primary btn-lg" onClick={() => { setEditing(null); setModalOpen(true); }}><FolderPlus size={17}/>新建短剧项目</button>
        </div>
      </div>

      <div className="toolbar-row">
        <div className="filter-tabs">
          {STATUS_TABS.map((t) => {
            const count = t.value === 'all' ? total : counts[t.value] || 0;
            return <button key={t.value} type="button" className={`filter-tab ${status === t.value ? 'is-active' : ''}`} onClick={() => setStatus(t.value)}>{t.label}<span>{count}</span></button>;
          })}
        </div>
        <div className="toolbar-right">
          <div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索剧名、题材或梗概" aria-label="搜索短剧项目"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')} aria-label="清除搜索"><X size={14}/></button>}</div>
          <div className="view-toggle">
            <button type="button" className={view === 'grid' ? 'is-active' : ''} onClick={() => setView('grid')} title="海报视图" aria-label="海报视图" aria-pressed={view === 'grid'}><Grid3X3 size={16}/></button>
            <button type="button" className={view === 'list' ? 'is-active' : ''} onClick={() => setView('list')} title="列表视图" aria-label="列表视图" aria-pressed={view === 'list'}><List size={17}/></button>
          </div>
        </div>
      </div>

      {loading ? <div className="page-loading"><Spinner size={22}/><span>正在加载项目…</span></div> : shown.length === 0 ? (
        <div className="panel"><EmptyState icon={<FolderOpen size={26}/>} title={search || status !== 'all' ? '没有找到匹配的项目' : '片场还没有开机'} description={search || status !== 'all' ? '换一个关键词或筛选条件看看。' : '新建一个短剧项目，从第一集第一个镜头开始。'} action={search || status !== 'all' ? <button type="button" className="btn btn-secondary" onClick={() => { setSearch(''); setStatus('all'); }}>清除筛选</button> : <button type="button" className="btn btn-primary" onClick={() => { setEditing(null); setModalOpen(true); }}><Plus size={16}/>新建短剧项目</button>}/></div>
      ) : (
        <>
        {view === 'grid' ? (
        <div className="project-grid">
          {visibleProjects.map((p, i) => (
            <article className="project-card" key={p.id}>
              <Link to={`/projects/${p.id}/script`} className="project-card-cover-link">
                <CoverArt project={p} index={i} className="project-card-cover"/>
                <span className="project-card-status"><StatusPill status={p.status}/></span>
                <span className="project-enter-hint">打开项目 · 剧本工坊<ArrowRight size={15}/></span>
              </Link>
              <div className="project-card-body">
                <div className="project-card-top">
                  <div>
                    <Link to={`/projects/${p.id}/script`}><h3>{p.title}</h3></Link>
                    <p className="project-card-synopsis">{p.synopsis || '还没有填写故事梗概。'}</p>
                  </div>
                  <div className="card-menu-wrap" onClick={(e) => e.stopPropagation()}>
                    <button type="button" className="icon-btn soft" onClick={() => setMenuId(menuId === p.id ? null : p.id)} aria-label={`项目操作：${p.title}`} aria-haspopup="menu" aria-expanded={menuId === p.id}><Ellipsis size={17}/></button>
                    {menuId === p.id && (
                      <div className="card-dropdown">
                        <button type="button" onClick={() => { setRenaming(p); setMenuId(null); }}><Pencil size={14}/>项目改名</button>
                        <button type="button" onClick={() => { setEditing(p); setModalOpen(true); setMenuId(null); }}><Pencil size={14}/>编辑项目</button>
                        {p.status !== 'completed' && <button type="button" onClick={() => changeStatus(p, 'completed')}><Clapperboard size={14}/>标记已完成</button>}
                        {p.status !== 'archived' && <button type="button" onClick={() => changeStatus(p, 'archived')}><FolderOpen size={14}/>归档项目</button>}
                        {isAdmin && <button type="button" className="is-danger" onClick={() => { requestDelete(p); setMenuId(null); }}><Trash2 size={14}/>删除项目</button>}
                      </div>
                    )}
                  </div>
                </div>
                <div className="project-card-meta">
                  <span>{p.genre}</span><i/><span>{p.episodeCount} 集</span><i/><span>{p.shotCount} 个片段</span>
                </div>
                <div className="project-card-progress">
                  <div><span>成片进度</span><b>{p.readyCount || 0} / {p.shotCount || 0}</b></div>
                  <span className="progress-track"><i style={{ width: `${Math.max(4, Math.round(((p.readyCount || 0) / Math.max(1, p.shotCount || 1)) * 100))}%` }}/></span>
                </div>
                <div className="project-card-foot">
                  <span>更新于 {timeAgo(p.updatedAt)}</span>
                  <div className="project-card-links"><button type="button" className="btn btn-soft btn-sm" aria-label={`改名项目《${p.title}》`} onClick={() => setRenaming(p)}><Pencil size={14}/>改名</button><button type="button" className="btn btn-soft btn-sm" aria-label={`查看项目《${p.title}》每集消耗`} onClick={() => setCostProject(p)}><Coins size={14}/>每集消耗</button><Link to={`/studio/${p.id}`} className="btn btn-secondary btn-sm"><Clapperboard size={14}/>视频台</Link><Link to={`/projects/${p.id}/script`} className="btn btn-soft btn-sm">剧本工坊<ArrowRight size={14}/></Link></div>
                </div>
              </div>
            </article>
          ))}
          <button type="button" className="project-new-card" onClick={() => { setEditing(null); setModalOpen(true); }}>
            <span className="project-new-icon"><Plus size={24}/></span>
            <strong>新建短剧项目</strong>
            <small>从一个名字，开始下一段故事</small>
          </button>
        </div>
      ) : (
        <div className="panel project-list-view">
          <div className="project-list-head"><span>项目</span><span>题材 / 画幅</span><span>制作进度</span><span>最近更新</span><span/></div>
          {visibleProjects.map((p, i) => (
            <div className="project-list-row" key={p.id}>
              <Link to={`/projects/${p.id}/script`} className="project-list-main"><CoverArt project={p} index={i} className="project-list-cover" showMeta={false}/><div><strong>{p.title}</strong><span>{p.synopsis || '还没有故事梗概'}</span></div></Link>
              <div><span className="muted">题材</span><strong>{p.genre}</strong><small>{p.aspectRatio} · {p.episodeCount} 集 · {p.shotCount} 片段</small></div>
              <div><StatusPill status={p.status}/><small>{p.readyCount || 0}/{p.shotCount || 0} 片段已出片</small></div>
              <div><strong>{timeAgo(p.updatedAt)}</strong><small>{formatDateTime(p.updatedAt, true)}</small></div>
              <div className="project-list-actions"><button type="button" className="btn btn-soft btn-sm" aria-label={`改名项目《${p.title}》`} onClick={() => setRenaming(p)}><Pencil size={14}/>改名</button><button type="button" className="btn btn-soft btn-sm" aria-label={`查看项目《${p.title}》每集消耗`} onClick={() => setCostProject(p)}><Coins size={14}/>每集消耗</button><Link to={`/studio/${p.id}`} className="btn btn-secondary btn-sm">视频台</Link><Link to={`/projects/${p.id}/script`} className="btn btn-soft btn-sm">剧本工坊<ArrowRight size={14}/></Link><button type="button" className="icon-btn soft" title="编辑项目" onClick={() => { setEditing(p); setModalOpen(true); }}><Pencil size={15}/></button></div>
            </div>
          ))}
        </div>
        )}
        {shown.length > visibleCount && (
          <div className="list-more-row">
            <button type="button" className="btn btn-secondary" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}>显示更多项目（还有 {shown.length - visibleCount} 个）</button>
          </div>
        )}
        </>
      )}
      <ProjectModal open={modalOpen} editing={editing} onClose={() => setModalOpen(false)} onSaved={(p) => { if (!editing) navigate(`/projects/${p.id}/script`); else void load(); }}/>
      <RenameProjectModal project={renaming} onClose={() => setRenaming(null)} onSaved={() => load()}/>
      <ProjectCostModal project={costProject} onClose={() => setCostProject(null)}/>
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除短剧项目" description={<>确定要删除《{deleting?.title}》吗？该项目的分集与片段会一并移除，已有生成成片会保留在任务中心。此操作不可撤销。</>} confirmText="确认删除" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
    </div>
  );
}
