import fs from 'node:fs';
import path from 'node:path';
import { fetch as undiciFetch, ProxyAgent, FormData } from 'undici';
import { getSetting } from './db.js';
import { mediaUrlToPath, fileExists, toNumber } from './util.js';

const agents = new Map();
const UA = 'MuguangStudio/1.0 (+local-video-workbench)';

export class ProviderError extends Error {
  constructor(message, status = 502, retryable = false) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.retryable = retryable;
  }
}

function proxyFor(channel) {
  const value = channel?.proxyUrl || getSetting('outbound_proxy', '') || process.env.OUTBOUND_PROXY || '';
  return String(value || '').trim();
}

function dispatcherFor(channel) {
  const proxy = proxyFor(channel);
  if (!proxy) return undefined;
  if (!agents.has(proxy)) agents.set(proxy, new ProxyAgent(proxy));
  return agents.get(proxy);
}

function cleanBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function seedanceRoot(baseUrl) {
  let base = cleanBase(baseUrl);
  if (base.endsWith('/v1/videos')) base = base.slice(0, -'/v1/videos'.length);
  else if (base.endsWith('/v1')) base = base.slice(0, -'/v1'.length);
  return base;
}

export function openaiRoot(baseUrl) {
  const base = cleanBase(baseUrl);
  return base.endsWith('/v1') ? base : `${base}/v1`;
}

export function arkRoot(baseUrl) {
  const base = cleanBase(baseUrl);
  return base.endsWith('/api/v3') ? base : `${base}/api/v3`;
}

function headerAuth(apiKey, extra = {}) {
  return {
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': UA,
    ...extra
  };
}

async function readResponse(res) {
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { text, data };
}

function errorFromPayload(data, text, fallback = '渠道返回了错误') {
  const msg =
    data?.error?.message ||
    data?.error?.msg ||
    (typeof data?.error === 'string' ? data.error : '') ||
    data?.message ||
    data?.msg ||
    data?.detail ||
    (typeof data?.error?.code === 'string' ? data.error.code : '') ||
    (text || '').replace(/\s+/g, ' ').slice(0, 260) ||
    fallback;
  return msg;
}

async function request(channel, url, { method = 'GET', headers = {}, body, timeoutMs = 60000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await undiciFetch(url, {
      method,
      headers: { 'User-Agent': UA, ...headers },
      body,
      signal: controller.signal,
      dispatcher: dispatcherFor(channel)
    });
    const { text, data } = await readResponse(res);
    return { res, text, data };
  } catch (error) {
    if (error?.name === 'AbortError') throw new ProviderError('请求渠道超时，请检查网络或稍后重试', 504, true);
    const cause = error?.cause?.code || error?.code || '';
    throw new ProviderError(`无法连接 API 渠道${cause ? `（${cause}）` : ''}：${error?.message || '网络错误'}`, 502, true);
  } finally {
    clearTimeout(timer);
  }
}

async function requestJson(channel, url, options = {}) {
  const headers = { ...(options.headers || {}), 'Content-Type': 'application/json', ...(options.auth ? headerAuth(options.apiKey) : {}) };
  const { res, text, data } = await request(channel, url, { ...options, headers });
  if (!res.ok) {
    const message = errorFromPayload(data, text, `HTTP ${res.status}`);
    throw new ProviderError(message, res.status, res.status === 429 || res.status >= 500);
  }
  if (data === null) throw new ProviderError('渠道返回了非 JSON 响应，请检查 Base URL 是否正确', 502);
  return data;
}

function mimeOf(name = '') {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.m4a') return 'audio/mp4';
  if (ext === '.ogg') return 'audio/ogg';
  return 'application/octet-stream';
}

function refMime(ref) {
  const byType = ref.mediaType === 'video' ? 'video/mp4' : ref.mediaType === 'audio' ? 'audio/mpeg' : 'image/png';
  return ref.mime || mimeOf(ref.name || ref.filePath || '') || byType;
}

function refFile(ref) {
  if (ref?.path && fileExists(ref.path)) return ref.path;
  if (ref?.filePath) {
    const local = mediaUrlToPath(ref.filePath);
    if (local && fileExists(local)) return local;
  }
  return null;
}

function dataUriForRef(ref) {
  const file = refFile(ref);
  if (!file) return ref.url || '';
  const stat = fs.statSync(file);
  if (stat.size > 32 * 1024 * 1024) {
    throw new Error(`参考素材「${ref.name || path.basename(file)}」超过 32MB，Ark 接口请改用公网 URL`);
  }
  return `data:${refMime(ref)};base64,${fs.readFileSync(file).toString('base64')}`;
}

