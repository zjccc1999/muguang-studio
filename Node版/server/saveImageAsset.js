// JavaScript ESM, server/saveImageAsset.js, Node.js 24+, generated image promotion.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { constants } from 'node:fs';

const initialized = new WeakSet();
const pendingByDatabase = new WeakMap();
const categories = new Set(['character', 'scene', 'prop', 'other']);
function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function schema(db) {
  if (initialized.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS image_asset_saves (
    generation_id TEXT NOT NULL, folder_id INTEGER NOT NULL DEFAULT 0, category TEXT NOT NULL,
    asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE, created_at TEXT NOT NULL,
    PRIMARY KEY (generation_id, folder_id, category)
  )`);
  initialized.add(db);
}

export async function saveImageToAsset({ db, storageDir, generationId, userId, input = {} }) {
  schema(db);
  if (!pendingByDatabase.has(db)) pendingByDatabase.set(db, new Map());
  const pending = pendingByDatabase.get(db);
  const generation = db.prepare('SELECT * FROM image_generations WHERE id = ?').get(generationId);
  if (!generation) fail('图片任务不存在', 404);
  if (generation.status !== 'succeeded' || generation.expired_at || !generation.local_image_path) fail('图片尚未完成或已过期，无法保存到资产库', 409);
  const category = String(input.category || 'other');
  if (!categories.has(category)) fail('请选择角色、场景、道具或其他分类');
  const projectId = Number(input.projectId || 0);
  if (!Number.isSafeInteger(projectId) || projectId < 0) fail('无效的项目文件夹');
  if (projectId && !db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) fail('项目文件夹不存在', 404);
  const key = `${generationId}:${projectId}:${category}`;
  const existing = db.prepare('SELECT asset_id FROM image_asset_saves WHERE generation_id = ? AND folder_id = ? AND category = ?').get(generationId, projectId, category);
  if (existing) return { assetId: existing.asset_id, alreadySaved: true };
  if (pending.has(key)) { await pending.get(key); return saveImageToAsset({ db, storageDir, generationId, userId, input }); }
  const operation = promote();
  pending.set(key, operation);
  try { return await operation; } finally { pending.delete(key); }

  async function promote() {
    const storageRoot = await fs.realpath(storageDir);
    const outputStat = await fs.lstat(path.join(storageDir, 'outputs'));
    if (outputStat.isSymbolicLink()) fail('生成产物目录不能是符号链接', 400);
    const outputs = await fs.realpath(path.join(storageDir, 'outputs'));
    if (!outputs.startsWith(storageRoot + path.sep)) fail('生成产物目录不在存储根目录下', 400);
    const source = path.resolve(storageDir, generation.local_image_path);
    const resolved = await fs.realpath(source).catch(() => fail('本地图片已不存在', 410));
    if (!resolved.startsWith(outputs + path.sep)) fail('图片路径不属于生成产物目录', 400);
    const sourceHandle = await fs.open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    let data;
    try {
      const info = await sourceHandle.stat();
      if (!info.isFile() || info.size > 100 * 1024 * 1024) fail('图片文件无效或超过 100 MB');
      data = Buffer.alloc(Number(info.size));
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await sourceHandle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) fail('图片文件在读取过程中被修改', 409);
        offset += bytesRead;
      }
    } finally { await sourceHandle.close(); }
    const metadata = await sharp(data, { limitInputPixels: 100_000_000 }).metadata();
    const formats = { png: ['.png', 'image/png'], jpeg: ['.jpg', 'image/jpeg'], webp: ['.webp', 'image/webp'], gif: ['.gif', 'image/gif'], avif: ['.avif', 'image/avif'] };
    const rasterize = !formats[metadata.format];
    const [extension, mime] = formats[metadata.format] || formats.png;
    const basename = `asset_${crypto.randomBytes(16).toString('hex')}`;
    const uploads = path.join(storageDir, 'uploads');
    await fs.mkdir(uploads, { recursive: true });
    const uploadStat = await fs.lstat(uploads);
    const uploadRoot = await fs.realpath(uploads);
    if (uploadStat.isSymbolicLink() || !uploadRoot.startsWith(storageRoot + path.sep)) fail('素材目录不能是外部链接', 400);
    const dest = path.join(uploads, basename + extension);
    const thumb = path.join(uploads, `${basename}_thumb.jpg`);
    try {
      await fs.writeFile(dest, rasterize ? await sharp(data, { limitInputPixels: 100_000_000 }).png().toBuffer() : data, { flag: 'wx', mode: 0o600 });
      await sharp(dest).resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#f3f5fa' }).jpeg({ quality: 82 }).toFile(thumb);
      const size = (await fs.stat(dest)).size;
      const now = new Date().toISOString();
      const name = String(input.name || generation.prompt || '生成图片').trim().slice(0, 80) || '生成图片';
      const tags = (Array.isArray(input.tags) ? input.tags : String(input.tags || '').split(/[,，]/)).map(String).map((tag) => tag.trim()).filter(Boolean).slice(0, 12);
      db.exec('BEGIN IMMEDIATE');
      let assetId;
      try {
        const result = db.prepare(`INSERT INTO assets (project_id, name, type, category, file_path, thumb_path, mime, size, width, height, tags_json, description, is_system, created_by, created_at, updated_at)
          VALUES (?, ?, 'image', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`).run(
          projectId || null, name, category, `/media/uploads/${basename}${extension}`, `/media/uploads/${basename}_thumb.jpg`, mime,
          size, metadata.width || null, metadata.height || null, JSON.stringify(tags),
          String(input.description || generation.prompt || '').slice(0, 500), userId, now, now
        );
        assetId = Number(result.lastInsertRowid);
        db.prepare('INSERT INTO image_asset_saves (generation_id, folder_id, category, asset_id, created_at) VALUES (?, ?, ?, ?, ?)').run(generationId, projectId, category, assetId, now);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { assetId, alreadySaved: false };
    } catch (error) {
      await Promise.all([fs.unlink(dest).catch(() => {}), fs.unlink(thumb).catch(() => {})]);
      if (String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
        const saved = db.prepare('SELECT asset_id FROM image_asset_saves WHERE generation_id = ? AND folder_id = ? AND category = ?').get(generationId, projectId, category);
        if (saved) return { assetId: saved.asset_id, alreadySaved: true };
      }
      throw error;
    }
  }
}
