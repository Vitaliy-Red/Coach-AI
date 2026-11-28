import { checkAccess, fail, json, readJson } from '../_lib/http.js';
import { adminCheck, adminDenied } from '../_lib/admin-auth.js';
import { currentStaff } from '../_lib/staff-auth.js';
import { db } from '../_lib/training-data.js';
import { REQUEST_ID, rewardDay } from '../_lib/rewards.js';

export async function onRequest({ request, env }) {
  if (!['GET', 'POST'].includes(request.method)) return fail(405, 'method', 'Метод не поддерживается.');
  if (!checkAccess(request, env)) return fail(401, 'access', 'Неверный код команды.');
  const staff = await currentStaff(request, env);
  if (staff?.role !== 'leader') return fail(403, 'staff', 'Заявки доступны руководителю.');
  const access = await adminCheck(request, env);
  if (!access.ok) return adminDenied(access);
  try {
    const d = await db(env);
    if (!d) return fail(503, 'db', 'Заявки пока недоступны.');
    const scope = JSON.stringify(staff.teams);
    const today = rewardDay();
    if (request.method === 'POST') {
      const body = await readJson(request, 4096).catch(() => null);
      if (!body || typeof body.id !== 'string' || !REQUEST_ID.test(body.id) || !['approve', 'reject'].includes(body.action)) {
        return fail(400, 'request', 'Некорректное решение.');
      }
      const status = body.action === 'approve' ? 'approved' : 'rejected';
      const updated = await d.prepare(`UPDATE reward_requests SET status = ?1, reviewed_by = ?2, reviewed_at = ?3
        WHERE id = ?4 AND status = 'pending' AND (?5 = '[]' OR team IN (SELECT value FROM json_each(?5)))
        AND (?1 = 'rejected' OR day >= ?6)`)
        .bind(status, staff.name, new Date().toISOString(), body.id, scope, today).run();
      if (!updated.meta?.changes) return fail(409, 'request', 'Заявка недоступна, уже обработана или дата прошла.');
    }
    const { results: requests } = await d.prepare(`SELECT id, manager, team, reward_title, points, day,
      CASE WHEN status = 'pending' AND day < ?2 THEN 'expired' ELSE status END AS status
      FROM reward_requests WHERE ?1 = '[]' OR team IN (SELECT value FROM json_each(?1))
      ORDER BY (status = 'pending' AND day >= ?2) DESC, created_at DESC, id DESC LIMIT 60`).bind(scope, today).all();
    return json({ requests, today });
  } catch (e) {
    console.warn('reward approval failed', e?.name);
    return fail(503, 'db', 'Заявки временно недоступны. Попробуйте ещё раз.');
  }
}
