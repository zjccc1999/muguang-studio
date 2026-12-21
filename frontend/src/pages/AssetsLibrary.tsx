import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft, ArrowRight, AudioLines, ChevronRight, Eye, Film, Folder, FolderOpen, FolderPlus,
  Image as ImageIcon, Images, Pencil, Play, Plus, Search, Trash2, UploadCloud, X
} from 'lucide-react';
import { api, patch } from '../api';
import { useApp } from '../context';
import { AssetThumb, Waveform } from '../components/AssetThumb';
import { emptyAssetFolder, indexAssetsByProject, type AssetFolderBucket } from '../components/assetFolders';
import { useAdminDelete } from '../components/useAdminDelete';
import { ConfirmDialog, EmptyState, Field, Modal, SelectMenu, Spinner } from '../components/ui';
import { CATEGORY_LABELS, THEME_MAP, TYPE_LABELS } from '../constants';
import type { Asset, Project } from '../types';
import { categoryLabel, formatBytes, formatDateTime, formatDuration, timeAgo } from '../utils';
import { useDebounced } from '../hooks';

const TYPE_TABS = [{ value: 'all', label: '全部类型' }, { value: 'image', label: '图片' }, { value: 'video', label: '视频' }, { value: 'audio', label: '音频' }];
const CATEGORY_TABS = [{ value: 'all', label: '全部' }, { value: 'character', label: '角色' }, { value: 'scene', label: '场景' }, { value: 'prop', label: '道具' }, { value: 'voice', label: '音色' }, { value: 'other', label: '其他' }];
const PAGE_SIZE = 48;
const MAX_ASSET_BYTES = 250 * 1024 * 1024;
const ASSET_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.mov', '.webm', '.mp3', '.wav', '.m4a', '.ogg', '.flac']);
const ASSET_ACCEPT = '.jpg,.jpeg,.png,.webp,.gif,.mp4,.mov,.webm,.mp3,.wav,.m4a,.ogg,.flac';
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);

function assetExtension(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name || '');
  return match ? `.${match[1].toLowerCase()}` : '';
}

function assetKindOf(file: File): 'image' | 'video' | 'audio' {
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  if (file.type.startsWith('image/')) return 'image';
  const ext = assetExtension(file.name);
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  return 'audio';
}

function validateAssetFile(file: File): string | null {
  if (!file.size) return '文件内容为空，请重新选择';
  if (file.size > MAX_ASSET_BYTES) return '文件不能超过 250MB';
  if (!ASSET_EXTENSIONS.has(assetExtension(file.name))) {
    return '仅支持 JPG / PNG / WebP / GIF 图片、MP4 / MOV / WebM 视频与 MP3 / WAV / M4A / OGG / FLAC 音频';
  }
  return null;
}

interface AssetForm { name: string; category: string; projectId: number; tags: string; description: string; }
const emptyForm: AssetForm = { name: '', category: 'other', projectId: 0, tags: '', description: '' };
const EMPTY_FOLDER = emptyAssetFolder();

