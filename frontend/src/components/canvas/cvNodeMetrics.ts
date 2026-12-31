// language: TypeScript, file: frontend/src/components/canvas/cvNodeMetrics.ts
// Live card heights per node id. CvNode reports its rendered height so CvEdges can anchor wires at the
// real vertical center of each card (labels float above the card, handles sit at top: 50%).

type Listener = () => void;

const heights = new Map<string, number>();
const listeners = new Set<Listener>();
let version = 0;

function emit(): void {
  version += 1;
  for (const l of listeners) l();
}

export function reportNodeHeight(id: string, height: number): void {
  const h = Math.round(height);
  if (!id || !isFinite(h) || h <= 0) return;
  if (heights.get(id) === h) return;
  heights.set(id, h);
  emit();
}

export function removeNodeHeight(id: string): void {
  if (heights.delete(id)) emit();
}

export function getNodeHeight(id: string): number | undefined {
  return heights.get(id);
}

export function subscribeNodeHeights(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getNodeHeightsVersion(): number {
  return version;
}
