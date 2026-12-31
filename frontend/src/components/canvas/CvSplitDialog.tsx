// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvSplitDialog.tsx
// Canvas image-split dialog. Portalled dark modal with an interactive grid overlay; exports every
// selected cell as a native-resolution PNG File cut from the (optionally trimmed) source image.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactElement, ReactPortal, SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, Grid2x2, Loader2, Minus, Plus, X } from 'lucide-react';

export type CvSplitDialogProps = {
  open: boolean;
  src: string;
  filename?: string;
  busy?: boolean;
  onClose: () => void;
  onConfirm: (files: File[]) => void; // selected cell images as PNG files, row-major
};

const MIN_GRID = 1;
const MAX_GRID = 8;
const MAX_CELLS = 64;
const GRID_PRESETS = [2, 3, 4, 5] as const;
const TRIM_MAX = 15;
const TRIM_STEP = 0.5;

type PreviewState = 'loading' | 'ready' | 'error';

interface LoadedImage {
  img: HTMLImageElement;
  /** Object URL we created for this load, revoked by the caller once done. */
  object_url: string | null;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

function clamp_grid(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return clamp(Math.round(value), MIN_GRID, MAX_GRID);
}

function parse_trim(text: string): number {
  const n = Number.parseFloat(text);
  if (!Number.isFinite(n)) return 0;
  return clamp(n, 0, TRIM_MAX);
}

function all_cells(rows: number, cols: number): Set<number> {
  const total = rows * cols;
  const next = new Set<number>();
  for (let i = 0; i < total; i++) next.add(i);
  return next;
}

function file_base(filename: string | undefined): string {
  const raw = (filename ?? '').split(/[\\/]/).pop() ?? '';
  const no_ext = raw.replace(/\.[^.]+$/, '');
  const cleaned = no_ext.replace(/[\\/:*?"<>|]/g, '_').trim();
  return cleaned || 'image';
}

function on_abort_or_error(img: HTMLImageElement, callback: () => void): void {
  img.onerror = callback;
  img.onabort = callback;
}

/** Loads an image with `crossOrigin='anonymous'` first; on error retries without it. */
function load_image_plain(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (!src) {
      reject(new Error('empty src'));
      return;
    }
    const attempt = (use_cors: boolean): void => {
      const img = new Image();
      if (use_cors) img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          reject(new Error('image has no dimensions'));
          return;
        }
        const finish = (): void => { resolve(img); };
        if (typeof img.decode === 'function') {
          img.decode().then(finish, finish);
        } else {
          finish();
        }
      };
      on_abort_or_error(img, () => {
        if (use_cors) {
          attempt(false);
        } else {
          reject(new Error('image load failed'));
        }
      });
      img.src = src;
    };
    attempt(true);
  });
}

/**
 * Loads an image that is safe to draw into an export canvas. Tries CORS-enabled first; if that is
 * refused, fetches the bytes as a blob and loads them through an object URL (same-origin, so the
 * canvas stays untainted). The final fallback is a plain load, which may still taint the canvas.
 */
async function load_image_for_export(src: string): Promise<LoadedImage> {
  try {
    const img = await load_image_plain(src);
    // A CORS-refused source falls through to the plain retry inside load_image_plain; detect that
    // case by re-checking whether a crossOrigin load would have succeeded — cheap probe via fetch.
    if (img.crossOrigin === 'anonymous') return { img, object_url: null };
    throw new Error('loaded without CORS');
  } catch {
    /* fall through to blob path */
  }

  try {
    const res = await fetch(src, { mode: 'cors', credentials: 'omit' });
    if (!res.ok) throw new Error(`fetch failed: ${res.status}`);
    const blob = await res.blob();
    const object_url = URL.createObjectURL(blob);
    try {
      const img = await load_image_plain(object_url);
      img.crossOrigin = 'anonymous';
      return { img, object_url };
    } catch (err) {
      URL.revokeObjectURL(object_url);
      throw err;
    }
  } catch {
    /* fall through to plain load */
  }

  const img = await load_image_plain(src);
  return { img, object_url: null };
}