function remoteOrPublicUrl(ref, allowsLocal) {
  const url = String(ref?.url || ref?.remoteUrl || '').trim();
  if (/^https?:\/\//i.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(url)) return url;
  if (allowsLocal) {
    const base = cleanBase(getSetting('public_base_url', '') || process.env.PUBLIC_BASE_URL || '');
    if (base && ref?.filePath) return `${base}${ref.filePath.startsWith('/') ? '' : '/'}${ref.filePath}`;
  }
  return '';
}

function modeToTask(mode) {
  if (mode === 'text') return 't2v';
  if (mode === 'first_last') return 'i2v';
  return 'multi';
}

export function resolveModelId(model, mode) {
  const raw = String(model?.id || model?.modelId || '');
  return raw.replace(/\{task\}/g, modeToTask(mode));
}

function normalizeRatio(ratio) {
  if (!ratio || ratio === '自适应' || ratio === 'adaptive' || ratio === 'auto') return 'adaptive';
  return ratio;
}

function adaptSeedanceMentions(text) {
  return String(text || '')
    .replace(/@图\s*(\d+)\s*[（(][^）)]*[）)]/g, '@Image $1')
    .replace(/@图\s*(\d+)/g, '@Image $1')
    .replace(/@图片\s*(\d+)\s*[（(][^）)]*[）)]/g, '@Image $1')
    .replace(/@图片\s*(\d+)/g, '@Image $1')
    .replace(/@视频\s*(\d+)\s*[（(][^）)]*[）)]/g, '@Video $1')
    .replace(/@视频\s*(\d+)/g, '@Video $1')
    .replace(/@音频\s*(\d+)\s*[（(][^）)]*[）)]/g, '@Audio $1')
    .replace(/@音频\s*(\d+)/g, '@Audio $1');
}

async function uploadSeedanceFile(channel, apiKey, ref) {
  const file = refFile(ref);
  if (!file) throw new ProviderError(`找不到参考素材文件：${ref?.name || '未命名素材'}`, 400);
  const stat = fs.statSync(file);
  if (stat.size > 50 * 1024 * 1024) {
    throw new ProviderError(`参考素材「${ref.name || path.basename(file)}」超过 50MB，Seedance 上传上限为 50MB`, 400);
  }
  const form = new FormData();
  const filename = ref.name && path.extname(ref.name) ? ref.name : path.basename(file);
  form.append('file', new Blob([fs.readFileSync(file)], { type: refMime(ref) }), filename);
  const { res, text, data } = await request(channel, `${seedanceRoot(channel.baseUrl)}/v1/files/upload`, {
    method: 'POST',
    headers: headerAuth(apiKey),
    body: form,
    timeoutMs: 120000
  });
  if (!res.ok) throw new ProviderError(`参考素材上传失败：${errorFromPayload(data, text, `HTTP ${res.status}`)}`, res.status, res.status >= 500);
  const url = data?.url || data?.data?.url;
  if (!url) throw new ProviderError('素材上传成功但未返回可用 URL', 502);
  return url;
}

async function resolveSeedanceRefUrl(channel, apiKey, ref) {
  const pub = remoteOrPublicUrl(ref, false);
  if (pub) return pub;
  return uploadSeedanceFile(channel, apiKey, ref);
}

async function submitSeedance(channel, apiKey, model, payload, generation) {
  const base = seedanceRoot(channel.baseUrl);
  if (!base) throw new ProviderError('渠道未配置 Base URL', 400);
  if (/^happywan-/i.test(String(model.id || ''))) {
    return submitHappyWan(channel, apiKey, model, payload, generation);
  }
  const refs = payload.references || [];
  const mode = payload.mode;
  if (mode === 'text' && refs.length) {
    // 文生视频模式忽略参考素材，避免误把图片传给 t2v 模型
  }
  const body = {
    model: resolveModelId(model, mode),
    prompt: payload.prompt,
    seconds: String(payload.duration),
    metadata: {
      resolution: String(payload.resolution || '720P').toLowerCase(),
      ratio: mode === 'first_last' ? 'adaptive' : normalizeRatio(payload.ratio),
      generate_audio: payload.options?.generateAudio !== false
    }
  };
  if (payload.voice) body.prompt = `${body.prompt}\n音色参考：${payload.voice}`;
  if (mode === 'omniref') body.prompt = adaptSeedanceMentions(body.prompt);

  if (mode === 'first_last') {
    const images = [];
    for (const ref of refs.slice(0, 2)) {
      if (ref.mediaType && ref.mediaType !== 'image') continue;
      images.push(await resolveSeedanceRefUrl(channel, apiKey, ref));
    }
    if (!images.length) throw new ProviderError('首尾帧模式至少需要一张首帧图片', 400);
    body.images = images;
  } else if (mode === 'omniref') {
    if (!refs.length) throw new ProviderError('全能参考模式至少需要上传一个参考素材', 400);
    const content = [];
    for (const ref of refs) {
      const url = await resolveSeedanceRefUrl(channel, apiKey, ref);
      const type = ref.mediaType === 'video' ? 'video_url' : ref.mediaType === 'audio' ? 'audio_url' : 'image_url';
      content.push({ type, [type]: { url } });
    }
    body.metadata.content = content;
  }

  const data = await requestJson(channel, `${base}/v1/videos`, {
    method: 'POST',
    auth: true,
    apiKey,
    body: JSON.stringify(body),
    headers: { 'Idempotency-Key': generation.id }
  });
  const taskId = data.id || data.task_id || data.data?.id;
  if (!taskId) throw new ProviderError(errorFromPayload(data, '', '渠道未返回任务 ID'), 502);
  return {
    providerTaskId: taskId,
    status: data.status === 'queued' ? 'queued' : 'processing',
    raw: data,
    log: `已提交到 Seedance 渠道，模型 ${body.model}，任务 ${taskId}`
  };
}

