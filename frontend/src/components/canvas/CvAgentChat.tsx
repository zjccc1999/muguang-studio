// language: TypeScript+JSX, file: frontend/src/components/canvas/CvAgentChat.tsx
// 画布 Agent 对话面板：标题与模型状态 / 消息流（含动作结果）/ 欢迎态与建议 chips / 自适应输入区。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Check, Loader2, Scan, Sparkles, Workflow, X } from 'lucide-react';
import type { AgentLogEntry } from './cvTypes';
import { AGENT_SUGGESTIONS } from './cvAgent';
import type { AgentChatMessage, AgentToolAction } from './cvAgent';
import '../../styles/canvas-agent.css';

export interface CvAgentChatProps {
  messages: AgentChatMessage[];
  busy: boolean;
  modelName?: string;
  onSend: (text: string) => void;
  onQuickAction?: (action: 'layout' | 'fit' | 'clear') => void;
  log?: AgentLogEntry[];
}

const MAX_INPUT_ROWS = 5;
const RECENT_LOG_LIMIT = 6;

const ACTION_LABELS: Record<AgentToolAction['type'], string> = {
  add_text: '新建文本节点',
  add_image_gen: '新建图片生成节点',
  add_video_gen: '新建视频生成节点',
  add_panorama: '新建全景节点',
  update_node: '更新节点',
  connect: '连接节点',
  disconnect: '断开连线',
  delete_nodes: '删除节点',
  run_nodes: '运行生成',
  group_nodes: '编组节点',
  select_nodes: '选中节点',
  layout: '整理布局',
  fit: '适应画布',
};

function action_label(action: AgentToolAction | undefined): string {
  if (!action) return '';
  return ACTION_LABELS[action.type] || action.type || '';
}

