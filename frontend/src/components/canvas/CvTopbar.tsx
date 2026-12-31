// language: TypeScript, file: frontend/src/components/canvas/CvTopbar.tsx
// Top-right pill cluster: canvas agent, asset library, credit balance, share link, back to workbench.
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, Coins, Images, Share2, Sparkles } from 'lucide-react';
import { creditsToYuan } from '../../utils';
import '../../styles/canvas-chrome.css';

interface CvTopbarProps {
  credits: number;
  agentOpen: boolean;
  assetsOpen: boolean;
  onToggleAgent: () => void;
  onOpenAssets: () => void;
  onHome: () => void;
}

export default function CvTopbar({ credits, agentOpen, assetsOpen, onToggleAgent, onOpenAssets, onHome }: CvTopbarProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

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
    </div>
  );
}
