// language: TypeScript, file: frontend/src/components/canvas/CvEmptyState.tsx
// Empty-canvas ghost: two pills (上传 / 素材库), "开始创作" label and a "尝试:" suggestion card.
import type { ReactNode } from 'react';
import { Clapperboard, FileText, Image as ImageIcon, Images, Sparkles, Upload } from 'lucide-react';

export type EmptyAction = 'image' | 'video' | 'text' | 'assets';

interface CvEmptyStateProps {
  onUpload: () => void;
  onOpenAssets: () => void;
  onAction: (action: EmptyAction) => void;
}

const ROWS: { key: EmptyAction; label: string; desc: string; icon: ReactNode }[] = [
  { key: 'image', label: '生成图片', desc: '写一句描述，让模型生成海报、封面或插画', icon: <ImageIcon size={15} /> },
  { key: 'video', label: '生成视频', desc: '输入镜头描述，生成一段短视频', icon: <Clapperboard size={15} /> },
  { key: 'text', label: '添加文本', desc: '写下脚本、广告词或提示词，整理灵感', icon: <FileText size={15} /> },
  { key: 'assets', label: '从素材库添加', desc: '把已上传的图片、视频、音频放进画布', icon: <Images size={15} /> },
];

export default function CvEmptyState({ onUpload, onOpenAssets, onAction }: CvEmptyStateProps) {
  return (
    <div className="cv-empty">
      <div className="cv-empty-inner" onPointerDown={(e) => e.stopPropagation()}>
        <div className="cv-empty-pills">
          <button type="button" className="cv-empty-pill" onClick={onUpload}><Upload size={14} /><span>上传</span></button>
          <button type="button" className="cv-empty-pill" onClick={onOpenAssets}><Images size={14} /><span>素材库</span></button>
        </div>
        <div className="cv-empty-label"><Sparkles size={14} /><span>开始创作</span></div>
        <div className="cv-empty-card">
          <div className="cv-empty-card-head">尝试:</div>
          <div className="cv-empty-rows">
            {ROWS.map((r) => (
              <button key={r.key} type="button" className="cv-empty-row" onClick={() => onAction(r.key)}>
                <span className="cv-empty-row-ico">{r.icon}</span>
                <span className="cv-empty-row-text">
                  <span className="cv-empty-row-title">{r.label}</span>
                  <span className="cv-empty-row-desc">{r.desc}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
