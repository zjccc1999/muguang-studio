import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  RETENTION_DAY_MS, RETENTION_GRACE_MS, ensureRetentionSchema, getRetentionState,
  initializeRetention, pruneTaskLogs, readRetentionSettings, readUserActivityRetention, resolveRetentionPath,
  runRetentionBatch, startRetention, stopRetention, updateRetentionSettings, updateUserActivityRetention
} from './retention.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const OLD = new Date(NOW - 60 * RETENTION_DAY_MS).toISOString();
const RECENT = new Date(NOW - 2 * RETENTION_DAY_MS).toISOString();
const ISO = new Date(NOW).toISOString();

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muguang-retention-test-'));
  const storageDir = path.join(root, 'storage');
  await Promise.all(['outputs/images', 'thumbs', 'uploads'].map((dir) => fs.mkdir(path.join(storageDir, dir), { recursive: true })));
  const db = new DatabaseSync(path.join(root, 'fixture.sqlite'));
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE activity_logs (id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT NOT NULL, detail TEXT DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, file_path TEXT NOT NULL, thumb_path TEXT DEFAULT '');
    CREATE TABLE projects (id INTEGER PRIMARY KEY, script_text TEXT, cover_asset TEXT DEFAULT '');
    CREATE TABLE channels (id INTEGER PRIMARY KEY, api_key_enc TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, credits INTEGER);
    CREATE TABLE agent_requests (id TEXT PRIMARY KEY, response_json TEXT);
    CREATE TABLE generations (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, stage TEXT DEFAULT '', video_url TEXT, local_video_path TEXT,
      remote_video_url TEXT, thumb_url TEXT, references_json TEXT NOT NULL DEFAULT '[]', logs_json TEXT NOT NULL DEFAULT '[]', cost_estimate REAL DEFAULT 0,
      actual_cost REAL, currency TEXT DEFAULT 'CNY', credits_charged INTEGER DEFAULT 0, refunded INTEGER DEFAULT 0,
      provider_task_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE image_generations (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, stage TEXT DEFAULT '', image_url TEXT, local_image_path TEXT,
      remote_image_url TEXT, thumb_url TEXT, references_json TEXT NOT NULL DEFAULT '[]', logs_json TEXT NOT NULL DEFAULT '[]', cost_estimate REAL DEFAULT 0,
      actual_cost REAL, currency TEXT DEFAULT 'CNY', credits_charged INTEGER DEFAULT 0, refunded INTEGER DEFAULT 0,
      provider_task_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
    );
    CREATE TABLE script_runs (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, stage TEXT DEFAULT '', output TEXT DEFAULT '', script_snapshot TEXT DEFAULT '',
      logs_json TEXT NOT NULL DEFAULT '[]', prompt_tokens INTEGER, completion_tokens INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
    );
  `);
  t.after(async () => { await stopRetention(db); db.close(); await fs.rm(root, { recursive: true, force: true }); });
  const put = (table, row) => {
    const entries = Object.entries(row);
    db.prepare(`INSERT INTO ${table} (${entries.map(([key]) => key).join(',')}) VALUES (${entries.map(() => '?').join(',')})`).run(...entries.map(([, value]) => value));
  };
  const task = (table, id, patch = {}) => put(table, { id, status: 'succeeded', created_at: OLD, updated_at: OLD, completed_at: OLD, ...patch });
  const write = async (relative, data = 'generated fixture content') => { const full = path.join(storageDir, relative); await fs.mkdir(path.dirname(full), { recursive: true }); await fs.writeFile(full, data); return full; };
  const exists = async (relative) => { try { await fs.lstat(path.join(storageDir, relative)); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
  const arm = (patch = {}) => { initializeRetention(db, { now: NOW - 2 * RETENTION_DAY_MS, env: {} }); if (Object.keys(patch).length) updateRetentionSettings(db, patch, { now: NOW - 2 * RETENTION_DAY_MS, env: {} }); };
  return { root, storageDir, db, put, task, write, exists, arm };
}

test('defaults, environment compatibility, strict allowed periods and permanent value', () => {
  assert.deepEqual(readRetentionSettings({}, {}), { generatedRetentionDays: 30, logRetentionDays: 30 });
  assert.deepEqual(readRetentionSettings({}, { OUTPUT_RETENTION_DAYS: '15', LOG_RETENTION_DAYS: '0' }), { generatedRetentionDays: 15, logRetentionDays: 0 });
  assert.deepEqual(readRetentionSettings({ generated_retention_days: '365', log_retention_days: '7' }, { OUTPUT_RETENTION_DAYS: '15' }), { generatedRetentionDays: 365, logRetentionDays: 7 });
  assert.deepEqual(readRetentionSettings({ generated_retention_days: '10' }, { LOG_RETENTION_DAYS: 'broken' }), { generatedRetentionDays: 30, logRetentionDays: 30 });
});

test('first initialization and every reduced period receive durable 24 hour grace', async (t) => {
  const f = await fixture(t);
  const first = initializeRetention(f.db, { now: NOW, env: {} });
  assert.equal(first.outputsNotBefore, new Date(NOW + RETENTION_GRACE_MS).toISOString());
  assert.equal(first.logsNotBefore, first.outputsNotBefore);
  ensureRetentionSchema(f.db);
  assert.equal(initializeRetention(f.db, { now: NOW + 100, env: {} }).outputsNotBefore, first.outputsNotBefore);
  const decreased = updateRetentionSettings(f.db, { generatedRetentionDays: 7, logRetentionDays: 90 }, { now: NOW + RETENTION_DAY_MS, env: {} });
  assert.equal(decreased.outputsNotBefore, new Date(NOW + 2 * RETENTION_DAY_MS).toISOString());
  assert.equal(decreased.logsNotBefore, first.logsNotBefore);
  updateRetentionSettings(f.db, { logRetentionDays: 0 }, { now: NOW, env: {} });
  const finite = updateRetentionSettings(f.db, { logRetentionDays: 30 }, { now: NOW + 2 * RETENTION_DAY_MS, env: {} });
  assert.equal(finite.logsNotBefore, new Date(NOW + 3 * RETENTION_DAY_MS).toISOString());
  for (const invalid of [8, -1, true, '30days', 'forever', {}, null, '']) {
    assert.throws(() => updateRetentionSettings(f.db, { generatedRetentionDays: invalid }, { now: NOW, env: {} }), /只支持/);
  }
  assert.equal(getRetentionState(f.db, { env: {} }).generatedRetentionDays, 7);
});

test('user activity retention defaults to global and validates all overrides plus inheritance', async (t) => {
  const f = await fixture(t); f.arm(); f.put('users', { id: 1, credits: 100 });
  assert.deepEqual(readUserActivityRetention(f.db, 1, { env: {} }), { activityRetentionDays: null, effectiveActivityRetentionDays: 30, activityRetentionNotBefore: null, inheritsGlobal: true, globalLogRetentionDays: 30 });
  for (const days of [7, 15, 30, 90, 365, 0]) {
    const saved = updateUserActivityRetention(f.db, 1, days, { now: NOW, env: {} });
    assert.equal(saved.activityRetentionDays, days); assert.equal(saved.effectiveActivityRetentionDays, days); assert.equal(saved.inheritsGlobal, false);
  }
  const inherited = updateUserActivityRetention(f.db, 1, null, { now: NOW, env: {} });
  assert.equal(inherited.activityRetentionDays, null); assert.equal(inherited.effectiveActivityRetentionDays, 30); assert.equal(inherited.inheritsGlobal, true);
  assert.equal(inherited.activityRetentionNotBefore, new Date(NOW + RETENTION_DAY_MS).toISOString());
  for (const invalid of [undefined, '', -1, 31, true, 'forever', '7days', {}]) assert.throws(() => updateUserActivityRetention(f.db, 1, invalid, { now: NOW, env: {} }), /只支持/);
  assert.throws(() => readUserActivityRetention(f.db, 999, { env: {} }), { status: 404 });
  assert.throws(() => updateUserActivityRetention(f.db, 999, 7, { now: NOW, env: {} }), { status: 404 });
  assert.equal(f.db.prepare('SELECT credits FROM users WHERE id = 1').get().credits, 100);
  assert.equal(getRetentionState(f.db, { env: {} }).logRetentionDays, 30);
});

test('activity logs obey independent user periods, permanent overrides and deleted user global fallback', async (t) => {
  const f = await fixture(t); f.arm({ generatedRetentionDays: 0 });
  const periods = [7, 15, 30, 90, 365, 0, null];
  const age = (days) => new Date(NOW - days * RETENTION_DAY_MS).toISOString();
  for (let index = 0; index < periods.length; index += 1) {
    const userId = index + 1; f.put('users', { id: userId });
    updateUserActivityRetention(f.db, userId, periods[index], { now: NOW - 2 * RETENTION_DAY_MS, env: {} });
    f.put('activity_logs', { id: userId * 10, user_id: userId, action: 'old', created_at: age(400) });
    f.put('activity_logs', { id: userId * 10 + 1, user_id: userId, action: 'recent', created_at: RECENT });
  }
  f.put('activity_logs', { id: 100, user_id: 999, action: 'deleted user old', created_at: OLD });
  f.put('activity_logs', { id: 101, user_id: null, action: 'system old', created_at: OLD });
  f.put('activity_logs', { id: 102, user_id: 999, action: 'deleted user recent', created_at: RECENT });
  f.put('activity_logs', { id: 103, user_id: 1, action: 'eight day log', created_at: age(8) });
  f.put('activity_logs', { id: 104, user_id: 2, action: 'eight day log protected', created_at: age(8) });
  const summary = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} });
  assert.equal(summary.logs.activityDeleted, 9);
  assert.deepEqual(f.db.prepare("SELECT id FROM activity_logs WHERE action = 'old' ORDER BY id").all().map((row) => row.id), [60]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM activity_logs WHERE id = 104').get().n, 1);
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} })).logs.activityDeleted, 0);
});

test('finite user activity retention still runs with permanent global logs while task logs remain global', async (t) => {
  const f = await fixture(t); f.arm({ generatedRetentionDays: 0, logRetentionDays: 0 });
  for (const id of [1, 2]) f.put('users', { id });
  updateUserActivityRetention(f.db, 1, 7, { now: NOW - 2 * RETENTION_DAY_MS, env: {} });
  f.put('activity_logs', { id: 1, user_id: 1, action: 'finite user old', created_at: OLD });
  f.put('activity_logs', { id: 2, user_id: 2, action: 'inherited permanent', created_at: OLD });
  f.put('activity_logs', { id: 3, user_id: 999, action: 'deleted user permanent', created_at: OLD });
  const raw = JSON.stringify([{ at: OLD, message: 'global permanent task logs' }]);
  f.task('generations', 'global-task', { logs_json: raw });
  const summary = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} });
  assert.equal(summary.logs.activityDeleted, 1); assert.equal(summary.logs.tasksPruned, 0);
  assert.deepEqual(f.db.prepare('SELECT id FROM activity_logs ORDER BY id').all().map((row) => row.id), [2, 3]);
  assert.equal(f.db.prepare('SELECT logs_json FROM generations').get().logs_json, raw);
});

test('per-user reductions have independent durable grace and preserve exact cutoff boundary', async (t) => {
  const f = await fixture(t); f.arm({ generatedRetentionDays: 0 });
  f.put('users', { id: 1 }); f.put('users', { id: 2 });
  const before = updateUserActivityRetention(f.db, 1, 7, { now: NOW, env: {} });
  assert.equal(before.activityRetentionNotBefore, new Date(NOW + RETENTION_DAY_MS).toISOString());
  assert.equal(updateUserActivityRetention(f.db, 1, 7, { now: NOW + 100, env: {} }).activityRetentionNotBefore, before.activityRetentionNotBefore);
  updateUserActivityRetention(f.db, 2, 7, { now: NOW - 2 * RETENTION_DAY_MS, env: {} });
  f.put('activity_logs', { id: 1, user_id: 1, action: 'grace', created_at: OLD });
  f.put('activity_logs', { id: 2, user_id: 2, action: 'eligible', created_at: OLD });
  f.put('activity_logs', { id: 3, user_id: 1, action: 'boundary', created_at: new Date(NOW - 6 * RETENTION_DAY_MS).toISOString() });
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} })).logs.activityDeleted, 1);
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW + RETENTION_DAY_MS, env: {} })).logs.activityDeleted, 1);
  assert.equal(f.db.prepare('SELECT id FROM activity_logs').get().id, 3);
  updateUserActivityRetention(f.db, 1, 365, { now: NOW + RETENTION_DAY_MS, env: {} });
  const inherit = updateUserActivityRetention(f.db, 1, null, { now: NOW + 2 * RETENTION_DAY_MS, env: {} });
  assert.equal(inherit.activityRetentionNotBefore, new Date(NOW + 3 * RETENTION_DAY_MS).toISOString());
});

test('global reductions apply grace to inherited activity logs without changing explicit user periods', async (t) => {
  const f = await fixture(t); f.arm({ generatedRetentionDays: 0 });
  for (const id of [1, 2, 3]) f.put('users', { id });
  updateUserActivityRetention(f.db, 2, 0, { now: NOW - 2 * RETENTION_DAY_MS, env: {} });
  updateUserActivityRetention(f.db, 3, 15, { now: NOW - 2 * RETENTION_DAY_MS, env: {} });
  for (const id of [1, 2, 3]) f.put('activity_logs', { id, user_id: id, action: 'old', created_at: OLD });
  updateRetentionSettings(f.db, { logRetentionDays: 7 }, { now: NOW, env: {} });
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} })).logs.activityDeleted, 1);
  assert.deepEqual(f.db.prepare('SELECT id FROM activity_logs ORDER BY id').all().map((row) => row.id), [1, 2]);
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW + RETENTION_DAY_MS, env: {} })).logs.activityDeleted, 1);
  assert.equal(f.db.prepare('SELECT id FROM activity_logs').get().id, 2);
});

test('user activity schema migration is idempotent and skips absent user tables without creating accounts', async (t) => {
  const f = await fixture(t);
  f.db.exec('DROP TABLE users');
  ensureRetentionSchema(f.db); ensureRetentionSchema(f.db);
  assert.equal(f.db.prepare('PRAGMA table_info(users)').all().length, 0);
  f.arm({ generatedRetentionDays: 0 });
  f.put('activity_logs', { id: 1, user_id: 123, action: 'orphan', created_at: OLD });
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} })).logs.activityDeleted, 1);
  f.db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY)');
  ensureRetentionSchema(f.db); ensureRetentionSchema(f.db);
  const names = f.db.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
  assert.equal(names.filter((name) => name === 'activity_retention_days').length, 1);
  assert.equal(names.filter((name) => name === 'activity_retention_not_before').length, 1);
});

test('cleans only old generated output and retains task shells, source data and cost audit', async (t) => {
  const f = await fixture(t);
  f.arm();
  await f.write('outputs/old-video.mp4'); await f.write('thumbs/old-video.jpg');
  await f.write('outputs/images/old-image.png'); await f.write('thumbs/img_old-image.jpg');
  await f.write('uploads/reference.png'); await f.write('thumbs/asset.jpg');
  await f.write('outputs/current.mp4'); await f.write('outputs/running.mp4');
  f.task('generations', 'old-video', { local_video_path: 'outputs/old-video.mp4', video_url: '/media/outputs/old-video.mp4', remote_video_url: 'https://provider.invalid/task.mp4', thumb_url: '/media/thumbs/old-video.jpg', actual_cost: 1.5, credits_charged: 150, refunded: 1, provider_task_id: 'paid-job' });
  f.task('image_generations', 'old-image', { local_image_path: 'outputs/images/old-image.png', image_url: '/media/outputs/images/old-image.png', remote_image_url: 'https://provider.invalid/image.png', thumb_url: '/media/thumbs/img_old-image.jpg' });
  f.task('script_runs', 'old-text', { output: 'generated skill text', script_snapshot: 'protected original snapshot', prompt_tokens: 50, completion_tokens: 100 });
  f.task('generations', 'current', { local_video_path: 'outputs/current.mp4', completed_at: RECENT });
  f.task('generations', 'running', { status: 'processing', local_video_path: 'outputs/running.mp4', completed_at: null });
  f.put('projects', { id: 1, script_text: 'project original script' });
  f.put('assets', { id: 1, file_path: 'uploads/reference.png', thumb_path: 'thumbs/asset.jpg' });
  f.put('channels', { id: 1, api_key_enc: 'encrypted fixture' });
  f.put('users', { id: 1, credits: 500 });
  f.put('agent_requests', { id: 'audit-1', response_json: 'saved audit response' });
  const result = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} });
  assert.equal(result.outputs.expired, 3);
  assert.equal(result.outputs.filesDeleted, 4);
  for (const file of ['outputs/old-video.mp4', 'thumbs/old-video.jpg', 'outputs/images/old-image.png', 'thumbs/img_old-image.jpg']) assert.equal(await f.exists(file), false, file);
  for (const file of ['uploads/reference.png', 'thumbs/asset.jpg', 'outputs/current.mp4', 'outputs/running.mp4']) assert.equal(await f.exists(file), true, file);
  const video = f.db.prepare("SELECT * FROM generations WHERE id = 'old-video'").get();
  assert.equal(video.status, 'succeeded'); assert.equal(video.expired_at, ISO); assert.equal(video.stage, '产物已过期');
  for (const key of ['video_url', 'local_video_path', 'remote_video_url', 'thumb_url']) assert.equal(video[key], null);
  assert.equal(video.actual_cost, 1.5); assert.equal(video.credits_charged, 150); assert.equal(video.refunded, 1); assert.equal(video.provider_task_id, 'paid-job');
  const text = f.db.prepare("SELECT * FROM script_runs WHERE id = 'old-text'").get();
  assert.equal(text.output, ''); assert.equal(text.script_snapshot, 'protected original snapshot'); assert.equal(text.completion_tokens, 100);
  assert.equal(f.db.prepare('SELECT script_text FROM projects').get().script_text, 'project original script');
  for (const table of ['assets', 'channels', 'users', 'agent_requests']) assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 1);
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} })).outputs.expired, 0);
});

test('permanent output and independent logs period are honored including active task exclusion', async (t) => {
  const f = await fixture(t);
  f.arm({ generatedRetentionDays: 0, logRetentionDays: 7 });
  const logs = JSON.stringify([{ at: OLD, message: 'old' }, { at: RECENT, message: 'recent' }]);
  f.task('generations', 'saved', { logs_json: logs, video_url: '/media/outputs/saved.mp4', local_video_path: 'outputs/saved.mp4' });
  await f.write('outputs/saved.mp4');
  for (const table of ['image_generations', 'script_runs']) f.task(table, `logs-${table}`, { logs_json: logs });
  f.task('script_runs', 'running', { status: 'processing', logs_json: logs });
  f.task('script_runs', 'malformed', { logs_json: '{malformed' });
  f.put('activity_logs', { id: 1, action: 'paid operation text', created_at: OLD });
  f.put('activity_logs', { id: 2, action: 'recent operation', created_at: RECENT });
  const result = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} });
  assert.equal(result.outputs.expired, 0); assert.equal(await f.exists('outputs/saved.mp4'), true);
  assert.equal(result.logs.activityDeleted, 1); assert.equal(result.logs.tasksPruned, 4);
  for (const table of ['generations', 'image_generations']) assert.deepEqual(JSON.parse(f.db.prepare(`SELECT logs_json FROM ${table}`).get().logs_json), [{ at: RECENT, message: 'recent' }]);
  assert.equal(f.db.prepare("SELECT logs_json FROM script_runs WHERE id = 'running'").get().logs_json, logs);
  assert.equal(f.db.prepare("SELECT logs_json FROM script_runs WHERE id = 'malformed'").get().logs_json, '[]');
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} })).logs.tasksPruned, 0);
});

test('grace, exact boundary, missing files and per-table batch limits are safe and repeatable', async (t) => {
  const f = await fixture(t);
  initializeRetention(f.db, { now: NOW, env: {} });
  for (let i = 0; i < 3; i += 1) f.task('generations', `old-${i}`, { local_video_path: `outputs/missing-${i}.mp4` });
  f.task('script_runs', 'boundary', { completed_at: new Date(NOW + RETENTION_DAY_MS - 30 * RETENTION_DAY_MS).toISOString(), output: 'boundary stays' });
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} })).outputs.expired, 0);
  const first = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW + RETENTION_DAY_MS, limit: 2, env: {} });
  assert.equal(first.outputs.expired, 2); assert.equal(first.outputs.filesMissing, 2);
  const second = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW + RETENTION_DAY_MS, limit: 2, env: {} });
  assert.equal(second.outputs.expired, 1);
  assert.equal(f.db.prepare("SELECT output FROM script_runs WHERE id = 'boundary'").get().output, 'boundary stays');
});

test('rejects traversal, malformed media URLs, uploads and absolute paths', () => {
  const storageDir = path.join(os.tmpdir(), 'fixture-storage');
  for (const value of ['../secret', 'outputs/../uploads/ref.png', '/media/outputs/%2e%2e/uploads/x', '/media/outputs/%2f..%2fx', '/media/outputs/%ZZ', 'C:/secret', '\\server\\share', 'outputs\\x.mp4', '/etc/passwd', '/media/uploads/x', '/media/outputs/x%00.jpg', 'outputs/x:stream', 'outputs', 'outputs//x.mp4', 'outputs/.. /uploads/x.png', '/media/outputs/..%20/uploads/x.png', 'outputs/x.jpg.']) assert.equal(resolveRetentionPath(storageDir, value), null, value);
  assert.equal(resolveRetentionPath(storageDir, '/media/outputs/你好.mp4?download=1'), path.join(storageDir, 'outputs', '你好.mp4'));
});

test('protects assets, project covers and symlink escapes even under generated roots', async (t) => {
  const f = await fixture(t);
  f.arm();
  await f.write('outputs/adopted.png'); await f.write('thumbs/protected.jpg'); await f.write('outputs/cover.png');
  const outside = path.join(f.root, 'outside'); await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'never-delete.mp4'), 'protected outside');
  await fs.symlink(outside, path.join(f.storageDir, 'outputs', 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
  f.put('assets', { id: 1, file_path: 'outputs/adopted.png', thumb_path: 'thumbs/protected.jpg' });
  f.put('projects', { id: 1, script_text: 'source', cover_asset: '/media/outputs/cover.png' });
  f.task('generations', 'adopted', { local_video_path: 'outputs/adopted.png', thumb_url: '/media/thumbs/protected.jpg' });
  f.task('generations', 'cover', { local_video_path: 'outputs/cover.png' });
  f.task('generations', 'symlink', { local_video_path: 'outputs/junction/never-delete.mp4' });
  f.task('generations', 'traversal', { local_video_path: '../outside/never-delete.mp4', video_url: '/media/uploads/ref.png' });
  const result = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} });
  assert.equal(result.outputs.expired, 4); assert.equal(result.outputs.filesDeleted, 0); assert.equal(result.outputs.protectedFiles, 4); assert.equal(result.outputs.invalidPaths, 2);
  assert.equal(await fs.readFile(path.join(outside, 'never-delete.mp4'), 'utf8'), 'protected outside');
  for (const file of ['outputs/adopted.png', 'thumbs/protected.jpg', 'outputs/cover.png']) assert.equal(await f.exists(file), true);
});

test('file errors leave output metadata retryable and cleanup uses asynchronous file APIs', async (t) => {
  const f = await fixture(t); f.arm(); await f.write('outputs/retry.mp4');
  f.task('generations', 'retry', { local_video_path: 'outputs/retry.mp4', video_url: '/media/outputs/retry.mp4' });
  let calls = 0;
  const io = { ...fs, async unlink() { calls += 1; throw Object.assign(new Error('locked fixture'), { code: 'EPERM' }); } };
  const first = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {}, io });
  assert.equal(calls, 1); assert.equal(first.outputs.expired, 0); assert.equal(first.outputs.fileErrors, 1);
  assert.equal(f.db.prepare('SELECT expired_at FROM generations').get().expired_at, null);
  const second = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} });
  assert.equal(second.outputs.expired, 1); assert.equal(await f.exists('outputs/retry.mp4'), false);
});

test('empty failed tasks keep their stages and queued references defer old artifact expiration', async (t) => {
  const f = await fixture(t); f.arm(); await f.write('outputs/reference.mp4');
  f.task('generations', 'reference', { local_video_path: 'outputs/reference.mp4', video_url: '/media/outputs/reference.mp4' });
  f.task('image_generations', 'active', { status: 'queued', references_json: JSON.stringify([{ url: '/media/outputs/reference.mp4' }]) });
  f.task('generations', 'failed', { status: 'failed', stage: 'failed stage' });
  f.task('script_runs', 'canceled', { status: 'canceled', stage: 'canceled stage' });
  const first = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} });
  assert.equal(first.outputs.expired, 0); assert.equal(first.outputs.activeReferences, 1); assert.equal(await f.exists('outputs/reference.mp4'), true);
  assert.equal(f.db.prepare("SELECT stage FROM generations WHERE id = 'failed'").get().stage, 'failed stage');
  assert.equal(f.db.prepare("SELECT stage FROM script_runs WHERE id = 'canceled'").get().stage, 'canceled stage');
  f.db.prepare("UPDATE image_generations SET status = 'failed' WHERE id = 'active'").run();
  assert.equal((await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} })).outputs.expired, 1);
});

test('concurrent batches skip duplicate work while file I/O is pending', async (t) => {
  const f = await fixture(t); f.arm(); await f.write('outputs/once.mp4');
  f.task('generations', 'once', { local_video_path: 'outputs/once.mp4' });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const io = { ...fs, async unlink(file) { await gate; return fs.unlink(file); } };
  const first = runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {}, io });
  assert.deepEqual(await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} }), { skipped: 'already-running' });
  release(); assert.equal((await first).outputs.expired, 1);
});

test('log timestamps use entry time with terminal task time only as a fallback', () => {
  const raw = JSON.stringify([{ at: OLD }, { at: RECENT }, { at: 'invalid' }, { timestamp: ISO }, 'legacy']);
  assert.equal(pruneTaskLogs(raw, RECENT, OLD).removed, 3);
  assert.deepEqual(JSON.parse(pruneTaskLogs(raw, RECENT, OLD).json), [{ at: RECENT }, { timestamp: ISO }]);
});

test('numeric log timestamps and primitive legacy entries are pruned without touching recent malformed logs', async (t) => {
  const f = await fixture(t); f.arm({ generatedRetentionDays: 0 });
  f.task('generations', 'numeric', { completed_at: RECENT, logs_json: JSON.stringify([{ at: NOW - 60 * RETENTION_DAY_MS, message: 'old numeric' }, { at: NOW, message: 'new numeric' }, 'legacy recent']) });
  f.task('script_runs', 'legacy', { logs_json: JSON.stringify(['legacy old', null, 42]) });
  f.task('script_runs', 'malformed-recent', { completed_at: RECENT, logs_json: '{recent-invalid' });
  const summary = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {} });
  assert.equal(summary.logs.tasksPruned, 2);
  assert.deepEqual(JSON.parse(f.db.prepare("SELECT logs_json FROM generations WHERE id = 'numeric'").get().logs_json), [{ at: NOW, message: 'new numeric' }, 'legacy recent']);
  assert.equal(f.db.prepare("SELECT logs_json FROM script_runs WHERE id = 'legacy'").get().logs_json, '[]');
  assert.equal(f.db.prepare("SELECT logs_json FROM script_runs WHERE id = 'malformed-recent'").get().logs_json, '{recent-invalid');
});

test('changing policy to permanent while cleanup yields stops subsequent deletions', async (t) => {
  const f = await fixture(t); f.arm(); await f.write('outputs/first.mp4'); await f.write('outputs/second.mp4');
  f.task('generations', 'a-first', { local_video_path: 'outputs/first.mp4' });
  f.task('generations', 'b-second', { local_video_path: 'outputs/second.mp4' });
  const io = { ...fs, async unlink(file) { await fs.unlink(file); updateRetentionSettings(f.db, { generatedRetentionDays: 0 }, { now: NOW, env: {} }); } };
  const summary = await runRetentionBatch({ db: f.db, storageDir: f.storageDir, now: NOW, env: {}, io });
  assert.equal(summary.outputs.filesDeleted, 1);
  assert.equal(await f.exists('outputs/second.mp4'), true);
  assert.equal(f.db.prepare("SELECT expired_at FROM generations WHERE id = 'a-first'").get().expired_at, ISO);
  assert.equal(getRetentionState(f.db, { env: {} }).generatedRetentionDays, 0);
});

test('scheduler can be disabled, starts delayed, runs daily and stops cleanly', async (t) => {
  const f = await fixture(t);
  const scheduled = []; const cleared = [];
  const timers = { setTimeout(callback, delay) { const timer = { callback, delay, unref() {} }; scheduled.push(timer); return timer; }, clearTimeout(timer) { cleared.push(timer); } };
  const disabled = startRetention({ db: f.db, storageDir: f.storageDir, env: { RETENTION_ENABLED: '0' }, timers, now: () => NOW });
  assert.equal(disabled.enabled, false); assert.equal(scheduled.length, 0); await stopRetention(disabled);
  const legacyDisabled = startRetention({ db: f.db, storageDir: f.storageDir, env: { RETENTION_DISABLED: '1' }, timers, now: () => NOW });
  assert.equal(legacyDisabled.enabled, false); assert.equal(scheduled.length, 0); await stopRetention(legacyDisabled);
  const controller = startRetention({ db: f.db, storageDir: f.storageDir, env: {}, timers, now: () => NOW });
  assert.equal(scheduled[0].delay, 60_000);
  assert.equal(startRetention({ db: f.db, storageDir: f.storageDir, timers }), controller);
  scheduled[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scheduled[1].delay, RETENTION_DAY_MS);
  await stopRetention(f.db); assert.equal(cleared.includes(scheduled[1]), true);
  scheduled[1].callback(); assert.equal(scheduled.length, 2);
});
