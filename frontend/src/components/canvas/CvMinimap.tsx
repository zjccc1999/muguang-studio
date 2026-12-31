// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvMinimap.tsx
// Bottom-right minimap (inspired by tigerowo/infinite-canvas): overview of every node, current viewport frame, click / drag to jump.
import { memo, useCallback, useMemo, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Map as MapIcon } from 'lucide-react';
import type { CanvasNode, Viewport } from './cvTypes';
import { estimateNodeHeight, isGenNodeType, nodeWidth } from './cvDoc';
import { getNodeHeight } from './cvNodeMetrics';
import '../../styles/canvas-minimap.css';

interface CvMinimapProps {
  nodes: CanvasNode[];
  viewport: Viewport;
  onJump: (wx: number, wy: number) => void;
}

const MAP_W = 190;
const MAP_H = 120;
const PAD = 10;

function CvMinimap({ nodes, viewport, onJump }: CvMinimapProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const zoom = viewport.zoom || 1;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const view = { x: -viewport.x / zoom, y: -viewport.y / zoom, w: vw / zoom, h: vh / zoom };

  const rects = useMemo(() => nodes.map((n) => {
    const h = getNodeHeight(n.id) ?? estimateNodeHeight(n);
    return { id: n.id, type: n.type, x: n.x, y: n.y, w: nodeWidth(n.type), h };
  }), [nodes]);

  const bounds = useMemo(() => {
    let minX = view.x, minY = view.y, maxX = view.x + view.w, maxY = view.y + view.h;
    for (const r of rects) {
      minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
    }
    return { minX, minY, maxX, maxY };
  }, [rects, view.x, view.y, view.w, view.h]);

  const bw = Math.max(1, bounds.maxX - bounds.minX);
  const bh = Math.max(1, bounds.maxY - bounds.minY);
  const scale = Math.min((MAP_W - PAD * 2) / bw, (MAP_H - PAD * 2) / bh);
  const ox = (MAP_W - bw * scale) / 2 - bounds.minX * scale;
  const oy = (MAP_H - bh * scale) / 2 - bounds.minY * scale;

  const jump = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const r = boxRef.current?.getBoundingClientRect();
    if (!r) return;
    onJump((e.clientX - r.left - ox) / scale, (e.clientY - r.top - oy) / scale);
  };

  return (
    <div
      className="cv-minimap"
      ref={boxRef}
      onPointerDown={(e) => { e.stopPropagation(); if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); jump(e); }}
      onPointerMove={(e) => { if (e.buttons === 1) jump(e); }}
      title="小地图：点击或拖动定位视口"
      aria-label="画布小地图"
    >
      <div className="cv-minimap-tag"><MapIcon size={11} aria-hidden="true" /><span>小地图</span></div>
      {rects.map((r) => (
        <div
          key={r.id}
          className={`cv-minimap-node${r.type === 'text' ? ' is-text' : ''}${isGenNodeType(r.type) ? ' is-gen' : ''}`}
          style={{ left: r.x * scale + ox, top: r.y * scale + oy, width: Math.max(2, r.w * scale), height: Math.max(2, r.h * scale) }}
        />
      ))}
      <div
        className="cv-minimap-view"
        style={{ left: view.x * scale + ox, top: view.y * scale + oy, width: view.w * scale, height: view.h * scale }}
      />
    </div>
  );
}

// Skip re-rendering the (up to N) minimap bars when CanvasPage re-renders for unrelated state
// (polling ticks, selection, drawer toggles). `onJump` is read through a ref so an inline parent
// arrow never goes stale.
export default memo(function CvMinimapMemo(props: CvMinimapProps) {
  const jumpRef = useRef(props.onJump);
  jumpRef.current = props.onJump;
  const onJump = useCallback((wx: number, wy: number) => { jumpRef.current(wx, wy); }, []);
  return <CvMinimap nodes={props.nodes} viewport={props.viewport} onJump={onJump} />;
});