async function submitHappyWan(channel, apiKey, model, payload, generation) {
  const base = seedanceRoot(channel.baseUrl);
  const refs = payload.mode === 'text' ? [] : payload.references || [];
  if (!refs.length) {
    throw new ProviderError('HappyWan 参考生视频至少需要上传或选择一个参考素材（图片、视频或音频）', 400);
  }
  const images = [];
  const videoUrls = [];
  const audioUrls = [];
  for (const ref of refs) {
    const url = await resolveSeedanceRefUrl(channel, apiKey, ref);
    if (ref.mediaType === 'video') videoUrls.push(url);
    else if (ref.mediaType === 'audio') audioUrls.push(url);
    else images.push(url);
  }
  if (images.length > 50) throw new ProviderError('HappyWan 最多支持 50 张参考图', 400);
  if (videoUrls.length > 10 || audioUrls.length > 10) throw new ProviderError('HappyWan 最多支持 10 段参考视频与 10 段参考音频', 400);
  const prompt = payload.voice ? `${payload.prompt}\n音色参考：${payload.voice}` : payload.prompt;
  const metadata = {
    resolution: String(payload.resolution || '1080P').toLowerCase(),
    ratio: normalizeRatio(payload.ratio),
    generate_audio: payload.options?.generateAudio !== false,
    reference_task_type: 'reference'
  };
  if (videoUrls.length) metadata.video_url = videoUrls;
  if (audioUrls.length) metadata.audio_urls = audioUrls;
  const body = {
    model: model.id,
    prompt,
    seconds: String(payload.duration),
    metadata
  };
  if (images.length) body.images = images;
  const data = await requestJson(channel, `${base}/v1/video/generations`, {
    method: 'POST',
    auth: true,
    apiKey,
    body: JSON.stringify(body),
    headers: generation?.id ? { 'Idempotency-Key': generation.id } : {}
  });
  const taskId = data.task_id || data.id || data.data?.task_id || data.data?.id;
  if (!taskId) throw new ProviderError(errorFromPayload(data, '', 'HappyWan 渠道未返回任务 ID'), 502);
  return {
    providerTaskId: taskId,
    status: 'processing',
    raw: data,
    log: `已提交到 HappyWan 参考生视频，模型 ${body.model}，任务 ${taskId}`
  };
}

function seedanceVideoUrl(data) {
  return (
    data?.metadata?.url ||
    data?.metadata?.video_url ||
    data?.data?.result_url ||
    data?.data?.data?.content?.video_url ||
    data?.data?.content?.video_url ||
    data?.video_url ||
    data?.url ||
    ''
  );
}

