import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { all, one, run, tx, mapGeneration, mapChannel } from './db.js';
import { decryptSecret } from './security.js';
import { nowIso, storagePath, ensureDir, jsonParse, toNumber, fileExists } from './util.js';
import {
  submitGeneration,
  pollGeneration,
  downloadRemote,
  downloadFromApi,
  ProviderError
} from './providers.js';
import { renderDemoVideo, cancelRenderer, extractThumb, probeMedia } from './renderer.js';
import { canApplyTaskPatch, canStartTask, isTaskTimedOut, nextTransientFailure, pollStateChanged, transientFailureMessage } from './worker-utils.js';

const inFlight = new Set();
const transientErrors = new Map();
const lastPolledAt = new Map();
let ticking = false;
let timer = null;
let kickTimer = null;
let stopped = false;
let initialized = false;

function genRow(id) {
  const row = one('SELECT * FROM generations WHERE id = ?', id);
  return row ? mapGeneration(row) : null;
}

export function patchGen(id, patch, logLine = null, logLevel = 'info') {
  const current = one('SELECT * FROM generations WHERE id = ?', id);
  if (!current) return null;
  if (!canApplyTaskPatch(current.status, patch.status)) return mapGeneration(current);
  const fields = { ...patch, updated_at: nowIso() };
  if (logLine) {
    const logs = jsonParse(current.logs_json, []);
    logs.push({ at: nowIso(), level: logLevel, message: logLine });
    fields.logs_json = JSON.stringify(logs.slice(-80));
  }
  for (const key of ['references', 'options', 'logs']) {
    if (fields[key] !== undefined) {
      fields[`${key}_json`] = JSON.stringify(fields[key]);
      delete fields[key];
    }
  }
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  const setSql = entries.map(([k]) => `${k} = ?`).join(', ');
  run(`UPDATE generations SET ${setSql} WHERE id = ?`, ...entries.map(([, v]) => v), id);
  return genRow(id);
}

function recomputeShot(shotId) {
  if (!shotId) return;
  const latest = one(
    "SELECT status FROM generations WHERE shot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    shotId
  );
  let status = 'draft';
  if (latest) {
    if (latest.status === 'succeeded') status = 'ready';
    else if (['queued', 'submitting', 'processing'].includes(latest.status)) status = 'generating';
    else if (latest.status === 'failed') status = 'failed';
    else status = 'draft';
  }
  const now = nowIso();
  run('UPDATE shots SET status = ?, updated_at = ? WHERE id = ?', status, now, shotId);
  const shot = one('SELECT episode_id FROM shots WHERE id = ?', shotId);
  const ep = shot ? one('SELECT project_id FROM episodes WHERE id = ?', shot.episode_id) : null;
  if (ep) run('UPDATE projects SET updated_at = ? WHERE id = ?', now, ep.project_id);
}

export function refundGenerationCredits(genId) {
  const gen = one('SELECT * FROM generations WHERE id = ?', genId);
  if (!gen || gen.refunded || !gen.credits_charged) return false;
  tx(() => {
    if (gen.user_id) run('UPDATE users SET credits = credits + ?, updated_at = ? WHERE id = ?', gen.credits_charged, nowIso(), gen.user_id);
    run('UPDATE generations SET refunded = 1, updated_at = ? WHERE id = ?', nowIso(), genId);
  });
  return true;
}

function failGeneration(genId, message, logLine = null, raw = null) {
  const gen = genRow(genId);
  if (!gen) return;
  if (['succeeded', 'canceled'].includes(gen.status)) return;
  const started = gen.startedAt ? new Date(gen.startedAt).getTime() : new Date(gen.createdAt).getTime();
  const friendly = transientFailureMessage(transientErrors.get(genId), message || '生成失败');
  patchGen(
    genId,
    {
      status: 'failed',
      progress: 100,
      stage: '生成失败',
      error_message: friendly.slice(0, 1200),
      completed_at: nowIso(),
      elapsed_ms: Math.max(0, Date.now() - started)
    },
    logLine || `任务失败：${friendly}`,
    'error'
  );
  refundGenerationCredits(genId);
  recomputeShot(gen.shotId);
  transientErrors.delete(genId);
  lastPolledAt.delete(genId);
}

