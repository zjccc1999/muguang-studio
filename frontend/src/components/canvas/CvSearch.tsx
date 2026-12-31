// language: TypeScript, file: frontend/src/components/canvas/CvSearch.tsx
// Node search overlay: filters by type label, title, prompt and text; picking centers the node.
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioLines, Clapperboard, FileText, Image as ImageIcon, Search, Video, X,
} from 'lucide-react';
import type { CanvasNode } from './cvTypes';
import { nodeLabel } from './cvDoc';

interface CvSearchProps {
  nodes: CanvasNode[];
  onPick: (id: string) => void;
  onClose: () => void;
}

function typeIcon(type: CanvasNode['type']) {
  if (type === 'text') return <FileText size={15} />;
  if (type === 'image' || type === 'image_gen') return <ImageIcon size={15} />;
  if (type === 'video' || type === 'video_gen') return <Clapperboard size={15} />;
  if (type === 'audio') return <AudioLines size={15} />;
  return <Video size={15} />;
}

function nodeTitle(n: CanvasNode): string {
  if (n.title && n.title.trim()) return n.title.trim();
  if (n.type === 'text') {
    const firstLine = (n.text || '').split('\n').find((l) => l.trim());
    return firstLine ? firstLine.trim().slice(0, 40) : '空白文本节点';
  }
  if (n.name) return n.name;
  if (n.prompt && n.prompt.trim()) return n.prompt.trim();
  return nodeLabel(n.type);
}

function nodeSnippet(n: CanvasNode): string {
  if (n.type === 'text') return (n.text || '').replace(/\s+/g, ' ').trim().slice(0, 90);
  if (n.prompt) return n.prompt.replace(/\s+/g, ' ').trim().slice(0, 90);
  return n.genStatus ? `状态：${n.genStatus}` : '';
}

export default function CvSearch({ nodes, onPick, onClose }: CvSearchProps) {
  const [q, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return nodes
      .filter((n) => {
        if (!s) return true;
        const hay = [nodeLabel(n.type), n.title || '', n.prompt || '', n.text || '', n.name || '', n.modelName || ''].join(' ').toLowerCase();
        return hay.includes(s);
      })
      .slice(0, 80);
  }, [nodes, q]);

  return (
    <div className="cv-search-mask" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cv-search" role="dialog" aria-label="搜索节点">
        <div className="cv-search-head">
          <Search size={16} />
          <input
            ref={inputRef}
            className="cv-search-input"
            value={q}
            placeholder="搜索节点：标题、提示词、文本内容…"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
              if (e.key === 'Enter' && list.length > 0) { e.preventDefault(); onPick(list[0].id); }
            }}
          />
          <button type="button" className="cv-icon-btn" onClick={onClose} title="关闭搜索" aria-label="关闭搜索"><X size={15} /></button>
        </div>
        <div className="cv-search-list">
          {list.length === 0 && <div className="cv-search-empty">{nodes.length === 0 ? '画布上还没有节点' : '没有匹配的节点'}</div>}
          {list.map((n) => {
            const title = nodeTitle(n);
            const snippet = nodeSnippet(n);
            return (
              <button key={n.id} type="button" className="cv-search-item" onClick={() => onPick(n.id)}>
                <span className={`cv-search-icon type-${n.type}`}>{typeIcon(n.type)}</span>
                <span className="cv-search-main">
                  <span className="cv-search-title">{title}</span>
                  {snippet && snippet !== title && <span className="cv-search-snippet">{snippet}</span>}
                </span>
                <span className="cv-search-type">{nodeLabel(n.type)}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
