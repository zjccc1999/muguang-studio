// JavaScript, retention.js, Node.js 24+, local SQLite and generated storage.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldEventLoop } from 'node:timers/promises';

export const RETENTION_DAYS = Object.freeze([7, 15, 30, 90, 365, 0]);
export const RETENTION_DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_DEFAULT_DAYS = 30;
export const RETENTION_GRACE_MS = RETENTION_DAY_MS;

const TABLES = Object.freeze(['generations', 'image_generations', 'script_runs']);
const TERMINAL_SQL = "status IN ('succeeded', 'failed', 'canceled')";
const controllers = new WeakMap();
const schemas = new WeakSet();
const userSchemas = new WeakSet();
const batchLocks = new WeakSet();
const OUTPUT_SQL = Object.freeze({
  generations: "(COALESCE(video_url, '') != '' OR COALESCE(local_video_path, '') != '' OR COALESCE(remote_video_url, '') != '' OR COALESCE(thumb_url, '') != '')",
  image_generations: "(COALESCE(image_url, '') != '' OR COALESCE(local_image_path, '') != '' OR COALESCE(remote_image_url, '') != '' OR COALESCE(thumb_url, '') != '')",
  script_runs: "COALESCE(output, '') != ''"
});

function readSetting(db, key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
}

function writeSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

function asDays(value, fallback = RETENTION_DEFAULT_DAYS) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^(0|7|15|30|90|365)$/.test(value.trim()) ? Number(value) : NaN;
  return RETENTION_DAYS.includes(number) ? number : fallback;
}

function requireDays(value, field) {
  const days = asDays(value, null);
  if (days === null) throw Object.assign(new Error(`${field}只支持 7、15、30、90、365 天或永久（0）`), { status: 400 });
  return days;
}

function timestamp(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function instant(value = Date.now()) {
  const ms = timestamp(value);
  if (ms === null) throw new TypeError('Invalid retention clock');
  return { ms, iso: new Date(ms).toISOString() };
}

function boundedLimit(value, fallback = 100) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 500) : fallback;
}

export function readRetentionSettings(settings = {}, env = process.env) {
  return {
    generatedRetentionDays: asDays(settings.generated_retention_days, asDays(env.OUTPUT_RETENTION_DAYS)),
    logRetentionDays: asDays(settings.log_retention_days, asDays(env.LOG_RETENTION_DAYS))
  };
}

export function ensureRetentionSchema(db) {
  ensureUserActivitySchema(db);
  const activityColumns = db.prepare('PRAGMA table_info(activity_logs)').all();
  if (activityColumns.some((column) => column.name === 'user_id')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_activity_retention_user_created ON activity_logs(user_id, created_at, id)');
  }
  if (schemas.has(db)) return;
  for (const table of TABLES) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some((column) => column.name === 'expired_at')) db.exec(`ALTER TABLE ${table} ADD COLUMN expired_at TEXT`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_retention ON ${table}(expired_at, COALESCE(completed_at, updated_at, created_at), id) WHERE ${TERMINAL_SQL}`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_retention_logs ON ${table}(created_at, id) WHERE ${TERMINAL_SQL} AND logs_json != '[]'`);
  }
  schemas.add(db);
}

function ensureUserActivitySchema(db) {
  if (userSchemas.has(db)) return true;
  const columns = db.prepare('PRAGMA table_info(users)').all();
  if (!columns.length) return false;
  if (!columns.some((column) => column.name === 'activity_retention_days')) db.exec('ALTER TABLE users ADD COLUMN activity_retention_days INTEGER DEFAULT NULL');
  if (!columns.some((column) => column.name === 'activity_retention_not_before')) db.exec('ALTER TABLE users ADD COLUMN activity_retention_not_before TEXT');
  userSchemas.add(db);
  return true;
}

function settingSnapshot(db) {
  return Object.fromEntries(db.prepare("SELECT key, value FROM settings WHERE key IN ('generated_retention_days', 'log_retention_days', 'retention_outputs_not_before', 'retention_logs_not_before', 'retention_initialized_at')").all().map(({ key, value }) => [key, value]));
}

