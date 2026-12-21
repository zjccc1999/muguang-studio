import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity, AlertCircle, ArrowRight, CheckCircle2, Clapperboard, Coins, Download, Eye, FolderKanban, FolderOpen, HardDrive, MemoryStick,
  Image as ImageIcon, Images, KeyRound, Layers3, ListChecks, Pencil, Plus, RefreshCw, RotateCcw, Save,
  Search, Settings, ShieldCheck, Sparkles, Star, Trash2, TrendingUp, Users, X
} from 'lucide-react';
import {
  Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis
} from 'recharts';
import { api, del, patch, post, put } from '../../api';
import { useApp } from '../../context';
import { usePolling } from '../../hooks';
import { RenameProjectModal } from '../../components/RenameProjectModal';
import { ProjectCostModal } from '../../components/ProjectCostModal';
import { ConfirmDialog, EmptyState, Field, Modal, SelectMenu, Spinner, StatusPill, Switch } from '../../components/ui';
import { TasksContent } from '../TasksPage';
import { AssetsContent } from '../AssetsPage';
import type { ActivityLog, Generation, ImageGeneration, Project, PromptTemplate, User } from '../../types';
import {
  categoryLabel, copyText, creditsToYuan, elapsedLabel, formatCredits, formatDateTime, formatDuration,
  formatFullDate, formatMoney, isActiveStatus, shortPrompt, statusLabel, timeAgo
} from '../../utils';
import { PROJECT_STATUS } from '../../constants';

const CHART_COLORS = ['#3457f5', '#8b5cf6', '#14b8a6', '#f59e0b', '#ef6b5b', '#64748b'];

// ================= Overview =================
interface OverviewData {
  stats: { projects: number; shots: number; users: number; assets: number; channels: number; enabledChannels: number; images?: number; imagesSucceeded?: number; imagesActive?: number; totalGenerations: number; succeeded: number; failed: number; active: number; successRate: number; estimatedCost: number; actualCost: number | null; avgElapsedSeconds: number };
  series: { day: string; label: string; total: number; succeeded: number; failed: number; active: number }[];
  channelUsage: { name: string; value: number; succeeded: number }[];
  channels: { id: number; name: string; provider: string; enabled: boolean; isDefault: boolean; lastTestOk: boolean | null; lastTestMessage: string; lastTestAt?: string | null; models: any[] }[];
  recentGenerations: Generation[];
  recentLogs: ActivityLog[];
}

export function AdminOverview() {
  const { notify } = useApp();
  const navigate = useNavigate();
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  async function load(silent = false) {
    if (!silent) setRefreshing(true);
    try { const res = await api<OverviewData>('/admin/overview'); setData(res); }
    catch (e: any) { notify(e.message, 'error'); }
    finally { setLoading(false); setRefreshing(false); }
  }
  useEffect(() => { load(); }, []);
  if (loading || !data) return <div className="page-loading inner"><Spinner size={22}/><span>正在汇总运营数据…</span></div>;
  const s = data.stats;
  const cards = [
    { label: '短剧项目', value: s.projects, sub: `${s.shots} 个分镜片段 · 持续制作中`, icon: FolderKanban, tone: 'blue' },
    { label: '生成任务总量', value: s.totalGenerations + (s.images || 0), sub: `视频 ${s.totalGenerations} · 图片 ${s.images || 0}（图片已完成 ${s.imagesSucceeded || 0}）`, icon: Activity, tone: 'violet' },
    { label: '任务成功率', value: `${s.successRate}%`, sub: `已完成 ${s.succeeded} · 失败 ${s.failed} · 进行中 ${s.active + (s.imagesActive || 0)}`, icon: TrendingUp, tone: 'green' },
    { label: '累计渠道消耗', value: s.actualCost !== null ? formatMoney(s.actualCost) : formatMoney(s.estimatedCost), sub: s.actualCost !== null ? '按渠道返回的实际扣费汇总' : '暂无实扣数据，展示预估值', icon: Coins, tone: 'amber' }
  ];
  const topChannel = data.channelUsage[0];
  return (
    <div className="admin-page">
      <div className="admin-action-row compact">
        <div className="admin-mini-stats"><span><b>{s.users}</b>位成员</span><i/><span><b>{s.assets}</b>个素材</span><i/><span><b>{s.enabledChannels}</b>/{s.channels}个渠道启用</span><i/><span>平均生成耗时 <b>{s.avgElapsedSeconds}s</b></span><i/><span>项目角色 {s.projects ? Math.round(s.shots / s.projects) : 0} 镜头/项目</span></div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => load()} disabled={refreshing}><RefreshCw size={14} className={refreshing ? 'spin' : ''}/>刷新数据</button>
      </div>
      <div className="admin-stat-grid">
        {cards.map((c) => { const Icon = c.icon; return <div className="admin-stat-card" key={c.label}><span className={`stat-icon tone-${c.tone}`}><Icon size={20}/></span><div><span>{c.label}</span><strong>{c.value}</strong><small>{c.sub}</small></div></div>; })}
      </div>
      <div className="admin-chart-grid">
        <section className="admin-panel chart-panel wide">
          <div className="admin-panel-head"><div><h3>视频生成趋势</h3><p>最近 14 天提交与完成的任务量</p></div><span className="chart-legend"><i className="total"/>提交<i className="ok"/>成功</span></div>
          <div className="chart-box">
            <ResponsiveContainer width="100%" height={260}>
              <AreaChart data={data.series} margin={{ top: 8, right: 8, left: -22, bottom: 0 }}>
                <defs>
                  <linearGradient id="gradTotal" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#3457f5" stopOpacity={0.28}/><stop offset="100%" stopColor="#3457f5" stopOpacity={0.01}/></linearGradient>
                  <linearGradient id="gradOk" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#14b8a6" stopOpacity={0.25}/><stop offset="100%" stopColor="#14b8a6" stopOpacity={0.01}/></linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#e9edf5" vertical={false}/>
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#8a94a6' }} axisLine={false} tickLine={false}/>
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#8a94a6' }} axisLine={false} tickLine={false}/>
                <Tooltip contentStyle={{ borderRadius: 12, border: '1px solid #e6eaf2', boxShadow: '0 10px 30px rgba(15,25,55,.1)', fontSize: 12 }} labelFormatter={(l) => `日期 ${l}`}/>
                <Area type="monotone" dataKey="total" name="提交" stroke="#3457f5" strokeWidth={2.4} fill="url(#gradTotal)" dot={false} activeDot={{ r: 4 }}/>
                <Area type="monotone" dataKey="succeeded" name="成功" stroke="#14b8a6" strokeWidth={2} fill="url(#gradOk)" dot={false}/>
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </section>
        <section className="admin-panel chart-panel">
          <div className="admin-panel-head"><div><h3>渠道占比</h3><p>{topChannel ? `「${topChannel.name}」使用最多` : '暂无渠道使用数据'}</p></div></div>
          <div className="channel-pie-wrap">
            {data.channelUsage.length ? (
              <>
                <ResponsiveContainer width="55%" height={220}>
                  <PieChart><Pie data={data.channelUsage} dataKey="value" nameKey="name" innerRadius={56} outerRadius={84} paddingAngle={3} stroke="none">{data.channelUsage.map((_, i) => <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]}/>)}</Pie><Tooltip contentStyle={{ borderRadius: 12, border: '1px solid #e6eaf2', fontSize: 12 }}/></PieChart>
                </ResponsiveContainer>
                <div className="pie-legend">{data.channelUsage.slice(0, 5).map((c, i) => <div key={c.name}><i style={{ background: CHART_COLORS[i % CHART_COLORS.length] }}/><span title={c.name}>{c.name}</span><b>{c.value}</b></div>)}</div>
              </>
            ) : <div className="admin-empty compact"><Activity size={24}/><p>还没有生成记录</p></div>}
          </div>
        </section>
      </div>
      <div className="admin-two-col">
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>最近生成任务</h3><p>最新的视频生成记录</p></div><button type="button" className="text-link" onClick={() => navigate('/admin/tasks')}>全部任务<ArrowRight size={14}/></button></div>
          <div className="admin-recent-list">
            {data.recentGenerations.map((g) => (
              <div className="admin-recent-item" key={g.id} onClick={() => navigate('/admin/tasks', { state: { previewId: g.id } })} role="button" tabIndex={0}>
                <div className="admin-recent-thumb">{g.thumbUrl ? <img src={g.thumbUrl} alt="" loading="lazy" decoding="async"/> : <Clapperboard size={17}/>}</div>
                <div className="admin-recent-text"><strong>{g.shotTitle || '快速生成'} <span>{g.shotCode}</span></strong><p>{shortPrompt(g.prompt, 40)}</p></div>
                <div className="admin-recent-meta"><StatusPill status={g.status}/><small>{timeAgo(g.createdAt)}</small></div>
              </div>
            ))}
            {data.recentGenerations.length === 0 && <div className="admin-empty compact"><ListChecks size={24}/><p>还没有生成任务</p></div>}
          </div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>渠道健康状态</h3><p>启用情况与最近一次连接测试</p></div><Link to="/admin/channels" className="text-link">管理渠道<ArrowRight size={14}/></Link></div>
          <div className="health-list">
            {data.channels.map((ch) => (
              <div className="health-row" key={ch.id}>
                <span className={`health-icon ${ch.enabled ? (ch.lastTestOk === false ? 'warn' : 'ok') : 'off'}`}><span className={`provider-logo provider-${ch.provider}`}>{ch.provider.slice(0, 1).toUpperCase()}</span></span>
                <div><strong>{ch.name}{ch.isDefault && <em>默认</em>}</strong><span>{ch.enabled ? (ch.lastTestMessage || '已启用，尚未测试') : '渠道已停用'}{ch.lastTestAt ? ` · ${timeAgo(ch.lastTestAt)}` : ''}</span></div>
                <StatusPill status={ch.enabled ? 'active' : 'disabled'}/>
              </div>
            ))}
          </div>
        </section>
      </div>
      <section className="admin-panel">
        <div className="admin-panel-head"><div><h3>最近操作日志</h3><p>管理员与创作者的关键动作</p></div><Link to="/admin/logs" className="text-link">全部日志<ArrowRight size={14}/></Link></div>
        <div className="log-mini-grid">
          {data.recentLogs.map((l) => <div key={l.id}><span className="log-dot"/><div><strong>{l.userName} · {l.action}</strong><p>{l.detail}</p></div><small>{timeAgo(l.createdAt)}</small></div>)}
          {data.recentLogs.length === 0 && <div className="admin-empty compact"><p>暂无日志</p></div>}
        </div>
      </section>
    </div>
  );
}

