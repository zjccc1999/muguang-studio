import './env.js';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import mammoth from 'mammoth';
import {
  db, all, one, run, tx, mapUser, mapChannel, mapProject, mapShot, mapAsset, mapGeneration, mapImageGeneration, mapTemplate, mapLlmChannel, mapScriptRun,
  getSetting, setSetting, getSettings, logActivity
} from './db.js';
import { createReadQueries } from './queries.js';
import { ROOT, DIST_DIR, STORAGE_DIR } from './env.js';
import { hashPassword, verifyPassword, hashPasswordAsync, verifyPasswordAsync, encryptSecret, decryptSecret, keyHint, signToken, verifyToken } from './security.js';
import { nowIso, newId, jsonParse, toInt, toNumber, assert, storagePath, ensureDir, fileExists, escapeLike, mediaUrlToPath } from './util.js';
import { testChannel, resolveModelId } from './providers.js';
import { startWorker, kickWorker, cancelGeneration, refundGenerationCredits } from './worker.js';
import { startImageWorker, kickImageWorker, cancelImageGeneration, refundImageCredits } from './imageWorker.js';
import { startLlmWorker, kickLlmWorker, cancelLlmRun } from './llmWorker.js';
import { listSkills, getSkill, normalizeSkillInput } from './skills.js';
import { listLlmModels, testLlmChannel } from './llm.js';
import { lookupIps } from './ipGeo.js';
import { seedDatabase } from './seed.js';
import { probeMedia, extractThumb } from './renderer.js';
import {
  authenticateAgent, authorizeAgent, idempotentAgentRequest, agentKeyAdminRoutes, consumeRateLimit, completeAgentTask,
  claimAgentIdempotency, completeAgentIdempotency, abandonAgentIdempotency
} from './agentAuth.js';
import { APP_VERSION, AGENT_OPENAPI } from './agentContract.js';
import { nextDuplicateCode } from './shotNaming.js';
import { startRetention, stopRetention, readUserActivityRetention, updateUserActivityRetention } from './retention.js';
import { saveImageToAsset } from './saveImageAsset.js';
import { createNetworkController, initialLanEnabled, isLoopback } from './network.js';
import { generateUserUuid, normalizeUserUuid } from './userUuid.js';

const app = express();
const readQueries = createReadQueries({ all, one });
const PORT = toInt(process.env.APP_PORT || process.env.PORT, 8787);
const HOST = process.env.APP_HOST || process.env.HOST || '127.0.0.1';
let network;
const COOKIE_NAME = 'mg_token';
const RESOLUTIONS = ['480P', '720P', '1080P', '2K', '4K'];
const RATIOS = ['9:16', '16:9', '1:1', '4:3', '3:4', '21:9', '自适应'];
const MODES = ['omniref', 'first_last', 'text'];
const IMAGE_RESOLUTIONS = ['1K', '1.5K', '2K', '4K', '8K'];
const IMAGE_RATIOS = ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'];
const IMAGE_FORMATS = ['png', 'jpeg', 'webp', 'gif', 'svg'];
const CATEGORIES = ['character', 'scene', 'prop', 'voice', 'other'];
const PROVIDERS = ['seedance', 'ark', 'openai_video', 'demo'];

ensureDir(storagePath('uploads'));
ensureDir(storagePath('outputs'));
ensureDir(storagePath('thumbs'));
ensureDir(storagePath('tmp'));

app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY.split(',').map((value) => value.trim()).filter(Boolean));
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (network && !network.enabled() && !isLoopback(req.socket?.remoteAddress)) return res.status(403).json({ error: '管理员尚未启用局域网访问' });
  next();
});
app.use(express.json({ limit: '3mb' }));
app.use('/media', express.static(STORAGE_DIR, {
  fallthrough: true,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.mp4')) res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', filePath.includes('outputs') ? 'public, max-age=3600' : 'public, max-age=86400');
  }
}));
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  // GET health/config remain public. Browser cookie mutations require same origin.
  const origin = req.headers.origin;
  if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.cookie && !req.headers.authorization) {
    const allowed = new Set([process.env.PUBLIC_BASE_URL, getSetting('public_base_url', ''), `http://${req.headers.host}`, `https://${req.headers.host}`].filter(Boolean));
    if (!allowed.has(origin)) return res.status(403).json({ error: '跨站写入请求已拒绝', requestId: req.requestId });
  }
  next();
});

// ---------- auth helpers ----------
function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    try { out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim()); } catch {}
  }
  return out;
}

function getToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return parseCookies(req.headers.cookie)[COOKIE_NAME] || '';
}

function setAuthCookie(res, token) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax${process.env.COOKIE_SECURE === '1' ? '; Secure' : ''}`);
}
function clearAuthCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
}

function optionalUser(req) {
  if (req.agent) return req.agent.userRow;
  const payload = verifyToken(getToken(req));
  if (!payload) return null;
  const row = one('SELECT * FROM users WHERE id = ?', payload.sub);
  if (!row || row.status !== 'active') return null;
  return row;
}

function requireAuth(req, res, next) {
  const row = optionalUser(req);
  if (!row) return res.status(401).json({ error: '登录状态已失效，请重新登录' });
  req.userRow = row;
  req.user = mapUser(row);
  next();
}

function requireAdmin(req, res, next) {
  if (req.agent || !req.user || req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
  next();
}

function freshUser(id) {
  return mapUser(one('SELECT * FROM users WHERE id = ?', id));
}

agentKeyAdminRoutes(app, requireAuth, requireAdmin);
app.get('/api/openapi.json', (req, res) => res.json(AGENT_OPENAPI));
function agentChannelProjection(channel) {
  return {
    id: channel.id, name: channel.name, provider: channel.provider, enabled: channel.enabled,
    isDefault: channel.isDefault, priority: channel.priority, models: channel.models,
    lastTestAt: channel.lastTestAt, lastTestOk: channel.lastTestOk
  };
}
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/agent/v1')) return next();
  const agentPath = req.path;
  const originalJson = res.json.bind(res);
  res.json = (payload) => {
    if (agentPath === '/api/agent/v1/config' && payload && typeof payload === 'object') {
      const { storage, ...safe } = payload;
      return originalJson(safe);
    }
    if (agentPath === '/api/agent/v1/channels' && payload?.channels) return originalJson({ ...payload, channels: payload.channels.map(agentChannelProjection) });
    if (agentPath === '/api/agent/v1/dashboard' && payload?.user) {
      const { lastLoginIp, ...safeUser } = payload.user;
      return originalJson({ ...payload, user: safeUser, channels: payload.channels?.map(agentChannelProjection) });
    }
    return originalJson(payload);
  };
  next();
});
app.use((req, res, next) => {
  const prefix = '/api/agent/v1';
  if (req.path !== prefix && !req.path.startsWith(`${prefix}/`)) return next();
  req.url = req.url.slice(prefix.length) || '/capabilities';
  authenticateAgent(req, res, () => authorizeAgent(req, res, () => idempotentAgentRequest(req, res, () => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.path === '/capabilities') return res.json({ version: APP_VERSION, workspace: 'shared', userUuid: req.agent.userUuid, scopes: req.agent.scopes, deletion: false, generationRequires: ['generate scope', 'Idempotency-Key'], openapi: '/api/openapi.json' });
    if (req.path === '/openapi.json') return res.json(AGENT_OPENAPI);
    req.url = `/api${req.url}`;
    next();
  })));
});

// ---------- shared serializers ----------
const GEN_JOIN = `
  SELECT g.*, p.title AS project_title, s.code AS shot_code, s.title AS shot_title, u.name AS user_name, e.number AS episode_number
  FROM generations g
  LEFT JOIN projects p ON p.id = g.project_id
  LEFT JOIN shots s ON s.id = g.shot_id
  LEFT JOIN users u ON u.id = g.user_id
  LEFT JOIN episodes e ON e.id = g.episode_id
