// language: TypeScript, file: frontend/src/components/canvas/CvHub.tsx
// Top-left hub: compact capsule (four-dot mark, canvas title, save state) that opens the 幕光中枢 dial + canvas list popover.
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import {
  AudioLines, Check, ChevronDown, Clapperboard, Copy, FileText, FolderOpen, Frame, Image as ImageIcon,
  Layers, Minus, Pencil, Pin, PinOff, Plus, Save, Sparkles, Trash2, X,
} from 'lucide-react';
import { ConfirmDialog, Spinner } from '../ui';
import { timeAgo } from '../../utils';
import type { CanvasSummary, HubCounts, SaveState } from './cvTypes';
import { clockString } from './cvDoc';
import '../../styles/canvas-chrome.css';

export type HubSector = 'text' | 'image' | 'video' | 'audio' | 'assets' | 'templates';

interface CvHubProps {
  counts: HubCounts;
  pinned: boolean;
  collapsed: boolean;
  canvases: CanvasSummary[];
  currentId: string;
  currentTitle: string;
  saveState: SaveState;
  saveAt: number | null;
  onTogglePin: () => void;
  onCollapse: (collapsed: boolean) => void;
  onOpenCanvas: (id: string) => void;
  onCreateCanvas: () => void;
  onRenameCanvas: (title: string) => void;
  onDuplicateCanvas: () => void;
  onDeleteCanvas: () => void;
  onSave: () => void;
  onSector: (sector: HubSector) => void;
}

interface SectorDef {
  key: HubSector;
  label: string;
  icon: ReactNode;
  count: number;
  title: string;
  wide?: boolean;
}

const DIAL_SIZE = 248;
const DIAL_RADIUS = 94;
const SECTOR_SIZE = 48;

