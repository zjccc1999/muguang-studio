// JavaScript ESM, server/agentContract.js, Node.js 24+, browser-independent API contract.
export const APP_VERSION = '2.0.8';
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
const jsonResponse = { description: 'JSON response. Async task submissions return a task record with an id and status.', content: { 'application/json': { schema: { type: 'object', additionalProperties: true } } } };
const errorResponse = { description: 'Request rejected', content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' }, code: { type: 'string' }, requestId: { type: 'string' } }, required: ['error'] } } } };
const objectSchema = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const str = { type: 'string' };
const num = { type: 'integer' };
const refSchema = objectSchema({ assetId: num, mediaType: { type: 'string', enum: ['image', 'audio', 'video'] }, name: str }, ['assetId']);
export const TASK_SCHEMAS = {
  project: objectSchema({ title: str, synopsis: str, genre: str, style: str, aspectRatio: { type: 'string', default: '9:16' }, coverTheme: str }, ['title']),
  script: objectSchema({ scriptText: str, scriptFilename: str }, ['scriptText']),
  skill: objectSchema({ skillKey: str, instruction: str, options: { type: 'object', additionalProperties: true } }, ['skillKey']),
  image: objectSchema({ channelId: num, modelKey: str, prompt: str, resolution: str, ratio: str, outputFormat: str, quality: str, transparent: { type: 'boolean' }, references: { type: 'array', items: refSchema } }, ['channelId', 'modelKey', 'prompt', 'resolution', 'ratio']),
  video: objectSchema({ channelId: num, modelKey: str, prompt: str, negativePrompt: str, duration: num, resolution: str, ratio: str, mode: { type: 'string', enum: ['omniref', 'first_last', 'text'] }, projectId: num, shotId: num, references: { type: 'array', items: refSchema }, options: { type: 'object', additionalProperties: true } }, ['channelId', 'modelKey', 'prompt', 'duration', 'resolution', 'ratio', 'mode'])
};

function operation(summary, { schema, parameters = [], paid = false, status = '200' } = {}) {
  const params = paid ? [...parameters, { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 8, maxLength: 128 }, description: 'Unique per intentional generation. Repeat the same key and payload to replay the original submission response.' }] : parameters;
  return { summary, security: [{ AgentKey: [] }], ...(params.length ? { parameters: params } : {}),
    ...(schema ? { requestBody: { required: true, content: { 'application/json': { schema } } } } : {}),
    responses: { [status]: jsonResponse, '400': errorResponse, '401': errorResponse, '403': errorResponse, '409': errorResponse, '429': errorResponse } };
}

const batchAssetUpload = operation('Batch upload reference assets (up to 50 files). Optional Idempotency-Key replays the original result for an identical payload.', {
  parameters: [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', minLength: 8, maxLength: 128 }, description: 'Replay a completed batch upload instead of creating duplicate assets.' }],
  status: '201'
});
batchAssetUpload.requestBody = {
  required: true,
  content: {
    'multipart/form-data': {
      schema: objectSchema({
        files: { type: 'array', maxItems: 50, items: { type: 'string', format: 'binary' } },
        projectId: num,
        category: { type: 'string', enum: ['character', 'scene', 'prop', 'voice', 'other'] },
        tags: str,
        description: str
      }, ['files'])
    }
  }
};
batchAssetUpload.responses['207'] = { ...jsonResponse, description: 'Some files uploaded and some failed.' };
batchAssetUpload.responses['422'] = { ...errorResponse, description: 'Every file failed validation or processing.' };

export const AGENT_OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Muguang Studio Agent API', version: APP_VERSION, description: 'Single-workspace AI short-drama studio. Provider credentials stay server-side. Generation operations may spend provider credits and require a generate-scoped key plus Idempotency-Key. DELETE and admin configuration are never exposed to agents.' },
  servers: [{ url: '/api/agent/v1' }],
  components: { securitySchemes: { AgentKey: { type: 'http', scheme: 'bearer', bearerFormat: 'mgk_...' } } },
  paths: {
    '/capabilities': { get: operation('Discover capabilities and granted scopes') },
    '/config': { get: operation('Read public studio defaults') },
    '/channels': { get: operation('List enabled image and video model capabilities') },
    '/skills': { get: operation('List enabled prompt skills and task inputs') },
    '/projects': { get: operation('List projects'), post: operation('Create project', { schema: TASK_SCHEMAS.project, status: '201' }) },
    '/projects/{id}': { get: operation('Read project, episodes and shots', { parameters: [idParam] }), patch: operation('Update project', { parameters: [idParam], schema: { type: 'object' } }) },
    '/projects/{id}/script': { put: operation('Save screenplay text', { parameters: [idParam], schema: TASK_SCHEMAS.script }) },
    '/projects/{id}/skill-runs': { get: operation('List project skill runs', { parameters: [idParam] }), post: operation('Queue a paid prompt-skill run', { parameters: [idParam], schema: TASK_SCHEMAS.skill, paid: true, status: '201' }) },
    '/assets': {
      get: operation('List assets, optionally scoped by projectId'),
      post: { ...operation('Upload a reference asset', { status: '201' }), requestBody: { required: true, content: { 'multipart/form-data': { schema: objectSchema({ file: { type: 'string', format: 'binary' }, name: str, projectId: num, category: { type: 'string', enum: ['character', 'scene', 'prop', 'voice', 'other'] } }, ['file']) } } } }
    },
    '/assets/batch': { post: batchAssetUpload },
    '/generations': { get: operation('List video tasks'), post: operation('Queue a video task', { schema: TASK_SCHEMAS.video, paid: true, status: '201' }) },
    '/image-generations': { get: operation('List image tasks'), post: operation('Queue an image task', { schema: TASK_SCHEMAS.image, paid: true, status: '201' }) },
    '/image-generations/{id}/save-asset': { post: operation('Copy completed image into shared asset library, independent of output retention', { parameters: [idParam], schema: objectSchema({ projectId: { type: ['integer', 'null'] }, category: { type: 'string', enum: ['character', 'scene', 'prop', 'other'] }, name: str, tags: { type: ['string', 'array'], items: str } }), status: '201' }) },
    '/shots/{id}/duplicate': { post: operation('Copy a shot with prompts, reference ordering and model parameters', { parameters: [idParam], status: '201' }) },
    ...Object.fromEntries(['generations', 'image-generations', 'skill-runs'].flatMap((kind) => [
      [`/${kind}/{id}`, { get: operation('Read task status, result media URLs and logs', { parameters: [idParam] }) }],
      [`/${kind}/{id}/cancel`, { post: operation('Cancel task when supported by provider', { parameters: [idParam] }) }],
      [`/${kind}/{id}/retry`, { post: operation('Queue a new task from a failed/canceled task', { parameters: [idParam], paid: true, status: '201' }) }]
    ]))
  }
};