`;

function getGenerationFull(id) {
  const row = one(`${GEN_JOIN} WHERE g.id = ?`, id);
  return row ? mapGenerationWithRetention(row) : null;
}

function mapGenerationWithRetention(row) {
  const mapped = mapGeneration(row);
  if (!mapped) return null;
  return { ...mapped, expiredAt: row.expired_at || null };
}

function listGenerations({ shotId, projectId, status, search, limit = 60, userId = null, includeDetails = true } = {}) {
  const where = [];
  const params = [];
  if (shotId) { where.push('g.shot_id = ?'); params.push(toInt(shotId)); }
  if (projectId) { where.push('g.project_id = ?'); params.push(toInt(projectId)); }
  if (status) {
    if (status === 'active') where.push("g.status IN ('queued','submitting','processing')");
    else { where.push('g.status = ?'); params.push(status); }
  }
  if (userId) { where.push('g.user_id = ?'); params.push(userId); }
  if (search) {
    const q = `%${escapeLike(search)}%`;
    where.push("(g.prompt LIKE ? ESCAPE '\\' OR g.model_name LIKE ? ESCAPE '\\' OR g.id LIKE ? ESCAPE '\\' OR IFNULL(p.title,'') LIKE ? ESCAPE '\\' OR IFNULL(s.title,'') LIKE ? ESCAPE '\\' OR IFNULL(g.provider_task_id,'') LIKE ? ESCAPE '\\')");
    params.push(q, q, q, q, q, q);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(200, Math.max(1, toInt(limit, 60)));
  const columns = includeDetails ? 'g.*' : `g.id, g.project_id, g.episode_id, g.shot_id, g.user_id, g.channel_id,
    g.channel_name, g.provider, g.model_id, g.model_key, g.model_name, g.mode, g.prompt, g.duration,
    g.resolution, g.ratio, g.status, g.progress, g.stage, g.provider_task_id, g.video_url,
    g.thumb_url, g.error_message, g.cost_estimate, g.actual_cost, g.currency, g.credits_charged,
    g.refunded, g.elapsed_ms, g.created_at, g.started_at, g.completed_at, g.updated_at, g.expired_at`;
  const query = includeDetails ? GEN_JOIN : GEN_JOIN.replace('SELECT g.*', `SELECT ${columns}`);
  return all(`${query} ${clause} ORDER BY g.created_at DESC, g.rowid DESC LIMIT ${safeLimit}`, ...params).map(mapGenerationWithRetention);
}

function projectRowWithOwner(id) {
  return readQueries.getProjectSummary(id);
}

function getProjectDetail(id) {
  const rows = readQueries.getProjectDetailRows(id);
  if (!rows) return null;
  const row = rows.project;
  const project = mapProject(row);
  project.scriptText = row.script_text || '';
  project.scriptFilename = row.script_filename || '';
  project.scriptUpdatedAt = row.script_updated_at || null;
  return {
    project,
    episodes: rows.episodes.map((ep) => ({
      id: ep.id, projectId: ep.project_id, number: ep.number, title: ep.title, createdAt: ep.created_at,
      shots: ep.shots.map(mapShot)
    }))
  };
}

function channelPublicList(onlyEnabled = true) {
  const rows = all(`SELECT * FROM channels ${onlyEnabled ? 'WHERE enabled = 1' : ''} ORDER BY is_default DESC, priority ASC, id ASC`);
  return rows.map((r) => mapChannel(r, false));
}

function settingsPublic() {
  const s = getSettings();
  return {
    siteName: s.site_name || '幕光 AI',
    siteTagline: s.site_tagline || '短剧视频工坊',
    defaultChannelId: toInt(s.default_channel_id, 0) || null,
    defaultVideoModel: s.default_video_model || 'happywan-standard-r2v',
    defaultResolution: s.default_resolution || '1080P',
    defaultRatio: s.default_ratio || '9:16',
    defaultDuration: toInt(s.default_duration, 5),
    allowRegistration: s.allow_registration === 'true'
  };
}

function cleanRefs(rawRefs, { requireAssets = true } = {}) {
  assert(Array.isArray(rawRefs), 'references 必须是数组');
  const out = [];
  for (const raw of rawRefs.slice(0, 60)) {
    if (!raw || typeof raw !== 'object') continue;
    let asset = null;
    if (raw.assetId) asset = one('SELECT * FROM assets WHERE id = ?', toInt(raw.assetId));
    if (asset) {
      out.push({
        assetId: asset.id, name: asset.name, mediaType: asset.type, category: asset.category,
        filePath: asset.file_path, url: asset.file_path, mime: asset.mime, size: asset.size,
        slot: raw.slot === 'last' ? 'last' : raw.slot === 'first' ? 'first' : undefined
      });
      continue;
    }
    if (!requireAssets && /^https?:\/\//i.test(raw.url || '')) {
      out.push({
        name: raw.name || '远程参考素材', mediaType: ['image', 'video', 'audio'].includes(raw.mediaType) ? raw.mediaType : 'image',
        url: raw.url, mime: raw.mime || '', slot: raw.slot
      });
    }
  }
  return out;
}

function normalizeModels(input) {
  assert(Array.isArray(input) && input.length > 0, '至少需要配置一个模型');
  const seen = new Set();
  return input.map((m, index) => {
    const kind = m.kind === 'image' ? 'image' : 'video';
    const id = String(m.id || '').trim();
    assert(id, `第 ${index + 1} 个模型缺少模型 ID`);
    const key = String(m.key || id || `model-${index + 1}`).trim().replace(/\s+/g, '-');
    assert(!seen.has(key), `模型标识重复：${key}`);
    seen.add(key);
    if (kind === 'image') {
      const resolutions = (Array.isArray(m.resolutions) ? m.resolutions : []).map((r) => String(r).toUpperCase()).filter((r) => IMAGE_RESOLUTIONS.includes(r));
      const ratios = (Array.isArray(m.ratios) ? m.ratios : []).map((r) => String(r === '自适应' ? 'auto' : r)).filter((r) => IMAGE_RATIOS.includes(r));
      const outputFormats = (Array.isArray(m.outputFormats) ? m.outputFormats : ['png']).map((f) => String(f).toLowerCase()).filter((f) => IMAGE_FORMATS.includes(f));
      const price = Math.max(0, toNumber(m.price, 0));
      const priceByResolution = {};
      for (const r of resolutions) {
        const raw = m.priceByResolution?.[r];
        if (raw !== undefined) priceByResolution[r] = Math.max(0, toNumber(raw, price));
      }
      return {
        kind: 'image', key, id, name: String(m.name || id).trim(), description: String(m.description || '').trim(),
        resolutions: resolutions.length ? [...new Set(resolutions)] : ['1K'],
        ratios: ratios.length ? [...new Set(ratios)] : ['1:1'],
        supportsEdit: Boolean(m.supportsEdit),
        maxRefs: Math.max(0, Math.min(30, toInt(m.maxRefs, m.supportsEdit ? 4 : 0))),
        outputFormats: outputFormats.length ? [...new Set(outputFormats)] : ['png'],
        supportsTransparent: Boolean(m.supportsTransparent),
        supportsQuality: Boolean(m.supportsQuality),
        qualityOptions: Array.isArray(m.qualityOptions) && m.qualityOptions.length ? m.qualityOptions.map(String) : ['auto', 'low', 'medium', 'high'],
        price, priceByResolution
      };
    }
    const durations = (Array.isArray(m.durations) ? m.durations : String(m.durations || '').split(','))
      .map((n) => toInt(n, 0)).filter((n) => n >= 1 && n <= 60);
    const resolutions = (Array.isArray(m.resolutions) ? m.resolutions : []).map((r) => String(r).toUpperCase()).filter((r) => RESOLUTIONS.includes(r));
    const ratios = (Array.isArray(m.ratios) ? m.ratios : []).map(String).filter((r) => RATIOS.includes(r));
    const modes = (Array.isArray(m.modes) ? m.modes : []).map(String).filter((r) => MODES.includes(r));
    return {
      kind: 'video',
      key,
      id,
      name: String(m.name || id).trim(),
      description: String(m.description || '').trim(),
      durations: durations.length ? [...new Set(durations)].sort((a, b) => a - b) : [5, 10],
      resolutions: resolutions.length ? [...new Set(resolutions)] : ['720P'],
      ratios: ratios.length ? [...new Set(ratios)] : ['9:16', '16:9', '自适应'],
      modes: modes.length ? [...new Set(modes)] : ['text'],
      supportsAudio: m.supportsAudio !== false,
      pricePerSecond: Math.max(0, toNumber(m.pricePerSecond, 0))
    };
  });
}

function logFromReq(req, action, targetType = '', targetId = '', detail = '') {
  logActivity(req.user, action, targetType, targetId, detail, clientIp(req));
}

function clientIp(req) {
  let ip = String(req.ip || req.socket?.remoteAddress || '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip || '未知';
}

// ---------- auth / public ----------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, name: 'muguang-studio', version: APP_VERSION, time: nowIso() });
});

app.get('/api/public/config', (req, res) => {
  res.json(settingsPublic());
});

app.post('/api/auth/login', async (req, res) => {
  const quota = consumeRateLimit(`login:${clientIp(req)}`, 20);
  if (!quota.allowed) { res.setHeader('Retry-After', quota.retryAfter); return res.status(429).json({ error: '登录请求过于频繁，请稍后重试' }); }
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  assert(email && password, '请输入邮箱和密码');
  const row = one('SELECT * FROM users WHERE lower(email) = ?', email);
  assert(row, '邮箱或密码不正确', 401);
  assert(row.status === 'active', '账号已被停用，请联系管理员', 403);
  assert(await verifyPasswordAsync(password, row.password_hash), '邮箱或密码不正确', 401);
  run('UPDATE users SET last_login_at = ?, last_login_ip = ?, updated_at = ? WHERE id = ?', nowIso(), clientIp(req), nowIso(), row.id);
  const user = mapUser(row);
  const token = signToken(user);
  setAuthCookie(res, token);
  logActivity(user, '登录工作台', 'user', String(user.id), '', clientIp(req));
  res.json({ user, token });
});

app.post('/api/auth/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: freshUser(req.user.id) });
});

app.patch('/api/auth/profile', requireAuth, (req, res) => {
  const name = String(req.body?.name ?? req.user.name).trim();
  assert(name.length >= 1 && name.length <= 30, '昵称需为 1–30 个字符');
  const color = /^#[0-9a-fA-F]{6}$/.test(req.body?.avatarColor || '') ? req.body.avatarColor : req.user.avatarColor;
  run('UPDATE users SET name = ?, avatar_color = ?, updated_at = ? WHERE id = ?', name, color, nowIso(), req.user.id);
  res.json({ user: freshUser(req.user.id) });
});

app.post('/api/auth/password', requireAuth, async (req, res) => {
  const current = String(req.body?.currentPassword || '');
  const next = String(req.body?.newPassword || '');
  assert(next.length >= 8, '新密码至少 8 位');
  assert(await verifyPasswordAsync(current, req.userRow.password_hash), '当前密码不正确', 400);
  run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', await hashPasswordAsync(next), nowIso(), req.user.id);
  logFromReq(req, '修改登录密码', 'user', String(req.user.id));
  res.json({ ok: true });
});

// ---------- meta / channels ----------
app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    ...settingsPublic(),
    resolutions: RESOLUTIONS,
    ratios: RATIOS,
    modes: MODES,
    categories: CATEGORIES,
    storage: { root: STORAGE_DIR, data: path.join(ROOT, 'data') }
  });
});

app.get('/api/channels', requireAuth, (req, res) => {
  res.json({ channels: channelPublicList(true), defaultChannelId: toInt(getSetting('default_channel_id', '0'), 0) || null });
});

// ---------- dashboard ----------
app.get('/api/dashboard', requireAuth, (req, res) => {
  const projectPage = readQueries.dashboardProjects(3);
  const dashboardStats = readQueries.dashboardStats();
  const stats = {
    projects: projectPage.total,
    videos: dashboardStats.videos || 0,
    active: dashboardStats.active || 0,
    failed: dashboardStats.failed || 0,
    totalDuration: toNumber(dashboardStats.total_duration, 0),
    shots: dashboardStats.shots || 0,
    readyShots: dashboardStats.ready_shots || 0
  };
  const channels = channelPublicList(true);
  const defaultChannelId = toInt(getSetting('default_channel_id', '0'), 0);
  const templates = all('SELECT * FROM prompt_templates ORDER BY is_featured DESC, usage_count DESC LIMIT 4').map(mapTemplate);
  res.json({
    user: freshUser(req.user.id),
    stats,
    projects: projectPage.rows.map(mapProject),
    recentGenerations: listGenerations({ limit: 5 }),
    channels,
    defaultChannelId,
    templates
  });
});

// ---------- projects / episodes / shots ----------
app.get('/api/projects', requireAuth, (req, res) => {
  const projects = readQueries.listProjects({
    search: req.query.search ? String(req.query.search) : '',
    status: req.query.status ? String(req.query.status) : ''
  }).map(mapProject);
  const counts = {};
  for (const r of all('SELECT status, COUNT(*) AS n FROM projects GROUP BY status')) counts[r.status] = r.n;
  res.json({ projects, counts });
});

app.post('/api/projects', requireAuth, (req, res) => {
  const title = String(req.body?.title || '').trim();
  assert(title.length >= 1 && title.length <= 40, '项目名称需为 1–40 个字符');
  const synopsis = String(req.body?.synopsis || '').trim().slice(0, 1000);
  const genre = String(req.body?.genre || '剧情').trim().slice(0, 20);
  const style = String(req.body?.style || '电影感 · 自然光影 · 细腻颗粒').trim().slice(0, 80);
  const aspect = RATIOS.includes(req.body?.aspectRatio) && req.body.aspectRatio !== '自适应' ? req.body.aspectRatio : '9:16';
  const theme = ['midnight', 'ember', 'jade', 'plum', 'cobalt', 'sand'].includes(req.body?.coverTheme) ? req.body.coverTheme : 'midnight';
  const now = nowIso();
  const settings = settingsPublic();
  const id = tx(() => {
    const pid = Number(run(
      `INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, status, owner_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?)`,
      title, synopsis, genre, style, aspect, theme, req.user.id, now, now
    ).lastInsertRowid);
    const eid = Number(run('INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, 1, ?, ?)', pid, '第一集 · 初见', now).lastInsertRowid);
    run(
      `INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
       VALUES (?, 'E01-F001', '新片段', 'omniref', ?, ?, ?, 1, 'draft', ?, ?)`,
      eid, aspect === '16:9' ? '16:9' : aspect, settings.defaultDuration || 5, settings.defaultResolution || '720P', now, now
    );
    return pid;
  });
  logFromReq(req, '新建短剧项目', 'project', String(id), title);
  res.status(201).json(getProjectDetail(id));
});

app.get('/api/projects/:id', requireAuth, (req, res) => {
  const detail = getProjectDetail(toInt(req.params.id));
  assert(detail, '项目不存在', 404);
  res.json(detail);
});

app.patch('/api/projects/:id', requireAuth, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM projects WHERE id = ?', id);
  assert(row, '项目不存在', 404);
  const fields = [];
  const params = [];
  function push(column, value) { fields.push(`${column} = ?`); params.push(value); }
  if (req.body.title !== undefined) {
    const title = String(req.body.title).trim();
    assert(title && title.length <= 40, '项目名称需为 1–40 个字符');
    push('title', title);
  }
  if (req.body.synopsis !== undefined) push('synopsis', String(req.body.synopsis).trim().slice(0, 1000));
  if (req.body.genre !== undefined) push('genre', String(req.body.genre).trim().slice(0, 20) || '剧情');
  if (req.body.style !== undefined) push('style', String(req.body.style).trim().slice(0, 80));
  if (req.body.aspectRatio !== undefined) {
    assert(RATIOS.includes(req.body.aspectRatio) && req.body.aspectRatio !== '自适应', '无效的画面比例');
    push('aspect_ratio', req.body.aspectRatio);
  }
  if (req.body.coverTheme !== undefined && ['midnight', 'ember', 'jade', 'plum', 'cobalt', 'sand'].includes(req.body.coverTheme)) push('cover_theme', req.body.coverTheme);
  if (req.body.status !== undefined && ['draft', 'in_progress', 'completed', 'archived'].includes(req.body.status)) push('status', req.body.status);
  if (req.body.coverAsset !== undefined) push('cover_asset', String(req.body.coverAsset || ''));
  if (!fields.length) return res.json(getProjectDetail(id));
  push('updated_at', nowIso());
  params.push(id);
  run(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`, ...params);
  logFromReq(req, '编辑短剧项目', 'project', String(id), req.body.title || row.title);
  res.json(getProjectDetail(id));
});

app.delete('/api/projects/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM projects WHERE id = ?', id);
  assert(row, '项目不存在', 404);
  run('DELETE FROM projects WHERE id = ?', id);
  logFromReq(req, '删除短剧项目', 'project', String(id), row.title);
  res.json({ ok: true });
});

app.post('/api/projects/:id/episodes', requireAuth, (req, res) => {
  const pid = toInt(req.params.id);
  assert(one('SELECT id FROM projects WHERE id = ?', pid), '项目不存在', 404);
  const max = one('SELECT MAX(number) AS n FROM episodes WHERE project_id = ?', pid)?.n || 0;
  const number = max + 1;
  const title = String(req.body?.title || `第${number}集 · 新篇章`).trim().slice(0, 40);
  const now = nowIso();
  const settings = settingsPublic();
  const project = one('SELECT * FROM projects WHERE id = ?', pid);
  const eid = tx(() => {
    const id = Number(run('INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, ?, ?, ?)', pid, number, title, now).lastInsertRowid);
    const code = `E${String(number).padStart(2, '0')}-F001`;
    run(
      `INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
       VALUES (?, ?, '新片段', 'omniref', ?, ?, ?, 1, 'draft', ?, ?)`,
      id, code, project.aspect_ratio || '9:16', settings.defaultDuration || 5, settings.defaultResolution || '720P', now, now
    );
    run('UPDATE projects SET updated_at = ? WHERE id = ?', now, pid);
    return id;
  });
  logFromReq(req, '新增分集', 'episode', String(eid), title);
  res.status(201).json(getProjectDetail(pid));
});

app.patch('/api/episodes/:id', requireAuth, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM episodes WHERE id = ?', id);
  assert(row, '分集不存在', 404);
  const title = String(req.body?.title || '').trim();
  assert(title && title.length <= 50, '分集标题需为 1–50 个字符');
  run('UPDATE episodes SET title = ? WHERE id = ?', title, id);
  run('UPDATE projects SET updated_at = ? WHERE id = ?', nowIso(), row.project_id);
  res.json({ id, projectId: row.project_id, number: row.number, title, createdAt: row.created_at });
});

app.delete('/api/episodes/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM episodes WHERE id = ?', id);
  assert(row, '分集不存在', 404);
  const count = one('SELECT COUNT(*) AS n FROM episodes WHERE project_id = ?', row.project_id)?.n || 0;
  assert(count > 1, '每个项目至少保留一个分集', 400);
  run('DELETE FROM episodes WHERE id = ?', id);
  run('UPDATE projects SET updated_at = ? WHERE id = ?', nowIso(), row.project_id);
  logFromReq(req, '删除分集', 'episode', String(id), row.title);
  res.json({ ok: true, project: getProjectDetail(row.project_id) });
});

app.post('/api/episodes/:id/shots', requireAuth, (req, res) => {
  const eid = toInt(req.params.id);
  const ep = one('SELECT e.*, p.aspect_ratio FROM episodes e JOIN projects p ON p.id = e.project_id WHERE e.id = ?', eid);
  assert(ep, '分集不存在', 404);
  const existing = all('SELECT code FROM shots WHERE episode_id = ?', eid);
  const max = existing.reduce((m, s) => Math.max(m, toInt(String(s.code).split('-F')[1], 0)), 0);
  const code = `E${String(ep.number).padStart(2, '0')}-F${String(max + 1).padStart(3, '0')}`;
  const title = String(req.body?.title || '新片段').trim().slice(0, 40) || '新片段';
  const settings = settingsPublic();
  const now = nowIso();
  const sid = Number(run(
    `INSERT INTO shots (episode_id, code, title, mode, ratio, duration, resolution, sort_order, status, created_at, updated_at)
     VALUES (?, ?, ?, 'omniref', ?, ?, ?, ?, 'draft', ?, ?)`,
    eid, code, title, ep.aspect_ratio || '9:16', settings.defaultDuration || 5, settings.defaultResolution || '720P', max + 1, now, now
  ).lastInsertRowid);
  run('UPDATE projects SET updated_at = ? WHERE id = ?', now, ep.project_id);
  res.status(201).json({ shot: mapShot(one('SELECT * FROM shots WHERE id = ?', sid)), projectId: ep.project_id });
});

app.patch('/api/shots/:id', requireAuth, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM shots WHERE id = ?', id);
  assert(row, '片段不存在', 404);
  const fields = [];
  const params = [];
  const push = (col, val) => { fields.push(`${col} = ?`); params.push(val); };
  const b = req.body || {};
  if (b.title !== undefined) { const t = String(b.title).trim(); assert(t && t.length <= 50, '片段标题需为 1–50 个字符'); push('title', t); }
  if (b.prompt !== undefined) push('prompt', String(b.prompt || '').slice(0, 8000));
  if (b.negativePrompt !== undefined) push('negative_prompt', String(b.negativePrompt || '').slice(0, 2000));
  if (b.mode !== undefined) { assert(MODES.includes(b.mode), '无效的创作模式'); push('mode', b.mode); }
  if (b.ratio !== undefined) { assert(RATIOS.includes(b.ratio), '无效的画面比例'); push('ratio', b.ratio); }
  if (b.duration !== undefined) { const d = toInt(b.duration, 0); assert(d >= 1 && d <= 60, '无效的视频时长'); push('duration', d); }
  if (b.resolution !== undefined) { assert(RESOLUTIONS.includes(b.resolution), '无效的分辨率'); push('resolution', b.resolution); }
  if (b.channelId !== undefined) push('channel_id', b.channelId ? toInt(b.channelId) : null);
  if (b.modelKey !== undefined) push('model_id', String(b.modelKey || '').slice(0, 100));
  if (b.voice !== undefined) push('voice', String(b.voice || '').slice(0, 80));
  if (b.references !== undefined) {
    assert(Array.isArray(b.references), 'references 必须是数组');
    push('references_json', JSON.stringify(cleanRefs(b.references, { requireAssets: false }).slice(0, 40)));
  }
  if (b.firstRef !== undefined) push('first_ref_json', b.firstRef ? JSON.stringify(cleanRefs([b.firstRef], { requireAssets: false })[0] || '') : '');
  if (b.lastRef !== undefined) push('last_ref_json', b.lastRef ? JSON.stringify(cleanRefs([b.lastRef], { requireAssets: false })[0] || '') : '');
  if (!fields.length) return res.json({ shot: mapShot(row) });
  push('updated_at', nowIso());
  params.push(id);
  run(`UPDATE shots SET ${fields.join(', ')} WHERE id = ?`, ...params);
  const ep = one('SELECT project_id FROM episodes WHERE id = ?', row.episode_id);
  if (ep) run('UPDATE projects SET updated_at = ? WHERE id = ?', nowIso(), ep.project_id);
  res.json({ shot: mapShot(one('SELECT * FROM shots WHERE id = ?', id)) });
});

