// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvNode.tsx
// Canvas node card styled after the reference canvas: a floating label row above the card, a flat #1f1f1f
// rounded-16 surface with a hairline ring, centered magnetic "+" ports on both sides, full-bleed media,
// and generation drafts that read like the reference "尝试：" quick-action card.
import { memo, useLayoutEffect, useRef } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import {
  AlertTriangle, AudioLines, BookmarkPlus, Clapperboard, Copy, FileText, Film, GalleryHorizontal,
  Image as ImageIcon, ImagePlus, ImageUpscale, Layers, Maximize2, Plus, RefreshCw, RotateCcw, Sparkles, Trash2, Upload,
} from 'lucide-react';
import type { CanvasNode, GenNodeType } from './cvTypes';
import { Spinner } from '../ui';
import { MiniAudioPlayer } from '../RefPreview';
import { RefMedia } from '../studio/refMedia';
import CvVideoPlayer from './CvVideoPlayer';
import { CvPanoramaViewer } from './CvPanoramaViewer';
import { removeNodeHeight, reportNodeHeight } from './cvNodeMetrics';
import { aspectValue, nodeLabel, nodeToAssetRef, nodeWidth, ratioLabel } from './cvDoc';
import { creditsToYuan } from '../../utils';
import '../../styles/canvas-nodes.css';
import '../../styles/canvas-panorama.css';

export interface CvNodeProps {
  node: CanvasNode;
  selected: boolean;
  linking: boolean;
  busy: boolean;
  onHeaderPointerDown: (e: ReactPointerEvent, nodeId: string) => void;
  onSelect?: (nodeId: string) => void;
  onTextChange: (nodeId: string, text: string) => void;
  onTextFocus: (nodeId: string) => void;
  onDuplicate: (nodeId: string) => void;
  onDelete: (nodeId: string) => void;
  onOutputPointerDown: (e: ReactPointerEvent, nodeId: string) => void;
  onUseAsRef: (nodeId: string) => void;
  onSaveAsset: (nodeId: string) => void;
  onRetry: (nodeId: string) => void;
  /** Opens the 360° fullscreen overlay for a panorama card (panorama node, or image_gen with panorama=true). */
  onOpenPanorama?: (node: CanvasNode) => void;
}

function headerIcon(node: CanvasNode): ReactNode {
  switch (node.type) {
    case 'text': return <FileText size={16} />;
    case 'image': return <ImageIcon size={16} />;
    case 'video': return <Clapperboard size={16} />;
    case 'audio': return <AudioLines size={16} />;
    case 'image_gen': return <Sparkles size={16} />;
    case 'video_gen': return <Film size={16} />;
    case 'panorama': return <GalleryHorizontal size={16} />;
    default: return null;
  }
}

function genMeta(node: CanvasNode): string {
  const parts: string[] = [];
  if (node.modelName) parts.push(node.modelName);
  if (node.type === 'video_gen' && node.mode) {
    parts.push(node.mode === 'omniref' ? '全能参考' : node.mode === 'first_last' ? '首尾帧' : '文生视频');
  }
  if (node.ratio) parts.push(ratioLabel(node.ratio));
  if (node.resolution) parts.push(node.resolution);
  if (node.type === 'video_gen' && node.duration) parts.push(`${node.duration}s`);
  if (typeof node.costCredits === 'number' && node.costCredits > 0) parts.push(creditsToYuan(node.costCredits));
  return parts.join(' · ');
}

type DraftTip = { label: string; icon: ReactNode };

// Static hints only — mirrors the reference draft card's "尝试：" list, nothing here triggers a request.
const DRAFT_TIPS: Record<GenNodeType, DraftTip[]> = {
  image_gen: [
    { label: '图生图', icon: <Upload size={16} /> },
    { label: '增强', icon: <Sparkles size={16} /> },
    { label: '高清', icon: <ImageUpscale size={16} /> },
    { label: '分层', icon: <Layers size={16} /> },
  ],
  video_gen: [
    { label: '文生视频', icon: <FileText size={16} /> },
    { label: '图生视频', icon: <ImageIcon size={16} /> },
    { label: '首尾帧', icon: <GalleryHorizontal size={16} /> },
    { label: '参考生视频', icon: <Layers size={16} /> },
  ],
};

