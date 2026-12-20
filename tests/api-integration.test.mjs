// JavaScript ESM, tests/api-integration.test.mjs, Node.js 24+, isolated local fixture only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('isolated fresh install, scoped agent API, idempotency, model listing and duplication', { timeout: 60000 }, async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'muguang-api-'));
  const envFile = path.join(temp, 'fixture.env');
  writeFileSync(envFile, '', { mode: 0o600 });
  const port = await freePort();
  const stdoutFile = path.join(temp, 'stdout.log');
  const out = openSync(stdoutFile, 'w');
  const child = fork(path.join(root, 'server/index.js'), [], {
    cwd: root,
    env: { ...process.env, APP_ENV_FILE: envFile, APP_DATA_HOME: temp, DATA_DIR: path.join(temp, 'data'), STORAGE_DIR: path.join(temp, 'storage'),
      APP_PORT: String(port), APP_HOST: '127.0.0.1', APP_SECRET: 'isolated-test-secret-with-more-than-32-characters',
      APP_ADMIN_EMAIL: 'owner@test.local', APP_ADMIN_PASSWORD: 'fixture-admin-password-123', SEED_DEMO: '0', DISABLE_WORKERS: '1',
      RETENTION_DISABLED: '1', OUTBOUND_PROXY: '', SEEDANCE_API_KEY: '', LLM_API_KEY: '', NODE_ENV: 'test' },
    stdio: ['ignore', out, out, 'ipc']
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    closeSync(out);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const base = `http://127.0.0.1:${port}`;
  let started = false;
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) { started = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(started, true, readFileSync(stdoutFile, 'utf8'));
  const password = 'fixture-admin-password-123';
  let admin = '';
  async function request(route, { method = 'GET', body, token = admin, headers = {} } = {}) {
    const res = await fetch(base + route, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const json = await res.json();
    return { res, json };
  }
  const login = await request('/api/auth/login', { method: 'POST', body: { email: 'owner@test.local', password } });
  assert.equal(login.res.status, 200);
  admin = login.json.token;
  const projectsBefore = await request('/api/projects');
  assert.equal(projectsBefore.json.projects.length, 0, 'fresh releases do not seed sample projects');
  const malformedCookie = await fetch(`${base}/api/auth/me`, { headers: { cookie: 'mg_token=%E0%A4%A' } });
  assert.equal(malformedCookie.status, 401, 'malformed cookies do not crash authentication');
  assert.equal((await request('/api/admin/users')).json.users.length, 1);
  const createRead = await request('/api/admin/agent-keys', { method: 'POST', body: { name: 'test readonly', scopes: ['read'] } });
  assert.equal(createRead.res.status, 201);
  const readKey = createRead.json.token;
  const keys = await request('/api/admin/agent-keys');
  assert.equal(JSON.stringify(keys.json).includes(readKey), false);
  assert.equal((await request('/api/agent/v1/capabilities', { token: readKey })).res.status, 200);
  assert.equal((await request('/api/agent/v1/projects', { method: 'POST', token: readKey, body: { title: 'blocked' } })).res.status, 403);
  assert.equal((await request('/api/admin/users', { token: readKey })).res.status, 401, 'mgk_ cannot reach legacy admin routes');
  const keyResp = await request('/api/admin/agent-keys', { method: 'POST', body: { name: 'test agent', scopes: ['read', 'write', 'generate'] } });
  const key = keyResp.json.token;
  const project = await request('/api/agent/v1/projects', { method: 'POST', token: key, body: { title: 'Fixture project', aspectRatio: '9:16' } });
  assert.equal(project.res.status, 201);
  const pid = project.json.project.id;
  const sid = project.json.episodes[0].shots[0].id;
  const prompt = '@图1（角色甲）走向 @图2（雨夜港口）';
  await request(`/api/shots/${sid}`, { method: 'PATCH', body: { prompt, negativePrompt: 'no watermark', mode: 'text', duration: 8, resolution: '1080P' } });
  const duplicate = await request(`/api/agent/v1/shots/${sid}/duplicate`, { method: 'POST', token: key, body: {} });
  assert.equal(duplicate.res.status, 201);
  assert.equal(duplicate.json.shot.code, 'E01-F001-1');
  assert.equal(duplicate.json.shot.prompt, prompt);
  assert.equal(duplicate.json.shot.resolution, '1080P');
  const duplicate2 = await request(`/api/shots/${duplicate.json.shot.id}/duplicate`, { method: 'POST', body: {} });
  assert.equal(duplicate2.json.shot.code, 'E01-F001-2');
  assert.equal((await request(`/api/agent/v1/projects/${pid}`, { method: 'DELETE', token: key })).res.status, 403);
  const screenplay = '1-1 夜 外 港口\n角色甲：我回来了。';
  const script = await request(`/api/agent/v1/projects/${pid}/script`, { method: 'PUT', token: key, body: { scriptText: screenplay, scriptFilename: 'test.txt' } });
  assert.equal(script.res.status, 200);
  assert.equal(script.json.scriptText, screenplay);
  const channels = (await request('/api/agent/v1/channels', { token: key })).json.channels;
  assert.equal(channels.some((channel) => 'apiKey' in channel || 'apiKeyEnc' in channel), false);
  assert.equal(channels.some((channel) => 'baseUrl' in channel || 'proxyUrl' in channel || 'apiKeyHint' in channel), false, 'read-scoped agents cannot inspect private network configuration');
  assert.equal('storage' in (await request('/api/agent/v1/config', { token: key })).json, false, 'host filesystem paths stay private');
  const demo = channels.find((channel) => channel.provider === 'demo');
  assert.ok(demo);
  const imageBody = { channelId: demo.id, modelKey: 'demo-image', prompt: 'isolated no-spend poster', resolution: '1K', ratio: '1:1', outputFormat: 'png' };
  assert.equal((await request('/api/agent/v1/image-generations', { method: 'POST', token: key, body: imageBody })).res.status, 400);
  const headers = { 'Idempotency-Key': 'integration-demo-0001' };
  const img1 = await request('/api/agent/v1/image-generations', { method: 'POST', token: key, body: imageBody, headers });
  const img2 = await request('/api/agent/v1/image-generations', { method: 'POST', token: key, body: imageBody, headers });
  assert.equal(img1.res.status, 201);
  assert.equal(img1.json.generation.id, img2.json.generation.id);
  assert.equal(img2.res.headers.get('idempotency-replayed'), 'true');
  const reorderedBody = Object.fromEntries(Object.entries(imageBody).reverse());
  const img3 = await request('/api/agent/v1/image-generations', { method: 'POST', token: key, body: reorderedBody, headers });
  assert.equal(img3.json.generation.id, img1.json.generation.id, 'JSON property order does not change request identity');
  assert.equal((await request('/api/agent/v1/image-generations', { method: 'POST', token: key, body: { ...imageBody, prompt: 'different prompt' }, headers })).res.status, 409);
  await request(`/api/admin/agent-keys/${createRead.json.key.id}`, { method: 'DELETE' });
  assert.equal((await request('/api/agent/v1/projects', { token: readKey })).res.status, 401);
  const spec = await request('/api/openapi.json', { token: '' });
  assert.equal(spec.json.openapi, '3.1.0');
  assert.ok(spec.json.paths['/projects/{id}/script']);
  const settingsBefore = await request('/api/admin/settings');
  assert.equal(settingsBefore.json.settings.lanEnabled, false);
  assert.equal((await request('/api/admin/settings', { method: 'PUT', body: { lanEnabled: 'yes' } })).res.status, 400);
  const enable = await request('/api/admin/settings', { method: 'PUT', body: { lanEnabled: true } });
  assert.equal(enable.res.status, 200);
  assert.equal(enable.json.networkChanging, true);
  async function awaitHost(host) {
    for (let i = 0; i < 50; i++) {
      try { const status = await request('/api/admin/settings'); if (status.json.network?.boundHost === host) return; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail(`Network did not rebind to ${host}`);
  }
  await awaitHost('0.0.0.0');
  assert.equal((await request('/api/admin/settings', { method: 'PUT', body: { lanEnabled: false } })).res.status, 200);
  await awaitHost('127.0.0.1');

  const renamedByAdmin = await request(`/api/projects/${pid}`, { method: 'PATCH', body: { title: '管理员改名后的项目' } });
  assert.equal(renamedByAdmin.res.status, 200);
  assert.equal(renamedByAdmin.json.project.title, '管理员改名后的项目');
  const beforeRename = (await request(`/api/projects/${pid}`)).json;
  const creator = await request('/api/admin/users', { method: 'POST', body: { name: '改名测试创作者', email: 'rename-creator@test.local', password: 'fixture-creator-password-123', role: 'creator', credits: 0 } });
  assert.equal(creator.res.status, 201);
  const creatorLogin = await request('/api/auth/login', { method: 'POST', body: { email: 'rename-creator@test.local', password: 'fixture-creator-password-123' } });
  assert.equal(creatorLogin.res.status, 200);
  const creatorToken = creatorLogin.json.token;
  const renamedByCreator = await request(`/api/projects/${pid}`, { method: 'PATCH', token: creatorToken, body: { title: '  普通用户改名后的项目  ' } });
  assert.equal(renamedByCreator.res.status, 200);
  assert.equal(renamedByCreator.json.project.title, '普通用户改名后的项目');
  assert.deepEqual(renamedByCreator.json.episodes, beforeRename.episodes, 'renaming preserves episodes, shots and their parameters');
  assert.equal(renamedByCreator.json.project.ownerId, beforeRename.project.ownerId, 'renaming preserves project ownership');
  for (const title of ['', '   ', '字'.repeat(41)]) {
    assert.equal((await request(`/api/projects/${pid}`, { method: 'PATCH', token: creatorToken, body: { title } })).res.status, 400);
  }
  assert.equal((await request(`/api/projects/${pid}`, { method: 'PATCH', token: '', body: { title: 'anonymous' } })).res.status, 401);
  assert.equal((await request(`/api/projects/${pid}`, { method: 'DELETE', token: creatorToken })).res.status, 403);
  const renamedList = await request('/api/projects');
  assert.equal(renamedList.json.projects.find((item) => item.id === pid).title, '普通用户改名后的项目');
  const disposable = await request('/api/projects', { method: 'POST', body: { title: '仅用于测试删除的临时项目' } });
  assert.equal(disposable.res.status, 201);
  assert.equal((await request(`/api/projects/${disposable.json.project.id}`, { method: 'DELETE' })).res.status, 200);
  assert.equal((await request(`/api/projects/${disposable.json.project.id}`)).res.status, 404);
});
