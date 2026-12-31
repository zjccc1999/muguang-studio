// language: TypeScript, file: frontend/src/components/canvas/cvAgent.ts
// 画布 Agent 聊天客户端：状态探测、对话请求（120s 超时）、工具动作白名单过滤。
import { api } from '../../api';

export type AgentToolAction =
  | { type: 'add_text'; text: string; title?: string }
  | { type: 'add_image_gen'; prompt: string; ratio?: string; resolution?: string; model?: string; refIds?: string[]; run?: boolean }
  | { type: 'add_video_gen'; prompt: string; mode?: string; ratio?: string; resolution?: string; duration?: number; model?: string; refIds?: string[]; run?: boolean }
  | { type: 'add_panorama'; prompt: string; model?: string; run?: boolean }
  | { type: 'update_node'; id: string; prompt?: string; text?: string; title?: string }
  | { type: 'connect'; from: string; to: string }
  | { type: 'disconnect'; from: string; to: string }
  | { type: 'delete_nodes'; ids: string[] }
  | { type: 'run_nodes'; ids?: string[] }
  | { type: 'group_nodes'; ids: string[]; title?: string }
  | { type: 'select_nodes'; ids: string[] }
  | { type: 'layout' }
  | { type: 'fit' };

export interface AgentToolResult {
  action: AgentToolAction;
  ok: boolean;
  note: string;
}

export interface AgentChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  actions?: AgentToolResult[];
  error?: boolean;
  /** 等待回复中的占位消息 */
  pending?: boolean;
}

export interface CanvasAgentStatus {
  available: boolean;
  model: string;
  protocol: string;
  channelName: string;
}

export type AgentContextPayload = Record<string, unknown>;

const REQUEST_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 10_000;

const EMPTY_STATUS: CanvasAgentStatus = { available: false, model: '', protocol: '', channelName: '' };

// 仅放行协议内的动作类型；其余一律视为未知动作丢弃。
const AGENT_ACTION_TYPES: ReadonlySet<string> = new Set<string>([
  'add_text',
  'add_image_gen',
  'add_video_gen',
  'add_panorama',
  'update_node',
  'connect',
  'disconnect',
  'delete_nodes',
  'run_nodes',
  'group_nodes',
  'select_nodes',
  'layout',
  'fit',
]);

export const AGENT_SUGGESTIONS: string[] = [
  '现在画布上有什么？',
  '整理一下画布布局',
  '用选中的素材生成一段视频提示词',
  '把画布上所有图片串成一条视频',
  '给选中的图片写 3 条不同的生图提示词',
];

function is_record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function filter_actions(raw: unknown): AgentToolAction[] {
  if (!Array.isArray(raw)) return [];
  const actions: AgentToolAction[] = [];
  for (const item of raw) {
    if (!is_record(item)) continue;
    if (typeof item.type !== 'string' || !AGENT_ACTION_TYPES.has(item.type)) continue;
    actions.push(item as unknown as AgentToolAction);
  }
  return actions;
}

/** 探测画布 Agent 后端状态；任何失败（网络 / 非 2xx / 超时 / 格式异常）都回落到未配置状态，不抛出。 */
export async function fetchCanvasAgentStatus(): Promise<CanvasAgentStatus> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);
  try {
    const data = await api<unknown>('/canvas-agent/status', { signal: controller.signal });
    if (!is_record(data)) return { ...EMPTY_STATUS };
    return {
      available: data.available === true,
      model: typeof data.model === 'string' ? data.model : '',
      protocol: typeof data.protocol === 'string' ? data.protocol : '',
      channelName: typeof data.channelName === 'string' ? data.channelName : '',
    };
  } catch {
    return { ...EMPTY_STATUS };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 向画布 Agent 发一条消息。
 * 非 2xx / 网络错误时 api() 会抛出带服务端 error 文案（或本地回落文案）的 Error，这里原样透传；
 * 超过 120s 未返回则中止请求并抛出中文超时错误。success 响应里的 actions 会按类型白名单过滤。
 */
export async function requestCanvasAgent(
  message: string,
  history: { role: 'user' | 'assistant'; content: string }[],
  context: AgentContextPayload,
): Promise<{ reply: string; actions: AgentToolAction[]; model: string }> {
  const controller = new AbortController();
  let timed_out = false;
  const timer = setTimeout(() => {
    timed_out = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  try {
    const data = await api<unknown>('/canvas-agent/chat', {
      method: 'POST',
      body: JSON.stringify({ message, history, context }),
      signal: controller.signal,
    });
    // 正常契约用 4xx/5xx 报错；若代理或网关把 {"error":...} 包进 200，也同样透出服务端文案。
    if (is_record(data) && typeof data.reply !== 'string' && typeof data.error === 'string' && data.error.trim()) {
      throw new Error(data.error.trim());
    }
    if (!is_record(data) || typeof data.reply !== 'string') {
      throw new Error('Agent 返回格式异常');
    }
    return {
      reply: data.reply,
      actions: filter_actions(data.actions),
      model: typeof data.model === 'string' ? data.model : '',
    };
  } catch (error: unknown) {
    if (timed_out) throw new Error('Agent 响应超时（120 秒），请稍后重试');
    if (error instanceof Error) throw error;
    throw new Error(String(error));
  } finally {
    clearTimeout(timer);
  }
}
