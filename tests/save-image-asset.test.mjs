import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { saveImageToAsset } from '../server/saveImageAsset.js';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'muguang-promote-'));
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE projects (id INTEGER PRIMARY KEY);
    CREATE TABLE image_generations (id TEXT PRIMARY KEY, status TEXT, expired_at TEXT, local_image_path TEXT, prompt TEXT);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, project_id INTEGER, name TEXT, type TEXT, category TEXT,
      file_path TEXT, thumb_path TEXT, mime TEXT, size INTEGER, width INTEGER, height INTEGER,
      tags_json TEXT, description TEXT, is_system INTEGER, created_by INTEGER, created_at TEXT, updated_at TEXT);
    INSERT INTO projects VALUES(1);`);
  await fs.mkdir(path.join(dir, 'outputs/images'), { recursive: true });
  const source = path.join(dir, 'outputs/images/test.png');
  await sharp({ create: { width: 96, height: 120, channels: 3, background: '#3457f5' } }).png().toFile(source);
  db.prepare('INSERT INTO image_generations VALUES(?, ?, ?, ?, ?)').run('img_test', 'succeeded', null, 'outputs/images/test.png', 'example image');
  t.after(async () => { db.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  return { db, dir, source };
}

test('save image to root and project categories creates independent asset files', async (t) => {
  const { db, dir, source } = await fixture(t);
  const first = await saveImageToAsset({ db, storageDir: dir, generationId: 'img_test', userId: 1, input: { name: '角色甲', category: 'character' } });
  const second = await saveImageToAsset({ db, storageDir: dir, generationId: 'img_test', userId: 1, input: { projectId: 1, name: '港口', category: 'scene' } });
  assert.notEqual(first.assetId, second.assetId);
  const rows = db.prepare('SELECT * FROM assets ORDER BY id').all();
  assert.equal(rows[0].project_id, null);
  assert.equal(rows[1].project_id, 1);
  assert.equal(rows[0].category, 'character');
  assert.equal(rows[1].category, 'scene');
  await fs.unlink(source);
  for (const row of rows) {
    const full = path.join(dir, row.file_path.replace('/media/', ''));
    assert.equal((await sharp(full).metadata()).width, 96);
  }
});
test('double saves to the same folder and category are deduplicated', async (t) => {
  const { db, dir } = await fixture(t);
  const args = { db, storageDir: dir, generationId: 'img_test', userId: 1, input: { projectId: 1, category: 'prop' } };
  const [a, b] = await Promise.all([saveImageToAsset(args), saveImageToAsset(args)]);
  assert.equal(a.assetId, b.assetId);
  assert.equal(b.alreadySaved, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM assets').get().n, 1);
});
test('expired images, missing projects, invalid categories and foreign paths fail closed', async (t) => {
  const { db, dir } = await fixture(t);
  const args = { db, storageDir: dir, generationId: 'img_test', userId: 1 };
  await assert.rejects(saveImageToAsset({ ...args, input: { projectId: 999 } }), { status: 404 });
  await assert.rejects(saveImageToAsset({ ...args, input: { category: 'invalid' } }), { status: 400 });
  db.prepare("UPDATE image_generations SET expired_at='2026-01-01'").run();
  await assert.rejects(saveImageToAsset(args), { status: 409 });
  db.prepare("UPDATE image_generations SET expired_at=NULL,local_image_path='../secret.png'").run();
  await assert.rejects(saveImageToAsset(args));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM assets').get().n, 0);
});
