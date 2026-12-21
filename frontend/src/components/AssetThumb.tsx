import { useState } from 'react';
import { AudioLines, Film, Image as ImageIcon, Play } from 'lucide-react';
import type { Asset } from '../types';
import { CATEGORY_LABELS } from '../constants';

const WAVE_BARS = [28, 46, 72, 36, 88, 58, 30, 64, 82, 44, 70, 34, 54, 90, 48, 68, 32, 58, 78, 40, 62, 30, 52, 74];

export function Waveform({ active, bars = 18 }: { active?: boolean; bars?: number }) {
  return (
    <div className={`waveform ${active ? 'is-active' : ''}`} aria-hidden="true">
      {Array.from({ length: bars }, (_, i) => (
        <span key={i} style={{ height: `${WAVE_BARS[i % WAVE_BARS.length]}%`, animationDelay: `${(i % 7) * 0.08}s` }}/>
      ))}
    </div>
  );
}

export function AssetThumb({ asset, className = '', showType = true }: { asset: Pick<Asset, 'type' | 'filePath' | 'thumbPath' | 'name' | 'category'>; className?: string; showType?: boolean }) {
  // Remember only the thumb URL that failed. A new asset (different thumbPath) is
  // tried fresh, and the same broken thumb never retries — so no onError loop.
  const [brokenThumb, setBrokenThumb] = useState<string | null>(null);
  const usableThumb = asset.thumbPath && asset.thumbPath !== brokenThumb ? asset.thumbPath : '';

  if (asset.type === 'image') {
    return (
      <div className={`asset-thumb asset-thumb-image ${className}`}>
        <img
          src={usableThumb || asset.filePath}
          alt={asset.name}
          loading="lazy"
          decoding="async"
          draggable={false}
          fetchPriority="low"
          onError={usableThumb ? () => setBrokenThumb(asset.thumbPath) : undefined}
        />
        {showType && <span className="asset-type-chip"><ImageIcon size={11}/>{CATEGORY_LABELS[asset.category] || '图片'}</span>}
      </div>
    );
  }
  if (asset.type === 'video') {
    return (
      <div className={`asset-thumb asset-thumb-video ${className}`}>
        {usableThumb ? (
          <img
            src={usableThumb}
            alt={asset.name}
            loading="lazy"
            decoding="async"
            draggable={false}
            fetchPriority="low"
            onError={() => setBrokenThumb(asset.thumbPath)}
          />
        ) : <div className="asset-video-placeholder"><Film size={26}/></div>}
        <span className="asset-play-chip"><Play size={14} fill="currentColor"/></span>
        {showType && <span className="asset-type-chip"><Film size={11}/>视频</span>}
      </div>
    );
  }
  return (
    <div className={`asset-thumb asset-thumb-audio ${className}`}>
      <div className="audio-orb"><AudioLines size={26}/></div>
      <Waveform bars={22}/>
      {showType && <span className="asset-type-chip"><AudioLines size={11}/>音频</span>}
    </div>
  );
}
