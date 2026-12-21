import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  Bell, Check, ChevronDown, Coins, Copy, FolderKanban, Home, Images, LayoutDashboard, ListChecks, LogOut,
  Cable, Settings, Sparkles, Users, ScrollText, ShieldCheck, ArrowLeft, Clapperboard, ImagePlus, BrainCircuit
} from 'lucide-react';
import { useApp } from '../context';
import { api } from '../api';
import { useClickOutside } from '../hooks';
import { copyText, formatCredits } from '../utils';
import { Avatar } from './ui';
import { TASK_ROUTES } from '../taskRoutes';

export function Brand({ light = false, compact = false }: { light?: boolean; compact?: boolean }) {
  const { config } = useApp();
  return (
    <div className={`brand ${light ? 'brand-light' : ''} ${compact ? 'brand-compact' : ''}`}>
      <span className="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 44 44" width="36" height="36">
          <defs>
            <linearGradient id="brandGrad" x1="0" y1="0" x2="1" y2="1">
              <stop stopColor="#5877ff"/><stop offset="1" stopColor="#2341d8"/>
            </linearGradient>
          </defs>
          <rect width="44" height="44" rx="13" fill="url(#brandGrad)"/>
          <path d="M13 11.5v21l19-10.5-19-10.5Z" fill="#fff"/>
          <circle cx="32.5" cy="11.5" r="4.2" fill="#ffb25c"/>
        </svg>
      </span>
      {!compact && (
        <span className="brand-text">
          <strong>{config?.siteName || '幕光 AI'}</strong>
          <small>{config?.siteTagline || '短剧视频工坊'}</small>
        </span>
      )}
    </div>
  );
}

const userNav = [
  { to: '/', label: '首页', shortLabel: '首页', icon: Home, end: true },
  { to: '/projects', label: '项目', shortLabel: '项目', icon: FolderKanban },
  { to: '/images', label: '图片生成', shortLabel: '图片', icon: ImagePlus },
  { to: '/assets', label: '资产库', shortLabel: '资产', icon: Images },
  { to: TASK_ROUTES.images, label: '图片任务', shortLabel: '图片任务', icon: Images },
  { to: TASK_ROUTES.videos, label: '视频任务', shortLabel: '视频任务', icon: ListChecks }
];

export function AppShell() {
  const { user, logout, notify } = useApp();
  const [menuOpen, setMenuOpen] = useState(false);
  const [idCopied, setIdCopied] = useState(false);
  const [studioProjectId, setStudioProjectId] = useState<string>(() => {
    try { return localStorage.getItem('muguang:lastStudioProject') || ''; } catch { return ''; }
  });
  const menuRef = useClickOutside<HTMLDivElement>(() => setMenuOpen(false));
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => { setMenuOpen(false); setIdCopied(false); }, [location.pathname]);
  useEffect(() => {
    const match = location.pathname.match(/^\/projects\/(\d+)(?:\/(?:studio|script))?$/);
    if (match) {
      setStudioProjectId(match[1]);
      try { localStorage.setItem('muguang:lastStudioProject', match[1]); } catch {}
      return;
    }
    let alive = true;
    api<{ projects: { id: number }[] }>('/projects').then((res) => {
      if (!alive) return;
      const projects = res.projects || [];
      let stored = '';
      try { stored = localStorage.getItem('muguang:lastStudioProject') || ''; } catch {}
      const id = stored && projects.some((p) => String(p.id) === stored) ? stored : (projects[0] ? String(projects[0].id) : '');
      setStudioProjectId(id);
      if (id) { try { localStorage.setItem('muguang:lastStudioProject', id); } catch {} }
    }).catch(() => {});
    return () => { alive = false; };
  }, [location.pathname]);
  if (!user) return null;
  async function copyUserId() {
    if (!user.uuid) return;
    try {
      await copyText(user.uuid);
      setIdCopied(true);
      notify('用户 ID 已复制', 'info');
      window.setTimeout(() => setIdCopied(false), 1600);
    } catch {
      notify('复制失败，请手动选择用户 ID', 'error');
    }
  }
  async function handleLogout() {
    await logout();
    notify('已安全退出登录', 'info');
    navigate('/login', { replace: true });
  }
  const studioTo = studioProjectId ? `/projects/${studioProjectId}/studio` : '/projects';
  const navItems = [
    ...userNav.slice(0, 2),
    { to: studioTo, label: '视频台', shortLabel: '视频台', icon: Clapperboard, end: false },
    ...userNav.slice(2)
  ];
  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <NavLink to="/" className="brand-link" aria-label="返回首页"><Brand/></NavLink>
          <nav className="main-nav" aria-label="主导航">
            {navItems.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `nav-link ${isActive ? 'is-active' : ''}`} title={item.label} aria-label={item.label}>
                  <Icon size={16}/><span className="nav-label-full">{item.label}</span><span className="nav-label-short" aria-hidden="true">{item.shortLabel}</span>
                </NavLink>
              );
            })}
          </nav>
          <div className="topbar-right">
            <div className="credit-pill" title="当前可用算力">
              <Coins size={15}/><span>{formatCredits(user.credits)}</span><small>算力</small>
            </div>
            <NavLink to="/tasks" className="icon-btn topbar-icon" aria-label="任务通知"><Bell size={18}/><i className="notify-dot"/></NavLink>
            <div className="user-menu-wrap" ref={menuRef}>
              <button type="button" className="user-trigger" onClick={() => setMenuOpen((v) => !v)} aria-expanded={menuOpen}>
                <Avatar name={user.name} color={user.avatarColor} size={32}/>
                <span className="user-trigger-name">{user.name}</span>
                <ChevronDown size={14}/>
              </button>
              {menuOpen && (
                <div className="user-dropdown">
                  <div className="user-dropdown-head">
                    <Avatar name={user.name} color={user.avatarColor} size={38}/>
                    <div><strong>{user.name}</strong><span>{user.email}</span></div>
                  </div>
                  <div className="user-dropdown-id">
                    <span>用户 ID: <strong className="mono">{user.uuid || '—'}</strong></span>
                    {user.uuid && <button type="button" className="user-id-copy" onClick={copyUserId} title={idCopied ? '已复制' : '复制用户 ID'} aria-label={idCopied ? '用户 ID 已复制' : '复制用户 ID'}>{idCopied ? <Check size={13}/> : <Copy size={13}/>}</button>}
                  </div>
                  <div className="user-dropdown-role">{user.role === 'admin' ? '管理员 · 可进入管理后台' : '创作者 · 本地创作成员'}</div>
                  {user.role === 'admin' && (
                    <NavLink to="/admin" className="user-dropdown-item"><ShieldCheck size={16}/>管理后台</NavLink>
                  )}
                  <button type="button" className="user-dropdown-item is-danger" onClick={handleLogout}><LogOut size={16}/>退出登录</button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>
      <main className="app-main">
        <Outlet/>
      </main>
    </div>
  );
}