// ================= Prompts =================
export function AdminPrompts() {
  const { notify } = useApp();
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<PromptTemplate | null>(null);
  const [form, setForm] = useState({ title: '', category: '镜头', description: '', content: '', isFeatured: false });
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<PromptTemplate | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  async function load() { try { const r = await api<{ templates: PromptTemplate[] }>('/admin/prompt-templates'); setTemplates(r.templates); } catch (e: any) { notify(e.message, 'error'); } finally { setLoading(false); } }
  useEffect(() => { load(); }, []);
  function openNew() { setEditing(null); setForm({ title: '', category: '镜头', description: '', content: '', isFeatured: false }); setOpen(true); }
  function openEdit(t: PromptTemplate) { setEditing(t); setForm({ title: t.title, category: t.category, description: t.description, content: t.content, isFeatured: t.isFeatured }); setOpen(true); }
  async function save() {
    if (!form.title.trim() || form.content.trim().length < 10) { notify('请填写模板标题与至少 10 个字的内容', 'error'); return; }
    setSaving(true);
    try { await (editing ? patch(`/admin/prompt-templates/${editing.id}`, form) : post('/admin/prompt-templates', form)); notify(editing ? '模板已更新' : '模板已新增'); setOpen(false); await load(); }
    catch (e: any) { notify(e.message, 'error'); } finally { setSaving(false); }
  }
  async function confirmDelete() {
    if (!deleting) return; setDeleteBusy(true);
    try { await del(`/admin/prompt-templates/${deleting.id}`); notify('模板已删除'); setDeleting(null); await load(); }
    catch (e: any) { notify(e.message, 'error'); } finally { setDeleteBusy(false); }
  }
  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>加载提示词模板…</span></div>;
  return (
    <div className="admin-page">
      <div className="admin-action-row"><div className="admin-info-strip"><Sparkles size={17}/><div><strong>团队共用提示词库</strong><span>在创作台的「提示词模板」与首页「创作灵感」中直接使用；修改后会立即同步。</span></div></div><button type="button" className="btn btn-primary" onClick={openNew}><Plus size={16}/>新增模板</button></div>
      <div className="prompt-admin-grid">
        {templates.map((t) => (
          <article className="prompt-admin-card" key={t.id}>
            <div className="prompt-admin-top"><span className="template-cat">{t.category}</span>{t.isFeatured && <span className="template-feature"><Star size={11} fill="currentColor"/>首页精选</span>}<span className="prompt-usage">已用 {t.usageCount} 次</span></div>
            <h3>{t.title}</h3><p className="prompt-admin-desc">{t.description || '暂无简介'}</p><p className="prompt-admin-content">{t.content}</p>
            <div className="prompt-admin-foot"><span>更新于 {timeAgo(t.updatedAt)}</span><div><button type="button" className="btn btn-soft btn-sm" onClick={() => openEdit(t)}><Pencil size={13}/>编辑</button><button type="button" className="icon-btn soft danger-hover" onClick={() => setDeleting(t)}><Trash2 size={14}/></button></div></div>
          </article>
        ))}
      </div>
      <Modal open={open} onClose={saving ? () => {} : () => setOpen(false)} size="lg" title={editing ? '编辑提示词模板' : '新增提示词模板'} footer={<><button type="button" className="btn btn-secondary" onClick={() => setOpen(false)} disabled={saving}>取消</button><button type="button" className="btn btn-primary" onClick={save} disabled={saving}>{saving && <Spinner size={15}/>}保存模板</button></>}>
        <div className="form-grid-2"><Field label="模板标题" required><input className="input" value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} maxLength={50}/></Field><Field label="分类"><input className="input" value={form.category} onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))} maxLength={20} placeholder="镜头 / 人物 / 氛围 / 空镜"/></Field></div>
        <Field label="一句话简介"><input className="input" value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} maxLength={200}/></Field>
        <Field label="模板内容" required hint="直接插入创作台画面描述；建议包含主体、动作、环境、光线与运镜。"><textarea className="input textarea" rows={8} value={form.content} onChange={(e) => setForm((f) => ({ ...f, content: e.target.value }))}/></Field>
        <div className="inline-switch-card"><div><strong>设为首页精选</strong><span>展示在首页「创作灵感」区域</span></div><Switch checked={form.isFeatured} onChange={(v) => setForm((f) => ({ ...f, isFeatured: v }))}/></div>
      </Modal>
      <ConfirmDialog open={Boolean(deleting)} title="删除提示词模板" description={<>确定删除模板「{deleting?.title}」吗？已复制到片段里的内容不受影响。</>} confirmText="确认删除" loading={deleteBusy} onClose={() => setDeleting(null)} onConfirm={confirmDelete}/>
    </div>
  );
}

// ================= Users =================
const AVATAR_COLORS = ['#3457f5', '#e06645', '#0e9f8f', '#8b5cf6', '#d97706', '#db5a8a', '#475569'];
const ACTIVITY_TARGET_LABELS: Record<string, string> = { project: '短剧项目', generation: '视频任务', image_generation: '图片任务', asset: '素材', script_run: '技能任务', user: '成员账号', llm_channel: '大语言渠道', channel: 'API 渠道', episode: '分集', shot: '片段', skill: '技能', settings: '系统设置', prompt: '提示词模板' };

