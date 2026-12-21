// language: TypeScript (React TSX), file: frontend/src/components/studio/refMedia.tsx
// Shared reference helpers for the video/image studio pages: asset↔ref mapping, thumbnail URLs with fallback, and list merging.
import { memo, useState } from 'react';
import { AudioLines, Film, Image as ImageIcon } from 'lucide-react';
import type { Asset, AssetRef } from '../../types';

export const MAX_STUDIO_REFS = 30;

export function normalizeRef(ref: AssetRef | null | undefined): AssetRef | null {
  if (!ref || typeof ref !== 'object') return null;
  const filePath = ref.filePath || ref.url || '';
  return { ...ref, filePath, url: ref.url || filePath };
}

export function assetToRef(asset: Asset): AssetRef {
  return {
    assetId: asset.id, name: asset.name, mediaType: asset.type, category: asset.category,
    filePath: asset.filePath, url: asset.filePath, thumbPath: asset.thumbPath || '', mime: asset.mime, size: asset.size
  };
}

// 网格/缩略图优先走 512px JPEG；老素材在补图完成前按 assetId 推导，404 时由 RefMedia 回退到原图。
export function refThumbSrc(ref: AssetRef): string {
  if (ref.thumbPath) return ref.thumbPath;
  if (ref.assetId && ref.mediaType !== 'audio') return `/media/thumbs/asset_${ref.assetId}.jpg`;
  return ref.url || ref.filePath || '';
}

export function refOriginalSrc(ref: AssetRef): string {
  return ref.url || ref.filePath || '';
}

function refDedupeKey(ref: AssetRef): string {
  return ref.assetId ? `asset:${ref.assetId}` : `url:${ref.url || ref.filePath || ref.name}`;
}

// Keep the base list as-is, append de-duplicated incoming refs up to `limit`; reports how many could not fit.
export function mergeRefs(base: AssetRef[], incoming: AssetRef[], limit: number): { refs: AssetRef[]; added: number; overflow: number } {
  const refs = limit > 0 ? base.slice(0, limit) : [];
  const seen = new Set(refs.map(refDedupeKey));
  let added = 0;
  let overflow = 0;
  for (const ref of incoming) {
    const key = refDedupeKey(ref);
    if (seen.has(key)) continue;
    if (refs.length >= limit) { overflow++; continue; }
    refs.push(ref);
    seen.add(key);
    added++;
  }
  return { refs, added, overflow };
}

type RefMediaProps = { item: AssetRef; iconSize?: number; loading?: 'lazy' | 'eager'; alt?: string };

// 引用素材/首尾帧的媒体缩略图：先缩略图，失败一次后回退原图，再失败显示类型图标，永不出现裂图。
function RefMediaInner({ item, iconSize = 16, loading = 'lazy', alt = '' }: RefMediaProps) {
  const isImage = item.mediaType !== 'video' && item.mediaType !== 'audio';
  const original = refOriginalSrc(item);
  const initialSrc = isImage
    ? refThumbSrc(item)
    : (item.mediaType === 'video' && item.thumbPath ? item.thumbPath : '');
  const [src, setSrc] = useState(initialSrc);
  if (!src) {
    return isImage ? <ImageIcon size={iconSize}/> : item.mediaType === 'video' ? <Film size={iconSize}/> : <AudioLines size={iconSize}/>;
  }
  return (
    <img
      src={src}
      alt={alt}
      loading={loading}
      decoding="async"
      draggable={false}
      onError={() => {
        if (isImage && original && src !== original) { setSrc(original); return; }
        setSrc('');
      }}
    />
  );
}

function refMediaKey(item: AssetRef): string {
  return `${item.assetId || ''}|${item.mediaType || ''}|${item.thumbPath || ''}|${item.url || ''}|${item.filePath || ''}`;
}

export const RefMedia = memo(function RefMedia({ item, iconSize = 16, loading = 'lazy', alt = '' }: RefMediaProps) {
  return <RefMediaInner key={refMediaKey(item)} item={item} iconSize={iconSize} loading={loading} alt={alt}/>;
});