export default function CvHub(props: CvHubProps) {
  const {
    counts, pinned, collapsed, canvases, currentId, currentTitle, saveState, saveAt,
    onTogglePin, onCollapse, onOpenCanvas, onCreateCanvas, onRenameCanvas, onDuplicateCanvas, onDeleteCanvas, onSave, onSector,
  } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const renameRef = useRef<HTMLInputElement>(null);

  const closePanel = () => {
    setEditing(false);
    setOpen(false);
    if (!collapsed) onCollapse(true);
  };

  const openPanel = () => {
    setOpen(true);
    if (collapsed) onCollapse(false);
  };

  const togglePanel = () => {
    if (open) closePanel();
    else openPanel();
  };

  // Outside click / Escape: pinned keeps the popover open until an explicit close; editing cancels first.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        if (!pinned) {
          setEditing(false);
          setOpen(false);
          onCollapse(true);
        }
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editing) {
        e.stopPropagation();
        setEditing(false);
        return;
      }
      if (!pinned) {
        e.stopPropagation();
        setOpen(false);
        onCollapse(true);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, pinned, editing, onCollapse]);

  useEffect(() => {
    if (editing) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [editing]);

  const sectors: SectorDef[] = [
    { key: 'text', label: '文', icon: <FileText size={15} />, count: counts.text, title: '添加文本节点' },
    { key: 'image', label: '图', icon: <ImageIcon size={15} />, count: counts.image, title: '图片生成 · 新建图片节点' },
    { key: 'video', label: '视', icon: <Clapperboard size={15} />, count: counts.video, title: '视频生成 · 新建视频节点' },
    { key: 'audio', label: '音', icon: <AudioLines size={15} />, count: counts.audio, title: '音频 · 打开素材库（音频）' },
    { key: 'assets', label: '资产', icon: <FolderOpen size={15} />, count: counts.assets, title: '打开素材库', wide: true },
    { key: 'templates', label: '模板库', icon: <Layers size={15} />, count: counts.templates, title: '打开模板库', wide: true },
  ];

  const beginRename = () => {
    setRenameValue(currentTitle);
    setEditing(true);
  };

  const commitRename = () => {
    const next = renameValue.trim();
    setEditing(false);
    if (next && next !== currentTitle) {
      onRenameCanvas(next);
      closePanel();
    }
  };

  const pickSector = (key: HubSector) => {
    onSector(key);
    closePanel();
  };

  const saveLabel = saveState === 'saving' ? '保存中…' : saveState === 'saved' ? `已保存 ${saveAt ? clockString(new Date(saveAt)) : ''}`.trim() : '未保存';
  const dirty = saveState !== 'saved';

  return (
    <div className={`cvh-hub${open ? ' is-open' : ''}`} ref={rootRef}>
      <div className="cvh-hub-bar">
        <button
          type="button"
          className="cvh-hub-mark"
          onClick={togglePanel}
          title="幕光中枢 · 画布切换"
          aria-label="幕光中枢"
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <span className="cvh-hub-dots" aria-hidden="true"><i /><i /><i /><i /></span>
          <ChevronDown size={16} className="cvh-chev" />
        </button>
        <span className="cvh-hub-div" aria-hidden="true" />
        <button
          type="button"
          className="cvh-hub-title"
          onClick={togglePanel}
          title={currentTitle || '画布'}
          aria-expanded={open}
        >
          <span className="cvh-hub-title-text">{currentTitle || '画布'}</span>
          <ChevronDown size={16} className="cvh-chev" />
        </button>
        <span className="cvh-hub-div" aria-hidden="true" />
        <button
          type="button"
          className={`cvh-hub-save is-${saveState}${dirty ? ' is-dirty' : ''}`}
          onClick={onSave}
          title="保存画布 (Ctrl+S)"
          aria-label={saveLabel}
        >
          {saveState === 'saving' ? <Spinner size={14} /> : saveState === 'saved' ? <Check size={15} /> : <Save size={14} />}
          <span className="cvh-hub-save-label">{saveLabel}</span>
          {dirty && saveState !== 'saving' && <i className="cvh-dirty-dot" aria-hidden="true" />}
        </button>
      </div>

      {open && (
        <div className="cvh-hub-pop" role="dialog" aria-label="幕光中枢">
          <div className="cvh-hub-pop-head">
            <div className="cvh-hub-pop-title">
              <span className="cvh-hub-pop-kicker">幕光中枢</span>
              <span className="cvh-hub-pop-sub">{canvases.length} 个画布 · {saveLabel}</span>
            </div>
            <div className="cvh-hub-pop-tools">
              <button
                type="button"
                className={`cvh-hub-tool${pinned ? ' is-active' : ''}`}
                onClick={onTogglePin}
                title={pinned ? '取消固定（点击外部自动收起）' : '固定展开'}
                aria-label={pinned ? '取消固定中控' : '固定中控'}
                aria-pressed={pinned}
              >
                {pinned ? <Pin size={13} /> : <PinOff size={13} />}
                <span>{pinned ? '已固定' : '固定'}</span>
              </button>
              <button type="button" className="cvh-hub-tool" onClick={closePanel} title="收起中枢" aria-label="收起幕光中枢">
                <Minus size={15} />
              </button>
            </div>
          </div>

          <div className="cvh-hub-pop-body">
            <section className="cvh-hub-dial-col" aria-label="幕光中控">
              <div className="cvh-dial" style={{ width: DIAL_SIZE, height: DIAL_SIZE }}>
                <div className="cvh-dial-rings" aria-hidden="true">
                  <i className="ring-a" /><i className="ring-b" /><i className="ring-c" />
                </div>
                <div className="cvh-dial-core" title="幕光中控">
                  <Sparkles size={14} />
                  <span>幕光</span>
                  <span>中控</span>
                </div>
                {sectors.map((s, i) => {
                  const angle = (-90 + i * 60) * (Math.PI / 180);
                  const cx = DIAL_SIZE / 2 + DIAL_RADIUS * Math.cos(angle);
                  const cy = DIAL_SIZE / 2 + DIAL_RADIUS * Math.sin(angle);
                  const style: CSSProperties = {
                    left: cx - SECTOR_SIZE / 2,
                    top: cy - SECTOR_SIZE / 2,
                    width: SECTOR_SIZE,
                    height: SECTOR_SIZE,
                  };
                  return (
                    <button
                      key={s.key}
                      type="button"
                      className={`cvh-sector${s.wide ? ' is-wide' : ''}`}
                      style={style}
                      title={s.title}
                      aria-label={s.title}
                      onClick={() => pickSector(s.key)}
                    >
                      {s.icon}
                      <span className="cvh-sector-label">{s.label}</span>
                      <span className={`cvh-badge${s.count > 0 ? ' has-count' : ''}`}>{s.count > 99 ? '99+' : s.count}</span>
                    </button>
                  );
                })}
              </div>
              <p className="cvh-dial-hint">选择能力，直接在画布上开始创作</p>
            </section>

            <section className="cvh-hub-list-col" aria-label="画布列表">
              {editing ? (
                <div className="cvh-rename">
                  <div className="cvh-hub-col-title">重命名画布</div>
                  <div className="cvh-rename-row">
                    <input
                      ref={renameRef}
                      className="cvh-input"
                      value={renameValue}
                      maxLength={60}
                      placeholder="画布名称"
                      onChange={(e) => setRenameValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
                        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(false); }
                      }}
                    />
                    <button type="button" className="cvh-ibtn is-accent" title="确认重命名" aria-label="确认重命名" onClick={commitRename}><Check size={15} /></button>
                    <button type="button" className="cvh-ibtn" title="取消" aria-label="取消重命名" onClick={() => setEditing(false)}><X size={15} /></button>
                  </div>
                  <p className="cvh-rename-hint">按 Enter 确认，Esc 取消</p>
                </div>
              ) : (
                <>
                  <div className="cvh-hub-col-head">
                    <span className="cvh-hub-col-title">我的画布</span>
                    <span className="cvh-hub-col-count">{canvases.length}</span>
                  </div>
                  <div className="cvh-canvas-list">
                    {canvases.length === 0 && <div className="cvh-hub-empty">还没有画布，点击下方新建</div>}
                    {canvases.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={`cvh-canvas-item${c.id === currentId ? ' is-active' : ''}`}
                        onClick={() => { closePanel(); if (c.id !== currentId) onOpenCanvas(c.id); }}
                      >
                        <span className="cvh-canvas-icon" aria-hidden="true"><Frame size={14} /></span>
                        <span className="cvh-canvas-main">
                          <span className="cvh-canvas-title">{c.title}</span>
                          <span className="cvh-canvas-meta">{c.nodeCount} 节点 · {timeAgo(c.updatedAt)}</span>
                        </span>
                        {c.id === currentId && <Check size={15} className="cvh-canvas-check" />}
                      </button>
                    ))}
                  </div>
                  <div className="cvh-hub-actions">
                    <button type="button" className="cvh-action is-primary" onClick={() => { closePanel(); onCreateCanvas(); }}>
                      <Plus size={15} /><span>新建画布</span>
                    </button>
                    <button type="button" className="cvh-action" onClick={beginRename}>
                      <Pencil size={14} /><span>重命名</span>
                    </button>
                    <button type="button" className="cvh-action" onClick={() => { closePanel(); onDuplicateCanvas(); }}>
                      <Copy size={14} /><span>创建副本</span>
                    </button>
                    <button type="button" className="cvh-action is-danger" onClick={() => { setConfirmDelete(true); closePanel(); }}>
                      <Trash2 size={14} /><span>删除画布</span>
                    </button>
                  </div>
                </>
              )}
            </section>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="删除画布"
        description={`确定删除「${currentTitle}」吗？画布内的节点与连线将一并删除，且无法恢复。`}
        confirmText="删除画布"
        danger
        onConfirm={() => { setConfirmDelete(false); onDeleteCanvas(); }}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  );
}
