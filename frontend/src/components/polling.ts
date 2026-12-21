export interface PollingFlight { current: Promise<void> | null; }
export interface PollingOptions { immediate?: boolean; onError?: (error: unknown) => void; }

// The shared flight also serializes old and new effects when their dependencies change.
export function startVisibilityPolling(
  callback: (signal: AbortSignal) => void | Promise<void>,
  delay: number,
  options: PollingOptions = {},
  flight: PollingFlight = { current: null }
): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let running = false;

  function clearTimer() {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
  }

  function schedule() {
    if (!stopped && !document.hidden) timer = window.setTimeout(tick, delay);
  }

  async function tick() {
    clearTimer();
    if (stopped || running || document.hidden) return;
    running = true;
    try {
      if (flight.current) await flight.current.catch(() => {});
      if (stopped || document.hidden) return;
      const pending = Promise.resolve().then(() => callback(controller.signal));
      flight.current = pending;
      try { await pending; }
      finally { if (flight.current === pending) flight.current = null; }
    } catch (error) {
      if (!controller.signal.aborted) options.onError?.(error);
    } finally {
      running = false;
      schedule();
    }
  }

  function onVisibilityChange() {
    clearTimer();
    if (!document.hidden) void tick();
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  if (options.immediate) void tick(); else schedule();
  return () => {
    stopped = true;
    clearTimer();
    controller.abort();
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
