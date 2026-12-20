import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = path.join(root, '.tmp');
fs.mkdirSync(tmp, { recursive: true });
const env = { ...process.env, TEMP: tmp, TMP: tmp };
const server = spawn(process.execPath, ['--watch', 'server/index.js'], { cwd: root, env, stdio: 'inherit' });
const vite = spawn(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5173'], { cwd: root, env, stdio: 'inherit' });
console.log('\n幕光 AI 开发环境\n  前端：http://127.0.0.1:5173\n  后端：http://127.0.0.1:8787\n');
function stop() { try { server.kill(); vite.kill(); } catch {} process.exit(0); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', (code) => { if (code) { try { vite.kill(); } catch {} process.exit(code); } });
vite.on('exit', (code) => { if (code) { try { server.kill(); } catch {} process.exit(code); } });
