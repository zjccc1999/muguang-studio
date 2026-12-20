// JavaScript ESM, scripts/agent-cli.mjs, Node.js 24+, local database key management.
import { defaultSecretPath, isMain, loadSettings, openLocalKeyStore, parseOptions, prepareSecretOutput, redact, scopesFromOptions, writeSecretJson } from './agent-common.mjs';

export const HELP = `本机 Agent API Key 管理，需要当前 OS 账号可读写 Studio 数据库。
  node scripts/agent-cli.mjs create [--output FILE] [--allow-generation | --read-only]
  node scripts/agent-cli.mjs list
  node scripts/agent-cli.mjs revoke --id KEY_ID
共用选项 --user admin|ID|EMAIL|NAME --data-home DIR --env-file FILE
创建选项 --name NAME --expires-at ISO_DATE --force
默认创建 read+write key。完整 token 仅写入 0600 文件，终端仅输出元数据。
此 CLI 只能由本机文件访问启动，服务器没有远程执行此 CLI 的接口。`;

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  const options = parseOptions(argv.slice(1), ['output', 'user', 'data-home', 'env-file', 'name', 'expires-at', 'id'], ['force', 'allow-generation', 'read-only']);
  if (options.help || command === '--help' || command === '-h') { process.stdout.write(`${HELP}\n`); return; }
  if (!['create', 'list', 'revoke'].includes(command)) throw new Error('命令应为 create、list 或 revoke，请使用 --help');
  const scopes = scopesFromOptions(options);
  const settings = loadSettings(options['env-file']);
  const output = command === 'create' ? prepareSecretOutput(options.output || defaultSecretPath('agent-key.local.json'), options.force) : null;
  if (command === 'revoke' && !/^ak_[a-f0-9]{24}$/.test(options.id || '')) throw new Error('revoke 需要 --id ak_...');
  const store = await openLocalKeyStore(settings, { user: options.user || 'admin', dataHome: options['data-home'] });
  try {
    if (command === 'list') { process.stdout.write(`${JSON.stringify({ keys: store.list() }, null, 2)}\n`); return; }
    if (command === 'revoke') { process.stdout.write(`${JSON.stringify({ ok: store.revoke(options.id), id: options.id })}\n`); return; }
    const created = store.create({ name: options.name || 'Agent integration', scopes, expiresAt: options['expires-at'] || null });
    try {
      writeSecretJson(output, created, options.force);
    } catch (error) { store.revoke(created.key.id); throw error; }
    process.stdout.write(`${JSON.stringify({ key: created.key, tokenFile: output }, null, 2)}\n`);
  } finally { store.close(); }
}

if (isMain(import.meta.url)) main().catch((error) => { process.stderr.write(`[agent-cli] ${redact(error.message)}\n`); process.exitCode = 1; });
