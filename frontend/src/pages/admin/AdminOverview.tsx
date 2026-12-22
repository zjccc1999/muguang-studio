import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Activity, ArrowRight, Clapperboard, Coins, FolderKanban, ListChecks, RefreshCw, TrendingUp } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api } from '../../api';
import { useApp } from '../../context';
import { useRequestSeq } from '../../hooks';
import { EmptyState, Spinner, StatusPill } from '../../components/ui';
import type { ActivityLog, Generation } from '../../types';
import { formatMoney, shortPrompt, timeAgo } from '../../utils';
import '../../styles/admin.css';

const CHART_COLORS = ['#3457f5', '#8b5cf6', '#14b8a6', '#f59e0b', '#ef6b5b', '#64748b'];

interface OverviewData {
  stats: { projects: number; shots: number; users: number; assets: number; channels: number; enabledChannels: number; images?: number; imagesSucceeded?: number; imagesActive?: number; totalGenerations: number; succeeded: number; failed: number; active: number; successRate: number; estimatedCost: number; actualCost: number | null; avgElapsedSeconds: number };
  series: { day: string; label: string; total: number; succeeded: number; failed: number; active: number }[];
  // The list members are optional so a narrowed or partial payload renders empty
  // panels instead of throwing while the dashboard is being drawn.
  channelUsage?: { name: string; value: number; succeeded: number }[];
  channels?: { id: number; name: string; provider: string; enabled: boolean; isDefault: boolean; lastTestOk: boolean | null; lastTestMessage: string; lastTestAt?: string | null; models: unknown[] }[];
  recentGenerations?: Generation[];
  recentLogs?: ActivityLog[];
}

