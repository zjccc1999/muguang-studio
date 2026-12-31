// language: TypeScript (React TSX), file: frontend/src/components/studio/RefShelfStrip.tsx
// Compact 参考素材 shelf for StudioPage: responsive square tiles (grid auto-fill, ≥104px),
// click → lightbox, hover × → remove, "+" add menu (upload / asset picker), "+N" overflow popover.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { Image as ImageIcon, Images, Plus, UploadCloud, X } from 'lucide-react';
import type { AssetRef } from '../../types';
import { categoryLabel } from '../../utils';
import { useClickOutside } from '../../hooks';
import { RefMedia } from './refMedia';
import { Spinner } from '../ui';

const MAX_VISIBLE = 8;
const VISIBLE_WHEN_OVERFLOW = 7;

export type RefShelfStripProps = {
  refs: AssetRef[];
  uploading?: boolean;
  onOpen: (index: number) => void;
  onRemove: (index: number) => void;
  onUpload: () => void;
  onPick: () => void;
};

function typeLabel(ref: AssetRef): string {
  if (ref.mediaType === 'video') return '参考视频';
  if (ref.mediaType === 'audio') return '参考音频';
  const cat = ref.category && ref.category !== 'other' ? categoryLabel(ref.category) : '';
  return cat ? `${cat} · 参考图` : '参考图';
}

function refKey(ref: AssetRef, index: number): string {
  return `${index}|${ref.assetId || ''}|${ref.filePath || ref.url || ref.thumbPath || ref.name}`;
}

// Popovers live inside their wrap element (so useClickOutside sees them) but use position:fixed
// with viewport-clamped coordinates, so the scrolling .studio-editor never clips them.
function useFixedPopover(open: boolean, anchorRef: RefObject<HTMLElement | null>, popRef: RefObject<HTMLElement | null>, gap: number) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const compute = useCallback(() => {
    const a = anchorRef.current;
    const p = popRef.current;
    if (!a || !p) return;
    const r = a.getBoundingClientRect();
    const w = p.offsetWidth || 200;
    const h = p.offsetHeight || 120;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = r.left;
    if (left + w > vw - 8) left = vw - w - 8;
    if (left < 8) left = 8;
    let top = r.bottom + gap;
    if (top + h > vh - 8) top = r.top - gap - h;
    if (top < 8) top = Math.max(8, Math.min(vh - h - 8, r.bottom + gap));
    setPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
  }, [anchorRef, popRef, gap]);
  useLayoutEffect(() => {
    if (!open) { setPos((prev) => (prev ? null : prev)); return; }
    compute();
    const onScroll = (e: Event) => {
      const p = popRef.current;
      if (p && e.target instanceof Node && p.contains(e.target)) return;
      compute();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', compute);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', compute);
    };
  }, [open, compute, popRef]);
  return pos;
}

