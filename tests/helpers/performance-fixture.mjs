import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createReadQueries } from '../../server/queries.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const baselineSchema = fs.readFileSync(path.join(here, 'baseline-schema.sql'), 'utf8');

export function createPerformanceFixture({ projects = 80, generations = 12000, logs = 4000 } = {}) {
  const database = new DatabaseSync(':memory:');
  database.exec(baselineSchema);
  const oldProjectIndexes = [
    'CREATE INDEX IF NOT EXISTS idx_episodes_project ON episodes(project_id)',
    'CREATE INDEX IF NOT EXISTS idx_shots_episode ON shots(episode_id)',
    'CREATE INDEX IF NOT EXISTS idx_generations_shot ON generations(shot_id)',
    'CREATE INDEX IF NOT EXISTS idx_generations_project ON generations(project_id)',
    'CREATE INDEX IF NOT EXISTS idx_generations_status ON generations(status)',
    'CREATE INDEX IF NOT EXISTS idx_activity_logs_created_id ON activity_logs(id DESC)'
  ];
  for (const sql of oldProjectIndexes) database.exec(sql);

  const currentIndexes = [
    'CREATE INDEX IF NOT EXISTS idx_shots_episode_order ON shots(episode_id, sort_order, id, status)',
    'CREATE INDEX IF NOT EXISTS idx_generations_shot_status_created_thumb ON generations(shot_id, status, created_at DESC, thumb_url)',
    'CREATE INDEX IF NOT EXISTS idx_generations_project_created ON generations(project_id, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_generations_user ON generations(user_id, id)',
    'CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id, id)',
    'CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at, id)',
    'CREATE INDEX IF NOT EXISTS idx_activity_logs_user_id ON activity_logs(user_id, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_script_runs_project_created ON script_runs(project_id, created_at DESC)'
  ];
  const baseline = database;
  const optimized = new DatabaseSync(':memory:');
  optimized.exec(baselineSchema);
  for (const sql of oldProjectIndexes) optimized.exec(sql);

  const datasets = [
    { database: baseline, withCurrentIndexes: false },
    { database: optimized, withCurrentIndexes: true }
  ];

  for (const { database: target, withCurrentIndexes } of datasets) {
    const insertUsers = target.prepare(`INSERT INTO users
      (uuid, name, email, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, '', 'creator', 'active', ?, ?)`);
    const insertProject = target.prepare(`INSERT INTO projects
      (title, synopsis, genre, style, aspect_ratio, cover_theme, cover_asset, status, owner_id,
       created_at, updated_at, script_text, script_filename, script_updated_at)
      VALUES (?, ?, '剧情', '', '9:16', 'midnight', '', ?, ?, ?, ?, ?, ?, ?)`);
    const insertEpisode = target.prepare('INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, ?, ?, ?)');
    const insertShot = target.prepare(`INSERT INTO shots
      (episode_id, code, title, prompt, negative_prompt, mode, ratio, duration, resolution, model_id,
       references_json, first_ref_json, last_ref_json, sort_order, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', 'text', '9:16', 5, '720P', '', '[]', '', '', ?, ?, ?, ?)`);
    const insertGeneration = target.prepare(`INSERT INTO generations
      (id, project_id, episode_id, shot_id, user_id, channel_name, provider, model_id, model_key,
       model_name, mode, prompt, status, duration, cost_estimate, actual_cost, elapsed_ms,
       thumb_url, logs_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'Fixture', 'demo', 'm1', 'm1', 'Fixture model', 'text', ?, ?, 5,
       0.2, 0.2, 900, ?, '[]', ?, ?)`);
    const insertLog = target.prepare(`INSERT INTO activity_logs
      (user_id, user_name, action, target_type, target_id, detail, ip, created_at)
      VALUES (?, ?, ?, ?, ?, ?, '127.0.0.1', ?)`);
    const insertImageGeneration = target.prepare(`INSERT INTO image_generations
      (id, user_id, channel_name, provider, model_id, model_key, model_name, prompt, status,
       cost_estimate, actual_cost, elapsed_ms, logs_json, created_at, updated_at)
      VALUES (?, ?, 'Fixture', 'demo', 'img1', 'img1', 'Fixture image model', ?, ?, 0.1, 0.1, 450, '[]', ?, ?)`);

    target.exec('BEGIN');
    try {
      const timestamp = '2026-12-20T12:00:00.000Z';
      for (let user = 1; user <= 40; user += 1) {
        insertUsers.run(`fixture-${String(user).padStart(4, '0')}`, `Fixture user ${user}`, `fixture-${user}@example.test`, timestamp, timestamp);
      }

      const projectIds = [];
      const episodeIds = [];
      const shotIds = [];
      let episodeSequence = 0;
      let shotSequence = 0;
      for (let project = 1; project <= projects; project += 1) {
        const owner = (project % 40) + 1;
        const projectResult = insertProject.run(
          `Fixture project ${project}`, `Synthetic synopsis ${project}`,
          project % 4 === 0 ? 'completed' : 'in_progress', owner, timestamp, timestamp,
          `script fixture ${project} `.repeat(4096), `fixture-${project}.txt`, timestamp
        );
        const projectId = Number(projectResult.lastInsertRowid);
        projectIds.push(projectId);
        const episodeCount = project === 1 ? 120 : 3;
        const shotsPerEpisode = project === 1 ? 40 : 10;
        for (let epIndex = 1; epIndex <= episodeCount; epIndex += 1) {
          const episodeId = Number(insertEpisode.run(projectId, epIndex, `Episode ${epIndex}`, timestamp).lastInsertRowid);
          episodeIds.push({ id: episodeId, projectId });
          for (let shotIndex = 1; shotIndex <= shotsPerEpisode; shotIndex += 1) {
            const shotId = Number(insertShot.run(
              episodeId, `E${String(epIndex).padStart(2, '0')}-F${String(shotIndex).padStart(3, '0')}`,
              `Shot ${shotIndex}`, `Prompt fixture ${shotIndex}`,
              shotIndex, shotIndex % 7 === 0 ? 'ready' : 'draft', timestamp, timestamp
            ).lastInsertRowid);
            shotIds.push({ id: shotId, episodeId, projectId });
            shotSequence += 1;
          }
          episodeSequence += 1;
        }
      }

      for (let index = 0; index < generations; index += 1) {
        const shot = shotIds[index % shotIds.length];
        const createdAt = new Date(Date.parse(timestamp) - (index % 72) * 3600000).toISOString();
        const status = ['succeeded', 'failed', 'processing', 'queued'][index % 4];
        insertGeneration.run(
          `fixture-gen-${index + 1}`, shot.projectId, shot.episodeId, shot.id,
          (index % 40) + 1, `Generation prompt ${index % 100}`, status,
          status === 'succeeded' && index % 5 === 0 ? `/media/thumbs/${index}.jpg` : '', createdAt, createdAt
        );
      }

      for (let index = 0; index < logs; index += 1) {
        const createdAt = new Date(Date.parse(timestamp) - (index % 96) * 3600000).toISOString();
        const targetType = ['project', 'generation', 'image_generation', 'script_run', 'asset'][index % 5];
        insertLog.run((index % 40) + 1, `Fixture user ${(index % 40) + 1}`,
          `Fixture action ${index % 12}`, targetType, String(index + 1), `Synthetic detail ${index % 200}`, createdAt);
      }
      for (let index = 0; index < Math.max(120, Math.floor(generations / 10)); index += 1) {
        const createdAt = new Date(Date.parse(timestamp) - (index % 72) * 3600000).toISOString();
        insertImageGeneration.run(`fixture-image-${index + 1}`, (index % 40) + 1,
          `Image prompt ${index % 80}`, ['succeeded', 'failed', 'processing'][index % 3], createdAt, createdAt);
      }
      target.exec('COMMIT');
      if (withCurrentIndexes) {
        for (const sql of currentIndexes) target.exec(sql);
      }
    } catch (error) {
      target.exec('ROLLBACK');
      throw error;
    }
  }

  function helpersFor(target) {
    return {
      all(sql, ...params) { return target.prepare(sql).all(...params).map((row) => ({ ...row })); },
      one(sql, ...params) {
        const row = target.prepare(sql).get(...params);
        return row ? { ...row } : null;
      }
    };
  }
  const projectIds = optimized.prepare('SELECT id FROM projects ORDER BY id').all().map((row) => row.id);
  const episodeIds = optimized.prepare('SELECT id, project_id AS projectId FROM episodes ORDER BY id').all();
  const shotIds = optimized.prepare('SELECT id, episode_id AS episodeId FROM shots ORDER BY id').all();
  const episodeCount = optimized.prepare('SELECT COUNT(*) AS n FROM episodes').get().n;
  const shotCount = optimized.prepare('SELECT COUNT(*) AS n FROM shots').get().n;
  const optimizedQueries = createReadQueries(helpersFor(optimized));

  return {
    baseline,
    optimized,
    optimizedQueries,
    projectIds,
    episodeIds,
    shotIds,
    stats: {
      projects: projectIds.length,
      episodes: episodeCount,
      shots: shotCount,
      generations,
      logs,
      users: 40
    },
    close() { baseline.close(); optimized.close(); }
  };
}

