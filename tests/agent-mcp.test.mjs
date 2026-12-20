// JavaScript ESM, tests/agent-mcp.test.mjs, Node.js 24+, loopback-only mock API tests.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { AGENT_TOOLS, TASK_SCHEMAS } from '../server/agentContract.js';
import { createAdapter, runMcp } from '../scripts/agent-mcp.mjs';
import { locateDatabase, prepareSecretOutput, studioUrl } from '../scripts/agent-common.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = `mgk_${'mock'.repeat(10)}`;
const IMAGE_ARGS = { channelId: 1, modelKey: 'mock-image', prompt: 'local mock', resolution: '1K', ratio: '1:1', confirmSpend: true, idempotencyKey: 'mock-image-0001' };

async function mockApi(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const entry = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
      requests.push(entry);
      res.setHeader('Content-Type', 'application/json');
      if (handler) await handler(entry, res);
      else res.end(JSON.stringify({ ok: true, projects: [{ id: 7, title: 'mock' }] }));
    } catch (error) {
      if (!res.headersSent) res.statusCode = 500;
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { requests, base: `http://127.0.0.1:${server.address().port}` };
}

function adapter(base, extra = {}) {
  return createAdapter({ MUGUANG_URL: base, MUGUANG_API_KEY: TOKEN, ...extra });
}

async function call(client, name, args = {}) {
  const response = await client.dispatch({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name, arguments: args } });
  return response.result;
}

function failure(result) {
  assert.equal(result.isError, true);
  return JSON.parse(result.content[0].text).error;
}