function UserActivityModal({ target, onClose }: { target: User | null; onClose: () => void }) {
  const { notify } = useApp();
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [geo, setGeo] = useState<Record<string, any>>({});
  const [search, setSearch] = useState('');
  const [activitySummary, setActivitySummary] = useState({ total: 0, last24h: 0, taskCount: 0 });
  const [cursor, setCursor] = useState<number | null>(null);
  const [activityPolicy, setActivityPolicy] = useState<any>(null);
  const [activityDays, setActivityDays] = useState<string | number>('global');
  const [savingPolicy, setSavingPolicy] = useState(false);
  async function load(userId: number, append = false) {
    setLoading(true);
    try {
      const res = await api<{ logs: ActivityLog[]; summary: typeof activitySummary; nextCursor: number | null }>(`/admin/logs?userId=${userId}&limit=100${append && cursor ? `&cursor=${cursor}` : ''}`);
      setLogs((current) => append ? [...current, ...(res.logs || [])] : res.logs || []);
      setActivitySummary(res.summary); setCursor(res.nextCursor);
      if (!append) {
        const policy = await api<{ retention: any }>(`/admin/users/${userId}/activity-retention`);
        setActivityPolicy(policy.retention); setActivityDays(policy.retention.activityRetentionDays ?? 'global');
      }
    } catch (e: any) { notify(e.message, 'error'); setLogs([]); }
    finally { setLoading(false); }
  }
  useEffect(() => {
    if (!target) return;
    setLogs([]); setGeo({}); setSearch(''); setCursor(null); setActivityPolicy(null);
    load(target.id);
  }, [target?.id]);
  useEffect(() => {
    const ips = [...new Set(logs.map((l) => l.ip).filter(Boolean))].slice(0, 40) as string[];
    if (!ips.length) { setGeo({}); return; }
    api<{ results: Record<string, any> }>(`/admin/ip-lookup?ips=${encodeURIComponent(ips.join(','))}`).then((r) => setGeo(r.results || {})).catch(() => {});
  }, [logs]);
  const q = search.trim().toLowerCase();
  const shown = logs.filter((l) => !q || `${l.action} ${l.detail} ${l.targetType} ${l.ip || ''} ${geo[l.ip || '']?.location || ''}`.toLowerCase().includes(q));
  async function saveActivityPolicy() {
    if (!target || savingPolicy) return;
    setSavingPolicy(true);
    try {
      const result = await patch<{ retention: any }>(`/admin/users/${target.id}/activity-retention`, { activityRetentionDays: activityDays === 'global' ? null : Number(activityDays) });
      setActivityPolicy(result.retention); notify('该用户的操作记录保存期限已更新');
    } catch (error: any) { notify(error.message, 'error'); }
    finally { setSavingPolicy(false); }
  }
  const firstChar = target ? Array.from(target.name)[0] : '';
  return (
    <Modal open={Boolean(target)} onClose={onClose} size="lg" title={target ? `${target.name} · 操作记录` : '操作记录'} subtitle="该成员在本机工作台留下的关键操作：登录、创建项目、上传素材、运行技能、提交视频/图片生成任务等。"
      footer={<><span className="modal-foot-note"><Activity size={13}/>仅管理员可见 · IP 归属地来自 ip.sb 与 ipip.net</span><button type="button" className="btn btn-secondary" onClick={() => target && load(target.id)} disabled={loading}><RefreshCw size={14}/>刷新</button><button type="button" className="btn btn-primary" onClick={onClose}>关闭</button></>}>
      {target && (
        <>
          <div className="user-activity-top">
            <div className="user-activity-person"><span className="avatar" style={{ background: target.avatarColor, width: 44, height: 44, fontSize: 18 }}>{firstChar}</span><div><strong>{target.name}</strong><span>{target.email} · {target.role === 'admin' ? '管理员' : '创作者'}</span></div></div>
            <div className="user-activity-stats"><span><b>{activitySummary.total}</b>操作总数</span><i/><span><b>{activitySummary.last24h}</b>近 24 小时</span><i/><span><b>{activitySummary.taskCount}</b>创作任务操作</span><i/><span><b>{target.lastLoginAt ? timeAgo(target.lastLoginAt) : '尚未登录'}</b>最近登录</span></div>
          </div>
          <div className="user-activity-policy"><div><strong>此用户的操作记录保存期限</strong><small>独立于生成任务日志。缩短期限后保留 24 小时宽限。</small></div><SelectMenu value={activityDays} onChange={setActivityDays} options={[{ value: 'global', label: `跟随全局（${activityPolicy?.globalLogRetentionDays === 0 ? '永久' : `${activityPolicy?.globalLogRetentionDays ?? 30} 天`}）` }, ...[7, 15, 30, 90, 365, 0].map((days) => ({ value: days, label: days === 0 ? '永久保存' : `${days} 天` }))]}/><button type="button" className="btn btn-secondary btn-sm" disabled={savingPolicy || !activityPolicy} onClick={saveActivityPolicy}>{savingPolicy ? <Spinner size={13}/> : <Save size={13}/>}保存期限</button></div>
          <div className="user-activity-toolbar">
            <div className="search-box"><Search size={15}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="在该成员的操作里搜索动作、项目、任务或 IP"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')}>×</button>}</div>
            <span className="user-activity-count">已载入 {logs.length} / {activitySummary.total} 条</span>
          </div>
          {loading ? <div className="page-loading inner compact"><Spinner size={20}/><span>正在读取 {target.name} 的操作记录…</span></div> : shown.length === 0 ? (
            <div className="admin-empty compact"><Activity size={25}/><h3>{logs.length === 0 ? '还没有操作记录' : '没有找到匹配的记录'}</h3><p>{logs.length === 0 ? '该成员尚未在本机登录或执行过关键操作；下一次登录、创建项目或生成任务后会出现在这里。' : '换一个关键词，或点击刷新重新读取。'}</p></div>
          ) : (
            <div className="activity-feed">
              {shown.map((l) => {
                const d = new Date(l.createdAt);
                const dateLabel = d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
                const timeLabel = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
                const g = l.ip ? geo[l.ip] : null;
                return (
                  <div className="activity-row" key={l.id}>
                    <div className="activity-time"><strong>{timeLabel}</strong><small>{dateLabel}</small></div>
                    <div className="activity-main">
                      <div><span className="log-action-chip">{l.action}</span><span className="activity-target">{ACTIVITY_TARGET_LABELS[l.targetType] || l.targetType || '系统'}{l.targetId ? ` #${l.targetId.slice(0, 12)}` : ''}</span></div>
                      {l.detail && <p>{l.detail}</p>}
                    </div>
                    <div className="activity-ip">{l.ip ? <><span className="mono">{l.ip}</span>{g && <small>{g.location}{g.isp ? ` · ${g.isp}` : ''}</small>}</> : <span className="muted small">未记录 IP</span>}</div>
                  </div>
                );
              })}
            </div>
          )}
          {cursor && <button type="button" className="btn btn-secondary" style={{ marginTop: 10, width: '100%' }} disabled={loading} onClick={() => load(target.id, true)}>加载更早记录</button>}
        </>
      )}
    </Modal>
  );
}