function AssetModal({ open, editing, projects, defaultProjectId = 0, onClose, onSaved }: {
  open: boolean; editing: Asset | null; projects: Project[]; defaultProjectId?: number; onClose: () => void; onSaved: () => void;
}) {
  const { notify } = useApp();
  const [form, setForm] = useState<AssetForm>(emptyForm);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const savingRef = useRef(false);
  useEffect(() => {
    if (!open) return;
    if (editing) {
      setForm({ name: editing.name, category: editing.category, projectId: editing.projectId || 0, tags: (editing.tags || []).join('，'), description: editing.description || '' });
      setFile(null); setPreviewUrl('');
    } else {
      setForm({ ...emptyForm, projectId: defaultProjectId || 0 }); setFile(null); setPreviewUrl('');
    }
  }, [open, editing, defaultProjectId]);
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);
  function pickFile(f: File | null) {
    if (!f || savingRef.current) return;
    const invalid = validateAssetFile(f);
    if (invalid) { notify(invalid, 'error'); return; }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(f); setPreviewUrl(URL.createObjectURL(f));
    if (!form.name.trim() || !editing) {
      const base = f.name.replace(/\.[^.]+$/, '').slice(0, 70);
      const autoCat = /voice|音色|旁白|配音/i.test(f.name) ? 'voice' : form.category;
      setForm((prev) => ({ ...prev, name: base, category: autoCat }));
    }
  }
  function pickFiles(files: FileList | null | undefined) {
    if (!files?.length) return;
    if (files.length > 1) notify('一次只能上传一个素材文件，已选择第一个', 'info');
    pickFile(files[0]);
  }
  const set = (p: Partial<AssetForm>) => setForm((f) => ({ ...f, ...p }));
  const fileKind = file ? assetKindOf(file) : null;
  async function save() {
    if (savingRef.current) return;
    if (!form.name.trim()) { notify('请填写素材名称', 'error'); return; }
    if (!editing && !file) { notify('请选择要上传的文件', 'error'); return; }
    if (file) {
      const invalid = validateAssetFile(file);
      if (invalid) { notify(invalid, 'error'); return; }
    }
    savingRef.current = true;
    setSaving(true);
    try {
      if (editing) {
        await patch(`/assets/${editing.id}`, { name: form.name.trim(), category: form.category, projectId: form.projectId || null, tags: form.tags, description: form.description });
        notify('素材信息已更新');
      } else {
        const fd = new FormData();
        fd.append('file', file as File); fd.append('name', form.name.trim()); fd.append('category', form.category);
        if (form.projectId) fd.append('projectId', String(form.projectId));
        fd.append('tags', form.tags); fd.append('description', form.description);
        await api('/assets', { method: 'POST', body: fd });
        notify('素材已上传到对应项目文件夹');
      }
      onSaved(); onClose();
    } catch (e: any) { notify(e.message, 'error'); }
    finally { savingRef.current = false; setSaving(false); }
  }
  const projectOptions = [{ value: 0, label: '通用素材文件夹', sublabel: '不绑定具体项目，可在任意项目中使用' }, ...projects.map((p) => ({ value: p.id, label: p.title, sublabel: `项目文件夹 · ${p.genre} · ${p.aspectRatio}` }))];
  return (
    <Modal open={open} onClose={saving ? () => {} : onClose} size="lg" title={editing ? '编辑素材 / 移动到文件夹' : '上传参考素材'} subtitle={editing ? '修改素材信息，或通过「所属项目文件夹」把素材移动到另一个项目总文件夹。' : '支持 JPG / PNG / WebP 图片、MP4 / MOV 视频与 MP3 / WAV 音频，单个文件最大 250MB。'}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>取消</button><button type="button" className="btn btn-primary" onClick={save} disabled={saving}>{saving && <Spinner size={15}/>}{editing ? '保存修改' : '上传到资产库'}</button></>}>
      <div className="asset-modal-grid">
        {!editing && (
          <div className="asset-upload-col">
            <div className={`upload-dropzone ${dragOver ? 'is-drag' : ''} ${file ? 'has-file' : ''}`} onClick={() => { if (!saving) inputRef.current?.click(); }}
              onDragOver={(e) => { e.preventDefault(); if (!saving) setDragOver(true); }} onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); if (!saving) pickFiles(e.dataTransfer.files); }}>
              <input ref={inputRef} type="file" hidden accept={ASSET_ACCEPT} aria-label="选择素材文件" disabled={saving} onChange={(e) => { pickFiles(e.target.files); e.target.value = ''; }}/>
              {previewUrl ? (
                fileKind === 'image' ? <img src={previewUrl} alt="预览"/> : fileKind === 'video' ? <video src={previewUrl} controls muted/> :
                <div className="upload-audio-preview"><AudioLines size={34}/><Waveform active bars={24}/><audio src={previewUrl} controls onClick={(e) => e.stopPropagation()}/></div>
              ) : <div className="upload-empty"><span className="upload-icon"><UploadCloud size={25}/></span><strong>点击选择文件，或拖拽到这里</strong><span>图片、视频或音频素材</span></div>}
            </div>
            {file && <div className="upload-file-line"><span>{file.name}</span><small>{formatBytes(file.size)}</small><button type="button" className="text-btn" onClick={() => { setFile(null); if (previewUrl) URL.revokeObjectURL(previewUrl); setPreviewUrl(''); }}>重新选择</button></div>}
          </div>
        )}
        <div className="asset-form-col">
          <Field label="素材名称" required><input className="input" value={form.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} placeholder="例如：林晚 · 雨夜造型"/></Field>
          <div className="form-grid-2">
            <Field label="素材分类"><SelectMenu value={form.category} onChange={(v) => set({ category: String(v) })} options={CATEGORY_TABS.filter((c) => c.value !== 'all').map((c) => ({ value: c.value, label: c.label }))}/></Field>
            <Field label="所属项目文件夹" hint="素材会归入该项目的总文件夹；修改这里即可移动素材"><SelectMenu value={form.projectId} onChange={(v) => set({ projectId: Number(v) })} options={projectOptions}/></Field>
          </div>
          <Field label="标签" hint="用逗号分隔，帮助「自动匹配资产」识别素材，例如：女主，风衣，雨夜"><input className="input" value={form.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="女主，风衣，雨夜"/></Field>
          <Field label="素材说明"><textarea className="input textarea" rows={3} value={form.description} onChange={(e) => set({ description: e.target.value })} placeholder="这个素材的外观、气质或使用方式。"/></Field>
        </div>
      </div>
    </Modal>
  );
}

