import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AlertCircle, ArrowLeft, ArrowRight, BookOpenText, Check, CheckCircle2, ChevronRight, Clapperboard,
  Copy, FileText, ImagePlus, Info, Layers3, LoaderCircle, Plus, RefreshCw, RotateCcw, Save,
  Scissors, Shirt, Sparkles, Trash2, UploadCloud, WandSparkles, X
} from 'lucide-react';
import { api, del, post, put } from '../api';
import { useApp } from '../context';
import { usePolling } from '../hooks';
import { CoverArt } from '../components/CoverArt';
import { AssetThumb } from '../components/AssetThumb';
import { ConfirmDialog, EmptyState, SelectMenu, Spinner, StatusPill } from '../components/ui';
import type { GenerationLog, ProjectDetail, PromptTemplate } from '../types';
import { copyText, formatDateTime, formatFullDate, isActiveStatus, shortPrompt, timeAgo } from '../utils';
import { MODE_LABELS } from '../constants';

interface SkillFieldOption { value: string; label: string }
interface SkillField { key: string; label: string; type: 'select' | 'text'; defaultValue?: string; placeholder?: string; options?: SkillFieldOption[] }
interface SkillMeta {
  key: string; slug: string; name: string; shortName: string; badge: string; outputType: string; tone: string;
  description: string; taskLabel: string; taskPlaceholder: string; defaultInstruction: string; fields: SkillField[];
}
interface SkillRun {
  id: string; projectId: number; userId: number; userName?: string; skillKey: string; title: string; instruction: string;
  options: Record<string, any>; llmModel: string; llmChannelName?: string; status: string; stage: string; output: string;
  errorMessage: string; finishReason: string; promptTokens?: number | null; completionTokens?: number | null;
  elapsedMs?: number | null; logs: GenerationLog[]; createdAt: string; startedAt?: string | null; completedAt?: string | null;
  expiredAt?: string | null;
}

const SKILL_ICONS: Record<string, any> = { asset_designer: Layers3, costume_designer: Shirt, flova_emotion_director: Clapperboard };
const SKILL_TONES: Record<string, string> = { asset_designer: 'cobalt', costume_designer: 'rose', flova_emotion_director: 'violet' };
const SKILL_SHORT: Record<string, string> = { asset_designer: '资产设计师', costume_designer: '服装设计师', flova_emotion_director: '情绪分镜' };

function extractImagePrompt(output: string, skillKey: string): string {
  let text = String(output || '').trim();
  if (skillKey === 'asset_designer') {
    const m = text.match(/(?:完整绘图提示词|绘图提示词|提示词)[：:]\s*\n?([\s\S]+)/);
    if (m && m[1].trim()) text = m[1].trim();
    else text = text.replace(/^对象判断[：:].*\n?/m, '').trim();
  } else if (skillKey === 'costume_designer') {
    const m = text.match(/(?:参考提示词|绘图提示词|完整绘图提示词)[：:]\s*\n?([\s\S]+)/);
    if (m && m[1].trim()) text = m[1].trim();
  } else {
    const m = text.match(/(?:完整绘图提示词|绘图提示词|参考提示词|图片提示词|正向提示词)[：:]\s*\n?([\s\S]+)/);
    if (m && m[1].trim()) text = m[1].trim();
  }
  return text.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '').trim();
}

function OutputContent({ text }: { text: string }) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out: any[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (!buffer.length) return;
    const body = buffer.join('\n').trim();
    if (body) out.push(<p key={`p-${out.length}`} className="output-p">{body}</p>);
    buffer = [];
  };
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) { flush(); return; }
    if (/^#{1,3}\s+/.test(line)) {
      flush();
      out.push(<h3 key={`h-${i}`} className="output-h2">{line.replace(/^#{1,3}\s+/, '')}</h3>);
      return;
    }
    if (/^[【\[]/.test(line) && line.length < 60 && /[】\]]/.test(line)) {
      flush();
      out.push(<h4 key={`h4-${i}`} className="output-h3">{line}</h4>);
      return;
    }
    if (/^(镜头\s*\d+|对象判断|完整绘图提示词|参考提示词)[：:]?/.test(line) && line.length < 34) {
      flush();
      out.push(<h4 key={`h5-${i}`} className="output-h3 accent">{line}</h4>);
      return;
    }
    if (/^[-*]\s+/.test(line)) {
      flush();
      out.push(<p key={`li-${i}`} className="output-li">{line.replace(/^[-*]\s+/, '· ')}</p>);
      return;
    }
    buffer.push(raw);
  });
  flush();
  return <div className="output-content">{out}</div>;
}

