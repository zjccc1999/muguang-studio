import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (name) => readFile(new URL(`../../src/${name}`, import.meta.url), 'utf8');

test('ordinary users see and can copy their short numeric ID in the avatar menu without QQ group content', async () => {
  const shells = await read('components/Shells.tsx');
  const appShell = shells.slice(shells.indexOf('export function AppShell()'), shells.indexOf('const adminNavPrimary'));
  assert.match(appShell, /className="user-dropdown-id"/);
  assert.match(appShell, /用户 ID: <strong className="mono">\{user\.uuid \|\| '—'\}<\/strong>/);
  assert.match(appShell, /onClick=\{copyUserId\}/);
  assert.match(appShell, /await copyText\(user\.uuid\)/);
  assert.match(appShell, /notify\('用户 ID 已复制', 'info'\)/);
  assert.match(appShell, /aria-label=\{idCopied \? '用户 ID 已复制' : '复制用户 ID'\}/);
  assert.doesNotMatch(appShell, /QQ群|联系客服|QQ:/i);
  const css = await read('styles/pages.css');
  assert.match(css, /\.user-dropdown-id \{/);
  assert.match(css, /\.user-id-copy \{/);
  const admin = await read('pages/admin/AdminMisc.tsx');
  assert.match(admin, /用户 ID: \{u\.uuid\}/);
  assert.match(admin, /用户 ID 需为 4–8 位数字/);
  assert.match(admin, /label="用户 ID"/);
  assert.doesNotMatch(admin, /QQ群|联系客服/);
});