const adminNavPrimary = [
  { to: '/admin', label: '数据概览', icon: LayoutDashboard, end: true },
  { to: '/admin/channels', label: 'API 渠道', icon: Cable },
  { to: '/admin/llms', label: '大语言 API', icon: BrainCircuit },
  { to: '/admin/skills', label: '技能管理', icon: Sparkles },
  { to: '/admin/tasks', label: '生成任务', icon: ListChecks },
  { to: '/admin/images', label: '图片任务', icon: ImagePlus },
  { to: '/admin/projects', label: '短剧项目', icon: Clapperboard },
  { to: '/admin/assets', label: '素材库', icon: Images }
];
const adminNavManage = [
  { to: '/admin/prompts', label: '提示词模板', icon: Sparkles },
  { to: '/admin/users', label: '用户管理', icon: Users },
  { to: '/admin/settings', label: '系统设置', icon: Settings },
  { to: '/admin/logs', label: '操作日志', icon: ScrollText }
];

const adminTitles: Record<string, { title: string; sub: string }> = {
  '/admin': { title: '数据概览', sub: '掌握项目、任务与渠道的整体运行情况' },
  '/admin/channels': { title: 'API 渠道', sub: '统一管理视频模型渠道、密钥与默认模型' },
  '/admin/llms': { title: '大语言 API', sub: '仅管理员可配置大语言模型链接与密钥，供内置技能生成提示词' },
  '/admin/skills': { title: '技能管理', sub: '查看、修改内置技能，添加团队专属的提示词生成技能' },
  '/admin/tasks': { title: '生成任务', sub: '查看所有生成记录并处理失败任务' },
  '/admin/images': { title: '图片任务', sub: '查看与管理贞贞图片模型生成的图片任务' },
  '/admin/projects': { title: '短剧项目', sub: '查看与管理全部创作项目' },
  '/admin/assets': { title: '素材库', sub: '管理角色、场景、道具与参考素材' },
  '/admin/prompts': { title: '提示词模板', sub: '沉淀团队常用的镜头与氛围描述' },
  '/admin/users': { title: '用户管理', sub: '管理成员账号、角色与算力余额' },
  '/admin/settings': { title: '系统设置', sub: '站点默认项、存储路径与出站网络配置' },
  '/admin/logs': { title: '操作日志', sub: '关键管理与生成操作全量留痕' }
};

export function AdminShell() {
  const { user, logout, notify } = useApp();
  const location = useLocation();
  const navigate = useNavigate();
  const meta = adminTitles[location.pathname] || { title: '管理后台', sub: '' };
  if (!user) return null;
  async function handleLogout() {
    await logout();
    notify('已安全退出登录', 'info');
    navigate('/login', { replace: true });
  }
  return (
    <div className="admin-shell">
      <aside className="admin-sidebar">
        <div className="admin-brand"><Brand light/></div>
        <div className="admin-side-label">工作台</div>
        <nav className="admin-nav">
          {adminNavPrimary.map((item) => {
            const Icon = item.icon;
            return <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => `admin-nav-link ${isActive ? 'is-active' : ''}`}><Icon size={17}/><span>{item.label}</span></NavLink>;
          })}
        </nav>
        <div className="admin-side-label">管理</div>
        <nav className="admin-nav">
          {adminNavManage.map((item) => {
            const Icon = item.icon;
            return <NavLink key={item.to} to={item.to} className={({ isActive }) => `admin-nav-link ${isActive ? 'is-active' : ''}`}><Icon size={17}/><span>{item.label}</span></NavLink>;
          })}
        </nav>
        <div className="admin-side-bottom">
          <NavLink to="/" className="admin-back-link"><ArrowLeft size={15}/>返回创作工作台</NavLink>
          <div className="admin-user-card">
            <Avatar name={user.name} color={user.avatarColor} size={34}/>
            <div><strong>{user.name}</strong><span>管理员</span></div>
            <button type="button" className="icon-btn dark" onClick={handleLogout} title="退出登录" aria-label="退出登录"><LogOut size={15}/></button>
          </div>
        </div>
      </aside>
      <div className="admin-content">
        <header className="admin-topbar">
          <div>
            <h1>{meta.title}</h1>
            <p>{meta.sub}</p>
          </div>
          <div className="admin-topbar-right">
            <span className="admin-env-chip"><span className="live-dot"/>本地服务运行中</span>
            <NavLink to="/" className="btn btn-secondary btn-sm"><ArrowLeft size={14}/>返回前台</NavLink>
          </div>
        </header>
        <div className="admin-main"><Outlet/></div>
      </div>
    </div>
  );
}