function command(script, args, env = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env };
    for (const key of ['MUGUANG_API_KEY', 'MUGUANG_URL', 'APP_ENV_FILE', 'DB_FILE', 'APP_DATA_HOME', 'DATA_DIR', 'STORAGE_DIR']) delete childEnv[key];
    const child = spawn(process.execPath, [path.isAbsolute(script) ? script : path.join(ROOT, 'scripts', script), ...args], {
      cwd: os.tmpdir(), env: { ...childEnv, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'muguang-agent-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function emptyEnvironmentFile(directory) {
  const file = path.join(directory, '.env');
  fs.writeFileSync(file, '', { mode: 0o600 });
  return file;
}

function seedLocalUser(directory) {
  const data = path.join(directory, 'data');
  fs.mkdirSync(data, { recursive: true });
  const file = path.join(data, 'muguang.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'creator', status TEXT NOT NULL DEFAULT 'active',
    credits INTEGER NOT NULL DEFAULT 20000, avatar_color TEXT NOT NULL DEFAULT '#4263ff',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_login_at TEXT, last_login_ip TEXT NOT NULL DEFAULT ''
  );`);
  db.prepare("INSERT INTO users (name,email,password_hash,role,created_at,updated_at) VALUES ('Fixture','admin@fixture.invalid','unused','admin','2026-01-01','2026-01-01')").run();
  db.close();
  return file;
}

test('initialize, ping and 12 shared tools work without HTTP calls', async (t) => {
  const mock = await mockApi(t);
  const client = adapter(mock.base);
  const init = await client.dispatch({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'fixture', version: '1' }, capabilities: {} } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'muguang-studio');
  const tools = await client.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(tools.result.tools.length, 12);
  assert.deepEqual(tools.result.tools.map((tool) => tool.name), AGENT_TOOLS.map((tool) => tool.name));
  assert.ok(tools.result.tools.every((tool) => tool.inputSchema.additionalProperties === false));
  assert.deepEqual((await client.dispatch({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
  assert.equal(await client.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await client.dispatch({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'studio_generate_image', arguments: IMAGE_ARGS } }), null);
  assert.equal(mock.requests.length, 0);
});

test('read tools send Bearer key to versioned API with exact path and query', async (t) => {
  const mock = await mockApi(t);
  const client = adapter(`${mock.base}/api/agent/v1/`);
  assert.equal((await call(client, 'studio_list_projects')).isError, false);
  assert.equal((await call(client, 'studio_get_project', { id: '7' })).isError, false);
  assert.equal((await call(client, 'studio_list_assets', { projectId: 7, category: 'character', type: 'image' })).isError, false);
  assert.equal((await call(client, 'studio_get_task', { kind: 'image-generations', id: 'img_001' })).isError, false);
  assert.deepEqual(mock.requests.map((request) => request.url), [
    '/api/agent/v1/projects', '/api/agent/v1/projects/7',
    '/api/agent/v1/assets?projectId=7&category=character&type=image', '/api/agent/v1/image-generations/img_001'
  ]);
  assert.ok(mock.requests.every((request) => request.headers.authorization === `Bearer ${TOKEN}` && request.body === null));
});

test('script schema and HTTP body match real server field names', async (t) => {
  const mock = await mockApi(t);
  const args = { id: '7', scriptText: '第一场\n新的剧本', scriptFilename: 'episode-1.txt' };
  assert.deepEqual(TASK_SCHEMAS.script.required, ['scriptText']);
  assert.equal((await call(adapter(mock.base), 'studio_save_script', args)).isError, false);
  assert.equal(mock.requests[0].method, 'PUT');
  assert.equal(mock.requests[0].url, '/api/agent/v1/projects/7/script');
  assert.deepEqual(mock.requests[0].body, { scriptText: args.scriptText, scriptFilename: args.scriptFilename });
});

test('paid calls reject false, missing or incorrectly typed consent and missing keys locally', async (t) => {
  const mock = await mockApi(t);
  const client = adapter(mock.base);
  for (const consent of [false, 'true', 1, null]) {
    const error = failure(await call(client, 'studio_generate_image', { ...IMAGE_ARGS, confirmSpend: consent }));
    assert.ok(['invalid_arguments', 'spend_confirmation_required'].includes(error.code));
  }
  const { confirmSpend, ...withoutConsent } = IMAGE_ARGS;
  assert.equal(failure(await call(client, 'studio_generate_image', withoutConsent)).code, 'invalid_arguments');
  const { idempotencyKey, ...withoutKey } = IMAGE_ARGS;
  assert.equal(failure(await call(client, 'studio_generate_image', withoutKey)).code, 'invalid_arguments');
  assert.equal(failure(await call(client, 'studio_generate_image', { ...IMAGE_ARGS, idempotencyKey: 'short' })).code, 'idempotency_key_required');
  assert.equal(mock.requests.length, 0);
});

test('intentional retries keep idempotency header and payload stable for all paid tools', async (t) => {
  const submissions = new Map();
  let jobs = 0;
  const mock = await mockApi(t, (request, response) => {
    const key = request.headers['idempotency-key'];
    const fingerprint = JSON.stringify({ url: request.url, body: request.body });
    if (!submissions.has(key)) submissions.set(key, { fingerprint, id: `mock_${++jobs}`, status: 'queued' });
    const previous = submissions.get(key);
    if (previous.fingerprint !== fingerprint) { response.statusCode = 409; response.end(JSON.stringify({ error: 'conflict', code: 'idempotency_conflict' })); return; }
    response.end(JSON.stringify({ generation: { id: previous.id, status: previous.status } }));
  });
  const client = adapter(mock.base);
  const first = await call(client, 'studio_generate_image', IMAGE_ARGS);
  const replay = await call(client, 'studio_generate_image', Object.fromEntries(Object.entries(IMAGE_ARGS).reverse()));
  assert.deepEqual(first, replay);
  assert.equal(jobs, 1);
  assert.equal(failure(await call(client, 'studio_generate_image', { ...IMAGE_ARGS, prompt: 'changed' })).code, 'idempotency_conflict');
  assert.equal((await call(client, 'studio_run_skill', { id: '7', skillKey: 'mock-skill', confirmSpend: true, idempotencyKey: 'mock-skill-0001' })).isError, false);
  assert.equal((await call(client, 'studio_generate_video', {
    channelId: 1, modelKey: 'mock-video', prompt: 'mock', duration: 5, resolution: '720P', ratio: '9:16', mode: 'text',
    confirmSpend: true, idempotencyKey: 'mock-video-0001'
  })).isError, false);
  assert.ok(mock.requests.every((request) => request.headers['idempotency-key'] && !Object.hasOwn(request.body, 'confirmSpend') && !Object.hasOwn(request.body, 'idempotencyKey')));
  assert.equal(jobs, 3);
});

test('schema rejects required, enum, nested enum, path traversal, unknown fields and types before HTTP', async (t) => {
  const mock = await mockApi(t);
  const client = adapter(mock.base);
  const cases = [
    ['studio_get_project', {}], ['studio_get_project', { id: '../admin' }], ['studio_get_project', { id: '.' }],
    ['studio_get_task', { kind: 'admin', id: '1' }], ['studio_list_projects', { token: 'unexpected' }],
    ['studio_list_assets', { projectId: '7' }], ['studio_create_project', { title: 42 }],
    ['studio_generate_image', { ...IMAGE_ARGS, references: [{ assetId: 1, mediaType: 'binary' }] }],
    ['studio_generate_image', { ...IMAGE_ARGS, references: [{}] }],
    ['studio_generate_video', { channelId: 1, modelKey: 'x', prompt: 'x', duration: 5, resolution: '720P', ratio: '9:16', mode: 'invalid', confirmSpend: true, idempotencyKey: 'mock-video-0002' }]
  ];
  for (const [name, args] of cases) assert.equal(failure(await call(client, name, args)).code, 'invalid_arguments');
  assert.equal(failure(await call(client, 'not_a_tool')).code, 'unknown_tool');
  assert.equal(mock.requests.length, 0);
});

test('JSON-RPC boundaries reject batches and malformed requests and ignore notifications', async (t) => {
  const mock = await mockApi(t);
  const client = adapter(mock.base);
  for (const value of [null, [], {}, { jsonrpc: '1.0', method: 'ping', id: 1 }, { jsonrpc: '2.0', method: 'ping', id: {} }]) {
    assert.equal((await client.dispatch(value)).error.code, -32600);
  }
  assert.equal((await client.dispatch({ jsonrpc: '2.0', method: 'unknown', id: 1 })).error.code, -32601);
  assert.equal((await client.dispatch({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: [] })).error.code, -32602);
  assert.equal(await client.dispatch({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }), null);
});

test('HTTP response boundaries cover non-JSON, invalid JSON, scalars, redirects, errors and token redaction', async (t) => {
  const variants = [
    { body: '<html>login</html>', type: 'text/html', expected: 'invalid_response' },
    { body: '{invalid}', type: 'application/json', expected: 'invalid_response' },
    { body: '42', type: 'application/json', expected: 'invalid_response' },
    { body: '{"error":"scope"}', type: 'application/json', status: 403, expected: 'http_error' },
    { body: '{}', type: 'application/json', status: 302, expected: 'redirect_rejected' }
  ];
  for (const variant of variants) {
    const mock = await mockApi(t, (_, response) => {
      response.statusCode = variant.status || 200;
      response.setHeader('Content-Type', variant.type);
      if (variant.status === 302) response.setHeader('Location', 'http://127.0.0.1:1/never');
      response.end(variant.body);
    });
    assert.equal(failure(await call(adapter(mock.base), 'studio_list_projects')).code, variant.expected);
    assert.equal(mock.requests.length, 1);
  }
  const secretMock = await mockApi(t, (_, response) => response.end(JSON.stringify({ message: TOKEN, another: `mgk_${'z'.repeat(40)}` })));
  const safe = await call(adapter(secretMock.base), 'studio_list_projects');
  assert.equal(safe.isError, false);
  assert.ok(!JSON.stringify(safe).includes(TOKEN));
  assert.deepEqual(safe.structuredContent, { message: '[REDACTED]', another: '[REDACTED]' });
  const errorMock = await mockApi(t, (_, response) => {
    response.statusCode = 429;
    response.setHeader('Retry-After', '12');
    response.end(JSON.stringify({ error: `rate ${TOKEN}`, code: 'rate_limited' }));
  });
  const rate = failure(await call(adapter(errorMock.base), 'studio_list_projects'));
  assert.equal(rate.code, 'rate_limited');
  assert.equal(rate.retryAfter, 12);
  assert.ok(!rate.message.includes(TOKEN));
});

test('bounded reader handles declared and streaming oversize bodies, plus timeout', async (t) => {
  for (const streaming of [false, true]) {
    const mock = await mockApi(t, (_, response) => {
      const body = JSON.stringify({ text: 'a'.repeat(1000) });
      if (streaming) { response.write(body.slice(0, 300)); response.end(body.slice(300)); }
      else response.end(body);
    });
    assert.equal(failure(await call(adapter(mock.base, { MUGUANG_MAX_RESPONSE_BYTES: '512' }), 'studio_list_projects')).code, 'response_too_large');
  }
  const slow = await mockApi(t, async (_, response) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    response.end('{}');
  });
  assert.equal(failure(await call(adapter(slow.base, { MUGUANG_TIMEOUT_MS: '15' }), 'studio_list_projects')).code, 'request_timeout');
});

test('stdio supports chunked UTF-8, CRLF, parse errors, input limit recovery and EOF', async (t) => {
  const mock = await mockApi(t);
  const input = new PassThrough();
  let output = '';
  const sink = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } });
  const running = runMcp(input, sink, { MUGUANG_URL: mock.base, MUGUANG_API_KEY: TOKEN, MUGUANG_MAX_INPUT_BYTES: '512' });
  input.write('{malformed}\r\n');
  input.write(`${' '.repeat(700)}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const unicode = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: '中文', params: { name: 'studio_create_project', arguments: { title: '第一集' } } })}\r\n`);
  for (let index = 0; index < unicode.length; index += 2) input.write(unicode.subarray(index, index + 2));
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }));
  await running;
  const replies = output.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(replies.length, 4);
  assert.equal(replies[0].error.code, -32700);
  assert.equal(replies[1].error.code, -32600);
  assert.equal(replies[2].id, '中文');
  assert.equal(replies[3].id, 9);
  assert.equal(mock.requests[0].body.title, '第一集');
});

test('MCP executable stdout contains JSON only when launched from another working directory', async (t) => {
  const directory = tempDirectory(t);
  const envFile = emptyEnvironmentFile(directory);
  const mock = await mockApi(t);
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'agent-mcp.mjs')], {
    cwd: directory, env: { ...process.env, APP_ENV_FILE: envFile, MUGUANG_URL: mock.base, MUGUANG_API_KEY: TOKEN }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout).result.tools.length, 12);
  assert.ok(!stderr.includes(TOKEN));
});

test('configuration uses absolute paths, honors env, protects secrets and requires --force', async (t) => {
  const directory = tempDirectory(t);
  const output = path.join(directory, 'private', 'agent.json');
  const envFile = emptyEnvironmentFile(directory);
  const options = ['--output', output, '--env-file', envFile];
  const env = { MUGUANG_API_KEY: TOKEN, MUGUANG_URL: 'http://127.0.0.1:19321' };
  const first = await command('configure-agent.mjs', options, env);
  assert.equal(first.code, 0, first.stderr);
  assert.ok(!`${first.stdout}${first.stderr}`.includes(TOKEN));
  const config = JSON.parse(fs.readFileSync(output, 'utf8')).mcpServers['muguang-studio'];
  assert.equal(config.command, process.execPath);
  assert.equal(config.args[0], path.join(ROOT, 'scripts', 'agent-mcp.mjs'));
  assert.deepEqual(config.env, env);
  if (process.platform !== 'win32') assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  const previous = fs.readFileSync(output, 'utf8');
  assert.equal((await command('configure-agent.mjs', options, env)).code, 1);
  assert.equal(fs.readFileSync(output, 'utf8'), previous);
  const forced = await command('configure-agent.mjs', [...options, '--force', '--url', 'http://127.0.0.1:19322'], env);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).mcpServers['muguang-studio'].env.MUGUANG_URL, 'http://127.0.0.1:19322');
});

test('configuration loads application .env using env-first precedence without reading unrelated credentials', async (t) => {
  const directory = tempDirectory(t);
  const envFile = path.join(directory, 'settings.env');
  fs.writeFileSync(envFile, `MUGUANG_URL=http://127.0.0.1:1234\nMUGUANG_API_KEY='${TOKEN}'\nDSH_API_KEY=do-not-consume\n`, { mode: 0o600 });
  const output = path.join(directory, 'config.json');
  const result = await command('configure-agent.mjs', ['--env-file', envFile, '--output', output], { MUGUANG_URL: 'http://127.0.0.1:5678' });
  assert.equal(result.code, 0, result.stderr);
  const config = JSON.parse(fs.readFileSync(output, 'utf8')).mcpServers['muguang-studio'];
  assert.equal(config.env.MUGUANG_URL, 'http://127.0.0.1:5678');
  assert.equal(config.env.MUGUANG_API_KEY, TOKEN);
  assert.ok(!JSON.stringify(config).includes('do-not-consume'));
});