export function baselineProjectSummary(database, id) {
  const row = database.prepare(`SELECT p.*, u.name AS owner_name,
      (SELECT COUNT(*) FROM episodes e WHERE e.project_id = p.id) AS episode_count,
      (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id) AS shot_count,
      (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id AND s.status = 'ready') AS ready_count
    FROM projects p LEFT JOIN users u ON u.id = p.owner_id WHERE p.id = ?`).get(id);
  return row ? { ...row } : null;
}

export function baselineProjectList(database, { search = '', status = '' } = {}) {
  const where = [];
  const params = [];
  if (search) {
    const q = `%${String(search).replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
    where.push("(p.title LIKE ? ESCAPE '\\' OR p.synopsis LIKE ? ESCAPE '\\' OR p.genre LIKE ? ESCAPE '\\')");
    params.push(q, q, q);
  }
  if (status && status !== 'all') { where.push('p.status = ?'); params.push(status); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return database.prepare(`SELECT p.*, u.name AS owner_name,
      (SELECT COUNT(*) FROM episodes e WHERE e.project_id = p.id) AS episode_count,
      (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id) AS shot_count,
      (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id AND s.status = 'ready') AS ready_count
    FROM projects p LEFT JOIN users u ON u.id = p.owner_id ${clause} ORDER BY p.updated_at DESC, p.id DESC`).all(...params).map((row) => ({ ...row }));
}

export function baselineProjectDetailRows(database, id) {
  const project = baselineProjectSummary(database, id);
  if (!project) return null;
  const episodes = database.prepare('SELECT id, project_id, number, title, created_at FROM episodes WHERE project_id = ? ORDER BY number ASC, id ASC').all(id).map((row) => ({ ...row }));
  const shots = database.prepare(`SELECT s.*,
      (SELECT COUNT(*) FROM generations g WHERE g.shot_id = s.id) AS generation_count,
      (SELECT g.thumb_url FROM generations g WHERE g.shot_id = s.id AND g.status = 'succeeded' AND g.thumb_url != '' ORDER BY g.created_at DESC LIMIT 1) AS latest_thumb
    FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = ? ORDER BY e.number ASC, s.sort_order ASC, s.id ASC`).all(id).map((row) => ({ ...row }));
  return { project, episodes: episodes.map((episode) => ({
    ...episode, shots: shots.filter((shot) => shot.episode_id === episode.id)
  })) };
}

export function baselineDashboardProjects(database) {
  const rows = database.prepare(`SELECT p.*, u.name AS owner_name,
      (SELECT COUNT(*) FROM episodes e WHERE e.project_id = p.id) AS episode_count,
      (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id) AS shot_count,
      (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id AND s.status = 'ready') AS ready_count
    FROM projects p LEFT JOIN users u ON u.id = p.owner_id ORDER BY p.updated_at DESC`).all().map((row) => ({ ...row }));
  return { total: rows.length, rows: rows.slice(0, 3) };
}

export function baselineAdminUsers(database) {
  return database.prepare(`SELECT u.*, (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id) AS project_count,
      (SELECT COUNT(*) FROM generations g WHERE g.user_id = u.id) AS generation_count
    FROM users u ORDER BY u.id ASC`).all().map((row) => ({ ...row }));
}

export function baselineAdminLogs(database, { userId = null, limit = 120, search = '' } = {}) {
  const where = [];
  const params = [];
  if (search) {
    const q = `%${String(search).replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
    where.push("(action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR user_name LIKE ? ESCAPE '\\')");
    params.push(q, q, q);
  }
  if (userId) { where.push('user_id = ?'); params.push(userId); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return database.prepare(`SELECT * FROM activity_logs ${clause} ORDER BY id DESC LIMIT ${limit}`).all(...params).map((row) => ({ ...row }));
}
