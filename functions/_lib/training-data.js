const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    manager TEXT, team TEXT, scenario TEXT, real_scenario TEXT, level TEXT, mode TEXT,
    duration_sec REAL DEFAULT 0,
    score INTEGER, criteria TEXT, main_error TEXT, outcome TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS sessions_created ON sessions(created_at)',
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)',
  `CREATE TABLE IF NOT EXISTS answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sid TEXT NOT NULL, created_at TEXT NOT NULL,
    manager TEXT, team TEXT, trainer TEXT, scenario TEXT,
    step INTEGER, qkey TEXT, question TEXT, answer TEXT,
    seconds REAL DEFAULT 0, words INTEGER DEFAULT 0, source TEXT
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS answers_sid_step ON answers(sid, step)',
  'CREATE INDEX IF NOT EXISTS answers_created ON answers(created_at)',
  'CREATE TABLE IF NOT EXISTS auth_fails (ip TEXT, ts INTEGER)',
  `CREATE TABLE IF NOT EXISTS reward_starts (
    id TEXT PRIMARY KEY, manager TEXT NOT NULL, team TEXT NOT NULL, scenario TEXT NOT NULL,
    level TEXT NOT NULL, started_at TEXT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS reward_results (
    id TEXT PRIMARY KEY, manager TEXT NOT NULL, team TEXT NOT NULL, scenario TEXT NOT NULL,
    level TEXT NOT NULL, created_at TEXT NOT NULL, score INTEGER NOT NULL, discovery INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS reward_results_owner ON reward_results (manager, team)',
  `CREATE TABLE IF NOT EXISTS reward_requests (
    id TEXT PRIMARY KEY, manager TEXT NOT NULL, team TEXT NOT NULL, reward TEXT NOT NULL,
    reward_title TEXT NOT NULL, points INTEGER NOT NULL, day TEXT NOT NULL,
    created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    reviewed_at TEXT, reviewed_by TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS reward_requests_owner ON reward_requests (manager, team, created_at)',
  "CREATE UNIQUE INDEX IF NOT EXISTS reward_requests_active_day ON reward_requests (manager, team, day) WHERE status IN ('pending', 'approved')",
];

const databases = new WeakMap();

export async function db(env) {
  const binding = env?.DB;
  if (!binding) return null;
  if (!databases.has(binding)) {
    const ready = (async () => {
      for (const sql of SCHEMA) await binding.prepare(sql).run();
    })().catch((error) => {
      databases.delete(binding);
      throw error;
    });
    databases.set(binding, ready);
  }
  await databases.get(binding);
  return binding;
}

export async function resetOldTrainingData(env) {
  const d = await db(env);
  if (!d) return false;
  const key = 'red-coach-training-reset-v1';
  if (await d.prepare('SELECT key FROM settings WHERE key = ?1').bind(key).first()) return true;
  await d.batch([
    d.prepare("DELETE FROM answers WHERE sid NOT GLOB 'rc1-*'"),
    d.prepare("DELETE FROM sessions WHERE id NOT GLOB 'rc1-*'"),
    d.prepare("DELETE FROM settings WHERE key = 'budget'"),
    d.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)').bind(key, new Date().toISOString()),
  ]);
  return true;
}

export function isTrainingId(id) {
  return /^rc1-[\w-]{8,60}$/.test(String(id || ''));
}

const clean = (value, max) => String(value ?? '').slice(0, max);

export async function recordRewardStart(env, sid, staff, { id, level }) {
  if (!env.DB || !isTrainingId(sid) || staff?.role !== 'manager' || !['easy', 'medium', 'hard'].includes(level)) return;
  try {
    const d = await db(env);
    await d.prepare(`INSERT OR IGNORE INTO reward_starts (id, manager, team, scenario, level, started_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
      .bind(sid, staff.name, staff.team, id, level, new Date().toISOString()).run();
  } catch (e) {
    console.warn('reward training start write failed', e?.name);
  }
}

export async function confirmRewardTurn(env, sid, staff, { id, level }) {
  if (!env.DB || !isTrainingId(sid) || staff?.role !== 'manager') return;
  try {
    const d = await db(env);
    await d.prepare(`UPDATE reward_starts SET confirmed = 1
      WHERE id = ?1 AND manager = ?2 AND team = ?3 AND scenario = ?4 AND level = ?5 AND confirmed = 0`)
      .bind(sid, staff.name, staff.team, id, level).run();
  } catch (e) {
    console.warn('reward training turn write failed', e?.name);
  }
}

export async function saveResult(env, sid, meta, result, durationSec) {
  if (!isTrainingId(sid)) return;
  try {
    const d = await db(env);
    if (!d) return;
    const crit = Object.fromEntries(Object.entries(result.criteria || {}).map(([key, value]) => [key, value?.score ? 1 : 0]));
    const now = new Date();
    const createdAt = now.toISOString();
    const resultRow = d.prepare(
      `INSERT INTO sessions (id, created_at, manager, team, scenario, real_scenario, level, mode, duration_sec,
          score, criteria, main_error, outcome)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
       ON CONFLICT(id) DO UPDATE SET duration_sec = excluded.duration_sec, score = excluded.score,
         criteria = excluded.criteria, main_error = excluded.main_error, outcome = excluded.outcome
       WHERE sessions.manager = excluded.manager AND sessions.team = excluded.team`
    ).bind(sid, createdAt, clean(meta.manager, 120), clean(meta.team, 20), clean(meta.scenario, 40),
      clean(meta.realScenario, 40), clean(meta.level, 10), clean(meta.mode, 10), Math.max(0, Math.min(36000, Number(durationSec) || 0)),
      result.score, JSON.stringify(crit), clean(result.mainError, 60), clean(result.clientOutcome, 40));
    if (!meta.rewardEligible) { await resultRow.run(); return; }
    // Keep the first eligible result immutable so retries cannot change previously earned points.
    const rewardRow = d.prepare(`INSERT OR IGNORE INTO reward_results
      (id, manager, team, scenario, level, created_at, score, discovery)
      SELECT r.id, r.manager, r.team, r.scenario, r.level, s.created_at, s.score, ?2
      FROM reward_starts r JOIN sessions s ON r.id = s.id AND r.manager = s.manager AND r.team = s.team
      WHERE r.id = ?1 AND r.confirmed = 1 AND s.created_at = ?3 AND r.scenario = s.real_scenario AND r.level = s.level
      AND r.started_at BETWEEN ?4 AND ?5`).bind(sid, crit.handle || 0, createdAt,
        new Date(now.getTime() - 2 * 3600_000).toISOString(), new Date(now.getTime() - 15_000).toISOString());
    await d.batch([resultRow, rewardRow]);
  } catch (e) {
    console.log('result write failed', e?.message);
  }
}
