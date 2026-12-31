// language: TypeScript, file: frontend/src/components/canvas/CvZoombar.tsx
// Bottom-left chrome bar: undo/redo, grid toggle, fit view, and zoom controls driven entirely by props.
import type { CSSProperties } from 'react';
import { Grid3x3, Keyboard, Map as MapIcon, Minus, Plus, Redo2, Scan, Undo2 } from 'lucide-react';
import '../../styles/canvas-chrome.css';

export interface CvZoombarProps {
  canUndo: boolean;
  canRedo: boolean;
  onUndo(): void;
  onRedo(): void;
  showGrid: boolean;
  onToggleGrid(): void;
  zoom: number;
  minZoom: number;
  maxZoom: number;
  onZoomOut(): void;
  onZoomIn(): void;
  onZoomTo(z: number): void;
  onFit(): void;
  minimapOn?: boolean;
  onToggleMinimap?: () => void;
  onHelp?: () => void;
}

export default function CvZoombar(props: CvZoombarProps) {
  const {
    canUndo, canRedo, onUndo, onRedo, showGrid, onToggleGrid,
    zoom, minZoom, maxZoom, onZoomOut, onZoomIn, onZoomTo, onFit,
    minimapOn, onToggleMinimap, onHelp,
  } = props;

  const lo = Number.isFinite(minZoom) && minZoom > 0 ? minZoom : 0.2;
  const hi = Number.isFinite(maxZoom) && maxZoom > lo ? maxZoom : Math.max(lo + 0.01, 2.5);
  const cur = Math.min(hi, Math.max(lo, Number.isFinite(zoom) && zoom > 0 ? zoom : 1));
  const pct = Math.round(cur * 100);
  const step = hi - lo <= 10 ? 0.01 : (hi - lo) / 200;
  const fill = hi > lo ? ((cur - lo) / (hi - lo)) * 100 : 0;
  const atMin = cur <= lo + 1e-6;
  const atMax = cur >= hi - 1e-6;
  const rangeStyle = { '--cvh-pct': `${fill.toFixed(2)}%` } as CSSProperties;
  const resetTo = Math.min(hi, Math.max(lo, 1));

  return (
    <div className={`cvh-zoombar${onToggleMinimap || onHelp ? ' has-extras' : ''}`} role="group" aria-label="视图缩放">
      <button type="button" className="cvh-zb-btn" onClick={onUndo} disabled={!canUndo} title="撤销 (Ctrl+Z)" aria-label="撤销">
        <Undo2 size={16} />
      </button>
      <button type="button" className="cvh-zb-btn" onClick={onRedo} disabled={!canRedo} title="重做 (Ctrl+Shift+Z)" aria-label="重做">
        <Redo2 size={16} />
      </button>

      <span className="cvh-zb-div" aria-hidden="true" />

      <button
        type="button"
        className={`cvh-zb-btn${showGrid ? ' is-active' : ''}`}
        onClick={onToggleGrid}
        title={showGrid ? '隐藏网格' : '显示网格'}
        aria-label={showGrid ? '隐藏网格' : '显示网格'}
        aria-pressed={showGrid}
      >
        <Grid3x3 size={16} />
      </button>
      <button type="button" className="cvh-zb-btn" onClick={onFit} title="适配视图" aria-label="适配视图">
        <Scan size={16} />
      </button>
      {onToggleMinimap && (
        <button
          type="button"
          className={`cvh-zb-btn${minimapOn ? ' is-active' : ''}`}
          onClick={onToggleMinimap}
          title={minimapOn ? '隐藏小地图' : '显示小地图'}
          aria-label={minimapOn ? '隐藏小地图' : '显示小地图'}
          aria-pressed={!!minimapOn}
        >
          <MapIcon size={16} />
        </button>
      )}

      <span className="cvh-zb-div" aria-hidden="true" />

      <button type="button" className="cvh-zb-step" onClick={onZoomOut} disabled={atMin} title="缩小" aria-label="缩小">
        <Minus size={15} />
      </button>
      <input
        className="cvh-zb-range"
        type="range"
        min={lo}
        max={hi}
        step={step}
        value={cur}
        style={rangeStyle}
        onChange={(e) => onZoomTo(Number(e.target.value))}
        aria-label="缩放比例"
        title={`缩放 ${pct}%`}
      />
      <button
        type="button"
        className="cvh-zb-pct"
        onClick={() => onZoomTo(resetTo)}
        title="点击恢复 100%"
        aria-label={`当前缩放 ${pct}%，点击恢复 100%`}
      >
        {pct}%
      </button>
      <button type="button" className="cvh-zb-step" onClick={onZoomIn} disabled={atMax} title="放大" aria-label="放大">
        <Plus size={15} />
      </button>
      {onHelp && (
        <>
          <span className="cvh-zb-div" aria-hidden="true" />
          <button type="button" className="cvh-zb-btn" onClick={onHelp} title="快捷键 (?)" aria-label="快捷键帮助">
            <Keyboard size={16} />
          </button>
        </>
      )}
    </div>
  );
}
