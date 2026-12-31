// language: TypeScript, file: frontend/src/components/canvas/cvSnap.ts
// Alignment snapping for node / group drags: nearest edges and centres within a world-pixel threshold.

export interface SnapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnapResult {
  dx: number;
  dy: number;
  v: number[];
  h: number[];
}

const axesX = (r: SnapRect): number[] => [r.x, r.x + r.w / 2, r.x + r.w];
const axesY = (r: SnapRect): number[] => [r.y, r.y + r.h / 2, r.y + r.h];

function nearest(moving: number[], targets: number[], threshold: number): number {
  let best = 0;
  let bestDist = threshold + 1e-9;
  for (const m of moving) {
    for (const t of targets) {
      const d = t - m;
      const a = Math.abs(d);
      if (a <= threshold && a < bestDist) { bestDist = a; best = d; }
    }
  }
  return best;
}

function hits(moving: number[], targets: number[]): number[] {
  const out: number[] = [];
  for (const m of moving) {
    for (const t of targets) {
      if (Math.abs(t - m) < 0.01 && !out.some((v) => Math.abs(v - t) < 0.01)) out.push(t);
    }
  }
  return out;
}

export function snapMove(moving: SnapRect, statics: SnapRect[], threshold: number): SnapResult {
  const tx: number[] = [];
  const ty: number[] = [];
  for (const s of statics) { tx.push(...axesX(s)); ty.push(...axesY(s)); }
  const dx = tx.length ? nearest(axesX(moving), tx, threshold) : 0;
  const dy = ty.length ? nearest(axesY(moving), ty, threshold) : 0;
  const snapped: SnapRect = { x: moving.x + dx, y: moving.y + dy, w: moving.w, h: moving.h };
  return { dx, dy, v: tx.length && dx ? hits(axesX(snapped), tx) : [], h: ty.length && dy ? hits(axesY(snapped), ty) : [] };
}
