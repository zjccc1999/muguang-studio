// JavaScript ESM, server/agentAuth.js, Node.js 24+, all supported hosts.
import crypto from 'node:crypto';
import { all, one, run, exec, logActivity } from './db.js';
import { nowIso, assert } from './util.js';

export const AGENT_SCOPES = ['read', 'write', 'generate'];
exec(`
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
`);

function parseScopes(text) {
  try { return JSON.parse(text).filter((s) => AGENT_SCOPES.includes(s)); } catch { return []; }
}

function publicKey(row) {
  return {
    id: row.id, userId: row.user_id, userUuid: row.user_uuid || '', name: row.name, prefix: row.prefix,
    scopes: parseScopes(row.scopes_json), createdAt: row.created_at,
    expiresAt: row.expires_at, revokedAt: row.revoked_at, lastUsedAt: row.last_used_at
  };
}

export function listAgentKeys(userId) {
  return all(`SELECT k.*, u.uuid AS user_uuid FROM agent_keys k
    LEFT JOIN users u ON u.id = k.user_id
    WHERE k.user_id = ? ORDER BY k.created_at DESC`, userId).map(publicKey);
}

export function createAgentKey({ userId, name = 'Agent integration', scopes = ['read', 'write'], expiresAt = null }) {
  assert(one("SELECT id FROM users WHERE id = ? AND status = 'active'", Number(userId)), 'API Key 所属账号不存在或已停用', 400);
  assert(Array.isArray(scopes), '权限必须是数组', 400);
  const uniqueScopes = [...new Set(scopes)].filter((s) => AGENT_SCOPES.includes(s));
  assert(uniqueScopes.length > 0, '至少需要一个有效权限', 400);
  if (expiresAt) assert(Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) > Date.now(), '过期时间必须晚于当前时间', 400);
  const id = `ak_${crypto.randomBytes(12).toString('hex')}`;
  const token = `mgk_${crypto.randomBytes(32).toString('base64url')}`;
  const createdAt = nowIso();
  run(`INSERT INTO agent_keys (id, user_id, name, token_hash, prefix, scopes_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, Number(userId), String(name).trim().slice(0, 80) || 'Agent',
  crypto.createHash('sha256').update(token).digest('hex'), token.slice(0, 12), JSON.stringify(uniqueScopes), createdAt, expiresAt);
  return {
    key: publicKey(one(`SELECT k.*, u.uuid AS user_uuid FROM agent_keys k
      LEFT JOIN users u ON u.id = k.user_id WHERE k.id = ?`, id)),
    token
  };
}

export function revokeAgentKey(id) {
  const result = run('UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', nowIso(), id);
  return Number(result.changes) > 0;
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

// Call inside the same transaction as task creation so a crash cannot charge twice.
export function completeAgentTask(req, payload, status = 201) {
  if (!req.agentRequestKey) return;
  run("UPDATE agent_requests SET state = 'completed', response_status = ?, response_json = ? WHERE key_id = ? AND request_key = ?",
    status, JSON.stringify(payload), req.agent.keyId, req.agentRequestKey);
}

export function claimAgentIdempotency(keyId, requestKey, fingerprint) {
  const inserted = run('INSERT INTO agent_requests (key_id, request_key, fingerprint, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(key_id, request_key) DO NOTHING', keyId, requestKey, fingerprint, nowIso());
  if (Number(inserted.changes)) return { state: 'new' };
  const previous = one('SELECT * FROM agent_requests WHERE key_id = ? AND request_key = ?', keyId, requestKey);
  if (previous.fingerprint !== fingerprint) return { state: 'conflict' };
  if (previous.state !== 'completed') {
    const age = Date.now() - Date.parse(previous.created_at);
    if (Number.isFinite(age) && age > 10 * 60 * 1000) {
      const removed = run("DELETE FROM agent_requests WHERE key_id = ? AND request_key = ? AND state = 'pending'", keyId, requestKey);
      if (Number(removed.changes)) return claimAgentIdempotency(keyId, requestKey, fingerprint);
    }
    return { state: 'pending' };
  }
  return {
    state: 'replay',
    status: previous.response_status || 200,
    payload: previous.response_json ? JSON.parse(previous.response_json) : null
  };
}

export function completeAgentIdempotency(keyId, requestKey, status, payload) {
  run("UPDATE agent_requests SET state = 'completed', response_status = ?, response_json = ? WHERE key_id = ? AND request_key = ? AND state = 'pending'",
    status, JSON.stringify(payload), keyId, requestKey);
}

export function abandonAgentIdempotency(keyId, requestKey) {
  run("DELETE FROM agent_requests WHERE key_id = ? AND request_key = ? AND state = 'pending'", keyId, requestKey);
}

const rateWindows = new Map();
export function consumeRateLimit(key, limit = 180, windowMs = 60000) {
  const now = Date.now();
  let window = rateWindows.get(key);
  if (!window || window.resetAt <= now) {
    if (rateWindows.size >= 5000) {
      for (const [k, v] of rateWindows) if (v.resetAt <= now) rateWindows.delete(k);
      if (rateWindows.size >= 5000) rateWindows.delete(rateWindows.keys().next().value);
    }
    window = { count: 0, resetAt: now + windowMs };
    rateWindows.set(key, window);
  }
  window.count++;
  return { allowed: window.count <= limit, retryAfter: Math.max(1, Math.ceil((window.resetAt - now) / 1000)) };
}

export function authenticateAgent(req, res, next) {
  const bearer = String(req.headers.authorization || '');
  const token = bearer.startsWith('Bearer ') ? bearer.slice(7).trim() : '';
  if (!token.startsWith('mgk_') || token.length > 128) return res.status(401).json({ error: '需要有效的 Agent API Key', code: 'agent_unauthorized' });
  const digest = crypto.createHash('sha256').update(token).digest('hex');
  const key = one('SELECT * FROM agent_keys WHERE token_hash = ?', digest);
  if (!key || key.revoked_at || (key.expires_at && Date.parse(key.expires_at) <= Date.now())) return res.status(401).json({ error: 'Agent API Key 无效或已过期', code: 'agent_unauthorized' });
  const user = one("SELECT * FROM users WHERE id = ? AND status = 'active'", key.user_id);
  if (!user) return res.status(401).json({ error: 'API Key 所属账号已停用', code: 'agent_unauthorized' });
  const quota = consumeRateLimit(`agent:${key.id}`);
  res.setHeader('X-RateLimit-Limit', '180');
  if (!quota.allowed) {
    res.setHeader('Retry-After', quota.retryAfter);
    return res.status(429).json({ error: '请求过于频繁，请稍后重试', code: 'rate_limited' });
  }
  req.agent = { keyId: key.id, scopes: parseScopes(key.scopes_json), userRow: user, userUuid: user.uuid || '' };
  if (!key.last_used_at || Date.now() - Date.parse(key.last_used_at) >= 60000) run('UPDATE agent_keys SET last_used_at = ? WHERE id = ?', nowIso(), key.id);
  next();
}

export function scopeForRequest(method, pathname) {
  const p = pathname.split('?')[0];
  if (method === 'GET') {
    if (/^\/(capabilities|openapi\.json|config|skills|channels|dashboard)$/.test(p)) return 'read';
    if (/^\/(projects|assets|generations|image-generations|skill-runs)(?:\/[a-zA-Z0-9_-]+(?:\/skill-runs)?)?$/.test(p)) return 'read';
  }
  if (method === 'POST') {
    if (/^\/(generations|image-generations)$/.test(p) || /^\/projects\/\d+\/skill-runs$/.test(p)) return 'generate';
    if (/^\/(generations|image-generations|skill-runs)\/[^/]+\/(cancel|retry)$/.test(p)) return 'generate';
    if (/^\/(projects|assets|assets\/batch)$/.test(p) || /^\/projects\/\d+\/(episodes|script\/upload)$/.test(p) || /^\/episodes\/\d+\/shots$/.test(p) || /^\/shots\/\d+\/duplicate$/.test(p) || /^\/image-generations\/[^/]+\/save-asset$/.test(p)) return 'write';
  }
  if (method === 'PUT' && /^\/projects\/\d+\/script$/.test(p)) return 'write';
  if (method === 'PATCH' && /^\/(projects|episodes|shots|assets)\/\d+$/.test(p)) return 'write';
  return null;
}

export function authorizeAgent(req, res, next) {
  const scope = scopeForRequest(req.method, req.path);
  if (!scope) return res.status(403).json({ error: 'Agent API 未开放此操作', code: 'agent_route_forbidden' });
  if (!req.agent.scopes.includes(scope)) return res.status(403).json({ error: `此操作需要 ${scope} 权限`, code: 'insufficient_scope' });
  next();
}

// Paid task submissions must be safe to retry across transport failures and service restarts.
export function idempotentAgentRequest(req, res, next) {
  if (req.method !== 'POST' || !/^\/(generations|image-generations)(\/[^/]+\/retry)?$|^\/projects\/\d+\/skill-runs$|^\/skill-runs\/[^/]+\/retry$/.test(req.path)) return next();
  const requestKey = String(req.headers['idempotency-key'] || '').trim();
  if (!/^[a-zA-Z0-9._:-]{8,128}$/.test(requestKey)) return res.status(400).json({ error: '生成任务必须携带 8–128 字符的 Idempotency-Key', code: 'idempotency_key_required' });
  const fingerprint = crypto.createHash('sha256').update(req.method + req.path + canonicalJson(req.body || {})).digest('hex');
  const inserted = run('INSERT INTO agent_requests (key_id, request_key, fingerprint, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(key_id, request_key) DO NOTHING', req.agent.keyId, requestKey, fingerprint, nowIso());
  if (!Number(inserted.changes)) {
    const previous = one('SELECT * FROM agent_requests WHERE key_id = ? AND request_key = ?', req.agent.keyId, requestKey);
    if (previous.fingerprint !== fingerprint) return res.status(409).json({ error: '此 Idempotency-Key 已用于不同请求', code: 'idempotency_conflict' });
    if (previous.state !== 'completed') {
      const age = Date.now() - Date.parse(previous.created_at);
      if (Number.isFinite(age) && age > 10 * 60 * 1000) {
        run('DELETE FROM agent_requests WHERE key_id = ? AND request_key = ? AND state = \'pending\'', req.agent.keyId, requestKey);
        return idempotentAgentRequest(req, res, next);
      }
      return res.status(409).json({ error: '此请求正在执行或结果待核实，请查询任务列表，不要重复创建计费任务', code: 'request_in_progress' });
    }
    res.setHeader('Idempotency-Replayed', 'true');
    return res.status(previous.response_status).json(JSON.parse(previous.response_json));
  }
  req.agentRequestKey = requestKey;
  const sendJson = res.json.bind(res);
  res.json = (payload) => {
    if (res.statusCode >= 400) {
      run("DELETE FROM agent_requests WHERE key_id = ? AND request_key = ? AND state = 'pending'", req.agent.keyId, requestKey);
    } else {
      run("UPDATE agent_requests SET state = 'completed', response_status = ?, response_json = ? WHERE key_id = ? AND request_key = ? AND state = 'pending'",
        res.statusCode, JSON.stringify(payload), req.agent.keyId, requestKey);
    }
    return sendJson(payload);
  };
  next();
}

export function agentKeyAdminRoutes(app, requireAuth, requireAdmin) {
  app.get('/api/admin/agent-keys', requireAuth, requireAdmin, (req, res) => {
    res.json({ keys: listAgentKeys(req.user.id), scopes: AGENT_SCOPES });
  });
  app.post('/api/admin/agent-keys', requireAuth, requireAdmin, (req, res) => {
    const ownerId = req.body?.userId === undefined || req.body?.userId === '' ? req.user.id : Number(req.body.userId);
    assert(Number.isSafeInteger(ownerId) && ownerId > 0, '无效的用户 ID', 400);
    const result = createAgentKey({ userId: ownerId, name: req.body?.name, scopes: req.body?.scopes || ['read', 'write'], expiresAt: req.body?.expiresAt || null });
    logActivity(req.user, '创建 Agent API Key', 'agent_key', result.key.id, `${result.key.name} · ${result.key.scopes.join(',')}`, req.ip);
    res.status(201).json(result);
  });
  app.delete('/api/admin/agent-keys/:id', requireAuth, requireAdmin, (req, res) => {
    assert(one('SELECT id FROM agent_keys WHERE id = ?', req.params.id), 'API Key 不存在', 404);
    revokeAgentKey(req.params.id);
    logActivity(req.user, '撤销 Agent API Key', 'agent_key', req.params.id, '', req.ip);
    res.json({ ok: true });
  });

  app.get('/api/agent-keys', requireAuth, (req, res) => {
    res.json({ keys: listAgentKeys(req.user.id), userUuid: req.user.uuid, scopes: AGENT_SCOPES });
  });
  app.post('/api/agent-keys', requireAuth, (req, res) => {
    const result = createAgentKey({ userId: req.user.id, name: req.body?.name, scopes: req.body?.scopes || ['read', 'write'], expiresAt: req.body?.expiresAt || null });
    logActivity(req.user, '创建 Agent API Key', 'agent_key', result.key.id, `${result.key.name} · ${result.key.scopes.join(',')}`, req.ip);
    res.status(201).json(result);
  });
  app.delete('/api/agent-keys/:id', requireAuth, (req, res) => {
    assert(one('SELECT id FROM agent_keys WHERE id = ? AND user_id = ?', req.params.id, req.user.id), 'API Key 不存在', 404);
    revokeAgentKey(req.params.id);
    logActivity(req.user, '撤销 Agent API Key', 'agent_key', req.params.id, '', req.ip);
    res.json({ ok: true });
  });
}