test('local CLI requires existing initialized DB and creates, lists, revokes and opts into generate', async (t) => {
  const directory = tempDirectory(t);
  const envFile = emptyEnvironmentFile(directory);
  const home = path.join(directory, 'fixture');
  const missing = await command('agent-cli.mjs', ['create', '--data-home', home, '--env-file', envFile, '--output', path.join(directory, 'missing.json')]);
  assert.equal(missing.code, 1);
  assert.ok(!fs.existsSync(path.join(home, 'data', 'muguang.db')));
  seedLocalUser(home);
  const shared = ['--data-home', home, '--env-file', envFile];
  const tokenFile = path.join(directory, 'key.json');
  const created = await command('agent-cli.mjs', ['create', ...shared, '--output', tokenFile]);
  assert.equal(created.code, 0, created.stderr);
  const secret = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  assert.deepEqual(secret.key.scopes, ['read', 'write']);
  assert.match(secret.token, /^mgk_/);
  assert.ok(!`${created.stdout}${created.stderr}`.includes(secret.token));
  const listed = await command('agent-cli.mjs', ['list', ...shared]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).keys[0].id, secret.key.id);
  assert.ok(!listed.stdout.includes(secret.token));
  const revoked = await command('agent-cli.mjs', ['revoke', ...shared, '--id', secret.key.id]);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.equal(JSON.parse(revoked.stdout).ok, true);
  const configFile = path.join(directory, 'local-config.json');
  const configured = await command('configure-agent.mjs', [...shared, '--output', configFile, '--allow-generation']);
  assert.equal(configured.code, 0, configured.stderr);
  assert.deepEqual(JSON.parse(configured.stdout).scopes, ['read', 'write', 'generate']);
  const defaultConfig = await command('configure-agent.mjs', [...shared, '--output', path.join(directory, 'default-config.json')]);
  assert.equal(defaultConfig.code, 0, defaultConfig.stderr);
  assert.deepEqual(JSON.parse(defaultConfig.stdout).scopes, ['read', 'write']);
  const readOnly = await command('configure-agent.mjs', [...shared, '--read-only', '--output', path.join(directory, 'read-only.json')]);
  assert.equal(readOnly.code, 0, readOnly.stderr);
  assert.deepEqual(JSON.parse(readOnly.stdout).scopes, ['read']);
});

