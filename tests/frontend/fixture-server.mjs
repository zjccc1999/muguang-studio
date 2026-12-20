import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const app = express();
const port = Number(process.env.FRONTEND_FIXTURE_PORT || 5189);
const requests = [];
const writes = [];
const copies = [];
let scenario = 'failed';
const now = new Date().toISOString();
const config = { siteName: '幕光 AI', siteTagline: '前端隔离测试', defaultChannelId: 1, defaultVideoModel: 'fixture-video', defaultResolution: '1080P', defaultRatio: '9:16', defaultDuration: 5, allowRegistration: false };
const user = (role) => ({ id: 1, name: role === 'admin' ? '测试管理员' : '测试创作者', email: `${role}@fixture.local`, role, status: 'active', credits: 10000, avatarColor: '#3457f5', createdAt: now, updatedAt: now });
const project = { id: 7, title: '隔离测试项目', synopsis: '本地前端回归，不会发起实际生成', genre: '都市', style: '电影感', aspectRatio: '9:16', coverTheme: 'midnight', coverAsset: '', status: 'draft', episodeCount: 1, shotCount: 1, readyCount: 0, createdAt: now, updatedAt: now, scriptText: '测试剧本', scriptFilename: 'fixture.txt' };
const assets = [
  { id: 1, projectId: 7, projectTitle: project.title, type: 'image', name: '测试角色' },
  { id: 2, projectId: null, projectTitle: '', type: 'image', name: '通用参考图' }
].map((item) => ({ ...item, category: 'character', filePath: '/__fixture/image.svg', thumbPath: '/__fixture/image.svg', mime: 'image/svg+xml', size: 200, width: 64, height: 64, tags: ['测试'], description: '隔离素材', isSystem: false, createdAt: now, updatedAt: now }));
const videoModel = { kind: 'video', key: 'fixture-video', id: 'fixture-video', name: '本地视频测试模型', durations: [5, 10], resolutions: ['720P', '1080P'], ratios: ['9:16', '16:9'], modes: ['text', 'omniref', 'first_last'], supportsAudio: false, pricePerSecond: 0 };
const imageModel = { ...videoModel, kind: 'image', key: 'fixture-image', id: 'fixture-image', name: '本地图片测试模型', resolutions: ['1K', '2K'], outputFormats: ['png'], maxRefs: 4, supportsEdit: true, price: 0 };
const channel = { id: 1, name: '隔离测试渠道', provider: 'openai', baseUrl: 'http://127.0.0.1', hasApiKey: false, apiKeyHint: '', models: [videoModel, imageModel], enabled: true, isDefault: true, priority: 1, concurrencyLimit: 1, timeoutSeconds: 30, proxyUrl: '', notes: '', createdAt: now, updatedAt: now };
const shot = { id: 71, episodeId: 70, code: 'E01-F001', title: '测试片段', prompt: '测试镜头', negativePrompt: '', mode: 'text', ratio: '9:16', duration: 5, resolution: '1080P', channelId: 1, modelKey: 'fixture-video', voice: '', references: [], firstRef: null, lastRef: null, sortOrder: 1, status: 'generating', createdAt: now, updatedAt: now };
const generation = { id: 'fixture-generation', projectId: 7, projectTitle: project.title, shotId: 71, shotTitle: shot.title, shotCode: shot.code, episodeId: 70, userId: 1, userName: '测试管理员', channelId: 1, channelName: channel.name, provider: 'openai', modelId: videoModel.id, modelKey: videoModel.key, modelName: videoModel.name, mode: 'text', prompt: '隔离测试任务', negativePrompt: '', duration: 5, resolution: '1080P', ratio: '9:16', references: [], options: {}, voice: '', status: 'processing', progress: 35, stage: '隔离轮询测试', providerTaskId: '', videoUrl: '', imageUrl: '', thumbUrl: '', errorMessage: '', costEstimate: 0, actualCost: 0, currency: 'CNY', creditsCharged: 0, refunded: false, elapsedMs: 1000, logs: [], createdAt: now, updatedAt: now, outputFormat: 'png', width: 0, height: 0 };
const stats = { total: 1, active: 1, succeeded: 0, failed: 0, canceled: 0 };
const skill = { id: 1, key: 'asset_designer', slug: 'asset_designer', name: '测试资产设计师', shortName: '资产设计师', badge: '内置技能', outputType: 'image', tone: 'cobalt', description: '隔离测试技能', taskLabel: '本次任务', taskPlaceholder: '说明素材', defaultInstruction: '', fields: [], content: '隔离测试用完整技能规范文本，不调用模型。', builtin: true, enabled: true, sortOrder: 1, updatedAt: now };
const llmChannel = { id: 1, name: '隔离大语言模型', protocol: 'openai', baseUrl: 'http://127.0.0.1/fixture/v1', hasApiKey: true, apiKeyHint: 'fixture', models: [{ id: 'fixture-model', name: 'Fixture Model' }], defaultModel: 'fixture-model', enabled: true, isDefault: true, temperature: 0.7, maxTokens: 32000, reasoningEffort: 'low', timeoutSeconds: 30, notes: '', updatedAt: now };

