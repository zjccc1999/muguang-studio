// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvCropDialog.tsx
// Canvas image-crop dialog. Portalled modal that fits the image into the stage, keeps the crop rect in
// oriented-image pixel units, draws the rotated/flipped "oriented" image into an offscreen-backed canvas,
// and exports exactly the selected source pixels as a lossless PNG File.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactPortal, SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Check, Crop, FlipHorizontal2, Loader2, RefreshCw, RotateCcw, RotateCw, X,
} from 'lucide-react';
import '../../styles/canvas-crop.css';

export interface CvCropDialogProps {
  open: boolean;
  src: string;
  filename?: string;
  busy?: boolean;
  onCancel: () => void;
  onApply: (file: File) => void | Promise<void>;
}

type HandleDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
type RatioId = 'free' | '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '2:1' | '3:2';

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface RatioPreset {
  id: Exclude<RatioId, 'free'>;
  label: string;
  w: number;
  h: number;
}

interface Geom {
  scale: number;
  disp_w: number;
  disp_h: number;
  offset_x: number;
  offset_y: number;
}

interface LoadReady {
  status: 'ready';
  src: string;
  img: HTMLImageElement;
  w: number;
  h: number;
}

type LoadState =
  | { status: 'loading'; src: string }
  | { status: 'error'; src: string }
  | LoadReady;

interface DragState {
  pointer_id: number;
  kind: 'new' | 'move' | 'resize';
  handle: HandleDir | null;
  start_x: number;
  start_y: number;
  start_crop: CropRect;
  anchor: { x: number; y: number } | null;
  /** Fixed aspect lock (w / h) at drag start, or null for free. */
  ratio: number | null;
  img_w: number;
  img_h: number;
  scale: number;
  offset_x: number;
  offset_y: number;
  /** Minimum crop dimension expressed in oriented-image pixels. */
  min_px: number;
}

const RATIO_PRESETS: RatioPreset[] = [
  { id: '1:1', label: '1:1', w: 1, h: 1 },
  { id: '16:9', label: '16:9', w: 16, h: 9 },
  { id: '9:16', label: '9:16', w: 9, h: 16 },
  { id: '4:3', label: '4:3', w: 4, h: 3 },
  { id: '3:4', label: '3:4', w: 3, h: 4 },
  { id: '2:1', label: '2:1', w: 2, h: 1 },
  { id: '3:2', label: '3:2', w: 3, h: 2 },
];

const HANDLE_DIRS: HandleDir[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

const HANDLE_CURSORS: Record<HandleDir, string> = {
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize',
};

const MIN_CROP_DISPLAY = 8;
const IMAGE_PAD_MAX = 28;
const EMPTY_CROP: CropRect = { x: 0, y: 0, w: 0, h: 0 };

// ───────────────────────── pure geometry helpers (oriented-image pixels) ─────────────────────────

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return value < min ? min : value > max ? max : value;
}

function ratio_value(id: RatioId): number | null {
  const preset = RATIO_PRESETS.find((item) => item.id === id);
  return preset ? preset.w / preset.h : null;
}

/** Re-centres the current crop on its own centre and reshapes it to `ratio`, keeping it inside the image. */
function fit_aspect(cur: CropRect, ratio: number, img_w: number, img_h: number, min_px: number): CropRect {
  const cx = cur.x + cur.w / 2;
  const cy = cur.y + cur.h / 2;
  // Largest ratio-true box centred on (cx, cy) that still fits inside [0, img_w] x [0, img_h].
  const cap_w = Math.max(0, 2 * Math.min(Math.min(cx, img_w - cx), Math.min(cy, img_h - cy) * ratio));
  const min_w = Math.min(min_px * Math.max(1, ratio), cap_w);
  const w = clamp(cur.w, min_w, cap_w);
  const h = ratio > 0 ? w / ratio : 0;
  return {
    x: clamp(cx - w / 2, 0, Math.max(0, img_w - w)),
    y: clamp(cy - h / 2, 0, Math.max(0, img_h - h)),
    w,
    h,
  };
}

