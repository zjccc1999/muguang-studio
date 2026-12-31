// language: TypeScript (React TSX), file: frontend/src/components/RefPreview.tsx
// Shared hover preview for referenced media (image / video / audio) — dark floating card with a real
// player for video and audio. Used by the video studio reference pills and the canvas workspace.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, Film, Image as ImageIcon, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import type { AssetRef } from '../types';
import { refOriginalSrc, refThumbSrc } from './studio/refMedia';
import '../styles/ref-preview.css';

export type PreviewHover = { item: AssetRef; rect: { left: number; top: number; right: number; bottom: number; width: number; height: number } };

export function formatBytes(n?: number | null): string {
  if (!n || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const CATEGORY_TEXT: Record<string, string> = { character: '角色', scene: '场景', prop: '道具', voice: '音色', other: '素材' };

export function refMetaLine(item: AssetRef): string {
  const parts: string[] = [];
  const cat = item.category && item.category !== 'other' ? CATEGORY_TEXT[item.category] : '';
  if (cat) parts.push(cat);
  else parts.push(item.mediaType === 'video' ? '视频' : item.mediaType === 'audio' ? '音频' : '图片');
  if (item.mediaType === 'image' && item.width && item.height) parts.push(`${item.width}×${item.height}`);
  const size = formatBytes(item.size);
  if (size) parts.push(size);
  return parts.join(' · ');
}

function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Compact audio transport used inside hover previews and audio nodes. */
export function MiniAudioPlayer({ src, autoPlay = false, compact = false }: { src: string; autoPlay?: boolean; compact?: boolean }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  const [dur, setDur] = useState(0);
  const [muted, setMuted] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => { setPlaying(false); setCur(0); setDur(0); setFailed(false); }, [src]);

  const toggle = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) el.play().catch(() => setFailed(true));
    else el.pause();
  }, []);

  function seek(v: number) {
    const el = audioRef.current;
    if (!el || !isFinite(dur) || dur <= 0) return;
    el.currentTime = v;
    setCur(v);
  }

  return (
    <div className={`mini-audio ${compact ? 'is-compact' : ''}`}>
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        autoPlay={autoPlay}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setCur(0); }}
        onTimeUpdate={(e) => setCur(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDur(e.currentTarget.duration || 0)}
        onError={() => setFailed(true)}
      />
      <button type="button" className="mini-audio-play" onClick={toggle} disabled={failed} aria-label={playing ? '暂停' : '播放'}>
        {playing ? <Pause size={14}/> : <Play size={14}/>}
      </button>
      <span className="mini-audio-time">{fmtTime(cur)} / {fmtTime(dur)}</span>
      <input
        className="mini-audio-seek"
        type="range"
        min={0}
        max={dur > 0 ? dur : 0}
        step={0.01}
        value={Math.min(cur, dur || 0)}
        onChange={(e) => seek(Number(e.target.value))}
        aria-label="播放进度"
        disabled={failed || !dur}
        style={{ ['--seek' as any]: `${dur > 0 ? Math.min(100, (cur / dur) * 100) : 0}%` }}
      />
      <button type="button" className="mini-audio-mute" onClick={() => { const el = audioRef.current; if (el) { el.muted = !el.muted; setMuted(el.muted); } }} aria-label={muted ? '取消静音' : '静音'}>
        {muted ? <VolumeX size={14}/> : <Volume2 size={14}/>}
      </button>
      {failed && <span className="mini-audio-error">音频无法播放</span>}
    </div>
  );
}

type PopupProps = {
  hover: PreviewHover | null;
  onEnter?: () => void;
  onLeave?: () => void;
  /** Fixed card width in px. */
  width?: number;
};

const POPUP_GAP = 10;

/** Floating preview card. Rendered in a portal so it never clips inside scroll containers or contenteditable atoms. */
export function RefPreviewPopup({ hover, onEnter, onLeave, width = 288 }: PopupProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!hover) { setPos(null); return; }
    const card = cardRef.current;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const h = card ? card.offsetHeight : 220;
    const w = card ? card.offsetWidth : width;
    const r = hover.rect;
    let left = r.left;
    if (left + w > vw - 8) left = vw - w - 8;
    if (left < 8) left = 8;
    let top = r.bottom + POPUP_GAP;
    if (top + h > vh - 8) top = r.top - POPUP_GAP - h;
    if (top < 8) top = Math.min(vh - h - 8, Math.max(8, r.bottom + POPUP_GAP));
    setPos({ left, top });
  }, [hover, width]);

  if (!hover) return null;
  const item = hover.item;
  const kind = item.mediaType === 'video' ? 'video' : item.mediaType === 'audio' ? 'audio' : 'image';
  const original = refOriginalSrc(item);
  const thumb = kind === 'image' ? refThumbSrc(item) : (item.thumbPath || '');
  const Icon = kind === 'video' ? Film : kind === 'audio' ? AudioLines : ImageIcon;
  const meta = refMetaLine(item);
  const node = (
    <div
      ref={cardRef}
      className={`ref-preview-card kind-${kind}`}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width, visibility: pos ? 'visible' : 'hidden' }}
      role="tooltip"
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="ref-preview-head">
        <span className="ref-preview-kind"><Icon size={13}/></span>
        <strong title={item.name}>{item.name}</strong>
        {meta && <small>{meta}</small>}
      </div>
      {kind === 'image' && (
        <div className="ref-preview-media image">
          {original || thumb ? (
            <img src={thumb || original} alt={item.name} draggable={false} onError={(e) => { const img = e.currentTarget; const cur = img.getAttribute('src') || ''; if (original && cur !== original) img.src = original; }} />
          ) : <span className="ref-preview-empty"><ImageIcon size={26}/></span>}
        </div>
      )}
      {kind === 'video' && (
        <div className="ref-preview-media video">
          {original ? (
            <video src={original} poster={thumb || undefined} controls muted playsInline preload="metadata"/>
          ) : <span className="ref-preview-empty"><Film size={26}/></span>}
        </div>
      )}
      {kind === 'audio' && (
        <div className="ref-preview-audio">
          {original ? <MiniAudioPlayer src={original}/> : <span className="ref-preview-empty"><AudioLines size={22}/></span>}
        </div>
      )}
    </div>
  );
  return createPortal(node, document.body);
}
