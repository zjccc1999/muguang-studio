// JavaScript ESM, frontend/scripts/build-artwork.mjs, Node.js 24+, deterministic local UI artwork.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { characterSvg, sceneSvg, propSvg } from './art.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const folder = path.join(root, 'public/artwork');
await fs.mkdir(folder, { recursive: true });
const artworks = [
  ['scene-harbor', sceneSvg({ name: '雨夜老港口', kind: 'harbor', theme: 'midnight', width: 960, height: 640 })],
  ['scene-studio', sceneSvg({ name: '旧照相馆', kind: 'studio', theme: 'ember', width: 960, height: 640 })],
  ['scene-darkroom', sceneSvg({ name: '暗房', kind: 'darkroom', theme: 'plum', width: 960, height: 640 })],
  ['scene-shop', sceneSvg({ name: '外婆杂货铺', kind: 'shop', theme: 'jade', width: 960, height: 640 })],
  ['scene-rooftop', sceneSvg({ name: '天台夜色', kind: 'rooftop', theme: 'cobalt', width: 960, height: 640 })],
  ['character-linwan', characterSvg({ name: '林晚', role: '调查记者', theme: 'midnight', variant: 0, width: 600, height: 800 })],
  ['character-suhe', characterSvg({ name: '苏禾', role: '咖啡师', theme: 'sand', variant: 2, width: 600, height: 800 })],
  ['character-guchen', characterSvg({ name: '顾沉', role: '摄影师', theme: 'ember', variant: 1, width: 600, height: 800 })],
  ['prop-camera', propSvg({ name: '银盐相机', subtitle: 'VINTAGE CAMERA', theme: 'plum', shape: 'camera' })]
];
for (const [name, content] of artworks) await fs.writeFile(path.join(folder, `${name}.svg`), content);
