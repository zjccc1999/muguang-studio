import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle, Clapperboard, Copy, Layers3, Pencil, Plus, Save, Shirt,
  Sparkles, Trash2, WandSparkles
} from 'lucide-react';
import { api, patch, post } from '../../api';
import { useApp } from '../../context';
import { ConfirmDialog, Field, Modal, SelectMenu, Spinner, Switch } from '../../components/ui';
import { useAdminDelete } from '../../components/useAdminDelete';
import { timeAgo } from '../../utils';
import '../../styles/admin.css';

interface SkillFieldRow { key: string; label: string; type: 'text' | 'select'; defaultValue: string; placeholder: string; optionsText: string }
interface SkillItem {
  id: number; key: string; name: string; shortName: string; badge: string; outputType: string; tone: string;
  description: string; taskLabel: string; taskPlaceholder: string; defaultInstruction: string;
  fields: { key: string; label: string; type: 'text' | 'select'; defaultValue?: string; placeholder?: string; options?: { value: string; label: string }[] }[];
  content?: string; builtin: boolean; enabled: boolean; sortOrder: number; updatedAt: string;
}
interface SkillForm {
  key: string; name: string; shortName: string; badge: string; outputType: string; tone: string; description: string;
  taskLabel: string; taskPlaceholder: string; defaultInstruction: string; enabled: boolean; content: string; fields: SkillFieldRow[];
}
const OUTPUT_OPTIONS = [
  { value: 'image', label: '图像提示词', sublabel: '结果显示「用于图片生成」按钮' },
  { value: 'costume', label: '服装方案 + 提示词', sublabel: '可一键送入图片生成' },
  { value: 'storyboard', label: '视频分镜提示词', sublabel: '长文本分镜，输出后去视频台' },
  { value: 'text', label: '通用文本', sublabel: '只复制全文，不进入图片生成' }
];
const TONE_OPTIONS = [{ value: 'cobalt', label: '钴蓝' }, { value: 'rose', label: '玫红' }, { value: 'violet', label: '紫罗兰' }, { value: 'green', label: '松绿' }, { value: 'amber', label: '琥珀' }];
const ICONS: Record<string, any> = { asset_designer: Layers3, costume_designer: Shirt, flova_emotion_director: Clapperboard };
const EMPTY: SkillForm = {
  key: '', name: '', shortName: '', badge: '自定义技能', outputType: 'image', tone: 'cobalt', description: '',
  taskLabel: '本次任务', taskPlaceholder: '', defaultInstruction: '', enabled: true, content: '',
  fields: [{ key: 'note', label: '补充要求', type: 'text', defaultValue: '', placeholder: '可选，补充说明这次要处理的对象或范围', optionsText: '' }]
};

function normalizeForm(s: SkillItem): SkillForm {
  return {
    key: s.key, name: s.name, shortName: s.shortName, badge: s.badge, outputType: s.outputType, tone: s.tone,
    description: s.description, taskLabel: s.taskLabel, taskPlaceholder: s.taskPlaceholder, defaultInstruction: s.defaultInstruction,
    enabled: s.enabled, content: s.content || '',
    fields: (s.fields || []).map((f) => ({ key: f.key, label: f.label, type: f.type || 'text', defaultValue: f.defaultValue || '', placeholder: f.placeholder || '', optionsText: (f.options || []).map((o) => `${o.value} | ${o.label}`).join('\n') }))
  };
}

function parseFieldRows(rows: SkillFieldRow[]) {
  return rows.filter((r) => r.label.trim()).map((r, i) => {
    const type = r.type === 'select' ? 'select' : 'text';
    let options: any[] = [];
    if (type === 'select') {
      options = r.optionsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const [v, ...rest] = line.split('|');
        return { value: v.trim(), label: rest.join('|').trim() || v.trim() };
      }).filter((o) => o.value);
      if (!options.length) options = [{ value: 'auto', label: '自动' }];
    }
    return { key: r.key.trim() || `field_${i + 1}`, label: r.label.trim(), type, defaultValue: r.defaultValue || '', placeholder: r.placeholder || '', options };
  });
}