async function pollSeedance(channel, apiKey, providerTaskId) {
  const base = seedanceRoot(channel.baseUrl);
  let data;
  let legacy = false;
  try {
    data = await requestJson(channel, `${base}/v1/videos/${encodeURIComponent(providerTaskId)}`, { auth: true, apiKey });
  } catch (error) {
    if (error instanceof ProviderError && error.status === 404) {
      legacy = true;
      data = await requestJson(channel, `${base}/v1/video/generations/${encodeURIComponent(providerTaskId)}`, { auth: true, apiKey });
    } else throw error;
  }
  if (legacy || (data?.data && typeof data.data === 'object' && data.data.status)) {
    const wrapped = data.data && typeof data.data === 'object' && data.data.status ? data.data : data;
    const nested = wrapped.data && typeof wrapped.data === 'object' ? wrapped.data : {};
    const raw = String(wrapped.status || nested.status || data.status || '').toUpperCase();
    const videoUrl =
      wrapped.result_url || nested?.content?.video_url || nested?.content?.video_urls?.[0] || nested?.result_url ||
      wrapped.video_url || data.result_url || data.video_url || '';
    if (['SUCCESS', 'SUCCEEDED', 'COMPLETED'].includes(raw)) {
      return {
        status: 'succeeded', progress: 100, videoUrl,
        actualCost: toNumber(wrapped.usage?.amount ?? nested.usage?.amount ?? data.usage?.amount, null),
        raw: data, log: 'HappyWan 渠道返回生成完成'
      };
    }
    if (['FAILURE', 'FAILED', 'ERROR', 'CANCELLED', 'CANCELED', 'EXPIRED'].includes(raw)) {
      const msg = wrapped.fail_reason || nested.fail_reason || wrapped.error?.message || wrapped.message || data.message || '视频生成失败';
      return { status: 'failed', progress: 100, error: msg, raw: data, log: `HappyWan 渠道返回失败：${msg}` };
    }
    const parsedProgress = Number.parseInt(String(wrapped.progress ?? nested.progress ?? '').replace('%', ''), 10);
    const queued = ['NOT_START', 'SUBMITTED', 'QUEUED', 'PENDING'].includes(raw);
    const progress = Number.isFinite(parsedProgress) ? Math.max(5, Math.min(95, parsedProgress)) : (queued ? 8 : 44);
    return {
      status: queued ? 'queued' : 'processing', progress, raw: data,
      stage: queued ? '渠道排队中' : `HappyWan 生成中 ${progress}%`
    };
  }
  const rawStatus = String(data.status || data.data?.status || '').toLowerCase();
  if (rawStatus === 'completed' || rawStatus === 'succeeded' || rawStatus === 'success') {
    const videoUrl = seedanceVideoUrl(data);
    return {
      status: 'succeeded',
      progress: 100,
      videoUrl,
      actualCost: toNumber(data.usage?.amount, null),
      raw: data,
      log: 'Seedance 渠道返回生成完成'
    };
  }
  if (rawStatus === 'failed' || rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'expired') {
    return {
      status: 'failed',
      progress: 100,
      error: errorFromPayload(data, '', rawStatus === 'expired' ? '任务已过期' : '视频生成失败'),
      raw: data,
      log: `Seedance 渠道返回失败：${errorFromPayload(data, '', rawStatus)}`
    };
  }
  const progress = Math.max(5, Math.min(95, Math.round(toNumber(data.progress, rawStatus === 'queued' ? 8 : 42))));
  return {
    status: rawStatus === 'queued' ? 'queued' : 'processing',
    progress,
    raw: data,
    stage: rawStatus === 'queued' ? '渠道排队中' : `模型生成中 ${progress}%`
  };
}

async function submitArk(channel, apiKey, model, payload) {
  const root = arkRoot(channel.baseUrl);
  if (!cleanBase(channel.baseUrl)) throw new ProviderError('渠道未配置 Base URL', 400);
  const content = [];
  const prompt = payload.voice ? `${payload.prompt}\n音色参考：${payload.voice}` : payload.prompt;
  if (prompt) content.push({ type: 'text', text: prompt });
  const refs = payload.mode === 'text' ? [] : payload.references || [];
  for (const ref of refs) {
    const kind = ref.mediaType === 'video' ? 'video_url' : ref.mediaType === 'audio' ? 'audio_url' : 'image_url';
    let url;
    if (kind === 'video_url') {
      url = remoteOrPublicUrl(ref, true);
      if (!url) throw new ProviderError('Ark 参考视频需要公网 URL，请先在系统设置中配置 PUBLIC_BASE_URL', 400);
    } else {
      url = remoteOrPublicUrl(ref, false) || dataUriForRef(ref);
    }
    let role = 'reference_' + (kind === 'image_url' ? 'image' : kind === 'video_url' ? 'video' : 'audio');
    if (payload.mode === 'first_last' && kind === 'image_url') {
      role = ref.slot === 'last' ? 'last_frame' : 'first_frame';
    }
    content.push({ type: kind, role, [kind]: { url } });
  }
  const body = {
    model: resolveModelId(model, payload.mode),
    content,
    resolution: String(payload.resolution || '720P').toLowerCase(),
    ratio: normalizeRatio(payload.ratio),
    duration: Number(payload.duration),
    generate_audio: payload.options?.generateAudio !== false,
    watermark: false
  };
  const data = await requestJson(channel, `${root}/contents/generations/tasks`, {
    method: 'POST',
    auth: true,
    apiKey,
    body: JSON.stringify(body)
  });
  const taskId = data.id || data.task_id || data.data?.id;
  if (!taskId) throw new ProviderError(errorFromPayload(data, '', '渠道未返回任务 ID'), 502);
  return { providerTaskId: taskId, status: 'processing', raw: data, log: `已提交到 Ark 兼容渠道，任务 ${taskId}` };
}

