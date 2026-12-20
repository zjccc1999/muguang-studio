import fs from 'node:fs';
import sharp from 'sharp';
import { all, one, run, tx, mapImageGeneration, mapChannel } from './db.js';
import { decryptSecret } from './security.js';
import { nowIso, storagePath, ensureDir, jsonParse, fileExists, mediaUrlToPath } from './util.js';
import { submitImageGeneration, pollImageGeneration, downloadRemote, ProviderError } from './providers.js';
import { posterSvg, THEMES } from './art.js';
import { canApplyTaskPatch, canStartTask, isTaskTimedOut, nextTransientFailure, pollStateChanged, transientFailureMessage } from './worker-utils.js';

const inFlight = new Set();
const transientErrors = new Map();
const lastPolledAt = new Map();
let ticking = false;
let timer = null;
let kickTimer = null;
let stopped = false;
let initialized = false;

export function imageRow(id) {
  const row = one('SELECT * FROM image_generations WHERE id = ?', id);
  return row ? mapImageGeneration(row) : null;
}

function fullImageRow(id) {
  const row = one(
    `SELECT ig.*, u.name AS user_name FROM image_generations ig LEFT JOIN users u ON u.id = ig.user_id WHERE ig.id = ?`,
    id
  );
  return row ? mapImageGeneration(row) : null;
}

function patchImage(id, patch, logLine = null, level = 'info') {
  const current = one('SELECT * FROM image_generations WHERE id = ?', id);
  if (!current) return null;
  if (!canApplyTaskPatch(current.status, patch.status)) return imageRow(id);
  const fields = { ...patch, updated_at: nowIso() };
  if (logLine) {
    const logs = jsonParse(current.logs_json, []);
    logs.push({ at: nowIso(), level, message: logLine });
    fields.logs_json = JSON.stringify(logs.slice(-80));
  }
  for (const key of ['references', 'logs']) {
    if (fields[key] !== undefined) { fields[`${key}_json`] = JSON.stringify(fields[key]); delete fields[key]; }
  }
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  run(`UPDATE image_generations SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`, ...entries.map(([, v]) => v), id);
  return imageRow(id);
}

export function refundImageCredits(id) {
  const row = one('SELECT * FROM image_generations WHERE id = ?', id);
  if (!row || row.refunded || !row.credits_charged) return false;
  tx(() => {
    if (row.user_id) run('UPDATE users SET credits = credits + ?, updated_at = ? WHERE id = ?', row.credits_charged, nowIso(), row.user_id);
    run('UPDATE image_generations SET refunded = 1, updated_at = ? WHERE id = ?', nowIso(), id);
  });
  return true;
}

function failImage(id, message, logLine = null) {
  const gen = imageRow(id);
  if (!gen || ['succeeded', 'canceled'].includes(gen.status)) return;
  const started = gen.startedAt ? new Date(gen.startedAt).getTime() : new Date(gen.createdAt).getTime();
  const msg = transientFailureMessage(transientErrors.get(id), message || '图片生成失败').slice(0, 1200);
  patchImage(id, {
    status: 'failed', progress: 100, stage: '生成失败', error_message: msg,
    completed_at: nowIso(), elapsed_ms: Math.max(0, Date.now() - started)
  }, logLine || `任务失败：${msg}`, 'error');
  refundImageCredits(id);
  transientErrors.delete(id);
  lastPolledAt.delete(id);
}

function demoDimensions(resolution, ratio) {
  const base = String(resolution).toUpperCase() === '2K' ? 2048 : 1024;
  const r = !ratio || ratio === 'auto' ? '1:1' : ratio;
  const map = {
    '1:1': [1, 1], '4:3': [4, 3], '3:4': [3, 4], '16:9': [16, 9], '9:16': [9, 16],
    '3:2': [3, 2], '2:3': [2, 3], '21:9': [21, 9], '1:4': [1, 4], '4:1': [4, 1], '1:8': [1, 8], '8:1': [8, 1],
    '4:5': [4, 5], '5:4': [5, 4]
  };
  const [a, b] = map[r] || [1, 1];
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  if (a >= b) return { width: even(base * Math.min(a / b, 2)), height: base };
  return { width: base, height: even(base * Math.min(b / a, 2)) };
}