test('administrator-cookie configuration uses explicit cookie only and never exposes returned token', async (t) => {
  const directory = tempDirectory(t);
  const envFile = emptyEnvironmentFile(directory);
  const cookieFile = path.join(directory, 'cookie.txt');
  fs.writeFileSync(cookieFile, 'mg_token=fixture-admin-cookie', { mode: 0o600 });
  const mock = await mockApi(t, (request, response) => {
    assert.equal(request.url, '/api/admin/agent-keys');
    assert.equal(request.headers.cookie, 'mg_token=fixture-admin-cookie');
    assert.equal(request.headers.authorization, undefined);
    assert.deepEqual(request.body.scopes, ['read', 'write']);
    response.statusCode = 201;
    response.end(JSON.stringify({ token: TOKEN, key: { id: `ak_${'1'.repeat(24)}`, scopes: request.body.scopes } }));
  });
  const output = path.join(directory, 'cookie-config.json');
  const result = await command('configure-agent.mjs', ['--url', mock.base, '--env-file', envFile, '--output', output, '--cookie-file', cookieFile]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).mcpServers['muguang-studio'].env.MUGUANG_API_KEY, TOKEN);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(TOKEN));
  assert.ok(!fs.readFileSync(output, 'utf8').includes('fixture-admin-cookie'));
});

