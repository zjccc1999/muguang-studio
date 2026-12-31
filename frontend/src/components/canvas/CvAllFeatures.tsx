// language: TypeScript, file: frontend/src/components/canvas/CvAllFeatures.tsx
// 「全部功能」 modal: searchable 4-column grid over the canvas's real capabilities only.
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AudioLines, Clapperboard, FileText, Film, FolderOpen, Globe, Grid3x3, Image as ImageIcon, Images, Layers,
  Plus, Redo2, Save, Scan, Search, Trash2, Undo2, Upload, Workflow, X,
} from 'lucide-react';
import { Modal } from '../ui';

export type FeatureKey =
  | 't2i' | 'i2i' | 't2v' | 'i2v' | 'omniref' | 'panorama'
  | 'text' | 'image' | 'video' | 'audio' | 'upload' | 'assets' | 'templates'
  | 'layout' | 'fit' | 'grid' | 'undo' | 'redo' | 'clear' | 'new' | 'save';

interface CvAllFeaturesProps {
  open: boolean;
  onClose: () => void;
  onFeature: (key: FeatureKey) => void;
}

interface FeatureItem {
  key: FeatureKey;
  title: string;
  desc: string;
  icon: ReactNode;
  tone: string;
}

const GROUPS: { label: string; items: FeatureItem[] }[] = [
  {
    label: '生成',
    items: [
      { key: 't2i', title: '文生图', desc: '用文字描述生成图片', icon: <ImageIcon size={18} />, tone: 'blue' },
      { key: 'i2i', title: '图生图', desc: '参考图片改写画面', icon: <Images size={18} />, tone: 'violet' },
      { key: 't2v', title: '文生视频', desc: '文字直接生成视频', icon: <Clapperboard size={18} />, tone: 'teal' },
  { key: 'i2v', title: '图生视频', desc: '以图片作首帧生成视频', icon: <Film size={18} />, tone: 'amber' },
  { key: 'omniref', title: '全能参考视频', desc: '图片、视频、音频混合参考', icon: <Layers size={18} />, tone: 'green' },
  { key: 'panorama', title: '全景图 360°', desc: '按最宽画幅生成可环视的全景图', icon: <Globe size={18} />, tone: 'teal' },
    ],
  },
  {
    label: '节点与素材',
    items: [
      { key: 'text', title: '文本节点', desc: '写脚本、广告词和提示词', icon: <FileText size={18} />, tone: 'violet' },
      { key: 'image', title: '图片生成', desc: '新建图片生成节点', icon: <ImageIcon size={18} />, tone: 'blue' },
      { key: 'video', title: '视频生成', desc: '新建视频生成节点', icon: <Clapperboard size={18} />, tone: 'teal' },
      { key: 'audio', title: '音频节点', desc: '从素材库选择音频', icon: <AudioLines size={18} />, tone: 'amber' },
      { key: 'upload', title: '上传素材', desc: '上传图片、视频、音频', icon: <Upload size={18} />, tone: 'green' },
      { key: 'assets', title: '素材库', desc: '浏览并添加已有素材', icon: <FolderOpen size={18} />, tone: 'green' },
      { key: 'templates', title: '模板库', desc: '把提示词模板放到画布', icon: <Layers size={18} />, tone: 'slate' },
    ],
  },
  {
    label: '画布',
    items: [
      { key: 'layout', title: '自动整理', desc: '按连线从左到右排版', icon: <Workflow size={18} />, tone: 'slate' },
      { key: 'fit', title: '适配视图', desc: '缩放并居中全部节点', icon: <Scan size={18} />, tone: 'slate' },
      { key: 'grid', title: '网格', desc: '显示或隐藏点阵网格', icon: <Grid3x3 size={18} />, tone: 'slate' },
      { key: 'undo', title: '撤销', desc: '回到上一步操作', icon: <Undo2 size={18} />, tone: 'slate' },
      { key: 'redo', title: '重做', desc: '恢复被撤销的操作', icon: <Redo2 size={18} />, tone: 'slate' },
      { key: 'clear', title: '清空画布', desc: '移除全部节点与连线', icon: <Trash2 size={18} />, tone: 'rose' },
      { key: 'new', title: '新建画布', desc: '创建一张空白画布', icon: <Plus size={18} />, tone: 'slate' },
      { key: 'save', title: '保存', desc: '立即保存到云端', icon: <Save size={18} />, tone: 'slate' },
    ],
  },
];

export default function CvAllFeatures({ open, onClose, onFeature }: CvAllFeaturesProps) {
  const [q, setQ] = useState('');

  useEffect(() => {
    if (open) setQ('');
  }, [open]);

  const groups = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return GROUPS;
    return GROUPS
      .map((g) => ({
        label: g.label,
        items: g.items.filter((it) => `${it.title} ${it.desc} ${g.label}`.toLowerCase().includes(s)),
      }))
      .filter((g) => g.items.length > 0);
  }, [q]);

  const total = groups.reduce((acc, g) => acc + g.items.length, 0);

  return (
    <Modal open={open} onClose={onClose} size="xl" className="cv-all-modal" hideHeader>
      <div className="cv-all">
        <div className="cv-all-head">
          <div className="cv-all-title">
            <h2>全部功能</h2>
            <span>画布能力总览 · {total} 项</span>
          </div>
          <button type="button" className="cv-icon-btn cv-all-close" onClick={onClose} title="关闭" aria-label="关闭全部功能"><X size={17} /></button>
        </div>
        <div className="cv-all-search">
          <Search size={15} />
          <input
            className="cv-all-input"
            value={q}
            placeholder="搜索功能"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } }}
          />
          {q && <button type="button" className="cv-icon-btn" onClick={() => setQ('')} title="清除搜索" aria-label="清除搜索"><X size={13} /></button>}
        </div>
        <div className="cv-all-body">
          {total === 0 && <div className="cv-all-empty">没有匹配的功能</div>}
          {groups.map((g) => (
            <section className="cv-all-group" key={g.label}>
              <div className="cv-all-group-label">{g.label}</div>
              <div className="cv-all-grid">
                {g.items.map((it) => (
                  <button
                    key={it.key}
                    type="button"
                    className="cv-all-item"
                    onClick={() => { onClose(); onFeature(it.key); }}
                  >
                    <span className={`cv-tile tone-${it.tone}`}>{it.icon}</span>
                    <span className="cv-all-item-title">{it.title}</span>
                    <span className="cv-all-item-desc">{it.desc}</span>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </Modal>
  );
}
