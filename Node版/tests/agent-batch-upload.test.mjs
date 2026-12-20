// JavaScript ESM, tests/agent-batch-upload.test.mjs, Node.js 24+, isolated loopback fixture only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, openSync, closeSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('user UUIDs bind to per-user Agent keys and batch asset uploads', { timeout: 90000 }, async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'muguang-batch-'));
  const envFile = path.join(temp, 'fixture.env');
  writeFileSync(envFile, '', { mode: 0o600 });
  const port = await freePort();
  const logFile = path.join(temp, 'server.log');
  const logFd = openSync(logFile, 'w');
  const child = fork(path.join(root, 'server/index.js'), [], {
    cwd: root,
    env: {
      ...process.env, APP_ENV_FILE: envFile, APP_DATA_HOME: temp,
      DATA_DIR: path.join(temp, 'data'), STORAGE_DIR: path.join(temp, 'storage'),
      APP_PORT: String(port), APP_HOST: '127.0.0.1',
      APP_SECRET: 'isolated-batch-test-secret-with-at-least-32-characters',
      APP_ADMIN_EMAIL: 'owner@test.local', APP_ADMIN_PASSWORD: 'fixture-admin-password-123',
      APP_DEMO_NAME: '演示创作者', APP_DEMO_EMAIL: 'demo@test.local', APP_DEMO_PASSWORD: 'fixture-demo-password-123',
      SEED_DEMO: '1', DISABLE_WORKERS: '1', RETENTION_DISABLED: '1',
      OUTBOUND_PROXY: '', SEEDANCE_API_KEY: '', LLM_API_KEY: '', NODE_ENV: 'test'
    },
    stdio: ['ignore', logFd, logFd, 'ipc']
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    closeSync(logFd);
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const base = `http://127.0.0.1:${port}`;
  let started = false;
  for (let i = 0; i < 450; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) { started = true; break; }
    } catch {}
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(started, true, readFileSync(logFile, 'utf8'));

  let adminToken = '';
  async function request(route, { method = 'GET', body, token = adminToken, headers = {} } = {}) {
    const response = await fetch(base + route, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { response, json: await response.json() };
  }

  const login = await request('/api/auth/login', {
    method: 'POST', body: { email: 'owner@test.local', password: 'fixture-admin-password-123' }
  });
  assert.equal(login.response.status, 200);
  adminToken = login.json.token;
  assert.match(login.json.user.uuid, /^[1-9][0-9]{3}$/);
  const me = await request('/api/auth/me');
  assert.equal(me.json.user.uuid, login.json.user.uuid);
  const demoLogin = await request('/api/auth/login', {
    method: 'POST', body: { email: 'demo@test.local', password: 'fixture-demo-password-123' }
  });
  assert.equal(demoLogin.response.status, 200);
  assert.equal(demoLogin.json.user.name, '演示创作者');
  assert.equal(demoLogin.json.user.role, 'creator');
  assert.match(demoLogin.json.user.uuid, /^[1-9][0-9]{3}$/);

  const userPayload = {
    name: '批量创作者', email: 'creator@test.local', password: 'fixture-creator-password-123',
    role: 'creator', credits: 1000
  };
  for (const uuid of ['abc', '123', '123456789', '4293a', '用户一二', '2014aa1c-90b9-44e7-8d4e-2960f478ce10']) {
    const bad = await request('/api/admin/users', { method: 'POST', body: { ...userPayload, email: `bad-${Math.random()}@test.local`, uuid } });
    assert.equal(bad.response.status, 400, `invalid UUID accepted: ${uuid}`);
    assert.match(bad.json.error, /4–8/);
  }
  const creator = await request('/api/admin/users', { method: 'POST', body: { ...userPayload, uuid: ' 4293 ' } });
  assert.equal(creator.response.status, 201);
  assert.equal(creator.json.user.uuid, '4293', 'four-digit user ID is accepted');
  const duplicate = await request('/api/admin/users', {
    method: 'POST', body: { ...userPayload, email: 'duplicate@test.local', uuid: '4293' }
  });
  assert.equal(duplicate.response.status, 409);
  const autoUser = await request('/api/admin/users', {
    method: 'POST', body: { ...userPayload, name: '自动 ID', email: 'auto@test.local' }
  });
  assert.equal(autoUser.response.status, 201);
  assert.notEqual(autoUser.json.user.uuid, creator.json.user.uuid);
  assert.match(autoUser.json.user.uuid, /^[1-9][0-9]{3}$/);
  assert.equal((await request(`/api/admin/users/${autoUser.json.user.id}`, { method: 'PATCH', body: { uuid: 'abc' } })).response.status, 400);
  assert.equal((await request(`/api/admin/users/${autoUser.json.user.id}`, { method: 'PATCH', body: { uuid: '4293' } })).response.status, 409);
  const patchedUser = await request(`/api/admin/users/${autoUser.json.user.id}`, { method: 'PATCH', body: { uuid: ' 8821 ' } });
  assert.equal(patchedUser.response.status, 200);
  assert.equal(patchedUser.json.user.uuid, '8821');

  const project = await request('/api/projects', { method: 'POST', body: { title: '批量上传验收项目' } });
  assert.equal(project.response.status, 201);
  const projectId = project.json.project.id;

  const creatorLogin = await request('/api/auth/login', {
    method: 'POST', body: { email: userPayload.email, password: userPayload.password }
  });
  assert.equal(creatorLogin.response.status, 200);
  const creatorToken = creatorLogin.json.token;
  assert.equal((await request('/api/agent-keys', { token: creatorToken })).json.userUuid, '4293');
  const creatorKey = await request('/api/agent-keys', {
    method: 'POST', token: creatorToken, body: { name: '批量上传创作者', scopes: ['read', 'write'] }
  });
  assert.equal(creatorKey.response.status, 201);
  assert.equal(creatorKey.json.key.userId, creator.json.user.id);
  assert.equal(creatorKey.json.key.userUuid, '4293');
  const creatorTokenKey = creatorKey.json.token;
  assert.match(creatorTokenKey, /^mgk_/);
  const capabilities = await request('/api/agent/v1/capabilities', { token: creatorTokenKey });
  assert.equal(capabilities.json.userUuid, '4293');

  const delegatedKey = await request('/api/admin/agent-keys', {
    method: 'POST', body: { userId: autoUser.json.user.id, name: '管理员代发 Key', scopes: ['read', 'write'] }
  });
  assert.equal(delegatedKey.response.status, 201);
  assert.equal(delegatedKey.json.key.userId, autoUser.json.user.id);
  assert.equal(delegatedKey.json.key.userUuid, '8821');
  const userTwoKey = delegatedKey.json.token;
  const readOnlyKey = await request('/api/agent-keys', {
    method: 'POST', token: creatorToken, body: { name: '只读', scopes: ['read'] }
  });
  assert.equal(readOnlyKey.response.status, 201);

  function batchForm(files, { category = 'character', targetProjectId = projectId } = {}) {
    const form = new FormData();
    for (const [name, bytes = PNG_1X1, type = 'image/png'] of files) {
      form.append('files', new Blob([bytes], { type }), name);
    }
    if (targetProjectId) form.append('projectId', String(targetProjectId));
    form.append('category', category);
    form.append('tags', '批量，回归测试');
    form.append('description', 'Agent 批量上传回归测试');
    return form;
  }
  async function uploadBatch(token, form, idempotencyKey) {
    const headers = { Authorization: `Bearer ${token}` };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const response = await fetch(`${base}/api/agent/v1/assets/batch`, { method: 'POST', headers, body: form });
    return { response, json: await response.json() };
  }

  const uri = (id) => `/api/agent/v1/assets?projectId=${projectId}&category=${id}&type=image`;
  assert.equal((await request(uri('character'), { token: creatorTokenKey })).json.assets.length, 0);
  const uploadsDir = path.join(temp, 'storage', 'uploads');
  const uploadsBefore = existsSync(uploadsDir) ? readdirSync(uploadsDir).length : 0;

  const first = await uploadBatch(
    creatorTokenKey,
    batchForm([['陈大锁_12岁_三视图.png', PNG_1X1], ['陈大锁_25岁_三视图.png', PNG_1X1]]),
    'batch-upload-0001'
  );
  assert.equal(first.response.status, 201);
  assert.equal(first.json.uploaded, 2);
  assert.equal(first.json.failed, 0);
  assert.equal(first.json.assets.length, 2);
  assert.deepEqual(first.json.assets.map((asset) => asset.name), ['陈大锁_12岁_三视图', '陈大锁_25岁_三视图']);
  assert.notEqual(first.json.assets[0].id, first.json.assets[1].id);
  for (const asset of first.json.assets) {
    assert.equal(asset.projectId, projectId);
    assert.equal(asset.projectTitle, '批量上传验收项目');
    assert.equal(asset.category, 'character');
    assert.equal(asset.type, 'image');
    assert.equal(asset.createdBy, creator.json.user.id);
    assert.equal(asset.width, 1);
    assert.equal(asset.height, 1);
    assert.equal(asset.size, PNG_1X1.length);
    assert.deepEqual(asset.tags, ['批量', '回归测试']);
    assert.equal(asset.description, 'Agent 批量上传回归测试');
    assert.match(asset.filePath, /^\/media\/uploads\//);
    const media = await fetch(base + asset.filePath);
    assert.equal(media.status, 200);
    assert.deepEqual(Buffer.from(await media.arrayBuffer()), PNG_1X1);
  }
  assert.equal((await request(uri('character'), { token: creatorTokenKey })).json.assets.length, 2);
  assert.equal(readdirSync(uploadsDir).length, uploadsBefore + 2);

  const replay = await uploadBatch(
    creatorTokenKey,
    batchForm([['陈大锁_12岁_三视图.png', PNG_1X1], ['陈大锁_25岁_三视图.png', PNG_1X1]]),
    'batch-upload-0001'
  );
  assert.equal(replay.response.status, 201);
  assert.equal(replay.response.headers.get('idempotency-replayed'), 'true');
  assert.deepEqual(replay.json, first.json);
  assert.equal((await request(uri('character'), { token: creatorTokenKey })).json.assets.length, 2);

  const conflict = await uploadBatch(
    creatorTokenKey,
    batchForm([['不同文件.png', PNG_1X1]]),
    'batch-upload-0001'
  );
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.json.code, 'idempotency_conflict');
  assert.equal((await request(uri('character'), { token: creatorTokenKey })).json.assets.length, 2);
  assert.equal(readdirSync(uploadsDir).length, uploadsBefore + 2, 'conflicting replay cleans temporary uploads');

  const denied = await uploadBatch(readOnlyKey.json.token, batchForm([['拒绝.png', PNG_1X1]]), 'readonly-batch-0001');
  assert.equal(denied.response.status, 403);
  assert.equal(denied.json.code, 'insufficient_scope');
  assert.equal((await request(uri('character'), { token: creatorTokenKey })).json.assets.length, 2);

  const secondUser = await uploadBatch(
    userTwoKey,
    batchForm([['花子屋梅饼盒.png', PNG_1X1]], { category: 'prop' }),
    'user-two-batch-0001'
  );
  assert.equal(secondUser.response.status, 201);
  assert.equal(secondUser.json.assets.length, 1);
  assert.equal(secondUser.json.assets[0].name, '花子屋梅饼盒');
  assert.equal(secondUser.json.assets[0].createdBy, autoUser.json.user.id, 'asset ownership follows the key owner, not another user');
  assert.equal(secondUser.json.assets[0].category, 'prop');
  assert.equal((await request(uri('prop'), { token: userTwoKey })).json.assets.length, 1);

  const badCategory = await uploadBatch(creatorTokenKey, batchForm([['坏分类.png', PNG_1X1]], { category: 'not-a-category' }), 'bad-category-0001');
  assert.equal(badCategory.response.status, 400);
  assert.equal(readdirSync(uploadsDir).length, uploadsBefore + 3, 'rejected batch removes all temporary files');
  const missingFiles = await uploadBatch(creatorTokenKey, (() => {
    const form = new FormData();
    form.append('projectId', String(projectId));
    form.append('category', 'scene');
    return form;
  })(), 'missing-files-0001');
  assert.equal(missingFiles.response.status, 400);
  assert.equal(readdirSync(uploadsDir).length, uploadsBefore + 3);

  const singleForm = new FormData();
  singleForm.append('file', new Blob([PNG_1X1], { type: 'image/png' }), '单文件回归.png');
  singleForm.append('projectId', String(projectId));
  singleForm.append('category', 'scene');
  const singleResponse = await fetch(`${base}/api/assets`, {
    method: 'POST', headers: { Authorization: `Bearer ${creatorToken}` }, body: singleForm
  });
  assert.equal(singleResponse.status, 201);
  const singleAsset = (await singleResponse.json()).asset;
  assert.equal(singleAsset.name, '单文件回归');
  assert.equal(singleAsset.category, 'scene');
  assert.equal(singleAsset.createdBy, creator.json.user.id);
  assert.equal(singleAsset.projectId, projectId);

  const spec = await request('/api/openapi.json', { token: '' });
  assert.ok(spec.json.paths['/assets/batch'].post);
  assert.equal(spec.json.paths['/assets/batch'].post.requestBody.content['multipart/form-data'].schema.properties.files.maxItems, 50);
});
