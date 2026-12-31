// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvGroupFrame.tsx
// Group frame around a set of nodes: bounds are derived from member node rects, the header selects/drags the
// whole group, and the header actions ungroup or delete it.
import { useMemo } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useSyncExternalStore } from 'react';
import { Group as GroupIcon, Trash2, Ungroup } from 'lucide-react';
import type { CanvasGroup, CanvasNode } from './cvTypes';
import { estimateNodeHeight, nodeWidth } from './cvDoc';
import { getNodeHeight, getNodeHeightsVersion, subscribeNodeHeights } from './cvNodeMetrics';
import '../../styles/canvas-groups.css';

export const GROUP_PAD_X = 28;
export const GROUP_PAD_TOP = 56;
export const GROUP_PAD_BOTTOM = 30;

interface CvGroupFrameProps {
  group: CanvasGroup;
  nodes: CanvasNode[];
  selected: boolean;
  onSelect: (id: string) => void;
  onHeaderPointerDown: (e: ReactPointerEvent<HTMLDivElement>, id: string) => void;
  onUngroup: (id: string) => void;
  onDelete: (id: string) => void;
}

function CvGroupFrame({ group, nodes, selected, onSelect, onHeaderPointerDown, onUngroup, onDelete }: CvGroupFrameProps) {
  const heightsVersion = useSyncExternalStore(subscribeNodeHeights, getNodeHeightsVersion);
  const bounds = useMemo(() => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const members = new Set(group.memberIds);
    for (const n of nodes) {
      if (!members.has(n.id)) continue;
      const w = nodeWidth(n.type);
      const h = getNodeHeight(n.id) ?? estimateNodeHeight(n);
      minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + w); maxY = Math.max(maxY, n.y + h);
    }
    if (!Number.isFinite(minX)) return null;
    return {
      x: minX - GROUP_PAD_X,
      y: minY - GROUP_PAD_TOP,
      w: maxX - minX + GROUP_PAD_X * 2,
      h: maxY - minY + GROUP_PAD_TOP + GROUP_PAD_BOTTOM,
    };
    // heightsVersion is read through getNodeHeight above; it must invalidate the cached bounds when measured heights change.
  }, [group.memberIds, nodes, heightsVersion]);
  if (!bounds) return null;
  return (
    <div
      className={`cv-group${selected ? ' is-selected' : ''}`}
      style={{ left: bounds.x, top: bounds.y, width: bounds.w, height: bounds.h }}
      data-group-id={group.id}
    >
      <div
        className="cv-group-head"
        title="拖动移动整个分组，点击选中分组"
        onPointerDown={(e) => onHeaderPointerDown(e, group.id)}
      >
        <GroupIcon size={15} />
        <span className="cv-group-title">{group.title}</span>
        <span className="cv-group-count">{group.memberIds.length} 个节点</span>
        <span className="cv-group-acts">
          <button
            type="button"
            title="取消编组（保留节点）"
            aria-label="取消编组"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onUngroup(group.id); }}
          >
            <Ungroup size={14} />
          </button>
          <button
            type="button"
            className="is-danger"
            title="删除分组及组内节点"
            aria-label="删除分组"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onDelete(group.id); }}
          >
            <Trash2 size={14} />
          </button>
        </span>
      </div>
    </div>
  );
}

export default CvGroupFrame;
