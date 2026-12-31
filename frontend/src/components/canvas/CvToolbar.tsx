// language: TypeScript, file: frontend/src/components/canvas/CvToolbar.tsx
// Left floating rail: add-node trigger, select/pan, search, auto layout, undo/redo, grid, fit, clear, avatar.
import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  Grid3x3, Hand, MousePointer2, Plus, Redo2, Scan, Search, Trash2, Undo2, Workflow,
} from 'lucide-react';
import { ConfirmDialog } from '../ui';
import type { CvTool } from './cvTypes';
import CvAddNode from './CvAddNode';
import '../../styles/canvas-chrome.css';

export interface CvToolbarProps {
  tool: CvTool;
  canUndo: boolean;
  canRedo: boolean;
  showGrid: boolean;
  initial: string;
  addOpen: boolean;
  onAddOpenChange: (open: boolean) => void;
  onTool: (tool: CvTool) => void;
  onSearch: () => void;
  onLayout: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleGrid: () => void;
  onFit: () => void;
  onClear: () => void;
  onHome: () => void;
  onAddText: () => void;
  onAddImage: () => void;
  onAddVideo: () => void;
  onOpenAudio: () => void;
  onAddPanorama: () => void;
  onUpload: () => void;
  onOpenAssets: () => void;
  onOpenAll: () => void;
}

interface ToolBtn {
  key: string;
  tip: string;
  icon: ReactNode;
  active?: boolean;
  disabled?: boolean;
  danger?: boolean;
  run: () => void;
}

export default function CvToolbar(props: CvToolbarProps) {
  const {
    tool, canUndo, canRedo, showGrid, initial, addOpen, onAddOpenChange, onTool, onSearch, onLayout, onUndo, onRedo,
  onToggleGrid, onFit, onClear, onHome, onAddText, onAddImage, onAddVideo, onOpenAudio, onAddPanorama, onUpload, onOpenAssets, onOpenAll,
  } = props;
  const [confirmClear, setConfirmClear] = useState(false);

  const groups: ToolBtn[][] = [
    [
      { key: 'select', tip: '选择', icon: <MousePointer2 size={20} />, active: tool === 'select', run: () => onTool('select') },
      { key: 'hand', tip: '平移', icon: <Hand size={20} />, active: tool === 'hand', run: () => onTool('hand') },
    ],
    [
      { key: 'search', tip: '搜索节点', icon: <Search size={20} />, run: onSearch },
      { key: 'layout', tip: '自动整理', icon: <Workflow size={20} />, run: onLayout },
      { key: 'undo', tip: '撤销 (Ctrl+Z)', icon: <Undo2 size={20} />, disabled: !canUndo, run: onUndo },
      { key: 'redo', tip: '重做 (Ctrl+Shift+Z)', icon: <Redo2 size={20} />, disabled: !canRedo, run: onRedo },
    ],
    [
      { key: 'grid', tip: showGrid ? '隐藏网格' : '显示网格', icon: <Grid3x3 size={20} />, active: showGrid, run: onToggleGrid },
      { key: 'fit', tip: '适配视图', icon: <Scan size={20} />, run: onFit },
      { key: 'clear', tip: '清空画布', icon: <Trash2 size={20} />, danger: true, run: () => setConfirmClear(true) },
    ],
  ];

  return (
    <div className="cvh-toolbar" role="toolbar" aria-label="画布工具">
      <button
        type="button"
        className={`cvh-tb-add${addOpen ? ' is-open' : ''}`}
        data-cv-add-toggle
        onClick={() => onAddOpenChange(!addOpen)}
        title="添加节点"
        aria-label="添加节点"
        aria-expanded={addOpen}
      >
        <Plus size={20} />
      </button>

      {groups.map((group, gi) => (
        <div className="cvh-tb-group" key={gi}>
          <span className="cvh-tb-div" />
          {group.map((b) => (
            <button
              key={b.key}
              type="button"
              className={`cvh-tb-btn${b.active ? ' is-active' : ''}${b.danger ? ' is-danger' : ''}`}
              data-tip={b.tip}
              aria-label={b.tip}
              aria-pressed={b.active !== undefined ? b.active : undefined}
              disabled={b.disabled}
              onClick={b.run}
            >
              {b.icon}
            </button>
          ))}
        </div>
      ))}

      <span className="cvh-tb-div" />
      <button type="button" className="cvh-tb-avatar" onClick={onHome} title="返回工作台" aria-label="返回工作台">
        {initial || '幕'}
      </button>

      {addOpen && (
        <CvAddNode
          onAddText={onAddText}
          onAddImage={onAddImage}
          onAddVideo={onAddVideo}
          onOpenAudio={onOpenAudio}
          onAddPanorama={onAddPanorama}
          onUpload={onUpload}
          onOpenAssets={onOpenAssets}
          onOpenAll={onOpenAll}
          onLayout={onLayout}
          onFit={onFit}
          onClose={() => onAddOpenChange(false)}
        />
      )}

      <ConfirmDialog
        open={confirmClear}
        title="清空画布"
        description="将移除画布上的全部节点与连线，清空后可通过撤销恢复。"
        confirmText="清空画布"
        danger
        onConfirm={() => { setConfirmClear(false); onClear(); }}
        onClose={() => setConfirmClear(false)}
      />
    </div>
  );
}