export function AdminUsers() {
  const { notify, user: current, refreshUser } = useApp();
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false); const [editing, setEditing] = useState<User | null>(null);
  const [form, setForm] = useState({ uuid: '', name: '', email: '', password: '', role: 'creator', status: 'active', credits: 20000, avatarColor: AVATAR_COLORS[0] });
  const [saving, setSaving] = useState(false); const [deleting, setDeleting] = useState<User | null>(null); const [deleteBusy, setDeleteBusy] = useState(false);
  const [geo, setGeo] = useState<Record<string, any>>({});
  const [viewingUser, setViewingUser] = useState<User | null>(null);
  async function load() { try { const r = await api<{ users: User[] }>('/admin/users'); setUsers(r.users); } catch (e: any) { notify(e.message, 'error'); } finally { setLoading(false); } }
  useEffect(() => { load(); }, []);
  useEffect(() => {
    const ips = [...new Set(users.map((u) => u.lastLoginIp).filter(Boolean))].slice(0, 40) as string[];
    if (!ips.length) return;
    api<{ results: Record<string, any> }>(`/admin/ip-lookup?ips=${encodeURIComponent(ips.join(','))}`).then((r) => setGeo(r.results || {})).catch(() => {});
  }, [users]);
  function openNew() { setEditing(null); setForm({ uuid: '', name: '', email: '', password: '', role: 'creator', status: 'active', credits: 20000, avatarColor: AVATAR_COLORS[1] }); setOpen(true); }
  function openEdit(u: User) { setEditing(u); setForm({ uuid: u.uuid || '', name: u.name, email: u.email, password: '', role: u.role, status: u.status, credits: u.credits, avatarColor: u.avatarColor }); setOpen(true); }
  async function save() {
    if (!form.name.trim() || !form.email.trim()) { notify('请填写姓名与邮箱', 'error'); return; }
    if (form.uuid.trim() && !/^[0-9]{4,8}$/.test(form.uuid.trim())) { notify('用户 ID 需为 4–8 位数字', 'error'); return; }
    if (!editing && form.password.length < 8) { notify('初始密码至少 8 位', 'error'); return; }
    if (editing && form.password && form.password.length < 8) { notify('新密码至少 8 位', 'error'); return; }
    setSaving(true);
    try {
      if (editing) await patch(`/admin/users/${editing.id}`, { uuid: form.uuid.trim(), name: form.name, role: form.role, status: form.status, credits: Number(form.credits) || 0, avatarColor: form.avatarColor, ...(form.password ? { password: form.password } : {}) });
      else await post('/admin/users', { ...form, uuid: form.uuid.trim() || undefined, credits: Number(form.credits) || 0 });
      notify(editing ? '成员信息已更新' : '成员账号已创建'); setOpen(false); await load(); if (current?.id === editing?.id) refreshUser();
    } catch (e: any) { notify(e.message, 'error'); } finally { setSaving(false); }
  }
  async function confirmDelete() {
    if (!deleting) return; setDeleteBusy(true);
    try { await del(`/admin/users/${deleting.id}`); notify('账号已删除'); setDeleting(null); await load(); }
    catch (e: any) { notify(e.message, 'error'); } finally { setDeleteBusy(false); }
  }
  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>加载成员列表…</span></div>;
  return (
    <div className="admin-page">
      <div className="admin-action-row"><div className="admin-info-strip"><ShieldCheck size={17}/><div><strong>管理员与创作者权限分离</strong><span>只有角色为「管理员」且状态启用的账号可以访问 API 渠道、大语言 API 与密钥配置。当前登录：{current?.name}（{current?.role === 'admin' ? '管理员' : '创作者'}）。点击成员头像可查看该用户做过什么。</span></div></div><button type="button" className="btn btn-primary" onClick={openNew}><Plus size={16}/>新增成员</button></div>
      <div className="admin-table-card">
        <table className="admin-table">
          <thead><tr><th>成员</th><th>角色</th><th>可用算力</th><th>创作数据</th><th>状态</th><th>最近登录</th><th className="align-right">操作</th></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td><div className="user-cell"><button type="button" className="user-avatar-btn" title={`查看 ${u.name} 的操作记录`} aria-label={`查看 ${u.name} 的操作记录`} onClick={() => setViewingUser(u)}><span className="avatar" style={{ background: u.avatarColor, width: 36, height: 36, fontSize: 15 }}>{Array.from(u.name)[0]}</span><span className="avatar-activity-dot"><Activity size={10}/></span></button><div><strong>{u.name}{u.id === current?.id && <em className="self-chip">当前账号</em>}</strong><span>{u.email}</span>{u.uuid && <small className="block-muted mono" title="用户 ID">用户 ID: {u.uuid}</small>}</div></div></td>
                <td><span className={`role-chip ${u.role}`}>{u.role === 'admin' ? <ShieldCheck size={13}/> : <Users size={13}/>}{u.role === 'admin' ? '管理员' : '创作者'}</span></td>
                <td><strong>{formatCredits(u.credits)}</strong><small className="block-muted">{creditsToYuan(u.credits)}</small></td>
                <td><span className="muted small">{u.projectCount || 0} 个项目 · {u.generationCount || 0} 个任务</span></td>
                <td><StatusPill status={u.status}/></td>
                <td><span className="muted small">{u.lastLoginAt ? timeAgo(u.lastLoginAt) : '尚未登录'}</span>{u.lastLoginIp && <small className="login-ip mono" title="最近登录 IP">{u.lastLoginIp}</small>}{u.lastLoginIp && geo[u.lastLoginIp] && <small className="login-geo" title={`ip.sb：${geo[u.lastLoginIp].sources?.ipSb?.location || geo[u.lastLoginIp].sources?.ipSb?.error || '—'} ｜ ipip.net：${geo[u.lastLoginIp].sources?.ipip?.location || geo[u.lastLoginIp].sources?.ipip?.error || '—'}`}>{geo[u.lastLoginIp].location}{geo[u.lastLoginIp].isp ? ` · ${geo[u.lastLoginIp].isp}` : ''}</small>}</td>
                <td><div className="task-actions"><button type="button" className="icon-btn soft" title="编辑成员" onClick={() => openEdit(u)}><Pencil size={15}/></button>{u.id !== current?.id && <button type="button" className="icon-btn soft danger-hover" title="删除账号" onClick={() => setDeleting(u)}><Trash2 size={15}/></button>}</div></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal open={open} onClose={saving ? () => {} : () => setOpen(false)} size="md" title={editing ? '编辑成员账号' : '新增成员账号'} footer={<><button type="button" className="btn btn-secondary" onClick={() => setOpen(false)} disabled={saving}>取消</button><button type="button" className="btn btn-primary" onClick={save} disabled={saving}>{saving && <Spinner size={15}/>}保存账号</button></>}>
        <div className="form-grid-2">
          <Field label="姓名" required><input className="input" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} maxLength={30}/></Field>
          <Field label="邮箱" required><input className="input" value={form.email} disabled={Boolean(editing)} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} placeholder="name@muguang.local"/></Field>
          <Field label="用户 ID" hint="4–8 位数字，留空自动生成；也可手动指定唯一数字 ID"><input className="input mono" inputMode="numeric" pattern="[0-9]*" value={form.uuid} onChange={(e) => setForm((f) => ({ ...f, uuid: e.target.value }))} placeholder={editing ? '' : '留空自动生成'} maxLength={8}/></Field>
          <Field label={editing ? '重置密码（可选）' : '初始密码'} required={!editing} hint="至少 8 位，建议包含字母、数字与符号"><input className="input" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))} placeholder={editing ? '留空则不修改密码' : ''}/></Field>
          <Field label="可用算力"><input className="input" type="number" min={0} value={form.credits} onChange={(e) => setForm((f) => ({ ...f, credits: Number(e.target.value) || 0 }))}/></Field>
          <Field label="账号角色" hint="管理员可以配置 API 链接与密钥"><SelectMenu value={form.role} onChange={(v) => setForm((f) => ({ ...f, role: String(v) }))} options={[{ value: 'creator', label: '创作者', sublabel: '使用创作台、图片生成与内置技能' }, { value: 'admin', label: '管理员', sublabel: '额外拥有后台与全部配置权限' }]}/></Field>
          <Field label="账号状态"><SelectMenu value={form.status} onChange={(v) => setForm((f) => ({ ...f, status: String(v) }))} options={[{ value: 'active', label: '启用' }, { value: 'disabled', label: '停用' }]}/></Field>
        </div>
        <div className="form-field"><span className="form-label">头像颜色</span><div className="color-picks">{AVATAR_COLORS.map((c) => <button type="button" key={c} style={{ background: c }} className={form.avatarColor === c ? 'is-active' : ''} onClick={() => setForm((f) => ({ ...f, avatarColor: c }))} aria-label="选择头像颜色">{form.avatarColor === c && <ShieldCheck size={14}/>}</button>)}</div></div>
      </Modal>
      <ConfirmDialog open={Boolean(deleting)} title="删除成员账号" description={<>确定删除「{deleting?.name}（{deleting?.email}）」吗？该账号将立即无法登录，历史项目与任务会保留。</>} confirmText="确认删除" loading={deleteBusy} onClose={() => setDeleting(null)} onConfirm={confirmDelete}/>
      <UserActivityModal target={viewingUser} onClose={() => setViewingUser(null)}/>
    </div>
  );
}

