// language: TSX, file: frontend/src/components/studio/ImagePickerModal.tsx
// Asset→reference picker for the image studio: browse by project folder, filter by
// category, and resolve the picked asset ids back into ordered `AssetRef`s.
//
// Owns its fetch/selection lifecycle so ImageStudioPage keeps only "open it and
// receive the refs". Index is deliberate: the position is what the prompt refers
// to as 图1 / 图2, so selection order is preserved rather than sorted.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, Folder, FolderOpen, Images, Search } from 'lucide-react';
import { api } from '../../api';
import type { Asset, AssetRef, Project } from '../../types';
import { CATEGORY_LABELS } from '../../constants';
import { categoryLabel } from '../../utils';
import { EmptyState, Modal, Spinner } from '../ui';
import { AssetThumb } from '../AssetThumb';
import { assetToRef } from './refMedia';

const PICKER_CATEGORIES = ['all', 'character', 'scene', 'prop', 'other'];
const GENERAL = 'general';

const ImagePickerItem = memo(function ImagePickerItem({ asset, picked, order, onToggle }: {
  asset: Asset; picked: boolean; order: number; onToggle: (id: number) => void;
}) {
  return (
    <button type="button" className={`picker-item ${picked ? 'is-selected' : ''}`} aria-pressed={picked} onClick={() => onToggle(asset.id)}>
      <AssetThumb asset={asset} showType={false}/>
      <span className="picker-check">{picked ? order : ''}</span>
      <div className="picker-item-info"><strong>{asset.name}</strong><span>{categoryLabel(asset.category)} · 图片</span></div>
    </button>
  );
});

export interface ImagePickerModalProps {
  open: boolean;
  onClose: () => void;
  /** Max references this model accepts; also the selection cap. */
  limit: number;
  /** Refs already on the form, used to seed the checked set and reuse their URLs. */
  initialRefs: AssetRef[];
  onConfirm: (refs: AssetRef[]) => void;
  notify: (message: string, type?: 'success' | 'error' | 'info') => void;
}