// Shared by the dependency-free stdio MCP bridge and integration tests.
export const AGENT_TOOLS = [
  { name: 'studio_capabilities', description: 'Inspect granted permissions and API capabilities.', method: 'GET', path: '/capabilities', inputSchema: objectSchema({}) },
  { name: 'studio_list_channels', description: 'List configured models and their allowed parameters.', method: 'GET', path: '/channels', inputSchema: objectSchema({}) },
  { name: 'studio_list_skills', description: 'List enabled screenplay/prompt skills.', method: 'GET', path: '/skills', inputSchema: objectSchema({}) },
  { name: 'studio_list_projects', description: 'List short-drama projects.', method: 'GET', path: '/projects', inputSchema: objectSchema({}) },
  { name: 'studio_get_project', description: 'Read screenplay, episodes and shots.', method: 'GET', path: '/projects/{id}', inputSchema: objectSchema({ id: str }, ['id']) },
  { name: 'studio_create_project', description: 'Create a short-drama project. Does not invoke a paid model.', method: 'POST', path: '/projects', inputSchema: TASK_SCHEMAS.project },
  { name: 'studio_save_script', description: 'Save screenplay text to a project.', method: 'PUT', path: '/projects/{id}/script', inputSchema: objectSchema({ id: str, ...TASK_SCHEMAS.script.properties }, ['id', ...TASK_SCHEMAS.script.required]) },
  { name: 'studio_list_assets', description: 'List reference assets in this workspace.', method: 'GET', path: '/assets', inputSchema: objectSchema({ projectId: num, category: str, type: str }) },
  { name: 'studio_run_skill', description: 'Run a screenplay prompt skill. Requires generate permission and can spend provider credits. Set confirmSpend=true only with explicit operator consent.', method: 'POST', path: '/projects/{id}/skill-runs', paid: true, inputSchema: objectSchema({ id: str, ...TASK_SCHEMAS.skill.properties, confirmSpend: { type: 'boolean' }, idempotencyKey: str }, ['id', 'skillKey', 'confirmSpend', 'idempotencyKey']) },
  { name: 'studio_generate_image', description: 'Queue image generation. Can spend provider credits. Read channel capabilities first and obtain operator consent.', method: 'POST', path: '/image-generations', paid: true, inputSchema: objectSchema({ ...TASK_SCHEMAS.image.properties, confirmSpend: { type: 'boolean' }, idempotencyKey: str }, [...TASK_SCHEMAS.image.required, 'confirmSpend', 'idempotencyKey']) },
  { name: 'studio_generate_video', description: 'Queue video generation. Can spend provider credits. Read channel capabilities first and obtain operator consent.', method: 'POST', path: '/generations', paid: true, inputSchema: objectSchema({ ...TASK_SCHEMAS.video.properties, confirmSpend: { type: 'boolean' }, idempotencyKey: str }, [...TASK_SCHEMAS.video.required, 'confirmSpend', 'idempotencyKey']) },
  { name: 'studio_get_task', description: 'Poll a task result. Returned media URLs are relative to studio origin.', method: 'GET', path: '/{kind}/{id}', inputSchema: objectSchema({ kind: { type: 'string', enum: ['generations', 'image-generations', 'skill-runs'] }, id: str }, ['kind', 'id']) }
];
