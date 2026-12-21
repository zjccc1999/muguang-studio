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

export function isActiveStatus(status: string): boolean {
  return ['queued', 'submitting', 'processing'].includes(status);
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

export function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      document.body.removeChild(el);
      resolve();
    } catch (e) { reject(e); }
  });
}

export function episodeRoman(n: number): string {
  return String(n).padStart(2, '0');
}