export function ImagePickerModal({ open, onClose, limit, initialRefs, onConfirm, notify }: ImagePickerModalProps) {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [folder, setFolder] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('all');
  const [selected, setSelected] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  // Request ticket: a slow first load must not overwrite a newer open/close.
  const reqRef = useRef(0);
  const initialRefsRef = useRef(initialRefs);
  initialRefsRef.current = initialRefs;

  useEffect(() => {
    if (!open) return;
    const req = ++reqRef.current;
    setSelected(initialRefsRef.current.map((r) => r.assetId).filter(Boolean) as number[]);
    setCategory('all');
    setFolder(null);
    setSearch('');
    setLoading(true);
    Promise.all([api<{ assets: Asset[] }>('/assets?type=image'), api<{ projects: Project[] }>('/projects')])
      .then(([res, res2]) => {
        if (req !== reqRef.current) return;
        setAssets(res.assets || []);
        setProjects(res2.projects || []);
      })
      .catch((error: Error) => { if (req === reqRef.current) notify(error.message, 'error'); })
      .finally(() => { if (req === reqRef.current) setLoading(false); });
  }, [open, notify]);

  const buckets = useMemo(() => {
    const out = new Map<string, Asset[]>();
    for (const asset of assets) {
      const key = asset.projectId ? String(asset.projectId) : GENERAL;
      const bucket = out.get(key);
      if (bucket) bucket.push(asset); else out.set(key, [asset]);
    }
    return out;
  }, [assets]);

  const query = search.trim().toLowerCase();
  const folders = useMemo(() => [
    ...projects.map((project) => ({ key: String(project.id), title: project.title, subtitle: `${project.genre} · 项目总文件夹` })),
    { key: GENERAL, title: '通用素材', subtitle: '根目录素材，可用于所有项目' }
  ].filter((f) => !query || f.title.toLowerCase().includes(query)), [projects, query]);

  const folderAssets = folder ? buckets.get(folder) || [] : [];
  const filtered = useMemo(() => folderAssets.filter((asset) => (
    (category === 'all' || asset.category === category)
    && (!query || `${asset.name} ${asset.description} ${asset.tags.join(' ')}`.toLowerCase().includes(query))
  )), [folderAssets, category, query]);

  const folderName = folder === GENERAL ? '通用素材' : projects.find((p) => String(p.id) === folder)?.title || '';

  const toggle = useCallback((id: number) => {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      return prev.length >= limit ? prev : [...prev, id];
    });
  }, [limit]);

  function confirm() {
    const existing = new Map<number, AssetRef>();
    for (const r of initialRefsRef.current) if (r.assetId) existing.set(r.assetId, r);
    const refs: AssetRef[] = [];
    for (const id of selected) {
      const asset = assets.find((a) => a.id === id);
      const ref = existing.get(id) || (asset ? assetToRef(asset) : null);
      if (ref) refs.push(ref);
    }
    if (refs.length > limit) { notify(`该模型最多支持 ${limit} 张参考图`, 'error'); return; }
    onConfirm(refs);
    onClose();
  }

  return (
    <Modal
      open={open} onClose={onClose} size="xl" title="从资产库选择参考图"
      subtitle={`选择 1–${limit} 张图片作为编辑原图或多图参考；顺序即「图 1、图 2…」。`}
      footer={<>
        <span className="picker-count">已选择 <strong>{selected.length}</strong> / {limit} 张</span>
        <button type="button" className="btn btn-secondary" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-primary" onClick={confirm} disabled={loading}><Check size={15}/>确认选择</button>
      </>}
    >
      <div className="picker-toolbar">
        {folder ? (
          <div className="picker-folder-crumb">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setFolder(null); setSearch(''); setCategory('all'); }}><ArrowLeft size={13}/>全部项目文件夹</button>
            <FolderOpen size={15}/><strong>{folderName}</strong>
          </div>
        ) : <span className="picker-folder-crumb"><FolderOpen size={17}/><strong>项目总文件夹</strong></span>}
        <div className="search-box">
          <Search size={14}/>
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder={folder ? '在此文件夹搜索图片' : '搜索项目文件夹'} aria-label={folder ? '在此文件夹搜索图片' : '搜索项目文件夹'}/>
        </div>
      </div>
      {folder && (
        <div className="picker-toolbar">
          <div className="filter-tabs small">
            {PICKER_CATEGORIES.map((c) => (
              <button key={c} type="button" className={`filter-tab ${category === c ? 'is-active' : ''}`} onClick={() => setCategory(c)}>
                {CATEGORY_LABELS[c] || c}<small> {folderAssets.filter((asset) => c === 'all' || asset.category === c).length}</small>
              </button>
            ))}
          </div>
          <span className="muted small">可跨文件夹选择，编号按点选顺序</span>
        </div>
      )}
      {loading ? (
        <div className="page-loading inner"><Spinner size={22}/><span>正在加载资产库…</span></div>
      ) : !folder ? (
        <div className="picker-folder-grid">
          {folders.map((f) => {
            const images = buckets.get(f.key) || [];
            const selectedCount = images.filter((asset) => selected.includes(asset.id)).length;
            return (
              <button className="picker-folder-card" type="button" key={f.key} onClick={() => { setFolder(f.key); setSearch(''); setCategory('all'); }}>
                <div className={`picker-folder-cover count-${Math.min(images.length, 4)}`}>
                  {images.length ? images.slice(0, 4).map((asset) => <img key={asset.id} src={asset.thumbPath || asset.filePath} alt="" loading="lazy" decoding="async"/>) : <FolderOpen size={32}/>}
                  <span><Folder size={13}/>项目文件夹</span>
                </div>
                <div className="picker-folder-copy"><strong>{f.title}</strong><small>{f.subtitle}</small><span>{images.length} 张图片{selectedCount > 0 && <b>已选 {selectedCount}</b>}</span></div>
              </button>
            );
          })}
          {folders.length === 0 && <EmptyState compact icon={<FolderOpen size={24}/>} title="没有匹配的项目文件夹"/>}
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState compact icon={<Images size={24}/>} title="此文件夹没有匹配的图片" description="返回选择其他项目文件夹，或在资产库上传角色、场景和道具。"/>
      ) : (
        <div className="picker-grid image-picker-grid">
          {filtered.map((asset) => {
            const picked = selected.includes(asset.id);
            return <ImagePickerItem key={asset.id} asset={asset} picked={picked} order={picked ? selected.indexOf(asset.id) + 1 : 0} onToggle={toggle}/>;
          })}
        </div>
      )}
    </Modal>
  );
}

export default ImagePickerModal;
