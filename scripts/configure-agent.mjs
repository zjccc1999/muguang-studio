// JavaScript ESM, scripts/configure-agent.mjs, Node.js 24+, private MCP configuration writer.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, defaultSecretPath, isLoopbackUrl, isMain, loadSettings, openLocalKeyStore, parseOptions, prepareSecretOutput, redact, scopesFromOptions, studioUrl, writeSecretJson } from './agent-common.mjs';

const HELP = `生成可导入 Agent 平台的 mcpServers JSON，不读取 DSH 或其他应用凭据。
  node scripts/configure-agent.mjs [--output FILE] [--url URL]
  --allow-generation       新建 key 加入 generate 权限，默认只有 read+write
  --read-only              新建 key 仅允许 read
  --user admin|ID|EMAIL    本机账号，默认首个启用管理员
  --data-home DIR         运行中 Studio 的数据根目录
  --cookie-file FILE      使用自备 Studio 管理员 Cookie 在服务器创建 key
  --env-file FILE         指定应用 .env，已有环境变量优先
  --name NAME             新建 API Key 名称
  --force                 允许覆盖指定输出文件
已有 MUGUANG_API_KEY 时复用该 key，权限不会被修改。
配置保存至用户配置目录，拒绝把 secret 写入源码仓库。`;

async function createRemoteKey(base, cookieFile, options, scopes) {
  if (fs.statSync(cookieFile).size > 16384) throw new Error('Cookie 文件超过上限');
  const cookie = fs.readFileSync(cookieFile, 'utf8').trim();
  if (!/(?:^|;\s*)mg_token=[^;\s]+/.test(cookie) || /[\r\n]/.test(cookie)) throw new Error('Cookie 文件必须含单行 mg_token=... Cookie 请求头值');
  const response = await fetch(`${base}/api/admin/agent-keys`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ name: options.name || 'MCP integration', scopes }),
    redirect: 'manual', signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`管理员 API 创建 key 失败，HTTP ${response.status}`); }
  if (!/^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw new Error('管理员 API 未返回 JSON');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) { await reader.cancel(); throw new Error('管理员 API 响应超过上限'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  let result;
  try { result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw new Error('管理员 API 返回了无效 JSON'); }
  if (!/^mgk_[A-Za-z0-9_-]{16,124}$/.test(result.token || '') || result.token.length > 128) throw new Error('管理员 API 未返回有效 Agent API Key');
  if (!result.key || !/^ak_[a-f0-9]{24}$/.test(result.key.id || '') || !Array.isArray(result.key.scopes)) throw new Error('管理员 API 未返回有效 key 元数据');
  return result;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv, ['output', 'url', 'user', 'data-home', 'env-file', 'name', 'cookie-file'], ['force', 'allow-generation', 'read-only']);
  if (options.help) { process.stdout.write(`${HELP}\n`); return; }
  const settings = loadSettings(options['env-file']);
  const base = studioUrl(settings, options.url, options['data-home']);
  const output = prepareSecretOutput(options.output || defaultSecretPath('mcp-config.json'), options.force);
  const scopes = scopesFromOptions(options);
  let token = settings.MUGUANG_API_KEY || '';
  if (token && (!/^mgk_[A-Za-z0-9_-]{16,124}$/.test(token) || token.length > 128)) throw new Error('MUGUANG_API_KEY 格式无效');
  let store;
  let created;
  try {
    if (!token) {
      if (options['cookie-file']) created = await createRemoteKey(base, options['cookie-file'], options, scopes);
      else {
        if (!isLoopbackUrl(base)) throw new Error('远程服务请显式提供 MUGUANG_API_KEY 或 --cookie-file，本机 CLI 只管理本机数据库');
        store = await openLocalKeyStore(settings, { user: options.user || 'admin', dataHome: options['data-home'] });
        created = store.create({ name: options.name || 'MCP integration', scopes });
      }
      token = created.token;
    }
    const config = { mcpServers: { 'muguang-studio': { command: process.execPath, args: [path.join(ROOT, 'scripts', 'agent-mcp.mjs')], env: { MUGUANG_URL: base, MUGUANG_API_KEY: token } } } };
    try { writeSecretJson(output, config, options.force); }
    catch (error) {
      if (store && created) store.revoke(created.key.id);
      if (created && !store) process.stderr.write('[configure-agent] 配置写入失败，刚创建的远程 key 请在 Studio 管理员界面撤销\n');
      throw error;
    }
    process.stdout.write(`${JSON.stringify({ output, command: process.execPath, adapter: path.join(ROOT, 'scripts', 'agent-mcp.mjs'), ...(created ? { keyId: created.key.id, scopes: created.key.scopes } : { reusedKey: true, scopes: 'unchanged' }) }, null, 2)}\n`);
  } finally { store?.close(); }
}

if (isMain(import.meta.url)) main().catch((error) => { process.stderr.write(`[configure-agent] ${redact(error.message)}\n`); process.exitCode = 1; });
