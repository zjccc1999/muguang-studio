import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, BrainCircuit, Check, CheckCircle2, Eye, KeyRound, Plus, RefreshCw, Save, Search,
  Settings2, ShieldCheck, Star, Trash2, X, Zap
} from 'lucide-react';
import { api, patch, post } from '../../api';
import { useApp } from '../../context';
import { ConfirmDialog, Field, Modal, SelectMenu, Spinner, Switch } from '../../components/ui';
import { useAdminDelete } from '../../components/useAdminDelete';
import { timeAgo } from '../../utils';
import '../../styles/admin.css';

interface LlmModel { id: string; name: string }
interface FetchedLlmModel {
  id: string; name: string; description?: string; contextLength?: number | null; maxOutputTokens?: number | null;
  inputModalities?: string[]; ownedBy?: string; supportsReasoning?: boolean; supportsTools?: boolean; missingFromRemote?: boolean;
}
interface LlmChannel {
  id: number; name: string; protocol: string; baseUrl: string; hasApiKey: boolean; apiKeyHint: string;
  models: LlmModel[]; defaultModel: string; enabled: boolean; isDefault: boolean; temperature: number;
  maxTokens: number; reasoningEffort: string; timeoutSeconds: number; notes: string;
  lastTestAt?: string | null; lastTestOk?: boolean | null; lastTestMessage?: string; updatedAt: string;
}
interface LlmForm {
  name: string; protocol: string; baseUrl: string; apiKey: string; clearApiKey: boolean; modelsText: string;
  defaultModel: string; enabled: boolean; isDefault: boolean; temperature: number; maxTokens: number;
  reasoningEffort: string; timeoutSeconds: number; notes: string;
}
const PROTOCOLS: Record<string, { label: string; hint: string; placeholder: string }> = {
  openai_responses: { label: 'OpenAI Responses API', hint: 'POST {Base URL}/responses，适配当前 DeepSeek 对话渠道', placeholder: 'https://wk-manager.tocmcc.cn/v1' },
  openai: { label: 'OpenAI Chat Completions 兼容', hint: 'POST {Base URL}/chat/completions，适配绝大多数中转站', placeholder: 'https://api.openai.com/v1' },
  anthropic: { label: 'Anthropic Messages API', hint: 'POST {Base URL}/v1/messages，适配 Claude 系列模型', placeholder: 'https://api.anthropic.com' }
};
const EFFORT_LABELS: Record<string, string> = { off: '关闭推理', low: '低（推荐，速度更快）', medium: '中', high: '高（更慢更细）' };
const EMPTY_FORM: LlmForm = { name: '', protocol: 'openai', baseUrl: '', apiKey: '', clearApiKey: false, modelsText: '', defaultModel: '', enabled: true, isDefault: false, temperature: 0.7, maxTokens: 32000, reasoningEffort: 'low', timeoutSeconds: 600, notes: '' };

function formatTokenCount(n?: number | null) {
  if (!n) return '';
  if (n >= 1000000) return `${Number((n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1))}M`;
  if (n >= 1000) return `${Number((n / 1000).toFixed(n % 1000 === 0 ? 0 : 1))}K`;
  return String(n);
}
function modalityLabel(mods: string[] = []) {
  const map: Record<string, string> = { text: '文本', image: '图片', audio: '音频', video: '视频', file: '文件' };
  return mods.map((m) => map[m] || m).join(' · ');
}

function parseModels(text: string): LlmModel[] {
  const out: LlmModel[] = [];
  const seen = new Set<string>();
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [id, ...rest] = trimmed.split('|');
    const modelId = id.trim();
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    out.push({ id: modelId, name: rest.join('|').trim() || modelId });
  }
  return out;
}