export default function ScriptWorkbenchPage() {
  const { id } = useParams();
  const projectId = Number(id);
  const navigate = useNavigate();
  const { notify, user } = useApp();
  const isAdmin = user?.role === 'admin';
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [scriptText, setScriptText] = useState('');
  const [scriptFilename, setScriptFilename] = useState('');
  const [scriptUpdatedAt, setScriptUpdatedAt] = useState<string | null>(null);
  const [scriptDirty, setScriptDirty] = useState(false);
  const [savingScript, setSavingScript] = useState(false);
  const [uploadingScript, setUploadingScript] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [skills, setSkills] = useState<SkillMeta[]>([]);
  const [llmReady, setLlmReady] = useState(true);
  const [llmName, setLlmName] = useState('');
  const [llmModel, setLlmModel] = useState('');
  const [runs, setRuns] = useState<SkillRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(true);
  const [selectedSkill, setSelectedSkill] = useState('asset_designer');
  const [instruction, setInstruction] = useState('');
  const [options, setOptions] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [deleteRun, setDeleteRun] = useState<SkillRun | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const activeRunRef = useRef(false);

  const skill = skills.find((s) => s.key === selectedSkill) || null;
  const selectedRun = runs.find((r) => r.id === selectedRunId) || runs[0] || null;
  const anyActive = runs.some((r) => ['queued', 'processing'].includes(r.status));

  async function loadRuns(silent = false) {
    try {
      const res = await api<{ runs: SkillRun[] }>(`/projects/${projectId}/skill-runs`);
      setRuns(res.runs);
      if (activeRunRef.current && !res.runs.some((r) => ['queued', 'processing'].includes(r.status))) {
        activeRunRef.current = false;
      }
      if (res.runs.some((r) => ['queued', 'processing'].includes(r.status))) activeRunRef.current = true;
      setSelectedRunId((prev) => prev || res.runs[0]?.id || null);
    } catch (e: any) { if (!silent) notify(e.message, 'error'); }
    finally { setRunsLoading(false); }
  }

  useEffect(() => {
    let alive = true;
    Promise.all([
      api<ProjectDetail>(`/projects/${projectId}`),
      api<{ skills: SkillMeta[]; llmReady: boolean; llmName: string; llmModel: string }>('/skills'),
      api<{ runs: SkillRun[] }>(`/projects/${projectId}/skill-runs`)
    ]).then(([d, sk, rr]) => {
      if (!alive) return;
      setDetail(d);
      setScriptText(d.project.scriptText || '');
      setScriptFilename(d.project.scriptFilename || '');
      setScriptUpdatedAt((d.project as any).scriptUpdatedAt || null);
      setSkills(sk.skills); setLlmReady(sk.llmReady); setLlmName(sk.llmName); setLlmModel(sk.llmModel);
      setRuns(rr.runs); setSelectedRunId(rr.runs[0]?.id || null);
      if (rr.runs.some((r) => ['queued', 'processing'].includes(r.status))) activeRunRef.current = true;
    }).catch((e) => {
      if (!alive) return;
      if (e.status === 404) setNotFound(true); else notify(e.message, 'error');
    }).finally(() => { if (alive) { setLoading(false); setRunsLoading(false); } });
    return () => { alive = false; };
  }, [projectId]);

  usePolling(() => loadRuns(true), anyActive ? 2200 : null, [projectId]);

  // reset options when skill changes
  useEffect(() => {
    const s = skills.find((x) => x.key === selectedSkill);
    if (!s) return;
    const defaults: Record<string, string> = {};
    for (const f of s.fields) defaults[f.key] = f.defaultValue || '';
    setOptions(defaults);
    setInstruction('');
  }, [selectedSkill, skills.length]);

  const validRunForSelect = selectedRun || (runs.length ? runs[0] : null);

  async function saveScript() {
    if (savingScript) return;
    setSavingScript(true);
    try {
      const res = await put<{ scriptText: string; scriptUpdatedAt: string }>(`/projects/${projectId}/script`, { scriptText, scriptFilename });
      setScriptText(res.scriptText); setScriptUpdatedAt(res.scriptUpdatedAt); setScriptDirty(false);
      notify('剧本已保存');
    } catch (e: any) { notify(e.message, 'error'); }
    finally { setSavingScript(false); }
  }
  async function uploadScript(file: File | null | undefined) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { notify('剧本文件不能超过 8MB', 'error'); return; }
    setUploadingScript(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await api<{ scriptText: string; scriptFilename: string; scriptUpdatedAt: string }>(`/projects/${projectId}/script/upload`, { method: 'POST', body: fd });
      setScriptText(res.scriptText); setScriptFilename(res.scriptFilename); setScriptUpdatedAt(res.scriptUpdatedAt); setScriptDirty(false);
      notify(`已读取「${res.scriptFilename}」，共 ${res.scriptText.length.toLocaleString()} 字符`);
    } catch (e: any) { notify(e.message, 'error'); }
    finally { setUploadingScript(false); }
  }

  async function runSkill() {
    if (submitting || !skill) return;
    if (!llmReady) { notify('管理员尚未配置可用的大语言 API，暂不能生成', 'error'); return; }
    if (!scriptText.trim() && instruction.trim().length < 2) { notify('请先上传或填写剧本，或至少写下本次任务说明', 'error'); return; }
    if (scriptDirty) await saveScript();
    setSubmitting(true);
    try {
      const res = await post<{ run: SkillRun }>(`/projects/${projectId}/skill-runs`, { skillKey: skill.key, instruction, options });
      setRuns((prev) => [res.run, ...prev]);
      setSelectedRunId(res.run.id);
      activeRunRef.current = true;
      notify(`「${skill.name}」已开始运行，生成完成后会保留在右侧记录中`);
    } catch (e: any) { notify(e.message, 'error'); }
    finally { setSubmitting(false); }
  }
  async function cancelRun(run: SkillRun) {
    try {
      const res = await post<{ message: string }>(`/skill-runs/${run.id}/cancel`);
      notify(res.message || '任务已取消', 'info');
      loadRuns(true);
    } catch (e: any) { notify(e.message, 'error'); }
  }
  async function retryRun(run: SkillRun) {
    try {
      const res = await post<{ run: SkillRun }>(`/skill-runs/${run.id}/retry`);
      setRuns((prev) => [res.run, ...prev]); setSelectedRunId(res.run.id); activeRunRef.current = true;
      notify('已重新提交技能任务');
    } catch (e: any) { notify(e.message, 'error'); }
  }
  async function confirmDeleteRun() {
    if (!deleteRun) return;
    setDeleteBusy(true);
    try {
      await del(`/skill-runs/${deleteRun.id}`);
      notify('已删除这条生成记录');
      if (selectedRunId === deleteRun.id) setSelectedRunId(null);
      setDeleteRun(null);
      loadRuns(true);
    } catch (e: any) { notify(e.message, 'error'); }
    finally { setDeleteBusy(false); }
  }

  function useInImage(run: SkillRun) {
    const meta = skills.find((s) => s.key === run.skillKey);
    if (meta && ['storyboard', 'text'].includes(meta.outputType)) {
      navigate(`/studio/${projectId}`);
      return;
    }
    const prompt = extractImagePrompt(run.output, run.skillKey);
    if (!prompt) { notify('没有从输出中提取到可用提示词，请手动复制', 'error'); return; }
    try { sessionStorage.setItem('muguang_image_draft', JSON.stringify({ prompt, title: run.title, source: 'skill', at: Date.now() })); } catch {}
    navigate('/images', { state: { draftPrompt: prompt, draftTitle: run.title, fromSkill: true } });
  }

  async function copyAll(text: string, label = '内容') {
    await copyText(text);
    notify(`${label}已复制到剪贴板`);
  }

  const categories = useMemo(() => Array.from(new Set(runs.map((r) => r.skillKey))), [runs]);
  if (loading) return <div className="page-loading"><Spinner size={24}/><span>正在打开剧本工坊…</span></div>;
  if (notFound || !detail) return <div className="page-container"><div className="panel"><EmptyState icon={<FileText size={26}/>} title="项目不存在或已被删除" action={<Link to="/projects" className="btn btn-primary">返回项目列表</Link>}/></div></div>;

  const project = detail.project;
  const selectedSkillMeta = validRunForSelect ? skills.find((s) => s.key === validRunForSelect.skillKey) : null;
  const selectedCanImage = !selectedSkillMeta || ['image', 'costume'].includes(selectedSkillMeta.outputType);
  return (
    <div className="page-container script-page">
      <input ref={fileRef} type="file" hidden accept=".txt,.md,.markdown,.fountain,.docx,text/plain" onChange={(e) => { uploadScript(e.target.files?.[0]); e.target.value = ''; }}/>
      <div className="script-topbar">
        <div className="studio-breadcrumb">
          <Link to="/projects" className="icon-btn soft" aria-label="返回项目列表"><ArrowLeft size={16}/></Link>
          <Link to="/projects">短剧项目</Link><ChevronRight size={14}/><span className="current">{project.title}</span>
        </div>
        <div className="script-top-actions">
          <Link to={`/studio/${projectId}`} className="btn btn-primary"><Clapperboard size={16}/>进入视频创作台<ArrowRight size={15}/></Link>
          <Link to="/images" className="btn btn-secondary"><ImagePlus size={16}/>图片生成</Link>
        </div>
      </div>

      <div className="script-project-head">
        <div className="script-project-cover"><CoverArt project={project} className="force-portrait" showMeta={false}/></div>
        <div className="script-project-copy">
          <div className="eyebrow">剧本 · 提示词工坊</div>
          <h1>{project.title}</h1>
          <p>{project.synopsis || '还没有故事梗概，可以在项目设置中补充。'}</p>
          <div className="script-project-meta">
            <span>{project.genre}</span><i/><span>{project.style}</span><i/><span>{project.aspectRatio}</span>
            {scriptFilename && <><i/><span className="script-file-chip"><FileText size={12}/>{scriptFilename}</span></>}
          </div>
        </div>
        <div className="script-flow-hint">
          <span><b>1</b>上传剧本</span><i/><span><b>2</b>选择技能出提示词</span><i/><span><b>3</b>拿去生图 / 生视频</span>
        </div>
      </div>

      <div className="script-grid">
        {/* LEFT: script + history */}
        <div className="script-left-col">
          <section
            className={`panel script-card ${dragOver ? 'is-drag' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); uploadScript(e.dataTransfer.files?.[0]); }}
          >
            <div className="script-card-head">
              <div><span className="script-step">STEP 01</span><h2>项目剧本</h2><p>{scriptText ? `${scriptText.length.toLocaleString()} 字符 · ${scriptUpdatedAt ? '更新于 ' + timeAgo(scriptUpdatedAt) : '未保存'}` : '上传剧本文本，后续技能都以它为创作依据'}</p></div>
              <button type="button" className="btn btn-soft btn-sm" onClick={() => fileRef.current?.click()} disabled={uploadingScript}>{uploadingScript ? <Spinner size={14}/> : <UploadCloud size={15}/>}{scriptText ? '替换文件' : '上传剧本'}</button>
            </div>
            {!scriptText ? (
              <button type="button" className="script-dropzone" onClick={() => fileRef.current?.click()} disabled={uploadingScript}>
                <span className="script-drop-icon">{uploadingScript ? <Spinner size={24}/> : <BookOpenText size={26}/>}</span>
                <strong>{uploadingScript ? '正在读取剧本…' : '点击上传，或把剧本文件拖到这里'}</strong>
                <span>支持 TXT / MD / Fountain / DOCX，单文件最大 8MB</span>
                <em>也可以直接在下方粘贴或输入剧本</em>
              </button>
            ) : (
              <div className="script-file-line">
                <span className="script-file-icon"><FileText size={15}/></span>
                <div><strong>{scriptFilename || '未命名剧本'}</strong><small>{scriptUpdatedAt ? `最近保存 ${formatDateTime(scriptUpdatedAt)}` : '本地草稿'}</small></div>
                <button type="button" className="text-btn" onClick={() => fileRef.current?.click()}><UploadCloud size={13}/>替换</button>
              </div>
            )}
            <textarea
              className="script-textarea" rows={scriptText ? 15 : 7} value={scriptText}
              onChange={(e) => { setScriptText(e.target.value); setScriptDirty(true); }}
              placeholder={'在这里粘贴剧本正文……\n\n建议保留场次编号，例如：\n1-1 夜 外 老港口\n暴雨砸在潮湿的码头上……'}
            />
            <div className="script-edit-foot">
              <span>{scriptDirty ? <><i className="unsaved-dot"/>有未保存的修改</> : scriptText ? <><Check size={13}/>剧本已同步</> : '尚未添加剧本'}</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={saveScript} disabled={!scriptDirty || savingScript}>{savingScript ? <Spinner size={14}/> : <Save size={14}/>}保存剧本</button>
            </div>
            <p className="script-upload-tip"><Info size={13}/>剧本只保存在本机；运行技能时才会发送给管理员配置的大语言模型。</p>
          </section>

          <section className="panel script-history-card">
            <div className="script-history-head">
              <div><h3>提示词记录</h3><span>{runs.length ? `共 ${runs.length} 条 · 自动保存` : '生成后会保留在这里'}</span></div>
              <button type="button" className="icon-btn soft" title="刷新" onClick={() => loadRuns()}><RefreshCw size={14} className={runsLoading ? 'spin' : ''}/></button>
            </div>
            {runs.length === 0 ? (
              <div className="script-history-empty"><span><Sparkles size={20}/></span><p>还没有生成记录</p><small>上传剧本后，在中间选择技能并点击生成。</small></div>
            ) : (
              <div className="script-history-list">
                {runs.map((run) => {
                  const Icon = SKILL_ICONS[run.skillKey] || Sparkles;
                  const active = ['queued', 'processing'].includes(run.status);
                  return (
                    <div key={run.id} role="button" tabIndex={0} className={`script-history-item ${validRunForSelect?.id === run.id ? 'is-selected' : ''}`} onClick={() => setSelectedRunId(run.id)} onKeyDown={(e) => { if (e.key === 'Enter') setSelectedRunId(run.id); }}>
                      <span className={`run-skill-icon tone-${SKILL_TONES[run.skillKey] || 'cobalt'}`}><Icon size={15}/>{active && <i className="run-pulse"/>}</span>
                      <div className="script-history-text">
                        <strong>{run.title}</strong>
                        <span>{skills.find((s) => s.key === run.skillKey)?.shortName || SKILL_SHORT[run.skillKey] || run.skillKey} · {timeAgo(run.createdAt)}</span>
                      </div>
                      <div className="script-history-side">
                        {active ? <Spinner size={14}/> : run.status === 'succeeded' ? <CheckCircle2 size={15} className="ok"/> : <AlertCircle size={15} className="bad"/>}
                        {isAdmin && !active && <button type="button" title="删除记录（仅管理员）" onClick={(e) => { e.stopPropagation(); setDeleteRun(run); }}><Trash2 size={12}/></button>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* CENTER: skill + task */}
        <div className="script-center-col">
          <section className="panel script-skill-card">
            <div className="script-section-title"><span>STEP 02</span><h2>选择技能</h2><p>已启用 {skills.length} 个技能 · 管理员可在后台修改规范或新增技能</p></div>
            <div className="skill-pick-list">
              {skills.map((s) => {
                const Icon = SKILL_ICONS[s.key] || Sparkles;
                const selected = selectedSkill === s.key;
                return (
                  <button key={s.key} type="button" className={`skill-pick ${selected ? 'is-selected' : ''} tone-${SKILL_TONES[s.key] || 'cobalt'}`} onClick={() => setSelectedSkill(s.key)}>
                    <span className="skill-pick-icon"><Icon size={19}/></span>
                    <span className="skill-pick-text"><span className="skill-pick-title"><strong>{s.name}</strong><em>{s.badge}</em></span><small>{s.description}</small></span>
                    <span className="skill-pick-check">{selected ? <Check size={14}/> : null}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="panel script-task-card">
            <div className="script-section-title"><span>STEP 03</span><h2>填写本次任务</h2><p>技能会以项目剧本 + 下面的说明为输入</p></div>
            {!llmReady && (
              <div className="script-llm-warning"><AlertCircle size={17}/><div><strong>大语言 API 尚未就绪</strong><span>只有管理员账号可以在「管理后台 → 大语言 API」配置链接与密钥。请联系管理员完成配置。</span></div></div>
            )}
            {skill && (
              <>
                <div className="script-option-grid">
                  {skill.fields.map((field) => (
                    <div className="image-field" key={field.key}>
                      <span>{field.label}</span>
                      {field.type === 'select' ? (
                        <SelectMenu value={options[field.key] ?? field.defaultValue ?? ''} onChange={(v) => setOptions((prev) => ({ ...prev, [field.key]: v }))} options={(field.options || []).map((o) => ({ value: o.value, label: o.label }))}/>
                      ) : (
                        <input className="input" value={options[field.key] || ''} onChange={(e) => setOptions((prev) => ({ ...prev, [field.key]: e.target.value }))} placeholder={field.placeholder || ''}/>
                      )}
                    </div>
                  ))}
                </div>
                <div className="image-field script-instruction-field">
                  <span>{skill.taskLabel} <small>可选 · 留空则按技能默认任务执行</small></span>
                  <textarea className="prompt-textarea script-instruction" rows={5} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder={skill.taskPlaceholder}/>
                  <button type="button" className="text-btn" onClick={() => setInstruction(skill.defaultInstruction)}><WandSparkles size={13}/>填入推荐任务</button>
                </div>
                <div className="script-context-line">
                  <span><FileText size={13}/>{scriptText.trim() ? `已读取剧本 · ${scriptText.length.toLocaleString()} 字符` : '未上传剧本，将仅按任务说明生成'}</span>
                  <span><Sparkles size={13}/>{llmReady ? `${llmName}${llmModel ? ` · ${llmModel}` : ''}` : '等待管理员配置大语言 API'}</span>
                </div>
                <button type="button" className="btn btn-primary btn-lg script-run-btn" onClick={runSkill} disabled={submitting || !llmReady}>
                  {submitting ? <Spinner size={17}/> : <Sparkles size={17}/>}<span>{submitting ? '正在提交任务…' : `用「${skill.shortName}」生成提示词`}</span><ArrowRight size={16}/>
                </button>
                <p className="script-run-note"><Info size={13}/>输出长度取决于模型；情绪分镜较长时请耐心等待，离开页面任务仍会继续运行。</p>
              </>
            )}
          </section>
        </div>

        {/* RIGHT: output */}
        <div className="script-output-col">
          <section className="panel script-output-card">
            <div className="script-output-head">
              <div>
                <div className="eyebrow">OUTPUT</div>
                <h2>{validRunForSelect ? validRunForSelect.title : '生成的提示词'}</h2>
                {validRunForSelect && <p>{selectedSkillMeta?.shortName || SKILL_SHORT[validRunForSelect.skillKey] || validRunForSelect.skillKey} · {validRunForSelect.createdAt ? formatFullDate(validRunForSelect.createdAt) : ''}</p>}
              </div>
              {validRunForSelect && <StatusPill status={validRunForSelect.status} label={validRunForSelect.status === 'succeeded' ? '生成完成' : validRunForSelect.status === 'processing' ? '生成中' : validRunForSelect.status === 'queued' ? '排队中' : validRunForSelect.status === 'failed' ? '生成失败' : '已取消'}/>}
            </div>
            {!validRunForSelect ? (
              <div className="script-output-empty">
                <div className="output-empty-art"><span className="oe-page p1"/><span className="oe-page p2"/><span className="oe-page p3"/><Sparkles size={24}/></div>
                <h3>提示词会出现在这里</h3>
                <p>先在左侧上传剧本，再在中间选一个技能、写下任务，点击生成。<br/>资产与服装技能的结果可以一键送到「图片生成」。</p>
                <div className="output-empty-skills">
                  {skills.map((s) => { const Icon = SKILL_ICONS[s.key] || Sparkles; return <span key={s.key}><Icon size={14}/>{s.shortName}</span>; })}
                </div>
              </div>
            ) : validRunForSelect.status === 'succeeded' && (validRunForSelect.expiredAt || !validRunForSelect.output) ? (
              <div className="script-output-empty" role="status"><FileText size={28}/><h3>{validRunForSelect.expiredAt ? '提示词产物已过期' : '提示词产物暂不可用'}</h3><p>{validRunForSelect.expiredAt ? '生成内容已按保留策略清理，任务仍保留为成功记录。原任务说明与参数仍可查看。' : '任务已完成，当前没有可显示的生成内容。'}</p><button type="button" className="btn btn-secondary" onClick={() => copyAll(validRunForSelect.instruction, '任务说明')} disabled={!validRunForSelect.instruction}><Copy size={14}/>复制原任务说明</button></div>
            ) : ['queued', 'processing'].includes(validRunForSelect.status) ? (
              <div className="script-output-loading">
                <div className="llm-thinking-visual"><span/><span/><span/><i/><i/><i/></div>
                <ProgressInfo run={validRunForSelect}/>
                <h3>{validRunForSelect.stage || '大语言模型正在生成提示词'}</h3>
                <p>正在把技能规范、项目剧本与本次任务交给大语言模型。<br/>较长的分镜生成可能需要 1–3 分钟。</p>
                <div className="run-log-mini">
                  {(validRunForSelect.logs || []).slice(-4).map((log, i) => <div key={i}><span>{formatDateTime(log.at)}</span><p>{log.message}</p></div>)}
                </div>
                <button type="button" className="btn btn-secondary" onClick={() => cancelRun(validRunForSelect)}><X size={14}/>取消任务</button>
              </div>
            ) : validRunForSelect.status === 'failed' || validRunForSelect.status === 'canceled' ? (
              <div className="script-output-error">
                <span><AlertCircle size={28}/></span>
                <h3>{validRunForSelect.status === 'canceled' ? '这次生成已取消' : '生成没有成功'}</h3>
                <p>{validRunForSelect.status === 'canceled' ? '可以调整任务说明后重新生成。' : (validRunForSelect.errorMessage || '模型调用失败，请稍后重试。')}</p>
                <div><button type="button" className="btn btn-primary" onClick={() => retryRun(validRunForSelect)}><RotateCcw size={15}/>重试这个任务</button><button type="button" className="btn btn-secondary" onClick={() => copyAll(validRunForSelect.instruction, '任务说明')}><Copy size={15}/>复制任务说明</button></div>
              </div>
            ) : (
              <>
                <div className="script-output-toolbar">
                  <div className="output-meta-chips">
                    <span>{validRunForSelect.llmModel || llmModel || '内置模型'}</span>
                    {validRunForSelect.elapsedMs ? <span>耗时 {(validRunForSelect.elapsedMs / 1000).toFixed(1)}s</span> : null}
                    <span>{validRunForSelect.output.length.toLocaleString()} 字符</span>
                    {validRunForSelect.completionTokens ? <span>{validRunForSelect.completionTokens} tokens</span> : null}
                  </div>
                  <div className="output-actions">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => copyAll(validRunForSelect.output, '提示词')}><Copy size={14}/>复制全文</button>
                    {selectedCanImage ? (
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => useInImage(validRunForSelect)}><ImagePlus size={14}/>用于图片生成</button>
                    ) : (
                      <Link to={`/studio/${projectId}`} className="btn btn-primary btn-sm"><Clapperboard size={14}/>{selectedSkillMeta?.outputType === 'storyboard' ? '去视频创作台' : '去创作台'}</Link>
                    )}
                    <button type="button" className="icon-btn soft" title="重试" onClick={() => retryRun(validRunForSelect)}><RotateCcw size={14}/></button>
                    {isAdmin && <button type="button" className="icon-btn soft danger-hover" title="删除（仅管理员）" onClick={() => setDeleteRun(validRunForSelect)}><Trash2 size={14}/></button>}
                  </div>
                </div>
                {/length|max_output|max_tokens|incomplete/i.test(validRunForSelect.finishReason || '') && (
                  <div className="output-truncated-warning"><AlertCircle size={15}/><span>本次输出达到模型的长度上限，内容可能尚未完全结束。可以复制后继续补写，或让管理员调高「最大输出 Tokens」后重试。</span></div>
                )}
                <div className="script-output-body"><OutputContent text={validRunForSelect.output}/></div>
                <div className="script-output-foot">
                  <div><strong>原始任务说明</strong><span>{validRunForSelect.instruction}</span></div>
                  <details><summary>运行日志（{validRunForSelect.logs?.length || 0}）</summary><div>{validRunForSelect.logs?.map((log, i) => <p key={i}><span>{formatDateTime(log.at)}</span>{log.message}</p>)}</div></details>
                </div>
              </>
            )}
          </section>
        </div>
      </div>

      <ConfirmDialog open={Boolean(deleteRun)} title="删除提示词记录" description={<>确定删除「{deleteRun?.title}」吗？生成内容会被移除，且不可恢复。</>} confirmText="删除记录" loading={deleteBusy} onClose={() => setDeleteRun(null)} onConfirm={confirmDeleteRun}/>
    </div>
  );
}

function ProgressInfo({ run }: { run: SkillRun }) {
  return (
    <div className="run-progress-steps">
      <span className="done"><Check size={12}/>读取技能规范</span><i/><span className="active"><Spinner size={12}/>模型生成中</span><i/><span>保存提示词</span>
    </div>
  );
}
