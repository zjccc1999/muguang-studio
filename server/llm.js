import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { getSetting } from './db.js';

const agents = new Map();
const UA = 'MuguangStudio/1.0 (+local-skill-runner)';

export class LlmError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
  }
}

function dispatcher() {
  const proxy = String(getSetting('outbound_proxy', '') || process.env.OUTBOUND_PROXY || '').trim();
  if (!proxy) return undefined;
  if (!agents.has(proxy)) agents.set(proxy, new ProxyAgent(proxy));
  return agents.get(proxy);
}

function cleanBase(base) {
  return String(base || '').trim().replace(/\/+$/, '');
}

function endpointFor(baseUrl, protocol) {
  const base = cleanBase(baseUrl);
  if (!base) throw new LlmError('大语言渠道尚未配置 Base URL', 400);
  if (protocol === 'openai_responses') {
    if (base.endsWith('/responses')) return base;
    return base.endsWith('/v1') ? `${base}/responses` : `${base}/v1/responses`;
  }
  if (protocol === 'openai') {
    if (base.endsWith('/chat/completions')) return base;
    return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  }
  if (protocol === 'anthropic') {
    if (base.endsWith('/messages')) return base;
    return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
  }
  throw new LlmError(`不支持的大语言协议：${protocol}`, 400);
}

function parseError(data, text) {
  return (
    data?.error?.message ||
    (typeof data?.error === 'string' ? data.error : '') ||
    data?.message ||
    data?.msg ||
    data?.detail ||
    (text || '').replace(/\s+/g, ' ').slice(0, 300) ||
    '大语言渠道返回错误'
  );
}

async function postJson(url, headers, body, timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5000, timeoutMs || 300000));
  const abortExternal = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abortExternal, { once: true });
  }
  try {
    const res = await undiciFetch(url, {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
      dispatcher: dispatcher()
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { res, text, data };
  } catch (error) {
    if (error?.name === 'AbortError') {
      if (signal?.aborted) { const e = new LlmError('任务已取消', 499); e.canceled = true; throw e; }
      throw new LlmError('大语言模型响应超时，请稍后重试或调高渠道的超时时间', 504);
    }
    const cause = error?.cause?.code || error?.code || '';
    throw new LlmError(`无法连接大语言渠道${cause ? `（${cause}）` : ''}：${error?.message || '网络错误'}`, 502);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', abortExternal);
  }
}

function extractOpenAiChat(data) {
  const message = data?.choices?.[0]?.message || {};
  let content = message.content;
  if (Array.isArray(content)) content = content.map((p) => (typeof p === 'string' ? p : p?.text || p?.content || '')).join('');
  if (typeof content !== 'string') content = '';
  if (!content && typeof message.reasoning_content === 'string') content = '';
  return {
    text: content,
    finishReason: data?.choices?.[0]?.finish_reason || '',
    promptTokens: data?.usage?.prompt_tokens ?? data?.usage?.input_tokens ?? null,
    completionTokens: data?.usage?.completion_tokens ?? data?.usage?.output_tokens ?? null
  };
}

function extractResponses(data) {
  let text = typeof data?.output_text === 'string' ? data.output_text : '';
  if (!text && Array.isArray(data?.output)) {
    const parts = [];
    for (const item of data.output) {
      if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const block of item.content) {
          if (typeof block?.text === 'string') parts.push(block.text);
          else if (typeof block?.content === 'string') parts.push(block.content);
        }
      }
    }
    text = parts.join('');
  }
  if (!text && typeof data?.choices?.[0]?.message?.content === 'string') text = data.choices[0].message.content;
  const finish = data?.incomplete_details?.reason || (data?.status === 'incomplete' ? 'incomplete' : data?.status || '');
  return {
    text: text || '',
    finishReason: finish || (data?.status === 'completed' ? 'stop' : ''),
    promptTokens: data?.usage?.input_tokens ?? data?.usage?.prompt_tokens ?? null,
    completionTokens: data?.usage?.output_tokens ?? data?.usage?.completion_tokens ?? null
  };
}

function extractAnthropic(data) {
  const parts = [];
  for (const block of data?.content || []) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return {
    text: parts.join(''),
    finishReason: data?.stop_reason || '',
    promptTokens: data?.usage?.input_tokens ?? null,
    completionTokens: data?.usage?.output_tokens ?? null
  };
}