// ================= Settings =================
export function AdminSettings() {
  const { notify, refreshConfig } = useApp();
  const [loading, setLoading] = useState(true); const [saving, setSaving] = useState(false);
  const [channels, setChannels] = useState<{ id: number; name: string; provider: string; enabled: boolean }[]>([]);
  const [storage, setStorage] = useState<any>(null);
  const [runtime, setRuntime] = useState<any>(null);
  const [retention, setRetention] = useState<any>(null);
  const [network, setNetwork] = useState<{ localUrl: string; lanUrls: string[]; lanEnabled: boolean; boundHost: string } | null>(null);
  const [networkConfirm, setNetworkConfirm] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<any>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [showUpdateNotes, setShowUpdateNotes] = useState(true);
  const retentionOptions = [7, 15, 30, 90, 365, 0].map((days) => ({ value: days, label: days === 0 ? '永久保存' : `${days} 天`, sublabel: days === 30 ? '默认' : undefined }));
  const [form, setForm] = useState<any>({ siteName: '幕光 AI', siteTagline: '短剧视频工坊', defaultVideoModel: 'happywan-standard-r2v', defaultResolution: '1080P', defaultRatio: '9:16', defaultDuration: 5, defaultChannelId: 0, allowRegistration: false, defaultCredits: 20000, publicBaseUrl: '', outboundProxy: '', storageNote: '', generatedRetentionDays: 30, logRetentionDays: 30, lanEnabled: false, updateChannel: 'stable', updateNotesMode: 'before', updateButtonEnabled: true, autoCheckUpdates: false, updateCheckIntervalMinutes: 360, autoDownloadUpdates: false, autoRestartAfterUpdate: false });
  useEffect(() => { api<{ settings: any; channels: any[]; storage: any; retention: any; network: any; runtime: any }>('/admin/settings').then((r) => { setForm((f: any) => ({ ...f, ...r.settings, defaultChannelId: r.settings.defaultChannelId || 0 })); setChannels(r.channels); setStorage(r.storage); setRuntime(r.runtime || null); setRetention(r.retention); setNetwork(r.network); }).catch((e) => notify(e.message, 'error')).finally(() => setLoading(false)); }, []);
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  async function save() {
    setSaving(true);
    try {
      const r = await put<{ retention: any; network: typeof network; networkChanging: boolean }>('/admin/settings', form);
      setRetention(r.retention); setNetwork(r.network);
      notify(r.networkChanging ? `设置已保存，正在${form.lanEnabled ? '启用局域网访问' : '切回本机访问'}。监听切换期间连接可能短暂中断。` : '系统设置已保存');
      if (!r.networkChanging) await refreshConfig();
    }
    catch (e: any) { notify(e.message, 'error'); } finally { setSaving(false); }
  }
  async function refreshRuntime() {
    try {
      const r = await api<{ runtime: any; storage: any; network: any }>('/admin/settings');
      setRuntime(r.runtime || null); setStorage(r.storage || null); setNetwork(r.network || null);
    } catch (e: any) { notify(e.message, 'error'); }
  }
  async function openConfigDir() {
    try {
      const r = await post<{ ok: boolean; path: string }>('/admin/open-config-dir');
      notify(`已请求打开配置目录：${r.path}`);
    } catch (e: any) { notify(e.message, 'error'); }
  }
  async function checkUpdates() {
    setCheckingUpdate(true);
    try {
      const r = await post<any>('/admin/updates/check');
      setUpdateCheck(r); setShowUpdateNotes(true);
      notify(r.updateAvailable ? `发现新版本 ${r.latestVersion}` : (r.latestVersion ? `当前已是最新版本 ${r.latestVersion}` : (r.message || '暂无可用发行版')));
    } catch (e: any) { notify(e.message, 'error'); } finally { setCheckingUpdate(false); }
  }
  async function downloadUpdate() {
    setDownloadingUpdate(true);
    try {
      const r = await post<any>('/admin/updates/download');
      notify(r.upToDate ? '当前已是最新版本' : `更新包已下载到 ${r.path}`);
      if (!r.upToDate) await refreshRuntime();
    } catch (e: any) { notify(e.message, 'error'); } finally { setDownloadingUpdate(false); }
  }
  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>加载系统设置…</span></div>;
  return (
    <div className="admin-page settings-page">
      <div className="settings-grid">
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>站点信息</h3><p>显示在登录页、导航栏与浏览器标题</p></div><Settings size={18}/></div>
          <div className="form-grid-2"><Field label="站点名称"><input className="input" value={form.siteName} onChange={(e) => set({ siteName: e.target.value })} maxLength={20}/></Field><Field label="副标题"><input className="input" value={form.siteTagline} onChange={(e) => set({ siteTagline: e.target.value })} maxLength={30}/></Field></div>
          <Field label="新成员默认算力" hint="新增成员时默认赠送的可用算力"><input className="input" type="number" min={0} value={form.defaultCredits} onChange={(e) => set({ defaultCredits: Number(e.target.value) || 0 })}/></Field>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>创作默认项</h3><p>新建短剧项目和新建片段时自动带入的参数</p></div><Clapperboard size={18}/></div>
          <div className="form-grid-2">
            <Field label="默认视频通道"><SelectMenu value={form.defaultChannelId} onChange={(v) => set({ defaultChannelId: Number(v) })} options={[{ value: 0, label: '不指定，取第一个启用渠道' }, ...channels.map((c) => ({ value: c.id, label: c.name, sublabel: c.enabled ? '已启用' : '已停用', tag: c.provider === 'seedance' ? 'Seedance' : c.provider }))]}/></Field>
            <Field label="默认视频模型 Key" hint="当前需求默认：happywan-standard-r2v"><input className="input mono-input" value={form.defaultVideoModel || ''} onChange={(e) => set({ defaultVideoModel: e.target.value })} placeholder="happywan-standard-r2v"/></Field>
            <Field label="默认分辨率"><SelectMenu value={form.defaultResolution} onChange={(v) => set({ defaultResolution: String(v) })} options={['480P', '720P', '1080P', '2K', '4K'].map((r) => ({ value: r, label: r }))}/></Field>
            <Field label="默认画幅"><SelectMenu value={form.defaultRatio} onChange={(v) => set({ defaultRatio: String(v) })} options={['9:16', '16:9', '1:1', '4:3', '3:4', '21:9'].map((r) => ({ value: r, label: r }))}/></Field>
            <Field label="默认视频时长（秒）"><input className="input" type="number" min={1} max={60} value={form.defaultDuration} onChange={(e) => set({ defaultDuration: Number(e.target.value) || 5 })}/></Field>
          </div>
          <div className="inline-switch-card"><div><strong>允许自主注册</strong><span>当前版本仅支持管理员在「用户管理」创建账号，此项作为预留开关保存</span></div><Switch checked={Boolean(form.allowRegistration)} onChange={(v) => set({ allowRegistration: v })}/></div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>网络与公网素材</h3><p>可选配置；不填时直接连接渠道、只使用 Base64 或渠道上传</p></div><Sparkles size={18}/></div>
          <div className="inline-switch-card" style={{ marginBottom: 12 }}><div><strong>允许局域网访问</strong><span>保存后即时切换监听。关闭时仅允许本机访问；开启后其他设备仍须登录。</span></div><Switch checked={Boolean(form.lanEnabled)} onChange={(value) => value ? setNetworkConfirm(true) : set({ lanEnabled: false })}/></div>
          <div className="storage-info-list" style={{ marginBottom: 12 }}>
            <div><span>本机访问地址</span><code>{network?.localUrl || window.location.origin}</code></div>
            {form.lanEnabled && (network?.lanUrls.length ? network.lanUrls.map((url) => <div key={url}><span>局域网访问地址</span><code>{url}</code><button type="button" className="text-btn" onClick={() => { copyText(url); notify('局域网地址已复制'); }}>复制地址</button></div>) : <div><span>局域网地址</span><strong>未检测到活动 IPv4 网卡，请检查网络连接。</strong></div>)}
          </div>
          {form.lanEnabled && <div className="inline-tip"><AlertCircle size={14}/><span>请在同一局域网设备打开上方地址。系统防火墙需要允许该端口入站；不会自动修改防火墙或路由器端口映射。服务器容器请同时配置端口发布。</span></div>}
          <Field label="全局出站代理" hint="例如 http://127.0.0.1:7890；留空表示直连。单个渠道可在渠道配置中单独覆盖。"><input className="input mono-input" value={form.outboundProxy} onChange={(e) => set({ outboundProxy: e.target.value })} placeholder="http://127.0.0.1:7890"/></Field>
          <Field label="公网媒体地址 PUBLIC_BASE_URL" hint="仅 Ark 兼容渠道的参考视频需要；填写映射到本机 /media 的公网 HTTPS 地址"><input className="input mono-input" value={form.publicBaseUrl} onChange={(e) => set({ publicBaseUrl: e.target.value })} placeholder="https://your-tunnel.example.com"/></Field>
          <Field label="存储说明"><textarea className="input textarea" rows={2} value={form.storageNote || ''} onChange={(e) => set({ storageNote: e.target.value })}/></Field>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>本机存储</h3><p>数据库、素材与成片坚持本地保存</p></div><Layers3 size={18}/></div>
          <div className="storage-info-list">
            <div><span>数据库文件</span><code>{storage?.dbFile || '—'}</code></div>
            <div><span>数据目录</span><code>{storage?.dataDir || '—'}</code></div>
            <div><span>媒体存储目录</span><code>{storage?.storageDir || '—'}</code></div>
            <div><span>已保存成片 / 图片</span><strong>{storage?.outputsCount || 0} 个视频 · {storage?.imageOutputsCount || 0} 张图片 · {storage?.assetsCount || 0} 个素材</strong></div>
          </div>
          <div className="inline-tip"><ShieldCheck size={14}/><span>API Key 使用 AES-256-GCM 加密后存入本机 SQLite，不会通过接口返回明文；请备份 data 与 storage 目录。</span></div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>保存期限与自动清理</h3><p>生成产物与日志分别设置，默认各保存 30 天</p></div><Trash2 size={18}/></div>
          <div className="form-grid-2">
            <Field label="生成产物保存期限" hint="从任务完成时间计算，覆盖生成的视频、图片、缩略图和技能输出文本。"><SelectMenu value={form.generatedRetentionDays} onChange={(v) => set({ generatedRetentionDays: Number(v) })} options={retentionOptions}/></Field>
            <Field label="日志保存期限" hint="覆盖操作日志，以及已结束的视频、图片和技能任务中的到期日志条目。"><SelectMenu value={form.logRetentionDays} onChange={(v) => set({ logRetentionDays: Number(v) })} options={retentionOptions}/></Field>
          </div>
          <div className="inline-tip"><AlertCircle size={14}/><span>每天分批清理一次，到期文件与技能输出会被实际删除。首次启用或缩短期限后有 24 小时宽限，设置也适用于已有产物，请提前下载所需文件。运行中的任务不会被清理。</span></div>
          <div className="inline-tip"><ShieldCheck size={14}/><span>永久保留项目源剧本、上传素材、渠道、账号及任务基本记录。任务仍显示原完成状态，并标注产物过期；费用、实扣算力、退款状态和渠道任务 ID 保留，Agent 请求幂等审计不参与清理。操作日志中的费用文字随日志期限清理。</span></div>
          <div className="storage-info-list">
            <div><span>自动清理</span><strong>{retention?.autoCleanupEnabled === false ? '已通过环境变量关闭' : '每天一次 · 每类最多 100 条'}</strong></div>
            <div><span>产物宽限截止</span><strong>{retention?.outputsNotBefore ? formatDateTime(retention.outputsNotBefore) : '首次启动清理服务后计时'}</strong></div>
            <div><span>日志宽限截止</span><strong>{retention?.logsNotBefore ? formatDateTime(retention.logsNotBefore) : '首次启动清理服务后计时'}</strong></div>
            <div><span>最近清理检查</span><strong>{retention?.lastRunAt ? formatDateTime(retention.lastRunAt) : '尚未执行'}</strong></div>
          </div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>配置目录与内存占用</h3><p>当前 Go 后端进程的资源状态与本地配置位置</p></div><MemoryStick size={18}/></div>
          <div className="storage-info-list">
            <div><span>配置目录</span><code>{storage?.configDir || storage?.dataDir || '—'}</code><button type="button" className="text-btn" onClick={openConfigDir}><FolderOpen size={13}/>打开目录</button></div>
            <div><span>内存占用</span><strong>{runtime?.memory?.memoryUsageMB !== undefined ? `${runtime.memory.memoryUsageMB} MB` : '—'}</strong><button type="button" className="text-btn" onClick={refreshRuntime}><RefreshCw size={13}/>刷新</button></div>
            <div><span>堆内存 / 协程</span><strong>{runtime?.memory?.memoryHeapMB !== undefined ? `${runtime.memory.memoryHeapMB} MB · ${runtime.memory.goroutines} goroutines` : '—'}</strong></div>
            <div><span>运行信息</span><strong>{runtime ? `Go ${runtime.memory.goVersion} · ${runtime.memory.os}/${runtime.memory.arch} · PID ${runtime.memory.pid}` : '—'}</strong></div>
          </div>
          <div className="inline-tip"><HardDrive size={14}/><span>配置目录保存 SQLite 数据库、主密钥与更新暂存包；内存占用为 Go 运行时统计，刷新即可重新采样。点击「打开目录」会调用本机文件管理器。</span></div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>版本与更新</h3><p>当前 Go 版 {form.currentVersion || updateCheck?.currentVersion || '1.0.0'} · 更新包只下载到配置目录 updates 暂存</p></div><Download size={18}/></div>
          <div className="storage-info-list" style={{ marginBottom: 12 }}>
            <div><span>当前版本</span><strong>{updateCheck?.currentVersion || form.currentVersion || '1.0.0'}</strong></div>
            <div><span>最新可用版本</span><strong>{updateCheck ? (updateCheck.latestVersion || '暂无可用发行版') : '尚未检查'}</strong>{updateCheck && <button type="button" className="text-btn" onClick={() => setShowUpdateNotes((v) => !v)}><Eye size={13}/>更新内容</button>}</div>
            {updateCheck?.tag && <div><span>发行标签</span><code>{updateCheck.tag}</code><button type="button" className="text-btn" onClick={checkUpdates} disabled={checkingUpdate}><RefreshCw size={13} className={checkingUpdate ? 'spin' : ''}/>重新检查</button></div>}
          </div>
          {updateCheck?.notes && showUpdateNotes && <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 150, overflow: 'auto', background: 'var(--surface-soft, #f6f8fc)', borderRadius: 10, padding: '10px 12px', fontSize: 12, marginBottom: 12 }}>{updateCheck.notes}</pre>}
          {updateCheck?.updateAvailable && <div className="inline-tip" style={{ marginBottom: 12 }}><Download size={14}/><span>发现新版本 {updateCheck.latestVersion}；下载资产 {updateCheck.assetName || '（无匹配资产）'} 并校验 SHA-256 后保存到暂存目录。不会自动替换正在运行的程序。</span><button type="button" className="btn btn-primary btn-sm" onClick={downloadUpdate} disabled={downloadingUpdate || !updateCheck.assetName}>{downloadingUpdate ? <Spinner size={13}/> : <Download size={13}/>}下载更新</button></div>}
          <div className="form-grid-2">
            <Field label="更新渠道" hint="稳定版只匹配正式 go-v* 发行；尝鲜版也接受预发布标记"><SelectMenu value={form.updateChannel} onChange={(v) => set({ updateChannel: String(v) })} options={[{ value: 'stable', label: '稳定版' }, { value: 'beta', label: '尝鲜版（含预发布）' }]}/></Field>
            <Field label="何时显示更新内容"><SelectMenu value={form.updateNotesMode} onChange={(v) => set({ updateNotesMode: String(v) })} options={[{ value: 'before', label: '更新前显示' }, { value: 'always', label: '总是显示' }, { value: 'never', label: '不显示' }]}/></Field>
          </div>
          <div className="inline-switch-card"><div><strong>更新按钮</strong><span>开启后允许在后台手动检查更新；关闭只隐藏检查入口</span></div><Switch checked={Boolean(form.updateButtonEnabled)} onChange={(v) => set({ updateButtonEnabled: v })}/></div>
          <div className="inline-switch-card"><div><strong>自动检查更新</strong><span>按下方间隔查询 GitHub Releases</span></div><Switch checked={Boolean(form.autoCheckUpdates)} onChange={(v) => set({ autoCheckUpdates: v })}/></div>
          <div className="form-field"><span className="form-label">检查更新间隔</span><div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{[{ value: 30, label: '30 分钟' }, { value: 60, label: '1 小时' }, { value: 360, label: '6 小时' }, { value: 1440, label: '24 小时' }].map((it) => <button key={it.value} type="button" className={`btn btn-sm ${Number(form.updateCheckIntervalMinutes) === it.value ? 'btn-primary' : 'btn-soft'}`} onClick={() => set({ updateCheckIntervalMinutes: it.value })}>{it.label}</button>)}</div></div>
          <div className="inline-switch-card"><div><strong>自动下载更新</strong><span>仅下载并校验到 updates 暂存目录，不自动替换二进制</span></div><Switch checked={Boolean(form.autoDownloadUpdates)} onChange={(v) => set({ autoDownloadUpdates: v })}/></div>
          <div className="inline-switch-card"><div><strong>自动重启更新</strong><span>当前版本只保存偏好；替换运行中的程序前需要手动确认</span></div><Switch checked={Boolean(form.autoRestartAfterUpdate)} onChange={(v) => set({ autoRestartAfterUpdate: v })}/></div>
          <div className="form-field" style={{ marginTop: 8 }}><button type="button" className="btn btn-secondary" onClick={checkUpdates} disabled={checkingUpdate || form.updateButtonEnabled === false}>{checkingUpdate ? <Spinner size={14}/> : <RefreshCw size={14}/>}立即检查更新</button><span className="form-hint" style={{ marginLeft: 10 }}>当前版本号 {form.currentVersion || '1.0.0'}</span></div>
        </section>
      </div>
      <div className="settings-save-bar"><span><CheckCircle2 size={15}/>保存后生效，清理按每日计划和宽限时间执行</span><button type="button" className="btn btn-primary btn-lg" onClick={save} disabled={saving}>{saving ? <Spinner size={16}/> : <Save size={16}/>}保存系统设置</button></div>
      <ConfirmDialog open={networkConfirm} title="允许局域网访问" description="开启并保存后，会监听所有 IPv4 网卡。同一局域网中的设备可以打开登录页和媒体地址，创作与后台操作仍须账号权限。系统不会自动开放路由器或防火墙。" confirmText="启用开关" onClose={() => setNetworkConfirm(false)} onConfirm={() => { set({ lanEnabled: true }); setNetworkConfirm(false); }}/>
    </div>
  );
}