app.use(express.json());
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) requests.push({ path: req.url, method: req.method, at: Date.now(), body: req.body });
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.get('/__fixture/status', (_, res) => res.json({ requests, writes, copies, shot, scenario, realUpstreamCalls: 0 }));
app.get('/__fixture/scenario', (req, res) => { scenario = String(req.query.value || 'failed'); copies.length = 0; writes.length = 0; requests.length = 0; shot.status = scenario === 'failed' ? 'failed' : 'generating'; generation.status = scenario === 'failed' ? 'failed' : 'processing'; res.json({ ok: true }); });
app.get('/__fixture/role', (req, res) => { res.setHeader('Set-Cookie', `fixtureRole=${req.query.value === 'creator' ? 'creator' : req.query.value === 'public' ? 'public' : 'admin'}; Path=/; SameSite=Lax`); res.json({ ok: true }); });
app.get('/__fixture/image.svg', (_, res) => res.type('svg').send('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#3457f5"/></svg>'));
app.use('/media', (_, res) => res.type('svg').send('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#3457f5"/></svg>'));
app.use('/api', (req, res) => {
  const role = /fixtureRole=([^;]+)/.exec(req.headers.cookie || '')?.[1] || 'admin';
  if (req.method === 'POST' && req.path === '/admin/llm-channels/fetch-models') return res.json({ models: [{ id: 'fixture-model', name: 'Fixture Model', description: '隔离测试', contextLength: 32000 }], endpoint: 'fixture://models', count: 1 });
  if (req.method === 'POST' && req.path === '/generations/fixture-generation/retry') return setTimeout(() => { writes.push({ operation: 'retry', at: Date.now() }); shot.status = 'generating'; generation.status = 'processing'; res.json({ generation: { ...generation, id: `fixture-retry-${writes.length}` } }); }, 300);
  const editId = /^\/shots\/(\d+)$/.exec(req.path)?.[1];
  if (req.method === 'PATCH' && editId) return setTimeout(() => { const target = Number(editId) === shot.id ? shot : copies.find((item) => item.id === Number(editId)); Object.assign(target, req.body); writes.push({ operation: 'save', shotId: Number(editId), body: req.body, at: Date.now() }); res.json({ shot: target }); }, 150);
  const duplicateId = /^\/shots\/(\d+)\/duplicate$/.exec(req.path)?.[1];
  if (req.method === 'POST' && duplicateId) { const target = Number(duplicateId) === shot.id ? shot : copies.find((item) => item.id === Number(duplicateId)); const copy = { ...structuredClone(target), id: 72 + copies.length, code: `E01-F001-${copies.length + 1}`, status: 'draft' }; copies.push(copy); writes.push({ operation: 'duplicate', sourceId: Number(duplicateId), copy, at: Date.now() }); return res.json({ shot: copy }); }
  if (req.method === 'PATCH' && req.path === '/projects/7') {
    if (role === 'public') return res.status(401).json({ error: 'Fixture public session' });
    const title = String(req.body.title || '').trim();
    if (!title || title.length > 40) return res.status(400).json({ error: '项目名称需为 1–40 个字符' });
    project.title = title;
    project.updatedAt = new Date().toISOString();
    writes.push({ operation: 'rename', role, body: req.body, at: Date.now() });
    return res.json({ project });
  }
  if (req.method !== 'GET') return res.status(405).json({ error: 'Fixture blocks all writes and generation calls.' });
  if (req.path === '/auth/me') return role === 'public' ? res.status(401).json({ error: 'Fixture public session' }) : res.json({ user: user(role) });
  if (['/config', '/public/config'].includes(req.path)) return res.json(config);
  if (req.path === '/dashboard') return res.json({ user: user(role), stats: { projects: 1, videos: 0, active: 1, failed: 0, totalDuration: 0, shots: 1, readyShots: 0 }, projects: [project], recentGenerations: [generation], channels: [channel], defaultChannelId: 1, templates: [] });
  if (req.path === '/projects') return res.json({ projects: [project], counts: { draft: 1 } });
  if (req.path === '/projects/7') return res.json({ project, episodes: [{ id: 70, projectId: 7, number: 1, title: '测试分集', shots: [shot, ...copies], createdAt: now }] });
  if (req.path === '/assets') return res.json({ assets });
  if (['/generations', '/shots/71/generations'].includes(req.path)) return res.json({ generations: [generation], stats });
  if (/^\/shots\/\d+\/generations$/.test(req.path)) return res.json({ generations: [], stats });
  if (req.path === '/image-generations') return res.json({ generations: [{ ...generation, id: 'fixture-image-generation', modelName: imageModel.name, modelKey: imageModel.key, modelId: imageModel.id }], stats });
  if (['/channels', '/admin/channels'].includes(req.path)) return res.json({ channels: [channel], defaultChannelId: 1 });
  if (['/skills', '/admin/skills'].includes(req.path)) return res.json({ skills: [skill], llmReady: true, llmName: llmChannel.name, llmModel: 'fixture-model' });
  if (req.path === '/projects/7/skill-runs') return res.json({ runs: [] });
  if (req.path === '/admin/llm-channels') return res.json({ channels: [llmChannel] });
  if (req.path === '/admin/users') return res.json({ users: [user('admin'), { ...user('creator'), id: 2 }] });
  if (req.path === '/admin/overview') return res.json({ stats: { projects: 1, shots: 1, users: 2, assets: assets.length, channels: 1, enabledChannels: 1, totalGenerations: 1, succeeded: 0, failed: 0, active: 1, successRate: 0, estimatedCost: 0, actualCost: 0, avgElapsedSeconds: 1 }, series: [], channelUsage: [], channels: [channel], recentGenerations: [generation], recentLogs: [] });
  return res.status(404).json({ error: `Missing fixture for GET ${req.path}` });
});
app.use(express.static(path.join(root, 'dist')));
app.use((_, res) => res.sendFile(path.join(root, 'dist/index.html')));
app.listen(port, '127.0.0.1', () => console.log(`Frontend fixture ready at http://127.0.0.1:${port}. No upstream APIs are configured.`));