export function AdminOverview() {
  const { notify } = useApp();
  const navigate = useNavigate();
  const seq = useRequestSeq();
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (silent = false) => {
    const ticket = seq.begin();
    if (!silent) setRefreshing(true);
    try {
      const res = await api<OverviewData>('/admin/overview');
      if (!seq.isLatest(ticket)) return;
      setData(res);
      setError('');
    } catch (e: any) {
      if (!seq.isLatest(ticket)) return;
      setError(e.message || '运营数据加载失败，请稍后重试');
      notify(e.message || '运营数据加载失败，请稍后重试', 'error');
    } finally {
      if (seq.isLatest(ticket)) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [notify, seq]);

  useEffect(() => { void load(); }, [load]);

  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>正在汇总运营数据…</span></div>;
  if (!data) {
    return (
      <div className="admin-page">
        <div className="panel">
          <EmptyState icon={<Activity size={24}/>} title="运营数据暂时打不开" description={error || '请稍后重试。'}
            action={<button type="button" className="btn btn-primary" onClick={() => { setLoading(true); void load(); }}>重新加载</button>}/>
        </div>
      </div>
    );
  }
  const s = data.stats;
  const channelUsage = data.channelUsage ?? [];
  const channels = data.channels ?? [];
  const recentGenerations = data.recentGenerations ?? [];
  const recentLogs = data.recentLogs ?? [];
  const cards = [
    { label: '短剧项目', value: s.projects, sub: `${s.shots} 个分镜片段 · 持续制作中`, icon: FolderKanban, tone: 'blue' },
    { label: '生成任务总量', value: s.totalGenerations + (s.images || 0), sub: `视频 ${s.totalGenerations} · 图片 ${s.images || 0}（图片已完成 ${s.imagesSucceeded || 0}）`, icon: Activity, tone: 'violet' },
    { label: '任务成功率', value: `${s.successRate}%`, sub: `已完成 ${s.succeeded} · 失败 ${s.failed} · 进行中 ${s.active + (s.imagesActive || 0)}`, icon: TrendingUp, tone: 'green' },
    { label: '累计渠道消耗', value: s.actualCost !== null ? formatMoney(s.actualCost) : formatMoney(s.estimatedCost), sub: s.actualCost !== null ? '按渠道返回的实际扣费汇总' : '暂无实扣数据，展示预估值', icon: Coins, tone: 'amber' }
  ];
  const topChannel = channelUsage[0];
  return (
    <div className="admin-page">
      <div className="admin-action-row compact">
        <div className="admin-mini-stats"><span><b>{s.users}</b>位成员</span><i/><span><b>{s.assets}</b>个素材</span><i/><span><b>{s.enabledChannels}</b>/{s.channels}个渠道启用</span><i/><span>平均生成耗时 <b>{s.avgElapsedSeconds}s</b></span><i/><span>项目角色 {s.projects ? Math.round(s.shots / s.projects) : 0} 镜头/项目</span></div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => { void load(); }} disabled={refreshing}><RefreshCw size={14} className={refreshing ? 'spin' : ''}/>刷新数据</button>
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
            {channelUsage.length ? (
              <>
                <ResponsiveContainer width="55%" height={220}>
                  <PieChart><Pie data={channelUsage} dataKey="value" nameKey="name" innerRadius={56} outerRadius={84} paddingAngle={3} stroke="none">{channelUsage.map((_, i) => <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]}/>)}</Pie><Tooltip contentStyle={{ borderRadius: 12, border: '1px solid #e6eaf2', fontSize: 12 }}/></PieChart>
                </ResponsiveContainer>
                <div className="pie-legend">{channelUsage.slice(0, 5).map((c, i) => <div key={c.name}><i style={{ background: CHART_COLORS[i % CHART_COLORS.length] }}/><span title={c.name}>{c.name}</span><b>{c.value}</b></div>)}</div>
              </>
            ) : <div className="admin-empty compact"><Activity size={24}/><p>还没有生成记录</p></div>}
          </div>
        </section>
      </div>
      <div className="admin-two-col">
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>最近生成任务</h3><p>最新的视频生成记录</p></div><button type="button" className="text-link" onClick={() => navigate('/admin/tasks')}>全部任务<ArrowRight size={14}/></button></div>
          <div className="admin-recent-list">
            {recentGenerations.map((g) => (
              <div className="admin-recent-item" key={g.id} onClick={() => navigate('/admin/tasks', { state: { previewId: g.id } })} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigate('/admin/tasks', { state: { previewId: g.id } }); } }} role="button" tabIndex={0}>
                <div className="admin-recent-thumb">{g.thumbUrl ? <img src={g.thumbUrl} alt="" loading="lazy" decoding="async"/> : <Clapperboard size={17}/>}</div>
                <div className="admin-recent-text"><strong>{g.shotTitle || '快速生成'} <span>{g.shotCode}</span></strong><p>{shortPrompt(g.prompt, 40)}</p></div>
                <div className="admin-recent-meta"><StatusPill status={g.status}/><small>{timeAgo(g.createdAt)}</small></div>
              </div>
            ))}
            {recentGenerations.length === 0 && <div className="admin-empty compact"><ListChecks size={24}/><p>还没有生成任务</p></div>}
          </div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>渠道健康状态</h3><p>启用情况与最近一次连接测试</p></div><button type="button" className="text-link" onClick={() => navigate('/admin/channels')}>管理渠道<ArrowRight size={14}/></button></div>
          <div className="health-list">
            {channels.map((ch) => (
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
        <div className="admin-panel-head"><div><h3>最近操作日志</h3><p>管理员与创作者的关键动作</p></div><button type="button" className="text-link" onClick={() => navigate('/admin/logs')}>全部日志<ArrowRight size={14}/></button></div>
        <div className="log-mini-grid">
          {recentLogs.map((l) => <div key={l.id}><span className="log-dot"/><div><strong>{l.userName} · {l.action}</strong><p>{l.detail}</p></div><small>{timeAgo(l.createdAt)}</small></div>)}
          {recentLogs.length === 0 && <div className="admin-empty compact"><p>暂无日志</p></div>}
        </div>
      </section>
    </div>
  );
}
