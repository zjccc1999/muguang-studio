import { memo, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AlertCircle, ArrowLeft, ArrowRight, BookOpenText, Check, CheckCircle2, ChevronRight, Clapperboard,
  Copy, FileText, ImagePlus, Info, Layers3, RefreshCw, RotateCcw, Save,
  Shirt, Sparkles, Trash2, UploadCloud, WandSparkles, X
} from 'lucide-react';
import { api, post, put } from '../api';
import { useApp } from '../context';
import { usePolling, useRequestSeq } from '../hooks';
import { CoverArt } from '../components/CoverArt';
import { ConfirmDialog, EmptyState, SelectMenu, Spinner, StatusPill } from '../components/ui';
import { useAdminDelete } from '../components/useAdminDelete';
import type { GenerationLog, ProjectDetail } from '../types';
import { formatDateTime, formatFullDate, mergeById, timeAgo } from '../utils';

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
const RUNS_PAGE = 40;
const SCRIPT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.fountain', '.docx']);
const SCRIPT_MAX_BYTES = 8 * 1024 * 1024;

function validateScriptFile(file: File): string | null {
  if (!file.size) return '剧本文件内容为空，请重新选择';
  if (file.size > SCRIPT_MAX_BYTES) return '剧本文件不能超过 8MB';
  const match = /\.([a-z0-9]+)$/i.exec(file.name || '');
  const ext = match ? `.${match[1].toLowerCase()}` : '';
  if (!SCRIPT_EXTENSIONS.has(ext)) return '仅支持 TXT / MD / Fountain / DOCX 剧本文件';
  return null;
}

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

const OutputContent = memo(function OutputContent({ text }: { text: string }) {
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
});

