import test from 'node:test';
import assert from 'node:assert/strict';
import { createStatementCache } from '../server/query-cache.js';
import {
  baselineAdminLogs,
  baselineAdminUsers,
  baselineDashboardProjects,
  baselineProjectDetailRows,
  baselineProjectList,
  baselineProjectSummary,
  createPerformanceFixture
} from './helpers/performance-fixture.mjs';

test('prepared statement cache reuses statements and stays bounded with LRU eviction', () => {
  let preparations = 0;
  const database = { prepare(sql) { preparations += 1; return { sql }; } };
  const cache = createStatementCache(database, 2);

  const first = cache.prepare('SELECT 1');
  assert.equal(cache.prepare('SELECT 1'), first);
  cache.prepare('SELECT 2');
  cache.prepare('SELECT 3');
  assert.equal(cache.size, 2);
  assert.notEqual(cache.prepare('SELECT 1'), first);
  assert.equal(preparations, 4);
  assert.deepEqual(cache.stats(), { hits: 1, misses: 4, evictions: 2, size: 2, maxSize: 2 });
  assert.throws(() => createStatementCache(database, 0), RangeError);
});

test('bounded cache retains the same get/all/run statement interface', () => {
  const calls = [];
  const cache = createStatementCache({ prepare(sql) {
    return {
      get(...params) { calls.push(['get', sql, ...params]); return { n: 1 }; },
      all(...params) { calls.push(['all', sql, ...params]); return [{ n: 2 }]; },
      run(...params) { calls.push(['run', sql, ...params]); return { changes: 1 }; }
    };
  } }, 4);

  assert.deepEqual(cache.prepare('SELECT ?').get(7), { n: 1 });
  assert.deepEqual(cache.prepare('SELECT ?').all(8), [{ n: 2 }]);
  assert.deepEqual(cache.prepare('UPDATE t SET a = ?').run(9), { changes: 1 });
  assert.deepEqual(calls, [
    ['get', 'SELECT ?', 7], ['all', 'SELECT ?', 8], ['run', 'UPDATE t SET a = ?', 9]
  ]);
});

test('project summaries, detail ordering and project list rows match baseline SQL', (t) => {
  const fixture = createPerformanceFixture({ projects: 12, generations: 900, logs: 300 });
  t.after(() => fixture.close());
  const projectId = fixture.projectIds[0];

  const baselineSummary = baselineProjectSummary(fixture.baseline, projectId);
  const currentSummary = fixture.optimizedQueries.getProjectSummary(projectId);
  for (const key of ['id', 'title', 'owner_name', 'episode_count', 'shot_count', 'ready_count', 'script_text']) {
    assert.equal(currentSummary[key], baselineSummary[key], `project summary field ${key}`);
  }
  assert.equal(fixture.optimizedQueries.getProjectSummary(-1), null);

  const baselineDetail = baselineProjectDetailRows(fixture.baseline, projectId);
  const currentDetail = fixture.optimizedQueries.getProjectDetailRows(projectId);
  assert.deepEqual(currentDetail, baselineDetail);
  assert.equal(currentDetail.episodes.length, 120);
  assert.equal(currentDetail.episodes.reduce((count, episode) => count + episode.shots.length, 0), 4800);
  assert.equal(fixture.optimizedQueries.getProjectDetailRows(-1), null);

  for (const filters of [{}, { status: 'completed' }, { search: 'project 1' }, { search: 'fixture_%', status: 'in_progress' }]) {
    const baseline = baselineProjectList(fixture.baseline, filters);
    const current = fixture.optimizedQueries.listProjects(filters);
    const publicProject = (row) => ({
      id: row.id, title: row.title, synopsis: row.synopsis, genre: row.genre, style: row.style,
      aspect_ratio: row.aspect_ratio, cover_theme: row.cover_theme, cover_asset: row.cover_asset,
      status: row.status, owner_id: row.owner_id, created_at: row.created_at, updated_at: row.updated_at,
      owner_name: row.owner_name, episode_count: row.episode_count,
      shot_count: row.shot_count, ready_count: row.ready_count
    });
    assert.deepEqual(current.map(publicProject), baseline.map(publicProject), JSON.stringify(filters));
  }
});

test('dashboard returns the same three newest projects with a separately accurate total', (t) => {
  const fixture = createPerformanceFixture({ projects: 70, generations: 1200, logs: 300 });
  t.after(() => fixture.close());
  const baseline = baselineDashboardProjects(fixture.baseline);
  const current = fixture.optimizedQueries.dashboardProjects(3);
  assert.equal(current.total, baseline.total);
  assert.deepEqual(current.rows.map(({ script_text, script_filename, script_updated_at, ...row }) => row),
    baseline.rows.map(({ script_text, script_filename, script_updated_at, ...row }) => row));
  assert.equal(fixture.optimizedQueries.dashboardProjects(0).rows.length, 3);
  assert.ok(fixture.optimizedQueries.dashboardProjects(500).rows.length <= 50);
});