app.delete('/api/shots/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM shots WHERE id = ?', id);
  assert(row, '片段不存在', 404);
  const count = one('SELECT COUNT(*) AS n FROM shots WHERE episode_id = ?', row.episode_id)?.n || 0;
  assert(count > 1, '每个分集至少保留一个片段', 400);
  run('DELETE FROM shots WHERE id = ?', id);
  logFromReq(req, '删除片段', 'shot', String(id), `${row.code} ${row.title}`);
  res.json({ ok: true });
});

app.post('/api/shots/:id/duplicate', requireAuth, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM shots WHERE id = ?', id);
  assert(row, '片段不存在', 404);
  const ep = one('SELECT e.*, p.aspect_ratio FROM episodes e JOIN projects p ON p.id = e.project_id WHERE e.id = ?', row.episode_id);
  const now = nowIso();
  const { sid, finalCode } = tx(() => {
    const max = one('SELECT MAX(sort_order) AS n FROM shots WHERE episode_id = ?', row.episode_id)?.n || 0;
    const finalCode = nextDuplicateCode(row.code, all('SELECT code FROM shots WHERE episode_id = ?', row.episode_id).map((shot) => shot.code));
    const sid = Number(run(
    `INSERT INTO shots (episode_id, code, title, prompt, negative_prompt, mode, ratio, duration, resolution, channel_id, model_id, voice, references_json, first_ref_json, last_ref_json, sort_order, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    row.episode_id, finalCode, row.title, row.prompt, row.negative_prompt, row.mode, row.ratio, row.duration, row.resolution,
    row.channel_id, row.model_id, row.voice, row.references_json, row.first_ref_json, row.last_ref_json, max + 1, now, now
    ).lastInsertRowid);
    return { sid, finalCode };
  });
  run('UPDATE projects SET updated_at = ? WHERE id = ?', now, ep.project_id);
  logFromReq(req, '复制片段', 'shot', String(sid), `${row.code} → ${finalCode}`);
  res.status(201).json({ shot: mapShot(one('SELECT * FROM shots WHERE id = ?', sid)), projectId: ep.project_id });
});

app.get('/api/shots/:id/generations', requireAuth, (req, res) => {
  const id = toInt(req.params.id);
  assert(one('SELECT id FROM shots WHERE id = ?', id), '片段不存在', 404);
  res.json({ generations: listGenerations({ shotId: id, limit: 40 }) });
});

// ---------- generations ----------
app.post('/api/generations', requireAuth, (req, res) => {
  const b = req.body || {};
  const channelRow = one('SELECT * FROM channels WHERE id = ?', toInt(b.channelId));
  assert(channelRow, '请选择可用的 API 渠道', 400);
  assert(channelRow.enabled, '所选 API 渠道已停用，请更换渠道或前往管理后台启用', 400);
  assert(['seedance', 'ark', 'openai_video', 'demo'].includes(channelRow.provider), '所选渠道协议暂不支持提交任务', 400);
  if (channelRow.provider !== 'demo' && !channelRow.api_key_enc) {
    assert(false, '所选 API 渠道尚未配置 API Key，请先在管理后台完善渠道配置', 400);
  }
  const models = jsonParse(channelRow.models_json, []).filter((m) => (m.kind || 'video') === 'video');
  const model = models.find((m) => m.key === b.modelKey) || models.find((m) => m.id === b.modelKey);
  assert(model, '所选模型不存在，请重新选择 API 渠道', 400);
  const mode = String(b.mode || 'text');
  assert(MODES.includes(mode), '无效的创作模式');
  assert((model.modes || []).includes(mode), `模型「${model.name}」不支持所选创作模式`);
  const prompt = String(b.prompt || '').trim();
  assert(prompt.length >= 2, '请填写画面描述（至少 2 个字）');
  assert(prompt.length <= 8000, '画面描述不能超过 8000 个字符');
  const negativePrompt = String(b.negativePrompt || '').trim().slice(0, 2000);
  const duration = toInt(b.duration, 0);
  assert((model.durations || []).includes(duration), `模型「${model.name}」不支持 ${duration} 秒时长`);
  const resolution = String(b.resolution || '').toUpperCase();
  assert((model.resolutions || []).includes(resolution), `模型「${model.name}」不支持 ${resolution} 分辨率`);
  const ratio = String(b.ratio || '');
  assert((model.ratios || []).includes(ratio), `模型「${model.name}」不支持 ${ratio} 画幅`);

  let references = [];
  if (mode !== 'text') {
    references = cleanRefs(Array.isArray(b.references) ? b.references : [], { requireAssets: false });
    if (mode === 'omniref') {
      assert(references.length >= 1, '全能参考模式至少需要上传或选择一个参考素材');
      if (channelRow.provider === 'seedance' && /seedance-2\.0/.test(resolveModelId(model, mode))) {
        const images = references.filter((r) => r.mediaType === 'image').length;
        const videos = references.filter((r) => r.mediaType === 'video').length;
        const audios = references.filter((r) => r.mediaType === 'audio').length;
        assert(images <= 9 && videos <= 3 && audios <= 3, 'Seedance 2.0 最多支持 9 张参考图、3 段参考视频、3 段参考音频');
      }
    }
    if (mode === 'first_last') {
      const images = references.filter((r) => r.mediaType === 'image');
      assert(images.length >= 1, '首尾帧模式至少需要一张首帧图片');
      assert(images.length <= 2, '首尾帧模式最多支持首帧与尾帧两张图片');
      references = images.slice(0, 2).map((r, i) => ({ ...r, slot: i === 0 ? 'first' : 'last' }));
    }
  }
  const voice = String(b.voice || '').trim().slice(0, 100);

  const shot = b.shotId ? one('SELECT * FROM shots WHERE id = ?', toInt(b.shotId)) : null;
  if (b.shotId) assert(shot, '片段不存在', 404);
  let project = null;
  let episodeId = null;
  if (shot) {
    const ep = one('SELECT * FROM episodes WHERE id = ?', shot.episode_id);
    episodeId = ep?.id || null;
    project = ep ? one('SELECT * FROM projects WHERE id = ?', ep.project_id) : null;
  } else if (b.projectId) {
    project = one('SELECT * FROM projects WHERE id = ?', toInt(b.projectId));
  }

  const costEstimate = Math.round(model.pricePerSecond * duration * 100) / 100;
  const creditsCharged = Math.ceil(costEstimate * 100);
  const genId = newId('gen');
  const now = nowIso();
  const resolvedModelId = resolveModelId(model, mode);
  tx(() => {
    const currentUser = one('SELECT credits FROM users WHERE id = ?', req.user.id);
    assert(currentUser && currentUser.credits >= creditsCharged, `可用算力不足，本次预计需要 ${creditsCharged} 算力`, 402);
    if (creditsCharged > 0) {
      run('UPDATE users SET credits = credits - ?, updated_at = ? WHERE id = ?', creditsCharged, now, req.user.id);
    }
    run(
      `INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, negative_prompt, duration, resolution, ratio, references_json, voice, options_json, status, progress, stage, cost_estimate, currency, credits_charged, logs_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '排队中', ?, 'CNY', ?, ?, ?, ?)`,
      genId, project?.id || null, episodeId, shot?.id || null, req.user.id, channelRow.id, channelRow.name, channelRow.provider,
      resolvedModelId, model.key, model.name, mode, prompt, negativePrompt, duration, resolution, ratio, JSON.stringify(references), voice,
      JSON.stringify({ generateAudio: b.options?.generateAudio !== false && model.supportsAudio !== false }), costEstimate, creditsCharged,
      JSON.stringify([{ at: now, level: 'info', message: `任务已创建，渠道：${channelRow.name}，模型：${model.name}` }]), now, now
    );
    if (shot) {
      run(
        `UPDATE shots SET channel_id = ?, model_id = ?, mode = ?, ratio = ?, duration = ?, resolution = ?, prompt = ?, negative_prompt = ?, voice = ?, references_json = ?, first_ref_json = ?, last_ref_json = ?, status = 'generating', updated_at = ? WHERE id = ?`,
        channelRow.id, model.key, mode, ratio, duration, resolution, prompt, negativePrompt, voice,
        JSON.stringify(mode === 'first_last' ? [] : references),
        mode === 'first_last' ? JSON.stringify(references[0] || '') : '',
        mode === 'first_last' ? JSON.stringify(references[1] || '') : '',
        now, shot.id
      );
    }
    if (project) run('UPDATE projects SET updated_at = ? WHERE id = ?', now, project.id);
    completeAgentTask(req, { generation: getGenerationFull(genId) });
  });
  logFromReq(req, '提交视频生成任务', 'generation', genId, `${channelRow.name} · ${model.name} · ${duration}s · ${resolution} · ${ratio}`);
  const generation = getGenerationFull(genId);
  kickWorker();
  res.status(201).json({ generation });
});

app.get('/api/generations', requireAuth, (req, res) => {
  const generations = listGenerations({
    shotId: req.query.shotId ? toInt(req.query.shotId) : undefined,
    projectId: req.query.projectId ? toInt(req.query.projectId) : undefined,
    status: req.query.status ? String(req.query.status) : undefined,
    search: req.query.search ? String(req.query.search) : undefined,
    limit: req.query.limit ? toInt(req.query.limit, 60) : 60,
    includeDetails: req.query.includeDetails !== 'false'
  });
  const stats = {
    total: one('SELECT COUNT(*) AS n FROM generations')?.n || 0,
    active: one("SELECT COUNT(*) AS n FROM generations WHERE status IN ('queued','submitting','processing')")?.n || 0,
    succeeded: one("SELECT COUNT(*) AS n FROM generations WHERE status = 'succeeded'")?.n || 0,
    failed: one("SELECT COUNT(*) AS n FROM generations WHERE status = 'failed'")?.n || 0,
    canceled: one("SELECT COUNT(*) AS n FROM generations WHERE status = 'canceled'")?.n || 0
  };
  res.json({ generations, stats });
});

app.get('/api/generations/:id', requireAuth, (req, res) => {
  const generation = getGenerationFull(req.params.id);
  assert(generation, '任务不存在', 404);
  res.json({ generation, user: freshUser(req.user.id) });
});

app.post('/api/generations/:id/cancel', requireAuth, (req, res) => {
  const result = cancelGeneration(req.params.id, req.user);
  if (!result.ok) return res.status(result.status).json({ error: result.message });
  logFromReq(req, '取消生成任务', 'generation', req.params.id, result.message);
  res.json({ ok: true, message: result.message, generation: getGenerationFull(req.params.id), user: freshUser(req.user.id) });
});

app.post('/api/generations/:id/retry', requireAuth, (req, res) => {
  const original = one('SELECT * FROM generations WHERE id = ?', req.params.id);
  assert(original, '原任务不存在', 404);
  if (req.user.role !== 'admin' && original.user_id !== req.user.id) assert(false, '无权重试该任务', 403);
  const channelRow = original.channel_id ? one('SELECT * FROM channels WHERE id = ?', original.channel_id) : null;
  assert(channelRow && channelRow.enabled, '原渠道已停用或删除，请回到创作台重新选择渠道');
  const models = jsonParse(channelRow.models_json, []).filter((m) => (m.kind || 'video') === 'video');
  const model = models.find((m) => m.key === original.model_key) || models.find((m) => m.id === original.model_id);
  assert(model, '原模型已从渠道中移除，请重新选择模型');
  const costEstimate = Math.round(model.pricePerSecond * original.duration * 100) / 100;
  const creditsCharged = Math.ceil(costEstimate * 100);
  const genId = newId('gen');
  const now = nowIso();
  const refs = cleanRefs(jsonParse(original.references_json, []), { requireAssets: false });
  tx(() => {
    const currentUser = one('SELECT credits FROM users WHERE id = ?', req.user.id);
    assert(currentUser && currentUser.credits >= creditsCharged, `可用算力不足，本次重试需要 ${creditsCharged} 算力`, 402);
    if (creditsCharged > 0) run('UPDATE users SET credits = credits - ?, updated_at = ? WHERE id = ?', creditsCharged, now, req.user.id);
    run(
      `INSERT INTO generations (id, project_id, episode_id, shot_id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, mode, prompt, negative_prompt, duration, resolution, ratio, references_json, voice, options_json, status, progress, stage, cost_estimate, currency, credits_charged, logs_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '排队中', ?, 'CNY', ?, ?, ?, ?)`,
      genId, original.project_id, original.episode_id, original.shot_id, req.user.id, channelRow.id, channelRow.name, channelRow.provider,
      resolveModelId(model, original.mode), model.key, model.name, original.mode, original.prompt, original.negative_prompt, original.duration,
      original.resolution, original.ratio, JSON.stringify(refs), original.voice, original.options_json, costEstimate, creditsCharged,
      JSON.stringify([
        { at: now, level: 'info', message: `从任务 ${original.id} 重试创建` },
        { at: now, level: 'info', message: `渠道：${channelRow.name}，模型：${model.name}` }
      ]), now, now
    );
    if (original.shot_id) run("UPDATE shots SET status = 'generating', updated_at = ? WHERE id = ?", now, original.shot_id);
    completeAgentTask(req, { generation: getGenerationFull(genId), user: freshUser(req.user.id) });
  });
  logFromReq(req, '重试视频生成任务', 'generation', genId, `来源 ${original.id}`);
  kickWorker();
  res.status(201).json({ generation: getGenerationFull(genId), user: freshUser(req.user.id) });
});

app.delete('/api/generations/:id', requireAuth, requireAdmin, (req, res) => {
  const row = one('SELECT * FROM generations WHERE id = ?', req.params.id);
  assert(row, '任务不存在', 404);
  assert(!['queued', 'submitting', 'processing'].includes(row.status), '进行中的任务不能删除，请先取消或等待完成', 409);
  if (row.local_video_path) {
    const file = storagePath(row.local_video_path);
    if (fileExists(file)) { try { fs.unlinkSync(file); } catch {} }
  }
  const thumb = storagePath('thumbs', `${row.id}.jpg`);
  if (fileExists(thumb)) { try { fs.unlinkSync(thumb); } catch {} }
  run('DELETE FROM generations WHERE id = ?', row.id);
  logFromReq(req, '删除生成记录', 'generation', row.id, row.model_name);
  res.json({ ok: true });
});

// ---------- image generations ----------
const IMAGE_JOIN = `
  SELECT ig.*, u.name AS user_name FROM image_generations ig
  LEFT JOIN users u ON u.id = ig.user_id
`;

function getImageFull(id) {
  const row = one(`${IMAGE_JOIN} WHERE ig.id = ?`, id);
  return row ? mapImageGenerationWithRetention(row) : null;
}

function mapImageGenerationWithRetention(row) {
  const mapped = mapImageGeneration(row);
  if (!mapped) return null;
  return { ...mapped, expiredAt: row.expired_at || null };
}

function listImageGenerations({ status, search, limit = 80, includeDetails = true } = {}) {
  const where = [];
  const params = [];
  if (status) {
    if (status === 'active') where.push("ig.status IN ('queued','submitting','processing')");
    else { where.push('ig.status = ?'); params.push(status); }
  }
  if (search) {
    const q = `%${escapeLike(search)}%`;
    where.push("(ig.prompt LIKE ? ESCAPE '\\' OR ig.model_name LIKE ? ESCAPE '\\' OR ig.id LIKE ? ESCAPE '\\' OR IFNULL(u.name,'') LIKE ? ESCAPE '\\')");
    params.push(q, q, q, q);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(200, Math.max(1, toInt(limit, 80)));
  const columns = includeDetails ? 'ig.*' : `ig.id, ig.user_id, ig.channel_id, ig.channel_name,
    ig.provider, ig.model_id, ig.model_key, ig.model_name, ig.prompt, ig.resolution, ig.ratio, ig.output_format,
    ig.quality, ig.transparent, ig.status, ig.progress, ig.stage, ig.provider_task_id, ig.image_url,
    ig.thumb_url, ig.width, ig.height, ig.error_message, ig.cost_estimate, ig.actual_cost, ig.currency,
    ig.credits_charged, ig.refunded, ig.elapsed_ms, ig.created_at, ig.started_at, ig.completed_at, ig.updated_at, ig.expired_at`;
  const query = includeDetails ? IMAGE_JOIN : IMAGE_JOIN.replace('SELECT ig.*', `SELECT ${columns}`);
  return all(`${query} ${clause} ORDER BY ig.created_at DESC, ig.rowid DESC LIMIT ${safeLimit}`, ...params).map(mapImageGenerationWithRetention);
}

function imageStats() {
  return {
    total: one('SELECT COUNT(*) AS n FROM image_generations')?.n || 0,
    active: one("SELECT COUNT(*) AS n FROM image_generations WHERE status IN ('queued','submitting','processing')")?.n || 0,
    succeeded: one("SELECT COUNT(*) AS n FROM image_generations WHERE status = 'succeeded'")?.n || 0,
    failed: one("SELECT COUNT(*) AS n FROM image_generations WHERE status = 'failed'")?.n || 0,
    canceled: one("SELECT COUNT(*) AS n FROM image_generations WHERE status = 'canceled'")?.n || 0
  };
}

app.get('/api/image-generations', requireAuth, (req, res) => {
  const generations = listImageGenerations({
    status: req.query.status ? String(req.query.status) : undefined,
    search: req.query.search ? String(req.query.search) : undefined,
    limit: req.query.limit ? toInt(req.query.limit, 80) : 80,
    includeDetails: req.query.includeDetails !== 'false'
  });
  res.json({ generations, stats: imageStats() });
});

app.post('/api/image-generations', requireAuth, (req, res) => {
  const b = req.body || {};
  const channelRow = one('SELECT * FROM channels WHERE id = ?', toInt(b.channelId));
  assert(channelRow, '请选择可用的 API 渠道', 400);
  assert(channelRow.enabled, '所选 API 渠道已停用，请更换渠道或前往管理后台启用', 400);
  if (channelRow.provider !== 'demo' && !channelRow.api_key_enc) assert(false, '所选 API 渠道尚未配置 API Key，请先在管理后台完善渠道配置', 400);
  const models = jsonParse(channelRow.models_json, []).filter((m) => m.kind === 'image');
  const model = models.find((m) => m.key === b.modelKey) || models.find((m) => m.id === b.modelKey);
  assert(model, '所选渠道没有该图片模型，请重新选择', 400);
  const prompt = String(b.prompt || '').trim();
  assert(prompt.length >= 2, '请填写图片描述（至少 2 个字）');
  assert(prompt.length <= 8000, '图片描述不能超过 8000 个字符');
  let resolution = String(b.resolution || model.resolutions[0] || '1K').toUpperCase();
  assert(model.resolutions.includes(resolution), `模型「${model.name}」不支持 ${resolution} 分辨率`);
  let outputFormat = String(b.outputFormat || model.outputFormats?.[0] || 'png').toLowerCase();
  if (outputFormat === 'jpg') outputFormat = 'jpeg';
  const allowedFormats = model.outputFormats?.length ? model.outputFormats : ['png'];
  assert(allowedFormats.includes(outputFormat), `模型「${model.name}」不支持 ${outputFormat.toUpperCase()} 输出`);
  let ratio = String(b.ratio || model.ratios[0] || '1:1');
  if (ratio === '自适应') ratio = 'auto';
  let transparent = Boolean(b.transparent) && Boolean(model.supportsTransparent);
  if (transparent) {
    assert(allowedFormats.includes('png'), '当前模型不支持透明背景输出');
    outputFormat = 'png';
  }
  if (outputFormat === 'gif') {
    assert(model.resolutions.includes('1K'), '当前模型不支持 GIF 动图所需的 1K 输出');
    resolution = '1K';
    ratio = 'auto';
  } else {
    assert(model.ratios.includes(ratio), `模型「${model.name}」不支持 ${ratio === 'auto' ? '自适应' : ratio} 画幅`);
  }
  let quality = '';
  if (model.supportsQuality) {
    const opts = model.qualityOptions?.length ? model.qualityOptions : ['auto', 'low', 'medium', 'high'];
    quality = String(b.quality || 'auto');
    if (!opts.includes(quality)) quality = 'auto';
  }
  let references = cleanRefs(Array.isArray(b.references) ? b.references : [], { requireAssets: false }).filter((r) => r.mediaType === 'image');
  if (references.length > 0) {
    assert(model.supportsEdit, `模型「${model.name}」仅支持文生图，请移除参考图后再生成`);
    assert(references.length <= (model.maxRefs || 0), `模型「${model.name}」最多支持 ${model.maxRefs || 0} 张参考图`);
  }
  const price = Number(model.priceByResolution?.[resolution] ?? model.price ?? 0);
  const costEstimate = Math.round(Math.max(0, price) * 1000) / 1000;
  const creditsCharged = Math.ceil(costEstimate * 100);
  const id = newId('img');
  const now = nowIso();
  tx(() => {
    const currentUser = one('SELECT credits FROM users WHERE id = ?', req.user.id);
    assert(currentUser && currentUser.credits >= creditsCharged, `可用算力不足，本次生成预计需要 ${creditsCharged} 算力`, 402);
    if (creditsCharged > 0) run('UPDATE users SET credits = credits - ?, updated_at = ? WHERE id = ?', creditsCharged, now, req.user.id);
    run(
      `INSERT INTO image_generations (id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, quality, transparent, references_json, status, progress, stage, cost_estimate, currency, credits_charged, logs_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '排队中', ?, 'CNY', ?, ?, ?, ?)`,
      id, req.user.id, channelRow.id, channelRow.name, channelRow.provider, model.id, model.key, model.name, prompt,
      resolution, ratio, outputFormat, quality, transparent ? 1 : 0, JSON.stringify(references), costEstimate, creditsCharged,
      JSON.stringify([{ at: now, level: 'info', message: `图片任务已创建，渠道：${channelRow.name}，模型：${model.name}` }]), now, now
    );
    completeAgentTask(req, { generation: getImageFull(id) });
  });
  logFromReq(req, '提交图片生成任务', 'image_generation', id, `${channelRow.name} · ${model.name} · ${resolution} · ${ratio} · ${outputFormat.toUpperCase()}`);
  kickImageWorker();
  res.status(201).json({ generation: getImageFull(id) });
});

app.get('/api/image-generations/:id', requireAuth, (req, res) => {
  const generation = getImageFull(req.params.id);
  assert(generation, '图片任务不存在', 404);
  res.json({ generation, user: freshUser(req.user.id) });
});

app.post('/api/image-generations/:id/cancel', requireAuth, (req, res) => {
  const result = cancelImageGeneration(req.params.id, req.user);
  if (!result.ok) return res.status(result.status).json({ error: result.message });
  logFromReq(req, '取消图片任务', 'image_generation', req.params.id, result.message);
  res.json({ ok: true, message: result.message, generation: getImageFull(req.params.id), user: freshUser(req.user.id) });
});

app.post('/api/image-generations/:id/retry', requireAuth, (req, res) => {
  const original = one('SELECT * FROM image_generations WHERE id = ?', req.params.id);
  assert(original, '原图片任务不存在', 404);
  if (req.user.role !== 'admin' && original.user_id !== req.user.id) assert(false, '无权重试该任务', 403);
  const channelRow = original.channel_id ? one('SELECT * FROM channels WHERE id = ?', original.channel_id) : null;
  assert(channelRow && channelRow.enabled, '原渠道已停用或删除，请重新选择渠道');
  const models = jsonParse(channelRow.models_json, []).filter((m) => m.kind === 'image');
  const model = models.find((m) => m.key === original.model_key) || models.find((m) => m.id === original.model_id);
  assert(model, '原图片模型已从渠道中移除，请重新选择模型');
  const resolution = original.resolution;
  const price = Number(model.priceByResolution?.[resolution] ?? model.price ?? 0);
  const costEstimate = Math.round(Math.max(0, price) * 1000) / 1000;
  const creditsCharged = Math.ceil(costEstimate * 100);
  const refs = cleanRefs(jsonParse(original.references_json, []), { requireAssets: false }).filter((r) => r.mediaType === 'image');
  const id = newId('img');
  const now = nowIso();
  tx(() => {
    const currentUser = one('SELECT credits FROM users WHERE id = ?', req.user.id);
    assert(currentUser && currentUser.credits >= creditsCharged, `可用算力不足，本次重试需要 ${creditsCharged} 算力`, 402);
    if (creditsCharged > 0) run('UPDATE users SET credits = credits - ?, updated_at = ? WHERE id = ?', creditsCharged, now, req.user.id);
    run(
      `INSERT INTO image_generations (id, user_id, channel_id, channel_name, provider, model_id, model_key, model_name, prompt, resolution, ratio, output_format, quality, transparent, references_json, status, progress, stage, cost_estimate, currency, credits_charged, logs_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, '排队中', ?, 'CNY', ?, ?, ?, ?)`,
      id, req.user.id, channelRow.id, channelRow.name, channelRow.provider, model.id, model.key, model.name, original.prompt,
      resolution, original.ratio, original.output_format, original.quality || '', original.transparent, JSON.stringify(refs), costEstimate, creditsCharged,
      JSON.stringify([{ at: now, level: 'info', message: `从图片任务 ${original.id} 重试创建` }, { at: now, level: 'info', message: `渠道：${channelRow.name}，模型：${model.name}` }]), now, now
    );
    completeAgentTask(req, { generation: getImageFull(id), user: freshUser(req.user.id) });
  });
  logFromReq(req, '重试图片生成任务', 'image_generation', id, `来源 ${original.id}`);
  kickImageWorker();
  res.status(201).json({ generation: getImageFull(id), user: freshUser(req.user.id) });
});

app.post('/api/image-generations/:id/save-asset', requireAuth, async (req, res) => {
  const result = await saveImageToAsset({ db, storageDir: STORAGE_DIR, generationId: req.params.id, userId: req.user.id, input: req.body || {} });
  const asset = one('SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?', result.assetId);
  if (!result.alreadySaved) logFromReq(req, '保存生成图片到资产库', 'asset', String(result.assetId), `${asset.name} · ${asset.project_title || '根目录/通用素材'} · ${asset.category}`);
  res.status(result.alreadySaved ? 200 : 201).json({ asset: mapAsset(asset), alreadySaved: result.alreadySaved });
});

app.delete('/api/image-generations/:id', requireAuth, requireAdmin, (req, res) => {
  const row = one('SELECT * FROM image_generations WHERE id = ?', req.params.id);
  assert(row, '图片任务不存在', 404);
  assert(!['queued', 'submitting', 'processing'].includes(row.status), '进行中的任务不能删除', 409);
  if (row.local_image_path) {
    const file = storagePath(row.local_image_path);
    if (fileExists(file)) { try { fs.unlinkSync(file); } catch {} }
  }
  const thumb = storagePath('thumbs', `img_${row.id}.jpg`);
  if (fileExists(thumb)) { try { fs.unlinkSync(thumb); } catch {} }
  run('DELETE FROM image_generations WHERE id = ?', row.id);
  logFromReq(req, '删除图片记录', 'image_generation', row.id, row.model_name);
  res.json({ ok: true });
});

// ---------- assets ----------
const allowedExt = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.mov', '.webm', '.mp3', '.wav', '.m4a', '.ogg', '.flac']);
const uploadStorage = multer.diskStorage({
  destination(req, file, cb) { cb(null, storagePath('uploads')); },
  filename(req, file, cb) {
    let ext = path.extname(file.originalname || '').toLowerCase();
    if (!allowedExt.has(ext)) {
      const map = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mp4': '.m4a', 'audio/ogg': '.ogg', 'audio/flac': '.flac' };
      ext = map[file.mimetype] || '.bin';
    }
    cb(null, `${Date.now()}_${newId('f')}${ext}`);
  }
});
function uploadFileFilter(req, file, cb) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const okMime = /^(image|video|audio)\//.test(file.mimetype || '');
  if (String(file.mimetype || '').toLowerCase().includes('svg') || ext === '.svg') cb(Object.assign(new Error('请上传 JPG / PNG / WebP 等位图素材，不支持 SVG'), { status: 400 }));
  else if (okMime || allowedExt.has(ext)) cb(null, true);
  else cb(Object.assign(new Error('仅支持图片、视频或音频素材'), { status: 400 }));
}
function decodeUploadFilename(value) {
  const raw = String(value || '');
  if (!raw || [...raw].some((char) => char.codePointAt(0) > 0xff)) return raw;
  const decoded = Buffer.from(raw, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? raw : decoded;
}
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
const BATCH_UPLOAD_MAX_FILES = 50;
const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: uploadFileFilter
});
const batchUpload = multer({
  storage: uploadStorage,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: BATCH_UPLOAD_MAX_FILES },
  fileFilter: uploadFileFilter
});

function removeUploadedFile(filePath) {
  if (fileExists(filePath)) {
    try { fs.unlinkSync(filePath); } catch {}
  }
}

function removeUploadedFiles(files) {
  for (const file of Array.isArray(files) ? files : []) removeUploadedFile(file?.path);
}

function parseAssetTags(value) {
  const items = Array.isArray(value) ? value : String(value || '').split(/[,，]/);
  return items.map((item) => String(item).trim()).filter(Boolean).slice(0, 12);
}

function parseAssetCategory(value, { strict = false } = {}) {
  const category = String(value ?? 'other').trim();
  if (CATEGORIES.includes(category)) return category;
  if (strict) assert(false, '无效的素材分类', 400);
  return 'other';
}

async function saveUploadedAsset(file, { userId, projectId, category, name, tags, description }) {
  let filePath = file.path;
  let generatedThumbPath = '';
  const cleanup = () => {
    removeUploadedFile(filePath);
    if (generatedThumbPath) removeUploadedFile(generatedThumbPath);
  };
  try {
    let mime = file.mimetype || '';
    const ext = path.extname(file.filename).toLowerCase();
    let type = mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image' : null;
    if (!type) type = ['.mp4', '.mov', '.webm'].includes(ext) ? 'video' : ['.mp3', '.wav', '.m4a', '.ogg', '.flac'].includes(ext) ? 'audio' : 'image';
    let width = null, height = null, duration = null, thumbPath = '';
    if (type === 'image') {
      try {
        const meta = await sharp(filePath).metadata();
        width = meta.width || null; height = meta.height || null;
        if ((meta.width || 0) * (meta.height || 0) > 16000000) {
          const resized = sharp(filePath).resize({ width: 4096, height: 4096, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 });
          const out = `${filePath}.jpg`;
          await resized.toFile(out);
          removeUploadedFile(filePath);
          filePath = out;
          const newMeta = await sharp(out).metadata();
          width = newMeta.width || width; height = newMeta.height || height;
          file.filename = path.basename(out);
          file.size = fs.statSync(out).size;
          mime = 'image/jpeg';
        }
      } catch {}
    } else {
      const probe = await probeMedia(filePath);
      width = probe.width || null; height = probe.height || null; duration = probe.duration || null;
      if (type === 'video' && probe.hasVideo) {
        const thumbName = `${path.parse(file.filename).name}.jpg`;
        const thumbFull = storagePath('thumbs', thumbName);
        if (await extractThumb(filePath, thumbFull, Math.min(0.5, (duration || 2) / 4))) {
          thumbPath = `/media/thumbs/${thumbName}`;
          generatedThumbPath = thumbFull;
        }
      }
    }
    const fileUrl = `/media/uploads/${file.filename}`;
    const now = nowIso();
    const info = run(
      `INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, mime, size, width, height, duration, tags_json, description, is_system, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      projectId, name, type, category, fileUrl, thumbPath, mime, file.size || fs.statSync(filePath).size,
      width, height, duration, JSON.stringify(tags), description, userId, now, now
    );
    const id = Number(info.lastInsertRowid);
    const row = one('SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?', id);
    return mapAsset(row);
  } catch (error) {
    cleanup();
    throw error;
  }
}

function batchUploadMiddleware(req, res, next) {
  batchUpload.array('files', BATCH_UPLOAD_MAX_FILES)(req, res, (error) => {
    if (!error) return next();
    removeUploadedFiles(req.files);
    next(error);
  });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function batchUploadFingerprint(files, { projectId, category, tags, description }) {
  const fileRecords = [];
  for (const file of files) {
    fileRecords.push({
      originalName: file.originalname || '', mime: file.mimetype || '',
      size: file.size || 0, sha256: await sha256File(file.path)
    });
  }
  const payload = JSON.stringify({ projectId, category, tags, description, files: fileRecords });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

app.get('/api/assets', requireAuth, (req, res) => {
  const where = [];
  const params = [];
  if (req.query.type) { where.push('a.type = ?'); params.push(String(req.query.type)); }
  if (req.query.category && req.query.category !== 'all') { where.push('a.category = ?'); params.push(String(req.query.category)); }
  if (req.query.projectId) { where.push('a.project_id = ?'); params.push(toInt(req.query.projectId)); }
  if (req.query.search) {
    const q = `%${escapeLike(req.query.search)}%`;
    where.push("(a.name LIKE ? ESCAPE '\\' OR a.description LIKE ? ESCAPE '\\' OR a.tags_json LIKE ? ESCAPE '\\')");
    params.push(q, q, q);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = all(
    `SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id ${clause} ORDER BY a.is_system DESC, a.created_at DESC LIMIT 400`,
    ...params
  );
  const counts = {};
  for (const r of all('SELECT category, COUNT(*) AS n FROM assets GROUP BY category')) counts[r.category] = r.n;
  res.json({ assets: rows.map(mapAsset), counts });
});

app.post('/api/assets', requireAuth, upload.single('file'), async (req, res) => {
  assert(req.file, '请选择要上传的文件');
  req.file.originalname = decodeUploadFilename(req.file.originalname);
  const category = parseAssetCategory(req.body.category);
  const projectId = req.body.projectId && one('SELECT id FROM projects WHERE id = ?', toInt(req.body.projectId)) ? toInt(req.body.projectId) : null;
  const originalBase = path.basename(req.file.originalname || '未命名素材', path.extname(req.file.originalname || ''));
  const name = String(req.body.name || originalBase).trim().slice(0, 80) || '未命名素材';
  const asset = await saveUploadedAsset(req.file, {
    userId: req.user.id, projectId, category, name,
    tags: parseAssetTags(req.body.tags),
    description: String(req.body.description || '').trim().slice(0, 500)
  });
  logFromReq(req, '上传素材', 'asset', String(asset.id), name);
  res.status(201).json({ asset });
});

app.post('/api/assets/batch', requireAuth, batchUploadMiddleware, async (req, res) => {
  const files = Array.isArray(req.files) ? req.files : [];
  for (const file of files) file.originalname = decodeUploadFilename(file.originalname);
  let requestKey = '';
  try {
    assert(files.length > 0, '请至少上传一个文件');
    assert(files.length <= BATCH_UPLOAD_MAX_FILES, `单次最多上传 ${BATCH_UPLOAD_MAX_FILES} 个文件`);
    const category = parseAssetCategory(req.body.category, { strict: true });
    let projectId = null;
    if (req.body.projectId !== undefined && String(req.body.projectId).trim() !== '') {
      projectId = toInt(req.body.projectId, 0);
      assert(projectId > 0 && one('SELECT id FROM projects WHERE id = ?', projectId), '所属项目不存在', 404);
    }
    const tags = parseAssetTags(req.body.tags);
    const description = String(req.body.description || '').trim().slice(0, 500);
    if (req.agent && req.headers['idempotency-key'] !== undefined) {
      requestKey = String(req.headers['idempotency-key']).trim();
      assert(/^[a-zA-Z0-9._:-]{8,128}$/.test(requestKey), 'Idempotency-Key 需为 8–128 位字母、数字、点、下划线、冒号或连字符');
      const fingerprint = await batchUploadFingerprint(files, { projectId, category, tags, description });
      const idempotency = claimAgentIdempotency(req.agent.keyId, requestKey, fingerprint);
      if (idempotency.state === 'conflict') {
        removeUploadedFiles(files);
        return res.status(409).json({ error: '此 Idempotency-Key 已用于不同请求', code: 'idempotency_conflict' });
      }
      if (idempotency.state === 'pending') {
        removeUploadedFiles(files);
        return res.status(409).json({ error: '此请求正在执行或结果待核实，请稍后查询素材列表', code: 'request_in_progress' });
      }
      if (idempotency.state === 'replay') {
        removeUploadedFiles(files);
        res.setHeader('Idempotency-Replayed', 'true');
        return res.status(idempotency.status).json(idempotency.payload);
      }
    }
    const assets = [];
    const errors = [];
    for (const file of files) {
      try {
        const originalBase = path.basename(file.originalname || '未命名素材', path.extname(file.originalname || ''));
        const name = String(originalBase).trim().slice(0, 80) || '未命名素材';
        const asset = await saveUploadedAsset(file, {
          userId: req.user.id, projectId, category, name, tags, description
        });
        assets.push(asset);
        logFromReq(req, '批量上传素材', 'asset', String(asset.id), asset.name);
      } catch (error) {
        removeUploadedFile(file.path);
        errors.push({ fileName: file.originalname || '', error: error.message || '上传失败' });
      }
    }
    if (!assets.length) {
      if (requestKey) abandonAgentIdempotency(req.agent.keyId, requestKey);
      return res.status(422).json({ error: '所有文件均上传失败', code: 'batch_upload_failed', uploaded: 0, failed: errors.length, errors });
    }
    const payload = { assets, uploaded: assets.length, failed: errors.length, errors };
    const status = errors.length ? 207 : 201;
    if (requestKey) completeAgentIdempotency(req.agent.keyId, requestKey, status, payload);
    res.status(status).json(payload);
  } catch (error) {
    removeUploadedFiles(files);
    if (requestKey && req.agent) abandonAgentIdempotency(req.agent.keyId, requestKey);
    throw error;
  }
});

app.patch('/api/assets/:id', requireAuth, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM assets WHERE id = ?', id);
  assert(row, '素材不存在', 404);
  const fields = [];
  const params = [];
  const push = (col, val) => { fields.push(`${col} = ?`); params.push(val); };
  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim();
    assert(name && name.length <= 80, '素材名称需为 1–80 个字符');
    push('name', name);
  }
  if (req.body.category !== undefined && CATEGORIES.includes(req.body.category)) push('category', req.body.category);
  if (req.body.description !== undefined) push('description', String(req.body.description || '').trim().slice(0, 500));
  if (req.body.tags !== undefined) {
    const tags = (Array.isArray(req.body.tags) ? req.body.tags : String(req.body.tags).split(/[,，]/)).map((s) => String(s).trim()).filter(Boolean).slice(0, 12);
    push('tags_json', JSON.stringify(tags));
  }
  if (req.body.projectId !== undefined) {
    const pid = req.body.projectId ? toInt(req.body.projectId) : null;
    if (pid) assert(one('SELECT id FROM projects WHERE id = ?', pid), '所属项目不存在', 404);
    push('project_id', pid);
  }
  if (!fields.length) return res.json({ asset: mapAsset(row) });
  push('updated_at', nowIso());
  params.push(id);
  run(`UPDATE assets SET ${fields.join(', ')} WHERE id = ?`, ...params);
  const nextPid = req.body.projectId !== undefined ? (req.body.projectId ? toInt(req.body.projectId) : null) : (row.project_id || null);
  const movedFolder = (row.project_id || null) !== nextPid;
  logFromReq(req, movedFolder ? '移动素材到文件夹' : '编辑素材', 'asset', String(id), `${row.name}${req.body.name && req.body.name !== row.name ? ` → ${String(req.body.name).trim()}` : ''}${movedFolder ? ' · 调整所属项目文件夹' : ''}`);
  const updated = one('SELECT a.*, p.title AS project_title FROM assets a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?', id);
  res.json({ asset: mapAsset(updated) });
});

app.delete('/api/assets/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM assets WHERE id = ?', id);
  assert(row, '素材不存在', 404);
  const file = mediaUrlToPath(row.file_path);
  if (file && fileExists(file)) { try { fs.unlinkSync(file); } catch {} }
  const thumb = row.thumb_path ? mediaUrlToPath(row.thumb_path) : null;
  if (thumb && fileExists(thumb)) { try { fs.unlinkSync(thumb); } catch {} }
  run('DELETE FROM assets WHERE id = ?', id);
  logFromReq(req, '删除素材', 'asset', String(id), row.name);
  res.json({ ok: true });
});