export async function callLlm({
  channel, apiKey, model, system, user, maxTokens, temperature, timeoutMs, signal
}) {
  const protocol = channel.protocol || 'openai';
  const url = endpointFor(channel.baseUrl, protocol);
  const maxOut = Math.max(64, Number(maxTokens || channel.maxTokens || 16000));
  const temp = temperature !== undefined && temperature !== null ? Number(temperature) : Number(channel.temperature ?? 0.7);
  const effort = channel.reasoningEffort || 'low';
  const key = String(apiKey || '').trim();
  if (!key) throw new LlmError('该大语言渠道尚未配置 API Key，请管理员前往后台完善', 400);
  let result;
  if (protocol === 'openai_responses') {
    const body = {
      model,
      instructions: system,
      input: [{ role: 'user', content: [{ type: 'input_text', text: user }] }],
      max_output_tokens: maxOut
    };
    if (effort && effort !== 'off') body.reasoning = { effort };
    result = await postJson(url, { Authorization: `Bearer ${key}` }, body, timeoutMs, signal);
    if (!result.res.ok) {
      const msg = parseError(result.data, result.text);
      if (result.res.status === 400 && /reasoning|effort/i.test(msg)) {
        delete body.reasoning;
        result = await postJson(url, { Authorization: `Bearer ${key}` }, body, timeoutMs, signal);
      }
      if (!result.res.ok) throw new LlmError(parseError(result.data, result.text), result.res.status);
    }
    if (result.data?.error) throw new LlmError(parseError(result.data, result.text), 502);
    return extractResponses(result.data || {});
  }
  if (protocol === 'openai') {
    const body = {
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_tokens: maxOut,
      temperature: temp,
      stream: false
    };
    result = await postJson(url, { Authorization: `Bearer ${key}` }, body, timeoutMs, signal);
    if (!result.res.ok) {
      const msg = parseError(result.data, result.text);
      let changed = false;
      if (result.res.status === 400 && /temperature/i.test(msg)) { delete body.temperature; changed = true; }
      if (result.res.status === 400 && /max_tokens/i.test(msg) && /max_completion_tokens/i.test(msg)) {
        body.max_completion_tokens = body.max_tokens; delete body.max_tokens; changed = true;
      }
      if (changed) result = await postJson(url, { Authorization: `Bearer ${key}` }, body, timeoutMs, signal);
      if (!result.res.ok) throw new LlmError(parseError(result.data, result.text), result.res.status);
    }
    if (result.data?.error) throw new LlmError(parseError(result.data, result.text), 502);
    return extractOpenAiChat(result.data || {});
  }
  if (protocol === 'anthropic') {
    const body = {
      model, system, max_tokens: maxOut, temperature: temp,
      messages: [{ role: 'user', content: user }]
    };
    result = await postJson(url, {
      'x-api-key': key, 'anthropic-version': '2023-06-01'
    }, body, timeoutMs, signal);
    if (!result.res.ok) throw new LlmError(parseError(result.data, result.text), result.res.status);
    return extractAnthropic(result.data || {});
  }
  throw new LlmError(`不支持的大语言协议：${protocol}`, 400);
}

function modelsEndpointFor(baseUrl, protocol) {
  let base = cleanBase(baseUrl);
  if (!base) throw new LlmError('请先填写 Base URL', 400);
  base = base.replace(/\/(responses|chat\/completions|messages|models)$/i, '');
  if (protocol === 'anthropic') return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
  return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
}

async function getModelsJson(url, headers, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(3000, timeoutMs));
  try {
    const res = await undiciFetch(url, {
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
      signal: controller.signal,
      dispatcher: dispatcher()
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) throw new LlmError(parseError(data, text), res.status);
    if (data?.error) throw new LlmError(parseError(data, text), 502);
    return data;
  } catch (error) {
    if (error instanceof LlmError) throw error;
    if (error?.name === 'AbortError') throw new LlmError('获取模型列表超时，请检查 Base URL 或网络/代理设置', 504);
    const cause = error?.cause?.code || error?.code || '';
    throw new LlmError(`无法连接模型列表接口${cause ? `（${cause}）` : ''}：${error?.message || '网络错误'}`, 502);
  } finally { clearTimeout(timer); }
}