/** New selection: `anchor` is the pointerdown corner, (px, py) the live pointer. */
function new_selection(
  anchor: { x: number; y: number },
  px: number,
  py: number,
  ratio: number | null,
  img_w: number,
  img_h: number,
  min_px: number,
): CropRect {
  const sx = px >= anchor.x ? 1 : -1;
  const sy = py >= anchor.y ? 1 : -1;
  const avail_w = Math.max(0, sx > 0 ? img_w - anchor.x : anchor.x);
  const avail_h = Math.max(0, sy > 0 ? img_h - anchor.y : anchor.y);
  const dx = Math.abs(px - anchor.x);
  const dy = Math.abs(py - anchor.y);

  if (ratio != null) {
    const max_w = Math.max(0, Math.min(avail_w, avail_h * ratio));
    const min_w = Math.min(min_px * Math.max(1, ratio), max_w);
    const wanted = Math.max(Math.min(dx, avail_w), Math.min(dy, avail_h) * ratio);
    const w = clamp(wanted, min_w, max_w);
    const h = ratio > 0 ? w / ratio : 0;
    return {
      x: sx > 0 ? anchor.x : anchor.x - w,
      y: sy > 0 ? anchor.y : anchor.y - h,
      w,
      h,
    };
  }

  const min_w = Math.min(min_px, avail_w);
  const min_h = Math.min(min_px, avail_h);
  const w = clamp(Math.min(dx, avail_w), min_w, avail_w);
  const h = clamp(Math.min(dy, avail_h), min_h, avail_h);
  return {
    x: sx > 0 ? anchor.x : anchor.x - w,
    y: sy > 0 ? anchor.y : anchor.y - h,
    w,
    h,
  };
}

/**
 * Resize from one of the 8 handles. `ratio` is the fixed chip lock (or null for free mode);
 * in free mode a Shift-held corner drag locks the start crop's aspect ratio.
 */
function resize_crop(
  start: CropRect,
  handle: HandleDir,
  start_x: number,
  start_y: number,
  px: number,
  py: number,
  ratio: number | null,
  shift: boolean,
  img_w: number,
  img_h: number,
  min_px: number,
): CropRect {
  const corner = handle.length === 2;
  const r = ratio != null ? ratio : corner && shift && start.h > 0 ? start.w / start.h : null;

  if (r == null) {
    const min_w = Math.min(min_px, img_w);
    const min_h = Math.min(min_px, img_h);
    const dx = px - start_x;
    const dy = py - start_y;
    let left = start.x;
    let top = start.y;
    let right = start.x + start.w;
    let bottom = start.y + start.h;
    if (handle.includes('w')) left = clamp(start.x + dx, 0, Math.max(0, right - min_w));
    if (handle.includes('e')) right = clamp(start.x + start.w + dx, Math.min(img_w, left + min_w), img_w);
    if (handle.includes('n')) top = clamp(start.y + dy, 0, Math.max(0, bottom - min_h));
    if (handle.includes('s')) bottom = clamp(start.y + start.h + dy, Math.min(img_h, top + min_h), img_h);
    return { x: left, y: top, w: Math.max(0, right - left), h: Math.max(0, bottom - top) };
  }

  if (corner) {
    // Anchor the corner opposite to the dragged handle, grow toward the pointer.
    const west = handle.includes('w');
    const north = handle.includes('n');
    const anchor_x = west ? start.x + start.w : start.x;
    const anchor_y = north ? start.y + start.h : start.y;
    const grow_x = west ? -1 : 1;
    const grow_y = north ? -1 : 1;
    const avail_w = Math.max(0, grow_x > 0 ? img_w - anchor_x : anchor_x);
    const avail_h = Math.max(0, grow_y > 0 ? img_h - anchor_y : anchor_y);
    const max_w = Math.max(0, Math.min(avail_w, avail_h * r));
    const min_w = Math.min(min_px * Math.max(1, r), max_w);
    const want_w = Math.max(0, (px - anchor_x) * grow_x);
    const want_h = Math.max(0, (py - anchor_y) * grow_y);
    const w = clamp(Math.max(want_w, want_h * r), min_w, max_w);
    const h = w / r;
    return {
      x: grow_x > 0 ? anchor_x : anchor_x - w,
      y: grow_y > 0 ? anchor_y : anchor_y - h,
      w,
      h,
    };
  }

  if (handle === 'e' || handle === 'w') {
    // Horizontal side handle: the opposite vertical edge stays fixed, vertical centre is kept.
    const east = handle === 'e';
    const anchor_x = east ? start.x : start.x + start.w;
    const avail_w = Math.max(0, east ? img_w - anchor_x : anchor_x);
    const max_w = Math.max(0, Math.min(avail_w, img_h * r));
    const min_w = Math.min(min_px * Math.max(1, r), max_w);
    const wanted = east ? px - anchor_x : anchor_x - px;
    const w = clamp(wanted, min_w, max_w);
    const h = w / r;
    const cy = start.y + start.h / 2;
    return {
      x: east ? anchor_x : anchor_x - w,
      y: clamp(cy - h / 2, 0, Math.max(0, img_h - h)),
      w,
      h,
    };
  }

  // Vertical side handle: opposite horizontal edge stays fixed, horizontal centre is kept.
  const south = handle === 's';
  const anchor_y = south ? start.y : start.y + start.h;
  const avail_h = Math.max(0, south ? img_h - anchor_y : anchor_y);
  const max_h = Math.max(0, Math.min(avail_h, img_w / r));
  const min_h = Math.min(min_px * Math.max(1, 1 / r), max_h);
  const wanted = south ? py - anchor_y : anchor_y - py;
  const h = clamp(wanted, min_h, max_h);
  const w = h * r;
  const cx = start.x + start.w / 2;
  return {
    x: clamp(cx - w / 2, 0, Math.max(0, img_w - w)),
    y: south ? anchor_y : anchor_y - h,
    w,
    h,
  };
}