async function pollArk(channel, apiKey, providerTaskId) {
  const root = arkRoot(channel.baseUrl);
  const data = await requestJson(channel, `${root}/contents/generations/tasks/${encodeURIComponent(providerTaskId)}`, {
    auth: true,
    apiKey
  });
  const rawStatus = String(data.status || '').toLowerCase();
  if (rawStatus === 'succeeded' || rawStatus === 'success' || rawStatus === 'completed') {
    return {
      status: 'succeeded',
      progress: 100,
      videoUrl: data.content?.video_url || data.content?.url || '',
      actualCost: toNumber(data.usage?.amount ?? data.usage?.total_cost, null),
      raw: data,
      log: 'Ark 兼容渠道返回生成完成'
    };
  }
  if (['failed', 'cancelled', 'canceled', 'expired'].includes(rawStatus)) {
    return {
      status: 'failed',
      progress: 100,
      error: data.error?.message || data.error?.code || `任务状态：${rawStatus}`,
      raw: data,
      log: `Ark 兼容渠道返回失败：${data.error?.message || rawStatus}`
    };
  }
  return {
    status: rawStatus === 'queued' ? 'queued' : 'processing',
    progress: rawStatus === 'queued' ? 10 : 46,
    raw: data,
    stage: rawStatus === 'queued' ? '渠道排队中' : '模型生成中'
  };
}

function pixelsFor(resolution, ratio) {
  const base = { '480P': 480, '720P': 720, '1080P': 1080, '2K': 1440, '4K': 2160 }[String(resolution || '720P').toUpperCase()] || 720;
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  if (!ratio || ratio === '自适应' || ratio === 'adaptive' || ratio === 'auto') return null;
  if (ratio === '1:1') return `${base}x${base}`;
  const [a, b] = ratio.split(':').map(Number);
  if (!a || !b || a === b) return `${base}x${base}`;
  if (a > b) return `${even(base * a / b)}x${base}`;
  return `${base}x${even(base * b / a)}`;
}

async function submitOpenAI(channel, apiKey, model, payload) {
  const root = openaiRoot(channel.baseUrl);
  if (!cleanBase(channel.baseUrl)) throw new ProviderError('渠道未配置 Base URL', 400);
  const refs = payload.mode === 'text' ? [] : payload.references || [];
  const size = pixelsFor(payload.resolution, payload.ratio);
  const prompt = payload.voice ? `${payload.prompt}\n音色参考：${payload.voice}` : payload.prompt;
  const firstLocal = refs.find((ref) => ref.mediaType === 'image' && !remoteOrPublicUrl(ref, false) && refFile(ref));
  if (firstLocal && payload.mode !== 'text') {
    const form = new FormData();
    form.append('model', resolveModelId(model, payload.mode));
    form.append('prompt', prompt);
    form.append('seconds', String(payload.duration));
    if (size) form.append('size', size);
    form.append('metadata', JSON.stringify({
      resolution: String(payload.resolution || '720P').toLowerCase(),
      ratio: normalizeRatio(payload.ratio),
      generate_audio: payload.options?.generateAudio !== false
    }));
    const file = refFile(firstLocal);
    form.append('input_reference', new Blob([fs.readFileSync(file)], { type: refMime(firstLocal) }), path.basename(file));
    const { res, text, data } = await request(channel, `${root}/videos`, {
      method: 'POST',
      headers: headerAuth(apiKey),
      body: form,
      timeoutMs: 120000
    });
    if (!res.ok) throw new ProviderError(errorFromPayload(data, text, `HTTP ${res.status}`), res.status, res.status === 429 || res.status >= 500);
    const taskId = data?.id || data?.task_id;
    if (!taskId) throw new ProviderError('渠道未返回任务 ID', 502);
    return { providerTaskId: taskId, status: 'processing', raw: data, log: `已提交到 OpenAI 兼容渠道，任务 ${taskId}` };
  }
  const body = {
    model: resolveModelId(model, payload.mode),
    prompt,
    seconds: String(payload.duration),
    ...(size ? { size } : {}),
    metadata: {
      resolution: String(payload.resolution || '720P').toLowerCase(),
      ratio: normalizeRatio(payload.ratio),
      generate_audio: payload.options?.generateAudio !== false
    }
  };
  const remoteRefs = refs.map((ref) => remoteOrPublicUrl(ref, true)).filter(Boolean);
  if (remoteRefs.length) body.images = remoteRefs;
  const idem = generationSafeId(payload);
  const data = await requestJson(channel, `${root}/videos`, {
    method: 'POST',
    auth: true,
    apiKey,
    body: JSON.stringify(body),
    headers: idem ? { 'Idempotency-Key': idem } : {}
  });
  const taskId = data.id || data.task_id || data.data?.id;
  if (!taskId) throw new ProviderError(errorFromPayload(data, '', '渠道未返回任务 ID'), 502);
  return { providerTaskId: taskId, status: 'processing', raw: data, log: `已提交到 OpenAI 兼容渠道，任务 ${taskId}` };
}

