// JavaScript ESM, scripts/agent-common.mjs, Node.js 24+, Windows/macOS/Linux.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_NAMES = new Set([
  'MUGUANG_URL', 'MUGUANG_API_KEY', 'MUGUANG_TIMEOUT_MS', 'MUGUANG_MAX_INPUT_BYTES',
  'MUGUANG_MAX_RESPONSE_BYTES', 'MUGUANG_PORT', 'APP_PORT', 'PORT', 'APP_DATA_HOME',
  'DATA_DIR', 'STORAGE_DIR', 'DB_FILE', 'APP_ENV_FILE'
]);

export function isMain(url) {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(url);
}

export function loadSettings(envFile) {
  const source = envFile || process.env.APP_ENV_FILE || path.join(ROOT, '.env');
  const result = {};
  if (fs.existsSync(source)) {
    if (fs.statSync(source).size > 1024 * 1024) throw new Error('应用 .env 文件超过 1 MiB');
    const parsed = parseEnv(fs.readFileSync(source, 'utf8').replace(/^\uFEFF/, ''));
    for (const [key, value] of Object.entries(parsed)) if (ENV_NAMES.has(key)) result[key] = value;
  } else if (envFile || process.env.APP_ENV_FILE) {
    throw new Error('指定的应用 .env 文件不存在');
  }
  for (const key of ENV_NAMES) if (process.env[key] !== undefined) result[key] = process.env[key];
  result.APP_ENV_FILE = path.resolve(source);
  return result;
}

export function parseOptions(argv, valueNames, booleanNames = []) {
  const values = new Set(valueNames);
  const booleans = new Set([...booleanNames, 'help']);
  const result = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '-h') { result.help = true; continue; }
    if (!arg.startsWith('--')) throw new Error('参数必须使用 --选项 格式');
    const equal = arg.indexOf('=');
    const key = arg.slice(2, equal < 0 ? undefined : equal);
    if (Object.hasOwn(result, key)) throw new Error(`重复选项 --${key}`);
    if (booleans.has(key)) {
      if (equal >= 0) throw new Error(`--${key} 不接受值`);
      result[key] = true;
    } else if (values.has(key)) {
      const value = equal >= 0 ? arg.slice(equal + 1) : argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`--${key} 需要值`);
      result[key] = value;
    } else throw new Error('未知命令行选项，请使用 --help');
  }
  return result;
}

export function integerSetting(value, fallback, min, max, label) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${label} 必须在 ${min}–${max} 之间`);
  return number;
}

export function normalizeStudioUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('MUGUANG_URL 必须是完整 HTTP(S) 地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('MUGUANG_URL 仅接受不含凭据、查询和片段的 HTTP(S) 地址');
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/api\/agent\/v1$/, '') || '/';
  return url.href.replace(/\/+$/, '');
}

export function studioUrl(settings, override, dataHome) {
  if (override || settings.MUGUANG_URL) return normalizeStudioUrl(override || settings.MUGUANG_URL);
  const portableHome = path.basename(ROOT).toLowerCase() === 'app' && fs.existsSync(path.join(path.dirname(ROOT), 'node', 'node.exe'))
    ? path.join(path.dirname(ROOT), 'runtime') : null;
  const homes = [dataHome, settings.APP_DATA_HOME, portableHome, path.join(ROOT, 'runtime')].filter(Boolean);
  let recordedPort;
  for (const home of homes) {
    if (!runningRuntime(home)) continue;
    try {
      const port = Number(fs.readFileSync(path.join(home, 'run', 'server.port'), 'utf8').trim());
      if (Number.isSafeInteger(port) && port > 0 && port <= 65535) { recordedPort = port; break; }
    } catch {}
  }
  return normalizeStudioUrl(`http://127.0.0.1:${settings.MUGUANG_PORT || recordedPort || settings.APP_PORT || settings.PORT || 8787}`);
}

export function isLoopbackUrl(value) {
  const host = new URL(value).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);
}

export function redact(value, secrets = []) {
  let text = String(value);
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]');
  return text.replace(/\bmgk_[A-Za-z0-9_-]+/g, '[REDACTED]');
}

export function defaultSecretPath(filename) {
  const home = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'MuguangStudio')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'muguang-studio');
  return path.join(home, filename);
}

