// language: TSX, file: frontend/src/pages/admin/AdminPrompts.tsx
// Admin · shared prompt-template library: card grid, create/edit modal, admin-only delete.
import { useEffect, useRef, useState } from 'react';
import { Pencil, Plus, Sparkles, Star, Trash2 } from 'lucide-react';
import { api, patch, post } from '../../api';
import { useApp } from '../../context';
import { ConfirmDialog, Field, Modal, Spinner, Switch } from '../../components/ui';
import { useAdminDelete } from '../../components/useAdminDelete';
import type { PromptTemplate } from '../../types';
import { timeAgo } from '../../utils';
import '../../styles/admin.css';
// ================= Prompts =================
export function AdminPrompts() {
  const { notify } = useApp();
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<PromptTemplate | null>(null);
  const [form, setForm] = useState({ title: '', category: '镜头', description: '', content: '', isFeatured: false });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  async function load() { try { const r = await api<{ templates: PromptTemplate[] }>('/admin/prompt-templates'); setTemplates(r.templates); } catch (e: any) { notify(e.message, 'error'); } finally { setLoading(false); } }
  useEffect(() => { load(); }, []);
  function openNew() { setEditing(null); setForm({ title: '', category: '镜头', description: '', content: '', isFeatured: false }); setOpen(true); }
  function openEdit(t: PromptTemplate) { setEditing(t); setForm({ title: t.title, category: t.category, description: t.description, content: t.content, isFeatured: t.isFeatured }); setOpen(true); }
  async function save() {
    if (savingRef.current) return;
    if (!form.title.trim() || form.content.trim().length < 10) { notify('请填写模板标题与至少 10 个字的内容', 'error'); return; }
    savingRef.current = true;
    setSaving(true);
    try { await (editing ? patch(`/admin/prompt-templates/${editing.id}`, form) : post('/admin/prompt-templates', form)); notify(editing ? '模板已更新' : '模板已新增'); setOpen(false); await load(); }
    catch (e: any) { notify(e.message, 'error'); } finally { savingRef.current = false; setSaving(false); }
  }
  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<PromptTemplate>({
    path: (template) => `/admin/prompt-templates/${template.id}`,
    successMessage: () => '模板已删除',
    onDeleted: async () => { await load(); }
  });
  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>加载提示词模板…</span></div>;
  return (
    <div className="admin-page">
      <div className="admin-action-row"><div className="admin-info-strip"><Sparkles size={17}/><div><strong>团队共用提示词库</strong><span>在创作台的「提示词模板」与首页「创作灵感」中直接使用；修改后会立即同步。</span></div></div><button type="button" className="btn btn-primary" onClick={openNew}><Plus size={16}/>新增模板</button></div>
      <div className="prompt-admin-grid">
        {templates.map((t) => (
          <article className="prompt-admin-card" key={t.id}>
            <div className="prompt-admin-top"><span className="template-cat">{t.category}</span>{t.isFeatured && <span className="template-feature"><Star size={11} fill="currentColor"/>首页精选</span>}<span className="prompt-usage">已用 {t.usageCount} 次</span></div>
            <h3>{t.title}</h3><p className="prompt-admin-desc">{t.description || '暂无简介'}</p><p className="prompt-admin-content">{t.content}</p>
            <div className="prompt-admin-foot"><span>更新于 {timeAgo(t.updatedAt)}</span><div><button type="button" className="btn btn-soft btn-sm" onClick={() => openEdit(t)}><Pencil size={13}/>编辑</button>{isAdmin && <button type="button" className="icon-btn soft danger-hover" title="删除提示词模板（仅管理员）" aria-label={`删除模板 ${t.title}`} onClick={() => requestDelete(t)}><Trash2 size={14}/></button>}</div></div>
          </article>
        ))}
      </div>
      <Modal open={open} onClose={saving ? () => {} : () => setOpen(false)} size="lg" title={editing ? '编辑提示词模板' : '新增提示词模板'} footer={<><button type="button" className="btn btn-secondary" onClick={() => setOpen(false)} disabled={saving}>取消</button><button type="button" className="btn btn-primary" onClick={save} disabled={saving}>{saving && <Spinner size={15}/>}保存模板</button></>}>
        <div className="form-grid-2"><Field label="模板标题" required><input className="input" value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} maxLength={50}/></Field><Field label="分类"><input className="input" value={form.category} onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))} maxLength={20} placeholder="镜头 / 人物 / 氛围 / 空镜"/></Field></div>
        <Field label="一句话简介"><input className="input" value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} maxLength={200}/></Field>
        <Field label="模板内容" required hint="直接插入创作台画面描述；建议包含主体、动作、环境、光线与运镜。"><textarea className="input textarea" rows={8} value={form.content} onChange={(e) => setForm((f) => ({ ...f, content: e.target.value }))}/></Field>
        <div className="inline-switch-card"><div><strong>设为首页精选</strong><span>展示在首页「创作灵感」区域</span></div><Switch checked={form.isFeatured} onChange={(v) => setForm((f) => ({ ...f, isFeatured: v }))}/></div>
      </Modal>
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除提示词模板" description={<>确定删除模板「{deleting?.title}」吗？已复制到片段里的内容不受影响。</>} confirmText="确认删除" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
    </div>
  );
}
