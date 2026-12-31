// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvEdges.tsx
// Wires between node cards, matched to the reference canvas: thin light-gray midpoint cubic beziers that
// attach at the vertical center of each card (where the "+" ports sit), brightening to white on hover/selection.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import type { CanvasEdge, CanvasNode, TempLink } from './cvTypes';
import { estimateNodeHeight, nodeInputPoint, nodeOutputPoint } from './cvDoc';
import { getNodeHeight, getNodeHeightsVersion, subscribeNodeHeights } from './cvNodeMetrics';

export type { TempLink };

export interface CvEdgesProps {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  selectedEdgeId: string | null;
  tempLink: TempLink | null;
  onSelectEdge: (id: string | null) => void;
  onDeleteEdge: (id: string) => void;
}

// Reference edges are cubic beziers whose two control points share the horizontal midpoint of the span.
function curvePath(x1: number, y1: number, x2: number, y2: number): string {
  const mx = (x1 + x2) / 2;
  return `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
}

function centerY(node: CanvasNode): number {
  const h = getNodeHeight(node.id) ?? estimateNodeHeight(node);
  return node.y + h / 2;
}

type EdgeGeo = { id: string; d: string; mid: { x: number; y: number } };

export default function CvEdges({ nodes, edges, selectedEdgeId, tempLink, onSelectEdge, onDeleteEdge }: CvEdgesProps) {
  const heightsVersion = useSyncExternalStore(subscribeNodeHeights, getNodeHeightsVersion, getNodeHeightsVersion);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const hideTimer = useRef<number | null>(null);

  useEffect(() => () => { if (hideTimer.current !== null) window.clearTimeout(hideTimer.current); }, []);

  const byId = useMemo(() => {
    const map = new Map<string, CanvasNode>();
    for (const n of nodes) map.set(n.id, n);
    return map;
  }, [nodes]);

  const geometry = useMemo<EdgeGeo[]>(() => {
    const out: EdgeGeo[] = [];
    for (const e of edges) {
      const from = byId.get(e.from);
      const to = byId.get(e.to);
      if (!from || !to) continue;
      const x1 = nodeOutputPoint(from).x;
      const y1 = centerY(from);
      const x2 = nodeInputPoint(to).x;
      const y2 = centerY(to);
      out.push({ id: e.id, d: curvePath(x1, y1, x2, y2), mid: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 } });
    }
    return out;
    // heightsVersion is a deliberate dependency: the registry is mutable, the version bumps on every change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edges, byId, heightsVersion]);

  const tempPath = useMemo(() => {
    if (!tempLink) return null;
    const from = byId.get(tempLink.from);
    if (!from) return null;
    return curvePath(nodeOutputPoint(from).x, centerY(from), tempLink.x, tempLink.y);
  }, [tempLink, byId, heightsVersion]);

  const cancelHide = (): void => {
    if (hideTimer.current !== null) { window.clearTimeout(hideTimer.current); hideTimer.current = null; }
  };
  const scheduleHide = (): void => {
    cancelHide();
    hideTimer.current = window.setTimeout(() => { hideTimer.current = null; setHoverId(null); }, 160);
  };
  const showBtn = (id: string): boolean => id === hoverId || id === selectedEdgeId;

  return (
    <>
      <svg className="cv-edges" width="1" height="1" aria-hidden="true">
        {geometry.map((g) => {
          const isSelected = g.id === selectedEdgeId;
          const isHover = g.id === hoverId;
          return (
            <g key={g.id} className={`cv-edge${isSelected ? ' is-selected' : ''}${isHover ? ' is-hover' : ''}`}>
              <path className="cv-edge-line" d={g.d} fill="none" />
              <path
                className="cv-edge-hit"
                d={g.d}
                stroke="transparent"
                strokeWidth={16}
                fill="none"
                onPointerEnter={() => { cancelHide(); setHoverId(g.id); }}
                onPointerLeave={scheduleHide}
                onPointerDown={(e) => { e.stopPropagation(); onSelectEdge(g.id); }}
              />
            </g>
          );
        })}
        {tempPath && <path className="cv-edge-temp" d={tempPath} fill="none" />}
      </svg>
      <div className="cv-edge-btns">
        {geometry.filter((g) => showBtn(g.id)).map((g) => (
          <button
            key={g.id}
            type="button"
            className="cv-edge-del"
            style={{ left: g.mid.x, top: g.mid.y }}
            title="删除连线"
            aria-label="删除连线"
            onMouseEnter={cancelHide}
            onMouseLeave={scheduleHide}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onDeleteEdge(g.id); setHoverId(null); }}
          >
            <X size={12} />
          </button>
        ))}
      </div>
    </>
  );
}
