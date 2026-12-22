// language: TSX, file: frontend/src/components/studio/PreviewPane.tsx
// Right-hand column of the video studio: the preview stage for the selected
// generation plus the version history strip.
//
// Extracted from StudioPage so a 2.5s status poll (or a keystroke in the editor)
// re-renders only this subtree: every prop is either a primitive, a memoized
// callback or the generation array, whose identity is stable while its rows are
// unchanged thanks to the signature check in the page.
import { memo, useState, type CSSProperties } from 'react';
import {
  AlertCircle, Check, Clock3, Copy, Download, Play, RefreshCw, RotateCcw, SlidersHorizontal, Video
} from 'lucide-react';
import type { Generation } from '../../types';
import { MODE_LABELS, PROVIDER_SHORT } from '../../constants';
import { aspectCss, formatDateTime, isActiveStatus, previewWidth, statusLabel, timeAgo } from '../../utils';
import { ProgressRing, Spinner } from '../ui';

export interface PreviewPaneProps {
  generations: Generation[];
  preview: Generation | null;
  previewId: string | null;
  setPreviewId: (id: string) => void;
  loading: boolean;
  fallbackRatio: string;
  onRetry: (gen: Generation) => void | Promise<void>;
  retrying?: boolean;
  onRefresh: () => void | Promise<void>;
  refreshing?: boolean;
  onCopyPrompt: (text: string) => void | Promise<void>;
  onUseSettings: (gen: Generation) => void;
}