function repositoryRoot() {
  let current = ROOT;
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function prepareSecretOutput(value, force = false) {
  const requested = path.resolve(value);
  const repo = repositoryRoot();
  if (repo && inside(fs.realpathSync(repo), requested)) throw new Error('含 API Key 的文件必须保存到仓库目录之外');
  fs.mkdirSync(path.dirname(requested), { recursive: true, mode: 0o700 });
  const destination = path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
  if (repo && inside(fs.realpathSync(repo), destination)) throw new Error('含 API Key 的文件必须保存到仓库目录之外');
  if (fs.existsSync(destination)) {
    if (!force) throw new Error('输出文件已存在，使用 --force 才允许覆盖');
    const stat = fs.lstatSync(destination);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('输出目标必须是普通文件，不可使用符号链接');
  } else {
    try {
      if (fs.lstatSync(destination).isSymbolicLink()) throw new Error('输出目标不可使用符号链接');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return destination;
}

export function writeSecretJson(destination, data, force = false) {
  const output = prepareSecretOutput(destination, force);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  if (!force) {
    const descriptor = fs.openSync(output, 'wx', 0o600);
    try { fs.fchmodSync(descriptor, 0o600); fs.writeFileSync(descriptor, content, 'utf8'); }
    finally { fs.closeSync(descriptor); }
  } else {
    const temporary = `${output}.${process.pid}.${Date.now()}.tmp`;
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.fchmodSync(descriptor, 0o600);
      fs.writeFileSync(descriptor, content, 'utf8');
      fs.closeSync(descriptor);
      fs.renameSync(temporary, output);
    } catch (error) {
      try { fs.closeSync(descriptor); } catch {}
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
  }
  return output;
}

function existingDatabase(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function runningRuntime(home) {
  try {
    const pid = Number(fs.readFileSync(path.join(home, 'run', 'server.pid'), 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}

export function locateDatabase(settings, dataHome) {
  let home;
  let file;
  if (dataHome) {
    home = path.resolve(dataHome);
    file = path.join(home, 'data', 'muguang.db');
  } else if (settings.DB_FILE) {
    file = path.resolve(settings.DB_FILE);
    home = settings.APP_DATA_HOME ? path.resolve(settings.APP_DATA_HOME) : path.dirname(path.dirname(file));
  } else if (settings.DATA_DIR || settings.APP_DATA_HOME) {
    home = path.resolve(settings.APP_DATA_HOME || path.dirname(path.resolve(settings.DATA_DIR)));
    file = path.join(path.resolve(settings.DATA_DIR || path.join(home, 'data')), 'muguang.db');
  } else {
    const portableHome = path.join(path.dirname(ROOT), 'runtime');
    const shellHome = path.join(ROOT, 'runtime');
    const isPortable = path.basename(ROOT).toLowerCase() === 'app' && fs.existsSync(path.join(path.dirname(ROOT), 'node', 'node.exe'));
    if (isPortable) home = portableHome;
    else if (runningRuntime(shellHome)) home = shellHome;
    else {
      const homes = [ROOT, shellHome].filter((candidate) => existingDatabase(path.join(candidate, 'data', 'muguang.db')));
      if (homes.length > 1) throw new Error('发现多个本机数据库，请用 --data-home 或 APP_DATA_HOME 指定当前服务的数据目录');
      home = homes[0] || ROOT;
    }
    file = path.join(home, 'data', 'muguang.db');
  }
  if (!existingDatabase(file)) throw new Error('本机数据库不存在，请先启动 Studio 初始化，或显式设置 --data-home / APP_DATA_HOME / DB_FILE');
  fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
  return { file: path.resolve(file), home: path.resolve(home) };
}

export async function openLocalKeyStore(settings, { user = 'admin', dataHome } = {}) {
  const location = locateDatabase(settings, dataHome);
  const { DatabaseSync } = await import('node:sqlite');
  const probe = new DatabaseSync(location.file, { readOnly: true });
  try {
    if (!probe.prepare("SELECT COUNT(*) AS count FROM users WHERE status = 'active'").get().count) {
      throw new Error('本机数据库尚未初始化账号，请先启动 Studio');
    }
  } finally { probe.close(); }
  process.env.APP_ENV_FILE = settings.APP_ENV_FILE;
  process.env.APP_DATA_HOME = location.home;
  process.env.DATA_DIR = path.dirname(location.file);
  process.env.STORAGE_DIR = settings.STORAGE_DIR || path.join(location.home, 'storage');
  process.env.DB_FILE = location.file;
  const { db, one } = await import('../server/db.js');
  try {
    const row = user === 'admin'
      ? one("SELECT id, name, email, role FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id LIMIT 1")
      : /^\d+$/.test(user)
        ? one("SELECT id, name, email, role FROM users WHERE id = ? AND status = 'active'", Number(user))
        : one("SELECT id, name, email, role FROM users WHERE (email = ? OR name = ?) AND status = 'active' ORDER BY id LIMIT 1", user, user);
    if (!row) throw new Error('未找到指定的启用账号，默认 admin 选择首个启用管理员');
    const { createAgentKey, listAgentKeys, revokeAgentKey } = await import('../server/agentAuth.js');
    return {
      user: row,
      create: (options) => createAgentKey({ ...options, userId: row.id }),
      list: () => listAgentKeys(row.id),
      revoke(id) {
        if (!one('SELECT id FROM agent_keys WHERE id = ? AND user_id = ?', id, row.id)) throw new Error('指定账号下不存在此 API Key');
        return revokeAgentKey(id);
      },
      close: () => db.close()
    };
  } catch (error) { db.close(); throw error; }
}

export function scopesFromOptions(options) {
  if (options['read-only'] && options['allow-generation']) throw new Error('--read-only 与 --allow-generation 不能同时使用');
  return options['read-only'] ? ['read'] : ['read', 'write', ...(options['allow-generation'] ? ['generate'] : [])];
}
