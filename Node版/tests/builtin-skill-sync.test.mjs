// JavaScript ESM, tests/builtin-skill-sync.test.mjs, Node.js 24+, isolated temporary SQLite only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UPDATED_FLOVA_FINGERPRINT = '309be44ca8f172756baf5549c772426b756bb665ffdbf67fc2a620e9309b01f8';
const SKILL_KEY = 'flova_emotion_director';

test('built-in Flova skill refreshes an existing database and preserves later admin edits', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'muguang-skill-sync-'));
  const dataDir = path.join(temp, 'data');
  const storageDir = path.join(temp, 'storage');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(storageDir, { recursive: true });
  process.env.APP_ENV_FILE = path.join(temp, 'missing.env');
  process.env.APP_DATA_HOME = temp;
  process.env.DATA_DIR = dataDir;
  process.env.STORAGE_DIR = storageDir;

  const database = await import('../server/db.js');
  const skills = await import('../server/skills.js');
  t.after(() => {
    try { database.db.close(); }
    finally { rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  const now = new Date().toISOString();
  database.run(
    `INSERT INTO skills (key, name, short_name, badge, output_type, tone, description, task_label, task_placeholder, default_instruction, fields_json, content, builtin, enabled, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, ?, ?)`,
    SKILL_KEY, 'Old Flova', 'Old short', 'Old badge', 'storyboard', 'violet',
    'Old description', 'Old task', 'Old placeholder', 'Old instruction', '[]', 'Old built-in content', now, now
  );
  database.setSetting('skills_seeded_v1', '1');
  database.setSetting('flova_45s_seeded_v1', '1');
  assert.equal(database.getSetting('flova_builtin_fingerprint', ''), '');

  skills.seedBuiltinSkills();
  const updated = skills.getSkill(SKILL_KEY);
  assert.match(updated.content, /短剧快节奏模式（项目优先）/);
  assert.match(updated.content, /只按实际发声计时/);
  assert.match(updated.content, /删除 `【字幕：\.\.\.】`/);
  assert.equal(skills.skillContentFingerprint(updated.content), UPDATED_FLOVA_FINGERPRINT);
  assert.equal(database.getSetting('flova_builtin_fingerprint', ''), UPDATED_FLOVA_FINGERPRINT);
  assert.equal(updated.enabled, true);

  database.run('UPDATE skills SET content = ? WHERE key = ?', 'Admin customized skill specification', SKILL_KEY);
  database.setSetting('flova_builtin_fingerprint', '0'.repeat(64));
  skills.seedBuiltinSkills();
  assert.equal(skills.getSkill(SKILL_KEY).content, 'Admin customized skill specification');
  assert.equal(database.getSetting('flova_builtin_fingerprint', ''), UPDATED_FLOVA_FINGERPRINT);
  skills.seedBuiltinSkills();
  assert.equal(skills.getSkill(SKILL_KEY).content, 'Admin customized skill specification');
});