// ---------- prompt templates ----------
app.get('/api/prompt-templates', requireAuth, (req, res) => {
  const rows = all('SELECT * FROM prompt_templates ORDER BY is_featured DESC, usage_count DESC, id ASC');
  res.json({ templates: rows.map(mapTemplate) });
});

app.post('/api/prompt-templates/:id/use', requireAuth, (req, res) => {
  const row = one('SELECT * FROM prompt_templates WHERE id = ?', toInt(req.params.id));
  assert(row, '提示词模板不存在', 404);
  run('UPDATE prompt_templates SET usage_count = usage_count + 1 WHERE id = ?', row.id);
  res.json({ template: mapTemplate(one('SELECT * FROM prompt_templates WHERE id = ?', row.id)) });
});

// ---------- project script & built-in skills ----------
const scriptUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });

function decodeScriptBuffer(buffer) {
  let text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const bad = (text.match(/\uFFFD/g) || []).length;
  if (bad > Math.max(3, text.length * 0.01)) {
    try { text = new TextDecoder('gb18030').decode(buffer); } catch {}
  }
  return text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
}

app.put('/api/projects/:id/script', requireAuth, (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM projects WHERE id = ?', id);
  assert(row, '项目不存在', 404);
  const text = String(req.body?.scriptText ?? '').replace(/\r\n?/g, '\n');
  assert(text.length <= 200000, '剧本内容过长（最多 200,000 字符），建议先按单集拆分');
  const filename = String(req.body?.scriptFilename ?? row.script_filename ?? '').trim().slice(0, 160);
  const now = nowIso();
  run('UPDATE projects SET script_text = ?, script_filename = ?, script_updated_at = ?, updated_at = ? WHERE id = ?', text, filename, now, now, id);
  logFromReq(req, '保存项目剧本', 'project', String(id), `${text.length} 字符`);
  res.json({ ok: true, scriptText: text, scriptFilename: filename, scriptUpdatedAt: now });
});

