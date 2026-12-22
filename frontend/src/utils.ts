import { GEN_STATUS } from './constants';

export function formatDateTime(iso?: string | null, withYear = false): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return withYear ? `${d.getFullYear()}-${date}` : date;
}

export function timeAgo(iso?: string | null): string {
  if (!iso) return '—';
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return '—';
  const diff = Date.now() - time;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 172800000) return '昨天';
  if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)} 天前`;
  return formatDateTime(iso);
}

export function formatFullDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function todayLabel(): string {
  const d = new Date();
  const week = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][d.getDay()];
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${week}`;
}

export function greeting(): string {
  const h = new Date().getHours();
  if (h < 6) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

export function formatDuration(duration?: number | null): string {
  if (!duration) return '—';
  if (duration < 60) return `${Math.round(duration * 10) / 10} 秒`;
  return `${Math.floor(duration / 60)} 分 ${Math.round(duration % 60)} 秒`;
}

export function elapsedLabel(ms?: number | null): string {
  if (!ms && ms !== 0) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} 秒`;
  return `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`;
}

export function formatBytes(bytes?: number | null): string {
  if (!bytes) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatMoney(value?: number | null): string {
  if (value === null || value === undefined) return '—';
  return `¥${Number(value).toFixed(2)}`;
}

export function formatCredits(n?: number | null): string {
  return Number(n || 0).toLocaleString('zh-CN');
}

export function creditsToYuan(credits?: number | null): string {
  return `¥${(Number(credits || 0) / 100).toFixed(2)}`;
}

export function statusLabel(status: string): string {
  return GEN_STATUS[status] || status;
}

// 'active' is not a generation status; it is what the server's `?status=` filter
// takes for "queued|submitting|processing". Callers pass the same literal for
// both, so the predicate has to agree or live rows look terminal and polling stops.
const ACTIVE_STATUSES = ['queued', 'submitting', 'processing', 'active'];

export function isActiveStatus(status: string): boolean {
  return ACTIVE_STATUSES.includes(status);
}

export function ratioValue(ratio?: string | null, fallback = '9:16'): { w: number; h: number } {
  const r = !ratio || ['自适应', 'adaptive', 'auto'].includes(ratio) ? fallback : ratio;
  const [w, h] = String(r).split(':').map(Number);
  if (!w || !h) return { w: 9, h: 16 };
  return { w, h };
}

export function aspectCss(ratio?: string | null, fallback = '9:16'): string {
  const { w, h } = ratioValue(ratio, fallback);
  return `${w} / ${h}`;
}

export function previewWidth(ratio?: string | null, fallback = '9:16', maxHeight = 460, maxWidth = 380): number {
  const { w, h } = ratioValue(ratio, fallback);
  return Math.min(maxWidth, Math.round(maxHeight * w / h));
}

export function shortPrompt(text: string, max = 64): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : clean;
}

export function categoryLabel(category?: string): string {
  return ({ character: '角色', scene: '场景', prop: '道具', voice: '音色', other: '其他' } as Record<string, string>)[category || ''] || '其他';
}

export async function copyText(text: string): Promise<void> {
  const value = String(text ?? '');
  if (!value) throw new Error('没有可复制的内容');
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Permission denied / sandboxed iframe: fall through to the selection copy.
    }
  }
  const el = document.createElement('textarea');
  el.value = value;
  el.setAttribute('readonly', '');
  el.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = document.getSelection();
  const previousRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i++) previousRanges.push(selection.getRangeAt(i));
  }
  document.body.appendChild(el);
  try {
    el.select();
    el.setSelectionRange(0, el.value.length);
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { copied = false; }
    if (!copied) throw new Error('浏览器不允许写入剪贴板');
  } finally {
    el.remove();
    if (previousFocus?.isConnected) {
      try { previousFocus.focus({ preventScroll: true }); } catch { /* element can no longer take focus */ }
    }
    if (selection) {
      selection.removeAllRanges();
      for (const range of previousRanges) {
        try { selection.addRange(range); } catch { /* range belonged to the temporary textarea */ }
      }
    }
  }
}

export function shallowEqualRecord(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (typeof a === 'object') {
    if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false;
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(bObj, key) || !jsonEqual(aObj[key], bObj[key])) return false;
    }
    return true;
  }
  return false;
}

// Reuses unchanged rows from the previous poll so memoized lists skip re-rendering.
export function mergeById<T extends { id: string | number }>(previous: T[], next: T[]): T[] {
  if (!previous.length) return next;
  const byId = new Map(previous.map((item) => [item.id, item]));
  let identical = previous.length === next.length;
  const merged = next.map((item, index) => {
    const old = byId.get(item.id);
    if (old && jsonEqual(old, item)) {
      if (identical && previous[index] !== old) identical = false;
      return old;
    }
    identical = false;
    return item;
  });
  return identical ? previous : merged;
}

export function episodeRoman(n: number): string {
  return String(n).padStart(2, '0');
}

// Structural minimum of any polled generation row (video or image). Kept loose so
// both row types satisfy it without a cast; only the rendered fields are named.
export interface GenerationRow {
  id: string | number;
  status?: string;
  progress?: number;
  stage?: string;
  updatedAt?: string;
  completedAt?: string | null;
  thumbUrl?: string;
  errorMessage?: string;
  elapsedMs?: number | null;
  logs?: readonly { at?: string; message?: string }[];
}

const EMPTY_LOGS: { at?: string; message?: string }[] = [];

/**
 * Cheap change signature for a polled generation list.
 *
 * Everything the studio pages render is folded into one string so a poll that
 * returns byte-identical rows can skip `setState` (and therefore the whole tree
 * render) instead of comparing objects field by field. `fields` are the
 * extra per-row values a given page renders; the shared core (status, progress,
 * stage, timestamps, media URLs, error, elapsed, last log line) is always
 * included. Order matters: two lists with the same rows in a different order
 * produce different signatures, which is what the callers want.
 */
export function generationListSignature(list: ReadonlyArray<GenerationRow>, fields: ReadonlyArray<string> = []): string {
  let sig = '';
  for (const row of list) {
    const logs = (row.logs as { at?: string; message?: string }[] | undefined) ?? EMPTY_LOGS;
    const last = logs.length ? logs[logs.length - 1] : null;
    sig += `${row.id}~${row.status}~${row.progress}~${row.stage}~${row.updatedAt}~${row.completedAt || ''}~${row.thumbUrl || ''}~${row.errorMessage || ''}~${row.elapsedMs ?? ''}~${logs.length}~${last ? `${last.at}:${last.message}` : ''}`;
    for (const field of fields) sig += `~${(row as unknown as Record<string, unknown>)[field] ?? ''}`;
    sig += '||';
  }
  return sig;
}