export const PreviewPane = memo(function PreviewPane({
  generations, preview, previewId, setPreviewId, loading, fallbackRatio, onRetry, retrying, onRefresh, refreshing, onCopyPrompt, onUseSettings
}: PreviewPaneProps) {
  const [busy, setBusy] = useState(false);
  const ratio = preview && !['自适应', 'adaptive', 'auto'].includes(preview.ratio) ? preview.ratio : fallbackRatio;
  const width = previewWidth(ratio, fallbackRatio, 462, 380);
  const active = preview ? isActiveStatus(preview.status) : false;
  const stageStyle: CSSProperties = { width, maxWidth: '100%', aspectRatio: aspectCss(ratio, fallbackRatio) };
  async function retry() {
    if (!preview || busy || retrying) return;
    setBusy(true);
    try { await onRetry(preview); } finally { setBusy(false); }
  }
  return (
    <>
      <div className="preview-head">
        <div><h3>视频预览</h3><p>{preview ? `${preview.resolution} · ${preview.duration} 秒 · ${preview.ratio}` : '生成完成后会出现在这里'}</p></div>
        <div className="preview-head-actions">
          {preview && <span className={`preview-status status-${preview.status}`}><i/>{statusLabel(preview.status)}</span>}
          <button type="button" className={`preview-refresh-btn ${refreshing ? 'is-refreshing' : ''}`} onClick={() => void onRefresh()} disabled={refreshing} title="刷新生成进度" aria-label="刷新生成进度">
            <RefreshCw size={14} className={refreshing ? 'spin' : ''}/>
          </button>
        </div>
      </div>
      <div className={`preview-stage ${active ? 'is-generating' : ''}`}>
        {!preview && !loading && (
          <div className="preview-empty">
            <div className="preview-empty-art"><span className="pe-frame f1"/><span className="pe-frame f2"/><span className="pe-play"><Play size={20} fill="currentColor"/></span></div>
            <strong>第一支成片，正等着被拍出来</strong>
            <p>设置参数、写下画面描述，点击「生成视频」。<br/>完成后可在这里播放、下载与切换历史版本。</p>
          </div>
        )}
        {preview && preview.status === 'succeeded' && preview.videoUrl && (
          <div className="preview-frame" style={stageStyle}>
            <video key={preview.id} src={preview.videoUrl} poster={preview.thumbUrl || undefined} controls playsInline preload="metadata"/>
            <div className="preview-frame-top">
              <span className="preview-version-chip">v{generations.length - generations.findIndex((g) => g.id === preview.id)}</span>
              <a className="preview-download-btn" href={preview.videoUrl} download={`muguang-${preview.id}.mp4`} title="下载成片"><Download size={16}/><span>下载</span></a>
            </div>
          </div>
        )}
        {preview && active && (
          <div className="preview-progress-view" style={{ minHeight: Math.min(462, Math.round(width * 1.3)) }}>
            <div className="film-orbit" aria-hidden="true"><span/><span/><span/><i/><i/></div>
            <ProgressRing value={preview.progress} size={92} stroke={5} label={<><strong>{preview.progress || 0}%</strong><small>生成中</small></>}/>
            <h4>{preview.stage || '正在生成视频'}</h4>
            <p>{preview.provider === 'demo' ? '本地演示通道正在合成动态样片，通常几秒内完成。' : '任务已交给模型处理，可以离开页面，生成会在后台继续。'}</p>
            <div className="preview-progress-meta"><span>{preview.channelName}</span><i/><span>{preview.modelName}</span></div>
            <div className="preview-progress-track"><span style={{ width: `${Math.max(4, preview.progress || 0)}%` }}/></div>
            <small className="preview-progress-tip"><Clock3 size={12}/>已等待约 {Math.max(1, Math.round((Date.now() - new Date(preview.createdAt).getTime()) / 1000))} 秒 · 成片会自动转存到本机</small>
            <button type="button" className="preview-progress-refresh" onClick={() => void onRefresh()} disabled={refreshing} title="刷新生成进度" aria-label="刷新生成进度">
              <RefreshCw size={12} className={refreshing ? 'spin' : ''}/>{refreshing ? '正在刷新…' : '刷新进度'}
            </button>
          </div>
        )}
        {preview && ['failed', 'canceled'].includes(preview.status) && (
          <div className="preview-error-view">
            <span className="preview-error-icon"><AlertCircle size={26}/></span>
            <h4>{preview.status === 'canceled' ? '这次生成已取消' : '这次没有生成成功'}</h4>
            <p>{preview.status === 'canceled' ? '算力已退回，可以调整参数后重新提交。' : (preview.errorMessage || '渠道返回失败，请检查参数或稍后重试。')}</p>
            <div className="preview-error-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={retry} disabled={busy || retrying}>{busy || retrying ? <Spinner size={14}/> : <RotateCcw size={14}/>}按相同参数重试</button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onUseSettings(preview)}><SlidersHorizontal size={14}/>载入参数</button>
            </div>
          </div>
        )}
      </div>

      {preview && (
        <div className="preview-detail">
          <div className="preview-detail-top">
            <div className="preview-model-line">
              <span className={`provider-badge provider-${preview.provider}`}>{PROVIDER_SHORT[preview.provider] || preview.provider}</span>
              <div><strong>{preview.modelName}</strong><span>{preview.channelName} · {formatDateTime(preview.createdAt)}</span></div>
            </div>
            <div className="preview-detail-actions">
              <button type="button" className="icon-btn soft" title="复制画面描述" aria-label="复制画面描述" onClick={() => onCopyPrompt(preview.prompt)}><Copy size={14}/></button>
              <button type="button" className="icon-btn soft" title="载入这版的参数" aria-label="载入这版的参数" onClick={() => onUseSettings(preview)}><RotateCcw size={14}/></button>
              {preview.videoUrl && preview.status === 'succeeded' && <a className="icon-btn soft" href={preview.videoUrl} download={`muguang-${preview.id}.mp4`} title="下载成片" aria-label="下载成片"><Download size={14}/></a>}
            </div>
          </div>
          <div className="preview-spec-row">
            <span><b>{preview.resolution}</b>分辨率</span>
            <span><b>{preview.duration}s</b>时长</span>
            <span><b>{preview.ratio}</b>画幅</span>
            <span><b>{MODE_LABELS[preview.mode] || preview.mode}</b>模式</span>
          </div>
          {preview.status === 'succeeded' && (preview.logs?.length || 0) > 0 && (
            <div className="preview-note"><Check size={13}/><span>成片已保存在本机 · {preview.elapsedMs ? `耗时约 ${Math.max(1, Math.round(preview.elapsedMs / 1000))} 秒` : '可随时下载'}</span></div>
          )}
        </div>
      )}

      <div className="history-block">
        <div className="history-head">
          <div><h4>生成记录</h4><span>{generations.length ? `共 ${generations.length} 个版本` : '尚未生成'}</span></div>
          {generations.length > 0 && <small>点击卡片切换预览</small>}
        </div>
        {loading ? <div className="history-loading"><Spinner size={16}/>加载生成记录…</div> : generations.length === 0 ? <div className="history-empty">还没有历史版本。每次生成的成片都会保留在这里。</div> : (
          <div className="history-strip">
            {generations.map((gen, i) => {
              const selected = gen.id === previewId;
              return (
                <button type="button" key={gen.id} className={`history-card ${selected ? 'is-selected' : ''}`} onClick={() => setPreviewId(gen.id)} title={gen.prompt}>
                  <div className="history-thumb">
                    {gen.thumbUrl ? <img src={gen.thumbUrl} alt="" loading="lazy" decoding="async" draggable={false}/> : <span className={`history-fallback provider-${gen.provider}`}>{isActiveStatus(gen.status) ? <Spinner size={18}/> : gen.status === 'failed' ? <AlertCircle size={18}/> : <Video size={18}/>}</span>}
                    {isActiveStatus(gen.status) && gen.thumbUrl && <span className="history-active-cover"><Spinner size={16}/></span>}
                    <span className="history-version">v{generations.length - i}</span>
                    {gen.status === 'succeeded' && <span className="history-play"><Play size={11} fill="currentColor"/></span>}
                  </div>
                  <div className="history-info"><strong>{gen.resolution} · {gen.duration}s</strong><span>{statusLabel(gen.status)} · {timeAgo(gen.createdAt)}</span></div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
});

export default PreviewPane;