function getChannelWithKey(channelId) {
  const channel = one('SELECT * FROM channels WHERE id = ?', channelId);
  if (!channel) return null;
  return { channel, apiKey: decryptSecret(channel.api_key_enc) };
}

async function finalizeDownloaded(gen, channel, apiKey, result) {
  ensureDir(storagePath('outputs'));
  const relative = `outputs/${gen.id}.mp4`;
  const outputPath = storagePath(relative);
  let res = null;
  try {
    if (result.videoUrl) {
      res = await downloadRemote(result.videoUrl, { channel, apiKey });
    } else {
      res = await downloadFromApi({ channel, apiKey, providerTaskId: gen.providerTaskId });
    }
    if (!res.body) throw new Error('渠道返回的成片内容为空');
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(outputPath));
    const stat = fs.statSync(outputPath);
    if (stat.size < 1024) throw new Error('下载到的成片文件异常（过小）');
    if (isTaskTimedOut(gen.startedAt, channel.timeoutSeconds)) throw new Error('生成任务超过渠道超时时间');
    const current = genRow(gen.id);
    if (!current || current.status === 'canceled') throw Object.assign(new Error('任务已取消'), { code: 'CANCELED' });
  } catch (error) {
    if (fileExists(outputPath)) {
      try { fs.unlinkSync(outputPath); } catch {}
    }
    throw error;
  }

  const thumbRelative = `thumbs/${gen.id}.jpg`;
  await extractThumb(outputPath, storagePath(thumbRelative), 0.3);
  const probe = await probeMedia(outputPath);
  const current = genRow(gen.id);
  if (!current || current.status === 'canceled') {
    try { fs.unlinkSync(outputPath); } catch {}
    try { fs.unlinkSync(storagePath(thumbRelative)); } catch {}
    return;
  }
  if (isTaskTimedOut(gen.startedAt || gen.createdAt, channel.timeoutSeconds)) {
    try { fs.unlinkSync(outputPath); } catch {}
    try { fs.unlinkSync(storagePath(thumbRelative)); } catch {}
    throw new Error('生成任务超过渠道超时时间');
  }
  const started = gen.startedAt ? new Date(gen.startedAt).getTime() : new Date(gen.createdAt).getTime();
  patchGen(
    gen.id,
    {
      status: 'succeeded',
      progress: 100,
      stage: '生成完成',
      video_url: `/media/${relative}`,
      local_video_path: relative,
      thumb_url: `/media/${thumbRelative}`,
      actual_cost: result.actualCost ?? null,
      elapsed_ms: Math.max(0, Date.now() - started),
      completed_at: nowIso(),
      error_message: ''
    },
    `成片已转存到本地（${(fs.statSync(outputPath).size / 1024 / 1024).toFixed(2)} MB，${probe.duration ? probe.duration.toFixed(1) + ' 秒' : '时长未知'}）`
  );
  recomputeShot(gen.shotId);
  transientErrors.delete(gen.id);
  lastPolledAt.delete(gen.id);
}

async function startRealGeneration(gen, channelRow, apiKey) {
  const channel = mapChannel(channelRow, false);
  const models = jsonParse(channelRow.models_json, []);
  const model = models.find((m) => m.key === gen.modelKey) || models.find((m) => m.id === gen.modelId) || {
    key: gen.modelKey,
    id: gen.modelId,
    name: gen.modelName
  };
  if (!gen.providerTaskId) {
    patchGen(gen.id, { status: 'submitting', stage: '正在提交到 API 渠道', progress: 6, started_at: gen.startedAt || nowIso() }, '开始提交任务');
    const payload = {
      mode: gen.mode,
      prompt: gen.prompt,
      negativePrompt: gen.negativePrompt,
      duration: gen.duration,
      resolution: gen.resolution,
      ratio: gen.ratio,
      references: gen.references,
      voice: gen.voice,
      options: { generateAudio: true, ...(gen.options || {}) },
      __generationId: gen.id
    };
    let submitted;
    try {
      submitted = await submitGeneration({ channel, apiKey, model, payload });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failGeneration(gen.id, message, `提交失败：${message}`);
      return;
    }
    const updated = patchGen(
      gen.id,
      {
        status: 'processing',
        provider_task_id: submitted.providerTaskId,
        progress: submitted.status === 'queued' ? 10 : 16,
        stage: submitted.status === 'queued' ? '渠道排队中' : '已提交，等待模型生成',
        started_at: gen.startedAt || nowIso()
      },
      submitted.log || `渠道任务已创建：${submitted.providerTaskId}`
    );
    // 某些渠道提交后直接返回 queued，下一次轮询继续推进
    if (updated) transientErrors.delete(gen.id);
  }
}

