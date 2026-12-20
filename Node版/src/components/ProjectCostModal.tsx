import { useEffect, useMemo, useState } from 'react';
import { Coins, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { EmptyState, Modal, Spinner } from './ui';
import type { Project } from '../types';
import { creditsToYuan, formatCredits, formatMoney } from '../utils';

interface EpisodeCost {
  id: number;
  projectId: number;
  number: number;
  title: string;
  shotCount: number;
  generationCount: number;
  succeededCount: number;
  failedCount: number;
  activeCount: number;
  canceledCount: number;
  creditsCharged: number;
  creditsRefunded: number;
  netCredits: number;
  netYuan: number;
  costYuan: number;
  estimatedCredits: number;
  estimatedYuan: number;
  providerActualCost: number | null;
}

interface CostResponse {
  project: { id: number; title: string; aspectRatio?: string; status?: string };
  episodes: EpisodeCost[];
  totals: {
    episodeCount: number;
    generationCount: number;
    succeededCount: number;
    failedCount: number;
    activeCount: number;
    creditsCharged: number;
    creditsRefunded: number;
    netCredits: number;
    netYuan: number;
    estimatedCredits: number;
    estimatedYuan: number;
    providerActualCost: number | null;
  };
}

export function ProjectCostModal({ project, onClose }: { project: Project | null; onClose: () => void }) {
  const [data, setData] = useState<CostResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!project) { setData(null); setError(''); return; }
    let cancelled = false;
    setLoading(true);
    setError('');
    api<CostResponse>(`/projects/${project.id}/costs`)
      .then((res) => { if (!cancelled) setData(res); })
      .catch((e: any) => { if (!cancelled) setError(e.message || '读取分集消耗失败'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [project, reloadKey]);

  const totals = data?.totals;
  const rows = useMemo(() => (data?.episodes || []).slice().sort((a, b) => a.number - b.number), [data]);

  return (
    <Modal
      open={Boolean(project)}
      onClose={onClose}
      size="lg"
      title={project ? `《${project.title}》每集消耗` : '每集消耗'}
      subtitle="按视频生成任务的实际扣费统计；已退回的算力不计入净消耗。100 算力 = ¥1.00。"
      footer={<button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button>}
    >
      {loading ? (
        <div className="page-loading inner"><Spinner size={22}/><span>正在汇总分集消耗…</span></div>
      ) : error ? (
        <EmptyState compact title="读取消耗失败" description={error} action={<button type="button" className="btn btn-soft btn-sm" onClick={() => setReloadKey((k) => k + 1)}><RefreshCw size={14}/>重试</button>} />
      ) : !data || !totals ? (
        <EmptyState compact title="暂无消耗记录" description="还没有可统计的视频生成任务。"/>
      ) : (
        <>
          <div className="task-stats-grid" style={{ marginBottom: 14 }}>
            <div className="task-stat-card total"><span className="task-stat-icon"><Coins size={19}/></span><div><span>累计净消耗</span><strong>{formatMoney(totals.netYuan)}</strong><small>{formatCredits(totals.netCredits)} 算力</small></div></div>
            <div className="task-stat-card active"><span className="task-stat-icon"><RefreshCw size={19}/></span><div><span>生成任务</span><strong>{totals.generationCount}</strong><small>成功 {totals.succeededCount} · 失败 {totals.failedCount} · 进行中 {totals.activeCount}</small></div></div>
            <div className="task-stat-card success"><span className="task-stat-icon"><Coins size={19}/></span><div><span>已退回算力</span><strong>{formatCredits(totals.creditsRefunded)}</strong><small>{creditsToYuan(totals.creditsRefunded)}</small></div></div>
          </div>
          {rows.length === 0 ? <EmptyState compact title="还没有分集" description="创建分集并提交生成任务后，这里会显示每一集的费用。"/> : (
            <div className="admin-table-card" style={{ overflowX: 'auto' }}>
              <table className="admin-table">
                <thead><tr><th>分集</th><th>片段</th><th>任务</th><th>成功 / 失败</th><th>扣除算力</th><th>已退回</th><th className="align-right">净消耗</th></tr></thead>
                <tbody>
                  {rows.map((ep) => (
                    <tr key={ep.id}>
                      <td><strong>第 {ep.number} 集</strong><small className="block-muted">{ep.title}</small></td>
                      <td>{ep.shotCount} 个</td>
                      <td>{ep.generationCount} 个</td>
                      <td>{ep.succeededCount} / {ep.failedCount}</td>
                      <td>{formatCredits(ep.creditsCharged)}</td>
                      <td>{formatCredits(ep.creditsRefunded)}</td>
                      <td className="align-right"><strong>{formatMoney(ep.netYuan)}</strong><small className="block-muted">{formatCredits(ep.netCredits)} 算力</small></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="inline-tip" style={{ marginTop: 12 }}>
            <Coins size={14}/><span>费用按视频任务统计；图片任务与尚未结算的预估费用不混入此处。退款任务保留原扣费记录，但净消耗会扣除已退回部分。</span>
          </div>
        </>
      )}
    </Modal>
  );
}
