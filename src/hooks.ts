import { useEffect, useRef, useState, type DependencyList } from 'react';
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

export function useInterval(callback: () => void | Promise<void>, delay: number | null) {
  usePolling(callback, delay);
}

export function useDocumentTitle(title: string) {
  useEffect(() => {
    const prev = document.title;
    if (title) document.title = `${title} · 幕光 AI`;
    return () => { document.title = prev; };
  }, [title]);
}