export function RefShelfStrip({ refs, uploading = false, onOpen, onRemove, onUpload, onPick }: RefShelfStripProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  const menuWrapRef = useClickOutside<HTMLDivElement>(() => setMenuOpen(false));
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuPopRef = useRef<HTMLDivElement | null>(null);
  const moreWrapRef = useClickOutside<HTMLDivElement>(() => setMoreOpen(false));
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const morePopRef = useRef<HTMLDivElement | null>(null);

  const menuPos = useFixedPopover(menuOpen, menuBtnRef, menuPopRef, 6);
  const morePos = useFixedPopover(moreOpen, moreBtnRef, morePopRef, 8);

  const overflow = refs.length > MAX_VISIBLE;
  const visibleCount = overflow ? VISIBLE_WHEN_OVERFLOW : refs.length;
  const visible = refs.slice(0, visibleCount);
  const rest = overflow ? refs.slice(visibleCount).map((ref, i) => ({ ref, index: visibleCount + i })) : [];
  const restCount = rest.length;

  useEffect(() => {
    if (restCount === 0) setMoreOpen((prev) => (prev ? false : prev));
  }, [restCount]);

  useEffect(() => {
    if (!menuOpen && !moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (menuOpen) setMenuOpen(false);
      if (moreOpen) setMoreOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen, moreOpen]);

  const handleRemove = (index: number) => {
    onRemove(index);
  };

  const handleOpen = (index: number) => {
    setMoreOpen(false);
    onOpen(index);
  };

  return (
    <div className="ref-strip">
      {refs.length === 0 && (
        <div className="ref-shelf-empty-compact">
          <ImageIcon size={13}/>
          <span>还没有参考素材，点 + 上传或从资产库选择</span>
        </div>
      )}

      {visible.map((ref, i) => {
        const key = refKey(ref, i);
        return (
          <div className={`ref-thumb type-${ref.mediaType || 'image'}`} key={key}>
            <button
              type="button"
              className="ref-thumb-open"
              onClick={() => handleOpen(i)}
              aria-label={`放大查看 ${ref.name}`}
              title={`${ref.name} · 点击放大查看`}
            >
              <RefMedia item={ref} iconSize={30}/>
            </button>
            <button
              type="button"
              className="ref-thumb-remove"
              onClick={(e: ReactMouseEvent<HTMLButtonElement>) => { e.stopPropagation(); handleRemove(i); }}
              aria-label={`移除 ${ref.name}`}
              title="移除"
            >
              <X size={13}/>
            </button>
          </div>
        );
      })}

      <div className="ref-add-wrap" ref={menuWrapRef}>
        <button
          ref={menuBtnRef}
          type="button"
          className={`ref-add${uploading ? ' is-busy' : ''}`}
          onClick={() => { setMoreOpen(false); setMenuOpen((v) => !v); }}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="添加参考素材"
          title="添加参考素材"
        >
          {uploading ? <Spinner size={30}/> : <Plus size={28}/>}
        </button>
        {menuOpen && (
          <div
            ref={menuPopRef}
            className="ref-strip-menu"
            role="menu"
            style={{ left: menuPos ? menuPos.left : -9999, top: menuPos ? menuPos.top : -9999, visibility: menuPos ? 'visible' : 'hidden' }}
          >
            <button type="button" role="menuitem" disabled={uploading} onClick={() => { setMenuOpen(false); onUpload(); }}>
              <UploadCloud size={14}/><span>上传素材</span><small>{uploading ? '上传中…' : '图片 / 视频 / 音频'}</small>
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onPick(); }}>
              <Images size={14}/><span>从资产库选择</span><small>角色 / 场景 / 道具</small>
            </button>
          </div>
        )}
      </div>

      {restCount > 0 && (
        <div className="ref-more-wrap" ref={moreWrapRef}>
          <button
            ref={moreBtnRef}
            type="button"
            className="ref-more-chip"
            onClick={() => { setMenuOpen(false); setMoreOpen((v) => !v); }}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            title={`还有 ${restCount} 项参考素材`}
            aria-label={`还有 ${restCount} 项参考素材`}
          >
            +{restCount}
          </button>
          {moreOpen && (
            <div
              ref={morePopRef}
              className="ref-more-pop"
              role="dialog"
              aria-label="更多参考素材"
              style={{ left: morePos ? morePos.left : -9999, top: morePos ? morePos.top : -9999, visibility: morePos ? 'visible' : 'hidden' }}
            >
              <div className="ref-more-head"><strong>更多参考素材</strong><span>共 {refs.length} 项</span></div>
              {rest.map(({ ref, index }) => {
                const key = refKey(ref, index);
                return (
                  <div className="ref-more-row" key={key}>
                    <button
                      type="button"
                      className="ref-more-open"
                      onClick={() => handleOpen(index)}
                      title={`${ref.name} · 点击放大查看`}
                    >
                      <span className={`ref-more-thumb type-${ref.mediaType || 'image'}`}>
                        <RefMedia item={ref} iconSize={20}/>
                      </span>
                      <span className="ref-more-text"><strong>{ref.name}</strong><small>{typeLabel(ref)}</small></span>
                    </button>
                    <button type="button" className="ref-more-remove" onClick={() => handleRemove(index)} aria-label={`移除 ${ref.name}`} title="移除">
                      <X size={13}/>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

    </div>
  );
}

export default RefShelfStrip;