test('invalid UTF-8 is rejected without executing a tool and the stream recovers', async (t) => {
  const mock = await mockApi(t);
  const input = new PassThrough();
  let output = '';
  const sink = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } });
  const running = runMcp(input, sink, { MUGUANG_URL: mock.base, MUGUANG_API_KEY: TOKEN });
  input.write(Buffer.from([0xff, 0xfe, 0x0a]));
  input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  await running;
  const messages = output.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(messages[0].error.code, -32700);
  assert.equal(messages[1].id, 1);
  assert.equal(mock.requests.length, 0);
});

test('config secret output rejects repository paths and symlink targets', async (t) => {
  assert.throws(() => prepareSecretOutput(path.join(ROOT, 'agent-config-test.json')), /仓库/);
  const directory = tempDirectory(t);
  const secret = path.join(directory, 'secret.json');
  fs.writeFileSync(secret, '{}', { mode: 0o600 });
  const link = path.join(directory, 'linked.json');
  try { fs.symlinkSync(secret, link); }
  catch (error) { if (error.code === 'EPERM') return; throw error; }
  assert.throws(() => prepareSecretOutput(link, true), /符号链接/);
});

test('database and port discovery honor explicit data home, refuse uninitialized DB and use running launcher port', async (t) => {
  const directory = tempDirectory(t);
  const file = seedLocalUser(directory);
  assert.equal(locateDatabase({ APP_DATA_HOME: directory }).file, file);
  assert.equal(locateDatabase({ DB_FILE: file }).file, file);
  fs.mkdirSync(path.join(directory, 'run'));
  fs.writeFileSync(path.join(directory, 'run', 'server.pid'), String(process.pid));
  fs.writeFileSync(path.join(directory, 'run', 'server.port'), '18799');
  assert.equal(studioUrl({ APP_DATA_HOME: directory, APP_PORT: '8787' }), 'http://127.0.0.1:18799');
  assert.equal(studioUrl({ APP_DATA_HOME: directory, MUGUANG_PORT: '18800' }), 'http://127.0.0.1:18800');
  const uninitialized = path.join(directory, 'uninitialized');
  fs.mkdirSync(path.join(uninitialized, 'data'), { recursive: true });
  fs.writeFileSync(path.join(uninitialized, 'data', 'muguang.db'), '');
  const envFile = emptyEnvironmentFile(directory);
  const result = await command('configure-agent.mjs', ['--data-home', uninitialized, '--env-file', envFile, '--output', path.join(directory, 'invalid.json')]);
  assert.equal(result.code, 1);
  const stat = fs.statSync(path.join(uninitialized, 'data', 'muguang.db'));
  assert.equal(stat.size, 0);
});

test('portable app scripts configure from arbitrary cwd without dependencies and allow runtime output outside repositories', async (t) => {
  const directory = tempDirectory(t);
  const app = path.join(directory, 'app');
  fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(app, 'server'));
  for (const filename of ['agent-common.mjs', 'agent-mcp.mjs', 'configure-agent.mjs']) fs.copyFileSync(path.join(ROOT, 'scripts', filename), path.join(app, 'scripts', filename));
  fs.copyFileSync(path.join(ROOT, 'server', 'agentContract.js'), path.join(app, 'server', 'agentContract.js'));
  const output = path.join(directory, 'runtime', 'mcp-config.json');
  const configured = await command(path.join(app, 'scripts', 'configure-agent.mjs'), ['--output', output], { MUGUANG_API_KEY: TOKEN, MUGUANG_URL: 'http://127.0.0.1:8787' });
  assert.equal(configured.code, 0, configured.stderr);
  const config = JSON.parse(fs.readFileSync(output, 'utf8')).mcpServers['muguang-studio'];
  assert.equal(config.command, process.execPath);
  assert.equal(config.args[0], path.join(app, 'scripts', 'agent-mcp.mjs'));
  assert.equal(fs.existsSync(path.join(app, 'node_modules')), false);
});