app.post('/api/projects/:id/script/upload', requireAuth, scriptUpload.single('file'), async (req, res) => {
  const id = toInt(req.params.id);
  const row = one('SELECT * FROM projects WHERE id = ?', id);
  assert(row, '项目不存在', 404);
  assert(req.file, '请选择剧本文件');
  const original = Buffer.from(req.file.originalname || '', 'latin1').toString('utf8');
  const safeName = /[^\x00-\x7F]/.test(original) && !original.includes('\uFFFD') ? original : String(req.file.originalname || 'script.txt');
  const ext = path.extname(safeName || req.file.originalname || '').toLowerCase();
  assert(['.txt', '.md', '.markdown', '.fountain', '.docx'].includes(ext), '仅支持 TXT / MD / Fountain / DOCX 剧本文件');
  let text = '';
  if (ext === '.docx') {
    try {
      const result = await mammoth.extractRawText({ buffer: req.file.buffer });
      text = String(result.value || '').replace(/\r\n?/g, '\n').trim();
    } catch { assert(false, 'DOCX 读取失败，请确认文件未损坏，或另存为 TXT 后上传'); }
  } else {
    text = decodeScriptBuffer(req.file.buffer);
  }
  assert(text.length >= 10, '剧本内容为空或过短，请检查文件后重试');
  assert(text.length <= 200000, `剧本内容过长（${text.length.toLocaleString()} 字符，最多 200,000 字符），请先按单集拆分`);
  const now = nowIso();
  run('UPDATE projects SET script_text = ?, script_filename = ?, script_updated_at = ?, updated_at = ? WHERE id = ?', text, safeName.slice(0, 160), now, now, id);
  logFromReq(req, '上传项目剧本', 'project', String(id), `${safeName} · ${text.length} 字符`);
  const fresh = one('SELECT * FROM projects WHERE id = ?', id);
  res.json({ ok: true, scriptText: text, scriptFilename: fresh.script_filename, scriptUpdatedAt: now });
});