test('admin user aggregate rows preserve counts and omit password hashes', (t) => {
  const fixture = createPerformanceFixture({ projects: 24, generations: 640, logs: 100 });
  t.after(() => fixture.close());
  const baseline = baselineAdminUsers(fixture.baseline);
  const current = fixture.optimizedQueries.adminUsers();
  assert.equal(current.length, baseline.length);
  for (let index = 0; index < current.length; index += 1) {
    assert.equal(current[index].id, baseline[index].id);
    assert.equal(current[index].project_count, baseline[index].project_count);
    assert.equal(current[index].generation_count, baseline[index].generation_count);
    assert.equal('password_hash' in current[index], false);
  }
});

test('admin log filters, aggregates and keyset pagination stay consistent across pages', (t) => {
  const fixture = createPerformanceFixture({ projects: 15, generations: 900, logs: 420 });
  t.after(() => fixture.close());
  const now = new Date('2026-12-20T12:00:00.000Z');
  const baselineLogs = baselineAdminLogs(fixture.baseline, { userId: 7, limit: 300 });
  const first = fixture.optimizedQueries.adminLogs({ userId: 7, limit: 9, now });
  const second = fixture.optimizedQueries.adminLogs({ userId: 7, limit: 9, cursor: first.nextCursor, now });

  assert.equal(first.rows.length, 9);
  assert.equal(first.hasMore, true);
  assert.equal(first.summary.total, baselineLogs.length);
  assert.equal(first.summary.last24h, baselineLogs.filter((row) => row.created_at >= '2026-12-19T12:00:00.000Z').length);
  assert.equal(first.summary.taskCount, baselineLogs.filter((row) => ['generation', 'image_generation', 'script_run'].includes(row.target_type)).length);
  assert.equal(second.summary.total, first.summary.total);
  assert.equal(second.rows.at(-1).id < first.rows.at(-1).id, true);
  assert.equal(new Set([...first.rows, ...second.rows].map((row) => row.id)).size, Math.min(18, first.summary.total));

  const searched = fixture.optimizedQueries.adminLogs({ search: 'Fixture action 1', limit: 300, now });
  const baselineSearched = baselineAdminLogs(fixture.baseline, { search: 'Fixture action 1', limit: 300 });
  assert.deepEqual(searched.rows, baselineSearched);
  assert.equal(searched.summary.total, baselineSearched.length);

  const all = fixture.optimizedQueries.adminLogs({ limit: 300, now });
  assert.equal(all.summary.total, fixture.stats.logs);
  assert.equal(all.rows.length, 300);
  assert.equal(all.hasMore, true);
  assert.equal(all.nextCursor, all.rows.at(-1).id);
});

test('dashboard and overview aggregates preserve counts and bound the date-series scan', (t) => {
  const fixture = createPerformanceFixture({ projects: 16, generations: 1100, logs: 100 });
  t.after(() => fixture.close());
  const stats = fixture.optimizedQueries.dashboardStats();
  const generationStats = fixture.baseline.prepare(`SELECT
    SUM(status = 'succeeded') AS videos,
    SUM(status IN ('queued','submitting','processing')) AS active,
    SUM(status = 'failed') AS failed,
    SUM(CASE WHEN status = 'succeeded' THEN duration ELSE 0 END) AS total_duration FROM generations`).get();
  assert.equal(stats.videos, generationStats.videos);
  assert.equal(stats.active, generationStats.active);
  assert.equal(stats.failed, generationStats.failed);
  assert.equal(stats.total_duration, generationStats.total_duration);

  const since = '2026-12-18';
  const aggregates = fixture.optimizedQueries.adminOverviewAggregates(since);
  const baselineTotal = fixture.baseline.prepare(`SELECT COUNT(*) AS total,
    SUM(status = 'succeeded') AS succeeded, SUM(status = 'failed') AS failed,
    SUM(status IN ('queued','submitting','processing')) AS active,
    SUM(cost_estimate) AS estimated, SUM(actual_cost) AS actual, AVG(elapsed_ms) AS avg_ms
    FROM generations`).get();
  assert.equal(aggregates.totals.total, baselineTotal.total);
  assert.equal(aggregates.totals.succeeded, baselineTotal.succeeded);
  assert.equal(aggregates.totals.failed, baselineTotal.failed);
  assert.equal(aggregates.totals.active, baselineTotal.active);
  assert.equal(aggregates.totals.estimated, baselineTotal.estimated);
  assert.equal(aggregates.totals.actual, baselineTotal.actual);
  assert.equal(aggregates.totals.avg_ms, baselineTotal.avg_ms);
  const allDays = fixture.baseline.prepare(`SELECT substr(created_at,1,10) AS day, COUNT(*) AS total
    FROM generations GROUP BY substr(created_at,1,10)`).all();
  assert.ok(aggregates.days.length <= allDays.length);
  assert.deepEqual(aggregates.statusBreakdown.reduce((n, row) => n + row.value, 0), fixture.stats.generations);
});