export default function ScriptWorkbenchPage() {
  const { id } = useParams();
  const projectId = Number(id);
  const invalidProject = !Number.isInteger(projectId) || projectId <= 0;
  const navigate = useNavigate();
  const { notify, copy } = useApp();
  const runsSeq = useRequestSeq();
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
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
  const [visibleRuns, setVisibleRuns] = useState(RUNS_PAGE);

  const savingRef = useRef(false);
  const uploadingRef = useRef(false);
  const submittingRef = useRef(false);
  const runActionRef = useRef(false);
  const aliveRef = useRef(true);
  const scriptTextRef = useRef(scriptText);
  const scriptFilenameRef = useRef(scriptFilename);
  scriptTextRef.current = scriptText;
  scriptFilenameRef.current = scriptFilename;
  useEffect(() => () => { aliveRef.current = false; }, []);

  const skill = skills.find((s) => s.key === selectedSkill) || null;
  const selectedRun = runs.find((r) => r.id === selectedRunId) || runs[0] || null;
  const anyActive = runs.some((r) => ['queued', 'processing'].includes(r.status));

  async function loadRuns(silent = false, signal?: AbortSignal) {
    const ticket = runsSeq.begin();
    if (!silent) setRunsLoading(true);
    try {
      const res = await api<{ runs: SkillRun[] }>(`/projects/${projectId}/skill-runs`, { signal });
      if (signal?.aborted || !runsSeq.isLatest(ticket)) return;
      const next = res.runs || [];
      setRuns((prev) => mergeById(prev, next));
      setSelectedRunId((prev) => (prev && next.some((r) => r.id === prev)) ? prev : (next[0]?.id ?? null));
    } catch (e: any) {
      if (!signal?.aborted && runsSeq.isLatest(ticket) && !silent) notify(e.message || '生成记录加载失败', 'error');
    } finally {
      if (!signal?.aborted && runsSeq.isLatest(ticket)) setRunsLoading(false);
    }
  }

  useEffect(() => {
    if (invalidProject) { setLoading(false); setRunsLoading(false); setNotFound(true); return; }
    const controller = new AbortController();
    setLoading(true); setRunsLoading(true); setNotFound(false); setLoadError('');
    setScriptDirty(false); setDetail(null); setRuns([]); setSelectedRunId(null);
    Promise.all([
      api<ProjectDetail>(`/projects/${projectId}`, { signal: controller.signal }),
      api<{ skills: SkillMeta[]; llmReady: boolean; llmName: string; llmModel: string }>('/skills', { signal: controller.signal }),
      api<{ runs: SkillRun[] }>(`/projects/${projectId}/skill-runs`, { signal: controller.signal })
    ]).then(([d, sk, rr]) => {
      if (controller.signal.aborted) return;
      const skillList = sk.skills || [];
      const runList = rr.runs || [];
      setDetail(d);
      setScriptText(d.project.scriptText || '');
      setScriptFilename(d.project.scriptFilename || '');
      setScriptUpdatedAt(d.project.scriptUpdatedAt || null);
      setSkills(skillList); setLlmReady(sk.llmReady); setLlmName(sk.llmName); setLlmModel(sk.llmModel);
      setRuns(runList); setSelectedRunId(runList[0]?.id || null);
      setSelectedSkill((prev) => skillList.some((s) => s.key === prev) ? prev : (skillList[0]?.key || prev));
    }).catch((e: any) => {
      if (controller.signal.aborted) return;
      if (e.status === 404) setNotFound(true); else setLoadError(e.message || '项目加载失败，请稍后重试');
    }).finally(() => {
      if (!controller.signal.aborted) { setLoading(false); setRunsLoading(false); }
    });
    return () => controller.abort();
  }, [projectId, invalidProject, reloadKey]);

  usePolling((signal) => loadRuns(true, signal), anyActive ? 2200 : null, [projectId]);

  // Reset this skill's option inputs from its defaults when the skill definition changes.
  useEffect(() => {
    if (!skill) return;
    const defaults: Record<string, string> = {};
    for (const f of skill.fields) defaults[f.key] = f.defaultValue || '';
    setOptions(defaults);
    setInstruction('');
  }, [selectedSkill, skill]);

  const validRunForSelect = selectedRun || (runs.length ? runs[0] : null);

  async function saveScript(): Promise<boolean> {
    if (savingRef.current) return false;
    const textAtSave = scriptText;
    const nameAtSave = scriptFilename;
    savingRef.current = true;
    setSavingScript(true);
    try {
      const res = await put<{ scriptText: string; scriptUpdatedAt: string }>(`/projects/${projectId}/script`, { scriptText: textAtSave, scriptFilename: nameAtSave });
      if (!aliveRef.current) return false;
      setScriptUpdatedAt(res.scriptUpdatedAt);
      if (scriptTextRef.current !== textAtSave || scriptFilenameRef.current !== nameAtSave) {
        notify('剧本已保存，但保存期间有新改动，请确认后再继续', 'info');
        return false;
      }
      setScriptText(res.scriptText ?? textAtSave);
      setScriptDirty(false);
      notify('剧本已保存');
      return true;
    } catch (e: any) {
      if (aliveRef.current) notify(e.message || '剧本保存失败，请重试', 'error');
      return false;
    } finally {
      savingRef.current = false;
      if (aliveRef.current) setSavingScript(false);
    }
  }
  async function uploadScript(file: File | null | undefined) {
    if (!file || uploadingRef.current) return;
    const invalid = validateScriptFile(file);
    if (invalid) { notify(invalid, 'error'); return; }
    uploadingRef.current = true;
    setUploadingScript(true);
    const textBeforeUpload = scriptTextRef.current;
    const nameBeforeUpload = scriptFilenameRef.current;
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await api<{ scriptText: string; scriptFilename: string; scriptUpdatedAt: string }>(`/projects/${projectId}/script/upload`, { method: 'POST', body: fd });
      if (!aliveRef.current) return;
      setScriptFilename(res.scriptFilename); setScriptUpdatedAt(res.scriptUpdatedAt);
      if (scriptTextRef.current !== textBeforeUpload || scriptFilenameRef.current !== nameBeforeUpload) {
        notify('剧本文件已读取，但读取期间有新改动，已保留当前内容，请确认后再保存', 'info');
        return;
      }
      setScriptText(res.scriptText); setScriptDirty(false);
      notify(`已读取「${res.scriptFilename}」，共 ${res.scriptText.length.toLocaleString()} 字符`);
    } catch (e: any) {
      if (aliveRef.current) notify(e.message || '剧本读取失败，请重试', 'error');
    } finally {
      uploadingRef.current = false;
      if (aliveRef.current) setUploadingScript(false);
    }
  }

  async function runSkill() {
    if (submittingRef.current || !skill) return;
    if (!llmReady) { notify('管理员尚未配置可用的大语言 API，暂不能生成', 'error'); return; }
    if (savingRef.current || uploadingRef.current) { notify('剧本正在保存或读取，请稍候再生成', 'info'); return; }
    if (!scriptText.trim() && instruction.trim().length < 2) { notify('请先上传或填写剧本，或至少写下本次任务说明', 'error'); return; }
    if (scriptDirty) {
      const saved = await saveScript();
      if (!saved || !aliveRef.current) return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const res = await post<{ run: SkillRun }>(`/projects/${projectId}/skill-runs`, { skillKey: skill.key, instruction, options });
      if (!aliveRef.current) return;
      runsSeq.begin();
      setRuns((prev) => [res.run, ...prev]);
      setSelectedRunId(res.run.id);
      notify(`「${skill.name}」已开始运行，生成完成后会保留在右侧记录中`);
    } catch (e: any) { if (aliveRef.current) notify(e.message, 'error'); }
    finally {
      submittingRef.current = false;
      if (aliveRef.current) setSubmitting(false);
    }
  }
  async function cancelRun(run: SkillRun) {
    if (runActionRef.current) return;
    runActionRef.current = true;
    try {
      const res = await post<{ message: string }>(`/skill-runs/${run.id}/cancel`);
      notify(res.message || '任务已取消', 'info');
      await loadRuns(true);
    } catch (e: any) { notify(e.message, 'error'); }
    finally { runActionRef.current = false; }
  }
  async function retryRun(run: SkillRun) {
    if (runActionRef.current) return;
    runActionRef.current = true;
    try {
      const res = await post<{ run: SkillRun }>(`/skill-runs/${run.id}/retry`);
      runsSeq.begin();
      setRuns((prev) => [res.run, ...prev]); setSelectedRunId(res.run.id);
      notify('已重新提交技能任务');
    } catch (e: any) { notify(e.message, 'error'); }
    finally { runActionRef.current = false; }
  }

  const { isAdmin, target: deleteRun, busy: deleteBusy, requestDelete: requestDeleteRun, cancelDelete: cancelDeleteRun, confirmDelete: confirmDeleteRun } = useAdminDelete<SkillRun>({
    path: (run) => `/skill-runs/${run.id}`,
    successMessage: () => '已删除这条生成记录',
    onDeleted: async (run) => {
      setSelectedRunId((prev) => prev === run.id ? null : prev);
      await loadRuns(true);
    }
  });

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

  function copyAll(text: string, label = '内容') {
    void copy(text, `${label}已复制到剪贴板`);
  }

  if (loading) return <div className="page-loading"><Spinner size={24}/><span>正在打开剧本工坊…</span></div>;
  if (invalidProject || notFound) return <div className="page-container"><div className="panel"><EmptyState icon={<FileText size={26}/>} title="项目不存在或已被删除" action={<Link to="/projects" className="btn btn-primary">返回项目列表</Link>}/></div></div>;
  if (loadError || !detail) return <div className="page-container"><div className="panel"><EmptyState icon={<AlertCircle size={26}/>} title="项目暂时打不开" description={loadError || '没有读取到项目内容。'} action={<><button type="button" className="btn btn-primary" onClick={() => setReloadKey((key) => key + 1)}><RefreshCw size={15}/>重试</button><Link to="/projects" className="btn btn-secondary">返回项目列表</Link></>}/></div></div>;

  const project = detail.project;
  const selectedSkillMeta = validRunForSelect ? skills.find((s) => s.key === validRunForSelect.skillKey) : null;
  const selectedCanImage = !selectedSkillMeta || ['image', 'costume'].includes(selectedSkillMeta.outputType);
  const visibleRunList = runs.slice(0, visibleRuns);
  return (
    <div className="page-container script-page">
      <input ref={fileRef} type="file" hidden accept=".txt,.md,.markdown,.fountain,.docx,text/plain" aria-label="选择剧本文件" onChange={(e) => { void uploadScript(e.target.files?.[0]); e.target.value = ''; }}/>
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
            onDrop={(e) => {
              e.preventDefault(); setDragOver(false);
              const files = e.dataTransfer.files;
              if (!files?.length) return;
              if (files.length > 1) notify('一次只能读取一个剧本文件，已选择第一个', 'info');
              void uploadScript(files[0]);
            }}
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
                <button type="button" className="text-btn" onClick={() => fileRef.current?.click()} disabled={uploadingScript}><UploadCloud size={13}/>替换</button>
              </div>
            )}
            <textarea
              className="script-textarea" rows={scriptText ? 15 : 7} value={scriptText} aria-label="项目剧本"
              onChange={(e) => { setScriptText(e.target.value); setScriptDirty(true); }}
              placeholder={'在这里粘贴剧本正文……\n\n建议保留场次编号，例如：\n1-1 夜 外 老港口\n暴雨砸在潮湿的码头上……'}
            />
            <div className="script-edit-foot">
              <span>{scriptDirty ? <><i className="unsaved-dot"/>有未保存的修改</> : scriptText ? <><Check size={13}/>剧本已同步</> : '尚未添加剧本'}</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => { void saveScript(); }} disabled={!scriptDirty || savingScript}>{savingScript ? <Spinner size={14}/> : <Save size={14}/>}保存剧本</button>
            </div>
            <p className="script-upload-tip"><Info size={13}/>剧本只保存在本机；运行技能时才会发送给管理员配置的大语言模型。</p>
          </section>

          <section className="panel script-history-card">
            <div className="script-history-head">
              <div><h3>提示词记录</h3><span>{runs.length ? `共 ${runs.length} 条 · 自动保存` : '生成后会保留在这里'}</span></div>
              <button type="button" className="icon-btn soft" title="刷新" aria-label="刷新提示词记录" onClick={() => { void loadRuns(); }}><RefreshCw size={14} className={runsLoading ? 'spin' : ''}/></button>
            </div>
            {runs.length === 0 ? (
              <div className="script-history-empty"><span><Sparkles size={20}/></span><p>还没有生成记录</p><small>上传剧本后，在中间选择技能并点击生成。</small></div>
            ) : (
              <div className="script-history-list">
                {visibleRunList.map((run) => {
                  const Icon = SKILL_ICONS[run.skillKey] || Sparkles;
                  const active = ['queued', 'processing'].includes(run.status);
                  return (
                    <div key={run.id} role="button" tabIndex={0} aria-current={validRunForSelect?.id === run.id ? 'true' : undefined} className={`script-history-item ${validRunForSelect?.id === run.id ? 'is-selected' : ''}`} onClick={() => setSelectedRunId(run.id)} onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedRunId(run.id); } }}>
                      <span className={`run-skill-icon tone-${SKILL_TONES[run.skillKey] || 'cobalt'}`}><Icon size={15}/>{active && <i className="run-pulse"/>}</span>
                      <div className="script-history-text">
                        <strong>{run.title}</strong>
                        <span>{skills.find((s) => s.key === run.skillKey)?.shortName || SKILL_SHORT[run.skillKey] || run.skillKey} · {timeAgo(run.createdAt)}</span>
                      </div>
                      <div className="script-history-side">
                        {active ? <Spinner size={14}/> : run.status === 'succeeded' ? <CheckCircle2 size={15} className="ok"/> : <AlertCircle size={15} className="bad"/>}
                        {isAdmin && !active && <button type="button" title="删除记录（仅管理员）" aria-label={`删除记录 ${run.title}`} onClick={(e) => { e.stopPropagation(); requestDeleteRun(run); }}><Trash2 size={12}/></button>}
                      </div>
                    </div>
                  );
                })}
                {runs.length > visibleRuns && (
                  <button type="button" className="text-btn script-history-more" onClick={() => setVisibleRuns((count) => count + RUNS_PAGE)}>显示更多记录（还有 {runs.length - visibleRuns} 条）</button>
                )}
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
                  <button key={s.key} type="button" aria-pressed={selected} className={`skill-pick ${selected ? 'is-selected' : ''} tone-${SKILL_TONES[s.key] || 'cobalt'}`} onClick={() => setSelectedSkill(s.key)}>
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
                        <SelectMenu value={options[field.key] ?? field.defaultValue ?? ''} ariaLabel={field.label} onChange={(v) => setOptions((prev) => ({ ...prev, [field.key]: v }))} options={(field.options || []).map((o) => ({ value: o.value, label: o.label }))}/>
                      ) : (
                        <input className="input" aria-label={field.label} value={options[field.key] || ''} onChange={(e) => setOptions((prev) => ({ ...prev, [field.key]: e.target.value }))} placeholder={field.placeholder || ''}/>
                      )}
                    </div>
                  ))}
                </div>
                <div className="image-field script-instruction-field">
                  <span>{skill.taskLabel} <small>可选 · 留空则按技能默认任务执行</small></span>
                  <textarea className="prompt-textarea script-instruction" rows={5} value={instruction} aria-label={`${skill.taskLabel}（可选）`} onChange={(e) => setInstruction(e.target.value)} placeholder={skill.taskPlaceholder}/>
                  <button type="button" className="text-btn" onClick={() => setInstruction(skill.defaultInstruction)}><WandSparkles size={13}/>填入推荐任务</button>
                </div>
                <div className="script-context-line">
                  <span><FileText size={13}/>{scriptText.trim() ? `已读取剧本 · ${scriptText.length.toLocaleString()} 字符` : '未上传剧本，将仅按任务说明生成'}</span>
                  <span><Sparkles size={13}/>{llmReady ? `${llmName}${llmModel ? ` · ${llmModel}` : ''}` : '等待管理员配置大语言 API'}</span>
                </div>
                <button type="button" className="btn btn-primary btn-lg script-run-btn" onClick={() => { void runSkill(); }} disabled={submitting || savingScript || uploadingScript || !llmReady}>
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
                <ProgressInfo/>
                <h3>{validRunForSelect.stage || '大语言模型正在生成提示词'}</h3>
                <p>正在把技能规范、项目剧本与本次任务交给大语言模型。<br/>较长的分镜生成可能需要 1–3 分钟。</p>
                <div className="run-log-mini">
                  {(validRunForSelect.logs || []).slice(-4).map((log, i) => <div key={i}><span>{formatDateTime(log.at)}</span><p>{log.message}</p></div>)}
                </div>
                <button type="button" className="btn btn-secondary" onClick={() => { void cancelRun(validRunForSelect); }}><X size={14}/>取消任务</button>
              </div>
            ) : validRunForSelect.status === 'failed' || validRunForSelect.status === 'canceled' ? (
              <div className="script-output-error">
                <span><AlertCircle size={28}/></span>
                <h3>{validRunForSelect.status === 'canceled' ? '这次生成已取消' : '生成没有成功'}</h3>
                <p>{validRunForSelect.status === 'canceled' ? '可以调整任务说明后重新生成。' : (validRunForSelect.errorMessage || '模型调用失败，请稍后重试。')}</p>
                <div><button type="button" className="btn btn-primary" onClick={() => { void retryRun(validRunForSelect); }}><RotateCcw size={15}/>重试这个任务</button><button type="button" className="btn btn-secondary" onClick={() => copyAll(validRunForSelect.instruction, '任务说明')} disabled={!validRunForSelect.instruction}><Copy size={15}/>复制任务说明</button></div>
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
                    <button type="button" className="icon-btn soft" title="重试" aria-label="重试" onClick={() => { void retryRun(validRunForSelect); }}><RotateCcw size={14}/></button>
                    {isAdmin && <button type="button" className="icon-btn soft danger-hover" title="删除（仅管理员）" aria-label="删除这条提示词记录" onClick={() => requestDeleteRun(validRunForSelect)}><Trash2 size={14}/></button>}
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

      {isAdmin && <ConfirmDialog open={Boolean(deleteRun)} title="删除提示词记录" description={<>确定删除「{deleteRun?.title}」吗？生成内容会被移除，且不可恢复。</>} confirmText="删除记录" loading={deleteBusy} onClose={cancelDeleteRun} onConfirm={confirmDeleteRun}/>}
    </div>
  );
}

function ProgressInfo() {
  return (
    <div className="run-progress-steps">
      <span className="done"><Check size={12}/>读取技能规范</span><i/><span className="active"><Spinner size={12}/>模型生成中</span><i/><span>保存提示词</span>
    </div>
  );
}
