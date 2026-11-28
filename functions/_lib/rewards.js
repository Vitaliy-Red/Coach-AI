import { findScenario } from '../../assets/js/catalog.js';

export const REWARDS = [
  { id: 'leave-early', title: 'Уйти на час раньше', points: 60, details: 'Один рабочий день. Дату согласует руководитель.' },
  { id: 'arrive-late', title: 'Прийти на час позже', points: 60, details: 'Один рабочий день. Дату согласует руководитель.' },
  { id: 'remote-day', title: 'День удалённой работы', points: 160, details: 'Один рабочий день. Дату согласует руководитель.' },
];

export const RULES = { call: 10, distinct: 3, highScore: 3, quality: 5, goal: 2, challenge: 10, improvement: 10 };
const calendar = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function rewardDay(date = Date.now()) {
  return calendar.format(new Date(date));
}

export function rewardWeek(date = Date.now()) {
  const monday = new Date(rewardDay(date) + 'T00:00:00Z');
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  return monday.toISOString().slice(0, 10);
}

export function tallyRewards(rows, now = Date.now()) {
  const weeks = new Map();
  const bestScores = new Map();
  for (const row of rows) {
    const week = rewardWeek(row.created_at);
    if (!weeks.has(week)) weeks.set(week, { calls: new Set(), high: new Set(), discovery: new Set(), improved: false });
    const totals = weeks.get(week);
    if (totals.calls.size < RULES.distinct) totals.calls.add(row.scenario);
    if (totals.calls.has(row.scenario) && row.score >= RULES.highScore) totals.high.add(row.scenario);
    if (row.discovery && ['objection', 'soft'].includes(findScenario(row.scenario)?.type)) {
      totals.discovery.add(row.scenario);
    }
    const key = row.scenario + '/' + row.level;
    const best = bestScores.get(key);
    if (best !== undefined && row.score > best && row.score >= RULES.highScore) totals.improved = true;
    bestScores.set(key, Math.max(best ?? 0, row.score));
  }
  let earned = 0;
  let weekly = { calls: 0, high: 0, discovery: 0, improvement: false, points: 0 };
  const current = rewardWeek(now);
  for (const [week, data] of weeks) {
    const points = data.calls.size * RULES.call + data.high.size * RULES.quality
      + (data.discovery.size >= RULES.goal ? RULES.challenge : 0) + (data.improved ? RULES.improvement : 0);
    earned += points;
    if (week === current) weekly = { calls: data.calls.size, high: data.high.size,
      discovery: Math.min(RULES.goal, data.discovery.size), improvement: data.improved, points };
  }
  return { earned, weekly };
}

export async function rewardPoints(db, staff) {
  const { results } = await db.prepare(`SELECT scenario, level, created_at, score, discovery
    FROM reward_results WHERE manager = ?1 AND team = ?2 ORDER BY rowid`)
    .bind(staff.name, staff.team).all();
  return tallyRewards(results);
}

export const REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
