// language: TSX, file: frontend/src/components/ReferenceLightbox.tsx
// Immersive reference-asset lightbox (image / video / audio) for the video studio.
// Rendered through a portal on document.body so it sits above every app modal (z-index 1200).
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactPortal,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AudioLines,
  ChevronLeft,
  ChevronRight,
  Film,
  Image as ImageIcon,
  Maximize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import '../styles/reference-lightbox.css';

export interface LightboxItem {
  key: string;
  name: string;
  mediaType: 'image' | 'video' | 'audio' | string;
  src: string;        // full-resolution original for enlargement
  thumb?: string;     // optional small thumbnail for the filmstrip (images / videos)
  badge?: string;     // e.g. "@图1", "首帧", "参考素材 2"
  caption?: string;   // e.g. "角色三视图 · 角色"
  poster?: string;    // optional video poster
}

export interface ReferenceLightboxProps {
  items: LightboxItem[];
  index: number | null;            // null or out of range => closed / nothing rendered
  onIndexChange: (index: number) => void;
  onClose: () => void;
}

interface Pan {
  x: number;
  y: number;
}

interface ViewState {
  zoom: number;
  pan: Pan;
}

type ImageStatus = 'loading' | 'loaded' | 'error';

interface ImageState {
  id: string;
  status: ImageStatus;
}

interface PressState {
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  moved: boolean;
  panning: boolean;
  onEmpty: boolean;
  onMedia: boolean;
}

interface TapState {
  t: number;
  x: number;
  y: number;
  pointerType: string;
}

const ZOOM_MIN = 1;
const ZOOM_MAX = 5;
const ZOOM_STEP = 0.25;
const ZOOM_DOUBLE = 2;
const DRAG_THRESHOLD_PX = 4;
const DOUBLE_TAP_MS = 340;
const DOUBLE_TAP_SLOP_PX = 10;
const MEDIA_TRANSFORM_SELECTOR = '.ref-lightbox-transform';
const ZERO_PAN: Pan = { x: 0, y: 0 };
const DEFAULT_VIEW: ViewState = { zoom: ZOOM_MIN, pan: ZERO_PAN };

function roundZoom(value: number): number {
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
  return Math.round(clamped * 1000) / 1000;
}

function panLimit(rendered: number, viewport: number): number {
  if (viewport <= 0 || rendered <= 0) return 0;
  // Larger than the stage: stop exactly when an image edge reaches a stage edge (no dark gap).
  if (rendered >= viewport) return (rendered - viewport) / 2;
  // Smaller than the stage: let the image roam over half of the leftover space per side,
  // tapering to zero at the boundary so zooming never produces a jump in pan range.
  return (viewport - rendered) / 4;
}

function clampPan(pan: Pan, zoom: number, stageW: number, stageH: number, imgW: number, imgH: number): Pan {
  if (zoom <= ZOOM_MIN) return ZERO_PAN;
  const maxX = panLimit(imgW * zoom, stageW);
  const maxY = panLimit(imgH * zoom, stageH);
  const x = Math.max(-maxX, Math.min(maxX, pan.x));
  const y = Math.max(-maxY, Math.min(maxY, pan.y));
  if (x === pan.x && y === pan.y) return pan;
  return { x, y };
}