function listSkillRuns(projectId) {
  return all(
    `SELECT r.id, r.project_id, r.user_id, r.skill_key, r.title, r.instruction,
      r.script_snapshot, r.options_json, r.llm_channel_id, r.llm_model, r.status,
      r.stage, r.output, r.error_message, r.finish_reason, r.prompt_tokens,
      r.completion_tokens, r.elapsed_ms, r.logs_json, r.created_at, r.started_at,
      r.completed_at, r.updated_at, r.expired_at, u.name AS user_name, l.name AS llm_channel_name
     FROM script_runs r LEFT JOIN users u ON u.id = r.user_id
     LEFT JOIN llm_channels l ON l.id = r.llm_channel_id
     WHERE r.project_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 60`,
    projectId
  ).map(mapScriptRunWithRetention);
}

function mapScriptRunWithRetention(row) {
  const mapped = mapScriptRun(row);
  if (!mapped) return null;
  return { ...mapped, expiredAt: row.expired_at || null };
}

function getSkillRunFull(runId) {
  const row = one(
    `SELECT r.*, u.name AS user_name, l.name AS llm_channel_name FROM script_runs r
     LEFT JOIN users u ON u.id = r.user_id LEFT JOIN llm_channels l ON l.id = r.llm_channel_id WHERE r.id = ?`,
    runId
  );
  return row ? mapScriptRunWithRetention(row) : null;
}

app.get('/api/skills', requireAuth, (req, res) => {
  const ch = one('SELECT id, name, default_model FROM llm_channels WHERE enabled = 1 AND is_default = 1 LIMIT 1')
    || one('SELECT id, name, default_model FROM llm_channels WHERE enabled = 1 ORDER BY id ASC LIMIT 1');
  const ready = Boolean(ch && one('SELECT api_key_enc FROM llm_channels WHERE id = ?', ch.id)?.api_key_enc);
  res.json({ skills: listSkills(false, false), llmReady: ready, llmName: ready ? ch.name : '', llmModel: ready ? ch.default_model : '' });
});

app.get('/api/projects/:id/skill-runs', requireAuth, (req, res) => {
  const id = toInt(req.params.id);
  assert(one('SELECT id FROM projects WHERE id = ?', id), '项目不存在', 404);
  res.json({ runs: listSkillRuns(id) });
});

app.post('/api/projects/:id/skill-runs', requireAuth, (req, res) => {
  const projectId = toInt(req.params.id);
  const project = one('SELECT * FROM projects WHERE id = ?', projectId);
  assert(project, '项目不存在', 404);
  const b = req.body || {};
  const skill = getSkill(String(b.skillKey || ''));
  assert(skill, '请选择要使用的内置技能');
  const channel = one('SELECT * FROM llm_channels WHERE enabled = 1 ORDER BY is_default DESC, id ASC LIMIT 1');
  assert(channel, '尚未配置可用的大语言 API，请联系管理员在后台配置并启用', 400);
  assert(channel.api_key_enc, '大语言 API 尚未配置 Key，请联系管理员在后台完善', 400);
  const script = String(project.script_text || '');
  assert(script.length <= 150000, `剧本共 ${script.length.toLocaleString()} 字符，超过单次技能任务上限 150,000 字符，请先拆分为单集后分别运行`);
  const instruction = String(b.instruction ?? '').trim().slice(0, 4000);
  assert(script.trim().length > 0 || instruction.length >= 2, '请先上传剧本，或至少填写本次任务说明');
  const options = {};
  for (const field of skill.fields) {
    const raw = b.options?.[field.key];
    if (field.type === 'select') {
      const valid = field.options.some((o) => o.value === raw);
      options[field.key] = valid ? raw : field.defaultValue;
    } else {
      options[field.key] = String(raw ?? field.defaultValue ?? '').trim().slice(0, 400);
    }
  }
  if (options.scope === 'all' && skill.key === 'flova_emotion_director') options.scope = 'all';
  const id = newId('run');
  const now = nowIso();
  const label = instruction ? Array.from(instruction).slice(0, 26).join('') : (project.script_filename || project.title);
  const title = `${skill.shortName} · ${label}${instruction.length > 26 ? '…' : ''}`;
  const model = channel.default_model || jsonParse(channel.models_json, [])[0]?.id || '';
  tx(() => { run(
    `INSERT INTO script_runs (id, project_id, user_id, skill_key, title, instruction, script_snapshot, options_json, llm_channel_id, llm_model, status, stage, logs_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '排队中', ?, ?, ?)`,
    id, projectId, req.user.id, skill.key, title, instruction || skill.defaultInstruction, script, JSON.stringify(options), channel.id, model,
    JSON.stringify([{ at: now, level: 'info', message: `已创建「${skill.name}」任务，等待执行` }]), now, now
  ); completeAgentTask(req, { run: getSkillRunFull(id) }); });
  logFromReq(req, '运行内置技能生成提示词', 'script_run', id, `${skill.name} · 项目《${project.title}》`);
  kickLlmWorker();
  res.status(201).json({ run: getSkillRunFull(id) });
});

app.get('/api/skill-runs/:id', requireAuth, (req, res) => {
  const run = getSkillRunFull(req.params.id);
  assert(run, '技能任务不存在', 404);
  res.json({ run });
});

app.post('/api/skill-runs/:id/cancel', requireAuth, (req, res) => {
  const result = cancelLlmRun(req.params.id, req.user);
  if (!result.ok) return res.status(result.status).json({ error: result.message });
  logFromReq(req, '取消技能任务', 'script_run', req.params.id, result.message);
  res.json({ ok: true, message: result.message, run: getSkillRunFull(req.params.id) });
});

app.post('/api/skill-runs/:id/retry', requireAuth, (req, res) => {
  const old = one('SELECT * FROM script_runs WHERE id = ?', req.params.id);
  assert(old, '原技能任务不存在', 404);
  const project = one('SELECT * FROM projects WHERE id = ?', old.project_id);
  assert(project, '所属项目已不存在', 404);
  const channel = one('SELECT * FROM llm_channels WHERE enabled = 1 AND api_key_enc != \'\' ORDER BY is_default DESC, id ASC LIMIT 1');
  assert(channel, '没有可用的大语言 API，请联系管理员');
  const id = newId('run');
  const now = nowIso();
  tx(() => { run(
    `INSERT INTO script_runs (id, project_id, user_id, skill_key, title, instruction, script_snapshot, options_json, llm_channel_id, llm_model, status, stage, logs_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '排队中', ?, ?, ?)`,
    id, old.project_id, req.user.id, old.skill_key, old.title, old.instruction, project.script_text || old.script_snapshot, old.options_json,
    channel.id, channel.default_model || jsonParse(channel.models_json, [])[0]?.id || '',
    JSON.stringify([{ at: now, level: 'info', message: `从任务 ${old.id} 重试创建` }]), now, now
  ); completeAgentTask(req, { run: getSkillRunFull(id) }); });
  logFromReq(req, '重试技能任务', 'script_run', id, old.title);
  kickLlmWorker();
  res.status(201).json({ run: getSkillRunFull(id) });
});

app.delete('/api/skill-runs/:id', requireAuth, requireAdmin, (req, res) => {
  const row = one('SELECT * FROM script_runs WHERE id = ?', req.params.id);
  assert(row, '技能任务不存在', 404);
  assert(!['queued', 'processing'].includes(row.status), '进行中的任务请先取消后再删除', 409);
  run('DELETE FROM script_runs WHERE id = ?', row.id);
  logFromReq(req, '删除技能任务', 'script_run', row.id, row.title);
  res.json({ ok: true });
});

// ---------- admin: overview ----------
app.get('/api/admin/overview', requireAuth, requireAdmin, (req, res) => {
  const since = new Date(Date.now() - 13 * 86400000).toISOString().slice(0, 10);
  const aggregates = readQueries.adminOverviewAggregates(since);
  const { totals } = aggregates;
  const succeeded = totals.succeeded || 0;
  const failed = totals.failed || 0;
  const active = totals.active || 0;
  const total = totals.total || 0;
  const completedDenominator = succeeded + failed;
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    days.push({ day: d.toISOString().slice(0, 10), label: `${d.getMonth() + 1}/${d.getDate()}`, total: 0, succeeded: 0, failed: 0, active: 0 });
  }
  const dayMap = new Map(days.map((d) => [d.day, d]));
  for (const row of aggregates.days) {
    if (dayMap.has(row.day)) Object.assign(dayMap.get(row.day), { total: row.total, succeeded: row.succeeded || 0, failed: row.failed || 0, active: row.active || 0 });
  }
  const { channelUsage, statusBreakdown } = aggregates;
  const channels = all('SELECT * FROM channels ORDER BY is_default DESC, priority ASC, id ASC').map((r) => mapChannel(r, false));
  res.json({
    stats: {
      projects: totals.projects || 0,
      shots: totals.shots || 0,
      users: totals.users || 0,
      assets: totals.assets || 0,
      channels: channels.length,
      enabledChannels: channels.filter((c) => c.enabled).length,
      images: totals.images || 0,
      imagesSucceeded: totals.images_succeeded || 0,
      imagesActive: totals.images_active || 0,
      totalGenerations: total,
      succeeded,
      failed,
      active,
      successRate: completedDenominator ? Math.round((succeeded / completedDenominator) * 1000) / 10 : 0,
      estimatedCost: Math.round((totals.estimated || 0) * 100) / 100,
      actualCost: totals.actual !== null ? Math.round((totals.actual || 0) * 100) / 100 : null,
      avgElapsedSeconds: totals.avg_ms ? Math.round((totals.avg_ms / 1000) * 10) / 10 : 0
    },
    series: days,
    channelUsage,
    statusBreakdown,
    channels,
    recentGenerations: listGenerations({ limit: 6 }),
    recentLogs: all('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 8').map(logMap)
  });
});

function logMap(row) {
  return {
    id: row.id, userId: row.user_id, userName: row.user_name, action: row.action,
    targetType: row.target_type, targetId: row.target_id, detail: row.detail, createdAt: row.created_at
    , ip: row.ip || ''
  };
}

// ---------- admin: channels ----------
function setDefaultChannel(id) {
  run('UPDATE channels SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', id);
  setSetting('default_channel_id', String(id || ''));
}

function syncDefaultChannel() {
  const current = one('SELECT * FROM channels WHERE is_default = 1 LIMIT 1');
  if (current && current.enabled) {
    setSetting('default_channel_id', String(current.id));
    return current.id;
  }
  const next = one('SELECT * FROM channels WHERE enabled = 1 ORDER BY priority ASC, id ASC LIMIT 1');
  if (next) {
    setDefaultChannel(next.id);
    return next.id;
  }
  run('UPDATE channels SET is_default = 0');
  setSetting('default_channel_id', '');
  return null;
}

