// language: TypeScript, file: frontend/src/components/canvas/cvAlign.ts
// Pure alignment / equal-gap distribution math for canvas nodes. No DOM, no side effects.
import { estimateNodeHeight, nodeWidth } from './cvDoc';
import type { CanvasNode } from './cvTypes';

export type AlignMode = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom' | 'dist-h' | 'dist-v';

export const ALIGN_LABELS: Record<AlignMode, string> = {
  left: '左对齐',
  hcenter: '水平居中',
  right: '右对齐',
  top: '顶对齐',
  vcenter: '垂直居中',
  bottom: '底对齐',
  'dist-h': '水平等距分布',
  'dist-v': '垂直等距分布',
};

/** Canonical menu order: six edge/center alignments, then the two distributions. */
export const ALIGN_MODES: AlignMode[] = ['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom', 'dist-h', 'dist-v'];

export const ALIGN_MIN_COUNT = 2;
export const DISTRIBUTE_MIN_COUNT = 3;

export function isDistributeMode(mode: AlignMode): boolean {
  return mode === 'dist-h' || mode === 'dist-v';
}

export function minCountFor(mode: AlignMode): number {
  return isDistributeMode(mode) ? DISTRIBUTE_MIN_COUNT : ALIGN_MIN_COUNT;
}

interface Box {
  node: CanvasNode;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Round to integer px, normalising -0 to 0 so results serialise cleanly. */
function roundPx(v: number): number {
  const r = Math.round(v);
  return r === 0 ? 0 : r;
}

function boxOf(node: CanvasNode): Box {
  return { node, x: node.x, y: node.y, w: nodeWidth(node.type), h: estimateNodeHeight(node) };
}

/** Selected nodes in first-appearance order: ids are de-duplicated and unknown ids dropped. */
function pickSelected(nodes: CanvasNode[], ids: string[]): Box[] {
  const byId = new Map<string, CanvasNode>();
  for (const n of nodes) {
    if (!byId.has(n.id)) byId.set(n.id, n);
  }
  const seen = new Set<string>();
  const picked: Box[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (node) picked.push(boxOf(node));
  }
  return picked;
}

// Equal *boundary* gaps: the first and last nodes stay put (in sorted order along the axis), every
// adjacent pair of boxes ends up with the same edge-to-edge gap. The gap may be negative (overlap).
function distributeAlong(axis: 'x' | 'y', boxes: Box[]): Record<string, { x: number; y: number }> {
  const startOf = (b: Box): number => (axis === 'x' ? b.x : b.y);
  const sizeOf = (b: Box): number => (axis === 'x' ? b.w : b.h);
  const centerOf = (b: Box): number => (axis === 'x' ? b.x + b.w / 2 : b.y + b.h / 2);

  // Node order in the doc is irrelevant: sort by leading edge, then centre, then id for a stable tie-break.
  const sorted = [...boxes].sort((a, b) => {
    const d = startOf(a) - startOf(b);
    if (d !== 0) return d;
    const c = centerOf(a) - centerOf(b);
    if (c !== 0) return c;
    return a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0;
  });

  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const totalSpan = startOf(last) + sizeOf(last) - startOf(first);
  let sumSize = 0;
  for (const b of sorted) sumSize += sizeOf(b);
  const gap = (totalSpan - sumSize) / (sorted.length - 1);

  const out: Record<string, { x: number; y: number }> = {};
  // Accumulate exactly and round only at output, so first/last land on their original coordinates and
  // the rounding error never drifts the tail away from the anchor.
  let cursor = startOf(first);
  for (const b of sorted) {
    const pos = roundPx(cursor);
    out[b.node.id] = axis === 'x' ? { x: pos, y: b.node.y } : { x: b.node.x, y: pos };
    cursor += sizeOf(b) + gap;
  }
  return out;
}

/**
 * Compute new positions for the selected nodes.
 * - Align modes need >= 2 selected nodes and use the selection's overall bounding box as the reference.
 *   The axis not being aligned is passed through untouched.
 * - Distribution modes need >= 3 selected nodes; the moved axis is rounded to integer px.
 * Returns {} when there are too few existing selected nodes (or an unknown mode is passed).
 */
export function computeAlign(nodes: CanvasNode[], ids: string[], mode: AlignMode): Record<string, { x: number; y: number }> {
  if (!isDistributeMode(mode) && !['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom'].includes(mode)) return {};
  const boxes = pickSelected(nodes, ids);
  if (boxes.length < minCountFor(mode)) return {};

  if (mode === 'dist-h') return distributeAlong('x', boxes);
  if (mode === 'dist-v') return distributeAlong('y', boxes);

  let minLeft = Infinity;
  let maxRight = -Infinity;
  let minTop = Infinity;
  let maxBottom = -Infinity;
  for (const b of boxes) {
    if (b.x < minLeft) minLeft = b.x;
    if (b.x + b.w > maxRight) maxRight = b.x + b.w;
    if (b.y < minTop) minTop = b.y;
    if (b.y + b.h > maxBottom) maxBottom = b.y + b.h;
  }
  const centerX = (minLeft + maxRight) / 2;
  const centerY = (minTop + maxBottom) / 2;

  const out: Record<string, { x: number; y: number }> = {};
  for (const b of boxes) {
    let nx = b.x;
    let ny = b.y;
    switch (mode) {
      case 'left':
        nx = roundPx(minLeft);
        break;
      case 'hcenter':
        nx = roundPx(centerX - b.w / 2);
        break;
      case 'right':
        nx = roundPx(maxRight - b.w);
        break;
      case 'top':
        ny = roundPx(minTop);
        break;
      case 'vcenter':
        ny = roundPx(centerY - b.h / 2);
        break;
      case 'bottom':
        ny = roundPx(maxBottom - b.h);
        break;
      default:
        break;
    }
    out[b.node.id] = { x: nx, y: ny };
  }
  return out;
}

/** True when the selection holds enough existing nodes for the mode: 2 for align, 3 for distribute. */
export function canAlign(ids: string[], nodes: CanvasNode[], mode: AlignMode): boolean {
  const existing = new Set<string>();
  for (const n of nodes) existing.add(n.id);
  const seen = new Set<string>();
  let count = 0;
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (existing.has(id)) count += 1;
  }
  return count >= minCountFor(mode);
}