function normalizeRemoteModel(raw) {
  if (typeof raw === 'string') return { id: raw, name: raw };
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.model || raw.model_id || raw.slug || raw.name || '').trim();
  if (!id) return null;
  const rawName = String(raw.display_name || raw.displayName || raw.title || raw.name || '').trim();
  const name = rawName && rawName !== id ? rawName : id;
  const inputModalities = raw.modalities?.input || raw.input_modalities || raw.architecture?.input_modalities || [];
  const outputModalities = raw.modalities?.output || raw.output_modalities || raw.architecture?.output_modalities || [];
  const ctx = Number(raw.context_length || raw.context_window || raw.max_context_length || raw.input_token_limit || raw.contextLength || 0) || null;
  const maxOut = Number(raw.max_output_tokens || raw.max_output_length || raw.maxOutputTokens || raw.output_token_limit || 0) || null;
  return {
    id, name,
    description: String(raw.description || raw.summary || '').slice(0, 240),
    contextLength: ctx, maxOutputTokens: maxOut,
    inputModalities: Array.isArray(inputModalities) ? inputModalities.map(String) : [],
    outputModalities: Array.isArray(outputModalities) ? outputModalities.map(String) : [],
    ownedBy: String(raw.owned_by || raw.vendor || raw.provider || ''),
    supportsReasoning: Boolean(raw.supports_reasoning || raw.only_reasoning || raw.reasoning),
    supportsTools: Boolean(raw.supports_tool_call || raw.supports_function_calling || raw.tools)
  };
}

export async function listLlmModels({ channel, apiKey, timeoutMs }) {
  const protocol = channel?.protocol || 'openai';
  const key = String(apiKey || '').trim();
  if (!key) throw new LlmError('请先填写 API Key，再获取可用模型', 400);
  const url = modelsEndpointFor(channel?.baseUrl, protocol);
  const headers = protocol === 'anthropic'
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { Authorization: `Bearer ${key}` };
  const all = [];
  let data = await getModelsJson(url, headers, timeoutMs);
  let list = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []);
  all.push(...list);
  // Anthropic /v1/models 为游标分页；OpenAI 兼容接口通常一次返回全部
  if (protocol === 'anthropic' && data?.has_more && data?.last_id) {
    for (let page = 0; page < 5 && data?.has_more && data?.last_id; page++) {
      const nextUrl = `${url}?limit=1000&after_id=${encodeURIComponent(data.last_id)}`;
      data = await getModelsJson(nextUrl, headers, timeoutMs);
      list = Array.isArray(data?.data) ? data.data : [];
      if (!list.length) break;
      all.push(...list);
    }
  }
  const seen = new Set();
  const models = [];
  for (const raw of all) {
    const model = normalizeRemoteModel(raw);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  if (!models.length) throw new LlmError('接口已响应，但没有返回任何模型；请确认该 Base URL 支持 GET /models', 502);
  return { models, endpoint: url, count: models.length, fetchedAt: new Date().toISOString() };
}

export async function testLlmChannel({ channel, apiKey, model }) {
  const usedModel = model || channel.defaultModel || channel.models?.[0]?.id || '';
  if (!channel.baseUrl) return { ok: false, message: '请先填写 Base URL' };
  if (!apiKey) return { ok: false, message: '请先填写 API Key' };
  if (!usedModel) return { ok: false, message: '请先配置至少一个模型' };
  const started = Date.now();
  try {
    const result = await callLlm({
      channel: { ...channel, maxTokens: 256, reasoningEffort: channel.reasoningEffort && channel.reasoningEffort !== 'off' ? 'low' : 'off' },
      apiKey, model: usedModel, system: '你是一个 API 连通性测试助手，只输出用户要求的内容。',
      user: '只回复四个字：连接成功。不要解释。', maxTokens: 256, temperature: 0, timeoutMs: 60000
    });
    const reply = String(result.text || '').trim().slice(0, 80);
    if (!reply) return { ok: false, message: '接口已响应，但没有返回可用文本（请检查模型 ID 或协议类型）' };
    return { ok: true, message: `连接成功 · 模型 ${usedModel} 回复「${reply}」 · ${((Date.now() - started) / 1000).toFixed(1)}s` };
  } catch (error) {
    return { ok: false, message: error?.message || '连接测试失败' };
  }
}