function to_png_blob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('canvas.toBlob returned null'));
      }, 'image/png');
    } catch (err) {
      reject(err instanceof Error ? err : new Error('canvas.toBlob threw'));
    }
  });
}

const stop_bubble = (e: SyntheticEvent): void => {
  e.stopPropagation();
};

// ───────────────────────── inner dialog (mounted only while open) ─────────────────────────

type InnerProps = Omit<CvSplitDialogProps, 'open'>;

function SplitDialogInner({ src, filename, busy = false, onClose, onConfirm }: InnerProps): ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const exportingRef = useRef(false);
  const mountedRef = useRef(true);
  const url_ref = useRef<Set<string>>(new Set());

  const [rows, setRows] = useState<number>(2);
  const [cols, setCols] = useState<number>(2);
  const [selected, setSelected] = useState<Set<number>>(() => all_cells(2, 2));
  const [trimOn, setTrimOn] = useState<boolean>(false);
  const [trimText, setTrimText] = useState<string>('2');
  const [exporting, setExporting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState>('loading');

  const locked = busy === true || exporting;

  // Fresh state whenever the source changes (open→true remounts the whole inner component).
  useEffect(() => {
    setRows(2);
    setCols(2);
    setSelected(all_cells(2, 2));
    setTrimOn(false);
    setTrimText('2');
    setError(null);
    setExporting(false);
    exportingRef.current = false;
    setPreview('loading');
  }, [src]);

  useEffect(() => {
    mountedRef.current = true;
    const urls = url_ref.current;
    return () => {
      mountedRef.current = false;
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.clear();
    };
  }, []);

  // Move focus into the dialog on mount; hand it back on unmount when the trigger is still alive.
  useEffect(() => {
    const previous = document.activeElement;
    restoreRef.current = previous instanceof HTMLElement ? previous : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      const target = restoreRef.current;
      restoreRef.current = null;
      if (!target || !target.isConnected) return;
      if (target.closest('.cv-split-mask')) return;
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* focus hand-back is best effort */
      }
    };
  }, []);

  const busyRef = useRef(busy === true);
  busyRef.current = busy === true;

  const request_close = useCallback((): void => {
    if (busyRef.current || exportingRef.current) return;
    onClose();
  }, [onClose]);

  // Keyboard ownership: ESC closes, everything else is kept from reaching canvas shortcuts.
  useEffect(() => {
    const on_key_down = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        request_close();
        return;
      }
      e.stopPropagation();
    };
    const on_key_up = (e: KeyboardEvent): void => {
      e.stopPropagation();
    };
    window.addEventListener('keydown', on_key_down, true);
    window.addEventListener('keyup', on_key_up, true);
    return () => {
      window.removeEventListener('keydown', on_key_down, true);
      window.removeEventListener('keyup', on_key_up, true);
    };
  }, [request_close]);

  const apply_grid = useCallback((next_rows: number, next_cols: number): void => {
    if (exportingRef.current || busyRef.current) return;
    const r = clamp_grid(next_rows, MIN_GRID);
    const c = clamp_grid(next_cols, MIN_GRID);
    if (r * c > MAX_CELLS) return;
    setError(null);
    setRows(r);
    setCols(c);
    setSelected(all_cells(r, c));
  }, []);

  const toggle_cell = useCallback((index: number): void => {
    if (exportingRef.current || busyRef.current) return;
    setError(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }, []);

  const clear_selection = useCallback((): void => {
    if (exportingRef.current || busyRef.current) return;
    setError(null);
    setSelected(new Set<number>());
  }, []);

  const select_all = useCallback((): void => {
    if (exportingRef.current || busyRef.current) return;
    setError(null);
    setSelected(all_cells(rows, cols));
  }, [rows, cols]);

  const total_cells = rows * cols;
  const selected_indices = Array.from(selected).filter((i) => i >= 0 && i < total_cells).sort((a, b) => a - b);
  const selected_count = selected_indices.length;
  const trim_active = trimOn === true;
  const trim_pct = trim_active ? parse_trim(trimText) : 0;

  const handle_mask_pointer_down = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.stopPropagation();
    if (e.target === e.currentTarget) {
      // Backdrop click closes unless a job is in flight.
      e.preventDefault();
      if (!busyRef.current && !exportingRef.current) onClose();
    }
  };

  const handle_confirm = async (): Promise<void> => {
    if (exportingRef.current || busyRef.current) return;
    if (rows * cols > MAX_CELLS) {
      setError('切分数量超过上限（最多 64 张）');
      return;
    }
    const indices = selected_indices;
    if (indices.length === 0) return;

    const local_rows = rows;
    const local_cols = cols;
    const local_trim = trim_pct;
    const base = file_base(filename);

    exportingRef.current = true;
    setExporting(true);
    setError(null);
    let created_url: string | null = null;
    try {
      const loaded = await load_image_for_export(src);
      created_url = loaded.object_url;
      if (created_url) url_ref.current.add(created_url);
      const img = loaded.img;
      const sw = img.naturalWidth || img.width;
      const sh = img.naturalHeight || img.height;
      if (!(sw > 0) || !(sh > 0)) throw new Error('image has no dimensions');

      const inset_x = sw * (local_trim / 100);
      const inset_y = sh * (local_trim / 100);
      const usable_w = sw - inset_x * 2;
      const usable_h = sh - inset_y * 2;
      if (!(usable_w >= 1) || !(usable_h >= 1)) throw new Error('trim leaves no drawable area');

      const files: File[] = [];
      for (const index of indices) {
        if (!mountedRef.current) return;
        const r = Math.floor(index / local_cols);
        const c = index % local_cols;
        if (r < 0 || r >= local_rows || c < 0 || c >= local_cols) continue;

        // Fractional source bounds rounded to native pixels; adjacent cells share the boundary.
        const x0 = Math.round(inset_x + (usable_w * c) / local_cols);
        const x1 = Math.round(inset_x + (usable_w * (c + 1)) / local_cols);
        const y0 = Math.round(inset_y + (usable_h * r) / local_rows);
        const y1 = Math.round(inset_y + (usable_h * (r + 1)) / local_rows);
        const left = clamp(x0, 0, sw - 1);
        const top = clamp(y0, 0, sh - 1);
        const right = clamp(x1, left + 1, sw);
        const bottom = clamp(y1, top + 1, sh);
        const cell_w = Math.max(1, right - left);
        const cell_h = Math.max(1, bottom - top);

        const canvas = document.createElement('canvas');
        canvas.width = cell_w;
        canvas.height = cell_h;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('2d context unavailable');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.clearRect(0, 0, cell_w, cell_h);
        ctx.drawImage(img, left, top, cell_w, cell_h, 0, 0, cell_w, cell_h);

        const blob = await to_png_blob(canvas);
        files.push(new File([blob], `${base}-切分-${r + 1}-${c + 1}.png`, { type: 'image/png' }));
      }

      if (created_url) {
        URL.revokeObjectURL(created_url);
        url_ref.current.delete(created_url);
        created_url = null;
      }
      if (files.length === 0) throw new Error('no cells exported');
      if (!mountedRef.current) return;
      onConfirm(files);
    } catch (err) {
      if (created_url) {
        URL.revokeObjectURL(created_url);
        url_ref.current.delete(created_url);
        created_url = null;
      }
      console.error('[CvSplitDialog] split export failed', err);
      if (mountedRef.current) setError('切分失败，请重试');
    } finally {
      exportingRef.current = false;
      if (mountedRef.current) setExporting(false);
    }
  };

  const close_locked = locked;

  const preview_node = preview === 'error' ? (
    <div className="cv-split-state" role="alert">
      <p className="cv-split-state-text is-error">图片加载失败</p>
    </div>
  ) : (
    <>
      {preview === 'loading' ? (
        <div className="cv-split-state" role="status" aria-live="polite">
          <Loader2 size={20} className="cv-split-spin" aria-hidden="true" />
          <p className="cv-split-state-text">正在加载图片…</p>
        </div>
      ) : null}
      <div
        className="cv-split-canvas"
        style={preview === 'loading' ? { visibility: 'hidden', position: 'absolute' } : undefined}
      >
        <img
          className="cv-split-img"
          src={src}
          alt={filename ? `待切分图片：${filename}` : '待切分图片'}
          draggable={false}
          onLoad={() => setPreview('ready')}
          onError={() => setPreview('error')}
        />
        {preview === 'ready' ? (
          <div className="cv-split-overlay">
            <div
              className="cv-split-grid"
              style={{
                gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
              }}
            >
              {Array.from({ length: total_cells }, (_, index) => {
                const r = Math.floor(index / cols);
                const c = index % cols;
                const on = selected.has(index);
                return (
                  <button
                    key={index}
                    type="button"
                    className={`cv-split-cell${on ? ' is-on' : ' is-off'}`}
                    aria-pressed={on}
                    aria-label={`第 ${r + 1} 行，第 ${c + 1} 列`}
                    disabled={locked}
                    onClick={() => toggle_cell(index)}
                  />
                );
              })}
            </div>
            <div className="cv-split-lines" aria-hidden="true">
              {Array.from({ length: Math.max(0, cols - 1) }, (_, i) => (
                <span key={`v${i}`} className="cv-split-line is-v" style={{ left: `${((i + 1) / cols) * 100}%` }} />
              ))}
              {Array.from({ length: Math.max(0, rows - 1) }, (_, i) => (
                <span key={`h${i}`} className="cv-split-line is-h" style={{ top: `${((i + 1) / rows) * 100}%` }} />
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </>
  );

  return (
    <div
      className="cv-split-mask"
      onPointerDown={handle_mask_pointer_down}
      onPointerUp={stop_bubble}
      onPointerMove={stop_bubble}
      onPointerCancel={stop_bubble}
      onClick={stop_bubble}
      onDoubleClick={stop_bubble}
      onContextMenu={stop_bubble}
      onWheel={stop_bubble}
    >
      <div
        ref={dialogRef}
        className="cv-split-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cv-split-title"
        tabIndex={-1}
      >
        <header className="cv-split-head">
          <span className="cv-split-head-icon" aria-hidden="true">
            <Grid2x2 size={16} />
          </span>
          <div className="cv-split-head-text">
            <h2 id="cv-split-title">切分</h2>
            {filename ? <p className="cv-split-filename" title={filename}>{filename}</p> : null}
          </div>
          <button
            type="button"
            className="cv-split-close"
            onClick={request_close}
            disabled={close_locked}
            aria-label="关闭"
            title="关闭"
          >
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <div className={`cv-split-stage${preview === 'ready' ? ' is-ready' : ''}`}>
          {preview_node}
        </div>

        <div className="cv-split-body">
          <div className="cv-split-row">
            <span className="cv-split-label">网格</span>
            <div className="cv-split-presets" role="group" aria-label="网格预设">
              {GRID_PRESETS.map((n) => {
                const active = rows === n && cols === n;
                return (
                  <button
                    key={n}
                    type="button"
                    className={`cv-split-pill${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    disabled={locked}
                    onClick={() => apply_grid(n, n)}
                  >
                    {n}×{n}
                  </button>
                );
              })}
            </div>
            <div className="cv-split-steppers">
              <div className="cv-split-stepper" role="group" aria-label="行数">
                <span className="cv-split-step-name">行数</span>
                <button
                  type="button"
                  className="cv-split-step-btn"
                  aria-label="减少行数"
                  title="减少行数"
                  disabled={locked || rows <= MIN_GRID}
                  onClick={() => apply_grid(rows - 1, cols)}
                >
                  <Minus size={13} aria-hidden="true" />
                </button>
                <span className="cv-split-step-val" aria-live="polite">{rows}</span>
                <button
                  type="button"
                  className="cv-split-step-btn"
                  aria-label="增加行数"
                  title="增加行数"
                  disabled={locked || rows >= MAX_GRID}
                  onClick={() => apply_grid(rows + 1, cols)}
                >
                  <Plus size={13} aria-hidden="true" />
                </button>
              </div>
              <div className="cv-split-stepper" role="group" aria-label="列数">
                <span className="cv-split-step-name">列数</span>
                <button
                  type="button"
                  className="cv-split-step-btn"
                  aria-label="减少列数"
                  title="减少列数"
                  disabled={locked || cols <= MIN_GRID}
                  onClick={() => apply_grid(rows, cols - 1)}
                >
                  <Minus size={13} aria-hidden="true" />
                </button>
                <span className="cv-split-step-val" aria-live="polite">{cols}</span>
                <button
                  type="button"
                  className="cv-split-step-btn"
                  aria-label="增加列数"
                  title="增加列数"
                  disabled={locked || cols >= MAX_GRID}
                  onClick={() => apply_grid(rows, cols + 1)}
                >
                  <Plus size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          <div className="cv-split-row is-options">
            <label className={`cv-split-checkwrap${locked ? ' is-disabled' : ''}`}>
              <input
                type="checkbox"
                className="cv-split-check"
                checked={trimOn}
                disabled={locked}
                onChange={(e) => { setTrimOn(e.target.checked); setError(null); }}
              />
              <span>裁去边框</span>
            </label>
            <div className={`cv-split-trim${trim_active ? '' : ' is-off'}`}>
              <input
                type="number"
                className="cv-split-trim-input"
                min={0}
                max={TRIM_MAX}
                step={TRIM_STEP}
                value={trimText}
                disabled={locked || !trim_active}
                aria-label="裁去边框百分比"
                onChange={(e) => { setTrimText(e.target.value); setError(null); }}
                onBlur={() => setTrimText(String(parse_trim(trimText)))}
              />
              <span className="cv-split-trim-unit">%</span>
            </div>
            <span className="cv-split-spacer" />
            <span className="cv-split-counter" aria-live="polite">
              已选 <strong>{selected_count}</strong>/{total_cells}
            </span>
            <button
              type="button"
              className="cv-split-ghost"
              disabled={locked || selected_count === 0}
              onClick={clear_selection}
            >
              清除选择
            </button>
            <button
              type="button"
              className="cv-split-ghost"
              disabled={locked || selected_count === total_cells}
              onClick={select_all}
            >
              全选
            </button>
          </div>
        </div>

        <footer className="cv-split-foot">
          <div className="cv-split-foot-meta">
            {error ? <span className="cv-split-error" role="alert">{error}</span> : (
              <span className="cv-split-hint">{rows} 行 × {cols} 列 · 每格按原图像素无损导出 PNG</span>
            )}
          </div>
          <div className="cv-split-actions">
            <button type="button" className="cv-split-btn" onClick={request_close} disabled={close_locked}>
              取消
            </button>
            <button
              type="button"
              className="cv-split-btn is-primary"
              onClick={() => { void handle_confirm(); }}
              disabled={selected_count === 0 || locked}
              aria-busy={locked}
            >
              {locked
                ? <Loader2 size={15} className="cv-split-spin" aria-hidden="true" />
                : <Check size={15} aria-hidden="true" />}
              <span>{locked ? '处理中…' : `切分为 ${selected_count} 张图片`}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

/**
 * Canvas image-split dialog. Renders through a portal to document.body only while `open` is true.
 * The parent owns the source URL and whatever happens with the exported PNG files.
 */
export function CvSplitDialog(props: CvSplitDialogProps): ReactPortal | null {
  const { open, ...innerProps } = props;
  if (!open) return null;
  return createPortal(<SplitDialogInner {...innerProps} />, document.body);
}

export default CvSplitDialog;