export default function AdminLlmChannels() {
  const { notify } = useApp();
  const [channels, setChannels] = useState<LlmChannel[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<LlmChannel | null>(null);
  const [form, setForm] = useState<LlmForm>(EMPTY_FORM);
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testBusy, setTestBusy] = useState<number | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<FetchedLlmModel[]>([]);
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>([]);
  const [modelSearch, setModelSearch] = useState('');
  const [modelFetchError, setModelFetchError] = useState('');
  const [modelFetchEndpoint, setModelFetchEndpoint] = useState('');
  const savingRef = useRef(false);
  const fetchRef = useRef(false);
  const testRef = useRef<number | null>(null);
  const actionRef = useRef(false);
  const parsedModels = useMemo(() => parseModels(form.modelsText), [form.modelsText]);
  const filteredFetchedModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return fetchedModels;
    return fetchedModels.filter((m) => `${m.id} ${m.name} ${m.description || ''} ${m.ownedBy || ''}`.toLowerCase().includes(q));
  }, [fetchedModels, modelSearch]);
  const allVisibleSelected = filteredFetchedModels.length > 0 && filteredFetchedModels.every((m) => selectedModelIds.includes(m.id));

  async function load() {
    try { const res = await api<{ channels: LlmChannel[] }>('/admin/llm-channels'); setChannels(res.channels); }
    catch (e: any) { notify(e.message, 'error'); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (parsedModels.length && !parsedModels.some((m) => m.id === form.defaultModel)) {
      setForm((f) => ({ ...f, defaultModel: parsedModels[0].id }));
    }
  }, [form.modelsText]);

  function openCreate() {
    setEditing(null); setForm(EMPTY_FORM); setShowKey(false); setOpen(true);
  }
  function openEdit(ch: LlmChannel) {
    setEditing(ch);
    setForm({
      name: ch.name, protocol: ch.protocol, baseUrl: ch.baseUrl, apiKey: '', clearApiKey: false,
      modelsText: (ch.models || []).map((m) => `${m.id} | ${m.name || m.id}`).join('\n'), defaultModel: ch.defaultModel,
      enabled: ch.enabled, isDefault: ch.isDefault, temperature: ch.temperature, maxTokens: ch.maxTokens,
      reasoningEffort: ch.reasoningEffort || 'low', timeoutSeconds: ch.timeoutSeconds, notes: ch.notes || ''
    });
    setShowKey(false); setOpen(true);
  }
  async function save() {
    if (savingRef.current) return;
    const models = parsedModels;
    if (!form.name.trim()) { notify('请填写渠道名称', 'error'); return; }
    if (!/^https?:\/\//i.test(form.baseUrl.trim())) { notify('Base URL 需以 http:// 或 https:// 开头', 'error'); return; }
    if (!models.length) { notify('请至少填写一行模型：模型 ID | 显示名称', 'error'); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      const payload: any = { ...form, models, defaultModel: form.defaultModel || models[0].id };
      if (!payload.apiKey) delete payload.apiKey;
      await (editing ? patch(`/admin/llm-channels/${editing.id}`, payload) : post('/admin/llm-channels', payload));
      notify(editing ? '大语言渠道已保存' : '大语言渠道已新增');
      setOpen(false); await load();
    } catch (e: any) { notify(e.message, 'error'); }
    finally { savingRef.current = false; setSaving(false); }
  }
  async function test(ch: LlmChannel) {
    if (testRef.current !== null) return;
    testRef.current = ch.id;
    setTestBusy(ch.id);
    try {
      const res = await post<{ ok: boolean; message: string; channel: LlmChannel }>(`/admin/llm-channels/${ch.id}/test`);
      setChannels((list) => list.map((c) => c.id === ch.id ? res.channel : c));
      notify(res.message, res.ok ? 'success' : 'error');
    } catch (e: any) { notify(e.message, 'error'); }
    finally { testRef.current = null; setTestBusy(null); }
  }
  async function toggle(ch: LlmChannel, enabled: boolean) {
    if (actionRef.current) return;
    actionRef.current = true;
    try { await patch(`/admin/llm-channels/${ch.id}`, { enabled }); notify(`${ch.name} 已${enabled ? '启用' : '停用'}`); await load(); }
    catch (e: any) { notify(e.message, 'error'); }
    finally { actionRef.current = false; }
  }
  async function makeDefault(ch: LlmChannel) {
    if (actionRef.current) return;
    actionRef.current = true;
    try { await patch(`/admin/llm-channels/${ch.id}`, { isDefault: true }); notify(`「${ch.name}」已设为默认大语言渠道`); await load(); }
    catch (e: any) { notify(e.message, 'error'); }
    finally { actionRef.current = false; }
  }
  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<LlmChannel>({
    path: (ch) => `/admin/llm-channels/${ch.id}`,
    successMessage: () => '大语言渠道已删除',
    onDeleted: async () => { await load(); }
  });
  async function fetchAvailableModels() {
    if (fetchRef.current) return;
    if (!/^https?:\/\//i.test(form.baseUrl.trim())) { notify('请先填写合法的 Base URL（以 http:// 或 https:// 开头）', 'error'); return; }
    const keyAvailable = Boolean(form.apiKey.trim()) || Boolean(editing?.hasApiKey && !form.clearApiKey);
    if (!keyAvailable) { notify('请先填写 API Key，再获取可用模型', 'error'); return; }
    fetchRef.current = true;
    setFetchingModels(true); setModelFetchError('');
    try {
      const res = await post<{ models: FetchedLlmModel[]; endpoint: string; count: number }>('/admin/llm-channels/fetch-models', {
        channelId: editing?.id, name: form.name, protocol: form.protocol, baseUrl: form.baseUrl.trim(),
        apiKey: form.apiKey.trim() || undefined, clearApiKey: form.clearApiKey || undefined
      });
      const existing = parseModels(form.modelsText);
      const extras: FetchedLlmModel[] = existing.filter((e) => !res.models.some((m) => m.id === e.id)).map((e) => ({ id: e.id, name: e.name || e.id, missingFromRemote: true }));
      setFetchedModels([...res.models, ...extras]);
      setSelectedModelIds(existing.map((m) => m.id));
      setModelFetchEndpoint(res.endpoint || ''); setModelSearch(''); setModelPickerOpen(true);
      notify(`已获取 ${res.models.length} 个可用模型，请勾选需要的模型`, 'success');
    } catch (e: any) { setModelFetchError(e.message); notify(e.message, 'error'); }
    finally { fetchRef.current = false; setFetchingModels(false); }
  }
  function toggleModelId(id: string) {
    setSelectedModelIds((ids) => ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
  }
  function toggleAllVisible() {
    const visibleIds = filteredFetchedModels.map((m) => m.id);
    if (allVisibleSelected) setSelectedModelIds((ids) => ids.filter((id) => !visibleIds.includes(id)));
    else setSelectedModelIds((ids) => [...new Set([...ids, ...visibleIds])]);
  }
  function applySelectedModels() {
    if (!selectedModelIds.length) { notify('请至少勾选一个模型', 'error'); return; }
    const existingMap = new Map(parseModels(form.modelsText).map((m) => [m.id, m]));
    const picks: LlmModel[] = fetchedModels.filter((m) => selectedModelIds.includes(m.id)).map((m) => {
      const old = existingMap.get(m.id);
      const name = m.missingFromRemote ? (old?.name || m.name || m.id) : (m.name && m.name !== m.id ? m.name : (old?.name || m.name || m.id));
      return { id: m.id, name };
    });
    if (!picks.length) { notify('请至少勾选一个模型', 'error'); return; }
    setForm((f) => ({
      ...f,
      modelsText: picks.map((m) => `${m.id} | ${m.name}`).join('\n'),
      defaultModel: picks.some((m) => m.id === f.defaultModel) ? f.defaultModel : picks[0].id
    }));
    setModelPickerOpen(false);
    notify(`已勾选 ${picks.length} 个模型，已填入模型列表，点击「保存配置」后生效`, 'success');
  }
  const protocolOptions = Object.entries(PROTOCOLS).map(([value, p]) => ({ value, label: p.label, sublabel: p.hint }));
  const defaultModelOptions = parsedModels.map((m) => ({ value: m.id, label: m.name || m.id, sublabel: m.id }));

  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>正在加载大语言渠道…</span></div>;
  return (
    <div className="admin-page">
      <div className="admin-action-row">
        <div className="admin-info-strip llm"><ShieldCheck size={17}/><div><strong>仅管理员可添加与修改大语言 API</strong><span>短剧项目里的三个内置技能会调用这里的默认模型；普通创作者无需也不能配置链接与密钥。</span></div></div>
        <button type="button" className="btn btn-primary" onClick={openCreate}><Plus size={16}/>新增大语言 API</button>
      </div>
      <div className="llm-card-list">
        {channels.map((ch) => (
          <article key={ch.id} className={`llm-card ${ch.isDefault ? 'is-default' : ''} ${!ch.enabled ? 'is-disabled' : ''}`}>
            <div className="llm-card-main">
              <div className="llm-card-icon"><BrainCircuit size={23}/></div>
              <div className="llm-card-info">
                <div className="channel-name-line">
                  <h3>{ch.name}</h3>
                  {ch.isDefault && <span className="default-chip"><Star size={11} fill="currentColor"/>默认大语言渠道</span>}
                  <span className="provider-chip">{PROTOCOLS[ch.protocol]?.label || ch.protocol}</span>
                  {!ch.enabled && <span className="disabled-chip">已停用</span>}
                </div>
                <div className="channel-endpoint-line"><span className="mono">{ch.baseUrl}</span><i/><span className="key-line"><KeyRound size={12}/>{ch.hasApiKey ? `API Key ${ch.apiKeyHint}` : '未配置 API Key'}</span></div>
                <div className="channel-model-chips">
                  {ch.models.map((m) => <span key={m.id} className={`channel-model-chip llm ${m.id === ch.defaultModel ? 'is-default' : ''}`} title={m.id}>{m.name || m.id}{m.id === ch.defaultModel ? ' · 默认' : ''}</span>)}
                </div>
              </div>
              <div className="channel-enable-col"><Switch checked={ch.enabled} onChange={(v) => toggle(ch, v)} label="启用大语言渠道"/><span>{ch.enabled ? '已启用' : '已停用'}</span></div>
            </div>
            <div className="llm-card-specs">
              <span><b>默认模型</b>{ch.defaultModel}</span>
              <span><b>最大输出</b>{ch.maxTokens.toLocaleString()} tokens</span>
              <span><b>推理强度</b>{EFFORT_LABELS[ch.reasoningEffort] || ch.reasoningEffort}</span>
              <span><b>温度</b>{ch.temperature}</span>
              <span><b>超时</b>{ch.timeoutSeconds} 秒</span>
            </div>
            <div className="channel-card-foot">
              <div className={`channel-test-line ${ch.lastTestOk === true ? 'ok' : ch.lastTestOk === false ? 'fail' : ''}`}>
                {ch.lastTestOk === true ? <CheckCircle2 size={14}/> : ch.lastTestOk === false ? <AlertCircle size={14}/> : <Zap size={14}/>}
                <span>{ch.lastTestMessage || '尚未测试连接'}</span>{ch.lastTestAt && <small>{timeAgo(ch.lastTestAt)}</small>}
              </div>
              <div className="channel-card-actions">
                {!ch.isDefault && ch.enabled && <button type="button" className="btn btn-ghost btn-sm" onClick={() => makeDefault(ch)}><Star size={14}/>设为默认</button>}
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => test(ch)} disabled={testBusy === ch.id}>{testBusy === ch.id ? <Spinner size={14}/> : <Zap size={14}/>}测试连接</button>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openEdit(ch)}><Settings2 size={14}/>编辑配置</button>
                {isAdmin && <button type="button" className="icon-btn soft danger-hover" onClick={() => requestDelete(ch)} title="删除渠道（仅管理员）" aria-label={`删除渠道 ${ch.name}`}><Trash2 size={15}/></button>}
              </div>
            </div>
            {ch.notes && <p className="llm-card-note">{ch.notes}</p>}
          </article>
        ))}
        {channels.length === 0 && <div className="panel"><div className="admin-empty"><BrainCircuit size={26}/><h3>还没有大语言 API</h3><p>新增一个 OpenAI Responses、Chat Completions 或 Anthropic 兼容渠道，短剧项目的技能才能生成提示词。</p><button type="button" className="btn btn-primary" onClick={openCreate}>新增大语言 API</button></div></div>}
      </div>

      <Modal open={open} onClose={saving ? () => {} : () => setOpen(false)} size="lg" title={editing ? `编辑大语言 API · ${editing.name}` : '新增大语言 API'} subtitle="仅管理员可配置；密钥加密保存在本机，页面不会回显完整 Key。"
        footer={<><span className="modal-foot-note"><ShieldCheck size={13}/>仅管理员接口可读写，创作者不可见</span><button type="button" className="btn btn-secondary" onClick={() => setOpen(false)} disabled={saving}>取消</button><button type="button" className="btn btn-primary" onClick={save} disabled={saving}>{saving ? <Spinner size={15}/> : <Save size={15}/>}保存配置</button></>}>
        <div className="llm-form">
          <div className="channel-basic-grid">
            <Field label="渠道名称" required><input className="input" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="例如：当前对话模型 · DeepSeek"/></Field>
            <Field label="接口协议" required hint={PROTOCOLS[form.protocol]?.hint}>
              <SelectMenu value={form.protocol} onChange={(v) => setForm((f) => ({ ...f, protocol: String(v) }))} options={protocolOptions}/>
            </Field>
            <Field label="Base URL" required hint="填写到 /v1 即可，系统会按协议自动拼接后续路径">
              <input className="input mono-input" value={form.baseUrl} onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))} placeholder={PROTOCOLS[form.protocol]?.placeholder}/>
            </Field>
            <Field label="API Key" required={!editing} hint={editing ? `当前已保存：${editing.apiKeyHint || '未配置'}；留空表示不修改` : '仅保存在本机服务端，加密存储'}>
              <div className="input-with-action"><input className="input mono-input" type={showKey ? 'text' : 'password'} autoComplete="off" value={form.apiKey} onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value, clearApiKey: false }))} placeholder={editing?.hasApiKey ? '留空保持当前 Key' : 'sk-...'}/><button type="button" className="input-tail-btn" onClick={() => setShowKey((v) => !v)} aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}><Eye size={16}/></button></div>
              {editing?.hasApiKey && <label className="clear-key-check"><input type="checkbox" checked={form.clearApiKey} onChange={(e) => setForm((f) => ({ ...f, clearApiKey: e.target.checked, apiKey: e.target.checked ? '' : f.apiKey }))}/>清除已保存的 API Key</label>}
            </Field>
          </div>
          <div className="llm-model-field">
            <Field label="可用模型" required hint={`已选 ${parsedModels.length} 个模型 · 每行一个，格式：模型 ID | 显示名称；可点击右上角从模型提供商自动获取并勾选`}
              action={<button type="button" className="btn btn-soft btn-sm fetch-models-btn" onClick={(e) => { e.preventDefault(); e.stopPropagation(); fetchAvailableModels(); }} disabled={fetchingModels}>{fetchingModels ? <Spinner size={13}/> : <RefreshCw size={13}/>}获取可用模型</button>}>
              <textarea className="input textarea mono-input" rows={4} value={form.modelsText} onChange={(e) => setForm((f) => ({ ...f, modelsText: e.target.value }))} placeholder={'deepseek-v4.1-flash | DeepSeek V4.1 Flash\nhy4flash-free | Hy4 Flash'}/>
            </Field>
            <Field label="默认模型" hint="内置技能任务默认调用这个模型">
              <SelectMenu value={form.defaultModel} onChange={(v) => setForm((f) => ({ ...f, defaultModel: String(v) }))} options={defaultModelOptions} placeholder="请先填写模型 ID" disabled={!defaultModelOptions.length}/>
            </Field>
          </div>
          <div className="channel-advanced-grid llm-advanced">
            <Field label="最大输出 Tokens" hint="分镜提示词较长，建议 24000–48000"><input className="input" type="number" min={256} max={128000} step={1000} value={form.maxTokens} onChange={(e) => setForm((f) => ({ ...f, maxTokens: Number(e.target.value) || 8000 }))}/></Field>
            <Field label="推理强度 / 思考深度" hint="Responses 协议生效；分镜建议 low 或 medium"><SelectMenu value={form.reasoningEffort} onChange={(v) => setForm((f) => ({ ...f, reasoningEffort: String(v) }))} options={Object.entries(EFFORT_LABELS).map(([value, label]) => ({ value, label }))}/></Field>
            <Field label="温度（0–2）" hint="Chat / Anthropic 生效，数值越低越稳定"><input className="input" type="number" min={0} max={2} step={0.1} value={form.temperature} onChange={(e) => setForm((f) => ({ ...f, temperature: Number(e.target.value) || 0 }))}/></Field>
            <Field label="超时时间（秒）"><input className="input" type="number" min={30} max={3600} value={form.timeoutSeconds} onChange={(e) => setForm((f) => ({ ...f, timeoutSeconds: Number(e.target.value) || 600 }))}/></Field>
          </div>
          <div className="channel-switch-row">
            <div className="inline-switch-card"><div><strong>启用该渠道</strong><span>停用后不再参与技能任务</span></div><Switch checked={form.enabled} onChange={(v) => setForm((f) => ({ ...f, enabled: v }))}/></div>
            <div className="inline-switch-card"><div><strong>设为默认大语言渠道</strong><span>三个内置技能默认使用它</span></div><Switch checked={form.isDefault} onChange={(v) => setForm((f) => ({ ...f, isDefault: v }))}/></div>
          </div>
          <Field label="备注（可选）"><textarea className="input textarea" rows={2} value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} placeholder="例如：首次初始化自动读取当前 DSH 对话模型配置"/></Field>
        </div>
      </Modal>
      <Modal open={modelPickerOpen} onClose={() => setModelPickerOpen(false)} size="md" title="选择模型" subtitle="以下是模型提供商的可用模型，勾选的模型即为模型列表。"
        footer={<><span className="modal-foot-note"><ShieldCheck size={13}/>已勾选 {selectedModelIds.length} / {fetchedModels.length} 个模型；应用后需点击「保存配置」</span><button type="button" className="btn btn-secondary" onClick={() => setModelPickerOpen(false)}>取消</button><button type="button" className="btn btn-secondary" onClick={fetchAvailableModels} disabled={fetchingModels}>{fetchingModels ? <Spinner size={14}/> : <RefreshCw size={14}/>}更新列表</button><button type="button" className="btn btn-primary" onClick={applySelectedModels}><Check size={15}/>应用选择</button></>}>
        <div className="model-picker-toolbar">
          <div className="search-box model-search"><Search size={15}/><input value={modelSearch} onChange={(e) => setModelSearch(e.target.value)} placeholder="搜索模型 ID、名称或说明" autoFocus/>{modelSearch && <button type="button" className="input-tail-btn" onClick={() => setModelSearch('')}><X size={13}/></button>}</div>
          <button type="button" className="text-btn model-select-all" onClick={toggleAllVisible} disabled={!filteredFetchedModels.length}>{allVisibleSelected ? '取消全选' : '全选'}</button>
        </div>
        {modelFetchEndpoint && <div className="model-picker-source">模型列表接口：<code>{modelFetchEndpoint}</code></div>}
        {modelFetchError && <div className="inline-tip warn"><AlertCircle size={13}/>{modelFetchError}</div>}
        <div className="model-picker-list">
          {filteredFetchedModels.length === 0 ? <div className="model-picker-empty">{fetchedModels.length ? '没有匹配的模型，换个关键词试试' : '没有获取到模型'}</div> : filteredFetchedModels.map((m) => {
            const selected = selectedModelIds.includes(m.id);
            const meta: string[] = [];
            if (m.contextLength) meta.push(`上下文 ${formatTokenCount(m.contextLength)}`);
            if (m.maxOutputTokens) meta.push(`最大输出 ${formatTokenCount(m.maxOutputTokens)}`);
            if (m.inputModalities?.length) meta.push(modalityLabel(m.inputModalities));
            if (m.ownedBy) meta.push(m.ownedBy);
            return (
              <label key={m.id} className={`model-pick-row ${selected ? 'is-selected' : ''}`}>
                <input type="checkbox" className="model-pick-input" checked={selected} onChange={() => toggleModelId(m.id)}/>
                <span className="model-pick-check">{selected && <Check size={13}/>}</span>
                <span className="model-pick-body">
                  <span className="model-pick-title"><strong>{m.name && m.name !== m.id ? m.name : m.id}</strong>{m.name && m.name !== m.id && <code>{m.id}</code>}{m.supportsReasoning && <em className="model-tag-chip">推理</em>}{m.supportsTools && <em className="model-tag-chip">工具</em>}{m.missingFromRemote && <em className="model-missing-chip">当前已选 · 接口未返回</em>}</span>
                  {(meta.length > 0 || m.description) && <span className="model-pick-meta">{meta.length > 0 && <span className="model-pick-specs">{meta.join(' · ')}</span>}{m.description && <span className="model-pick-desc">{m.description}</span>}</span>}
                </span>
              </label>
            );
          })}
        </div>
      </Modal>
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除大语言 API 渠道" description={<>确定删除「{deleting?.name}」吗？API Key 与模型配置会一并删除；若它是默认渠道，系统会自动切换到下一个启用的渠道。</>} confirmText="确认删除" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
    </div>
  );
}
