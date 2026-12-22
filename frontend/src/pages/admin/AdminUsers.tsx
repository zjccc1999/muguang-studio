// language: TSX, file: frontend/src/pages/admin/AdminUsers.tsx
// Admin · member accounts plus the per-member activity log viewer (log feed,
// retention policy editor, IP geolocation).
import { useEffect, useRef, useState } from 'react';
import {
  Activity, RefreshCw, Save, Search, ShieldCheck, Trash2, Pencil, Plus, Users, X
} from 'lucide-react';
import { api, patch, post } from '../../api';
import { useApp } from '../../context';
import { useIpGeo, useRequestSeq } from '../../hooks';
import { ConfirmDialog, Field, Modal, SelectMenu, Spinner, StatusPill } from '../../components/ui';
import { useAdminDelete } from '../../components/useAdminDelete';
import type { ActivityLog, User } from '../../types';
import { creditsToYuan, formatCredits, timeAgo } from '../../utils';
import '../../styles/admin.css';
// ================= Users =================
const AVATAR_COLORS = ['#3457f5', '#e06645', '#0e9f8f', '#8b5cf6', '#d97706', '#db5a8a', '#475569'];
const ACTIVITY_TARGET_LABELS: Record<string, string> = { project: '短剧项目', generation: '视频任务', image_generation: '图片任务', asset: '素材', script_run: '技能任务', user: '成员账号', llm_channel: '大语言渠道', channel: 'API 渠道', episode: '分集', shot: '片段', skill: '技能', settings: '系统设置', prompt: '提示词模板' };