async function runDemoImage(gen) {
  const started = nowIso();
  patchImage(gen.id, { status: 'processing', progress: 35, stage: '本地演示正在排版海报样片', started_at: started }, '本地演示图片通道开始合成（不调用 AI 模型）');
  const dims = demoDimensions(gen.resolution, gen.ratio);
  const prompt = String(gen.prompt || '');
  const chars = Array.from(prompt.replace(/\s+/g, ' '));
  const title = chars.slice(0, 8).join('') || '幕光样片';
  const subtitle = chars.length > 8 ? chars.slice(8, 42).join('') + (chars.length > 42 ? '…' : '') : '一幕入戏 · 万帧成光';
  const themeKeys = Object.keys(THEMES);
  let hash = 0;
  for (const ch of gen.id + prompt) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const theme = themeKeys[hash % themeKeys.length];
  const svg = posterSvg({
    title, subtitle, theme, index: hash % 4,
    kicker: 'MUGUANG STUDIO · LOCAL DEMO', badge: String(gen.outputFormat || 'png').toUpperCase(),
    width: dims.width, height: dims.height
  });
  const fmt = gen.outputFormat === 'jpeg' ? 'jpeg' : gen.outputFormat === 'webp' ? 'webp' : 'png';
  const ext = fmt === 'jpeg' ? 'jpg' : fmt;
  const relative = `outputs/images/${gen.id}.${ext}`;
  const outputPath = storagePath(relative);
  ensureDir(storagePath('outputs', 'images'));
  let pipeline = sharp(Buffer.from(svg));
  if (fmt === 'jpeg') pipeline = pipeline.jpeg({ quality: 92, mozjpeg: true });
  else if (fmt === 'webp') pipeline = pipeline.webp({ quality: 90 });
  else pipeline = pipeline.png({ compressionLevel: 9 });
  const info = await pipeline.toFile(outputPath);
  const thumbRelative = `thumbs/img_${gen.id}.jpg`;
  await sharp(outputPath).resize({ width: 720, height: 720, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 84 }).toFile(storagePath(thumbRelative));
  const current = imageRow(gen.id);
  if (!current || current.status === 'canceled') {
    try { fs.rmSync(outputPath, { force: true }); } catch {}
    try { fs.rmSync(storagePath(thumbRelative), { force: true }); } catch {}
    return;
  }
  const now = nowIso();
  patchImage(gen.id, {
    status: 'succeeded', progress: 100, stage: '生成完成', image_url: `/media/${relative}`, local_image_path: relative,
    thumb_url: `/media/${thumbRelative}`, width: info.width, height: info.height, actual_cost: 0,
    completed_at: now, elapsed_ms: Math.max(120, Date.now() - new Date(started).getTime()), error_message: ''
  }, `本地海报样片合成完成（${info.width}×${info.height}，${fmt.toUpperCase()}）`);
}