// ───────────────────────── inner dialog (mounted only while open) ─────────────────────────

type InnerProps = Omit<CvCropDialogProps, 'open'>;

function CropDialogInner({ src, filename, busy = false, onCancel, onApply }: InnerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const geomRef = useRef<Geom | null>(null);
  const cropRef = useRef<CropRect>(EMPTY_CROP);
  const applyingRef = useRef(false);
  const mountedRef = useRef(true);

  const [load, setLoad] = useState<LoadState>({ status: 'loading', src });
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const [rotation, setRotation] = useState(0);
  const [flipX, setFlipX] = useState(false);
  const [ratioId, setRatioId] = useState<RatioId>('free');
  const [crop, setCropState] = useState<CropRect>(EMPTY_CROP);
  const [dragUi, setDragUi] = useState<{ kind: 'new' | 'move' | 'resize'; handle: HandleDir | null } | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const setCrop = useCallback((next: CropRect): void => {
    cropRef.current = next;
    setCropState(next);
  }, []);

  // While a new src is loading, never expose the previous image/orientation for even one frame.
  const view: LoadState = load.src === src ? load : { status: 'loading', src };
  const ready: LoadReady | null = view.status === 'ready' ? view : null;
  const orientedW = ready ? (rotation % 180 === 0 ? ready.w : ready.h) : 0;
  const orientedH = ready ? (rotation % 180 === 0 ? ready.h : ready.w) : 0;
  const locked = busy || applying;
  const showBusy = busy || applying;
  const canApply = ready !== null && !showBusy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Move focus into the dialog on mount and hand it back to the trigger on close/unmount.
  useEffect(() => {
    const previous = document.activeElement;
    restoreRef.current = previous instanceof HTMLElement ? previous : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      const target = restoreRef.current;
      restoreRef.current = null;
      if (!target || !target.isConnected) return;
      if (target.closest('.cv-crop-mask')) return;
      const active = document.activeElement;
      const dialog = rootRef.current;
      const lostFocus = !active || active === document.body || !active.isConnected || (dialog ? dialog.contains(active) : false);
      if (!lostFocus) return;
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* focus hand-back is best effort */
      }
    };
  }, []);

  // Load the source image for the current src; crossOrigin enables tainted-free export for CORS hosts.
  useEffect(() => {
    let cancelled = false;
    let img: HTMLImageElement | null = null;

    dragRef.current = null;
    setDragUi(null);
    applyingRef.current = false;
    setApplying(false);
    setApplyError(null);
    setRotation(0);
    setFlipX(false);
    setRatioId('free');
    setCrop(EMPTY_CROP);
    setLoad({ status: 'loading', src });

    if (!src) {
      setLoad({ status: 'error', src });
      return () => {
        cancelled = true;
      };
    }

    img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      if (cancelled || !img) return;
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) {
        setLoad({ status: 'error', src });
        return;
      }
      const full: CropRect = { x: 0, y: 0, w, h };
      cropRef.current = full;
      setCropState(full);
      setLoad({ status: 'ready', src, img, w, h });
    };
    img.onerror = () => {
      if (!cancelled) setLoad({ status: 'error', src });
    };
    img.src = src;

    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
    };
  }, [src, setCrop]);

  // Track the stage's layout size (clientWidth/Height, unaffected by the dialog's translateY intro).
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    const measure = (): void => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setStageSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  // Fit the oriented image into the stage, centred, with a small inset so edge handles stay grabbable.
  const geom = useMemo<Geom | null>(() => {
    if (!ready || orientedW <= 0 || orientedH <= 0 || stageSize.w <= 0 || stageSize.h <= 0) return null;
    const pad = Math.min(IMAGE_PAD_MAX, Math.min(stageSize.w, stageSize.h) * 0.06);
    const availW = Math.max(1, stageSize.w - pad * 2);
    const availH = Math.max(1, stageSize.h - pad * 2);
    const scale = Math.min(availW / orientedW, availH / orientedH);
    if (!Number.isFinite(scale) || scale <= 0) return null;
    const dispW = orientedW * scale;
    const dispH = orientedH * scale;
    return {
      scale,
      disp_w: dispW,
      disp_h: dispH,
      offset_x: (stageSize.w - dispW) / 2,
      offset_y: (stageSize.h - dispH) / 2,
    };
  }, [ready, orientedW, orientedH, stageSize.w, stageSize.h]);
  geomRef.current = geom;

  // Compose the oriented image into the view canvas at native pixel resolution:
  //   oriented = (flipX ? mirror horizontally : identity) ∘ rotate clockwise by `rotation`.
  // The crop rect and every export live in this oriented pixel space.
  useLayoutEffect(() => {
    if (!ready) return;
    const canvas = viewRef.current;
    if (!canvas) return;
    const sw = ready.w;
    const sh = ready.h;
    const cw = rotation % 180 === 0 ? sw : sh;
    const ch = rotation % 180 === 0 ? sh : sw;
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // Canvas transforms compose right-to-left: queue the mirror first so it is applied to the
    // already-rotated picture in final screen space (oriented = flip ∘ rotate).
    if (flipX) {
      ctx.translate(cw, 0);
      ctx.scale(-1, 1);
    }
    switch (rotation) {
      case 90:
        ctx.translate(sh, 0);
        ctx.rotate(Math.PI / 2);
        break;
      case 180:
        ctx.translate(sw, sh);
        ctx.rotate(Math.PI);
        break;
      case 270:
        ctx.translate(0, sw);
        ctx.rotate(-Math.PI / 2);
        break;
      default:
        break;
    }
    ctx.drawImage(ready.img, 0, 0, sw, sh);
    ctx.restore();
  }, [ready, rotation, flipX]);

  const requestCancel = useCallback((): void => {
    onCancel();
  }, [onCancel]);

  const requestApply = useCallback(async (): Promise<void> => {
    if (applyingRef.current || busy) return;
    const canvas = viewRef.current;
    if (!canvas || !ready) return;
    const c = cropRef.current;
    if (!(c.w > 0) || !(c.h > 0)) return;

    const outW = Math.max(1, Math.round(c.w));
    const outH = Math.max(1, Math.round(c.h));
    applyingRef.current = true;
    setApplying(true);
    setApplyError(null);
    try {
      const out = document.createElement('canvas');
      out.width = outW;
      out.height = outH;
      const ctx = out.getContext('2d');
      if (!ctx) throw new Error('2d context unavailable');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      // Source is the oriented canvas at native pixels: 1 output pixel per oriented source pixel.
      ctx.drawImage(canvas, c.x, c.y, c.w, c.h, 0, 0, outW, outH);
      const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('canvas.toBlob returned null');
      const file = new File([blob], `crop_${Date.now()}.png`, { type: 'image/png' });
      await onApply(file);
    } catch (err) {
      console.error('[CvCropDialog] crop export failed', err);
      if (mountedRef.current) setApplyError('裁剪导出失败，请重试');
    } finally {
      applyingRef.current = false;
      if (mountedRef.current) setApplying(false);
    }
  }, [busy, ready, onApply]);

  // Keyboard ownership: capture on window so canvas shortcuts and lower dialogs never see these keys.
  useEffect(() => {
    const focusables = (): HTMLElement[] => {
      const root = dialogRef.current;
      if (!root) return [];
      const selector = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
      return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter((el) => el.tabIndex !== -1 && el.getClientRects().length > 0);
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return;
      const key = e.key;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const onControl = active !== null && active !== dialogRef.current
        && active.closest('button, a[href], input, select, textarea, [role="button"]') !== null;

      if (key === 'Escape' || key === 'Esc') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        requestCancel();
        return;
      }

      if (key === 'Enter') {
        // A focused button/control handles Enter natively (cancel, chip, tool, or apply). Otherwise apply.
        if (onControl) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (dragRef.current) return;
        if (!busy && !applyingRef.current && ready) void requestApply();
        return;
      }

      if (key === 'Tab') {
        const items = focusables();
        if (items.length === 0) {
          e.preventDefault();
          return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        const dialog = dialogRef.current;
        if (!active || !dialog || !dialog.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && (active === first || active === dialog)) {
          e.preventDefault();
          last.focus();
        }
        return;
      }

      // Space must reach a focused control for native activation.
      if (key === ' ' && onControl) return;

      // Swallow everything else so the canvas underneath never receives shortcuts while the dialog is open.
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' || e.key === 'Esc' || e.key === 'Enter') {
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [busy, ready, requestApply, requestCancel]);

  // ───────────── crop tool actions ─────────────

  const resetCropForDims = (w: number, h: number, rid: RatioId): void => {
    const full: CropRect = { x: 0, y: 0, w, h };
    const r = ratio_value(rid);
    if (r == null) {
      setCrop(full);
      return;
    }
    const g = geomRef.current;
    const minPx = g ? MIN_CROP_DISPLAY / g.scale : 1;
    setCrop(fit_aspect(full, r, w, h, minPx));
  };

  const handleRotate = (step: 1 | -1): void => {
    if (locked || !ready) return;
    // Output is always flipX(rotate(src, rotation)). While mirrored, reverse the rotation delta so the
    // on-screen image still turns clockwise for RotateCw (and counter-clockwise for RotateCcw).
    const delta = (flipX ? -step : step) * 90;
    const next = (((rotation + delta) % 360) + 360) % 360;
    const nextW = next % 180 === 0 ? ready.w : ready.h;
    const nextH = next % 180 === 0 ? ready.h : ready.w;
    setRotation(next);
    resetCropForDims(nextW, nextH, ratioId);
  };

  const handleFlip = (): void => {
    if (locked || !ready) return;
    // Mirroring keeps dimensions and the crop box in place: the box now frames the mirrored content.
    setFlipX((v) => !v);
  };

  const handleReset = (): void => {
    if (locked || !ready) return;
    setRotation(0);
    setFlipX(false);
    setRatioId('free');
    setCrop({ x: 0, y: 0, w: ready.w, h: ready.h });
  };

  const handleRatio = (id: RatioId): void => {
    if (locked || !ready || id === ratioId) return;
    setRatioId(id);
    if (id === 'free') return;
    const r = ratio_value(id);
    if (r == null) return;
    const g = geomRef.current;
    const minPx = g ? MIN_CROP_DISPLAY / g.scale : 1;
    setCrop(fit_aspect(cropRef.current, r, orientedW, orientedH, minPx));
  };

  // ───────────── pointer interactions (Pointer Events + capture) ─────────────

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (locked || !ready || !geom) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!e.isPrimary) return;
    if (dragRef.current) return;
    const overlay = overlayRef.current;
    const stage = stageRef.current;
    if (!overlay || !stage) return;

    const stageRect = stage.getBoundingClientRect();
    const px = (e.clientX - stageRect.left - geom.offset_x) / geom.scale;
    const py = (e.clientY - stageRect.top - geom.offset_y) / geom.scale;
    const imgW = orientedW;
    const imgH = orientedH;
    const c = cropRef.current;
    const r = ratio_value(ratioId);

    const target = e.target instanceof Element ? e.target : null;
    const handleEl = target ? (target.closest('[data-handle]') as HTMLElement | null) : null;
    const rawHandle = handleEl && overlay.contains(handleEl) ? (handleEl.dataset.handle as HandleDir | undefined) : undefined;
    const handle = rawHandle && HANDLE_CURSORS[rawHandle] ? rawHandle : null;

    const insideCrop = px >= c.x && px <= c.x + c.w && py >= c.y && py <= c.y + c.h;
    const insideImage = px >= 0 && px <= imgW && py >= 0 && py <= imgH;
    const cropIsFull = c.x <= 0.001 && c.y <= 0.001 && c.w >= imgW - 0.001 && c.h >= imgH - 0.001;

    const minPx = MIN_CROP_DISPLAY / geom.scale;
    const base = {
      pointer_id: e.pointerId,
      start_x: px,
      start_y: py,
      start_crop: { ...c },
      ratio: r,
      img_w: imgW,
      img_h: imgH,
      scale: geom.scale,
      offset_x: geom.offset_x,
      offset_y: geom.offset_y,
      min_px: minPx,
    };

    let drag: DragState;
    if (handle) {
      drag = { ...base, kind: 'resize', handle, anchor: null };
    } else if (insideCrop && !cropIsFull) {
      drag = { ...base, kind: 'move', handle: null, anchor: null };
    } else if (insideImage) {
      // Outside the crop, or dragging inside a full-image crop (where "move" would be a no-op):
      // start a fresh selection anchored at the pointerdown position.
      const minW0 = r != null ? minPx * Math.max(1, r) : Math.min(minPx, imgW);
      const minH0 = r != null ? minW0 / r : Math.min(minPx, imgH);
      const limX = Math.min(minW0, imgW / 2);
      const limY = Math.min(minH0, imgH / 2);
      const anchor = { x: clamp(px, limX, imgW - limX), y: clamp(py, limY, imgH - limY) };
      drag = { ...base, kind: 'new', handle: null, anchor };
    } else {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    // Grabbing the image area moves keyboard focus back to the dialog, so Enter applies instead of
    // re-triggering whichever toolbar button was clicked last.
    dialogRef.current?.focus({ preventScroll: true });
    dragRef.current = drag;
    setDragUi({ kind: drag.kind, handle: drag.handle });
    try {
      overlay.setPointerCapture(e.pointerId);
    } catch {
      /* capture is not supported for this pointer id */
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointer_id !== e.pointerId) return;
    e.preventDefault();
    const stage = stageRef.current;
    if (!stage) return;
    const stageRect = stage.getBoundingClientRect();
    const px = (e.clientX - stageRect.left - drag.offset_x) / drag.scale;
    const py = (e.clientY - stageRect.top - drag.offset_y) / drag.scale;

    let next: CropRect | null = null;
    if (drag.kind === 'new' && drag.anchor) {
      next = new_selection(drag.anchor, px, py, drag.ratio, drag.img_w, drag.img_h, drag.min_px);
    } else if (drag.kind === 'move') {
      const x = clamp(drag.start_crop.x + (px - drag.start_x), 0, Math.max(0, drag.img_w - drag.start_crop.w));
      const y = clamp(drag.start_crop.y + (py - drag.start_y), 0, Math.max(0, drag.img_h - drag.start_crop.h));
      next = { x, y, w: drag.start_crop.w, h: drag.start_crop.h };
    } else if (drag.kind === 'resize' && drag.handle) {
      next = resize_crop(
        drag.start_crop, drag.handle, drag.start_x, drag.start_y, px, py, drag.ratio,
        e.shiftKey, drag.img_w, drag.img_h, drag.min_px,
      );
    }
    if (next) setCrop(next);
  };

  const handlePointerEnd = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointer_id !== e.pointerId) return;
    dragRef.current = null;
    setDragUi(null);
    if (e.type !== 'lostpointercapture') {
      const overlay = overlayRef.current;
      if (overlay && overlay.hasPointerCapture(e.pointerId)) {
        try {
          overlay.releasePointerCapture(e.pointerId);
        } catch {
          /* already released */
        }
      }
    }
  };

  // ───────────── derived render values ─────────────

  const fullCrop = ready !== null
    && crop.x <= 0.001 && crop.y <= 0.001 && crop.w >= orientedW - 0.001 && crop.h >= orientedH - 0.001;
  const outW = ready ? Math.max(1, Math.round(crop.w)) : 0;
  const outH = ready ? Math.max(1, Math.round(crop.h)) : 0;

  const rectLeft = geom ? geom.offset_x + crop.x * geom.scale : 0;
  const rectTop = geom ? geom.offset_y + crop.y * geom.scale : 0;
  const rectW = geom ? crop.w * geom.scale : 0;
  const rectH = geom ? crop.h * geom.scale : 0;
  const rectRight = rectLeft + rectW;
  const rectBottom = rectTop + rectH;

  let overlayCursor: string | undefined;
  if (dragUi) {
    if (dragUi.kind === 'move') overlayCursor = 'grabbing';
    else if (dragUi.kind === 'resize' && dragUi.handle) overlayCursor = HANDLE_CURSORS[dragUi.handle];
    else overlayCursor = 'crosshair';
  }

  const stopBubble = (e: SyntheticEvent): void => {
    e.stopPropagation();
  };

  const handleMaskPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.stopPropagation();
    // Backdrop clicks never close the dialog and must not steal focus from it.
    if (e.target === e.currentTarget) e.preventDefault();
  };

  return (
    <div
      ref={rootRef}
      className="cv-crop-mask"
      onPointerDown={handleMaskPointerDown}
      onPointerUp={stopBubble}
      onPointerMove={stopBubble}
      onPointerCancel={stopBubble}
      onClick={stopBubble}
      onDoubleClick={stopBubble}
      onContextMenu={stopBubble}
      onWheel={stopBubble}
    >
      <div
        ref={dialogRef}
        className="cv-crop-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cv-crop-title"
        tabIndex={-1}
      >
        <header className="cv-crop-head">
          <span className="cv-crop-head-icon" aria-hidden="true">
            <Crop size={16} />
          </span>
          <div className="cv-crop-head-text">
            <h2 id="cv-crop-title">裁剪图片</h2>
            {filename ? <p className="cv-crop-filename" title={filename}>{filename}</p> : null}
          </div>
          <button type="button" className="cv-crop-close" onClick={requestCancel} aria-label="关闭" title="关闭">
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <div ref={stageRef} className="cv-crop-stage">
          {view.status === 'loading' ? (
            <div className="cv-crop-state" role="status" aria-live="polite">
              <Loader2 size={22} className="cv-crop-spin" aria-hidden="true" />
              <p className="cv-crop-state-text">正在加载图片…</p>
            </div>
          ) : null}

          {view.status === 'error' ? (
            <div className="cv-crop-state" role="alert">
              <p className="cv-crop-state-text is-error">图片加载失败</p>
              <button type="button" className="cv-crop-btn" onClick={requestCancel}>关闭</button>
            </div>
          ) : null}

          {ready ? (
            <canvas
              ref={viewRef}
              className="cv-crop-img"
              width={orientedW || 1}
              height={orientedH || 1}
              style={geom ? {
                left: `${geom.offset_x}px`,
                top: `${geom.offset_y}px`,
                width: `${geom.disp_w}px`,
                height: `${geom.disp_h}px`,
              } : { visibility: 'hidden' }}
              aria-hidden="true"
            />
          ) : null}

          {ready && geom ? (
            <div
              ref={overlayRef}
              className={`cv-crop-overlay${locked ? ' is-locked' : ''}`}
              style={overlayCursor ? { cursor: overlayCursor } : undefined}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              onLostPointerCapture={handlePointerEnd}
            >
              {/* Four shade blocks cover everything outside the crop rect inside the stage. */}
              <div
                className="cv-crop-shade is-top"
                style={{ left: 0, top: 0, width: `${stageSize.w}px`, height: `${Math.max(0, rectTop)}px` }}
              />
              <div
                className="cv-crop-shade is-bottom"
                style={{ left: 0, top: `${rectBottom}px`, width: `${stageSize.w}px`, height: `${Math.max(0, stageSize.h - rectBottom)}px` }}
              />
              <div
                className="cv-crop-shade is-left"
                style={{ left: 0, top: `${rectTop}px`, width: `${Math.max(0, rectLeft)}px`, height: `${rectH}px` }}
              />
              <div
                className="cv-crop-shade is-right"
                style={{ left: `${rectRight}px`, top: `${rectTop}px`, width: `${Math.max(0, stageSize.w - rectRight)}px`, height: `${rectH}px` }}
              />

              <div
                className={`cv-crop-rect${fullCrop ? ' is-full' : ''}${dragUi?.kind === 'move' ? ' is-dragging' : ''}`}
                style={{ left: `${rectLeft}px`, top: `${rectTop}px`, width: `${rectW}px`, height: `${rectH}px` }}
              >
                <div className="cv-crop-grid" aria-hidden="true">
                  <span className="cv-crop-grid-line is-v" style={{ left: '33.3333%' }} />
                  <span className="cv-crop-grid-line is-v" style={{ left: '66.6667%' }} />
                  <span className="cv-crop-grid-line is-h" style={{ top: '33.3333%' }} />
                  <span className="cv-crop-grid-line is-h" style={{ top: '66.6667%' }} />
                </div>
                {HANDLE_DIRS.map((dir) => (
                  <span
                    key={dir}
                    className={`cv-crop-handle is-${dir}`}
                    data-handle={dir}
                    aria-hidden="true"
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <div className="cv-crop-controls">
          <div className="cv-crop-ratios" role="group" aria-label="裁剪比例">
            <span className="cv-crop-label">比例</span>
            <button
              type="button"
              className={`cv-crop-chip${ratioId === 'free' ? ' is-active' : ''}`}
              aria-pressed={ratioId === 'free'}
              disabled={!ready || locked}
              onClick={() => handleRatio('free')}
            >
              自由
            </button>
            {RATIO_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`cv-crop-chip${ratioId === preset.id ? ' is-active' : ''}`}
                aria-pressed={ratioId === preset.id}
                disabled={!ready || locked}
                onClick={() => handleRatio(preset.id)}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="cv-crop-tools" role="group" aria-label="图片工具">
            <button
              type="button"
              className="cv-crop-tool"
              disabled={!ready || locked}
              onClick={() => handleRotate(-1)}
              title="向左旋转 90°"
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>左旋 90°</span>
            </button>
            <button
              type="button"
              className="cv-crop-tool"
              disabled={!ready || locked}
              onClick={() => handleRotate(1)}
              title="向右旋转 90°"
            >
              <RotateCw size={14} aria-hidden="true" />
              <span>右旋 90°</span>
            </button>
            <button
              type="button"
              className="cv-crop-tool"
              disabled={!ready || locked}
              onClick={handleFlip}
              title="水平翻转"
            >
              <FlipHorizontal2 size={14} aria-hidden="true" />
              <span>水平翻转</span>
            </button>
            <button
              type="button"
              className="cv-crop-tool is-reset"
              disabled={!ready || locked}
              onClick={handleReset}
              title="重置为原图、清除旋转与翻转、恢复自由比例"
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>重置</span>
            </button>
          </div>
        </div>

        <footer className="cv-crop-foot">
          <div className="cv-crop-meta">
            <div className="cv-crop-size">
              <span className="cv-crop-size-label">输出</span>
              <span className="cv-crop-size-value">{ready ? `${outW} × ${outH} px` : '—'}</span>
            </div>
            {applyError ? <span className="cv-crop-error" role="alert">{applyError}</span> : null}
          </div>
          <div className="cv-crop-actions">
            <button type="button" className="cv-crop-btn" onClick={requestCancel}>取消</button>
            <button
              type="button"
              className="cv-crop-btn is-primary"
              onClick={() => { void requestApply(); }}
              disabled={!canApply}
              aria-busy={showBusy}
            >
              {showBusy
                ? <Loader2 size={15} className="cv-crop-spin" aria-hidden="true" />
                : <Check size={15} aria-hidden="true" />}
              <span>裁剪并应用</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

/**
 * Canvas image-crop dialog. Renders through a portal to document.body only while `open` is true.
 * The parent owns the source URL and whatever happens with the exported PNG file.
 */
export function CvCropDialog(props: CvCropDialogProps): ReactPortal | null {
  const { open, ...innerProps } = props;
  if (!open) return null;
  return createPortal(<CropDialogInner {...innerProps} />, document.body);
}

export default CvCropDialog;
