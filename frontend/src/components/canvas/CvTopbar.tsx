// language: TypeScript, file: frontend/src/components/canvas/CvTopbar.tsx
// Top-right pill cluster: canvas agent, asset library, credit balance, JSON import/export, share link, back to workbench.
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { ArrowLeft, Check, Coins, Download, FolderUp, Images, Share2, Sparkles } from 'lucide-react';
import { creditsToYuan } from '../../utils';
import { MAX_EXCHANGE_BYTES } from './cvExchange';
import '../../styles/canvas-chrome.css';

interface CvTopbarProps {
  credits: number;
  agentOpen: boolean;
  assetsOpen: boolean;
  onToggleAgent: () => void;
  onOpenAssets: () => void;
  onHome: () => void;
  onExportJson?: () => void;
  onImportJson?: (text: string) => void;
}

export default function CvTopbar({
  credits, agentOpen, assetsOpen, onToggleAgent, onOpenAssets, onHome, onExportJson, onImportJson,
}: CvTopbarProps) {
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState('');
  const timerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
  }, []);

  const flashNotice = (text: string) => {
    setNotice(text);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(''), 2400);
  };

  const handleShare = () => {
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== 'function') return;
      clipboard.writeText(window.location.href).then(() => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1800);
      }).catch(() => { /* clipboard unavailable or denied — stay silent */ });
    } catch {
      /* ignore */
    }
  };

  const handleImportClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    if (file.size > MAX_EXCHANGE_BYTES) {
      flashNotice('文件过大（上限 8MB）');
      return;
    }
    void file.text().then((text) => {
      onImportJson?.(text);
    }).catch(() => {
      flashNotice('读取文件失败');
    });
  };

  return (
    <div className="cvh-topbar">
      <button
        type="button"
        className={`cvh-top-pill${agentOpen ? ' is-active' : ''}`}
        onClick={onToggleAgent}
        title="画布 Agent · 快捷指令"
        aria-pressed={agentOpen}
      >
        <Sparkles size={16} />
        <span>画布 Agent</span>
      </button>
      <button
        type="button"
        className={`cvh-top-pill${assetsOpen ? ' is-active' : ''}`}
        onClick={onOpenAssets}
        title="素材库"
        aria-pressed={assetsOpen}
      >
        <Images size={16} />
        <span>素材库</span>
      </button>
      <div className="cvh-top-balance" title="当前可用算力（100 积分 = ¥1）">
        <Coins size={18} />
        <span className="cvh-top-balance-num">{creditsToYuan(credits)}</span>
      </div>
      <button
        type="button"
        className="cvh-top-icon"
        onClick={handleImportClick}
        title="导入画布 JSON"
        aria-label="导入画布 JSON"
      >
        <FolderUp size={18} />
      </button>
      <button
        type="button"
        className="cvh-top-icon"
        onClick={() => onExportJson?.()}
        title="导出画布 JSON"
        aria-label="导出画布 JSON"
      >
        <Download size={18} />
      </button>
      <input
        ref={fileInputRef}
        type="file"
        accept="application/json,.json"
        style={{ display: 'none' }}
        onChange={handleFileChange}
        tabIndex={-1}
        aria-hidden="true"
      />
      <button
        type="button"
        className={`cvh-top-icon${copied ? ' is-done' : ''}`}
        onClick={handleShare}
        title={copied ? '已复制画布链接' : '复制画布链接'}
        aria-label="复制画布链接"
      >
        {copied ? <Check size={18} /> : <Share2 size={18} />}
      </button>
      <button type="button" className="cvh-top-pill cvh-top-home" onClick={onHome} title="返回工作台" aria-label="返回工作台">
        <ArrowLeft size={16} />
        <span>工作台</span>
      </button>
      {copied && (
        <div className="cvh-top-toast" role="status" aria-live="polite">
          <Check size={13} />
          <span>已复制画布链接</span>
        </div>
      )}
      {!copied && notice && (
        <div className="cvh-top-toast" role="status" aria-live="polite">
          <span>{notice}</span>
        </div>
      )}
    </div>
  );
}