async function startExternalImage(gen, channelRow, apiKey) {
  const channel = mapChannel(channelRow, false);
  const models = jsonParse(channelRow.models_json, []);
  const model = models.find((m) => m.key === gen.modelKey) || models.find((m) => m.id === gen.modelId) || { key: gen.modelKey, id: gen.modelId, name: gen.modelName };
  if (!gen.providerTaskId) {
    patchImage(gen.id, { status: 'submitting', progress: 6, stage: '正在提交图片任务', started_at: gen.startedAt || nowIso() }, '开始提交图片生成任务');
    let submitted;
    try {
      submitted = await submitImageGeneration({
        channel, apiKey, model,
        payload: {
          prompt: gen.prompt, resolution: gen.resolution, ratio: gen.ratio, outputFormat: gen.outputFormat,
          quality: gen.quality, transparent: gen.transparent, references: gen.references, __generationId: gen.id
        }
      });
    } catch (error) {
      failImage(gen.id, error?.message || '提交图片任务失败', `提交失败：${error?.message || error}`);
      return;
    }
    patchImage(gen.id, {
      status: 'processing', provider_task_id: submitted.providerTaskId, progress: 14, stage: '已提交，等待图片模型',
      started_at: gen.startedAt || nowIso()
    }, submitted.log || `图片任务已创建：${submitted.providerTaskId}`);
    return;
  }
  let result;
  try {
    result = await pollImageGeneration({ channel, apiKey, providerTaskId: gen.providerTaskId });
  } catch (error) {
    if (error instanceof ProviderError && error.retryable) {
      const failure = nextTransientFailure(transientErrors.get(gen.id), error.message);
      const count = failure.count;
      transientErrors.set(gen.id, failure);
      if (count >= 5) { failImage(gen.id, error.message, `连续 ${count} 次查询失败：${error.message}`); transientErrors.delete(gen.id); }
      else if (count === 1 || count === 3) patchImage(gen.id, {}, `查询状态暂时失败（第 ${count}/5 次）：${error.message}`, 'warn');
      return;
    }
    failImage(gen.id, error?.message || '查询图片任务失败', `查询失败：${error?.message || error}`);
    return;
  }
  const current = imageRow(gen.id);
  if (!current || current.status === 'canceled') return;
  transientErrors.delete(gen.id);
  if (result.status === 'succeeded') {
    patchImage(gen.id, { progress: 94, stage: '生成完成，正在保存图片' }, result.log || '渠道返回成功，开始下载图片');
    try {
      const res = await downloadRemote(result.imageUrl, { channel, apiKey });
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      let buffer = Buffer.from(await res.arrayBuffer());
      const stillActive = imageRow(gen.id);
      if (!stillActive || stillActive.status === 'canceled') return;
      if (buffer.length < 64) throw new Error('渠道返回的图片内容为空');
      let ext = gen.outputFormat === 'jpeg' ? 'jpg' : (gen.outputFormat || 'png');
      if (contentType.includes('jpeg')) ext = 'jpg';
      else if (contentType.includes('webp')) ext = 'webp';
      else if (contentType.includes('gif')) ext = 'gif';
      else if (contentType.includes('svg')) ext = 'svg';
      else if (contentType.includes('png')) ext = 'png';
      if (!['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg'].includes(ext)) ext = 'png';
      if (ext === 'jpeg') ext = 'jpg';
      ensureDir(storagePath('outputs', 'images'));
      const relative = `outputs/images/${gen.id}.${ext}`;
      const outputPath = storagePath(relative);
      fs.writeFileSync(outputPath, buffer);
      let width = null, height = null;
      try {
        const meta = await sharp(buffer, { animated: ext === 'gif' }).metadata();
        width = meta.width || null; height = meta.pageHeight || meta.height || null;
      } catch {}
      const thumbRelative = `thumbs/img_${gen.id}.jpg`;
      try {
        await sharp(buffer, { animated: ext === 'gif' }).resize({ width: 720, height: 720, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 84 }).toFile(storagePath(thumbRelative));
      } catch {}
      const quick = one('SELECT thumb_url FROM image_generations WHERE id = ?', gen.id);
      const thumbUrl = fs.existsSync(storagePath(thumbRelative)) ? `/media/${thumbRelative}` : `/media/${relative}`;
      const verifiedRow = imageRow(gen.id);
      if (!verifiedRow || verifiedRow.status === 'canceled') {
        try { fs.rmSync(outputPath, { force: true }); } catch {}
        try { fs.rmSync(storagePath(thumbRelative), { force: true }); } catch {}
        return;
      }
      const started = gen.startedAt ? new Date(gen.startedAt).getTime() : new Date(gen.createdAt).getTime();
      patchImage(gen.id, {
        status: 'succeeded', progress: 100, stage: '生成完成', image_url: `/media/${relative}`, local_image_path: relative,
        thumb_url: thumbUrl, width, height, actual_cost: result.actualCost ?? null,
        completed_at: nowIso(), elapsed_ms: Math.max(0, Date.now() - started), error_message: ''
      }, `图片已转存到本地（${(buffer.length / 1024 / 1024).toFixed(2)} MB${width ? `，${width}×${height}` : ''}）`);
    } catch (error) {
      failImage(gen.id, error?.message || '图片转存失败', `图片转存失败：${error?.message || error}`);
    }
    return;
  }
  if (result.status === 'failed') {
    failImage(gen.id, result.error || '图片渠道返回失败', result.log);
    return;
  }
  if (isTaskTimedOut(gen.startedAt, channel.timeoutSeconds)) {
    failImage(gen.id, '图片生成任务超过渠道超时时间');
    return;
  }
  const progress = Math.max(4, Math.min(94, Math.round(result.progress ?? gen.progress)));
  const next = { status: result.status, progress, stage: result.stage || (result.status === 'queued' ? '渠道排队中' : '图片生成中') };
  if (pollStateChanged(gen, next)) patchImage(gen.id, next, result.status === 'queued' && gen.status !== 'queued' ? '渠道正在排队' : null);
}

async function runImageTask(id) {
  if (inFlight.has(id)) return;
  inFlight.add(id);
  try {
    const gen = imageRow(id);
    if (!gen || !['queued', 'submitting', 'processing'].includes(gen.status)) return;
    const channelRow = one('SELECT * FROM channels WHERE id = ?', gen.channelId);
    if (!channelRow) { failImage(id, '原 API 渠道已被删除，请重新选择渠道后重试'); return; }
    if (isTaskTimedOut(gen.startedAt, channelRow.timeout_seconds)) {
      failImage(id, '图片生成任务超过渠道超时时间');
      return;
    }
    if (channelRow.provider === 'demo') {
      if (!gen.startedAt || gen.progress < 30) await runDemoImage(gen);
      return;
    }
    const apiKey = decryptSecret(channelRow.api_key_enc);
    if (!apiKey) { failImage(id, '该 API 渠道尚未配置 API Key，请前往管理后台完善渠道配置'); return; }
    await startExternalImage(gen, channelRow, apiKey);
  } catch (error) {
    console.error('[image-worker]', error?.message || error);
    failImage(id, error?.message || '图片任务执行出现未知错误');
  } finally {
    inFlight.delete(id);
  }
}