export function initializeRetention(db, { now = Date.now(), env = process.env } = {}) {
  ensureRetentionSchema(db);
  const clock = instant(now);
  const settings = settingSnapshot(db);
  const policy = readRetentionSettings(settings, env);
  if (!settings.retention_initialized_at) {
    const grace = new Date(clock.ms + RETENTION_GRACE_MS).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      writeSetting(db, 'generated_retention_days', policy.generatedRetentionDays);
      writeSetting(db, 'log_retention_days', policy.logRetentionDays);
      writeSetting(db, 'retention_initialized_at', clock.iso);
      writeSetting(db, 'retention_outputs_not_before', grace);
      writeSetting(db, 'retention_logs_not_before', grace);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return getRetentionState(db, { env });
}

export function getRetentionState(db, { env = process.env } = {}) {
  const settings = settingSnapshot(db);
  return {
    ...readRetentionSettings(settings, env),
    outputsNotBefore: settings.retention_outputs_not_before || null,
    logsNotBefore: settings.retention_logs_not_before || null,
    initializedAt: settings.retention_initialized_at || null,
    lastRunAt: readSetting(db, 'retention_last_run_at') || null,
    autoCleanupEnabled: !['0', 'false', 'off'].includes(String(env.RETENTION_ENABLED ?? '1').trim().toLowerCase()) && !['1', 'true', 'on'].includes(String(env.RETENTION_DISABLED ?? '0').trim().toLowerCase()),
    intervalHours: 24,
    graceHours: 24
  };
}

export function validateRetentionInput(input = {}) {
  const updates = {};
  for (const field of ['generatedRetentionDays', 'logRetentionDays']) {
    if (Object.hasOwn(input, field)) updates[field] = requireDays(input[field], field === 'generatedRetentionDays' ? '生成产物保存期限' : '日志保存期限');
  }
  return updates;
}

export function updateRetentionSettings(db, input = {}, { now = Date.now(), env = process.env } = {}) {
  const updates = validateRetentionInput(input);
  const before = initializeRetention(db, { now, env });
  const clock = instant(now);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [field, days] of Object.entries(updates)) {
      const outputs = field === 'generatedRetentionDays';
      writeSetting(db, outputs ? 'generated_retention_days' : 'log_retention_days', days);
      if (days !== 0 && (before[field] === 0 || days < before[field])) {
        const key = outputs ? 'retention_outputs_not_before' : 'retention_logs_not_before';
        const next = Math.max(timestamp(readSetting(db, key)) || 0, clock.ms + RETENTION_GRACE_MS);
        writeSetting(db, key, new Date(next).toISOString());
      }
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return getRetentionState(db, { env });
}

export function readUserActivityRetention(db, userId, { env = process.env } = {}) {
  const row = ensureUserActivitySchema(db) ? db.prepare('SELECT activity_retention_days, activity_retention_not_before FROM users WHERE id = ?').get(userId) : null;
  if (!row) throw Object.assign(new Error('用户不存在'), { status: 404 });
  const activityRetentionDays = asDays(row.activity_retention_days, null);
  const globalLogRetentionDays = readRetentionSettings(settingSnapshot(db), env).logRetentionDays;
  return {
    activityRetentionDays,
    effectiveActivityRetentionDays: activityRetentionDays ?? globalLogRetentionDays,
    activityRetentionNotBefore: row.activity_retention_not_before || null,
    inheritsGlobal: activityRetentionDays === null,
    globalLogRetentionDays
  };
}

export function updateUserActivityRetention(db, userId, value, { now = Date.now(), env = process.env } = {}) {
  const days = value === null ? null : requireDays(value, '用户操作记录保存期限');
  const before = readUserActivityRetention(db, userId, { env });
  initializeRetention(db, { now, env });
  const clock = instant(now);
  const effectiveDays = days ?? before.globalLogRetentionDays;
  let notBefore = before.activityRetentionNotBefore;
  if (effectiveDays !== 0 && (before.effectiveActivityRetentionDays === 0 || effectiveDays < before.effectiveActivityRetentionDays)) {
    notBefore = new Date(Math.max(timestamp(notBefore) || 0, clock.ms + RETENTION_GRACE_MS)).toISOString();
  } else if (effectiveDays === 0 || effectiveDays > before.effectiveActivityRetentionDays) notBefore = null;
  db.prepare('UPDATE users SET activity_retention_days = ?, activity_retention_not_before = ? WHERE id = ?').run(days, notBefore, userId);
  return readUserActivityRetention(db, userId, { env });
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function pathKey(target) {
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

// Reject traversal before path.resolve and permit only files in generated output roots.
export function resolveRetentionPath(storageDir, value, allowedRoots = ['outputs', 'thumbs']) {
  if (!value || typeof value !== 'string' || /[\0\\]/.test(value)) return null;
  let relative = value;
  if (relative.startsWith('/media/')) {
    try { relative = decodeURIComponent(relative.slice(7).split(/[?#]/, 1)[0]); } catch { return null; }
  }
  if (!relative || /[\0\\:%?#]/.test(relative) || path.isAbsolute(relative)) return null;
  const segments = relative.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part))) return null;
  if (!allowedRoots.includes(segments[0]) || segments.length < 2) return null;
  const root = path.resolve(storageDir);
  const target = path.resolve(root, ...segments);
  return inside(root, target) ? target : null;
}

async function safeDelete(storageDir, candidate, protectedFiles, io) {
  const root = path.resolve(storageDir);
  const relative = path.relative(root, candidate);
  if (!inside(root, candidate) || protectedFiles.has(pathKey(candidate))) return { blocked: true, reason: 'protected-path' };
  let cursor = root;
  const parts = relative.split(path.sep);
  try {
    const rootStat = await io.lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { blocked: true, reason: 'storage-symlink' };
    for (let index = 0; index < parts.length; index += 1) {
      cursor = path.join(cursor, parts[index]);
      const stat = await io.lstat(cursor);
      if (stat.isSymbolicLink()) return { blocked: true, reason: 'symlink' };
      if (index < parts.length - 1 && !stat.isDirectory()) return { blocked: true, reason: 'not-directory' };
      if (index === parts.length - 1 && !stat.isFile()) return { blocked: true, reason: 'not-file' };
    }
    const realRoot = await io.realpath(root);
    const realFile = await io.realpath(candidate);
    if (!inside(realRoot, realFile)) return { blocked: true, reason: 'realpath-escape' };
    if (protectedFiles.has(pathKey(realFile))) return { blocked: true, reason: 'protected-path' };
    await io.unlink(candidate);
    return { deleted: true };
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true };
    return { error: error?.code || error?.message || 'file-error' };
  }
}

async function protectedPaths(db, storageDir) {
  const protectedFiles = new Set();
  const activeFiles = new Set();
  const addPath = async (target, value) => {
    const resolved = resolveRetentionPath(storageDir, value);
    if (!resolved) return;
    target.add(pathKey(resolved));
    try { target.add(pathKey(await fs.realpath(resolved))); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  };
  let scanned = 0;
  for (const row of db.prepare('SELECT file_path, thumb_path FROM assets').iterate()) {
    for (const value of [row.file_path, row.thumb_path]) await addPath(protectedFiles, value);
    scanned += 1;
    if (scanned % 100 === 0) await yieldEventLoop();
  }
  for (const row of db.prepare("SELECT cover_asset FROM projects WHERE cover_asset != ''").iterate()) {
    await addPath(protectedFiles, row.cover_asset);
  }
  for (const table of TABLES.slice(0, 2)) {
    for (const row of db.prepare(`SELECT * FROM ${table} WHERE status IN ('queued', 'submitting', 'processing')`).iterate()) {
      for (const file of candidates(storageDir, table, row).paths) activeFiles.add(pathKey(file));
      if (row.references_json) {
        let references;
        try { references = JSON.parse(row.references_json); } catch { references = []; }
        if (Array.isArray(references)) for (const reference of references) await addPath(activeFiles, typeof reference === 'string' ? reference : reference?.url || reference?.path || reference?.filePath);
      }
      scanned += 1;
      if (scanned % 100 === 0) await yieldEventLoop();
    }
  }
  return { protectedFiles, activeFiles };
}

function candidates(storageDir, table, row) {
  const outputValues = table === 'generations' ? [row.local_video_path, row.video_url] : [row.local_image_path, row.image_url];
  const paths = new Set();
  const invalid = [];
  for (const value of outputValues.filter(Boolean)) {
    const resolved = resolveRetentionPath(storageDir, value, ['outputs']);
    if (resolved) paths.add(resolved);
    else if (!/^https?:\/\//i.test(value)) invalid.push(value);
  }
  if (row.thumb_url) {
    const resolved = resolveRetentionPath(storageDir, row.thumb_url);
    if (resolved) paths.add(resolved);
    else if (!/^https?:\/\//i.test(row.thumb_url)) invalid.push(row.thumb_url);
  }
  return { paths: [...paths], invalid };
}

function policyAllows(context, outputs) {
  if (context.shouldStop()) return false;
  const policy = getRetentionState(context.db, { env: context.env });
  const days = outputs ? policy.generatedRetentionDays : policy.logRetentionDays;
  const notBefore = timestamp(outputs ? policy.outputsNotBefore : policy.logsNotBefore) ?? Infinity;
  return days !== 0 && context.clock.ms >= notBefore && days === (outputs ? context.policy.generatedRetentionDays : context.policy.logRetentionDays);
}

async function expireTable(context, table, cutoff, limit, summary) {
  const { db, storageDir, clock, io } = context;
  const rows = db.prepare(`SELECT * FROM ${table} WHERE expired_at IS NULL AND ${TERMINAL_SQL} AND ${OUTPUT_SQL[table]} AND COALESCE(completed_at, updated_at, created_at) < ? ORDER BY COALESCE(completed_at, updated_at, created_at), id LIMIT ?`).all(cutoff, limit);
  summary.scanned += rows.length;
  for (const row of rows) {
    if (!policyAllows(context, true)) break;
    // Workers only mutate active tasks, but recheck after every asynchronous file operation.
    const current = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND expired_at IS NULL AND ${TERMINAL_SQL}`).get(row.id);
    if (!current) continue;
    let failed = false;
    if (table !== 'script_runs') {
      const files = candidates(storageDir, table, current);
      summary.invalidPaths += files.invalid.length;
      if (files.paths.some((file) => context.activeFiles.has(pathKey(file)))) { summary.activeReferences += 1; continue; }
      for (const file of files.paths) {
        // Finish an already started task before honoring shutdown or a changed policy.
        const latest = db.prepare(`SELECT id FROM ${table} WHERE id = ? AND expired_at IS NULL AND ${TERMINAL_SQL}`).get(row.id);
        if (!latest) { failed = true; break; }
        const result = await safeDelete(storageDir, file, context.protectedFiles, io);
        if (result.deleted) summary.filesDeleted += 1;
        if (result.missing) summary.filesMissing += 1;
        if (result.blocked) summary.protectedFiles += 1;
        if (result.error) { summary.fileErrors += 1; failed = true; }
      }
    }
    if (!failed) {
      const clear = table === 'generations'
        ? 'video_url = NULL, local_video_path = NULL, remote_video_url = NULL, thumb_url = NULL'
        : table === 'image_generations'
          ? 'image_url = NULL, local_image_path = NULL, remote_image_url = NULL, thumb_url = NULL'
          : "output = ''";
      const result = db.prepare(`UPDATE ${table} SET ${clear}, expired_at = ?, stage = '产物已过期' WHERE id = ? AND expired_at IS NULL AND ${TERMINAL_SQL}`).run(clock.iso, row.id);
      summary.expired += Number(result.changes);
    }
    await yieldEventLoop();
  }
}

export function pruneTaskLogs(raw, cutoff, fallbackTime) {
  let logs;
  try { logs = JSON.parse(raw); } catch { return { json: '[]', removed: 1 }; }
  if (!Array.isArray(logs)) return { json: '[]', removed: 1 };
  const cutoffMs = timestamp(cutoff);
  const fallbackMs = timestamp(fallbackTime);
  const kept = logs.filter((log) => {
    const at = timestamp(log?.at ?? log?.createdAt ?? log?.timestamp);
    return (at ?? fallbackMs ?? Infinity) >= cutoffMs;
  });
  return { json: JSON.stringify(kept), removed: logs.length - kept.length };
}

async function pruneLogs(context, cutoff, limit, summary) {
  const { db } = context;
  if (!policyAllows(context, false)) return;
  for (const table of TABLES) {
    if (!policyAllows(context, false)) break;
    // json_each locates old entries without rescanning already trimmed histories every day.
    const rows = db.prepare(`SELECT id, logs_json, COALESCE(completed_at, updated_at, created_at) AS fallback_time FROM ${table}
      WHERE ${TERMINAL_SQL} AND logs_json != '[]' AND (
        (CASE WHEN json_valid(logs_json) THEN json_type(logs_json) != 'array' ELSE 1 END AND julianday(COALESCE(completed_at, updated_at, created_at)) < julianday(?)) OR EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_valid(logs_json) THEN logs_json ELSE '[]' END) AS entry
          WHERE COALESCE(CASE WHEN entry.type = 'object' AND typeof(COALESCE(json_extract(entry.value, '$.at'), json_extract(entry.value, '$.createdAt'), json_extract(entry.value, '$.timestamp'))) IN ('integer', 'real')
            THEN julianday(COALESCE(json_extract(entry.value, '$.at'), json_extract(entry.value, '$.createdAt'), json_extract(entry.value, '$.timestamp')) / 86400000.0 + 2440587.5)
            ELSE julianday(CASE WHEN entry.type = 'object' THEN COALESCE(json_extract(entry.value, '$.at'), json_extract(entry.value, '$.createdAt'), json_extract(entry.value, '$.timestamp')) END) END,
            julianday(COALESCE(completed_at, updated_at, created_at))) < julianday(?)
        )
      ) ORDER BY COALESCE(completed_at, updated_at, created_at), id LIMIT ?`).all(cutoff, cutoff, limit);
    for (const row of rows) {
      if (!policyAllows(context, false)) break;
      const pruned = pruneTaskLogs(row.logs_json, cutoff, row.fallback_time);
      if (pruned.json !== row.logs_json) {
        const changed = db.prepare(`UPDATE ${table} SET logs_json = ? WHERE id = ? AND logs_json = ? AND ${TERMINAL_SQL}`).run(pruned.json, row.id, row.logs_json);
        if (Number(changed.changes)) { summary.tasksPruned += 1; summary.entriesRemoved += pruned.removed; }
      }
      await yieldEventLoop();
    }
  }
}

function pruneActivityLogs(context, limit, summary) {
  if (context.shouldStop()) return;
  const { db, clock, env } = context;
  const state = getRetentionState(db, { env });
  const hasUsers = ensureUserActivitySchema(db);
  const hasUserId = db.prepare('PRAGMA table_info(activity_logs)').all().some((column) => column.name === 'user_id');
  if (!hasUsers || !hasUserId) {
    if (!state.logRetentionDays || clock.ms < (timestamp(state.logsNotBefore) ?? Infinity)) return;
    const cutoff = new Date(clock.ms - state.logRetentionDays * RETENTION_DAY_MS).toISOString();
    summary.activityDeleted = Number(db.prepare('DELETE FROM activity_logs WHERE id IN (SELECT id FROM activity_logs WHERE created_at < ? ORDER BY created_at, id LIMIT ?)').run(cutoff, limit).changes);
    return;
  }
  const activityRows = db.prepare(`SELECT a.id FROM activity_logs AS a LEFT JOIN users AS u ON u.id = a.user_id
    WHERE COALESCE(CASE WHEN u.activity_retention_days IN (0, 7, 15, 30, 90, 365) THEN u.activity_retention_days END, ?) IN (7, 15, 30, 90, 365)
      AND julianday(a.created_at) < julianday(?) - COALESCE(CASE WHEN u.activity_retention_days IN (0, 7, 15, 30, 90, 365) THEN u.activity_retention_days END, ?)
      AND (
        (
          u.activity_retention_days IS NULL
          AND (? IS NULL OR julianday(?) >= julianday(?))
        )
        OR (
          u.activity_retention_days IN (7, 15, 30, 90, 365)
          AND (u.activity_retention_not_before IS NULL OR julianday(?) >= julianday(u.activity_retention_not_before))
        )
      )
    ORDER BY a.created_at, a.id LIMIT ?`).all(
      state.logRetentionDays, clock.iso, state.logRetentionDays,
      state.logsNotBefore, clock.iso, state.logsNotBefore, clock.iso, limit
    );
  let deleted = 0;
  for (const row of activityRows) {
    deleted += Number(db.prepare('DELETE FROM activity_logs WHERE id = ?').run(row.id).changes);
  }
  summary.activityDeleted = deleted;
}

export async function runRetentionBatch({ db, storageDir, now = Date.now(), env = process.env, limit = 100, io = fs, shouldStop = () => false } = {}) {
  if (!db || !storageDir) throw new TypeError('Retention requires an injected database and storageDir');
  if (batchLocks.has(db)) return { skipped: 'already-running' };
  batchLocks.add(db);
  try {
    const clock = instant(now);
    const state = initializeRetention(db, { now: clock.ms, env });
    const batchLimit = boundedLimit(limit);
    const summary = { at: clock.iso, outputs: { scanned: 0, expired: 0, filesDeleted: 0, filesMissing: 0, protectedFiles: 0, activeReferences: 0, invalidPaths: 0, fileErrors: 0 }, logs: { activityDeleted: 0, tasksPruned: 0, entriesRemoved: 0 } };
    const context = { db, storageDir, clock, io, env, policy: state, shouldStop, protectedFiles: new Set(), activeFiles: new Set() };
    if (state.generatedRetentionDays && clock.ms >= (timestamp(state.outputsNotBefore) ?? Infinity)) {
      Object.assign(context, await protectedPaths(db, storageDir));
      const cutoff = new Date(clock.ms - state.generatedRetentionDays * RETENTION_DAY_MS).toISOString();
      for (const table of TABLES) {
        if (shouldStop()) break;
        await expireTable(context, table, cutoff, batchLimit, summary.outputs);
      }
    }
    pruneActivityLogs(context, batchLimit, summary.logs);
    if (!shouldStop() && state.logRetentionDays && clock.ms >= (timestamp(state.logsNotBefore) ?? Infinity)) {
      const cutoff = new Date(clock.ms - state.logRetentionDays * RETENTION_DAY_MS).toISOString();
      await pruneLogs(context, cutoff, batchLimit, summary.logs);
    }
    if (!shouldStop()) writeSetting(db, 'retention_last_run_at', clock.iso);
    return summary;
  } finally { batchLocks.delete(db); }
}

export function startRetention({ db, storageDir, env = process.env, startupDelayMs = 60_000, intervalMs = RETENTION_DAY_MS, limit = 100, logger = console, timers = globalThis, now = Date.now } = {}) {
  if (!db || !storageDir) throw new TypeError('Retention requires an injected database and storageDir');
  if (controllers.has(db)) return controllers.get(db);
  const state = initializeRetention(db, { now: now(), env });
  let stopped = false;
  let timer = null;
  let pending = Promise.resolve();
  const schedule = (delay) => {
    timer = timers.setTimeout(() => {
      if (stopped) return;
      pending = runRetentionBatch({ db, storageDir, env, limit, now: now(), shouldStop: () => stopped })
        .then((summary) => { if (summary.outputs?.expired || summary.logs?.activityDeleted || summary.logs?.tasksPruned || summary.outputs?.fileErrors) logger.info?.('[retention]', summary); })
        .catch((error) => logger.error?.('[retention] cleanup failed', error?.message || error))
        .finally(() => { if (!stopped) schedule(intervalMs); });
    }, delay);
    timer?.unref?.();
  };
  const controller = {
    enabled: state.autoCleanupEnabled,
    async stop() {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      await pending;
      if (controllers.get(db) === controller) controllers.delete(db);
    }
  };
  controllers.set(db, controller);
  if (controller.enabled) schedule(Math.max(0, startupDelayMs));
  return controller;
}

export async function stopRetention(target) {
  const controller = target?.stop ? target : target ? controllers.get(target) : null;
  if (controller) await controller.stop();
}
