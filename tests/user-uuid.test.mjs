// JavaScript ESM, tests/user-uuid.test.mjs, Node.js 24+, isolated temporary SQLite only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeUserUuid, generateUserUuid, USER_UUID_MIN_LENGTH } from '../server/userUuid.js';

const NUMERIC_ID = /^[0-9]{4,8}$/;

test('user ID normalization enforces 4 to 8 digits and the generator falls back to longer numeric IDs', () => {
  assert.equal(USER_UUID_MIN_LENGTH, 4);
  assert.equal(normalizeUserUuid(' 0293 '), '0293');
  assert.equal(normalizeUserUuid('12345678'), '12345678');
  assert.equal(normalizeUserUuid('1234'), '1234');
  assert.match(generateUserUuid(), /^[1-9][0-9]{3}$/);
  assert.match(generateUserUuid({ isTaken: (candidate) => candidate.length === 4 }), /^[1-9][0-9]{4}$/);
  for (const invalid of ['abc4', '123', '123456789', '12 34', '用户一二', '2014aa1c-90b9-44e7-8d4e-2960f478ce10', '', null, undefined, 1234]) {
    assert.throws(() => normalizeUserUuid(invalid), (error) => error.status === 400 && /4–8/.test(error.message));
  }
});

test('opening a legacy database backfills unique user UUIDs and keeps mapped users consistent', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'muguang-user-uuid-'));
  const dataDir = path.join(temp, 'data');
  const storageDir = path.join(temp, 'storage');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(storageDir, { recursive: true });
  const dbPath = path.join(dataDir, 'muguang.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'creator',
      status TEXT NOT NULL DEFAULT 'active',
      credits INTEGER NOT NULL DEFAULT 20000,
      avatar_color TEXT NOT NULL DEFAULT '#4263ff',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_login_at TEXT,
      last_login_ip TEXT NOT NULL DEFAULT ''
    );
  `);
  legacy.exec(`
    INSERT INTO users (uuid, name, email, password_hash, role, created_at, updated_at) VALUES
      ('2014aa1c-90b9-44e7-8d4e-2960f478ce10', '旧管理员', 'legacy-admin@test.local', 'unused', 'admin', '2026-01-01', '2026-01-01'),
      ('27226f6d-bbe8-4bfb-8336-b3094cd7ffad', '旧创作者', 'legacy-creator@test.local', 'unused', 'creator', '2026-01-01', '2026-01-01'),
      ('2993', '短 ID 创作者', 'legacy-short@test.local', 'unused', 'creator', '2026-01-01', '2026-01-01');
  `);
  legacy.close();

  process.env.APP_ENV_FILE = path.join(temp, 'missing.env');
  process.env.APP_DATA_HOME = temp;
  process.env.DATA_DIR = dataDir;
  process.env.STORAGE_DIR = storageDir;
  process.env.DB_FILE = dbPath;

  const moduleUrl = new URL('../server/db.js', import.meta.url);
  moduleUrl.searchParams.set('migration-test', String(Date.now()));
  const database = await import(moduleUrl.href);
  t.after(() => {
    try { database.db.close(); }
    finally { rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  const rows = database.all('SELECT id, uuid FROM users ORDER BY id');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => NUMERIC_ID.test(row.uuid)));
  assert.equal(rows[2].uuid, '2993', 'an existing valid short numeric ID is preserved');
  assert.equal(new Set(rows.map((row) => row.uuid)).size, 3);
  assert.equal(database.mapUser(database.one('SELECT * FROM users WHERE id = ?', rows[0].id)).uuid, rows[0].uuid);
  assert.equal(database.one("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_users_uuid'").n, 1);
});