export function ReferenceLightbox({ items, index, onIndexChange, onClose }: ReferenceLightboxProps): ReactPortal | null {
  const total = items.length;
  const safeIndex = typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < total ? index : -1;
  const open = safeIndex >= 0;
  const item = open ? items[safeIndex] : null;
  const mediaType = item ? item.mediaType : '';
  const isImage = mediaType === 'image';
  const isVideo = mediaType === 'video';
  const isAudio = mediaType === 'audio';
  // Identity of what is on screen right now: any change resets zoom, pan and transient input state.
  const activeId = item ? `${safeIndex}\u0000${item.key}\u0000${item.src}` : '';

  // ----- refs (all declared before any early return) -----
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const activeThumbRef = useRef<HTMLButtonElement>(null);

  const viewRef = useRef<ViewState>(DEFAULT_VIEW);
  const pressRef = useRef<PressState | null>(null);
  const lastTapRef = useRef<TapState | null>(null);
  const onCloseRef = useRef(onClose);
  const onIndexChangeRef = useRef(onIndexChange);
  const navRef = useRef({ index: safeIndex, total });

  // ----- state -----
  const [view, setView] = useState<ViewState>(DEFAULT_VIEW);
  const [viewId, setViewId] = useState('');
  const [imageState, setImageState] = useState<ImageState>({ id: '', status: 'loading' });
  const [videoErrorId, setVideoErrorId] = useState('');
  const [videoRetry, setVideoRetry] = useState(0);
  const [audioErrorId, setAudioErrorId] = useState('');
  const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({});
  const [dragging, setDragging] = useState(false);

  // Latest callbacks / navigation context for window-level listeners (stable identities, no re-subscribe churn).
  onCloseRef.current = onClose;
  onIndexChangeRef.current = onIndexChange;
  navRef.current = { index: safeIndex, total };

  // Switching items or closing resets zoom + pan before the browser paints (no flash of the old zoom).
  if (viewId !== activeId) {
    setViewId(activeId);
    setView(DEFAULT_VIEW);
    viewRef.current = DEFAULT_VIEW;
  }

  const imgStatus: ImageStatus = imageState.id === activeId ? imageState.status : 'loading';
  const imageFailed = isImage && imgStatus === 'error';
  const canZoom = isImage && !imageFailed;
  const videoFailed = isVideo && videoErrorId === activeId;
  const audioFailed = isAudio && audioErrorId === activeId;

  // ----- stable view helpers -----
  const commitView = useCallback((next: ViewState) => {
    const prev = viewRef.current;
    if (prev.zoom === next.zoom && prev.pan.x === next.pan.x && prev.pan.y === next.pan.y) return;
    viewRef.current = next;
    setView(next);
  }, []);

  const clampPanToStage = useCallback((pan: Pan, zoom: number): Pan => {
    if (zoom <= ZOOM_MIN) return ZERO_PAN;
    const stage = stageRef.current;
    const img = imageRef.current;
    if (!stage || !img) return pan;
    const stageW = stage.clientWidth;
    const stageH = stage.clientHeight;
    const imgW = img.offsetWidth;
    const imgH = img.offsetHeight;
    if (stageW <= 0 || stageH <= 0 || imgW <= 0 || imgH <= 0) return pan;
    return clampPan(pan, zoom, stageW, stageH, imgW, imgH);
  }, []);

  const zoomTo = useCallback((target: number) => {
    const cur = viewRef.current;
    const nextZoom = roundZoom(target);
    if (nextZoom === cur.zoom) return;
    if (nextZoom <= ZOOM_MIN) {
      commitView(DEFAULT_VIEW);
      return;
    }
    commitView({ zoom: nextZoom, pan: clampPanToStage(cur.pan, nextZoom) });
  }, [clampPanToStage, commitView]);

  const stepZoom = useCallback((direction: 1 | -1) => {
    zoomTo(viewRef.current.zoom + direction * ZOOM_STEP);
  }, [zoomTo]);

  const resetZoom = useCallback(() => {
    zoomTo(ZOOM_MIN);
  }, [zoomTo]);

  const toggleZoomMode = useCallback(() => {
    zoomTo(viewRef.current.zoom > ZOOM_MIN ? ZOOM_MIN : ZOOM_DOUBLE);
  }, [zoomTo]);

  const goRelative = useCallback((delta: number) => {
    const { index: cur, total: count } = navRef.current;
    if (cur < 0 || count <= 1) return;
    const next = (cur + delta + count) % count;
    if (next !== cur) onIndexChangeRef.current(next);
  }, []);

  // ----- effects (all unconditional, before the early return) -----

  // Body scroll lock + focus hand-off to the dialog; restores both on close / unmount.
  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.style.overflow = 'hidden';
    const dialog = dialogRef.current;
    if (dialog) {
      try {
        dialog.focus({ preventScroll: true });
      } catch {
        dialog.focus();
      }
    }
    return () => {
      document.body.style.overflow = previousOverflow;
      if (previousFocus && previousFocus.isConnected) {
        try {
          previousFocus.focus({ preventScroll: true });
        } catch {
          /* the trigger element cannot take focus anymore — nothing to restore */
        }
      }
    };
  }, [open]);

  // Keyboard: Esc closes, arrows wrap through items, +/= -/_ 0 drive zoom for images.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Tab') {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const items = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], video[controls], audio[controls], [tabindex]:not([tabindex="-1"])'))
          .filter((el) => el.getClientRects().length > 0);
        if (!items.length) { event.preventDefault(); dialog.focus(); return; }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        const outside = !active || !dialog.contains(active) || active === dialog;
        if (event.shiftKey && (outside || active === first)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (outside || active === last)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      switch (event.key) {
        case 'Escape':
          event.preventDefault();
          if (!event.repeat) onCloseRef.current();
          break;
        case 'ArrowLeft':
          if (navRef.current.total > 1) {
            event.preventDefault();
            goRelative(-1);
          }
          break;
        case 'ArrowRight':
          if (navRef.current.total > 1) {
            event.preventDefault();
            goRelative(1);
          }
          break;
        case '+':
        case '=':
          if (canZoom) {
            event.preventDefault();
            stepZoom(1);
          }
          break;
        case '-':
        case '_':
          if (canZoom) {
            event.preventDefault();
            stepZoom(-1);
          }
          break;
        case '0':
          if (canZoom) {
            event.preventDefault();
            resetZoom();
          }
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, canZoom, goRelative, stepZoom, resetZoom]);

  // Wheel over the stage zooms images. React attaches wheel listeners passively, so use a native
  // non-passive listener to be able to call preventDefault() and stop the page from scrolling.
  useEffect(() => {
    if (!open || !canZoom) return;
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 120 : 1;
      const delta = event.deltaY * unit;
      const sensitivity = event.ctrlKey ? 0.01 : 0.0018;
      // Smooth, proportional zoom (trackpad pinch arrives as ctrl+wheel with small deltas);
      // toolbar buttons and keys stay on the crisp 0.25 step grid.
      const factor = Math.min(1.35, Math.max(1 / 1.35, Math.exp(-delta * sensitivity)));
      zoomTo(viewRef.current.zoom * factor);
    };
    stage.addEventListener('wheel', handleWheel, { passive: false });
    return () => stage.removeEventListener('wheel', handleWheel);
  }, [open, canZoom, activeId, zoomTo]);

  // Keep the active filmstrip thumbnail centered in view.
  useEffect(() => {
    if (!open) return;
    const track = stripRef.current;
    const thumb = activeThumbRef.current;
    if (!track || !thumb) return;
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    if (maxScroll <= 0) return;
    const target = thumb.offsetLeft - (track.clientWidth - thumb.offsetWidth) / 2;
    const left = Math.min(maxScroll, Math.max(0, target));
    const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof track.scrollTo === 'function') {
      try {
        track.scrollTo({ left, behavior: reduceMotion ? 'auto' : 'smooth' });
      } catch {
        track.scrollLeft = left;
      }
    } else {
      track.scrollLeft = left;
    }
  }, [open, safeIndex, activeId, total]);

  // A new item (or closing mid-drag) drops any in-flight press so stale pointer ids can never pan.
  useEffect(() => {
    pressRef.current = null;
    lastTapRef.current = null;
    setDragging(false);
  }, [open, activeId]);

  // ----- pointer handling on the stage (pan, empty-area click-to-close, double-click / double-tap zoom) -----

  const beginPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!event.isPrimary) return;
    const target = event.target as Element | null;
    const onEmpty = !target || target === stage;
    const onMedia = !onEmpty && Boolean(target && typeof target.closest === 'function' && target.closest(MEDIA_TRANSFORM_SELECTOR));
    // Nav buttons, video controls, the audio card, fallback buttons… keep their native behavior.
    if (!onEmpty && !onMedia) return;

    const previous = pressRef.current;
    if (previous && previous.pointerId !== event.pointerId && previous.panning) {
      try {
        stage.releasePointerCapture(previous.pointerId);
      } catch {
        /* capture already released by the browser */
      }
      setDragging(false);
    }

    const zoomNow = viewRef.current.zoom;
    const panning = canZoom && zoomNow > ZOOM_MIN && (onMedia || onEmpty);
    pressRef.current = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewRef.current.pan.x,
      originY: viewRef.current.pan.y,
      moved: false,
      panning,
      onEmpty,
      onMedia,
    };
    // Suppress text selection / native drag / synthetic compatibility clicks for our own gestures.
    event.preventDefault();
    if (!panning) return;
    setDragging(true);
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      /* pointer capture is best-effort; pan still works while the pointer stays over the stage */
    }
  };

  const movePointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    const dx = event.clientX - press.startX;
    const dy = event.clientY - press.startY;
    if (!press.moved) {
      if (Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
      press.moved = true;
    }
    if (!press.panning) return;
    const zoomNow = viewRef.current.zoom;
    if (zoomNow <= ZOOM_MIN) return;
    const nextPan = clampPanToStage({ x: press.originX + dx, y: press.originY + dy }, zoomNow);
    commitView({ zoom: zoomNow, pan: nextPan });
  };

  const endPointer = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    pressRef.current = null;
    if (press.panning) {
      const stage = stageRef.current;
      if (stage) {
        try {
          stage.releasePointerCapture(event.pointerId);
        } catch {
          /* already released implicitly */
        }
      }
      setDragging(false);
    }
    if (cancelled || press.moved) {
      // A real drag never counts toward click-to-close or double-click zoom.
      lastTapRef.current = null;
      return;
    }

    const stage = stageRef.current;
    if (press.onEmpty) {
      // The dark area around the media closes the viewer (with or without pointer capture).
      if (stage && event.target === stage) onCloseRef.current();
      return;
    }

    if (press.onMedia && canZoom) {
      const now = Date.now();
      const prev = lastTapRef.current;
      const isDoubleTap = Boolean(
        prev &&
        prev.pointerType === press.pointerType &&
        now - prev.t <= DOUBLE_TAP_MS &&
        Math.abs(press.startX - prev.x) <= DOUBLE_TAP_SLOP_PX &&
        Math.abs(press.startY - prev.y) <= DOUBLE_TAP_SLOP_PX
      );
      if (isDoubleTap) {
        lastTapRef.current = null;
        toggleZoomMode();
      } else {
        lastTapRef.current = { t: now, x: press.startX, y: press.startY, pointerType: press.pointerType };
      }
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    endPointer(event, false);
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    endPointer(event, true);
  };

  const handleLostCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    pressRef.current = null;
    if (press.panning) setDragging(false);
  };

  const handleImageLoad = () => {
    setImageState({ id: activeId, status: 'loaded' });
    const cur = viewRef.current;
    if (cur.zoom > ZOOM_MIN) {
      const nextPan = clampPanToStage(cur.pan, cur.zoom);
      if (nextPan.x !== cur.pan.x || nextPan.y !== cur.pan.y) commitView({ zoom: cur.zoom, pan: nextPan });
    }
  };

  const handleImageError = () => {
    setImageState({ id: activeId, status: 'error' });
    commitView(DEFAULT_VIEW);
    setDragging(false);
  };

  if (!open || !item) return null;

  const zoomPercent = Math.round(view.zoom * 100);
  const zoomed = canZoom && view.zoom > ZOOM_MIN;
  const transformStyle: CSSProperties = {
    transform: `translate(${view.pan.x}px, ${view.pan.y}px) scale(${view.zoom})`,
    willChange: zoomed ? 'transform' : undefined,
  };
  const panelClass = [
    'ref-lightbox-panel',
    total > 1 ? 'has-multiple' : 'is-single',
    isImage ? 'is-image' : isVideo ? 'is-video' : isAudio ? 'is-audio' : 'is-unknown',
  ].join(' ');
  const stageClass = [
    'ref-lightbox-stage',
    isImage ? 'is-image' : '',
    isVideo ? 'is-video' : '',
    isAudio ? 'is-audio' : '',
    zoomed ? 'is-zoomed' : '',
    zoomed && dragging ? 'is-dragging' : '',
  ].filter(Boolean).join(' ');

  return createPortal(
    <div
      ref={dialogRef}
      className="ref-lightbox-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="素材预览"
      tabIndex={-1}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className={panelClass}>
        <header className="ref-lightbox-head">
          <div className="ref-lightbox-identity">
            {item.badge ? <span className="ref-lightbox-badge">{item.badge}</span> : null}
            <strong className="ref-lightbox-name" title={item.name}>{item.name}</strong>
            {item.caption ? <span className="ref-lightbox-caption" title={item.caption}>{item.caption}</span> : null}
          </div>
          <div className="ref-lightbox-actions">
            {total > 1 ? (
              <span className="ref-lightbox-counter" aria-live="polite">{safeIndex + 1} / {total}</span>
            ) : null}
            {canZoom ? (
              <div className="ref-lightbox-zoom" role="group" aria-label="缩放控制">
                <button
                  type="button"
                  className="ref-lightbox-tool"
                  aria-label="缩小"
                  title="缩小（-）"
                  disabled={view.zoom <= ZOOM_MIN}
                  onClick={() => stepZoom(-1)}
                >
                  <ZoomOut size={17} />
                </button>
                <button
                  type="button"
                  className="ref-lightbox-zoom-value"
                  title="点击恢复 100%"
                  onClick={resetZoom}
                >
                  {zoomPercent}%
                </button>
                <button
                  type="button"
                  className="ref-lightbox-tool"
                  aria-label="放大"
                  title="放大（+）"
                  disabled={view.zoom >= ZOOM_MAX}
                  onClick={() => stepZoom(1)}
                >
                  <ZoomIn size={17} />
                </button>
                <span className="ref-lightbox-zoom-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="ref-lightbox-tool ref-lightbox-fit"
                  aria-label="适应屏幕"
                  title="适应屏幕（0）"
                  onClick={resetZoom}
                >
                  <Maximize2 size={16} />
                  <span className="ref-lightbox-fit-label">适应屏幕</span>
                </button>
              </div>
            ) : null}
            <button
              type="button"
              className="ref-lightbox-close"
              aria-label="关闭预览"
              title="关闭（Esc）"
              onClick={onClose}
            >
              <X size={20} />
            </button>
          </div>
        </header>

        <div
          ref={stageRef}
          className={stageClass}
          onPointerDown={beginPointer}
          onPointerMove={movePointer}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={handleLostCapture}
        >
          {isImage ? (
            <>
              {imgStatus !== 'error' ? (
                <div key={activeId} className="ref-lightbox-transform" style={transformStyle}>
                  <img
                    ref={imageRef}
                    className="ref-lightbox-image"
                    src={item.src}
                    alt={item.name}
                    draggable={false}
                    decoding="async"
                    onLoad={handleImageLoad}
                    onError={handleImageError}
                  />
                </div>
              ) : (
                <div className="ref-lightbox-fallback" role="alert">
                  <span className="ref-lightbox-fallback-icon"><AlertCircle size={28} /></span>
                  <strong>图片加载失败</strong>
                  <p title={item.name}>{item.name}</p>
                  <small>原图可能已被移走或链接已失效，可切换其他素材继续查看。</small>
                </div>
              )}
              {imgStatus === 'loading' ? (
                <div className="ref-lightbox-loading" aria-hidden="true">
                  <span className="ref-lightbox-spinner" />正在加载原图…
                </div>
              ) : null}
            </>
          ) : null}

          {isVideo ? (
            videoFailed ? (
              <div className="ref-lightbox-fallback" role="alert">
                <span className="ref-lightbox-fallback-icon"><AlertCircle size={28} /></span>
                <strong>视频加载失败</strong>
                <p title={item.name}>{item.name}</p>
                <small>视频可能尚未转码完成或链接已失效。</small>
                <button
                  type="button"
                  className="ref-lightbox-retry"
                  onClick={() => {
                    setVideoErrorId('');
                    setVideoRetry((count) => count + 1);
                  }}
                >
                  <RotateCcw size={14} />重新加载
                </button>
              </div>
            ) : (
              <div className="ref-lightbox-video-wrap" key={`${activeId}:${videoRetry}`}>
                <video
                  key={item.key}
                  className="ref-lightbox-video"
                  src={item.src}
                  poster={item.poster}
                  controls
                  autoPlay
                  playsInline
                  preload="metadata"
                  onError={() => setVideoErrorId(activeId)}
                />
              </div>
            )
          ) : null}

          {isAudio ? (
            <div className="ref-lightbox-audio-card" key={activeId}>
              <div className="ref-lightbox-audio-art" aria-hidden="true">
                <AudioLines size={44} />
              </div>
              <div className="ref-lightbox-audio-meta">
                <strong title={item.name}>{item.name}</strong>
                <span>{item.caption || '参考音频'}</span>
              </div>
              <audio
                key={item.key}
                className="ref-lightbox-audio-player"
                src={item.src}
                controls
                autoPlay
                onError={() => setAudioErrorId(activeId)}
              />
              {audioFailed ? (
                <span className="ref-lightbox-audio-error" role="alert">
                  <AlertCircle size={13} />音频加载失败，请检查文件后重试
                </span>
              ) : (
                <small className="ref-lightbox-audio-tip">若浏览器阻止自动播放，点击播放键即可试听</small>
              )}
            </div>
          ) : null}

          {!isImage && !isVideo && !isAudio ? (
            <div className="ref-lightbox-fallback" role="alert">
              <span className="ref-lightbox-fallback-icon"><AlertCircle size={28} /></span>
              <strong>暂不支持预览该素材</strong>
              <p title={item.name}>{item.name}</p>
              <small>当前仅支持图片、视频与音频的放大预览。</small>
            </div>
          ) : null}

          {total > 1 ? (
            <>
              <button
                type="button"
                className="ref-lightbox-nav ref-lightbox-nav-prev"
                aria-label="上一项"
                title="上一项（←）"
                onClick={() => goRelative(-1)}
              >
                <ChevronLeft size={24} />
              </button>
              <button
                type="button"
                className="ref-lightbox-nav ref-lightbox-nav-next"
                aria-label="下一项"
                title="下一项（→）"
                onClick={() => goRelative(1)}
              >
                <ChevronRight size={24} />
              </button>
            </>
          ) : null}
        </div>

        {total > 1 ? (
          <div className="ref-lightbox-strip" role="group" aria-label="素材缩略图">
            <div className="ref-lightbox-strip-track" ref={stripRef}>
              {items.map((it, i) => {
                const active = i === safeIndex;
                const thumbSrc = it.thumb || (it.mediaType === 'image' ? it.src : '');
                const thumbKey = `${it.key}\u0000${it.thumb || it.src}`;
                const showThumbImage = Boolean(thumbSrc) && !brokenThumbs[thumbKey];
                return (
                  <button
                    key={`${it.key}-${i}`}
                    ref={active ? activeThumbRef : undefined}
                    type="button"
                    className={`ref-lightbox-thumb${active ? ' is-active' : ''}`}
                    aria-label={`第 ${i + 1} 项：${it.name}`}
                    aria-current={active ? 'true' : undefined}
                    title={it.name}
                    onClick={() => {
                      if (!active) onIndexChange(i);
                    }}
                  >
                    {showThumbImage ? (
                      <img
                        src={thumbSrc}
                        alt=""
                        draggable={false}
                        loading="lazy"
                        onError={() => {
                          setBrokenThumbs((prev) => (prev[thumbKey] ? prev : { ...prev, [thumbKey]: true }));
                        }}
                      />
                    ) : (
                      <span className="ref-lightbox-thumb-fallback">
                        {it.mediaType === 'video' ? <Film size={18} /> : it.mediaType === 'audio' ? <AudioLines size={18} /> : <ImageIcon size={18} />}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </div>,
    document.body
  );
}

export default ReferenceLightbox;
