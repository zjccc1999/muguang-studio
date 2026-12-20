import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (name) => readFile(new URL(`../../src/${name}`, import.meta.url), 'utf8');

test('project rename is available to both roles in grid, list and administrator views', async () => {
  const front = await read('pages/ProjectsPage.tsx');
  const admin = await read('pages/admin/AdminMisc.tsx');
  assert.equal((front.match(/aria-label=\{`改名项目/g) || []).length, 2);
  assert.match(front, /<RenameProjectModal project=\{renaming\}/);
  const adminProjects = admin.slice(admin.indexOf('export function AdminProjects()'), admin.indexOf('function FileTextIcon()'));
  assert.match(adminProjects, /aria-label=\{`改名项目/);
  assert.match(adminProjects, /<RenameProjectModal project=\{renaming\}/);
  assert.match(adminProjects, /aria-label=\{`删除项目/);
  assert.match(adminProjects, /<Trash2 size=\{14\}\/>删除/);
});

test('shared rename form only patches the project title and guards duplicate submissions', async () => {
  const modal = await read('components/RenameProjectModal.tsx');
  assert.match(modal, /await patch\(`\/projects\/\$\{project\.id\}`, \{ title: name \}\)/);
  assert.match(modal, /if \(!project \|\| flight\.current\) return/);
  assert.match(modal, /name\.length > 40/);
  assert.match(modal, /maxLength=\{40\}/);
  assert.match(modal, /form="rename-project-form"/);
  assert.doesNotMatch(modal, /role === 'admin'/);
});