function UserActivityModal({ target, onClose }: { target: User | null; onClose: () => void }) {
  const { notify } = useApp();
  const seq = useRequestSeq();
  const controllerRef = useRef<AbortController | null>(null);
  const pageBusyRef = useRef(false);
  const policyBusyRef = useRef(false);
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [activitySummary, setActivitySummary] = useState({ total: 0, last24h: 0, taskCount: 0 });
  const [cursor, setCursor] = useState<number | null>(null);
  const [activityPolicy, setActivityPolicy] = useState<any>(null);
  const [activityDays, setActivityDays] = useState<string | number>('global');
  const [savingPolicy, setSavingPolicy] = useState(false);

  async function load(userId: number, append = false) {
    if (append && pageBusyRef.current) return;
    const ticket = seq.begin();
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    if (append) pageBusyRef.current = true;
    setLoading(true);
    try {
      const res = await api<{ logs: ActivityLog[]; summary: typeof activitySummary; nextCursor: number | null }>(
        `/admin/logs?userId=${userId}&limit=100${append && cursor !== null ? `&cursor=${cursor}` : ''}`,
        { signal: controller.signal }
      );
      if (controller.signal.aborted || !seq.isLatest(ticket)) return;
      setLogs((current) => append ? [...current, ...(res.logs || [])] : (res.logs || []));
      setActivitySummary(res.summary || { total: 0, last24h: 0, taskCount: 0 });
      setCursor(res.nextCursor ?? null);
      if (!append) {
        try {
          const policy = await api<{ retention: any }>(`/admin/users/${userId}/activity-retention`, { signal: controller.signal });
          if (!controller.signal.aborted && seq.isLatest(ticket)) {
            setActivityPolicy(policy.retention);
            setActivityDays(policy.retention?.activityRetentionDays ?? 'global');
          }
        } catch (policyError: any) {
          if (!controller.signal.aborted && seq.isLatest(ticket)) {
            setActivityPolicy(null);
            notify(policyError?.message || '操作记录保存期限读取失败', 'error');
          }
        }
      }
    } catch (e: any) {
      if (!controller.signal.aborted && seq.isLatest(ticket)) {
        notify(e.message || '操作记录加载失败', 'error');
        if (!append) setLogs([]);
      }
    } finally {
      pageBusyRef.current = false;
      if (!controller.signal.aborted && seq.isLatest(ticket)) setLoading(false);
    }
  }
  useEffect(() => {
    if (!target) { controllerRef.current?.abort(); return; }
    setLogs([]); setSearch(''); setCursor(null); setActivityPolicy(null);
    setActivitySummary({ total: 0, last24h: 0, taskCount: 0 });
    void load(target.id);
    return () => { controllerRef.current?.abort(); };
  }, [target?.id]);
  const geo = useIpGeo(logs.map((l) => l.ip), 40);
  const q = search.trim().toLowerCase();
  const shown = logs.filter((l) => !q || `${l.action} ${l.detail} ${l.targetType} ${l.ip || ''} ${geo[l.ip || '']?.location || ''}`.toLowerCase().includes(q));
  async function saveActivityPolicy() {
    if (!target || policyBusyRef.current) return;
    policyBusyRef.current = true;
    setSavingPolicy(true);
    try {
      const result = await patch<{ retention: any }>(`/admin/users/${target.id}/activity-retention`, { activityRetentionDays: activityDays === 'global' ? null : Number(activityDays) });
      setActivityPolicy(result.retention); notify('该用户的操作记录保存期限已更新');
    } catch (error: any) { notify(error.message, 'error'); }
    finally { policyBusyRef.current = false; setSavingPolicy(false); }
  }
  const firstChar = target ? Array.from(target.name)[0] : '';
  return (
    <Modal open={Boolean(target)} onClose={onClose} size="lg" title={target ? `${target.name} · 操作记录` : '操作记录'} subtitle="该成员在本机工作台留下的关键操作：登录、创建项目、上传素材、运行技能、提交视频/图片生成任务等。"
      footer={<><span className="modal-foot-note"><Activity size={13}/>仅管理员可见 · IP 归属地来自 ip.sb 与 ipip.net</span><button type="button" className="btn btn-secondary" onClick={() => { if (target) void load(target.id); }} disabled={loading}><RefreshCw size={14}/>刷新</button><button type="button" className="btn btn-primary" onClick={onClose}>关闭</button></>}>
      {target && (
        <>
          <div className="user-activity-top">
            <div className="user-activity-person"><span className="avatar" style={{ background: target.avatarColor, width: 44, height: 44, fontSize: 18 }}>{firstChar}</span><div><strong>{target.name}</strong><span>{target.email} · {target.role === 'admin' ? '管理员' : '创作者'}</span></div></div>
            <div className="user-activity-stats"><span><b>{activitySummary.total}</b>操作总数</span><i/><span><b>{activitySummary.last24h}</b>近 24 小时</span><i/><span><b>{activitySummary.taskCount}</b>创作任务操作</span><i/><span><b>{target.lastLoginAt ? timeAgo(target.lastLoginAt) : '尚未登录'}</b>最近登录</span></div>
          </div>
          <div className="user-activity-policy"><div><strong>此用户的操作记录保存期限</strong><small>独立于生成任务日志。缩短期限后保留 24 小时宽限。</small></div><SelectMenu value={activityDays} ariaLabel="操作记录保存期限" onChange={setActivityDays} options={[{ value: 'global', label: `跟随全局（${activityPolicy?.globalLogRetentionDays === 0 ? '永久' : `${activityPolicy?.globalLogRetentionDays ?? 30} 天`}）` }, ...[7, 15, 30, 90, 365, 0].map((days) => ({ value: days, label: days === 0 ? '永久保存' : `${days} 天` }))]}/><button type="button" className="btn btn-secondary btn-sm" disabled={savingPolicy || !activityPolicy} onClick={() => { void saveActivityPolicy(); }}>{savingPolicy ? <Spinner size={13}/> : <Save size={13}/>}保存期限</button></div>
          <div className="user-activity-toolbar">
            <div className="search-box"><Search size={15}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="在该成员的操作里搜索动作、项目、任务或 IP" aria-label="搜索该成员的操作记录"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')} aria-label="清除搜索"><X size={13}/></button>}</div>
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
          {cursor !== null && <button type="button" className="btn btn-secondary" style={{ marginTop: 10, width: '100%' }} disabled={loading} onClick={() => { if (target) void load(target.id, true); }}>加载更早记录</button>}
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
  const [saving, setSaving] = useState(false); const savingRef = useRef(false);
  const [viewingUser, setViewingUser] = useState<User | null>(null);
  async function load() { try { const r = await api<{ users: User[] }>('/admin/users'); setUsers(r.users); } catch (e: any) { notify(e.message, 'error'); } finally { setLoading(false); } }
  useEffect(() => { load(); }, []);
  const geo = useIpGeo(users.map((u) => u.lastLoginIp), 40);
  function openNew() { setEditing(null); setForm({ uuid: '', name: '', email: '', password: '', role: 'creator', status: 'active', credits: 20000, avatarColor: AVATAR_COLORS[1] }); setOpen(true); }
  function openEdit(u: User) { setEditing(u); setForm({ uuid: u.uuid || '', name: u.name, email: u.email, password: '', role: u.role, status: u.status, credits: u.credits, avatarColor: u.avatarColor }); setOpen(true); }
  async function save() {
    if (savingRef.current) return;
    if (!form.name.trim() || !form.email.trim()) { notify('请填写姓名与邮箱', 'error'); return; }
    if (form.uuid.trim() && !/^[0-9]{4,8}$/.test(form.uuid.trim())) { notify('用户 ID 需为 4–8 位数字', 'error'); return; }
    if (!editing && form.password.length < 8) { notify('初始密码至少 8 位', 'error'); return; }
    if (editing && form.password && form.password.length < 8) { notify('新密码至少 8 位', 'error'); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      if (editing) await patch(`/admin/users/${editing.id}`, { uuid: form.uuid.trim(), name: form.name, role: form.role, status: form.status, credits: Number(form.credits) || 0, avatarColor: form.avatarColor, ...(form.password ? { password: form.password } : {}) });
      else await post('/admin/users', { ...form, uuid: form.uuid.trim() || undefined, credits: Number(form.credits) || 0 });
      notify(editing ? '成员信息已更新' : '成员账号已创建'); setOpen(false); await load(); if (current?.id === editing?.id) refreshUser();
    } catch (e: any) { notify(e.message, 'error'); } finally { savingRef.current = false; setSaving(false); }
  }
  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<User>({
    path: (user) => `/admin/users/${user.id}`,
    successMessage: () => '账号已删除',
    onDeleted: async () => { await load(); }
  });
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
                <td><div className="task-actions"><button type="button" className="icon-btn soft" title="编辑成员" aria-label={`编辑成员 ${u.name}`} onClick={() => openEdit(u)}><Pencil size={15}/></button>{isAdmin && u.id !== current?.id && <button type="button" className="icon-btn soft danger-hover" title="删除账号（仅管理员）" aria-label={`删除账号 ${u.name}`} onClick={() => requestDelete(u)}><Trash2 size={15}/></button>}</div></td>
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
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除成员账号" description={<>确定删除「{deleting?.name}（{deleting?.email}）」吗？该账号将立即无法登录，历史项目与任务会保留。</>} confirmText="确认删除" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
      <UserActivityModal target={viewingUser} onClose={() => setViewingUser(null)}/>
    </div>
  );
}
