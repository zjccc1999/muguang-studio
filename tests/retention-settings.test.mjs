// JavaScript ESM, retention-settings.test.mjs, Node.js 24+, temporary app home only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const day = 24 * 60 * 60 * 1000;

async function freePort() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test('admin retention settings use defaults, validate periods, persist and enforce authorization', { timeout: 60_000 }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'muguang-retention-http-'));
  const envFile = path.join(temp, 'fixture.env');
  const stdoutFile = path.join(temp, 'stdout.log');
  await writeFile(envFile, '');
  const output = await open(stdoutFile, 'w');
  const port = await freePort();
  const child = fork(path.join(root, 'server/index.js'), [], {
    cwd: root,
    env: {
      ...process.env, APP_ENV_FILE: envFile, APP_DATA_HOME: temp,
      DATA_DIR: path.join(temp, 'data'), STORAGE_DIR: path.join(temp, 'storage'), DB_FILE: path.join(temp, 'fixture.sqlite'),
      APP_PORT: String(port), APP_HOST: '127.0.0.1', APP_SECRET: 'retention-fixture-secret-more-than-32-characters',
      APP_ADMIN_EMAIL: 'retention@test.local', APP_ADMIN_PASSWORD: 'fixture-admin-password-123', SEED_DEMO: '0', DISABLE_WORKERS: '1',
      RETENTION_ENABLED: '0', RETENTION_DISABLED: '1', OUTPUT_RETENTION_DAYS: '30', LOG_RETENTION_DAYS: '30',
      OUTBOUND_PROXY: '', SEEDANCE_API_KEY: '', LLM_API_KEY: '', NODE_ENV: 'test'
    },
    stdio: ['ignore', output.fd, output.fd, 'ipc']
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode === null) { child.kill('SIGKILL'); await exited; }
    }
    await output.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let index = 0; index < 150; index += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, await readFile(stdoutFile, 'utf8'));
  let token = '';
  async function request(route, { method = 'GET', body, auth = token } = {}) {
    const response = await fetch(base + route, {
      method, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: response.status, data: await response.json() };
  }
  assert.equal((await request('/api/admin/settings')).status, 401);
  const initial = await readFile(path.join(temp, 'data', 'initial-admin.txt'), 'utf8');
  const password = initial.match(/^密码 (.+)$/m)?.[1];
  assert.ok(password);
  token = (await request('/api/auth/login', { method: 'POST', body: { email: 'retention@test.local', password } })).data.token;
  assert.ok(token);
  const defaults = await request('/api/admin/settings');
  assert.equal(defaults.status, 200);
  assert.equal(defaults.data.settings.generatedRetentionDays, 30);
  assert.equal(defaults.data.settings.logRetentionDays, 30);
  assert.equal(defaults.data.retention.autoCleanupEnabled, false);
  assert.equal(defaults.data.retention.graceHours, 24);
  assert.equal(defaults.data.storage.outputsCount, 0);
  assert.equal(defaults.data.storage.imageOutputsCount, 0);
  assert.equal(defaults.data.storage.dataDir, path.join(temp, 'data'));
  assert.equal(defaults.data.storage.dbFile, path.join(temp, 'fixture.sqlite'));
  for (const days of [7, 15, 30, 90, 365, 0]) {
    assert.equal((await request('/api/admin/settings', { method: 'PUT', body: { generatedRetentionDays: days, logRetentionDays: days } })).status, 200);
    const saved = await request('/api/admin/settings');
    assert.equal(saved.data.settings.generatedRetentionDays, days);
    assert.equal(saved.data.settings.logRetentionDays, days);
  }
  const beforeInvalid = await request('/api/admin/settings');
  assert.equal((await request('/api/admin/settings', { method: 'PUT', body: { generatedRetentionDays: 7, logRetentionDays: 31 } })).status, 400);
  assert.deepEqual((await request('/api/admin/settings')).data.settings, beforeInvalid.data.settings);
  assert.equal((await request('/api/admin/settings', { method: 'PUT', body: { defaultResolution: 'invalid', generatedRetentionDays: 7 } })).status, 400);
  assert.equal((await request('/api/admin/settings')).data.settings.generatedRetentionDays, 0);
  const lowerAt = Date.now();
  const lowered = await request('/api/admin/settings', { method: 'PUT', body: { generatedRetentionDays: 7, logRetentionDays: 15 } });
  assert.equal(lowered.status, 200);
  assert.ok(Date.parse(lowered.data.retention.outputsNotBefore) >= lowerAt + day);
  assert.ok(Date.parse(lowered.data.retention.logsNotBefore) >= lowerAt + day);
  const creator = await request('/api/admin/users', { method: 'POST', body: { name: 'Fixture creator', email: 'creator@test.local', password: 'fixture-password-123', role: 'creator', credits: 0 } });
  assert.equal(creator.status, 201);
  const uid = creator.data.user.id;
  const userPolicyPath = `/api/admin/users/${uid}/activity-retention`;
  const initialPolicy = await request(userPolicyPath);
  assert.equal(initialPolicy.status, 200);
  assert.equal(initialPolicy.data.retention.inheritsGlobal, true);
  for (const days of [7, 15, 30, 90, 365, 0, null]) {
    const saved = await request(userPolicyPath, { method: 'PATCH', body: { activityRetentionDays: days } });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.retention.activityRetentionDays, days);
  }
  assert.equal((await request(userPolicyPath, { method: 'PATCH', body: { activityRetentionDays: 33 } })).status, 400);
  const creatorToken = (await request('/api/auth/login', { method: 'POST', body: { email: 'creator@test.local', password: 'fixture-password-123' } })).data.token;
  assert.equal((await request('/api/admin/settings', { auth: creatorToken })).status, 403);
  assert.equal((await request('/api/admin/settings', { method: 'PUT', body: { generatedRetentionDays: 0 }, auth: creatorToken })).status, 403);
  assert.equal((await request(userPolicyPath, { auth: creatorToken })).status, 403);
  assert.equal((await request(userPolicyPath, { method: 'PATCH', body: { activityRetentionDays: 0 }, auth: creatorToken })).status, 403);
});