// ================= Logs =================
export function AdminLogs() {
  const { notify } = useApp();
  const [logs, setLogs] = useState<ActivityLog[]>([]); const [loading, setLoading] = useState(true); const [search, setSearch] = useState('');
  const [geo, setGeo] = useState<Record<string, any>>({});
  async function load() { try { const r = await api<{ logs: ActivityLog[] }>(`/admin/logs?limit=200${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}`); setLogs(r.logs); } catch (e: any) { notify(e.message, 'error'); } finally { setLoading(false); } }
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [search]);
  useEffect(() => {
    const ips = [...new Set(logs.map((l) => l.ip).filter(Boolean))].slice(0, 60) as string[];
    if (!ips.length) return;
    api<{ results: Record<string, any> }>(`/admin/ip-lookup?ips=${encodeURIComponent(ips.join(','))}`).then((r) => setGeo(r.results || {})).catch(() => {});
  }, [logs]);
  return (
    <div className="admin-page">
      <div className="assets-toolbar panel"><div className="assets-toolbar-row"><div><strong>操作审计日志</strong><span className="muted small" style={{ marginLeft: 10 }}>记录登录、项目、素材、渠道与任务操作</span></div><div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索操作人、动作或详情"/></div></div></div>
      <div className="admin-table-card">
        {loading ? <div className="page-loading inner"><Spinner size={20}/></div> : (
          <table className="admin-table">
            <thead><tr><th>时间</th><th>操作人</th><th>IP 地址</th><th>动作</th><th>对象</th><th>详情</th></tr></thead>
            <tbody>{logs.map((l) => <tr key={l.id}><td><span className="mono small">{formatFullDate(l.createdAt)}</span></td><td><strong>{l.userName}</strong></td><td><span className="log-ip-chip mono">{l.ip || '—'}</span>{l.ip && geo[l.ip] && <small className="log-geo" title={`ip.sb：${geo[l.ip].sources?.ipSb?.location || geo[l.ip].sources?.ipSb?.error || '—'} ｜ ipip.net：${geo[l.ip].sources?.ipip?.location || geo[l.ip].sources?.ipip?.error || '—'}`}>{geo[l.ip].location}{geo[l.ip].isp ? ` · ${geo[l.ip].isp}` : ''}</small>}</td><td><span className="log-action-chip">{l.action}</span></td><td><span className="mono small muted">{l.targetType}{l.targetId ? ` #${l.targetId.slice(0, 10)}` : ''}</span></td><td><span className="muted small">{l.detail || '—'}</span></td></tr>)}</tbody>
          </table>
        )}
        {!loading && logs.length === 0 && <EmptyState compact title="没有找到日志" description="换一个关键词试试。"/>}
      </div>
    </div>
  );
}

