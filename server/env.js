import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = process.env.APP_ENV_FILE || path.join(ROOT, '.env');

if (fs.existsSync(envFile)) {
  const raw = fs.readFileSync(envFile, 'utf8').replace(/^\uFEFF/, '');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const index = trimmed.indexOf('=');
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

export const APP_DATA_HOME = path.resolve(process.env.APP_DATA_HOME || ROOT);
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(APP_DATA_HOME, 'data'));
export const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || path.join(APP_DATA_HOME, 'storage'));
export const DIST_DIR = path.join(ROOT, 'dist');