function generationSafeId(payload) {
  return payload.__generationId || undefined;
}

async function pollOpenAI(channel, apiKey, providerTaskId) {
  const root = openaiRoot(channel.baseUrl);
  const data = await requestJson(channel, `${root}/videos/${encodeURIComponent(providerTaskId)}`, { auth: true, apiKey });
  const rawStatus = String(data.status || '').toLowerCase();
  if (['completed', 'succeeded', 'success', 'done'].includes(rawStatus)) {
    const videoUrl = data.url || data.video_url || data.metadata?.url || data.metadata?.video_url || data.output?.url || '';
    return {
      status: 'succeeded',
      progress: 100,
      videoUrl,
      actualCost: toNumber(data.usage?.amount ?? data.usage?.cost, null),
      raw: data,
      log: 'OpenAI 兼容渠道返回生成完成'
    };
  }
  if (['failed', 'cancelled', 'canceled', 'expired', 'error'].includes(rawStatus)) {
    return {
      status: 'failed',
      progress: 100,
      error: errorFromPayload(data, '', `任务状态：${rawStatus}`),
      raw: data,
      log: `OpenAI 兼容渠道返回失败：${errorFromPayload(data, '', rawStatus)}`
    };
  }
  const progress = Math.max(5, Math.min(95, Math.round(toNumber(data.progress, rawStatus === 'queued' ? 8 : 44))));
  return {
    status: rawStatus === 'queued' ? 'queued' : 'processing',
    progress,
    raw: data,
    stage: rawStatus === 'queued' ? '渠道排队中' : `模型生成中 ${progress}%`
  };
}

export async function submitGeneration({ channel, apiKey, model, payload }) {
  const provider = channel.provider;
  if (provider === 'seedance') return submitSeedance(channel, apiKey, model, payload, { id: payload.__generationId });
  if (provider === 'ark') return submitArk(channel, apiKey, model, payload);
  if (provider === 'openai_video') return submitOpenAI(channel, apiKey, model, payload);
  throw new ProviderError(`不支持的渠道协议：${provider}`, 400);
}

export async function pollGeneration({ channel, apiKey, providerTaskId }) {
  if (channel.provider === 'seedance') return pollSeedance(channel, apiKey, providerTaskId);
  if (channel.provider === 'ark') return pollArk(channel, apiKey, providerTaskId);
  if (channel.provider === 'openai_video') return pollOpenAI(channel, apiKey, providerTaskId);
  throw new ProviderError(`不支持的渠道协议：${channel.provider}`, 400);
}

