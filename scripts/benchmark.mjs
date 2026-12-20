import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createStatementCache } from '../server/query-cache.js';
import {
  baselineAdminLogs,
  baselineAdminUsers,
  baselineDashboardProjects,
  baselineProjectDetailRows,
  baselineProjectList,
  createPerformanceFixture
} from '../tests/helpers/performance-fixture.mjs';

function measure(fn, { warmup = 4, iterations = 12 } = {}) {
  for (let index = 0; index < warmup; index += 1) fn();
  const samples = [];
  for (let index = 0; index < iterations; index += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return {
    median_ms: Number(samples[Math.floor(samples.length / 2)].toFixed(3)),
    p95_ms: Number(samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))].toFixed(3)),
    iterations
  };
}

function compare(baselineFn, currentFn, options) {
  const baseline = measure(baselineFn, options);
  const current = measure(currentFn, options);
  return {
    baseline,
    current,
    speedup: Number((baseline.median_ms / Math.max(current.median_ms, 0.001)).toFixed(2))
  };
}

function apiProjectRow(row) {
  return {
    id: row.id, title: row.title, synopsis: row.synopsis, genre: row.genre, style: row.style,
    aspect_ratio: row.aspect_ratio, cover_theme: row.cover_theme, cover_asset: row.cover_asset,
    status: row.status, owner_id: row.owner_id, created_at: row.created_at, updated_at: row.updated_at,
    owner_name: row.owner_name, episode_count: row.episode_count,
    shot_count: row.shot_count, ready_count: row.ready_count
  };
}

function statementCacheBenchmark() {
  const database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
  const insert = database.prepare('INSERT INTO sample (value) VALUES (?)');
  for (let index = 0; index < 1000; index += 1) insert.run(`value-${index}`);
  const sql = 'SELECT value FROM sample WHERE id = ?';
  const cached = createStatementCache(database, 16);
  const uncached = () => database.prepare(sql).get(500);
  const cachedRead = () => cached.prepare(sql).get(500);
  const result = compare(uncached, cachedRead, { warmup: 100, iterations: 1000 });
  result.cache = cached.stats();
  database.close();
  return result;
}

const fixture = createPerformanceFixture({ projects: 200, generations: 30000, logs: 12000 });
try {
  const projectId = fixture.projectIds[0];
  const oldDetail = baselineProjectDetailRows(fixture.baseline, projectId);
  const newDetail = fixture.optimizedQueries.getProjectDetailRows(projectId);
  if (JSON.stringify(oldDetail) !== JSON.stringify(newDetail)) {
    throw new Error('Project detail parity check failed');
  }
  const oldList = baselineProjectList(fixture.baseline);
  const newList = fixture.optimizedQueries.listProjects();
  if (JSON.stringify(oldList.map(apiProjectRow)) !== JSON.stringify(newList.map(apiProjectRow))) {
    throw new Error('Project list parity check failed');
  }
  const oldDashboard = baselineDashboardProjects(fixture.baseline);
  const newDashboard = fixture.optimizedQueries.dashboardProjects(3);
  if (oldDashboard.total !== newDashboard.total || JSON.stringify(oldDashboard.rows.map(apiProjectRow)) !== JSON.stringify(newDashboard.rows.map(apiProjectRow))) {
    throw new Error('Dashboard parity check failed');
  }

  const logUserId = 7;
  const benchmark = {
    generated_at: new Date().toISOString(),
    runtime: process.version,
    database: 'node:sqlite in-memory independent fixture, no production data',
    fixture: fixture.stats,
    scenarios: {
      project_summary_large_script: compare(
        () => fixture.baseline.prepare(`SELECT p.*, u.name AS owner_name,
          (SELECT COUNT(*) FROM episodes e WHERE e.project_id = p.id) AS episode_count,
          (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id) AS shot_count,
          (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id AND s.status = 'ready') AS ready_count
          FROM projects p LEFT JOIN users u ON u.id = p.owner_id WHERE p.id = ?`).get(projectId),
        () => fixture.optimizedQueries.getProjectSummary(projectId)
      ),
      project_list_all: compare(
        () => baselineProjectList(fixture.baseline),
        () => fixture.optimizedQueries.listProjects()
      ),
      project_detail_large: compare(
        () => baselineProjectDetailRows(fixture.baseline, projectId),
        () => fixture.optimizedQueries.getProjectDetailRows(projectId),
        { warmup: 2, iterations: 8 }
      ),
      dashboard_top_three: compare(
        () => baselineDashboardProjects(fixture.baseline),
        () => fixture.optimizedQueries.dashboardProjects(3)
      ),
      admin_user_counts: compare(
        () => baselineAdminUsers(fixture.baseline),
        () => fixture.optimizedQueries.adminUsers()
      ),
      admin_logs_first_page_for_user: compare(
        () => baselineAdminLogs(fixture.baseline, { userId: logUserId, limit: 120 }),
        () => fixture.optimizedQueries.adminLogs({ userId: logUserId, limit: 120 }).rows
      ),
      prepared_statement_cache: statementCacheBenchmark()
    },
    interpretation: ''
  };
  const dashboardSpeedup = benchmark.scenarios.dashboard_top_three.speedup;
  benchmark.interpretation = dashboardSpeedup > 100
    ? `Ratios are scenario-specific medians for this synthetic in-memory fixture. The only ratio above 100x is dashboard_top_three (${dashboardSpeedup}x in this run), caused by the bounded top-three read versus the old full-project scan. It is not a general application or database claim.`
    : `Ratios are scenario-specific medians for this synthetic in-memory fixture. No scenario exceeded 100x in this run, and no general application or database claim is made.`;
  process.stdout.write(`${JSON.stringify(benchmark, null, 2)}\n`);
} finally {
  fixture.close();
}