function dimsKnown(node: CanvasNode): boolean {
  const w = Number(node.width);
  const h = Number(node.height);
  return isFinite(w) && isFinite(h) && w > 0 && h > 0;
}

function clampedAspect(node: CanvasNode, fallback: number, min: number, max: number): number {
  if (!dimsKnown(node)) return fallback;
  const a = Number(node.width) / Number(node.height);
  return Math.min(Math.max(a, min), max);
}

const CvNode = memo(function CvNode(props: CvNodeProps) {
  const {
    node, selected, linking, busy,
    onHeaderPointerDown, onTextChange, onTextFocus, onDuplicate, onDelete,
    onOutputPointerDown, onUseAsRef, onSaveAsset, onRetry, onOpenPanorama,
  } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  // A panorama is either its own node type, or an image generation card flagged as 360°.
  const isPanorama = node.type === 'panorama' || (node.type === 'image_gen' && node.panorama === true);
  // 360° surface to show: panorama nodes use url/thumbUrl; image_gen only counts once the generation succeeded.
  const panoramaUrl = isPanorama
    ? node.type === 'panorama'
      ? (node.url || node.thumbUrl || '')
      : (node.genStatus || 'draft') === 'succeeded'
        ? (node.imageUrl || node.thumbUrl || '')
        : ''
    : '';

  // Top-right of the 2:1 box. Sits above the viewer canvas so it stays clickable; its pointerdown never reaches
  // the canvas (no orbit) nor the node root (no node drag / selection toggle).
  const expandBtn = (): ReactNode => (
    <button
      type="button"
      className="cv-pano-expand"
      title="全屏查看全景"
      aria-label="全屏查看全景"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); onOpenPanorama?.(node); }}
    >
      <Maximize2 size={14} />
    </button>
  );

  // Publish the rendered card height so CvEdges can anchor wires at the real vertical center (the label floats above).
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    const report = (): void => reportNodeHeight(node.id, el.offsetHeight);
    report();
    if (typeof ResizeObserver === 'undefined') return () => removeNodeHeight(node.id);
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => { ro.disconnect(); removeNodeHeight(node.id); };
  }, [node.id]);

  const text = node.text || '';
  useLayoutEffect(() => {
    if (node.type !== 'text') return;
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(120, Math.min(ta.scrollHeight, 520))}px`;
  }, [node.type, text]);

  const renderBody = (): ReactNode => {
    if (node.type === 'text') {
      return (
        <>
          {node.title && <div className="cv-node-title">{node.title}</div>}
          <textarea
            ref={taRef}
            className="cv-node-textarea"
            value={text}
            placeholder="写下画面、台词或提示词…"
            spellCheck={false}
            aria-label="文本节点内容"
            onPointerDown={(e) => {
              // Ctrl/Cmd+click bubbles to the node root so it joins / leaves the multi-selection.
              if (e.ctrlKey || e.metaKey) return;
              e.stopPropagation();
              onHeaderPointerDown(e, node.id);
            }}
            onFocus={() => onTextFocus(node.id)}
            onChange={(e) => onTextChange(node.id, e.target.value)}
          />
        </>
      );
    }

    if (node.type === 'panorama') {
      return (
        <div className="cv-pano-box">
          {panoramaUrl
            ? <CvPanoramaViewer url={panoramaUrl} ariaLabel={node.name || node.title || '360° 全景图'} />
            : <div className="cv-node-missing"><ImageIcon size={28} /></div>}
          {panoramaUrl && expandBtn()}
        </div>
      );
    }

    if (node.type === 'image') {
      const ref = nodeToAssetRef(node);
      const aspect = clampedAspect(node, 4 / 3, 0.5, 2.2);
      return (
        <div className="cv-node-media" style={{ aspectRatio: String(aspect) }}>
          {ref
            ? <RefMedia item={ref} alt={node.name || '图片'} loading="eager" />
            : <div className="cv-node-missing"><ImageIcon size={28} /></div>}
        </div>
      );
    }

    if (node.type === 'video') {
      const known = dimsKnown(node);
      const aspect = clampedAspect(node, 16 / 9, 0.45, 2.2);
      return (
        <div className="cv-node-media cv-node-media-video" style={{ aspectRatio: String(aspect) }}>
          {node.url
            ? <CvVideoPlayer src={node.url} poster={node.thumbPath || undefined} alt={node.name || '视频'} fit={known ? 'cover' : 'contain'} />
            : <div className="cv-node-missing"><Clapperboard size={28} /></div>}
        </div>
      );
    }

    if (node.type === 'audio') {
      return (
        <div className="cv-node-audio-inner">
          {node.url
            ? <MiniAudioPlayer src={node.url} compact />
            : <div className="cv-node-missing is-audio"><AudioLines size={22} /></div>}
        </div>
      );
    }

    // ---- generation nodes (image_gen / video_gen) ----
    const kind: GenNodeType = node.type === 'video_gen' ? 'video_gen' : 'image_gen';
    const status = node.genStatus || 'draft';
    const a = aspectValue(node.ratio);
    const boxStyle: CSSProperties = a < 1 ? { aspectRatio: `${a}`, height: 320 } : { aspectRatio: `${a}`, width: '100%' };
    const promptText = (node.prompt || '').trim();
    const progress = Math.max(0, Math.min(100, Math.round(Number(node.genProgress) || 0)));
    const queued = status === 'queued';
    const stage = node.genStage || (queued ? '排队中' : '生成中');
    const meta = genMeta(node);
    const canRegen = status === 'succeeded' || status === 'failed' || status === 'canceled';
    const tips = DRAFT_TIPS[kind];
    // Draft with a live prompt needs two extra lines for it — show the first three hints so the box never overflows.
    const shownTips = promptText ? tips.slice(0, 3) : tips;
    // image_gen + panorama: the succeeded card becomes a 2:1 360° viewer; other states keep the generation UI.
    const showPano = isPanorama && node.type === 'image_gen' && status === 'succeeded' && Boolean(panoramaUrl);

    let box: ReactNode;
    if (status === 'draft') {
      box = (
        <div className={`cv-gen-box is-draft${promptText ? ' has-prompt' : ''}`} style={boxStyle}>
          {promptText && <p className="cv-gen-draft-prompt" title={promptText}>{promptText}</p>}
          <div className="cv-gen-try">
            <p className="cv-gen-try-head">尝试：</p>
            {shownTips.map((t) => (
              <span key={t.label} className="cv-gen-try-row" aria-hidden="true">{t.icon}<span className="cv-gen-try-label">{t.label}</span></span>
            ))}
          </div>
        </div>
      );
    } else if (status === 'queued' || status === 'processing') {
      box = (
        <div className="cv-gen-box is-busy" style={boxStyle}>
          <div className="cv-gen-shimmer" />
          <div className="cv-gen-progress">
            <Spinner size={22} />
            <span className="cv-gen-pct">{progress}%</span>
            <span className="cv-gen-stage">{stage}</span>
          </div>
        </div>
      );
    } else if (status === 'succeeded') {
      box = node.type === 'video_gen' ? (
        <div className="cv-gen-box is-result is-video" style={boxStyle}>
          {node.videoUrl
            ? <video className="cv-gen-video" src={node.videoUrl} poster={node.thumbUrl || undefined} controls playsInline preload="metadata" />
            : <div className="cv-gen-draft-inner"><Clapperboard size={26} /><span>视频地址缺失</span></div>}
        </div>
      ) : (
        showPano ? (
          <div className="cv-pano-box">
            <CvPanoramaViewer url={panoramaUrl} ariaLabel={node.name || node.title || '360° 全景图'} />
            {expandBtn()}
          </div>
        ) : (
          <div className="cv-gen-box is-result" style={boxStyle}>
            {(node.imageUrl || node.thumbUrl)
              ? <img className="cv-gen-img" src={node.imageUrl || node.thumbUrl} alt={node.prompt || '生成结果'} draggable={false} />
              : <div className="cv-gen-draft-inner"><ImageIcon size={26} /><span>图片地址缺失</span></div>}
          </div>
        )
      );
    } else if (status === 'failed') {
      box = (
        <div className="cv-gen-box is-failed" style={boxStyle}>
          <AlertTriangle size={24} />
          <span className="cv-gen-fail-title">生成失败</span>
          <p className="cv-gen-error">{node.genError || '任务执行失败，请稍后重试'}</p>
          <button type="button" className="cv-btn cv-btn-primary cv-gen-retry" onClick={(e) => { e.stopPropagation(); onRetry(node.id); }}>
            <RotateCcw size={13} /><span>重试</span>
          </button>
        </div>
      );
    } else {
      box = (
        <div className="cv-gen-box is-canceled" style={boxStyle}>
          <span className="cv-gen-canceled-label">已取消</span>
        </div>
      );
    }

    return (
      <>
        {box}
        {status !== 'draft' && promptText && <p className="cv-gen-prompt" title={promptText}>{promptText}</p>}
        {meta && <div className="cv-gen-foot"><span className="cv-gen-meta">{meta}</span></div>}
        {status === 'succeeded' && (
          <div className="cv-gen-actions">
            <button type="button" className="cv-gen-act" onClick={(e) => { e.stopPropagation(); onUseAsRef(node.id); }}>
              <ImagePlus size={13} /><span>用作参考</span>
            </button>
            <button type="button" className="cv-gen-act" disabled={busy || Boolean(node.assetId)} onClick={(e) => { e.stopPropagation(); onSaveAsset(node.id); }}>
              {busy ? <Spinner size={12} /> : <BookmarkPlus size={13} />}<span>{node.assetId ? '已入库' : '保存到资产库'}</span>
            </button>
            <button type="button" className="cv-gen-act" onClick={(e) => { e.stopPropagation(); onRetry(node.id); }}>
              <RefreshCw size={13} /><span>重新生成</span>
            </button>
          </div>
        )}
        {canRegen && status !== 'succeeded' && (
          <div className="cv-gen-actions">
            <button type="button" className="cv-gen-act" onClick={(e) => { e.stopPropagation(); onRetry(node.id); }}>
              <RefreshCw size={13} /><span>重新生成</span>
            </button>
          </div>
        )}
      </>
    );
  };

  const cls = ['cv-node', `cv-node-${node.type}`, isPanorama ? 'is-panorama' : '', selected ? 'is-selected' : '', linking ? 'is-linking' : ''].filter(Boolean).join(' ');
  const labelText = nodeLabel(node.type);
  const labelTitle = node.name || node.title || labelText;

  return (
    <div
      ref={rootRef}
      className={cls}
      style={{ left: node.x, top: node.y, width: nodeWidth(node.type), zIndex: selected ? 5 : 1 }}
      data-node-id={node.id}
      data-node-type={node.type}
      onPointerDown={(e) => { onHeaderPointerDown(e, node.id); }}
    >
      <div className="cv-node-label">
        <div className="cv-node-label-main" title={labelTitle} onPointerDown={(e) => onHeaderPointerDown(e, node.id)}>
          {headerIcon(node)}
          <span className="cv-node-label-text">{labelText}</span>
        </div>
        <span className="cv-node-label-acts">
          <button
            type="button"
            className="cv-node-act"
            title="创建副本"
            aria-label="创建副本"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onDuplicate(node.id); }}
          >
            <Copy size={15} />
          </button>
          <button
            type="button"
            className="cv-node-act is-danger"
            title="删除节点"
            aria-label="删除节点"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onDelete(node.id); }}
          >
            <Trash2 size={15} />
          </button>
        </span>
      </div>

      <div className="cv-node-card">{renderBody()}</div>

      <div className="cv-handle cv-handle-in" title="输入" aria-hidden="true">
        <Plus size={14} strokeWidth={2} />
      </div>
      <div
        className="cv-handle cv-handle-out"
        title="拖出连线到其他节点"
        onPointerDown={(e) => { e.stopPropagation(); onOutputPointerDown(e, node.id); }}
      >
        <Plus size={14} strokeWidth={2} />
      </div>
    </div>
  );
});

export default CvNode;
