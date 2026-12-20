import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STORAGE_DIR, DATA_DIR } from './env.js';

export const nowIso = () => new Date().toISOString();
export const newId = (prefix = 'id') => `${prefix}_${crypto.randomBytes(9).toString('hex')}`;

export function jsonParse(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function toInt(value, fallback = 0) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

export function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function slugifyCode(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function mediaUrlToPath(mediaUrl) {
  if (!mediaUrl || typeof mediaUrl !== 'string') return null;
  if (mediaUrl.startsWith('/media/')) {
    const relative = decodeURIComponent(mediaUrl.slice('/media/'.length).split('?')[0]);
    const full = path.resolve(STORAGE_DIR, relative);
    const root = path.resolve(STORAGE_DIR);
    if (!full.startsWith(root + path.sep) && full !== root) return null;
    return full;
  }
  if (mediaUrl.startsWith('/seed/')) {
    const relative = mediaUrl.slice('/seed/'.length).split('?')[0];
    const full = path.resolve(ROOT, 'server', 'seed-assets', relative);
    const root = path.resolve(ROOT, 'server', 'seed-assets');
    if (!full.startsWith(root + path.sep)) return null;
    return full;
  }
  return null;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function storagePath(...parts) {
  return path.join(STORAGE_DIR, ...parts);
}

export function dataPath(...parts) {
  return path.join(DATA_DIR, ...parts);
}

export function fileExists(filePath) {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function safeJson(value) {
  return JSON.stringify(value ?? null);
}

export function assert(condition, message, status = 400) {
  if (!condition) {
    const error = new Error(message);
    error.status = status;
    throw error;
  }
}

export function escapeLike(value) {
  return String(value || '').replace(/[\\%_]/g, (m) => `\\${m}`);
}

export function pick(obj, keys) {
  const out = {};
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
}