export function cancelImageGeneration(id, user) {
  const row = one('SELECT * FROM image_generations WHERE id = ?', id);
  if (!row) return { ok: false, status: 404, message: '图片任务不存在' };
  if (user.role !== 'admin' && row.user_id !== user.id) return { ok: false, status: 403, message: '无权取消该任务' };
  if (row.status === 'queued') {
    patchImage(id, { status: 'canceled', stage: '已取消', completed_at: nowIso() }, '任务在排队阶段被取消', 'warn');
    refundImageCredits(id);
    lastPolledAt.delete(id);
    return { ok: true, status: 200, message: '任务已取消，算力已退回' };
  }
  if (row.provider === 'demo' && ['processing', 'submitting'].includes(row.status)) {
    patchImage(id, { status: 'canceled', stage: '已取消', completed_at: nowIso() }, '本地演示图片已取消', 'warn');
    refundImageCredits(id);
    lastPolledAt.delete(id);
    return { ok: true, status: 200, message: '图片任务已取消，算力已退回' };
  }
  if (['processing', 'submitting'].includes(row.status)) return { ok: false, status: 409, message: '图片任务已提交，通常无法中途取消；请等待其完成或失败后重试' };
  return { ok: false, status: 409, message: '任务已处于终态，无需取消' };
}

async function tick() {
  if (stopped || ticking) return;
  ticking = true;
  try {
    const queued = all("SELECT * FROM image_generations WHERE status = 'queued' AND provider_task_id IS NULL ORDER BY created_at ASC LIMIT 20");
    for (const row of queued) {
      if (stopped) break;
      if (inFlight.has(row.id)) continue;
      const channel = row.channel_id ? one('SELECT concurrency_limit, provider FROM channels WHERE id = ?', row.channel_id) : null;
      if (!channel) { failImage(row.id, '原 API 渠道已被删除'); continue; }
      const active = one(
        "SELECT COUNT(*) AS n FROM image_generations WHERE channel_id = ? AND (status IN ('submitting','processing') OR (status = 'queued' AND provider_task_id IS NOT NULL))",
        row.channel_id
      )?.n || 0;
      const activeDemo = channel.provider === 'demo'
        ? (one("SELECT COUNT(*) AS n FROM generations WHERE provider = 'demo' AND status IN ('submitting','processing')")?.n || 0)
          + (one("SELECT COUNT(*) AS n FROM image_generations WHERE provider = 'demo' AND status IN ('submitting','processing')")?.n || 0)
        : 0;
      if (!canStartTask({ provider: channel.provider, activeChannel: active, channelLimit: channel.concurrency_limit || 2, activeDemo })) continue;
      runImageTask(row.id);
    }
    const activeRows = all(
      "SELECT * FROM image_generations WHERE (status IN ('submitting','processing') OR (status = 'queued' AND provider_task_id IS NOT NULL)) AND provider_task_id IS NOT NULL ORDER BY updated_at ASC"
    );
    const now = Date.now();
    for (const row of activeRows) {
      if (stopped) break;
      if (inFlight.has(row.id)) continue;
      const lastPoll = lastPolledAt.get(row.id) ?? new Date(row.updated_at).getTime();
      if (now - lastPoll < 2800) continue;
      lastPolledAt.set(row.id, now);
      runImageTask(row.id);
    }
  } catch (error) {
    console.error('[image-worker] tick:', error?.message || error);
  } finally {
    ticking = false;
  }
}

export function kickImageWorker() {
  if (stopped) return;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = setTimeout(() => { kickTimer = null; if (!stopped) void tick(); }, 80);
}

export function startImageWorker() {
  if (timer) return timer;
  stopped = false;
  if (!initialized) run(
    "UPDATE image_generations SET status = 'queued', progress = 0, stage = '服务重启后重新排队', provider_task_id = NULL, updated_at = ? WHERE provider = 'demo' AND status IN ('submitting','processing')",
    nowIso()
  );
  if (!initialized) run(
    "UPDATE image_generations SET status = 'queued', progress = 0, stage = '服务重启后继续提交', updated_at = ? WHERE status = 'submitting' AND provider_task_id IS NULL",
    nowIso()
  );
  initialized = true;
  kickImageWorker();
  timer = setInterval(() => void tick(), 2400);
  return timer;
}

export function stopImageWorker() {
  stopped = true;
  if (timer) clearInterval(timer);
  timer = null;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = null;
}