function FolderMosaic({ images, general, themeKey }: { images: Asset[]; general?: boolean; themeKey?: string }) {
  const theme = THEME_MAP[themeKey || 'midnight'] || THEME_MAP.midnight;
  if (general && images.length === 0) {
    return <div className="folder-mosaic folder-mosaic-general" style={{ background: 'linear-gradient(135deg,#1b2c55,#0b1226)' }}><AudioLines size={30}/><Images size={30}/><Folder size={38}/></div>;
  }
  if (images.length === 0) {
    return <div className="folder-mosaic folder-mosaic-empty" style={{ background: `linear-gradient(135deg, ${theme.a}, ${theme.b})` }}><FolderOpen size={40}/><span>等待上传素材</span></div>;
  }
  return (
    <div className={`folder-mosaic has-${Math.min(images.length, 4)}`}>
      {images.map((a, i) => <img key={a.id} src={a.thumbPath || a.filePath} alt={a.name} loading="lazy" decoding="async" fetchPriority="low" style={{ animationDelay: `${i * 40}ms` }}/>)}
      {images.length < 4 && <div className="folder-mosaic-pad" style={{ background: `linear-gradient(135deg, ${theme.a}, ${theme.b})` }}><Folder size={24}/></div>}
    </div>
  );
}

export function AssetsContent({ embedded = false }: { embedded?: boolean }) {
  const { notify } = useApp();
  const [searchParams, setSearchParams] = useSearchParams();
  const folderParam = searchParams.get('folder');
  const [assets, setAssets] = useState<Asset[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [folderSearch, setFolderSearch] = useState('');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounced(search, 260);
  const [typeFilter, setTypeFilter] = useState('all');
  const [category, setCategory] = useState('all');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Asset | null>(null);
  const [uploadFolderId, setUploadFolderId] = useState(0);
  const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [folderVisible, setFolderVisible] = useState(PAGE_SIZE);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const loadController = useRef<AbortController | null>(null);

  async function load() {
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    try {
      const [a, p] = await Promise.all([api<{ assets: Asset[] }>('/assets', { signal: controller.signal }), api<{ projects: Project[] }>('/projects', { signal: controller.signal })]);
      if (controller.signal.aborted) return;
      setAssets(a.assets); setProjects(p.projects);
    } catch (e: any) { if (!controller.signal.aborted) notify(e.message, 'error'); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  }
  useEffect(() => { load(); return () => { loadController.current?.abort(); audioRef.current?.pause(); }; }, []);
  useEffect(() => { setSearch(''); setTypeFilter('all'); setCategory('all'); setPlayingId(null); audioRef.current?.pause(); audioRef.current = null; }, [folderParam]);
  useEffect(() => { setVisibleCount(PAGE_SIZE); }, [folderParam, typeFilter, category, debouncedSearch]);
  useEffect(() => { setFolderVisible(PAGE_SIZE); }, [folderSearch]);

  const currentProject = folderParam && folderParam !== 'general' ? projects.find((p) => String(p.id) === folderParam) || null : null;
  const isGeneral = folderParam === 'general';
  const insideFolder = Boolean(currentProject || isGeneral);
  const folderTitle = currentProject ? currentProject.title : '通用素材';

  const assetsByProject = useMemo(() => indexAssetsByProject(assets), [assets]);
  const generalFolder = assetsByProject.get(0) || EMPTY_FOLDER;
  const folderAssets = currentProject ? (assetsByProject.get(currentProject.id) || EMPTY_FOLDER).assets : isGeneral ? generalFolder.assets : EMPTY_FOLDER.assets;
  const assetCounts = useMemo(() => {
    const out: Record<string, number> = { total: folderAssets.length, image: 0, video: 0, audio: 0 };
    for (const a of folderAssets) { out[a.type] = (out[a.type] || 0) + 1; if (a.category) out[a.category] = (out[a.category] || 0) + 1; }
    return out;
  }, [folderAssets]);
  const shownAssets = useMemo(() => folderAssets.filter((a) => {
    if (typeFilter !== 'all' && a.type !== typeFilter) return false;
    if (category !== 'all' && a.category !== category) return false;
    if (debouncedSearch.trim()) {
      const q = debouncedSearch.trim().toLowerCase();
      if (!`${a.name} ${a.description} ${(a.tags || []).join(' ')}`.toLowerCase().includes(q)) return false;
    }
    return true;
  }), [folderAssets, typeFilter, category, debouncedSearch]);
  const visibleAssets = useMemo(() => shownAssets.slice(0, visibleCount), [shownAssets, visibleCount]);

  const { isAdmin, target: deleting, busy: deleteBusy, requestDelete, cancelDelete, confirmDelete } = useAdminDelete<Asset>({
    path: (asset) => `/assets/${asset.id}`,
    successMessage: (asset) => `已删除素材「${asset.name}」`,
    onDeleted: async (asset) => {
      if (playingId === asset.id) {
        audioRef.current?.pause();
        audioRef.current = null;
        setPlayingId(null);
      }
      setPreviewAsset((current) => current?.id === asset.id ? null : current);
      await load();
    }
  });

  const folders = useMemo(() => {
    const list: (AssetFolderBucket & { key: string; kind: 'project' | 'general'; project: Project | null; title: string; subtitle: string; updatedAt: string })[] = projects.map((p) => {
      const bucket = assetsByProject.get(p.id) || EMPTY_FOLDER;
      return { ...bucket, key: String(p.id), kind: 'project' as const, project: p as Project | null, title: p.title, subtitle: `${p.genre} · ${p.aspectRatio} · ${p.episodeCount || 0} 集`, updatedAt: bucket.assets[0]?.createdAt || p.updatedAt };
    });
    list.push({ ...generalFolder, key: 'general', kind: 'general' as const, project: null, title: '通用素材', subtitle: '公共角色、道具与用户上传的音频，任意项目都能使用', updatedAt: generalFolder.assets[0]?.createdAt || '' });
    const q = folderSearch.trim().toLowerCase();
    return q ? list.filter((f) => `${f.title} ${f.subtitle}`.toLowerCase().includes(q)) : list;
  }, [projects, assetsByProject, generalFolder, folderSearch]);
  const visibleFolders = useMemo(() => folders.slice(0, folderVisible), [folders, folderVisible]);

  function openFolder(key: string) { setSearchParams({ folder: key }); }
  function closeFolder() { setSearchParams({}); }
  function toggleAudio(asset: Asset) {
    if (playingId === asset.id) { audioRef.current?.pause(); setPlayingId(null); return; }
    audioRef.current?.pause();
    const audio = new Audio(asset.filePath); audioRef.current = audio;
    const settle = () => {
      if (audioRef.current !== audio) return;
      audioRef.current = null;
      setPlayingId((current) => current === asset.id ? null : current);
    };
    audio.onended = settle;
    audio.onerror = () => { settle(); notify('音频播放失败', 'error'); };
    audio.play().then(() => {
      if (audioRef.current === audio) setPlayingId(asset.id);
    }).catch(() => {
      settle();
      notify('浏览器无法播放该音频', 'error');
    });
  }
  function clickAsset(asset: Asset) { if (asset.type === 'audio') toggleAudio(asset); else setPreviewAsset(asset); }
  function openUpload(projectId = 0) { setEditing(null); setUploadFolderId(projectId); setModalOpen(true); }
  function openEdit(asset: Asset) { setEditing(asset); setModalOpen(true); }
  const totalAssets = assets.length;

  return (
    <>
      {!embedded && (
        <div className="page-heading">
          <div>
            <div className="eyebrow">资产库 · 项目文件夹</div>
            <h1>一个项目，一个素材总文件夹</h1>
            <p>共 {projects.length} 个项目文件夹 · {totalAssets} 个素材 · 每个短剧项目自动拥有一个独立总文件夹，角色、场景、道具与音色按项目归档。</p>
          </div>
          <div className="page-heading-actions"><button type="button" className="btn btn-primary btn-lg" onClick={() => openUpload(currentProject?.id || 0)}><Plus size={17}/>{insideFolder && currentProject ? '上传到此文件夹' : '上传素材'}</button></div>
        </div>
      )}
      {embedded && (
        <div className="admin-inline-actions"><div><span className="muted small">共 {projects.length} 个项目总文件夹 · {totalAssets} 个素材 · 按项目自动归档</span></div><button type="button" className="btn btn-primary" onClick={() => openUpload(currentProject?.id || 0)}><Plus size={16}/>上传素材</button></div>
      )}

      {loading ? <div className="page-loading"><Spinner size={22}/><span>正在整理项目文件夹…</span></div> : !insideFolder ? (
        <>
          <div className="folder-toolbar panel">
            <div className="folder-toolbar-title"><span className="folder-toolbar-icon"><FolderOpen size={19}/></span><div><strong>项目总文件夹</strong><span>点击文件夹进入，查看与管理该项目的全部素材</span></div></div>
            <div className="folder-toolbar-right">
              <div className="search-box"><Search size={16}/><input value={folderSearch} onChange={(e) => setFolderSearch(e.target.value)} placeholder="搜索项目文件夹" aria-label="搜索项目文件夹"/>{folderSearch && <button type="button" className="input-tail-btn" onClick={() => setFolderSearch('')} aria-label="清除搜索"><X size={14}/></button>}</div>
              <button type="button" className="btn btn-secondary" onClick={() => openUpload(0)}><UploadCloud size={15}/>上传素材</button>
            </div>
          </div>
          {folders.length === 0 ? <div className="panel"><EmptyState icon={<FolderOpen size={26}/>} title="没有找到项目文件夹" description="换一个关键词，或新建一个短剧项目。" action={<button type="button" className="btn btn-secondary" onClick={() => setFolderSearch('')}>清除搜索</button>}/></div> : (
            <>
            <div className="folder-grid">
              {visibleFolders.map((f) => {
                const counts = f.counts;
                const isGen = f.kind === 'general';
                return (
                  <article key={f.key} className={`folder-card ${isGen ? 'is-general' : ''}`}>
                    <button type="button" className="folder-card-main" onClick={() => openFolder(f.key)}>
                      <div className="folder-mosaic-wrap">
                        <span className="folder-tab"><Folder size={17} fill="currentColor"/>{isGen ? '通用文件夹' : '项目总文件夹'}</span>
                        <FolderMosaic images={f.images} general={isGen} themeKey={f.project?.coverTheme}/>
                        <span className="folder-count-badge"><b>{f.assets.length}</b> 个素材</span>
                        <span className="folder-open-hint">打开文件夹<ArrowRight size={15}/></span>
                      </div>
                      <div className="folder-card-body">
                        <div className="folder-card-title-row"><h3>{f.title}</h3>{!isGen && <span className="folder-status-pill">{f.project.genre}</span>}</div>
                        <p>{isGen ? f.subtitle : (f.project.synopsis || '这个项目还没有填写梗概，先上传素材开始积累吧。')}</p>
                      </div>
                    </button>
                    <div className="folder-card-foot">
                      <div className="folder-type-stats">
                        <span><ImageIcon size={13}/>图片 <b>{counts.image}</b></span>
                        <span><Film size={13}/>视频 <b>{counts.video}</b></span>
                        <span><AudioLines size={13}/>音频 <b>{counts.audio}</b></span>
                      </div>
                      <div className="folder-card-actions">
                        {!isGen && <Link to={`/projects/${f.project.id}/script`} className="text-btn" onClick={(e) => e.stopPropagation()}>进入项目<ChevronRight size={13}/></Link>}
                        <button type="button" className="text-btn" onClick={() => openUpload(isGen ? 0 : f.project.id)}><UploadCloud size={13}/>上传</button>
                      </div>
                    </div>
                  </article>
                );
              })}
              <Link to="/projects?new=1" className="folder-new-card">
                <span className="folder-new-icon"><FolderPlus size={26}/></span><strong>新建短剧项目</strong><small>每新建一个项目，会自动生成一个同名素材总文件夹</small>
              </Link>
            </div>
            {folders.length > folderVisible && (
              <div className="list-more-row">
                <button type="button" className="btn btn-secondary" onClick={() => setFolderVisible((count) => count + PAGE_SIZE)}>显示更多文件夹（还有 {folders.length - folderVisible} 个）</button>
              </div>
            )}
            </>
          )}
          <p className="home-footnote"><Folder size={14}/>素材可以随时在编辑里切换「所属项目文件夹」进行移动；删除项目后，素材会自动归入通用素材。</p>
        </>
      ) : (
        <>
          <div className="folder-inside-head panel">
            <div className="folder-crumb-box">
              <button type="button" className="btn btn-secondary btn-sm" onClick={closeFolder}><ArrowLeft size={14}/>全部项目文件夹</button>
              <div className="folder-breadcrumb"><FolderOpen size={15}/><span>资产库</span><ChevronRight size={12}/><strong>{folderTitle}</strong></div>
            </div>
            <div className="folder-folder-hero">
              <span className={`folder-hero-icon ${isGeneral ? 'general' : ''}`}><FolderOpen size={25}/></span>
              <div className="folder-hero-text">
                <h2>{folderTitle}<em>{isGeneral ? '通用文件夹' : '项目总文件夹'}</em></h2>
                <p>{currentProject ? `${currentProject.genre} · ${currentProject.aspectRatio} · ${currentProject.style || '未设置视觉风格'}` : '未绑定具体项目的公共素材、角色与内置音色，可在任意项目中作为参考使用。'}</p>
              </div>
              <div className="folder-hero-stats">
                <span><b>{assetCounts.total}</b>全部素材</span><i/><span><b>{assetCounts.image || 0}</b>图片</span><i/><span><b>{assetCounts.video || 0}</b>视频</span><i/><span><b>{assetCounts.audio || 0}</b>音频</span>
              </div>
              <div className="folder-hero-actions">
                {currentProject && <Link to={`/projects/${currentProject.id}/script`} className="btn btn-secondary">进入项目<ChevronRight size={14}/></Link>}
                <button type="button" className="btn btn-primary" onClick={() => openUpload(currentProject?.id || 0)}><Plus size={16}/>上传到此文件夹</button>
              </div>
            </div>
          </div>
          <div className="assets-toolbar panel">
            <div className="assets-toolbar-row">
              <div className="segmented-control">{TYPE_TABS.map((t) => <button key={t.value} type="button" className={typeFilter === t.value ? 'is-active' : ''} onClick={() => setTypeFilter(t.value)}>{t.label}<span className="seg-count">{t.value === 'all' ? assetCounts.total : assetCounts[t.value] || 0}</span></button>)}</div>
              <div className="search-box"><Search size={16}/><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`在「${folderTitle}」中搜索素材名称、标签或说明`} aria-label="搜索素材"/>{search && <button type="button" className="input-tail-btn" onClick={() => setSearch('')} aria-label="清除搜索"><X size={14}/></button>}</div>
            </div>
            <div className="assets-cat-row">
              {CATEGORY_TABS.map((c) => {
                const count = c.value === 'all' ? assetCounts.total : assetCounts[c.value] || 0;
                return <button key={c.value} type="button" className={`cat-chip ${category === c.value ? 'is-active' : ''}`} onClick={() => setCategory(c.value)}>{c.label}<span>{count}</span></button>;
              })}
              <span className="assets-tip">当前文件夹：{folderTitle} · 支持 JPG / PNG / WebP / MP4 / MOV / MP3 / WAV</span>
            </div>
          </div>
          {shownAssets.length === 0 ? (
            <div className="panel"><EmptyState icon={folderAssets.length === 0 ? <FolderOpen size={26}/> : <Images size={26}/>} title={folderAssets.length === 0 ? '这个文件夹还是空的' : '没有找到匹配的素材'} description={folderAssets.length === 0 ? (isGeneral ? '通用素材文件夹里还没有素材，可以上传公共角色、道具或音色。' : `上传角色、场景、道具与音色到《${folderTitle}》的专属文件夹，创作时会自动按项目优先匹配。`) : '换一个关键词或筛选条件看看。'} action={folderAssets.length === 0 ? <button type="button" className="btn btn-primary" onClick={() => openUpload(currentProject?.id || 0)}><UploadCloud size={15}/>上传到此文件夹</button> : <button type="button" className="btn btn-secondary" onClick={() => { setSearch(''); setTypeFilter('all'); setCategory('all'); }}>清除筛选</button>}/></div>
          ) : (
            <div className="asset-grid">
              {visibleAssets.map((asset) => {
                const playing = playingId === asset.id;
                return (
                  <article className="asset-card" key={asset.id}>
                    <div className={`asset-card-media ${asset.type === 'audio' ? 'is-audio' : ''}`} onClick={() => clickAsset(asset)} role="button" tabIndex={0} aria-label={`预览素材 ${asset.name}`} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); clickAsset(asset); } }}>
                      <AssetThumb asset={asset} showType={false}/>
                      {asset.type === 'video' && <span className="asset-media-overlay"><span className="play-circle"><Play size={19} fill="currentColor"/></span><small>点击预览视频</small></span>}
                      {asset.type === 'audio' && <span className="asset-media-overlay audio"><span className="play-circle"><Play size={19} fill="currentColor"/></span><small>{playing ? '正在播放 · 点击暂停' : '点击试听'}</small></span>}
                      {asset.type === 'image' && <span className="asset-media-overlay image"><Eye size={18}/></span>}
                      <span className="asset-cat-badge">{CATEGORY_LABELS[asset.category] || '其他'}</span>
                      {asset.isSystem && <span className="asset-demo-badge">示例</span>}
                    </div>
                    <div className="asset-card-body">
                      <div className="asset-card-title"><h3 title={asset.name}>{asset.name}</h3><div className="asset-card-actions"><button type="button" className="icon-btn soft" title="编辑 / 移动到其他文件夹" aria-label={`编辑素材 ${asset.name}`} onClick={() => openEdit(asset)}><Pencil size={14}/></button>{isAdmin && <button type="button" className="icon-btn soft danger-hover" title="删除素材（仅管理员）" aria-label={`删除素材 ${asset.name}`} onClick={() => requestDelete(asset)}><Trash2 size={14}/></button>}</div></div>
                      <p className="asset-card-desc">{asset.description || '暂无素材说明'}</p>
                      <div className="asset-card-tags">{(asset.tags || []).slice(0, 3).map((tag) => <span key={tag}>#{tag}</span>)}</div>
                      <div className="asset-card-meta">
                        <span>{TYPE_LABELS[asset.type] || asset.type}{asset.type === 'image' && asset.width ? ` · ${asset.width}×${asset.height}` : ''}{asset.duration ? ` · ${formatDuration(asset.duration)}` : ''} · {formatBytes(asset.size)}</span>
                        <span>{timeAgo(asset.updatedAt)}</span>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {shownAssets.length > visibleCount && (
            <div className="list-more-row">
              <button type="button" className="btn btn-secondary" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}>显示更多素材（还有 {shownAssets.length - visibleCount} 个）</button>
            </div>
          )}
        </>
      )}

      <AssetModal open={modalOpen} editing={editing} projects={projects} defaultProjectId={uploadFolderId} onClose={() => setModalOpen(false)} onSaved={load}/>
      {isAdmin && <ConfirmDialog open={Boolean(deleting)} title="删除素材" description={<>确定删除「{deleting?.name}」吗？素材文件会从本机移除，之后无法在生成任务中继续引用。已经生成的成片不会受影响。</>} confirmText="确认删除" loading={deleteBusy} onClose={cancelDelete} onConfirm={confirmDelete}/>}
      <Modal open={Boolean(previewAsset)} onClose={() => setPreviewAsset(null)} size="lg" title={previewAsset?.name} subtitle={previewAsset ? `${categoryLabel(previewAsset.category)} · ${TYPE_LABELS[previewAsset.type] || previewAsset.type} · 上传于 ${formatDateTime(previewAsset.createdAt, true)}` : ''} footer={<><button type="button" className="btn btn-secondary" onClick={() => setPreviewAsset(null)}>关闭</button><button type="button" className="btn btn-primary" onClick={() => { setEditing(previewAsset); setPreviewAsset(null); setModalOpen(true); }}><Pencil size={15}/>编辑信息</button></>}>
        {previewAsset && (
          <div className="asset-preview-modal">
            <div className="asset-preview-stage">
              {previewAsset.type === 'video' ? <video src={previewAsset.filePath} poster={previewAsset.thumbPath || undefined} controls autoPlay playsInline/> : <img src={previewAsset.filePath} alt={previewAsset.name}/>}
            </div>
            <div className="asset-preview-info">
              <p>{previewAsset.description || '暂无素材说明'}</p>
              <div className="asset-preview-meta">
                <span><b>所属项目文件夹</b>{previewAsset.projectTitle || '通用素材'}</span>
                <span><b>文件大小</b>{formatBytes(previewAsset.size)}</span>
                {previewAsset.width && <span><b>画面尺寸</b>{previewAsset.width} × {previewAsset.height}</span>}
                {previewAsset.duration && <span><b>时长</b>{formatDuration(previewAsset.duration)}</span>}
                <span><b>上传时间</b>{timeAgo(previewAsset.createdAt)}</span>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
