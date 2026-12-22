export interface PollingFlight { current: Promise<void> | null; }
export interface PollingOptions { immediate?: boolean; onError?: (error: unknown) => void; }

// A round that rejects immediately (server down, DNS failure, offline) is re-armed
// on a backoff instead of the normal cadence, so one poll slot cannot become a
// tight retry loop. 8x the configured delay is the ceiling.
const MAX_BACKOFF_EXPONENT = 3;
const MAX_BACKOFF_MULTIPLIER = 8;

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
  let failures = 0;

  function clearTimer() {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
  }

  function schedule(delayMs = delay) {
    if (!stopped && !document.hidden) timer = window.setTimeout(tick, delayMs);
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
      try {
        await pending;
        // A successful round clears the streak; backoff only tracks consecutive failures.
        failures = 0;
      } finally { if (flight.current === pending) flight.current = null; }
    } catch (error) {
      if (!controller.signal.aborted) options.onError?.(error);
    } finally {
      running = false;
      if (stopped) return;
      failures = Math.min(failures + 1, MAX_BACKOFF_EXPONENT);
      schedule(failures === 1 ? delay : Math.min(delay * 2 ** (failures - 1), delay * MAX_BACKOFF_MULTIPLIER));
    }
  }

  function onVisibilityChange() {
    clearTimer();
    // Coming back to the tab is an explicit "fetch now": reset the streak so a
    // previously failing endpoint is retried at full cadence, not mid-backoff.
    if (!document.hidden) { failures = 0; void tick(); }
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