function channelInputFromBody(body, existing = null) {
  const provider = String(body.provider ?? existing?.provider ?? 'seedance');
  assert(PROVIDERS.includes(provider), '不支持的渠道协议');
  const name = String(body.name ?? existing?.name ?? '').trim();
  assert(name.length >= 1 && name.length <= 40, '渠道名称需为 1–40 个字符');
  const baseUrl = String(body.baseUrl ?? existing?.base_url ?? '').trim().replace(/\/+$/, '');
  if (provider !== 'demo') assert(/^https?:\/\//i.test(baseUrl), 'Base URL 需以 http:// 或 https:// 开头');
  const models = normalizeModels(body.models ?? jsonParse(existing?.models_json, []));
  return {
    name, provider, base_url: provider === 'demo' ? '' : baseUrl, models_json: JSON.stringify(models),
    enabled: body.enabled !== undefined ? (body.enabled ? 1 : 0) : (existing?.enabled ?? 1),
    priority: body.priority !== undefined ? toInt(body.priority, 10) : (existing?.priority ?? 10),
    concurrency_limit: Math.max(1, Math.min(20, toInt(body.concurrencyLimit ?? existing?.concurrency_limit, 2))),
    timeout_seconds: Math.max(60, Math.min(86400, toInt(body.timeoutSeconds ?? existing?.timeout_seconds, 1800))),
    proxy_url: String(body.proxyUrl ?? existing?.proxy_url ?? '').trim(),
    notes: String(body.notes ?? existing?.notes ?? '').trim().slice(0, 800)
  };
}

app.get('/api/admin/channels', requireAuth, requireAdmin, (req, res) => {
  const rows = all('SELECT * FROM channels ORDER BY is_default DESC, priority ASC, id ASC');
  res.json({ channels: rows.map((r) => mapChannel(r, false)), defaultChannelId: toInt(getSetting('default_channel_id', '0'), 0) || null });
});

app.post('/api/admin/channels', requireAuth, requireAdmin, (req, res) => {
  const data = channelInputFromBody(req.body || {});
  const apiKey = data.provider === 'demo' ? '' : String(req.body.apiKey || '').trim();
  const now = nowIso();
  const count = one('SELECT COUNT(*) AS n FROM channels')?.n || 0;
  const info = run(
    `INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, proxy_url, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    data.name, data.provider, data.base_url, apiKey ? encryptSecret(apiKey) : '', apiKey ? keyHint(apiKey) : '', data.models_json,
    data.enabled, data.priority, data.concurrency_limit, data.timeout_seconds, data.proxy_url, data.notes, now, now
  );
  const id = Number(info.lastInsertRowid);
  if (req.body.isDefault || count === 0) {
    run('UPDATE channels SET enabled = 1 WHERE id = ?', id);
    setDefaultChannel(id);
  } else if (!one('SELECT id FROM channels WHERE is_default = 1')) {
    syncDefaultChannel();
  }
  logFromReq(req, '新增 API 渠道', 'channel', String(id), `${data.name} · ${data.provider}`);
  res.status(201).json({ channel: mapChannel(one('SELECT * FROM channels WHERE id = ?', id), false) });
});

app.patch('/api/admin/channels/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM channels WHERE id = ?', id);
  assert(existing, '渠道不存在', 404);
  const data = channelInputFromBody(req.body || {}, existing);
  let apiKeyEnc = existing.api_key_enc;
  let hint = existing.api_key_hint;
  if (data.provider === 'demo') { apiKeyEnc = ''; hint = ''; }
  else if (req.body.clearApiKey) { apiKeyEnc = ''; hint = ''; }
  else if (String(req.body.apiKey || '').trim()) {
    const key = String(req.body.apiKey).trim();
    apiKeyEnc = encryptSecret(key); hint = keyHint(key);
  }
  let enabled = data.enabled;
  if (req.body.isDefault && !enabled) enabled = 1;
  run(
    `UPDATE channels SET name = ?, provider = ?, base_url = ?, api_key_enc = ?, api_key_hint = ?, models_json = ?, enabled = ?, priority = ?, concurrency_limit = ?, timeout_seconds = ?, proxy_url = ?, notes = ?, updated_at = ? WHERE id = ?`,
    data.name, data.provider, data.base_url, apiKeyEnc, hint, data.models_json, enabled, data.priority, data.concurrency_limit, data.timeout_seconds, data.proxy_url, data.notes, nowIso(), id
  );
  if (req.body.isDefault) setDefaultChannel(id);
  else if (existing.is_default && !enabled) syncDefaultChannel();
  else if (!one('SELECT id FROM channels WHERE is_default = 1')) syncDefaultChannel();
  logFromReq(req, '编辑 API 渠道', 'channel', String(id), data.name);
  res.json({ channel: mapChannel(one('SELECT * FROM channels WHERE id = ?', id), false) });
});

app.delete('/api/admin/channels/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM channels WHERE id = ?', id);
  assert(existing, '渠道不存在', 404);
  const count = one('SELECT COUNT(*) AS n FROM channels')?.n || 0;
  assert(count > 1, '至少保留一个 API 渠道', 400);
  run('DELETE FROM channels WHERE id = ?', id);
  syncDefaultChannel();
  logFromReq(req, '删除 API 渠道', 'channel', String(id), existing.name);
  res.json({ ok: true });
});

app.post('/api/admin/channels/:id/test', requireAuth, requireAdmin, async (req, res) => {
  const row = one('SELECT * FROM channels WHERE id = ?', toInt(req.params.id));
  assert(row, '渠道不存在', 404);
  const channel = mapChannel(row, false);
  const apiKey = decryptSecret(row.api_key_enc);
  const result = await testChannel({ channel, apiKey });
  run(
    'UPDATE channels SET last_test_at = ?, last_test_ok = ?, last_test_message = ?, wallet_balance = COALESCE(?, wallet_balance), updated_at = ? WHERE id = ?',
    nowIso(), result.ok ? 1 : 0, result.message, result.walletBalance ?? null, nowIso(), row.id
  );
  logFromReq(req, '测试 API 渠道', 'channel', String(row.id), `${row.name}：${result.ok ? '成功' : '失败'} · ${result.message}`);
  res.json({ ...result, channel: mapChannel(one('SELECT * FROM channels WHERE id = ?', row.id), false) });
});

// ---------- admin: prompt templates ----------
app.get('/api/admin/prompt-templates', requireAuth, requireAdmin, (req, res) => {
  res.json({ templates: all('SELECT * FROM prompt_templates ORDER BY is_featured DESC, usage_count DESC, id DESC').map(mapTemplate) });
});

function validateTemplate(body, existing = null) {
  const title = String(body.title ?? existing?.title ?? '').trim();
  const content = String(body.content ?? existing?.content ?? '').trim();
  assert(title && title.length <= 50, '模板标题需为 1–50 个字符');
  assert(content.length >= 10 && content.length <= 5000, '模板内容需为 10–5000 个字符');
  return {
    title, content,
    category: String(body.category ?? existing?.category ?? '镜头').trim().slice(0, 20) || '镜头',
    description: String(body.description ?? existing?.description ?? '').trim().slice(0, 200),
    is_featured: body.isFeatured !== undefined ? (body.isFeatured ? 1 : 0) : (existing?.is_featured ?? 0)
  };
}

app.post('/api/admin/prompt-templates', requireAuth, requireAdmin, (req, res) => {
  const t = validateTemplate(req.body || {});
  const now = nowIso();
  const id = Number(run(
    'INSERT INTO prompt_templates (title, category, description, content, is_featured, usage_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
    t.title, t.category, t.description, t.content, t.is_featured, now, now
  ).lastInsertRowid);
  logFromReq(req, '新增提示词模板', 'prompt', String(id), t.title);
  res.status(201).json({ template: mapTemplate(one('SELECT * FROM prompt_templates WHERE id = ?', id)) });
});

app.patch('/api/admin/prompt-templates/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM prompt_templates WHERE id = ?', id);
  assert(existing, '提示词模板不存在', 404);
  const t = validateTemplate(req.body || {}, existing);
  run(
    'UPDATE prompt_templates SET title = ?, category = ?, description = ?, content = ?, is_featured = ?, updated_at = ? WHERE id = ?',
    t.title, t.category, t.description, t.content, t.is_featured, nowIso(), id
  );
  logFromReq(req, '编辑提示词模板', 'prompt', String(id), t.title);
  res.json({ template: mapTemplate(one('SELECT * FROM prompt_templates WHERE id = ?', id)) });
});

app.delete('/api/admin/prompt-templates/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM prompt_templates WHERE id = ?', id);
  assert(existing, '提示词模板不存在', 404);
  run('DELETE FROM prompt_templates WHERE id = ?', id);
  logFromReq(req, '删除提示词模板', 'prompt', String(id), existing.title);
  res.json({ ok: true });
});

// ---------- admin: users ----------
app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const rows = readQueries.adminUsers();
  res.json({
    users: rows.map((r) => ({ ...mapUser(r), projectCount: r.project_count, generationCount: r.generation_count }))
  });
});

app.post('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const suppliedUuid = req.body?.uuid;
  const uuid = suppliedUuid === undefined || suppliedUuid === null || String(suppliedUuid).trim() === ''
    ? generateUserUuid({ isTaken: (candidate) => Boolean(one('SELECT id FROM users WHERE uuid = ?', candidate)) })
    : normalizeUserUuid(suppliedUuid);
  assert(name.length >= 1 && name.length <= 30, '姓名需为 1–30 个字符');
  assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), '请输入有效邮箱');
  assert(password.length >= 8, '初始密码至少 8 位');
  assert(!one('SELECT id FROM users WHERE lower(email) = ?', email), '该邮箱已被使用');
  assert(!one('SELECT id FROM users WHERE uuid = ?', uuid), '用户 ID 已被使用', 409);
  const role = req.body?.role === 'admin' ? 'admin' : 'creator';
  const credits = Math.max(0, toInt(req.body?.credits, 10000));
  const color = /^#[0-9a-fA-F]{6}$/.test(req.body?.avatarColor || '') ? req.body.avatarColor : '#4263ff';
  const now = nowIso();
  const id = Number(run(
    `INSERT INTO users (uuid, name, email, password_hash, role, status, credits, avatar_color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
    uuid, name, email, hashPassword(password), role, credits, color, now, now
  ).lastInsertRowid);
  logFromReq(req, '新建成员账号', 'user', String(id), `${name} · ${role} · 用户 ID ${uuid}`);
  res.status(201).json({ user: freshUser(id) });
});

app.patch('/api/admin/users/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM users WHERE id = ?', id);
  assert(existing, '用户不存在', 404);
  const fields = [];
  const params = [];
  const push = (col, val) => { fields.push(`${col} = ?`); params.push(val); };
  if (req.body.uuid !== undefined) {
    const uuid = normalizeUserUuid(req.body.uuid);
    assert(!one('SELECT id FROM users WHERE uuid = ? AND id != ?', uuid, id), '用户 ID 已被使用', 409);
    push('uuid', uuid);
  }
  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim();
    assert(name && name.length <= 30, '姓名需为 1–30 个字符');
    push('name', name);
  }
  if (req.body.role !== undefined) {
    assert(['admin', 'creator'].includes(req.body.role), '无效的角色');
    if (existing.role === 'admin' && req.body.role !== 'admin') {
      const admins = one("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")?.n || 0;
      assert(admins > 1, '至少保留一个启用的管理员', 400);
    }
    push('role', req.body.role);
  }
  if (req.body.status !== undefined) {
    assert(['active', 'disabled'].includes(req.body.status), '无效的账号状态');
    if (id === req.user.id && req.body.status !== 'active') assert(false, '不能停用当前登录的管理员账号', 400);
    if (existing.role === 'admin' && req.body.status === 'disabled') {
      const admins = one("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")?.n || 0;
      assert(admins > 1, '至少保留一个启用的管理员', 400);
    }
    push('status', req.body.status);
  }
  if (req.body.credits !== undefined) {
    const credits = toInt(req.body.credits, 0);
    assert(credits >= 0 && credits <= 100000000, '算力值需在 0–100000000 之间');
    push('credits', credits);
  }
  if (req.body.avatarColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(req.body.avatarColor)) push('avatar_color', req.body.avatarColor);
  if (req.body.password) {
    assert(String(req.body.password).length >= 8, '新密码至少 8 位');
    push('password_hash', hashPassword(String(req.body.password)));
  }
  if (!fields.length) return res.json({ user: freshUser(id) });
  push('updated_at', nowIso());
  params.push(id);
  run(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, ...params);
  logFromReq(req, '编辑成员账号', 'user', String(id), req.body.role || req.body.status || req.body.name || '调整信息');
  res.json({ user: freshUser(id) });
});

app.delete('/api/admin/users/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  assert(id !== req.user.id, '不能删除当前登录账号', 400);
  const existing = one('SELECT * FROM users WHERE id = ?', id);
  assert(existing, '用户不存在', 404);
  if (existing.role === 'admin') {
    const admins = one("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'")?.n || 0;
    assert(admins > 1, '至少保留一个管理员账号', 400);
  }
  run('DELETE FROM users WHERE id = ?', id);
  logFromReq(req, '删除成员账号', 'user', String(id), existing.email);
  res.json({ ok: true });
});

// ---------- admin: settings & logs ----------
app.get('/api/admin/users/:id/activity-retention', requireAuth, requireAdmin, (req, res) => {
  res.json({ retention: readUserActivityRetention(db, toInt(req.params.id)) });
});
app.patch('/api/admin/users/:id/activity-retention', requireAuth, requireAdmin, (req, res) => {
  const days = req.body?.activityRetentionDays;
  assert(days !== undefined, '请设置操作记录保存期限');
  const retention = updateUserActivityRetention(db, toInt(req.params.id), days);
  logFromReq(req, '修改用户操作记录保存期限', 'user', req.params.id, days === null ? '跟随全局日志期限' : Number(days) === 0 ? '永久保存' : `保存 ${days} 天`);
  res.json({ ok: true, retention });
});

app.get('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  const [{ db }, { readRetentionSettings, getRetentionState }, { DATA_DIR }] = await Promise.all([import('./db.js'), import('./retention.js'), import('./env.js')]);
  const s = getSettings();
  const channelRows = all('SELECT id, name, provider, enabled FROM channels ORDER BY is_default DESC, priority ASC, id ASC');
  res.json({
    settings: {
      siteName: s.site_name || '幕光 AI',
      siteTagline: s.site_tagline || '短剧视频工坊',
      defaultVideoModel: s.default_video_model || 'happywan-standard-r2v',
      defaultResolution: s.default_resolution || '1080P',
      defaultRatio: s.default_ratio || '9:16',
      defaultDuration: toInt(s.default_duration, 5),
      defaultChannelId: toInt(s.default_channel_id, 0) || null,
      allowRegistration: s.allow_registration === 'true',
      defaultCredits: toInt(s.default_credits, 20000),
      publicBaseUrl: s.public_base_url || '',
      outboundProxy: s.outbound_proxy || '',
      storageNote: s.storage_note || '',
      lanEnabled: network?.enabled() ?? false,
      ...readRetentionSettings(s)
    },
    retention: getRetentionState(db),
    network: network?.state() || null,
    channels: channelRows,
    storage: {
      storageDir: STORAGE_DIR,
      dataDir: DATA_DIR,
      dbFile: path.resolve(process.env.DB_FILE || path.join(DATA_DIR, 'muguang.db')),
      outputsCount: one("SELECT COUNT(*) AS n FROM generations WHERE local_video_path IS NOT NULL AND local_video_path != ''")?.n || 0,
      imageOutputsCount: one("SELECT COUNT(*) AS n FROM image_generations WHERE local_image_path IS NOT NULL AND local_image_path != ''")?.n || 0,
      assetsCount: one('SELECT COUNT(*) AS n FROM assets')?.n || 0
    }
  });
});

app.put('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  const [{ db }, { validateRetentionInput, updateRetentionSettings }] = await Promise.all([import('./db.js'), import('./retention.js')]);
  const b = req.body || {};
  const retentionInput = validateRetentionInput(b);
  if (b.lanEnabled !== undefined) assert(typeof b.lanEnabled === 'boolean', '局域网开关必须是布尔值');
  const map = {
    siteName: 'site_name', siteTagline: 'site_tagline', defaultVideoModel: 'default_video_model', defaultResolution: 'default_resolution',
    defaultRatio: 'default_ratio', defaultDuration: 'default_duration', defaultChannelId: 'default_channel_id',
    allowRegistration: 'allow_registration', defaultCredits: 'default_credits', publicBaseUrl: 'public_base_url',
    outboundProxy: 'outbound_proxy', storageNote: 'storage_note',
    generatedRetentionDays: 'generated_retention_days', logRetentionDays: 'log_retention_days', lanEnabled: 'lan_enabled'
  };
  for (const [key, value] of Object.entries(b)) {
    const settingKey = map[key];
    if (!settingKey) continue;
    if (key === 'generatedRetentionDays' || key === 'logRetentionDays') continue;
    if (key === 'lanEnabled') continue;
    if (key === 'defaultResolution') assert(RESOLUTIONS.includes(value), '无效的默认分辨率');
    if (key === 'defaultRatio') assert(RATIOS.includes(value), '无效的默认画幅');
    if (key === 'defaultDuration') { const d = toInt(value, 5); assert(d >= 1 && d <= 60, '默认时长需在 1–60 秒之间'); setSetting(settingKey, String(d)); continue; }
    if (key === 'allowRegistration') { setSetting(settingKey, value ? 'true' : 'false'); continue; }
    if (key === 'defaultChannelId') {
      const id = value ? toInt(value) : 0;
      if (id) assert(one('SELECT id FROM channels WHERE id = ?', id), '默认渠道不存在');
      if (id) setDefaultChannel(id); else { run('UPDATE channels SET is_default = 0'); setSetting('default_channel_id', ''); }
      continue;
    }
    if (key === 'publicBaseUrl' || key === 'outboundProxy') {
      const v = String(value || '').trim();
      if (v) assert(/^https?:\/\//i.test(v), '请输入以 http:// 或 https:// 开头的地址');
      setSetting(settingKey, v.replace(/\/+$/, ''));
      continue;
    }
    if (key === 'defaultCredits') { setSetting(settingKey, String(Math.max(0, toInt(value, 20000)))); continue; }
    setSetting(settingKey, String(value ?? ''));
  }
  const retention = updateRetentionSettings(db, retentionInput);
  const networkChange = b.lanEnabled !== undefined && b.lanEnabled !== network?.enabled();
  if (b.lanEnabled !== undefined) setSetting('lan_enabled', String(b.lanEnabled));
  if (networkChange) res.once('finish', () => {
    network.change(b.lanEnabled).catch((error) => {
      setSetting('lan_enabled', String(network.enabled()));
      console.error('[network] 切换监听地址失败，已恢复原地址', error.message);
    });
  });
  logFromReq(req, '更新系统设置', 'settings', '', Object.keys(b).filter((k) => map[k]).join(', '));
  res.json({ ok: true, settings: getSettings(), retention, network: network?.state(), networkChanging: networkChange });
});

