import { checkAccess, fail, json, readJson } from '../_lib/http.js';
import { currentStaff, staffDenied } from '../_lib/staff-auth.js';
import { db } from '../_lib/training-data.js';
import { REWARDS, RULES } from '../../assets/js/reward-rules.js';
import { REQUEST_ID, rewardDay, rewardPoints } from '../_lib/rewards.js';

export async function onRequest({ request, env }) {
  if (!['GET', 'POST'].includes(request.method)) return fail(405, 'method', 'Метод не поддерживается.');
  if (!checkAccess(request, env)) return fail(401, 'access', 'Неверный код команды.');
  const staff = await currentStaff(request, env);
  if (!staff) return staffDenied();
  if (staff.role !== 'manager') return fail(403, 'staff', 'Награды доступны в профиле сотрудника.');
  try {
    const d = await db(env);
    if (!d) return fail(503, 'db', 'Награды пока недоступны.');
    const today = rewardDay();
    if (request.method === 'POST') {
      const body = await readJson(request, 4096).catch(() => null);
      if (!body || typeof body.id !== 'string' || !REQUEST_ID.test(body.id)) return fail(400, 'request', 'Некорректная заявка.');
      if (body.action === 'cancel') {
        const changed = await d.prepare(`UPDATE reward_requests SET status = 'cancelled', reviewed_at = ?1
          WHERE id = ?2 AND manager = ?3 AND team = ?4 AND status = 'pending'`)
          .bind(new Date().toISOString(), body.id, staff.name, staff.team).run();
        if (!changed.meta?.changes) return fail(409, 'request', 'Заявка уже обработана или не найдена.');
      } else {
        const reward = REWARDS.find(({ id }) => id === body.reward);
        const day = body.day;
        if (!reward || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)
          || day < today || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
          return fail(400, 'date', 'Выберите награду и действительную дату, начиная с сегодняшней.');
        }
        const prior = await d.prepare('SELECT reward, day FROM reward_requests WHERE id = ?1 AND manager = ?2 AND team = ?3')
          .bind(body.id, staff.name, staff.team).first();
        if (prior && (prior.reward !== reward.id || prior.day !== day)) {
          return fail(409, 'request', 'Такой номер заявки уже был использован.');
        }
        if (!prior) {
          const { earned } = await rewardPoints(d, staff);
          // A single statement protects the balance and the date even when requests arrive together.
          const inserted = await d.prepare(`INSERT OR IGNORE INTO reward_requests
            (id, manager, team, reward, reward_title, points, day, created_at)
            SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
            WHERE ?9 - COALESCE((SELECT SUM(points) FROM reward_requests
              WHERE manager = ?2 AND team = ?3 AND (status = 'approved' OR status = 'pending' AND day >= ?10)), 0) >= ?6`)
            .bind(body.id, staff.name, staff.team, reward.id, reward.title, reward.points, day, new Date().toISOString(), earned, today).run();
          if (!inserted.meta?.changes && !await d.prepare(`SELECT id FROM reward_requests
              WHERE id = ?1 AND manager = ?2 AND team = ?3 AND reward = ?4 AND day = ?5`)
            .bind(body.id, staff.name, staff.team, reward.id, day).first()) {
            return fail(409, 'balance', 'Не хватает доступных баллов или на эту дату уже есть заявка.');
          }
        }
      }
    }
    const [{ earned, weekly }, { results: requests }, totals] = await Promise.all([
      rewardPoints(d, staff),
      d.prepare(`SELECT id, reward_title, points, day,
        CASE WHEN status = 'pending' AND day < ?3 THEN 'expired' ELSE status END AS status FROM reward_requests
        WHERE manager = ?1 AND team = ?2 ORDER BY created_at DESC, id DESC LIMIT 30`).bind(staff.name, staff.team, today).all(),
      d.prepare(`SELECT SUM(CASE WHEN status = 'pending' AND day >= ?3 THEN points ELSE 0 END) AS reserved,
        SUM(CASE WHEN status = 'approved' THEN points ELSE 0 END) AS spent
        FROM reward_requests WHERE manager = ?1 AND team = ?2`).bind(staff.name, staff.team, today).first(),
    ]);
    const reserved = totals?.reserved || 0;
    const spent = totals?.spent || 0;
    return json({ earned, reserved, balance: Math.max(0, earned - reserved - spent), weekly, requests, catalog: REWARDS, rules: RULES, today });
  } catch (e) {
    console.warn('rewards request failed', e?.name);
    return fail(503, 'db', 'Награды временно недоступны. Попробуйте ещё раз.');
  }
}