function format_clock(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function CvAgentChat(props: CvAgentChatProps) {
  const { messages, busy, modelName, onSend, onQuickAction, log } = props;
  const [value, set_value] = useState('');
  const body_ref = useRef<HTMLDivElement>(null);
  const input_ref = useRef<HTMLTextAreaElement>(null);
  const composing_ref = useRef(false);

  const model = (modelName || '').trim();
  const online = model.length > 0;

  // 最后一条消息的完整签名：pending 占位被替换、动作结果回填时也能触发滚底。
  const last = messages.length > 0 ? messages[messages.length - 1] : null;
  const tail_signature = last
    ? [
      last.id,
      last.role,
      last.text,
      last.pending ? '1' : '0',
      last.error ? '1' : '0',
      (last.actions ?? []).map((a) => `${a.ok ? '1' : '0'}:${a.note}`).join('|'),
    ].join('\u0001')
    : '';

  // 新消息 / 最后一条更新时滚到底部。
  useLayoutEffect(() => {
    const body = body_ref.current;
    if (!body) return;
    body.scrollTop = body.scrollHeight;
  }, [messages.length, tail_signature]);

  // textarea 随内容长高，最多 5 行；超过后内部滚动。
  const resize_input = (): void => {
    const el = input_ref.current;
    if (!el) return;
    el.style.height = 'auto';
    const style = window.getComputedStyle(el);
    const line_height = parseFloat(style.lineHeight) || 20;
    const padding_y = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const max_height = line_height * MAX_INPUT_ROWS + padding_y;
    el.style.height = `${Math.min(el.scrollHeight, max_height)}px`;
    el.style.overflowY = el.scrollHeight > max_height + 1 ? 'auto' : 'hidden';
  };

  useLayoutEffect(() => {
    resize_input();
  }, [value]);

  useEffect(() => {
    input_ref.current?.focus({ preventScroll: true });
  }, []);

  const submit = (): void => {
    const text = value.trim();
    if (!text || busy) return;
    onSend(text);
    set_value('');
  };

  const recent_log = (log ?? []).slice(0, RECENT_LOG_LIMIT);

  return (
    <div className="cv-agent">
      <header className="cv-agent-head">
        <h2 className="cv-agent-title">
          <Sparkles size={14} aria-hidden="true" />
          <span>画布 Agent</span>
        </h2>
        {online && <span className="cv-agent-model" title={`模型：${model}`}>{model}</span>}
        <span
          className={`cv-agent-status${online ? ' is-online' : ''}`}
          title={online ? `模型在线：${model}` : '未配置 LLM 渠道'}
        >
          <i className="cv-agent-dot" aria-hidden="true" />
          {online ? <span className="cv-agent-sr">在线</span> : <span>未配置 LLM 渠道</span>}
        </span>
      </header>

      <div className="cv-agent-body" ref={body_ref} role="log" aria-live="polite" aria-label="画布 Agent 对话">
        {messages.length === 0 ? (
          <div className="cv-agent-welcome">
            <span className="cv-agent-welcome-mark" aria-hidden="true"><Sparkles size={16} /></span>
            <p className="cv-agent-welcome-text">说出你想对画布做什么，Agent 会读取当前画布并直接执行。</p>
            <div className="cv-agent-chips">
              {AGENT_SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="cv-agent-chip"
                  disabled={busy}
                  onClick={() => onSend(s)}
                >
                  <span>{s}</span>
                  <ArrowUp size={12} className="cv-agent-chip-arrow" aria-hidden="true" />
                </button>
              ))}
            </div>
            {recent_log.length > 0 && (
              <div className="cv-agent-recent">
                <div className="cv-agent-recent-title">最近操作</div>
                <ul className="cv-agent-recent-list">
                  {recent_log.map((entry, i) => (
                    <li className="cv-agent-recent-row" key={`${entry.at}-${i}`}>
                      <span className="cv-agent-recent-time">{format_clock(entry.at)}</span>
                      <span className="cv-agent-recent-text">{entry.text}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          messages.map((m) => {
            const typing = m.role === 'assistant' && !!m.pending;
            const results = !typing && m.actions ? m.actions : [];
            const has_text = m.text.length > 0;
            return (
              <div className={`cv-agent-row is-${m.role}`} key={m.id}>
                {typing ? (
                  <div className="cv-agent-bubble is-assistant is-pending" role="status" aria-label="画布 Agent 正在思考">
                    <span className="cv-agent-typing" aria-hidden="true"><i /><i /><i /></span>
                  </div>
                ) : (
                  <>
                    {(has_text || results.length === 0) && (
                      <div className={`cv-agent-bubble is-${m.role}${m.error ? ' is-error' : ''}`}>{m.text}</div>
                    )}
                    {results.length > 0 && (
                      <ul className="cv-agent-results" aria-label="动作执行结果">
                        {results.map((r, i) => (
                          <li
                            key={`${m.id}-result-${i}`}
                            className={`cv-agent-result ${r.ok ? 'is-ok' : 'is-fail'}`}
                          >
                            {r.ok
                              ? <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                              : <X size={13} strokeWidth={2.2} aria-hidden="true" />}
                            <span>{r.note || action_label(r.action) || (r.ok ? '已完成' : '执行失败')}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </div>
            );
          })
        )}
      </div>

      <footer className="cv-agent-foot">
        {onQuickAction && (
          <div className="cv-agent-quick">
            <button type="button" className="cv-agent-quick-btn" onClick={() => onQuickAction('layout')}>
              <Workflow size={12} aria-hidden="true" /><span>整理布局</span>
            </button>
            <button type="button" className="cv-agent-quick-btn" onClick={() => onQuickAction('fit')}>
              <Scan size={12} aria-hidden="true" /><span>适应画布</span>
            </button>
          </div>
        )}
        <form className="cv-agent-composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <textarea
            ref={input_ref}
            className="cv-agent-input"
            rows={2}
            value={value}
            placeholder="描述你想让 Agent 对画布做什么…"
            aria-label="给画布 Agent 发消息"
            onChange={(e) => set_value(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey) return;
              if (composing_ref.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              e.preventDefault();
              submit();
            }}
            onCompositionStart={() => { composing_ref.current = true; }}
            onCompositionEnd={() => { composing_ref.current = false; }}
          />
          <div className="cv-agent-composer-foot">
            <span className="cv-agent-hint">Enter 发送 · Shift+Enter 换行</span>
            <button
              type="submit"
              className={`cv-agent-send${busy ? ' is-busy' : ''}`}
              disabled={!value.trim() || busy}
              title={busy ? 'Agent 正在回复' : '发送（Enter）'}
              aria-label={busy ? 'Agent 正在回复' : '发送'}
            >
              {busy
                ? <Loader2 size={16} className="cv-agent-spin" aria-hidden="true" />
                : <ArrowUp size={16} strokeWidth={2.2} aria-hidden="true" />}
            </button>
          </div>
        </form>
      </footer>
    </div>
  );
}

export default CvAgentChat;
