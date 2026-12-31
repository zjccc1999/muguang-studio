// language: TypeScript, file: frontend/src/components/canvas/CvAddNode.tsx
// 「添加节点」 popover: creation nodes, resource adders and auxiliary tools.
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import {
  AudioLines, Clapperboard, FileText, FolderOpen, Globe, Image as ImageIcon, LayoutGrid, Scan, Upload, Workflow, X,
} from 'lucide-react';
import '../../styles/canvas-chrome.css';

export interface CvAddNodeProps {
  onAddText: () => void;
  onAddImage: () => void;
  onAddVideo: () => void;
  onOpenAudio: () => void;
  onAddPanorama: () => void;
  onUpload: () => void;
  onOpenAssets: () => void;
  onOpenAll: () => void;
  onLayout: () => void;
  onFit: () => void;
  onClose: () => void;
  /** Set by the canvas double-click quick-add: pins the popover at viewport coordinates instead of beside the toolbar. */
  position?: { left: number; top: number } | null;
}

interface AddItem {
  key: string;
  title: string;
  desc: string;
  icon: ReactNode;
  tone?: string;
  run: () => void;
}

export default function CvAddNode(props: CvAddNodeProps) {
  const { onAddText, onAddImage, onAddVideo, onOpenAudio, onAddPanorama, onUpload, onOpenAssets, onOpenAll, onLayout, onFit, onClose, position } = props;
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (ref.current && ref.current.contains(target)) return;
      if (target.closest('[data-cv-add-toggle]')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const groups: { label: string; items: AddItem[] }[] = [
    {
      label: '创作节点',
      items: [
        { key: 'text', title: '文本', desc: '脚本、广告词和品牌文案', icon: <FileText size={17} />, tone: 'violet', run: onAddText },
        { key: 'image', title: '图片', desc: '宣传图、海报和封面', icon: <ImageIcon size={17} />, tone: 'blue', run: onAddImage },
        { key: 'video', title: '视频', desc: '宣传视频、动画和电影', icon: <Clapperboard size={17} />, tone: 'teal', run: onAddVideo },
        { key: 'panorama', title: '全景图 360°', desc: '可环视的全景画面', icon: <Globe size={17} />, tone: 'green', run: onAddPanorama },
        { key: 'audio', title: '音频', desc: '音乐、配音和音效', icon: <AudioLines size={17} />, tone: 'amber', run: onOpenAudio },
      ],
    },
    {
      label: '添加资源',
      items: [
        { key: 'upload', title: '上传', desc: '图片、视频、音频', icon: <Upload size={17} />, tone: 'green', run: onUpload },
        { key: 'assets', title: '素材库', desc: '从资产库添加', icon: <FolderOpen size={17} />, tone: 'green', run: onOpenAssets },
      ],
    },
    {
      label: '辅助工具',
      items: [
        { key: 'all', title: '全部功能', desc: '查看全部能力', icon: <LayoutGrid size={17} />, tone: 'slate', run: onOpenAll },
        { key: 'layout', title: '自动整理', desc: '按连线从左到右排版', icon: <Workflow size={17} />, tone: 'slate', run: onLayout },
        { key: 'fit', title: '适配视图', desc: '缩放并居中全部节点', icon: <Scan size={17} />, tone: 'slate', run: onFit },
      ],
    },
  ];

  return (
    <div
      className={`cvh-addnode${position ? ' cvh-addnode-floating' : ''}`}
      style={position ? { left: position.left, top: position.top } : undefined}
      ref={ref}
      role="dialog"
      aria-label="添加节点"
    >
      <div className="cvh-addnode-head">
        <span>添加节点</span>
        <button type="button" className="cvh-addnode-close" onClick={onClose} title="关闭" aria-label="关闭添加节点"><X size={15} /></button>
      </div>
      <div className="cvh-addnode-body">
        {groups.map((g) => (
          <div className="cvh-addnode-group" key={g.label}>
            <div className="cvh-addnode-label">{g.label}</div>
            {g.items.map((it) => (
              <button
                key={it.key}
                type="button"
                className="cvh-addnode-item"
                onClick={() => { it.run(); onClose(); }}
              >
                <span className={`cvh-tile tone-${it.tone || 'slate'}`}>{it.icon}</span>
                <span className="cvh-addnode-text">
                  <span className="cvh-addnode-title">{it.title}</span>
                  <span className="cvh-addnode-desc">{it.desc}</span>
                </span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
