import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const manifest = JSON.parse(await fs.readFile(path.join(dist, '.vite/manifest.json'), 'utf8'));
const entry = Object.keys(manifest).find((key) => manifest[key].isEntry);
if (!entry) throw new Error('dist/.vite/manifest.json does not contain an entry. Run the production build first.');

function staticFiles(roots) {
  const visited = new Set();
  const files = new Set();
  function walk(key) {
    if (visited.has(key)) return;
    visited.add(key);
    const item = manifest[key];
    if (!item) throw new Error(`Missing manifest import ${key}`);
    if (item.file) files.add(item.file);
    for (const file of item.css || []) files.add(file);
    for (const dependency of item.imports || []) walk(dependency);
  }
  roots.forEach(walk);
  return [...files].sort();
}

const sizes = new Map();
async function measure(files) {
  const rows = [];
  for (const file of files) {
    let size = sizes.get(file);
    if (!size) {
      const bytes = await fs.readFile(path.join(dist, file));
      size = { file, bytes: bytes.length, gzipBytes: gzipSync(bytes).length };
      sizes.set(file, size);
    }
    rows.push(size);
  }
  const sum = (extension, property) => rows.filter((item) => item.file.endsWith(extension)).reduce((total, item) => total + item[property], 0);
  return { jsBytes: sum('.js', 'bytes'), jsGzipBytes: sum('.js', 'gzipBytes'), cssBytes: sum('.css', 'bytes'), cssGzipBytes: sum('.css', 'gzipBytes'), files: rows };
}

const routeSources = {
  login: 'src/pages/LoginPage.tsx', home: 'src/pages/HomePage.tsx', projects: 'src/pages/ProjectsPage.tsx',
  script: 'src/pages/ScriptWorkbenchPage.tsx', studio: 'src/pages/StudioPage.tsx', images: 'src/pages/ImageStudioPage.tsx',
  assets: 'src/pages/AssetsPage.tsx', tasks: 'src/pages/TasksPage.tsx', videoTasks: 'src/pages/TasksPage.tsx', imageTasks: 'src/pages/ImageTasksPage.tsx', admin: 'src/pages/admin/AdminMisc.tsx',
  adminChannels: 'src/pages/admin/AdminChannels.tsx', adminLlmChannels: 'src/pages/admin/AdminLlmChannels.tsx', adminSkills: 'src/pages/admin/AdminSkills.tsx'
};
const routes = {};
for (const [name, source] of Object.entries(routeSources)) {
  if (!manifest[source]) throw new Error(`Expected lazy route is missing from manifest: ${source}`);
  routes[name] = await measure(staticFiles([entry, source]));
}
const bootstrap = await measure(staticFiles([entry]));
const chartFiles = Object.values(manifest).filter((item) => item.name === 'admin-charts').map((item) => item.file);
if (!chartFiles.length) throw new Error('The isolated admin-charts bundle is missing.');
for (const route of ['login', 'home', 'projects', 'script', 'studio', 'images', 'assets', 'tasks', 'videoTasks', 'imageTasks', 'adminChannels', 'adminLlmChannels', 'adminSkills']) {
  if (routes[route].files.some((row) => chartFiles.includes(row.file))) throw new Error(`Admin charts leaked into ${route}`);
}

const baseline = JSON.parse(await fs.readFile(path.join(root, 'tests/frontend/baseline.json'), 'utf8'));
const reduction = (before, after) => Math.round((1 - after / before) * 10000) / 100;
console.log(JSON.stringify({
  generatedAt: new Date().toISOString(),
  method: 'Unique static imports of the Vite entry plus the selected route. Lazy imports for other routes are excluded. Gzip sizes are summed per file with node:zlib defaults. These are artifact sizes, not load-time benchmarks.',
  baseline,
  bootstrap,
  routePaths: { tasks: '/tasks (legacy redirect to /tasks/videos)', videoTasks: '/tasks/videos', imageTasks: '/tasks/images' },
  routes,
  chartBundle: await measure(chartFiles),
  reductionPercent: Object.fromEntries(['login', 'home'].map((name) => [name, { js: reduction(baseline.jsBytes, routes[name].jsBytes), gzip: reduction(baseline.jsGzipBytes, routes[name].jsGzipBytes) }]))
}, null, 2));
