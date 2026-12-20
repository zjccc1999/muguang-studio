import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { TASK_ROUTES, taskCenterForPath } from '../../src/taskRoutes.ts';

const projectRoot = new URL('../../', import.meta.url);
const readProjectFile = (relativePath) => readFile(new URL(relativePath, projectRoot), 'utf8');

test('task-center routes preserve the legacy video path and keep the two centers distinct', async () => {
  assert.equal(TASK_ROUTES.legacy, '/tasks');
  assert.equal(TASK_ROUTES.videos, '/tasks/videos');
  assert.equal(TASK_ROUTES.images, '/tasks/images');
  assert.equal(taskCenterForPath('/tasks'), null);
  assert.equal(taskCenterForPath('/tasks/videos'), 'videos');
  assert.equal(taskCenterForPath('/tasks/videos/run_1'), 'videos');
  assert.equal(taskCenterForPath('/tasks/images'), 'images');
  assert.equal(taskCenterForPath('/tasks/images/img_1'), 'images');
  assert.equal(taskCenterForPath('/tasks/unknown'), null);

  const app = await readProjectFile('src/App.tsx');
  assert.match(app, /const TasksPage = lazy\(\(\) => import\('\.\/pages\/TasksPage'\)\)/);
  assert.match(app, /const ImageTasksPage = lazy\(\(\) => import\('\.\/pages\/ImageTasksPage'\)\)/);
  assert.match(app, /path=\{TASK_ROUTES\.legacy\} element=\{<Navigate to=\{TASK_ROUTES\.videos\} replace\/>\}/);
  assert.match(app, /path=\{TASK_ROUTES\.images\} element=\{<ImageTasksPage\/>\}/);
});

test('navigation points image and video task links to separate active route prefixes', async () => {
  const shell = await readProjectFile('src/components/Shells.tsx');
  assert.match(shell, /to: TASK_ROUTES\.images, label: '图片任务'/);
  assert.match(shell, /to: TASK_ROUTES\.videos, label: '视频任务'/);
  assert.match(shell, /className=\{\(\{ isActive \}\) => `nav-link \$\{isActive \? 'is-active' : ''\}`\}/);
  assert.match(shell, /nav-label-full/);
  assert.match(shell, /nav-label-short/);
});

test('image task center reads only image-generation data and includes independent task controls', async () => {
  const page = await readProjectFile('src/pages/ImageTasksPage.tsx');
  assert.match(page, /\/image-generations/);
  assert.doesNotMatch(page, /`\/generations(?:\?|\/|`)/);
  assert.match(page, /usePolling\(\(signal\) => load\(true, signal\)/);
  assert.match(page, /busyRef\.current/);
  assert.match(page, /setSaveTarget\(task\)/);
  assert.match(page, /<SaveImageAssetModal generation=\{saveTarget\}/);
  assert.match(page, /disabled=\{busyId === task\.id \|\| busyId !== null\}/);
  assert.match(page, /const expired = Boolean\(task\.expiredAt\)/);
  assert.match(page, /function artifactUnavailable\(task: ImageGeneration\)/);
  assert.ok(page.includes('function artifactUnavailable(task: ImageGeneration)'));
  assert.ok(page.includes('const expired = Boolean(task.expiredAt)'));
  assert.ok(page.includes('className="image-task-expired"'));
  assert.match(page, /\{(?:expired|unavailable) && <span className="image-task-expired"/);
  assert.match(page, /task\.status === 'succeeded' && task\.imageUrl && !unavailable && <a className="icon-btn soft"/);
  assert.match(page, /onConfirm=\{confirmDelete\}/);
});

test('expired video task outputs do not render a downloadable link or playable media', async () => {
  const table = await readProjectFile('src/components/TaskTable.tsx');
  const page = await readProjectFile('src/pages/TasksPage.tsx');
  assert.match(table, /gen\.status === 'succeeded' && gen\.videoUrl && !gen\.expiredAt/);
  assert.match(table, /产物已过期/);
  assert.match(page, /preview\.status === 'succeeded' && preview\.videoUrl && !preview\.expiredAt/);
  assert.match(page, /preview\.status === 'succeeded' && preview\.expiredAt/);
});
