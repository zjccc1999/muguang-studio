import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { DATA_DIR, STORAGE_DIR } from './env.js';
import { dataPath, ensureDir, nowIso, jsonParse, storagePath } from './util.js';
import { createStatementCache } from './query-cache.js';
import { generateUserUuid, isUserUuid } from './userUuid.js';

ensureDir(DATA_DIR);
ensureDir(STORAGE_DIR);
for (const dir of ['uploads', 'outputs', 'thumbs', 'tmp', 'covers', 'audio']) {
  ensureDir(storagePath(dir));
}

const dbFile = process.env.DB_FILE || dataPath('muguang.db');
export const db = new DatabaseSync(dbFile);
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'creator',
  status TEXT NOT NULL DEFAULT 'active',
  credits INTEGER NOT NULL DEFAULT 20000,
  avatar_color TEXT NOT NULL DEFAULT '#4263ff',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT,
  last_login_ip TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'seedance',
  base_url TEXT NOT NULL DEFAULT '',
  api_key_enc TEXT NOT NULL DEFAULT '',
  api_key_hint TEXT NOT NULL DEFAULT '',
  models_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 10,
  concurrency_limit INTEGER NOT NULL DEFAULT 3,
  timeout_seconds INTEGER NOT NULL DEFAULT 1800,
  proxy_url TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  wallet_balance REAL,
  last_test_at TEXT,
  last_test_ok INTEGER,
  last_test_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  synopsis TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '剧情',
  style TEXT NOT NULL DEFAULT '',
  aspect_ratio TEXT NOT NULL DEFAULT '9:16',
  cover_theme TEXT NOT NULL DEFAULT 'midnight',
  cover_asset TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'in_progress',
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, number)
);

CREATE TABLE IF NOT EXISTS shots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  negative_prompt TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'omniref',
  ratio TEXT NOT NULL DEFAULT '9:16',
  duration INTEGER NOT NULL DEFAULT 5,
  resolution TEXT NOT NULL DEFAULT '720P',
  channel_id INTEGER,
  model_id TEXT NOT NULL DEFAULT '',
  voice TEXT NOT NULL DEFAULT '',
  references_json TEXT NOT NULL DEFAULT '[]',
  first_ref_json TEXT NOT NULL DEFAULT '',
  last_ref_json TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(episode_id, code)
);

CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'image',
  category TEXT NOT NULL DEFAULT 'other',
  file_path TEXT NOT NULL,
  thumb_path TEXT NOT NULL DEFAULT '',
  mime TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  duration REAL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  is_system INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS generations (
  id TEXT PRIMARY KEY,
  project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE SET NULL,
  shot_id INTEGER REFERENCES shots(id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL,
  channel_name TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  model_key TEXT NOT NULL DEFAULT '',
  model_name TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'text',
  prompt TEXT NOT NULL DEFAULT '',
  negative_prompt TEXT NOT NULL DEFAULT '',
  duration INTEGER NOT NULL DEFAULT 5,
  resolution TEXT NOT NULL DEFAULT '720P',
  ratio TEXT NOT NULL DEFAULT '9:16',
  references_json TEXT NOT NULL DEFAULT '[]',
  voice TEXT NOT NULL DEFAULT '',
  options_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  progress INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT '排队中',
  provider_task_id TEXT,
  remote_video_url TEXT,
  video_url TEXT,
  local_video_path TEXT,
  thumb_url TEXT,
  error_message TEXT,
  cost_estimate REAL NOT NULL DEFAULT 0,
  actual_cost REAL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  credits_charged INTEGER NOT NULL DEFAULT 0,
  refunded INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER,
  logs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prompt_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '镜头',
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  is_featured INTEGER NOT NULL DEFAULT 0,
  usage_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS image_generations (
  id TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  channel_id INTEGER REFERENCES channels(id) ON DELETE SET NULL,
  channel_name TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  model_key TEXT NOT NULL DEFAULT '',
  model_name TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  resolution TEXT NOT NULL DEFAULT '1K',
  ratio TEXT NOT NULL DEFAULT '1:1',
  output_format TEXT NOT NULL DEFAULT 'png',
  quality TEXT NOT NULL DEFAULT '',
  transparent INTEGER NOT NULL DEFAULT 0,
  references_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'queued',
  progress INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT '排队中',
  provider_task_id TEXT,
  remote_image_url TEXT,
  image_url TEXT,
  local_image_path TEXT,
  thumb_url TEXT,
  width INTEGER,
  height INTEGER,
  error_message TEXT,
  cost_estimate REAL NOT NULL DEFAULT 0,
  actual_cost REAL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  credits_charged INTEGER NOT NULL DEFAULT 0,
  refunded INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER,
  logs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  user_name TEXT NOT NULL DEFAULT '系统',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'openai',
  base_url TEXT NOT NULL DEFAULT '',
  api_key_enc TEXT NOT NULL DEFAULT '',
  api_key_hint TEXT NOT NULL DEFAULT '',
  models_json TEXT NOT NULL DEFAULT '[]',
  default_model TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  temperature REAL NOT NULL DEFAULT 0.7,
  max_tokens INTEGER NOT NULL DEFAULT 32000,
  reasoning_effort TEXT NOT NULL DEFAULT 'low',
  timeout_seconds INTEGER NOT NULL DEFAULT 600,
  notes TEXT NOT NULL DEFAULT '',
  last_test_at TEXT,
  last_test_ok INTEGER,
  last_test_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS script_runs (
  id TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  skill_key TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  instruction TEXT NOT NULL DEFAULT '',
  script_snapshot TEXT NOT NULL DEFAULT '',
  options_json TEXT NOT NULL DEFAULT '{}',
  llm_channel_id INTEGER REFERENCES llm_channels(id) ON DELETE SET NULL,
  llm_model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  stage TEXT NOT NULL DEFAULT '排队中',
  output TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  finish_reason TEXT NOT NULL DEFAULT '',
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  elapsed_ms INTEGER,
  logs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  short_name TEXT NOT NULL DEFAULT '',
  badge TEXT NOT NULL DEFAULT '',
  output_type TEXT NOT NULL DEFAULT 'image',
  tone TEXT NOT NULL DEFAULT 'cobalt',
  description TEXT NOT NULL DEFAULT '',
  task_label TEXT NOT NULL DEFAULT '本次任务',
  task_placeholder TEXT NOT NULL DEFAULT '',
  default_instruction TEXT NOT NULL DEFAULT '',
  fields_json TEXT NOT NULL DEFAULT '[]',
  content TEXT NOT NULL DEFAULT '',
  builtin INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_generations_status ON generations(status);
CREATE INDEX IF NOT EXISTS idx_generations_shot ON generations(shot_id);
CREATE INDEX IF NOT EXISTS idx_generations_project ON generations(project_id);
CREATE INDEX IF NOT EXISTS idx_generations_created ON generations(created_at);
CREATE INDEX IF NOT EXISTS idx_shots_episode ON shots(episode_id);
CREATE INDEX IF NOT EXISTS idx_assets_project ON assets(project_id);
CREATE INDEX IF NOT EXISTS idx_image_generations_status ON image_generations(status);
CREATE INDEX IF NOT EXISTS idx_image_generations_created ON image_generations(created_at);
CREATE INDEX IF NOT EXISTS idx_script_runs_project ON script_runs(project_id);
CREATE INDEX IF NOT EXISTS idx_script_runs_status ON script_runs(status);
CREATE INDEX IF NOT EXISTS idx_shots_episode_order ON shots(episode_id, sort_order, id, status);
CREATE INDEX IF NOT EXISTS idx_generations_shot_status_created_thumb ON generations(shot_id, status, created_at DESC, thumb_url);
CREATE INDEX IF NOT EXISTS idx_generations_project_created ON generations(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_generations_user ON generations(user_id, id);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id, id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at, id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_user_id ON activity_logs(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_script_runs_project_created ON script_runs(project_id, created_at DESC);
`);

function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn('projects', 'script_text', "TEXT NOT NULL DEFAULT ''");
ensureColumn('projects', 'script_filename', "TEXT NOT NULL DEFAULT ''");
ensureColumn('projects', 'script_updated_at', 'TEXT');
ensureColumn('users', 'last_login_ip', "TEXT NOT NULL DEFAULT ''");
ensureColumn('activity_logs', 'ip', "TEXT NOT NULL DEFAULT ''");
ensureColumn('users', 'uuid', 'TEXT');
{
  const rows = db.prepare('SELECT id, uuid FROM users ORDER BY id').all();
  const exists = db.prepare('SELECT id FROM users WHERE uuid = ? AND id != ?');
  const update = db.prepare('UPDATE users SET uuid = ? WHERE id = ?');
  for (const row of rows) {
    if (isUserUuid(row.uuid)) continue;
    const uuid = generateUserUuid({ isTaken: (candidate) => Boolean(exists.get(candidate, row.id)) });
    update.run(uuid, row.id);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_uuid ON users(uuid)');
}

const statementCache = createStatementCache(db, 256);

export function all(sql, ...params) {
  return statementCache.prepare(sql).all(...params).map((row) => ({ ...row }));
}
export function one(sql, ...params) {
  const row = statementCache.prepare(sql).get(...params);
  return row ? { ...row } : null;
}
export function run(sql, ...params) {
  return statementCache.prepare(sql).run(...params);
}
export function exec(sql) {
  return db.exec(sql);
}
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getSetting(key, fallback = '') {
  const row = one('SELECT value FROM settings WHERE key = ?', key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    typeof value === 'string' ? value : JSON.stringify(value)
  );
}

export function getSettings() {
  const rows = all('SELECT key, value FROM settings');
  const out = {};
  for (const row of rows) out[row.key] = row.value;
  return out;
}

export function getStatementCacheStats() {
  return statementCache.stats();
}

export function logActivity(user, action, targetType = '', targetId = '', detail = '', ip = '') {
  run(
    'INSERT INTO activity_logs (user_id, user_name, action, target_type, target_id, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    user?.id || null,
    user?.name || '系统',
    action,
    targetType,
    String(targetId || ''),
    typeof detail === 'string' ? detail : JSON.stringify(detail),
    String(ip || ''),
    nowIso()
  );
}

export function mapUser(row, includeSensitive = false) {
  if (!row) return null;
  const user = {
    id: row.id,
    uuid: row.uuid || '',
    name: row.name,
    email: row.email,
    role: row.role,
    status: row.status,
    credits: row.credits,
    avatarColor: row.avatar_color,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at,
    lastLoginIp: row.last_login_ip || ''
  };
  if (includeSensitive) user.passwordHash = row.password_hash;
  return user;
}

export function mapChannel(row, includeSecrets = false) {
  if (!row) return null;
  const channel = {
    id: row.id,
    name: row.name,
    provider: row.provider,
    baseUrl: row.base_url,
    hasApiKey: Boolean(row.api_key_enc),
    apiKeyHint: row.api_key_hint || '',
    models: jsonParse(row.models_json, []),
    enabled: Boolean(row.enabled),
    isDefault: Boolean(row.is_default),
    priority: row.priority,
    concurrencyLimit: row.concurrency_limit,
    timeoutSeconds: row.timeout_seconds,
    proxyUrl: row.proxy_url || '',
    notes: row.notes || '',
    walletBalance: row.wallet_balance,
    lastTestAt: row.last_test_at,
    lastTestOk: row.last_test_ok === null ? null : Boolean(row.last_test_ok),
    lastTestMessage: row.last_test_message || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (includeSecrets) {
    channel.apiKeyEnc = row.api_key_enc;
  }
  return channel;
}

export function mapProject(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    synopsis: row.synopsis,
    genre: row.genre,
    style: row.style,
    aspectRatio: row.aspect_ratio,
    coverTheme: row.cover_theme,
    coverAsset: row.cover_asset || '',
    status: row.status,
    ownerId: row.owner_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.episode_count !== undefined ? { episodeCount: row.episode_count } : {}),
    ...(row.shot_count !== undefined ? { shotCount: row.shot_count } : {}),
    ...(row.ready_count !== undefined ? { readyCount: row.ready_count } : {}),
    ...(row.owner_name ? { ownerName: row.owner_name } : {})
  };
}

export function mapAsset(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    projectTitle: row.project_title || '',
    name: row.name,
    type: row.type,
    category: row.category,
    filePath: row.file_path,
    thumbPath: row.thumb_path || '',
    mime: row.mime,
    size: row.size,
    width: row.width,
    height: row.height,
    duration: row.duration,
    tags: jsonParse(row.tags_json, []),
    description: row.description || '',
    isSystem: Boolean(row.is_system),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function mapShot(row) {
  if (!row) return null;
  return {
    id: row.id,
    episodeId: row.episode_id,
    code: row.code,
    title: row.title,
    prompt: row.prompt,
    negativePrompt: row.negative_prompt,
    mode: row.mode,
    ratio: row.ratio,
    duration: row.duration,
    resolution: row.resolution,
    channelId: row.channel_id,
    modelKey: row.model_id,
    voice: row.voice || '',
    references: jsonParse(row.references_json, []),
    firstRef: jsonParse(row.first_ref_json, null),
    lastRef: jsonParse(row.last_ref_json, null),
    sortOrder: row.sort_order,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.latest_thumb !== undefined ? { latestThumb: row.latest_thumb || '' } : {}),
    ...(row.generation_count !== undefined ? { generationCount: row.generation_count } : {})
  };
}

export function mapGeneration(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    episodeId: row.episode_id,
    shotId: row.shot_id,
    userId: row.user_id,
    channelId: row.channel_id,
    channelName: row.channel_name,
    provider: row.provider,
    modelId: row.model_id,
    modelKey: row.model_key,
    modelName: row.model_name,
    mode: row.mode,
    prompt: row.prompt,
    negativePrompt: row.negative_prompt,
    duration: row.duration,
    resolution: row.resolution,
    ratio: row.ratio,
    references: jsonParse(row.references_json, []),
    voice: row.voice || '',
    options: jsonParse(row.options_json, {}),
    status: row.status,
    progress: row.progress,
    stage: row.stage || '',
    providerTaskId: row.provider_task_id || '',
    videoUrl: row.video_url || '',
    thumbUrl: row.thumb_url || '',
    errorMessage: row.error_message || '',
    costEstimate: row.cost_estimate,
    actualCost: row.actual_cost,
    currency: row.currency || 'CNY',
    creditsCharged: row.credits_charged,
    refunded: Boolean(row.refunded),
    elapsedMs: row.elapsed_ms,
    logs: jsonParse(row.logs_json, []),
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
    ...(row.project_title !== undefined ? { projectTitle: row.project_title || '' } : {}),
    ...(row.shot_code !== undefined ? { shotCode: row.shot_code || '' } : {}),
    ...(row.shot_title !== undefined ? { shotTitle: row.shot_title || '' } : {}),
    ...(row.user_name !== undefined ? { userName: row.user_name || '' } : {}),
    ...(row.episode_number !== undefined ? { episodeNumber: row.episode_number } : {})
  };
}

export function mapTemplate(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    description: row.description,
    content: row.content,
    isFeatured: Boolean(row.is_featured),
    usageCount: row.usage_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function mapImageGeneration(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    userName: row.user_name || '',
    channelId: row.channel_id,
    channelName: row.channel_name,
    provider: row.provider,
    modelId: row.model_id,
    modelKey: row.model_key,
    modelName: row.model_name,
    prompt: row.prompt,
    resolution: row.resolution,
    ratio: row.ratio,
    outputFormat: row.output_format || 'png',
    quality: row.quality || '',
    transparent: Boolean(row.transparent),
    references: jsonParse(row.references_json, []),
    status: row.status,
    progress: row.progress,
    stage: row.stage || '',
    providerTaskId: row.provider_task_id || '',
    imageUrl: row.image_url || '',
    thumbUrl: row.thumb_url || '',
    width: row.width || null,
    height: row.height || null,
    errorMessage: row.error_message || '',
    costEstimate: row.cost_estimate,
    actualCost: row.actual_cost,
    currency: row.currency || 'CNY',
    creditsCharged: row.credits_charged,
    refunded: Boolean(row.refunded),
    elapsedMs: row.elapsed_ms,
    logs: jsonParse(row.logs_json, []),
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at
  };
}

export function mapLlmChannel(row, includeSecrets = false) {
  if (!row) return null;
  const out = {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    baseUrl: row.base_url,
    hasApiKey: Boolean(row.api_key_enc),
    apiKeyHint: row.api_key_hint || '',
    models: jsonParse(row.models_json, []),
    defaultModel: row.default_model || '',
    enabled: Boolean(row.enabled),
    isDefault: Boolean(row.is_default),
    temperature: row.temperature,
    maxTokens: row.max_tokens,
    reasoningEffort: row.reasoning_effort || 'low',
    timeoutSeconds: row.timeout_seconds,
    notes: row.notes || '',
    lastTestAt: row.last_test_at,
    lastTestOk: row.last_test_ok === null ? null : Boolean(row.last_test_ok),
    lastTestMessage: row.last_test_message || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (includeSecrets) out.apiKeyEnc = row.api_key_enc;
  return out;
}

export function mapScriptRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    userId: row.user_id,
    userName: row.user_name || '',
    skillKey: row.skill_key,
    title: row.title,
    instruction: row.instruction,
    scriptSnapshot: row.script_snapshot,
    options: jsonParse(row.options_json, {}),
    llmChannelId: row.llm_channel_id,
    llmChannelName: row.llm_channel_name || '',
    llmModel: row.llm_model,
    status: row.status,
    stage: row.stage || '',
    output: row.output || '',
    errorMessage: row.error_message || '',
    finishReason: row.finish_reason || '',
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    elapsedMs: row.elapsed_ms,
    logs: jsonParse(row.logs_json, []),
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at
  };
}

export function mapSkill(row, includeContent = false) {
  if (!row) return null;
  const out = {
    id: row.id,
    key: row.key,
    slug: row.key,
    name: row.name,
    shortName: row.short_name || row.name,
    badge: row.badge || '',
    outputType: row.output_type || 'image',
    tone: row.tone || 'cobalt',
    description: row.description || '',
    taskLabel: row.task_label || '本次任务',
    taskPlaceholder: row.task_placeholder || '',
    defaultInstruction: row.default_instruction || '',
    fields: jsonParse(row.fields_json, []),
    builtin: Boolean(row.builtin),
    enabled: Boolean(row.enabled),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (includeContent) out.content = row.content || '';
  return out;
}
