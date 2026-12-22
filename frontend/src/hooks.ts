import { useCallback, useEffect, useMemo, useRef, useState, type DependencyList } from 'react';
import { api } from './api';
import { startVisibilityPolling, type PollingFlight, type PollingOptions } from './components/polling';

export function useDebounced<T>(value: T, delay = 350): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

export function useClickOutside<T extends HTMLElement>(onOutside: () => void) {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    function handler(event: MouseEvent | TouchEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) onOutside();
    }
    document.addEventListener('mousedown', handler);
    document.addEventListener('touchstart', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [onOutside]);
  return ref;
}

export function usePolling(callback: (signal: AbortSignal) => void | Promise<void>, delay: number | null, dependencies: DependencyList = [], options: PollingOptions = {}) {
  const saved = useRef({ callback, onError: options.onError });
  const flight = useRef<PollingFlight>({ current: null });
  useEffect(() => { saved.current = { callback, onError: options.onError }; });
  useEffect(() => {
    if (delay === null || !Number.isFinite(delay) || delay <= 0) return;
    return startVisibilityPolling(
      (signal) => saved.current.callback(signal),
      delay,
      { immediate: options.immediate, onError: (error) => saved.current.onError?.(error) },
      flight.current
    );
  }, [delay, options.immediate, ...dependencies]);
}

// Monotonic ticket shared by debounced effects, manual refreshes and polling so a
// slow response can never overwrite a newer filter or project.
export function useRequestSeq() {
  const sequence = useRef(0);
  const begin = useCallback(() => ++sequence.current, []);
  const isLatest = useCallback((ticket: number) => ticket === sequence.current, []);
  return useMemo(() => ({ begin, isLatest }), [begin, isLatest]);
}

export interface AsyncBusy {
  /** True while the wrapped action may still be awaiting; safe to bind to `disabled`. */
  busy: boolean;
  /**
   * Runs `action` unless another run is already in flight. The ref guard flips
   * synchronously, so a double click inside one frame cannot start twice — the
   * `busy` state alone is one React batch too late for that.
   */
  run: (action: () => Promise<void>) => Promise<void>;
}

// The "synchronously guarded async action" idiom, which every admin CRUD handler
// and every studio submit button previously re-implemented by hand.
export function useAsyncBusy(): AsyncBusy {
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);
  return useMemo(() => ({ busy, run }), [busy, run]);
}

/**
 * IP → { location, isp } table backed by `/admin/ip-lookup`.
 *
 * The address list is capped and deduplicated before it is used as the effect
 * key, so a 200-row log table re-queries only when a genuinely new address
 * appears — not on every poll that merely reorders rows. Every failure is
 * swallowed: the table is decoration, never load-bearing.
 *
 * Must only be called from components that render for admins; the endpoint is
 * admin-scoped and 403s for creators (the error is intentionally silent).
 */
export function useIpGeo(ips: ReadonlyArray<string | null | undefined>, limit = 40): Record<string, IpGeoEntry> {
  const [geo, setGeo] = useState<Record<string, IpGeoEntry>>({});
  const key = useMemo(() => {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const ip of ips) {
      if (!ip || seen.has(ip)) continue;
      seen.add(ip);
      unique.push(ip);
      if (unique.length >= limit) break;
    }
    return unique.join(',');
  }, [ips, limit]);
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const controller = new AbortController();
    api<{ results: Record<string, IpGeoEntry> }>(`/admin/ip-lookup?ips=${encodeURIComponent(key)}`, { signal: controller.signal })
      .then((r) => { if (alive) setGeo(r.results || {}); })
      .catch(() => { if (alive) setGeo((prev) => (Object.keys(prev).length ? {} : prev)); });
    return () => { alive = false; controller.abort(); };
  }, [key]);
  return geo;
}

export interface IpGeoEntry {
  location?: string;
  isp?: string;
  sources?: Record<string, { location?: string; error?: string } | undefined>;
}
