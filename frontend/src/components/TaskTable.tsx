import { memo } from 'react';
import { Download, Eye, RotateCcw, Trash2, XCircle, Clapperboard } from 'lucide-react';
import type { Generation } from '../types';
import { elapsedLabel, formatDateTime, formatFullDate, isActiveStatus, shortPrompt, statusLabel } from '../utils';
import { MODE_LABELS, PROVIDER_SHORT } from '../constants';
import { Spinner, StatusPill } from './ui';

interface TaskTableProps {
  generations: Generation[];
  compact?: boolean;
  admin?: boolean;
  onPreview: (gen: Generation) => void;
  onCancel: (gen: Generation) => void;
  onRetry: (gen: Generation) => void;
  onDelete?: (gen: Generation) => void;
  busyId?: string | null;
}

interface TaskRowProps {
  gen: Generation;
  compact?: boolean;
  canDelete: boolean;
  busy: boolean;
  onPreview: (gen: Generation) => void;
  onCancel: (gen: Generation) => void;
  onRetry: (gen: Generation) => void;
  onDelete?: (gen: Generation) => void;
}

const TaskRow = memo(function TaskRow({ gen, compact, canDelete, busy, onPreview, onCancel, onRetry, onDelete }: TaskRowProps) {
  const active = isActiveStatus(gen.status);
  const canCancel = gen.status === 'queued' || (gen.provider === 'demo' && ['processing', 'submitting'].includes(gen.status));
  const idTail = (gen.id || '').split('_').pop()?.slice(0, 6) || '';
  return (
    <tr>
      <td>
        <div className="task-main-cell">
          <button type="button" className="task-thumb" onClick={() => onPreview(gen)} aria-label="查看任务详情">
            {gen.thumbUrl ? <img src={gen.thumbUrl} alt="" loading="lazy" decoding="async" fetchPriority="low"/> : <span className={`task-thumb-fallback provider-${gen.provider}`}><Clapperboard size={18}/></span>}
            {gen.status === 'succeeded' && gen.videoUrl && <span className="thumb-play"><Eye size={12}/></span>}
          </button>
          <div className="task-main-text">
            <div className="task-title-line">
              <strong>{gen.shotTitle || '快速生成片段'}</strong>
              {gen.shotCode && <span className="code-chip">{gen.shotCode}</span>}
            </div>
            <p title={gen.prompt}>{shortPrompt(gen.prompt, compact ? 34 : 46)}</p>
            <div className="task-subline">
              <span>{gen.projectTitle || '独立任务'}</span>
              <i/>
              <span>{MODE_LABELS[gen.mode] || gen.mode}</span>
              {!compact && gen.userName && <><i/><span>{gen.userName}</span></>}
            </div>
          </div>
        </div>
      </td>
      <td>
        <div className="task-channel-cell">
          <span className={`provider-badge provider-${gen.provider}`}>{PROVIDER_SHORT[gen.provider] || gen.provider}</span>
          <div><strong>{gen.modelName}</strong><span>{gen.channelName}</span></div>
        </div>
      </td>
      <td>
        <div className="task-spec-cell">
          <strong>{gen.resolution} · {gen.duration}s</strong>
          <span>{gen.ratio} · {gen.mode === 'first_last' && gen.ratio === '自适应' ? '首帧适配' : '画幅'}</span>
        </div>
      </td>
      <td>
        <div className="task-status-cell">
          <StatusPill status={gen.status} label={statusLabel(gen.status)}/>
          {active ? (
            <div className="mini-progress">
              <span><i style={{ width: `${Math.max(4, gen.progress || 0)}%` }}/></span>
              <small>{gen.stage || '处理中'} · {gen.progress || 0}%</small>
            </div>
          ) : gen.status === 'failed' ? (
            <small className="task-error" title={gen.errorMessage}>{shortPrompt(gen.errorMessage || '生成失败', 24)}</small>
          ) : gen.status === 'succeeded' ? (
            <small className="task-done">{gen.expiredAt ? '成片已过期' : gen.elapsedMs ? `耗时 ${elapsedLabel(gen.elapsedMs)}` : '成片已转存'}</small>
          ) : null}
        </div>
      </td>
      <td>
        <div className="task-date-cell">
          <strong>{formatDateTime(gen.createdAt)}</strong>
          <span>#{idTail}</span>
        </div>
      </td>
      <td>
        <div className="task-actions">
          {gen.status === 'succeeded' && gen.videoUrl && !gen.expiredAt && (
            <a className="icon-btn" href={gen.videoUrl} download={`muguang-${gen.id}.mp4`} title="下载成片" aria-label="下载成片"><Download size={16}/></a>
          )}
          {gen.status === 'succeeded' && gen.expiredAt && <span className="task-expired-hint" title={`产物于 ${formatFullDate(gen.expiredAt)} 按保存期限清理`}>产物已过期</span>}
          {gen.status === 'succeeded' && (
            <button type="button" className="icon-btn" onClick={() => onPreview(gen)} title="预览成片" aria-label="预览成片"><Eye size={16}/></button>
          )}
          {canCancel && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => onCancel(gen)} disabled={busy}>
              {busy ? <Spinner size={13}/> : <XCircle size={14}/>}取消
            </button>
          )}
          {!active && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={() => onRetry(gen)} disabled={busy} title="按相同参数重新生成">
              {busy ? <Spinner size={13}/> : <RotateCcw size={13}/>}重试
            </button>
          )}
          {active && !canCancel && <span className="task-running-note" title="外部渠道任务已提交，无法中途取消">渠道处理中</span>}
          {canDelete && onDelete && !active && (
            <button type="button" className="icon-btn danger" onClick={() => onDelete(gen)} title="删除记录（仅管理员）" aria-label="删除记录"><Trash2 size={15}/></button>
          )}
        </div>
      </td>
    </tr>
  );
});

export const TaskTable = memo(function TaskTable({ generations, compact, admin, onPreview, onCancel, onRetry, onDelete, busyId }: TaskTableProps) {
  const canDelete = Boolean(admin && onDelete);
  return (
    <div className={`task-table-wrap ${compact ? 'is-compact' : ''}`}>
      <table className="task-table">
        <thead>
          <tr>
            <th>任务 / 片段</th>
            <th>渠道与模型</th>
            <th>生成规格</th>
            <th>状态</th>
            <th>创建时间</th>
            <th className="align-right">操作</th>
          </tr>
        </thead>
        <tbody>
          {generations.map((gen) => (
            <TaskRow
              key={gen.id}
              gen={gen}
              compact={compact}
              canDelete={canDelete}
              busy={busyId === gen.id}
              onPreview={onPreview}
              onCancel={onCancel}
              onRetry={onRetry}
              onDelete={onDelete}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
});
