// language: TypeScript, file: frontend/src/components/canvas/cvNodeMetrics.ts
// Live card heights per node id. CvNode reports its rendered height so CvEdges can anchor wires at the
// real vertical center of each card (labels float above the card, handles sit at top: 50%).

type Listener = () => void;

const heights = new Map<string, number>();
const listeners = new Set<Listener>();
let version = 0;
let notifyScheduled = false;

function flushListeners(): void {
  notifyScheduled = false;
  // Snapshot: a listener may unsubscribe synchronously while we iterate.
  for (const l of Array.from(listeners)) l();
}

function emit(): void {
  version += 1;
  // ResizeObserver + per-node layout effects report in bursts (N reports on mount, several per drag frame).
  // Coalesce subscriber wake-ups into one microtask so every consumer (CvEdges, CvGroupFrame) re-renders
  // at most once per burst, still before the browser paints.
  if (notifyScheduled) return;
  notifyScheduled = true;
  queueMicrotask(flushListeners);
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