app.get('/api/admin/logs', requireAuth, requireAdmin, (req, res) => {
  const limit = Math.min(300, Math.max(1, toInt(req.query.limit, 120)));
  const result = readQueries.adminLogs({
    search: req.query.search ? String(req.query.search) : '',
    userId: req.query.userId ? toInt(req.query.userId) : null,
    cursor: req.query.cursor ?? req.query.beforeId ?? null,
    limit
  });
  res.json({
    logs: result.rows.map(logMap),
    total: result.summary.total,
    summary: result.summary,
    nextCursor: result.nextCursor,
    hasMore: result.hasMore
  });
});

// ---------- admin: large language API channels (admin only) ----------
const LLM_PROTOCOLS = ['openai_responses', 'openai', 'anthropic'];

function normalizeLlmModels(input) {
  let list = input;
  if (typeof list === 'string') {
    list = list.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean).map((line) => {
      const [id, ...rest] = line.split('|');
      return { id: id.trim(), name: rest.join('|').trim() || id.trim() };
    });
  }
  assert(Array.isArray(list) && list.length > 0, '至少配置一个模型 ID');
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = String(typeof item === 'string' ? item : item?.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: String(typeof item === 'string' ? item : item?.name || id).trim().slice(0, 80) || id });
  }
  assert(out.length > 0, '模型 ID 不能为空');
  return out;
}

function syncDefaultLlmChannel() {
  const current = one('SELECT * FROM llm_channels WHERE is_default = 1 AND enabled = 1 LIMIT 1');
  if (current) return current.id;
  const next = one('SELECT * FROM llm_channels WHERE enabled = 1 ORDER BY id ASC LIMIT 1');
  run('UPDATE llm_channels SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', next?.id || 0);
  return next?.id || null;
}

function llmInputFromBody(body, existing = null) {
  const name = String(body.name ?? existing?.name ?? '').trim();
  assert(name.length >= 1 && name.length <= 50, '渠道名称需为 1–50 个字符');
  const protocol = String(body.protocol ?? existing?.protocol ?? 'openai');
  assert(LLM_PROTOCOLS.includes(protocol), '不支持的大语言协议');
  const baseUrl = String(body.baseUrl ?? existing?.base_url ?? '').trim().replace(/\/+$/, '');
  assert(/^https?:\/\//i.test(baseUrl), 'Base URL 需以 http:// 或 https:// 开头');
  const models = normalizeLlmModels(body.models ?? jsonParse(existing?.models_json, []));
  let defaultModel = String(body.defaultModel ?? existing?.default_model ?? models[0].id).trim();
  if (!models.some((m) => m.id === defaultModel)) defaultModel = models[0].id;
  const temperature = Math.max(0, Math.min(2, toNumber(body.temperature ?? existing?.temperature, 0.7)));
  const maxTokens = Math.max(256, Math.min(128000, toInt(body.maxTokens ?? existing?.max_tokens, 32000)));
  const effort = String(body.reasoningEffort ?? existing?.reasoning_effort ?? 'low');
  const reasoningEffort = ['off', 'low', 'medium', 'high'].includes(effort) ? effort : 'low';
  const timeoutSeconds = Math.max(30, Math.min(3600, toInt(body.timeoutSeconds ?? existing?.timeout_seconds, 600)));
  return {
    name, protocol, base_url: baseUrl, models_json: JSON.stringify(models), default_model: defaultModel,
    enabled: body.enabled !== undefined ? (body.enabled ? 1 : 0) : (existing?.enabled ?? 1),
    temperature, max_tokens: maxTokens, reasoning_effort: reasoningEffort, timeout_seconds: timeoutSeconds,
    notes: String(body.notes ?? existing?.notes ?? '').trim().slice(0, 800)
  };
}

app.get('/api/admin/llm-channels', requireAuth, requireAdmin, (req, res) => {
  const rows = all('SELECT * FROM llm_channels ORDER BY is_default DESC, id ASC');
  res.json({ channels: rows.map((r) => mapLlmChannel(r, false)) });
});

app.post('/api/admin/llm-channels', requireAuth, requireAdmin, (req, res) => {
  const data = llmInputFromBody(req.body || {});
  const apiKey = String(req.body?.apiKey || '').trim();
  const now = nowIso();
  const count = one('SELECT COUNT(*) AS n FROM llm_channels')?.n || 0;
  const info = run(
    `INSERT INTO llm_channels (name, protocol, base_url, api_key_enc, api_key_hint, models_json, default_model, enabled, is_default, temperature, max_tokens, reasoning_effort, timeout_seconds, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    data.name, data.protocol, data.base_url, apiKey ? encryptSecret(apiKey) : '', apiKey ? keyHint(apiKey) : '',
    data.models_json, data.default_model, data.enabled, data.temperature, data.max_tokens, data.reasoning_effort, data.timeout_seconds, data.notes, now, now
  );
  const id = Number(info.lastInsertRowid);
  if (req.body?.isDefault || count === 0) {
    run('UPDATE llm_channels SET enabled = 1, is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', id);
  } else if (!one('SELECT id FROM llm_channels WHERE is_default = 1')) syncDefaultLlmChannel();
  logFromReq(req, '新增大语言 API 渠道', 'llm_channel', String(id), `${data.name} · ${data.protocol}`);
  res.status(201).json({ channel: mapLlmChannel(one('SELECT * FROM llm_channels WHERE id = ?', id), false) });
});

app.patch('/api/admin/llm-channels/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM llm_channels WHERE id = ?', id);
  assert(existing, '大语言渠道不存在', 404);
  const data = llmInputFromBody(req.body || {}, existing);
  let apiKeyEnc = existing.api_key_enc;
  let hint = existing.api_key_hint;
  if (req.body?.clearApiKey) { apiKeyEnc = ''; hint = ''; }
  else if (String(req.body?.apiKey || '').trim()) {
    const key = String(req.body.apiKey).trim();
    apiKeyEnc = encryptSecret(key); hint = keyHint(key);
  }
  let enabled = data.enabled;
  if (req.body?.isDefault && !enabled) enabled = 1;
  run(
    `UPDATE llm_channels SET name = ?, protocol = ?, base_url = ?, api_key_enc = ?, api_key_hint = ?, models_json = ?, default_model = ?, enabled = ?, temperature = ?, max_tokens = ?, reasoning_effort = ?, timeout_seconds = ?, notes = ?, updated_at = ? WHERE id = ?`,
    data.name, data.protocol, data.base_url, apiKeyEnc, hint, data.models_json, data.default_model, enabled, data.temperature, data.max_tokens, data.reasoning_effort, data.timeout_seconds, data.notes, nowIso(), id
  );
  if (req.body?.isDefault) run('UPDATE llm_channels SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', id);
  else if (existing.is_default && !enabled) syncDefaultLlmChannel();
  else if (!one('SELECT id FROM llm_channels WHERE is_default = 1')) syncDefaultLlmChannel();
  logFromReq(req, '编辑大语言 API 渠道', 'llm_channel', String(id), data.name);
  res.json({ channel: mapLlmChannel(one('SELECT * FROM llm_channels WHERE id = ?', id), false) });
});

app.delete('/api/admin/llm-channels/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM llm_channels WHERE id = ?', id);
  assert(existing, '大语言渠道不存在', 404);
  const count = one('SELECT COUNT(*) AS n FROM llm_channels')?.n || 0;
  assert(count > 1, '至少保留一个大语言 API 渠道；如需替换，请先新增另一个渠道', 400);
  run('DELETE FROM llm_channels WHERE id = ?', id);
  syncDefaultLlmChannel();
  logFromReq(req, '删除大语言 API 渠道', 'llm_channel', String(id), existing.name);
  res.json({ ok: true });
});

app.post('/api/admin/llm-channels/fetch-models', requireAuth, requireAdmin, async (req, res) => {
  const b = req.body || {};
  const row = b.channelId ? one('SELECT * FROM llm_channels WHERE id = ?', toInt(b.channelId)) : null;
  const protocol = ['openai_responses', 'openai', 'anthropic'].includes(String(b.protocol || '')) ? String(b.protocol) : (row?.protocol || 'openai');
  const baseUrl = String(b.baseUrl || row?.base_url || '').trim();
  assert(/^https?:\/\//i.test(baseUrl), '请先填写合法的 Base URL（以 http:// 或 https:// 开头）', 400);
  let apiKey = String(b.apiKey || '').trim();
  if (!apiKey && row && !b.clearApiKey) apiKey = decryptSecret(row.api_key_enc);
  assert(apiKey, '请先填写 API Key，再获取可用模型', 400);
  const result = await listLlmModels({ channel: { protocol, baseUrl }, apiKey });
  logFromReq(req, '获取可用模型', 'llm_channel', row ? String(row.id) : '', `${row?.name || b.name || baseUrl}：获取到 ${result.count} 个模型`);
  res.json(result);
});

app.post('/api/admin/llm-channels/:id/test', requireAuth, requireAdmin, async (req, res) => {
  const row = one('SELECT * FROM llm_channels WHERE id = ?', toInt(req.params.id));
  assert(row, '大语言渠道不存在', 404);
  const channel = mapLlmChannel(row, false);
  const apiKey = decryptSecret(row.api_key_enc);
  const result = await testLlmChannel({ channel, apiKey });
  run('UPDATE llm_channels SET last_test_at = ?, last_test_ok = ?, last_test_message = ?, updated_at = ? WHERE id = ?',
    nowIso(), result.ok ? 1 : 0, result.message, nowIso(), row.id);
  logFromReq(req, '测试大语言 API 渠道', 'llm_channel', String(row.id), `${row.name}：${result.ok ? '成功' : '失败'} · ${result.message}`);
  res.json({ ...result, channel: mapLlmChannel(one('SELECT * FROM llm_channels WHERE id = ?', row.id), false) });
});

// ---------- admin: editable skills ----------
app.get('/api/admin/skills', requireAuth, requireAdmin, (req, res) => {
  res.json({ skills: listSkills(true, true) });
});

app.post('/api/admin/skills', requireAuth, requireAdmin, (req, res) => {
  const key = String(req.body?.key || '').trim().toLowerCase();
  assert(/^[a-z][a-z0-9_]{1,39}$/.test(key), '技能标识需为 2–40 位小写字母、数字或下划线，并以字母开头');
  assert(!one('SELECT id FROM skills WHERE key = ?', key), '技能标识已存在，请换一个');
  const data = normalizeSkillInput(req.body || {});
  const maxOrder = one('SELECT MAX(sort_order) AS n FROM skills')?.n || 0;
  const now = nowIso();
  const info = run(
    `INSERT INTO skills (key, name, short_name, badge, output_type, tone, description, task_label, task_placeholder, default_instruction, fields_json, content, builtin, enabled, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    key, data.name, data.short_name, data.badge, data.output_type, data.tone, data.description, data.task_label,
    data.task_placeholder, data.default_instruction, data.fields_json, data.content, data.enabled, maxOrder + 10, now, now
  );
  const id = Number(info.lastInsertRowid);
  logFromReq(req, '新增技能', 'skill', String(id), `${data.name}（${key}）`);
  res.status(201).json({ skill: getSkill(key) });
});

app.patch('/api/admin/skills/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM skills WHERE id = ?', id);
  assert(existing, '技能不存在', 404);
  const data = normalizeSkillInput(req.body || {}, existing);
  run(
    `UPDATE skills SET name = ?, short_name = ?, badge = ?, output_type = ?, tone = ?, description = ?, task_label = ?, task_placeholder = ?, default_instruction = ?, fields_json = ?, content = ?, enabled = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
    data.name, data.short_name, data.badge, data.output_type, data.tone, data.description, data.task_label, data.task_placeholder,
    data.default_instruction, data.fields_json, data.content, data.enabled,
    req.body?.sortOrder !== undefined ? toInt(req.body.sortOrder, existing.sort_order) : existing.sort_order, nowIso(), id
  );
  logFromReq(req, '编辑技能', 'skill', String(id), data.name);
  res.json({ skill: getSkill(existing.key) });
});

app.delete('/api/admin/skills/:id', requireAuth, requireAdmin, (req, res) => {
  const id = toInt(req.params.id);
  const existing = one('SELECT * FROM skills WHERE id = ?', id);
  assert(existing, '技能不存在', 404);
  assert(!existing.builtin, '内置技能不可删除，可以停用或直接修改内容', 400);
  run('DELETE FROM skills WHERE id = ?', id);
  logFromReq(req, '删除技能', 'skill', String(id), existing.name);
  res.json({ ok: true });
});

// ---------- admin: IP geolocation (ip.sb + ipip.net) ----------
app.get('/api/admin/ip-lookup', requireAuth, requireAdmin, async (req, res) => {
  const ips = String(req.query.ips || '').split(',').map((s) => s.trim()).filter(Boolean);
  assert(ips.length <= 60, '单次最多查询 60 个 IP');
  const results = await lookupIps(ips);
  res.json({ results });
});

// ---------- static SPA & errors ----------
app.use('/api', (req, res) => {
  res.status(404).json({ error: '接口不存在' });
});

if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR, { index: false, maxAge: '1h', setHeaders(res, file) {
    res.setHeader('Cache-Control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
  } }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || !req.accepts('html')) return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/media')) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  let status = err.status || 500;
  let message = err.message || '服务器内部错误';
  if (err.code === 'LIMIT_FILE_SIZE') { status = 413; message = '文件不能超过 250MB'; }
  else if (err.code === 'LIMIT_FILE_COUNT') { status = 413; message = `单次最多上传 ${BATCH_UPLOAD_MAX_FILES} 个文件`; }
  else if (err.code === 'LIMIT_UNEXPECTED_FILE') { status = 400; message = '一次只能上传一个文件'; }
  else if (err.code === 'SQLITE_CONSTRAINT') { status = 400; message = '数据约束冲突，请检查输入内容'; }
  if (status >= 500) console.error('[api]', req.method, req.path, err?.stack || err);
  res.status(status).json({ error: message, requestId: req.requestId });
});

async function bootstrap() {
  await seedDatabase();
  const retention = startRetention({ db, storageDir: STORAGE_DIR });
  if (process.env.DISABLE_WORKERS !== '1') {
    startWorker();
    startImageWorker();
    startLlmWorker();
  }
  network = createNetworkController({ app, port: PORT, initialEnabled: initialLanEnabled(getSetting('lan_enabled', ''), HOST) });
  await network.change(network.enabled());
  console.log(`幕光 AI · 本地短剧视频工坊已启动：${network.state().localUrl}`);
  if (process.send) process.send({ ready: true, port: network.state().port });
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    await stopRetention(retention);
    const workers = await Promise.all([import('./worker.js'), import('./imageWorker.js'), import('./llmWorker.js')]);
    workers[0].stopWorker?.();
    workers[1].stopImageWorker?.();
    workers[2].stopLlmWorker?.();
    const server = network.currentServer();
    server.close(() => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch {} process.exit(0); });
    server.closeIdleConnections();
    const deadline = setTimeout(() => { server.closeAllConnections(); process.exit(0); }, 10000);
    deadline.unref();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

bootstrap().catch((error) => {
  console.error('启动失败：', error);
  process.exit(1);
});