// ================= Projects (admin view) =================
export function AdminProjects() {
  const { notify } = useApp();
  const [projects, setProjects] = useState<Project[]>([]); const [loading, setLoading] = useState(true); const [search, setSearch] = useState('');
  const [deleting, setDeleting] = useState<Project | null>(null); const [deleteBusy, setDeleteBusy] = useState(false);
  const [renaming, setRenaming] = useState<Project | null>(null);
  const [costProject, setCostProject] = useState<Project | null>(null);
  async function load() { try { const r = await api<{ projects: Project[] }>(`/projects${search.trim() ? `?search=${encodeURIComponent(search.trim())}` : ''}`); setProjects(r.projects); } catch (e: any) { notify(e.message, 'error'); } finally { setLoading(false); } }
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [search]);
  async function confirmDelete() {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await del(`/projects/${deleting.id}`);
      notify(`已删除《${deleting.title}》`);
      setDeleting(null);
      await load();
    } catch (error: any) { notify(error.message, 'error'); }
    finally { setDeleteBusy(false); }
  }
  return (
    <div className="admin-page">
      <div className="assets-toolbar panel"><div className="assets-toolbar-row"><div><strong>全部短剧项目</strong><span className="muted small" style={{ marginLeft: 10 }}>共 {projects.length} 个 · 剧本工坊与视频创作台共用同一份项目数据</span></div><div className="toolbar-right"><div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索项目名称、题材或梗概"/></div><Link to="/projects?new=1" className="btn btn-primary btn-sm"><Plus size={15}/>新建项目</Link></div></div></div>
      <div className="admin-table-card">
        {loading ? <div className="page-loading inner"><Spinner size={20}/></div> : (
          <table className="admin-table">
            <thead><tr><th>项目</th><th>题材 / 画幅</th><th>分集与片段</th><th>成片进度</th><th>负责人</th><th>最近更新</th><th className="align-right">操作</th></tr></thead>
            <tbody>{projects.map((p) => <tr key={p.id}><td><div className="user-cell"><div className="project-mini-cover"><Clapperboard size={17}/></div><div><button type="button" className="project-cost-link" title={`查看《${p.title}》每集消耗`} onClick={() => setCostProject(p)}><strong>{p.title}</strong><span>{shortPrompt(p.synopsis, 40)}</span></button></div></div></td><td><strong>{p.genre}</strong><small className="block-muted">{p.aspectRatio} · {p.style}</small></td><td><span>{p.episodeCount} 集 · {p.shotCount} 个片段</span></td><td><div className="table-progress"><span><i style={{ width: `${Math.round(((p.readyCount || 0) / Math.max(1, p.shotCount || 1)) * 100)}%` }}/></span><small>{p.readyCount || 0}/{p.shotCount || 0}</small></div></td><td><span className="muted small">{p.ownerName || '—'}</span></td><td><StatusPill status={p.status}/><small className="block-muted">{timeAgo(p.updatedAt)}</small></td><td><div className="task-actions"><button type="button" className="btn btn-soft btn-xs" aria-label={`改名项目《${p.title}》`} onClick={() => setRenaming(p)}><Pencil size={13}/>改名</button><button type="button" className="btn btn-soft btn-xs" aria-label={`查看项目《${p.title}》每集消耗`} onClick={() => setCostProject(p)}><Coins size={13}/>每集消耗</button><Link to={`/projects/${p.id}/script`} className="btn btn-soft btn-xs"><FileTextIcon/>剧本工坊</Link><Link to={`/projects/${p.id}/studio`} className="btn btn-secondary btn-xs"><Clapperboard size={13}/>视频台</Link><button type="button" className="btn btn-secondary btn-xs danger-hover" title="删除项目" aria-label={`删除项目《${p.title}》`} onClick={() => setDeleting(p)}><Trash2 size={14}/>删除</button></div></td></tr>)}</tbody>
          </table>
        )}
        {!loading && projects.length === 0 && <EmptyState compact title="没有找到项目" description="换一个关键词试试。"/>}
      </div>
      <ConfirmDialog open={Boolean(deleting)} title="删除短剧项目" description={<>确定要删除《{deleting?.title}》吗？该项目的分集与片段会一并移除，已有生成成片会保留在任务中心。此操作不可撤销。</>} confirmText="确认删除" loading={deleteBusy} onClose={() => { if (!deleteBusy) setDeleting(null); }} onConfirm={confirmDelete}/>
      <RenameProjectModal project={renaming} onClose={() => setRenaming(null)} onSaved={load}/>
      <ProjectCostModal project={costProject} onClose={() => setCostProject(null)}/>
    </div>
  );
}
function FileTextIcon() { return <Sparkles size={13}/>; }

