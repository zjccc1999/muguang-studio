// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvSelectionBar.tsx
// Floating multi-selection toolbar (styled after the reference canvas): Run all (N) / Group / Ask AI.
import { Play, Sparkles, Group as GroupIcon } from 'lucide-react';
import '../../styles/canvas-selection.css';

interface CvSelectionBarProps {
  left: number;
  top: number;
  count: number;
  runnableCount: number;
  running: boolean;
  onRunAll: () => void;
  onGroup: () => void;
  onAskAi: () => void;
}

function CvSelectionBar({ left, top, count, runnableCount, running, onRunAll, onGroup, onAskAi }: CvSelectionBarProps) {
  const disabled = runnableCount === 0 || running;
  return (
    <div className="cv-selbar" style={{ left, top }} role="toolbar" aria-label={`已选中 ${count} 个节点`} onPointerDown={(e) => e.stopPropagation()}>
      <button
        type="button"
        className="cv-selbar-btn is-run"
        title={runnableCount === 0 ? '选中的节点里没有可运行的生成任务' : '按顺序提交选中节点里所有可运行的生成任务'}
        disabled={disabled}
        onClick={onRunAll}
      >
        <Play size={13} fill="currentColor" strokeWidth={0} />
        <span>{running ? '运行中…' : '全部运行'}</span>
        <em>({runnableCount})</em>
      </button>
      <span className="cv-selbar-sep" aria-hidden="true" />
      <button type="button" className="cv-selbar-btn" title="把选中的节点打成一个分组 (Ctrl+G)" onClick={onGroup}>
        <GroupIcon size={14} />
        <span>打组</span>
      </button>
      <button type="button" className="cv-selbar-btn" title="带着选中的节点去问 AI" onClick={onAskAi}>
        <Sparkles size={14} />
        <span>问 AI</span>
      </button>
    </div>
  );
}

export default CvSelectionBar;
