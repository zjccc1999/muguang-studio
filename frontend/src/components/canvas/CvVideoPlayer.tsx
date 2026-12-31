// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvVideoPlayer.tsx
// Video card surface mirroring the reference canvas: media fills the rounded card, a bottom gradient bar
// (play / current time / scrubber / duration / fullscreen) and a top-left mute pill fade in on hover.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { Maximize, Pause, Play, Volume2, VolumeX } from 'lucide-react';

function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export default function CvVideoPlayer({ src, poster, alt, fit = 'contain' }: { src: string; poster?: string; alt?: string; fit?: 'cover' | 'contain' }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  const [dur, setDur] = useState(0);
  const [muted, setMuted] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => { setPlaying(false); setCur(0); setDur(0); setFailed(false); setMuted(false); }, [src]);

  const toggle = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) el.play().catch(() => setFailed(true));
    else el.pause();
  }, []);

  const toggleMute = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = !el.muted;
    setMuted(el.muted);
  }, []);

  const seek = (v: number): void => {
    const el = videoRef.current;
    if (!el || !isFinite(dur) || dur <= 0) return;
    el.currentTime = v;
    setCur(v);
  };

  const fullscreen = (): void => {
    const el = wrapRef.current;
    if (!el) return;
    if (document.fullscreenElement) { void document.exitFullscreen().catch(() => {}); return; }
    if (el.requestFullscreen) void el.requestFullscreen().catch(() => {});
  };

  const stop = (e: ReactPointerEvent): void => { e.stopPropagation(); };
  const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;

  return (
    <div ref={wrapRef} className={`cv-video is-${fit}${playing ? ' is-playing' : ''}`}>
      <video
        ref={videoRef}
        className="cv-video-el"
        src={src}
        poster={poster || undefined}
        playsInline
        preload="metadata"
        aria-label={alt || '视频'}
        onClick={toggle}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setCur(0); }}
        onTimeUpdate={(e) => setCur(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDur(e.currentTarget.duration || 0)}
        onError={() => setFailed(true)}
      />
      <div className="cv-video-top">
        <button
          type="button"
          className="cv-video-ico is-round"
          title={muted ? '取消静音' : '静音'}
          aria-label={muted ? '取消静音' : '静音'}
          onPointerDown={stop}
          onClick={(e) => { e.stopPropagation(); toggleMute(); }}
        >
          {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
        </button>
      </div>
      <div className="cv-video-bar" onPointerDown={stop} onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="cv-video-ico"
          title={playing ? '暂停' : '播放'}
          aria-label={playing ? '暂停' : '播放'}
          onClick={(e) => { e.stopPropagation(); toggle(); }}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <span className="cv-video-time is-cur">{fmtTime(cur)}</span>
        <input
          className="cv-video-seek"
          type="range"
          min={0}
          max={dur > 0 ? dur : 0}
          step={0.01}
          value={Math.min(cur, dur || 0)}
          disabled={failed || !dur}
          aria-label="播放进度"
          style={{ '--seek': `${pct}%` } as CSSProperties}
          onChange={(e) => seek(Number(e.target.value))}
        />
        <span className="cv-video-time is-dur">{fmtTime(dur)}</span>
        <button
          type="button"
          className="cv-video-ico"
          title="全屏"
          aria-label="全屏"
          onClick={(e) => { e.stopPropagation(); fullscreen(); }}
        >
          <Maximize size={14} />
        </button>
      </div>
      {failed && <span className="cv-video-error">视频无法播放</span>}
    </div>
  );
}
