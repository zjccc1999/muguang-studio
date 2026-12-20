import { all, one, run, mapLlmChannel, mapScriptRun } from './db.js';
import { decryptSecret } from './security.js';
import { nowIso, jsonParse } from './util.js';
import { callLlm } from './llm.js';
import { buildSkillPrompt, getSkill } from './skills.js';

const inFlight = new Set();
const controllers = new Map();
let ticking = false;
let timer = null;
let kickTimer = null;
let stopped = false;
let initialized = false;

export function runRow(id) {
  const row = one('SELECT * FROM script_runs WHERE id = ?', id);
  return row ? mapScriptRun(row) : null;
}

export function fullRunRow(id) {
  const row = one(
    `SELECT r.*, u.name AS user_name, l.name AS llm_channel_name
     FROM script_runs r LEFT JOIN users u ON u.id = r.user_id LEFT JOIN llm_channels l ON l.id = r.llm_channel_id
     WHERE r.id = ?`,
    id
  );
  return row ? mapScriptRun(row) : null;
}

function patchRun(id, patch, logLine = null, level = 'info') {
  const current = one('SELECT * FROM script_runs WHERE id = ?', id);
  if (!current) return null;
  if (current.status === 'canceled' && patch.status !== 'canceled') return runRow(id);
  const fields = { ...patch, updated_at: nowIso() };
  if (logLine) {
    const logs = jsonParse(current.logs_json, []);
    logs.push({ at: nowIso(), level, message: logLine });
    fields.logs_json = JSON.stringify(logs.slice(-60));
  }
  if (current.status === 'canceled' && fields.status !== 'canceled') return runRow(id);
  if (fields.logs !== undefined) { fields.logs_json = JSON.stringify(fields.logs); delete fields.logs; }
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  run(`UPDATE script_runs SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`, ...entries.map(([, v]) => v), id);
  return runRow(id);
}

function failRun(id, message, logLine = null) {
  const current = runRow(id);
  if (!current || current.status === 'canceled') return;
  const started = current.startedAt ? new Date(current.startedAt).getTime() : new Date(current.createdAt).getTime();
  patchRun(id, {
    status: 'failed', stage: '生成失败', error_message: String(message || '大语言模型调用失败').slice(0, 2000),
    completed_at: nowIso(), elapsed_ms: Math.max(0, Date.now() - started)
  }, logLine || `任务失败：${String(message || '').slice(0, 500)}`, 'error');
}

function stripOuterFence(text) {
  const trimmed = String(text || '').trim();
  if (trimmed.startsWith('```') && trimmed.endsWith('```')) {
    const firstNl = trimmed.indexOf('\n');
    if (firstNl > 0) return trimmed.slice(firstNl + 1, -3).trim();
  }
  return trimmed;
}