export default function AdminSkills() {
  const { notify } = useApp();
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<SkillItem | null>(null);
  const [form, setForm] = useState<SkillForm>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState<number | null>(null);
  const savingRef = useRef(false);
  const toggleRef = useRef(false);

  async function load() {
    try { const res = await api<{ skills: SkillItem[] }>('/admin/skills'); setSkills(res.skills); }
    catch (e: any) { notify(e.message, 'error'); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);
  function openCreate() { setEditing(null); setForm({ ...EMPTY, fields: EMPTY.fields.map((f) => ({ ...f })) }); setOpen(true); }
  function openEdit(s: SkillItem) { setEditing(s); setForm(normalizeForm(s)); setOpen(true); }
  const set = (p: Partial<SkillForm>) => setForm((f) => ({ ...f, ...p }));
  function updateField(i: number, p: Partial<SkillFieldRow>) { setForm((f) => ({ ...f, fields: f.fields.map((row, idx) => idx === i ? { ...row, ...p } : row) })); }
  function addField() { setForm((f) => ({ ...f, fields: [...f.fields, { key: `field_${f.fields.length + 1}`, label: '', type: 'text', defaultValue: '', placeholder: '', optionsText: '' }] })); }

  async function save() {
    if (savingRef.current) return;
    if (!editing && !/^[a-z][a-z0-9_]{1,39}$/.test(form.key.trim())) { notify('技能标识需为 2–40 位小写字母、数字或下划线，并以字母开头', 'error'); return; }
    if (!form.name.trim()) { notify('请填写技能名称', 'error'); return; }
    if (form.content.trim().length < 20) { notify('请填写完整的技能规范内容（至少 20 个字符）', 'error'); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      const payload: any = { ...form, key: form.key.trim(), fields: parseFieldRows(form.fields) };
      if (editing) await patch(`/admin/skills/${editing.id}`, payload); else await post('/admin/skills', payload);
      notify(editing ? '技能已保存，新的生成会立即使用新规范' : '自定义技能已添加，可在短剧项目的剧本工坊中使用');
      setOpen(false); await load();
    } catch (e: any) { notify(e.message, 'error'); }
    finally { savingRef.current = false; setSaving(false); }
  }
  async function toggle(s: SkillItem, enabled: boolean) {
    if (toggleRef.current) return;
    toggleRef.current = true;
    setToggling(s.id);
    try { await patch(`/admin/skills/${s.id}`, { enabled }); notify(`技能「${s.name}」已${enabled ? '启用' : '停用'}`); await load(); }
    catch (e: any) { notify(e.message, 'error'); }
    finally { toggleRef.current = false; setToggling(null); }
  }
  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<SkillItem>({
    path: (s) => `/admin/skills/${s.id}`,
    successMessage: () => '自定义技能已删除',
    onDeleted: async () => { await load(); }
  });
  function duplicate(s: SkillItem) {
    setEditing(null);
    const f = normalizeForm(s);
    setForm({ ...f, key: `${s.key}_copy`.slice(0, 38), name: `${s.name} 副本`.slice(0, 50), badge: '自定义技能' });
    setOpen(true);
  }

  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>正在加载技能库…</span></div>;
  return (
    <div className="admin-page">
      <div className="admin-action-row">
        <div className="admin-info-strip llm"><WandSparkles size={17}/><div><strong>管理员可添加、修改与停用技能</strong><span>内置的资产设计师、服装设计师与 Flova 情绪分镜导演可自由修改规范内容与输入项；新增的自定义技能会立即出现在剧本工坊的技能列表里。</span></div></div>
        <button type="button" className="btn btn-primary" onClick={openCreate}><Plus size={16}/>新增技能</button>
      </div>
      <div className="skill-admin-grid">
        {skills.map((s) => {
          const Icon = ICONS[s.key] || Sparkles;
          return (
            <article key={s.id} className={`skill-admin-card ${!s.enabled ? 'is-disabled' : ''}`}>
              <div className="skill-admin-head">
                <span className={`skill-admin-icon tone-${s.tone}`}><Icon size={21}/></span>
                <div className="skill-admin-title">
                  <div><h3>{s.name}</h3>{s.builtin ? <span className="skill-origin builtin">内置</span> : <span className="skill-origin custom">自定义</span>}{!s.enabled && <span className="disabled-chip">已停用</span>}</div>
                  <code>{s.key}</code>
                </div>
                <Switch checked={s.enabled} onChange={(v) => toggle(s, v)} disabled={toggling === s.id} label="启用技能"/>
              </div>
              <p className="skill-admin-desc">{s.description || '暂无说明'}</p>
              <div className="skill-admin-meta">
                <span>{s.badge || '未设置标签'}</span><i/><span>{OUTPUT_OPTIONS.find((o) => o.value === s.outputType)?.label || s.outputType}</span><i/><span>{(s.content || '').length.toLocaleString()} 字符</span><i/><span>{(s.fields || []).length} 个输入项</span>
              </div>
              <div className="skill-admin-preview">{(s.content || '').replace(/\s+/g, ' ').slice(0, 140)}…</div>
              <div className="skill-admin-foot"><span>更新于 {timeAgo(s.updatedAt)}</span><div><button type="button" className="icon-btn soft" title="复制为自定义技能" aria-label={`复制技能 ${s.name}`} onClick={() => duplicate(s)}><Copy size={14}/></button><button type="button" className="btn btn-soft btn-sm" onClick={() => openEdit(s)}><Pencil size={14}/>编辑技能</button>{isAdmin && !s.builtin && <button type="button" className="icon-btn soft danger-hover" title="删除自定义技能（仅管理员）" aria-label={`删除技能 ${s.name}`} onClick={() => requestDelete(s)}><Trash2 size={14}/></button>}</div></div>
            </article>
          );
        })}
      </div>
      <Modal open={open} onClose={saving ? () => {} : () => setOpen(false)} size="xl" title={editing ? `编辑技能 · ${editing.name}` : '新增自定义技能'} subtitle="技能规范（System Prompt）会完整发送给大语言模型；修改后新任务立即生效，历史生成记录不受影响。"
        footer={<><span className="modal-foot-note"><AlertCircle size={13}/>仅管理员可添加、修改与停用技能</span><button type="button" className="btn btn-secondary" onClick={() => setOpen(false)} disabled={saving}>取消</button><button type="button" className="btn btn-primary" onClick={save} disabled={saving}>{saving ? <Spinner size={15}/> : <Save size={15}/>}保存技能</button></>}>
        <div className="skill-form">
          <div className="form-grid-3">
            <Field label="技能标识 Key" required={!editing} hint={editing ? '标识创建后不可修改，用于历史任务关联' : '小写字母、数字、下划线，如 my_poster_skill'}>
              <input className="input mono-input" value={form.key} disabled={Boolean(editing)} onChange={(e) => set({ key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} placeholder="my_custom_skill"/>
            </Field>
            <Field label="技能名称" required><input className="input" value={form.name} maxLength={50} onChange={(e) => set({ name: e.target.value })} placeholder="例如：爆款封面标题设计师"/></Field>
            <Field label="短名称" hint="用于技能卡片、记录列表的缩写"><input className="input" value={form.shortName} maxLength={16} onChange={(e) => set({ shortName: e.target.value })} placeholder="最多 16 个字符"/></Field>
          </div>
          <div className="form-grid-3">
            <Field label="卡片标签 Badge"><input className="input" value={form.badge} maxLength={30} onChange={(e) => set({ badge: e.target.value })} placeholder="图像提示词 / 分镜提示词"/></Field>
            <Field label="输出类型" hint={OUTPUT_OPTIONS.find((o) => o.value === form.outputType)?.sublabel}><SelectMenu value={form.outputType} onChange={(v) => set({ outputType: String(v) })} options={OUTPUT_OPTIONS.map((o) => ({ value: o.value, label: o.label, sublabel: o.sublabel }))}/></Field>
            <Field label="主题色"><SelectMenu value={form.tone} onChange={(v) => set({ tone: String(v) })} options={TONE_OPTIONS}/></Field>
          </div>
          <Field label="技能说明"><input className="input" value={form.description} maxLength={300} onChange={(e) => set({ description: e.target.value })} placeholder="在剧本工坊的技能卡片中展示，说明这个技能解决什么问题"/></Field>
          <div className="form-grid-2">
            <Field label="任务输入框标题"><input className="input" value={form.taskLabel} maxLength={40} onChange={(e) => set({ taskLabel: e.target.value })} placeholder="要设计的资产 / 本次任务"/></Field>
            <Field label="任务输入框占位提示"><input className="input" value={form.taskPlaceholder} maxLength={300} onChange={(e) => set({ taskPlaceholder: e.target.value })} placeholder="告诉用户这里应该填什么"/></Field>
          </div>
          <Field label="默认任务说明" hint="用户留空任务输入时，使用这段说明。"><textarea className="input textarea" rows={2} value={form.defaultInstruction} onChange={(e) => set({ defaultInstruction: e.target.value })} placeholder="请根据剧本完成……"/></Field>
          <div className="skill-fields-section">
            <div className="skill-fields-head"><div><strong>可选输入项</strong><span>会在剧本工坊的任务表单里显示，值会随任务一起交给大模型</span></div><button type="button" className="btn btn-soft btn-sm" onClick={addField}><Plus size={14}/>添加输入项</button></div>
            {form.fields.length === 0 && <div className="model-empty-note">没有额外输入项，剧本工坊只展示任务说明输入框。</div>}
            {form.fields.map((f, i) => (
              <div className="skill-field-row" key={i}>
                <div className="skill-field-top"><span className="model-editor-no">F{i + 1}</span><input className="input" value={f.label} onChange={(e) => updateField(i, { label: e.target.value })} placeholder="显示标题，例如：对象类型"/><SelectMenu value={f.type} onChange={(v) => updateField(i, { type: v as 'text' | 'select' })} options={[{ value: 'text', label: '文本输入' }, { value: 'select', label: '下拉选择' }]}/><button type="button" className="icon-btn soft danger-hover" onClick={() => setForm((prev) => ({ ...prev, fields: prev.fields.filter((_, idx) => idx !== i) }))}><Trash2 size={14}/></button></div>
                <div className="skill-field-bottom">
                  <input className="input mono-input" value={f.key} onChange={(e) => updateField(i, { key: e.target.value.replace(/[^a-zA-Z0-9_]/g, '_') })} placeholder="字段 key（英文）"/>
                  <input className="input" value={f.placeholder} onChange={(e) => updateField(i, { placeholder: e.target.value })} placeholder="占位提示（可选）"/>
                  {f.type === 'select' ? <textarea className="input textarea mono-input" rows={3} value={f.optionsText} onChange={(e) => updateField(i, { optionsText: e.target.value })} placeholder={'每行一个选项：value | 显示文字\nauto | 自动判断'} style={{ gridColumn: '1 / -1' }}/> : <input className="input" value={f.defaultValue} onChange={(e) => updateField(i, { defaultValue: e.target.value })} placeholder="默认值（可选）"/>}
                </div>
              </div>
            ))}
          </div>
          <Field label="技能规范内容（完整 System Prompt）" required hint="支持 40 万字符；可粘贴完整技能 Markdown。保存后会原样作为该技能的系统规范发送给大语言模型。">
            <textarea className="input textarea skill-content-editor" rows={14} value={form.content} onChange={(e) => set({ content: e.target.value })} placeholder="把完整技能规范粘贴到这里……"/>
            <span className="char-count skill-char-count">{form.content.length.toLocaleString()} 字符</span>
          </Field>
          <div className="inline-switch-card"><div><strong>启用该技能</strong><span>停用后创作者在剧本工坊看不到它，历史记录仍保留</span></div><Switch checked={form.enabled} onChange={(v) => set({ enabled: v })}/></div>
        </div>
      </Modal>
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除自定义技能" description={<>确定删除「{deleting?.name}」吗？历史生成记录会保留，但该技能将无法继续使用。</>} confirmText="确认删除" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
    </div>
  );
}
