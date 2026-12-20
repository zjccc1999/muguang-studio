const PROJECT_COLUMNS = `
  p.id, p.title, p.synopsis, p.genre, p.style, p.aspect_ratio, p.cover_theme, p.cover_asset,
  p.status, p.owner_id, p.created_at, p.updated_at`;

function makeProjectFilter({ search, status } = {}) {
  const where = [];
  const params = [];
  if (search) {
    const q = `%${String(search).replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
    where.push("(p.title LIKE ? ESCAPE '\\' OR p.synopsis LIKE ? ESCAPE '\\' OR p.genre LIKE ? ESCAPE '\\')");
    params.push(q, q, q);
  }
  if (status && status !== 'all') {
    where.push('p.status = ?');
    params.push(status);
  }
  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

function projectCountsCtes(projectIdsSql = null) {
  const episodeFilter = projectIdsSql ? `WHERE project_id IN (${projectIdsSql})` : '';
  const shotFilter = projectIdsSql ? `WHERE e.project_id IN (${projectIdsSql})` : '';
  return `
    episode_counts AS (
      SELECT project_id, COUNT(*) AS episode_count FROM episodes ${episodeFilter} GROUP BY project_id
    ),
    shot_counts AS (
      SELECT e.project_id, COUNT(*) AS shot_count,
        SUM(CASE WHEN s.status = 'ready' THEN 1 ELSE 0 END) AS ready_count
      FROM episodes e JOIN shots s ON s.episode_id = e.id ${shotFilter} GROUP BY e.project_id
    )`;
}

function selectProjectRows(clause, ordering, limited = false) {
  const base = limited
    ? `recent_projects AS (SELECT ${PROJECT_COLUMNS} FROM projects p ${clause} ${ordering} LIMIT ?)`
    : `selected_projects AS (SELECT ${PROJECT_COLUMNS} FROM projects p ${clause})`;
  const selected = limited ? 'recent_projects' : 'selected_projects';
  const ids = `SELECT id FROM ${selected}`;
  return `WITH ${base}, ${projectCountsCtes(ids)}
    SELECT selected.*, u.name AS owner_name,
      COALESCE(ec.episode_count, 0) AS episode_count,
      COALESCE(sc.shot_count, 0) AS shot_count,
      COALESCE(sc.ready_count, 0) AS ready_count
    FROM ${selected} selected
    LEFT JOIN users u ON u.id = selected.owner_id
    LEFT JOIN episode_counts ec ON ec.project_id = selected.id
    LEFT JOIN shot_counts sc ON sc.project_id = selected.id
    ${ordering.replaceAll('p.', 'selected.')}`;
}

export function createReadQueries({ all, one }) {
  if (typeof all !== 'function' || typeof one !== 'function') {
    throw new TypeError('all and one query helpers are required');
  }

  function getProjectSummary(id) {
    return one(
      `SELECT p.*, u.name AS owner_name,
        (SELECT COUNT(*) FROM episodes e WHERE e.project_id = p.id) AS episode_count,
        (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id) AS shot_count,
        (SELECT COUNT(*) FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.project_id = p.id AND s.status = 'ready') AS ready_count
       FROM projects p LEFT JOIN users u ON u.id = p.owner_id WHERE p.id = ?`, id
    );
  }

  function getProjectDetailRows(id) {
    const project = getProjectSummary(id);
    if (!project) return null;

    const episodes = all(
      'SELECT id, project_id, number, title, created_at FROM episodes WHERE project_id = ? ORDER BY number ASC, id ASC', id
    );
    const shots = all(
      `SELECT s.*,
        (SELECT COUNT(*) FROM generations g WHERE g.shot_id = s.id) AS generation_count,
        (SELECT g.thumb_url FROM generations g
          WHERE g.shot_id = s.id AND g.status = 'succeeded' AND g.thumb_url != ''
          ORDER BY g.created_at DESC LIMIT 1) AS latest_thumb
       FROM shots s JOIN episodes e ON e.id = s.episode_id
       WHERE e.project_id = ? ORDER BY e.number ASC, s.sort_order ASC, s.id ASC`, id
    );
    const shotsByEpisode = new Map(episodes.map((episode) => [episode.id, []]));
    for (const shot of shots) shotsByEpisode.get(shot.episode_id)?.push(shot);

    return {
      project,
      episodes: episodes.map((episode) => ({ ...episode, shots: shotsByEpisode.get(episode.id) }))
    };
  }

  function listProjects(filters = {}) {
    const { clause, params } = makeProjectFilter(filters);
    const rows = all(
      selectProjectRows(clause, 'ORDER BY p.updated_at DESC, p.id DESC'), ...params
    );
    return rows;
  }

  function dashboardProjects(limit = 3) {
    const safeLimit = Math.max(1, Math.min(50, Number.parseInt(limit, 10) || 3));
    const rows = all(
      selectProjectRows('', 'ORDER BY p.updated_at DESC', true), safeLimit
    );
    return { total: one('SELECT COUNT(*) AS n FROM projects')?.n || 0, rows };
  }

  function dashboardStats() {
    const generations = one(`SELECT
      COALESCE(SUM(status = 'succeeded'), 0) AS videos,
      COALESCE(SUM(status IN ('queued','submitting','processing')), 0) AS active,
      COALESCE(SUM(status = 'failed'), 0) AS failed,
      COALESCE(SUM(CASE WHEN status = 'succeeded' THEN duration ELSE 0 END), 0) AS total_duration
      FROM generations`);
    const shots = one(`SELECT COUNT(*) AS shots,
      COALESCE(SUM(status = 'ready'), 0) AS ready_shots FROM shots`);
    return { ...generations, ...shots };
  }

  function adminOverviewAggregates(sinceDay) {
    const totals = one(`WITH generation_totals AS (
        SELECT COUNT(*) AS total,
          COALESCE(SUM(status = 'succeeded'), 0) AS succeeded,
          COALESCE(SUM(status = 'failed'), 0) AS failed,
          COALESCE(SUM(status IN ('queued','submitting','processing')), 0) AS active,
          SUM(actual_cost) AS actual, SUM(cost_estimate) AS estimated, AVG(elapsed_ms) AS avg_ms
        FROM generations
      ), image_totals AS (
        SELECT COUNT(*) AS images,
          COALESCE(SUM(status = 'succeeded'), 0) AS images_succeeded,
          COALESCE(SUM(status IN ('queued','submitting','processing')), 0) AS images_active
        FROM image_generations
      ), project_totals AS (SELECT COUNT(*) AS projects FROM projects),
      shot_totals AS (SELECT COUNT(*) AS shots FROM shots),
      user_totals AS (SELECT COUNT(*) AS users FROM users),
      asset_totals AS (SELECT COUNT(*) AS assets FROM assets)
      SELECT gt.*, it.*, pt.projects, st.shots, ut.users, at.assets
      FROM generation_totals gt, image_totals it, project_totals pt,
        shot_totals st, user_totals ut, asset_totals at`);
    const days = all(
      `SELECT substr(created_at,1,10) AS day, COUNT(*) AS total,
        SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status IN ('queued','submitting','processing') THEN 1 ELSE 0 END) AS active
       FROM generations WHERE created_at >= ? GROUP BY substr(created_at,1,10)`, sinceDay
    );
    const channelUsage = all(
      `SELECT COALESCE(NULLIF(channel_name,''),'未知渠道') AS name, COUNT(*) AS value,
        SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded
       FROM generations GROUP BY COALESCE(NULLIF(channel_name,''),'未知渠道') ORDER BY value DESC`
    );
    const statusBreakdown = all(
      'SELECT status, COUNT(*) AS value FROM generations GROUP BY status'
    ).map((row) => ({ name: row.status, value: row.value }));
    return { totals, days, channelUsage, statusBreakdown };
  }

  function adminUsers() {
    return all(`WITH project_counts AS (
        SELECT owner_id AS user_id, COUNT(*) AS project_count FROM projects GROUP BY owner_id
      ), generation_counts AS (
        SELECT user_id, COUNT(*) AS generation_count FROM generations GROUP BY user_id
      )
      SELECT u.id, u.uuid, u.name, u.email, u.role, u.status, u.credits, u.avatar_color,
        u.created_at, u.updated_at, u.last_login_at, u.last_login_ip,
        COALESCE(pc.project_count, 0) AS project_count,
        COALESCE(gc.generation_count, 0) AS generation_count
      FROM users u LEFT JOIN project_counts pc ON pc.user_id = u.id
      LEFT JOIN generation_counts gc ON gc.user_id = u.id ORDER BY u.id ASC`);
  }

  function adminLogs({ search = '', userId = null, cursor = null, limit = 120, now = new Date() } = {}) {
    const safeLimit = Math.max(1, Math.min(300, Number.parseInt(limit, 10) || 120));
    const where = [];
    const params = [];
    if (search) {
      const q = `%${String(search).replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
      where.push("(action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR user_name LIKE ? ESCAPE '\\')");
      params.push(q, q, q);
    }
    if (userId !== null && userId !== undefined) {
      where.push('user_id = ?');
      params.push(Number.parseInt(userId, 10));
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const summary = one(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END) AS last24h,
        SUM(CASE WHEN target_type IN ('generation','image_generation','script_run') THEN 1 ELSE 0 END) AS task_count
       FROM activity_logs ${clause}`,
      new Date(now.getTime() - 86400000).toISOString(), now.toISOString(), ...params
    );
    const hasCursor = Number.isSafeInteger(Number(cursor)) && Number(cursor) > 0;
    const pageParams = hasCursor ? [...params, Number(cursor), safeLimit + 1] : [...params, safeLimit + 1];
    const page = all(
      `SELECT id, user_id, user_name, action, target_type, target_id, detail, ip, created_at
       FROM activity_logs ${clause}${clause && hasCursor ? ' AND id < ?' : ''}${!clause && hasCursor ? ' WHERE id < ?' : ''}
       ORDER BY id DESC LIMIT ?`, ...pageParams
    );
    const hasMore = page.length > safeLimit;
    const rows = hasMore ? page.slice(0, safeLimit) : page;
    return {
      rows,
      summary: {
        total: summary?.total || 0,
        last24h: summary?.last24h || 0,
        taskCount: summary?.task_count || 0
      },
      nextCursor: hasMore && rows.length ? rows[rows.length - 1].id : null,
      hasMore
    };
  }

  return {
    getProjectSummary,
    getProjectDetailRows,
    listProjects,
    dashboardProjects,
    dashboardStats,
    adminOverviewAggregates,
    adminUsers,
    adminLogs
  };
}