export async function downloadRemote(url, { channel, apiKey, timeoutMs = 300000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await undiciFetch(url, {
      headers: { 'User-Agent': UA, ...(apiKey && channel?.provider === 'openai_video' ? { Authorization: `Bearer ${apiKey}` } : {}) },
      signal: controller.signal,
      dispatcher: dispatcherFor(channel),
      redirect: 'follow'
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ProviderError(`下载成片失败（HTTP ${res.status}）：${text.slice(0, 180)}`, res.status, res.status >= 500);
    }
    return res;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (error?.name === 'AbortError') throw new ProviderError('下载成片超时', 504, true);
    throw new ProviderError(`下载成片失败：${error?.message || '网络错误'}`, 502, true);
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadFromApi({ channel, apiKey, providerTaskId }) {
  if (channel.provider === 'openai_video') {
    return downloadRemote(`${openaiRoot(channel.baseUrl)}/videos/${encodeURIComponent(providerTaskId)}/content`, {
      channel,
      apiKey
    });
  }
  throw new ProviderError('该渠道未提供独立的成片下载接口', 400);
}

export async function testChannel({ channel, apiKey }) {
  const provider = channel.provider;
  if (provider === 'demo') return { ok: true, message: '本地演示通道就绪，无需 API Key' };
  if (!cleanBase(channel.baseUrl)) return { ok: false, message: '请先填写 Base URL' };
  if (!apiKey && provider !== 'comfyui') return { ok: false, message: '请先填写 API Key' };
  try {
    if (provider === 'seedance') {
      const base = seedanceRoot(channel.baseUrl);
      const [wallet, models] = await Promise.all([
        requestJson(channel, `${base}/api/usage/wallet/`, { auth: true, apiKey }),
        requestJson(channel, `${base}/v1/models`, { auth: true, apiKey })
      ]);
      const amount = wallet?.data?.amount;
      const currency = wallet?.data?.display_type;
      const count = Array.isArray(models?.data) ? models.data.length : 0;
      return {
        ok: true,
        walletBalance: typeof amount === 'number' ? amount : null,
        message: `连接成功 · 可用模型 ${count} 个${typeof amount === 'number' ? ` · 钱包余额 ${amount} ${currency && currency !== 'CUSTOM' ? currency : '额度'}` : ''}`
      };
    }
    if (provider === 'ark') {
      const root = arkRoot(channel.baseUrl);
      const { res, data, text } = await request(channel, `${root}/contents/generations/tasks?page_num=1&page_size=1`, {
        headers: headerAuth(apiKey)
      });
      if (res.ok) return { ok: true, message: '连接成功，API Key 校验通过' };
      if (res.status === 401 || res.status === 403) return { ok: false, message: `鉴权失败：${errorFromPayload(data, text)}` };
      if (res.status === 404) return { ok: true, message: '服务可达，但渠道未提供任务列表接口；建议创建一次测试任务确认模型 ID' };
      return { ok: false, message: `连接失败（HTTP ${res.status}）：${errorFromPayload(data, text)}` };
    }
    if (provider === 'openai_video') {
      const root = openaiRoot(channel.baseUrl);
      const { res, data, text } = await request(channel, `${root}/models`, { headers: headerAuth(apiKey) });
      if (res.ok) {
        const count = Array.isArray(data?.data) ? data.data.length : null;
        return { ok: true, message: `连接成功${count !== null ? ` · 账号可见模型 ${count} 个` : ''}` };
      }
      if (res.status === 401 || res.status === 403) return { ok: false, message: `鉴权失败：${errorFromPayload(data, text)}` };
      return { ok: false, message: `连接失败（HTTP ${res.status}）：${errorFromPayload(data, text)}` };
    }
    return { ok: false, message: `未知渠道协议：${provider}` };
  } catch (error) {
    return { ok: false, message: error.message || '连接测试失败' };
  }
}

// ---------- image generation (Zhenzhen AI / Seedance-compatible) ----------
function seedreamDimensions(resolution, ratio) {
  const areas = { '1K': 1310720, '1.5K': 2359296, '2K': 4194304 };
  const area = areas[String(resolution || '1K').toUpperCase()] || areas['1K'];
  const map = {
    '1:1': [1, 1], '4:3': [4, 3], '3:4': [3, 4], '16:9': [16, 9], '9:16': [9, 16],
    '3:2': [3, 2], '2:3': [2, 3], '21:9': [21, 9]
  };
  const [a, b] = map[ratio] || [1, 1];
  const round8 = (n) => Math.max(240, Math.min(11520, Math.round(n / 8) * 8));
  return { width: round8(Math.sqrt(area * a / b)), height: round8(Math.sqrt(area * b / a)) };
}

export function buildImageRequest({ model, payload, imageUrls = [] }) {
  const modelId = String(model.id || '');
  const res = String(payload.resolution || '1K').toUpperCase();
  let ratio = String(payload.ratio || '1:1');
  let format = String(payload.outputFormat || 'png').toLowerCase();
  const prompt = String(payload.prompt || '').trim();
  const images = imageUrls.filter(Boolean);
  const body = { model: modelId, prompt };

  if (/seedream/i.test(modelId)) {
    if (images.length) throw new ProviderError('该 Seedream 文生图模型不支持参考图，请关闭参考素材后重试', 400);
    const { width, height } = seedreamDimensions(res, ratio);
    let outFormat = format === 'jpeg' || format === 'jpg' ? 'jpeg' : 'png';
    if (payload.transparent) outFormat = 'png';
    body.metadata = {
      resolution: ['1K', '1.5K', '2K'].includes(res) ? res.toLowerCase() : '1k',
      output_format: outFormat,
      width, height,
      background: payload.transparent ? 'transparent' : 'opaque'
    };
    return body;
  }

  if (/zhenzhen-image-g-v2/i.test(modelId)) {
    const isGif = format === 'gif';
    const isSvg = format === 'svg';
    body.n = 1;
    body.size = isGif || isSvg || ratio === 'auto' ? 'auto' : ratio;
    body.quality = payload.quality || 'auto';
    body.output_format = format;
    body.resolution = isGif ? '1k' : ['1k', '2k', '4k'].includes(res.toLowerCase()) ? res.toLowerCase() : '1k';
    if (isSvg) body.svg = { model: 'gpt-5.4-mini' };
    if (images.length) body.images = images;
    return body;
  }

  if (/qwen-image/i.test(modelId)) {
    body.metadata = {
      resolution: res.toLowerCase() === '1.5k' ? '1k' : res.toLowerCase(),
      ratio: ratio === 'auto' ? '1:1' : ratio
    };
    if (images.length) body.images = images;
    return body;
  }

  if (/nb-pro/i.test(modelId)) {
    body.n = 1;
    body.size = ratio === 'auto' ? 'auto' : ratio;
    body.metadata = { resolution: res.toLowerCase() };
    if (images.length) body.images = images;
    return body;
  }

  if (/zhenzhen-image-nb-/i.test(modelId)) {
    body.n = 1;
    body.aspect_ratio = ratio === 'auto' ? 'auto' : ratio;
    body.resolution = res;
    if (images.length) body.images = images;
    return body;
  }

  body.n = 1;
  if (images.length) body.images = images;
  body.metadata = {
    resolution: res.toLowerCase(),
    ratio: ratio === 'auto' ? 'adaptive' : ratio
  };
  return body;
}

export async function submitImageGeneration({ channel, apiKey, model, payload }) {
  if (channel.provider === 'demo') throw new ProviderError('演示通道由本地合成', 400);
  if (channel.provider !== 'seedance') throw new ProviderError('当前图片生成仅支持 Seedance / 真真 AI 兼容渠道', 400);
  const base = seedanceRoot(channel.baseUrl);
  if (!base) throw new ProviderError('渠道未配置 Base URL', 400);
  const refs = payload.references || [];
  const imageUrls = [];
  for (const ref of refs) {
    if ((ref.mediaType || ref.type) && (ref.mediaType || ref.type) !== 'image') continue;
    imageUrls.push(await resolveSeedanceRefUrl(channel, apiKey, ref));
  }
  const body = buildImageRequest({ model, payload, imageUrls });
  const data = await requestJson(channel, `${base}/v1/image/generations`, {
    method: 'POST',
    auth: true,
    apiKey,
    body: JSON.stringify(body),
    headers: payload.__generationId ? { 'Idempotency-Key': payload.__generationId } : {}
  });
  const taskId = data.id || data.task_id || data.data?.id || data.data?.task_id;
  if (!taskId) throw new ProviderError(errorFromPayload(data, '', '图片渠道未返回任务 ID'), 502);
  return { providerTaskId: taskId, status: 'processing', raw: data, log: `已提交图片生成任务，模型 ${model.id}，任务 ${taskId}` };
}

export async function pollImageGeneration({ channel, apiKey, providerTaskId }) {
  const base = seedanceRoot(channel.baseUrl);
  const data = await requestJson(channel, `${base}/v1/image/generations/${encodeURIComponent(providerTaskId)}`, {
    auth: true,
    apiKey
  });
  const d = data.data && typeof data.data === 'object' ? data.data : data;
  const nested = d.data && typeof d.data === 'object' ? d.data : {};
  const rawStatus = String(d.status || nested.status || data.status || '').toUpperCase();
  const resultUrl =
    d.result_url ||
    nested?.content?.image_url ||
    nested?.content?.image_urls?.[0] ||
    data.result_url ||
    data.image_url ||
    d.content?.image_url ||
    d.content?.url ||
    '';
  if (['SUCCESS', 'SUCCEEDED', 'COMPLETED'].includes(rawStatus)) {
    if (!resultUrl) {
      return { status: 'failed', progress: 100, error: '渠道返回成功但未包含图片地址', raw: data, log: '渠道返回成功但未找到图片地址' };
    }
    return {
      status: 'succeeded', progress: 100, imageUrl: resultUrl,
      actualCost: toNumber(d.usage?.amount ?? nested.usage?.amount ?? data.usage?.amount, null),
      raw: data, log: '图片渠道返回生成完成'
    };
  }
  if (['FAILURE', 'FAILED', 'ERROR', 'CANCELLED', 'CANCELED', 'EXPIRED'].includes(rawStatus)) {
    const error = d.fail_reason || nested.fail_reason || d.error?.message || (typeof d.error === 'string' ? d.error : '') || data.error?.message || data.message || `图片生成失败（${rawStatus}）`;
    return { status: 'failed', progress: 100, error, raw: data, log: `图片渠道返回失败：${error}` };
  }
  const parsedProgress = Number.parseInt(String(d.progress ?? nested.progress ?? '').replace('%', ''), 10);
  const progress = Number.isFinite(parsedProgress) ? Math.max(5, Math.min(95, parsedProgress)) : (['NOT_START', 'SUBMITTED', 'QUEUED'].includes(rawStatus) ? 10 : 46);
  const queued = ['NOT_START', 'SUBMITTED', 'QUEUED', 'PENDING'].includes(rawStatus);
  return {
    status: queued ? 'queued' : 'processing',
    progress,
    stage: queued ? '渠道排队中' : `图片生成中 ${progress}%`,
    raw: data
  };
}