async function pollRealGeneration(gen, channelRow, apiKey) {
  const channel = mapChannel(channelRow, false);
  let result;
  try {
    result = await pollGeneration({ channel, apiKey, providerTaskId: gen.providerTaskId });
  } catch (error) {
    if (error instanceof ProviderError && error.retryable) {
      const failure = nextTransientFailure(transientErrors.get(gen.id), error.message);
      const count = failure.count;
      transientErrors.set(gen.id, failure);
      if (count >= 5) {
        failGeneration(gen.id, error.message, `连续 ${count} 次查询失败：${error.message}`);
        transientErrors.delete(gen.id);
      } else if (count === 1 || count === 3) {
        patchGen(gen.id, {}, `查询状态暂时失败（第 ${count}/5 次）：${error.message}`, 'warn');
      }
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    failGeneration(gen.id, message, `查询任务失败：${message}`);
    return;
  }
  const current = genRow(gen.id);
  if (!current || current.status === 'canceled') return;
  transientErrors.delete(gen.id);
  if (result.status === 'succeeded') {
    patchGen(gen.id, { progress: 95, stage: '生成完成，正在转存成片' }, result.log || '渠道返回成功，开始下载成片');
    try {
      await finalizeDownloaded(gen, channel, apiKey, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failGeneration(gen.id, message, `成片转存失败：${message}`);
    }
    return;
  }
  if (result.status === 'failed') {
    failGeneration(gen.id, result.error || '渠道返回生成失败', result.log, result.raw);
    return;
  }
  const progress = Math.max(4, Math.min(94, Math.round(result.progress ?? gen.progress)));
  const stage = result.stage || (result.status === 'queued' ? '渠道排队中' : '模型生成中');
  const next = { status: result.status, progress, stage };
  if (pollStateChanged(gen, next)) patchGen(gen.id, next, progress >= 99 ? result.stage : null);
}

async function startDemoGeneration(gen, channelRow) {
  if (gen.canceledRequested) return;
  const project = gen.projectId ? one('SELECT * FROM projects WHERE id = ?', gen.projectId) : null;
  const shot = gen.shotId ? one('SELECT * FROM shots WHERE id = ?', gen.shotId) : null;
  const ratio = ['自适应', 'adaptive', 'auto'].includes(gen.ratio) ? (project?.aspect_ratio || '9:16') : gen.ratio;
  const tmpDir = storagePath('tmp', `render_${gen.id}`);
  patchGen(gen.id, { status: 'processing', progress: 18, stage: '演示通道正在准备画面', started_at: gen.startedAt || nowIso() }, '本地演示通道开始合成（不调用外部 AI 模型）');
  let lastPct = 18;
  try {
    const outputPath = storagePath('outputs', `${gen.id}.mp4`);
    const info = await renderDemoVideo({
      gen,
      outputPath,
      tmpDir,
      timeoutMs: Math.max(1, Number(channelRow.timeout_seconds) || 600) * 1000,
      options: {
        ratio,
        coverTheme: project?.cover_theme || 'midnight',
        projectTitle: project?.title || '幕光短剧',
        shotTitle: shot?.title || gen.shotTitle || '未命名片段'
      },
      onProgress: (pct, stage) => {
        if (pct - lastPct >= 4 || pct >= 90) {
          lastPct = pct;
          patchGen(gen.id, { status: 'processing', progress: pct, stage });
        }
      }
    });
    const current = genRow(gen.id);
    if (!current || current.status === 'canceled') return;
    if (isTaskTimedOut(gen.startedAt || gen.createdAt, channelRow.timeout_seconds)) throw new Error('演示渲染超过渠道超时时间');
    const started = current.startedAt ? new Date(current.startedAt).getTime() : Date.now();
    patchGen(
      gen.id,
      {
        status: 'succeeded',
        progress: 100,
        stage: '生成完成',
        video_url: `/media/outputs/${gen.id}.mp4`,
        local_video_path: `outputs/${gen.id}.mp4`,
        thumb_url: `/media/thumbs/${gen.id}.jpg`,
        actual_cost: 0,
        elapsed_ms: Math.max(0, Date.now() - started),
        completed_at: nowIso(),
        error_message: ''
      },
      `本地动态样片合成完成（${info.width}×${info.height}，${(info.duration || gen.duration).toFixed(1)} 秒）`
    );
    recomputeShot(gen.shotId);
  } catch (error) {
    if (error?.code === 'CANCELED') {
      const current = genRow(gen.id);
      if (current && current.status !== 'canceled') {
        patchGen(gen.id, { status: 'canceled', stage: '已取消', completed_at: nowIso() }, '任务已取消', 'warn');
        refundGenerationCredits(gen.id);
        recomputeShot(gen.shotId);
      }
    } else {
      try { fs.rmSync(storagePath('outputs', `${gen.id}.mp4`), { force: true }); } catch {}
      try { fs.rmSync(storagePath('thumbs', `${gen.id}.jpg`), { force: true }); } catch {}
      failGeneration(gen.id, error?.message || '本地演示渲染失败');
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

async function runTask(genId) {
  if (inFlight.has(genId)) return;
  inFlight.add(genId);
  try {
    const gen = genRow(genId);
    if (!gen || !['queued', 'submitting', 'processing'].includes(gen.status)) return;
    const channelRow = one('SELECT * FROM channels WHERE id = ?', gen.channelId);
    if (!channelRow) {
      failGeneration(gen.id, '原 API 渠道已被删除，请重新选择渠道后重试');
      return;
    }
    if (isTaskTimedOut(gen.startedAt, channelRow.timeout_seconds)) {
      failGeneration(gen.id, '生成任务超过渠道超时时间');
      return;
    }
    if (channelRow.provider === 'demo') {
      await startDemoGeneration(gen, channelRow);
      return;
    }
    const apiKey = decryptSecret(channelRow.api_key_enc);
    if (!apiKey) {
      failGeneration(gen.id, '该 API 渠道尚未配置 API Key，请前往管理后台完善渠道配置');
      return;
    }
    if (isTaskTimedOut(gen.startedAt, channelRow.timeout_seconds)) {
      failGeneration(gen.id, '生成任务超过渠道超时时间');
      return;
    }
    if (!gen.providerTaskId) {
      await startRealGeneration(gen, channelRow, apiKey);
      return;
    }
    await pollRealGeneration(gen, channelRow, apiKey);
  } catch (error) {
    console.error('[worker] task crashed:', error?.message || error);
    failGeneration(genId, error?.message || '任务执行出现未知错误');
  } finally {
    inFlight.delete(genId);
  }
}

export function cancelGeneration(genId, user) {
  const row = one('SELECT * FROM generations WHERE id = ?', genId);
  if (!row) return { ok: false, status: 404, message: '任务不存在' };
  const gen = mapGeneration(row);
  if (user.role !== 'admin' && gen.userId !== user.id) return { ok: false, status: 403, message: '无权取消该任务' };
  if (gen.status === 'queued') {
    patchGen(genId, { status: 'canceled', stage: '已取消', completed_at: nowIso() }, '任务在排队阶段被取消', 'warn');
    refundGenerationCredits(genId);
    recomputeShot(gen.shotId);
    return { ok: true, status: 200, message: '任务已取消，算力已退回' };
  }
  if (gen.provider === 'demo' && ['processing', 'submitting'].includes(gen.status)) {
    const killed = cancelRenderer(genId);
    patchGen(genId, { status: 'canceled', stage: '已取消', completed_at: nowIso() }, '本地演示渲染已取消', 'warn');
    refundGenerationCredits(genId);
    recomputeShot(gen.shotId);
    return { ok: true, status: 200, message: killed ? '渲染已停止，算力已退回' : '任务已取消，算力已退回' };
  }
  if (['processing', 'submitting'].includes(gen.status)) {
    return { ok: false, status: 409, message: '外部渠道任务已提交，通常无法中途取消；请等待其完成或失败后重试' };
  }
  return { ok: false, status: 409, message: '任务已处于终态，无需取消' };
}

async function tick() {
  if (stopped || ticking) return;
  ticking = true;
  try {
    const queued = all("SELECT * FROM generations WHERE status = 'queued' AND provider_task_id IS NULL ORDER BY created_at ASC LIMIT 20");
    for (const row of queued) {
      if (stopped) break;
      if (inFlight.has(row.id)) continue;
      const channel = row.channel_id ? one('SELECT concurrency_limit, provider FROM channels WHERE id = ?', row.channel_id) : null;
      if (!channel) {
        failGeneration(row.id, '原 API 渠道已被删除');
        continue;
      }
      const active = one(
        "SELECT COUNT(*) AS n FROM generations WHERE channel_id = ? AND (status IN ('submitting','processing') OR (status = 'queued' AND provider_task_id IS NOT NULL))",
        row.channel_id
      )?.n || 0;
      const activeDemo = channel.provider === 'demo'
        ? (one("SELECT COUNT(*) AS n FROM generations WHERE provider = 'demo' AND status IN ('submitting','processing')")?.n || 0)
          + (one("SELECT COUNT(*) AS n FROM image_generations WHERE provider = 'demo' AND status IN ('submitting','processing')")?.n || 0)
        : 0;
      if (!canStartTask({ provider: channel.provider, activeChannel: active, channelLimit: channel.concurrency_limit, activeDemo })) continue;
      runTask(row.id);
    }
    const activeRows = all(
      "SELECT * FROM generations WHERE status IN ('submitting','processing') OR (status = 'queued' AND provider_task_id IS NOT NULL) ORDER BY updated_at ASC"
    );
    const now = Date.now();
    for (const row of activeRows) {
      if (stopped) break;
      if (inFlight.has(row.id) || !row.provider_task_id) continue;
      const lastPoll = lastPolledAt.get(row.id) ?? new Date(row.updated_at).getTime();
      if (now - lastPoll < 2800) continue;
      lastPolledAt.set(row.id, now);
      runTask(row.id);
    }
  } catch (error) {
    console.error('[worker] tick error:', error?.message || error);
  } finally {
    ticking = false;
  }
}

export function kickWorker() {
  if (stopped) return;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = setTimeout(() => { kickTimer = null; if (!stopped) void tick(); }, 60);
}

export function startWorker() {
  if (timer) return timer;
  stopped = false;
  // 启动恢复：演示任务若在重启时中断，重新排队；外部任务保留 task id 后继续轮询
  if (!initialized) run(
    "UPDATE generations SET status = 'queued', progress = 0, stage = '服务重启后重新排队', provider_task_id = NULL, started_at = NULL, updated_at = ? WHERE provider = 'demo' AND status IN ('submitting','processing')",
    nowIso()
  );
  if (!initialized) run(
    "UPDATE generations SET status = 'queued', progress = 0, stage = '服务重启后继续提交', started_at = NULL, updated_at = ? WHERE status = 'submitting' AND provider_task_id IS NULL",
    nowIso()
  );
  initialized = true;
  kickWorker();
  if (timer) clearInterval(timer);
  timer = setInterval(() => void tick(), 2400);
  return timer;
}

export function stopWorker() {
  stopped = true;
  if (timer) clearInterval(timer);
  timer = null;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = null;
}
