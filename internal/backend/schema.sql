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
CREATE TABLE IF NOT EXISTS agent_keys (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL,
  scopes_json TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS agent_requests (
  key_id TEXT NOT NULL REFERENCES agent_keys(id) ON DELETE CASCADE,
  request_key TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
  response_status INTEGER, response_json TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY(key_id, request_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_keys_user ON agent_keys(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_requests_created ON agent_requests(created_at, state);