// ================= Images (admin view) =================
export function AdminImages() {
  const { notify } = useApp();
  const [items, setItems] = useState<ImageGeneration[]>([]); const [stats, setStats] = useState<any>({}); const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<ImageGeneration | null>(null); const [busyId, setBusyId] = useState<string | null>(null); const [deleting, setDeleting] = useState<ImageGeneration | null>(null); const [deleteBusy, setDeleteBusy] = useState(false);
  const [status, setStatus] = useState('all'); const [search, setSearch] = useState('');
  const anyActive = items.some((i) => isActiveStatus(i.status));
  async function load(silent = false) { try { const q = new URLSearchParams({ limit: '150' }); if (status !== 'all') q.set('status', status); if (search.trim()) q.set('search', search.trim()); const r = await api<{ generations: ImageGeneration[]; stats: any }>(`/image-generations?${q}`); setItems(r.generations); setStats(r.stats); setPreview((p) => p ? r.generations.find((x) => x.id === p.id) || p : p); } catch (e: any) { if (!silent) notify(e.message, 'error'); } finally { setLoading(false); } }
  useEffect(() => { const t = setTimeout(() => load(), 250); return () => clearTimeout(t); }, [status, search]);
  usePolling(() => load(true), anyActive ? 2600 : null, [status, search]);
  async function retry(g: ImageGeneration) { setBusyId(g.id); try { const r = await post<{ generation: ImageGeneration }>(`/image-generations/${g.id}/retry`); notify('已按相同参数重新提交图片任务'); setStatus('all'); await load(true); setPreview(null); } catch (e: any) { notify(e.message, 'error'); } finally { setBusyId(null); } }
  async function remove() { if (!deleting) return; setDeleteBusy(true); try { await del(`/image-generations/${deleting.id}`); notify('图片记录已删除'); setDeleting(null); if (preview?.id === deleting.id) setPreview(null); await load(true); } catch (e: any) { notify(e.message, 'error'); } finally { setDeleteBusy(false); } }
  return (
    <div className="admin-page">
      <div className="task-stats-grid">
        <div className="task-stat-card total"><span className="task-stat-icon"><ImageIcon size={20}/></span><div><span>图片任务总量</span><strong>{stats.total || 0}</strong><small>视频之外的贞贞图片任务</small></div></div>
        <div className="task-stat-card active"><span className="task-stat-icon"><RefreshCw size={20}/></span><div><span>进行中</span><strong>{stats.active || 0}</strong><small>自动刷新进度</small></div></div>
        <div className="task-stat-card success"><span className="task-stat-icon"><CheckCircle2 size={20}/></span><div><span>已完成</span><strong>{stats.succeeded || 0}</strong><small>已转存到本机</small></div></div>
        <div className="task-stat-card failed"><span className="task-stat-icon"><AlertCircle size={20}/></span><div><span>失败 / 取消</span><strong>{(stats.failed || 0) + (stats.canceled || 0)}</strong><small>失败自动退算力</small></div></div>
      </div>
      <div className="assets-toolbar panel"><div className="assets-toolbar-row"><div className="filter-tabs small">{[['all', '全部'], ['active', '进行中'], ['succeeded', '已完成'], ['failed', '失败']].map(([v, l]) => <button type="button" key={v} className={`filter-tab ${status === v ? 'is-active' : ''}`} onClick={() => setStatus(v)}>{l}</button>)}</div><div className="toolbar-right"><div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索提示词、模型或任务 ID"/></div><Link to="/images" className="btn btn-primary btn-sm"><Plus size={15}/>去图片生成</Link></div></div></div>
      {loading ? <div className="page-loading inner"><Spinner size={22}/></div> : items.length === 0 ? <div className="panel"><EmptyState compact icon={<ImageIcon size={24}/>} title="还没有图片任务" description="前往「图片生成」工作台，使用 Banana 3、Seedream 5.5 等模型生成第一张图。"/></div> : (
        <div className="admin-image-grid">
          {items.map((g) => (
            <article className="admin-image-card" key={g.id}>
              <div className={`admin-image-thumb ${g.transparent ? 'is-checker' : ''}`} onClick={() => setPreview(g)}>
                {g.thumbUrl ? <img src={g.thumbUrl} alt="" loading="lazy" decoding="async"/> : <div className="admin-image-placeholder">{isActiveStatus(g.status) ? <Spinner size={22}/> : <ImageIcon size={24}/>}</div>}
                {isActiveStatus(g.status) && <span className="admin-image-progress"><i style={{ width: `${Math.max(5, g.progress)}%` }}/></span>}
              </div>
              <div className="admin-image-info">
                <div className="admin-image-top"><StatusPill status={g.status}/><small>{timeAgo(g.createdAt)}</small></div>
                <strong>{g.modelName}</strong>
                <p>{shortPrompt(g.prompt, 42)}</p>
                <div className="admin-image-meta"><span>{g.resolution} · {g.ratio === 'auto' ? '自适应' : g.ratio} · {g.outputFormat.toUpperCase()}</span><span>{g.elapsedMs ? `${(g.elapsedMs / 1000).toFixed(1)}s` : ''}</span></div>
                <div className="admin-image-actions"><button type="button" className="btn btn-soft btn-xs" onClick={() => setPreview(g)}><Eye size={13}/>详情</button>{g.status === 'succeeded' && g.imageUrl && <a className="icon-btn soft" href={g.imageUrl} download title="下载图片"><Download size={14}/></a>}<button type="button" className="icon-btn soft" title="重试" onClick={() => retry(g)} disabled={busyId === g.id}>{busyId === g.id ? <Spinner size={13}/> : <RotateCcw size={14}/>}</button>{!isActiveStatus(g.status) && <button type="button" className="icon-btn soft danger-hover" title="删除记录" onClick={() => setDeleting(g)}><Trash2 size={14}/></button>}</div>
              </div>
            </article>
          ))}
        </div>
      )}
      <Modal open={Boolean(preview)} onClose={() => setPreview(null)} size="lg" title={preview ? preview.modelName : '图片任务'} subtitle={preview ? `${preview.channelName} · ${formatFullDate(preview.createdAt)}` : ''}
        footer={preview ? <><button type="button" className="btn btn-secondary" onClick={() => { copyText(preview.id); notify('任务 ID 已复制'); }}>复制任务 ID</button><span style={{ flex: 1 }}/>{preview.imageUrl && <a className="btn btn-primary" href={preview.imageUrl} target="_blank" rel="noreferrer"><Eye size={15}/>查看原图</a>}</> : null}>
        {preview && <div className="admin-image-modal-grid">
          <div className={`admin-image-modal-preview ${preview.transparent ? 'is-checker' : ''}`}>{preview.imageUrl ? <img src={preview.imageUrl} alt=""/> : isActiveStatus(preview.status) ? <div className="task-detail-state active"><Spinner size={28}/><h4>{preview.stage}</h4></div> : <div className="task-detail-state error"><h4>{statusLabel(preview.status)}</h4><p>{preview.errorMessage}</p></div>}</div>
          <div className="admin-image-modal-info">
            <div className="detail-kv"><span>状态</span><StatusPill status={preview.status}/></div><div className="detail-kv"><span>模型 ID</span><strong className="mono small">{preview.modelId}</strong></div><div className="detail-kv"><span>规格</span><strong>{preview.resolution} · {preview.ratio === 'auto' ? '自适应' : preview.ratio} · {preview.outputFormat.toUpperCase()}{preview.quality ? ` · ${preview.quality}` : ''}</strong></div><div className="detail-kv"><span>尺寸</span><strong>{preview.width ? `${preview.width} × ${preview.height}` : '—'}</strong></div><div className="detail-kv"><span>耗时</span><strong>{preview.elapsedMs ? (preview.elapsedMs / 1000).toFixed(1) + ' 秒' : '—'}</strong></div><div className="detail-kv"><span>算力</span><strong>{preview.creditsCharged} {preview.refunded ? '（已退回）' : ''}</strong></div><div className="detail-kv"><span>提交人</span><strong>{preview.userName || '—'}</strong></div>
            <div className="task-detail-prompt"><span>画面描述</span><p>{preview.prompt}</p></div>
            <div className="detail-logs"><h5>任务日志</h5>{preview.logs.map((log, i) => <div className={`detail-log-item level-${log.level}`} key={i}><i/><div><span>{formatDateTime(log.at)}</span><p>{log.message}</p></div></div>)}</div>
          </div>
        </div>}
      </Modal>
      <ConfirmDialog open={Boolean(deleting)} title="删除图片记录" description="确定删除这条图片任务与本机保存的图片文件吗？此操作不可撤销。" confirmText="删除记录" loading={deleteBusy} onClose={() => setDeleting(null)} onConfirm={remove}/>
    </div>
  );
}

// ================= Assets & Tasks wrappers =================
export function AdminAssets() { return <div className="admin-page"><AssetsContent embedded/></div>; }
export function AdminTasks() { return <div className="admin-page"><TasksContent admin/></div>; }
