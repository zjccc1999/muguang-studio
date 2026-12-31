// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvImageToolbar.tsx
// Floating action pill for a selected image node. Rendered by the canvas inside the zoomable
// `.cv-world` layer: `left`/`top` are world coordinates and an inverse scale keeps the pill at a
// constant on-screen size regardless of the canvas zoom.
import type { MouseEvent, PointerEvent, ReactElement } from 'react';
import { Bookmark, Crop, Download, Grid2x2, ImageUp } from 'lucide-react';
import '../../styles/canvas-imagetools.css';

export type CvImageToolbarProps = {
  left: number;
  top: number;
  scale: number;
  busy?: boolean;
  onReplace: () => void;   // 修改图片
  onDownload: () => void;  // 下载
  onSaveAsset: () => void; // 收藏/保存到资产库
  onCrop: () => void;      // 裁剪
  onSplit: () => void;     // 切分
};

const ICON_SIZE = 16;

function stop_event(e: PointerEvent<HTMLDivElement> | MouseEvent<HTMLDivElement>): void {
  e.stopPropagation();
}

export function CvImageToolbar({
  left,
  top,
  scale,
  busy = false,
  onReplace,
  onDownload,
  onSaveAsset,
  onCrop,
  onSplit,
}: CvImageToolbarProps): ReactElement {
  const inv = Number.isFinite(scale) && scale > 0 ? 1 / scale : 1;
  const locked = busy === true;

  const has_replace = typeof onReplace === 'function';
  const has_download = typeof onDownload === 'function';
  const has_save = typeof onSaveAsset === 'function';
  const has_crop = typeof onCrop === 'function';
  const has_split = typeof onSplit === 'function';
  const has_leading = has_replace || has_download || has_save;
  const has_trailing = has_crop || has_split;

  return (
    <div
      className={`cv-imagetools${locked ? ' is-busy' : ''}`}
      style={{
        left,
        top,
        transform: `scale(${inv})`,
        transformOrigin: 'bottom left',
      }}
      role="toolbar"
      aria-label="图片工具"
      aria-busy={locked}
      onPointerDown={stop_event}
      onClick={stop_event}
      onDoubleClick={stop_event}
      onContextMenu={stop_event}
    >
      {has_replace ? (
        <button
          type="button"
          className="cv-imagetools-btn"
          title="修改图片"
          aria-label="修改图片"
          disabled={locked}
          onClick={onReplace}
        >
          <ImageUp size={ICON_SIZE} aria-hidden="true" />
          <span>修改图片</span>
        </button>
      ) : null}

      {has_download ? (
        <button
          type="button"
          className="cv-imagetools-btn"
          title="下载"
          aria-label="下载"
          disabled={locked}
          onClick={onDownload}
        >
          <Download size={ICON_SIZE} aria-hidden="true" />
          <span>下载</span>
        </button>
      ) : null}

      {has_save ? (
        <button
          type="button"
          className="cv-imagetools-btn"
          title="收藏"
          aria-label="收藏"
          disabled={locked}
          onClick={onSaveAsset}
        >
          <Bookmark size={ICON_SIZE} aria-hidden="true" />
          <span>收藏</span>
        </button>
      ) : null}

      {has_leading && has_trailing ? <span className="cv-imagetools-sep" aria-hidden="true" /> : null}

      {has_crop ? (
        <button
          type="button"
          className="cv-imagetools-btn"
          title="裁剪"
          aria-label="裁剪"
          disabled={locked}
          onClick={onCrop}
        >
          <Crop size={ICON_SIZE} aria-hidden="true" />
          <span>裁剪</span>
        </button>
      ) : null}

      {has_split ? (
        <button
          type="button"
          className="cv-imagetools-btn"
          title="切分"
          aria-label="切分"
          disabled={locked}
          onClick={onSplit}
        >
          <Grid2x2 size={ICON_SIZE} aria-hidden="true" />
          <span>切分</span>
        </button>
      ) : null}
    </div>
  );
}

export default CvImageToolbar;