async function runTask(id) {
  if (stopped) return;
  if (inFlight.has(id)) return;
  inFlight.add(id);
  const controller = new AbortController();
  controllers.set(id, controller);
  try {
    const current = runRow(id);
    if (!current || current.status !== 'queued') return;
    const projectRow = one('SELECT * FROM projects WHERE id = ?', current.projectId);
    if (!projectRow) { failRun(id, '所属短剧项目已不存在'); return; }
    let channelRow = current.llmChannelId ? one('SELECT * FROM llm_channels WHERE id = ?', current.llmChannelId) : null;
    if (!channelRow) channelRow = one('SELECT * FROM llm_channels WHERE enabled = 1 ORDER BY is_default DESC, id ASC LIMIT 1');
    if (!channelRow || !channelRow.enabled) { failRun(id, '没有可用的大语言 API 渠道，请联系管理员在后台配置并启用'); return; }
    const channel = mapLlmChannel(channelRow, false);
    const apiKey = decryptSecret(channelRow.api_key_enc);
    if (!apiKey) { failRun(id, '大语言渠道尚未配置 API Key，请联系管理员'); return; }
    const model = current.llmModel || channel.defaultModel || channel.models?.[0]?.id || '';
    if (!model) { failRun(id, '大语言渠道没有配置模型 ID，请联系管理员'); return; }
    const skill = getSkill(current.skillKey);
    if (!skill) { failRun(id, '未知技能'); return; }
    const started = nowIso();
    patchRun(id, {
      status: 'processing', stage: '正在加载技能规范与剧本', started_at: started, llm_channel_id: channelRow.id, llm_model: model, error_message: ''
    }, `开始执行「${skill.name}」，模型 ${model}`);
    const { system, user } = buildSkillPrompt({
      skillKey: current.skillKey, project: projectRow, script: current.scriptSnapshot || projectRow.script_text || '',
      instruction: current.instruction, options: current.options || {}
    });
    patchRun(id, { stage: '大语言模型正在生成提示词' }, `已组装技能规范（${system.length.toLocaleString()} 字符）与剧本，等待模型返回`);
    let result;
    try {
      result = await callLlm({
        channel, apiKey, model, system, user,
        maxTokens: channel.maxTokens, temperature: channel.temperature,
        timeoutMs: channel.timeoutSeconds * 1000, signal: controller.signal
      });
    } catch (error) {
      if (error?.canceled || controller.signal.aborted) {
        const cur = runRow(id);
        if (cur && cur.status !== 'canceled') patchRun(id, { status: 'canceled', stage: '已取消', completed_at: nowIso() }, '任务已取消', 'warn');
      } else {
        failRun(id, error?.message || '模型调用失败', `模型调用失败：${error?.message || error}`);
      }
      return;
    }
    const cur = runRow(id);
    if (!cur || cur.status === 'canceled') return;
    const output = stripOuterFence(result.text || '');
    if (!output || output.length < 8) { failRun(id, '模型返回了空内容，请检查模型 ID 或稍后重试', '模型返回内容为空'); return; }
    const finish = String(result.finishReason || '');
    const truncated = /length|max_output|max_tokens|incomplete/i.test(finish);
    const elapsed = Math.max(0, Date.now() - new Date(started).getTime());
    patchRun(id, {
      status: 'succeeded', stage: truncated ? '已生成（达到输出长度上限）' : '生成完成', output,
      finish_reason: finish || 'stop', prompt_tokens: result.promptTokens ?? null, completion_tokens: result.completionTokens ?? null,
      elapsed_ms: elapsed, completed_at: nowIso(), error_message: ''
    }, `生成完成：输出 ${output.length.toLocaleString()} 字符${result.completionTokens ? `，输出 ${result.completionTokens} tokens` : ''}${truncated ? '（输出达到长度上限，可能未完全写完）' : ''}`, truncated ? 'warn' : 'info');
  } catch (error) {
    failRun(id, error?.message || '技能任务执行出现未知错误');
  } finally {
    inFlight.delete(id);
    controllers.delete(id);
  }
}

async function tick() {
  if (stopped || ticking) return;
  ticking = true;
  try {
    const queued = all("SELECT id FROM script_runs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 10");
    for (const row of queued) {
      if (stopped) break;
      if (inFlight.size >= 2) break;
      if (inFlight.has(row.id)) continue;
      runTask(row.id);
    }
  } catch (error) {
    console.error('[llm-worker] tick:', error?.message || error);
  } finally {
    ticking = false;
  }
}

export function cancelLlmRun(id, user) {
  const row = one('SELECT * FROM script_runs WHERE id = ?', id);
  if (!row) return { ok: false, status: 404, message: '任务不存在' };
  if (user.role !== 'admin' && row.user_id !== user.id) return { ok: false, status: 403, message: '无权取消该任务' };
  if (!['queued', 'processing'].includes(row.status)) return { ok: false, status: 409, message: '任务已结束，无需取消' };
  if (row.status === 'queued') {
    patchRun(id, { status: 'canceled', stage: '已取消', completed_at: nowIso() }, '任务已取消', 'warn');
    return { ok: true, status: 200, message: '任务已取消' };
  }
  controllers.get(id)?.abort();
  patchRun(id, { status: 'canceled', stage: '已取消', completed_at: nowIso() }, '用户取消了生成任务', 'warn');
  return { ok: true, status: 200, message: '已停止生成任务' };
}

export function kickLlmWorker() {
  if (stopped) return;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = setTimeout(() => { kickTimer = null; if (!stopped) void tick(); }, 80);
}

export function startLlmWorker() {
  if (timer) return timer;
  stopped = false;
  if (!initialized) run("UPDATE script_runs SET status = 'failed', stage = '任务中断', error_message = '本地服务重启导致任务中断，请点击重试', completed_at = ?, updated_at = ? WHERE status = 'processing'", nowIso(), nowIso());
  initialized = true;
  kickLlmWorker();
  timer = setInterval(() => void tick(), 1500);
  return timer;
}

export function stopLlmWorker() {
  stopped = true;
  if (timer) clearInterval(timer);
  timer = null;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = null;
}
