import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { CATALOG } from '../assets/js/catalog.js';
import { store } from '../assets/js/store.js';
import { db, resetOldTrainingData } from '../functions/_lib/training-data.js';
import { buildClientPrompt, resolveScenario, scenarioExists } from '../functions/_lib/prompt.js';
import { staffCode, staffProfile, currentStaff, createStaffSession, STAFF_COOKIE } from '../functions/_lib/staff-auth.js';
import { onRequestPost as profile } from '../functions/api/profile.js';
import { onRequestPost as answer } from '../functions/api/dictation.js';
import { onRequestPost as evaluate } from '../functions/api/evaluate.js';
import { onRequestGet as analytics } from '../functions/api/analytics.js';
import { onRequestGet as publicTeam } from '../functions/api/team.js';
import { onRequest as middleware } from '../functions/_middleware.js';
import { onRequestPost as chat } from '../functions/api/chat.js';
import { onRequest as rewards } from '../functions/api/rewards.js';
import { onRequest as rewardAdmin } from '../functions/api/rewards-admin.js';
import { rewardWeek, tallyRewards } from '../functions/_lib/rewards.js';

function testDb() {
  const sql = new DatabaseSync(':memory:');
  const DB = {
    prepare(query) {
      const statement = sql.prepare(query.replace(/\?(\d+)/g, ':p$1'));
      let params = {};
      return {
        bind(...args) { params = Object.fromEntries(args.map((value, index) => ['p' + (index + 1), value])); return this; },
        async run() { return { meta: { changes: statement.run(params).changes } }; },
        async all() { return { results: statement.all(params) }; },
        async first() { return statement.get(params) || null; },
      };
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        for (const statement of statements) await statement.run();
        sql.exec('COMMIT');
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const STAFF_CONFIG = JSON.stringify({ signingKey: 'a'.repeat(64),
    teams: [{ id: 'smb1', name: 'Учебная команда', lead: 'Тестовый Руководитель', members: ['Тестовый Сотрудник', 'Второй Сотрудник'] }],
    leaders: [{ name: 'Тестовый Руководитель', teams: [] }],
  });
  return { sql, env: { DB, PROVIDER: 'gemini', STAFF_CONFIG } };
}

function request(path, body, headers) {
  return new Request('https://coach.example' + path, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const sample = { sid: 'rc1-test-training', scenario: 'hh', step: 0, key: 'pickup', answer: 'Здравствуйте, хочу узнать ваши планы по подбору.' };

async function signIn(env, name = 'Тестовый Сотрудник') {
  return { Cookie: STAFF_COOKIE + '=' + await createStaffSession(env, staffProfile(env, name, 'smb1', 'manager')) };
}

test('the approved reset deletes old training rows and budget once, keeping new training rows', async () => {
  const { sql, env } = testDb();
  await db(env);
  sql.exec("INSERT INTO sessions (id, created_at) VALUES ('old-training', '2026-11-01'), ('rc1-live-training', '2026-11-28')");
  sql.exec("INSERT INTO answers (sid, created_at, step) VALUES ('old-training', '2026-11-01', 0), ('rc1-live-training', '2026-11-28', 0)");
  sql.exec("INSERT INTO settings (key, value) VALUES ('budget', '4000')");
  assert.equal(await resetOldTrainingData(env), true);
  assert.equal(sql.prepare('SELECT id FROM sessions').get().id, 'rc1-live-training');
  assert.equal(sql.prepare('SELECT sid FROM answers').get().sid, 'rc1-live-training');
  assert.equal(sql.prepare("SELECT value FROM settings WHERE key = 'budget'").get(), undefined);
  await resetOldTrainingData(env);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
});

test('profile changes isolate history and clear the stored analytics code', () => {
  const memory = new Map([['coach.history.v2', '[{"id":"old-result"}]']]);
  globalThis.localStorage = { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value), removeItem: (key) => memory.delete(key) };
  try {
    store.resetLegacyHistory();
    assert.equal(memory.has('coach.history.v2'), false);
    store.setProfile('Анна', 'smb1');
    const first = { id: 'first', owner: store.profileKey() };
    store.save(first);
    store.setAdminCode('saved-code');
    store.setProfile('Мария', 'smb2');
    store.save({ ...first, eval: true });
    assert.deepEqual(store.history(), []);
    assert.equal(store.adminCode(), '');
    store.setProfile('Анна', 'smb1');
    assert.equal(store.get('first').eval, true);
  } finally { delete globalThis.localStorage; }
});

test('only the old production address blocks legacy writes and keeps the reset check available', async () => {
  const next = () => new Response('active');
  for (const [host, path, expected] of [
    ['superjob-coach.pages.dev', '/api/dictation', 410],
    ['superjob-coach.pages.dev', '/api/config', 200],
    ['red-coach.pages.dev', '/api/dictation', 200],
  ]) {
    const result = await middleware({ request: new Request('https://' + host + path), next });
    assert.equal(result.status, expected);
  }
});

test('dictation confirms storage and a repeated submission updates one answer', async () => {
  const { sql, env } = testDb();
  const staff = await signIn(env);
  const post = (body, active = env, auth = staff) => answer({ request: request('/api/dictation', body, auth), env: active });
  assert.equal((await post(sample, { ...env, DB: undefined })).status, 503);
  assert.equal((await (await post(sample)).json()).saved, true);
  assert.equal((await post(sample, env, await signIn(env, 'Второй Сотрудник'))).status, 409);
  assert.equal((await (await post({ ...sample, answer: 'Повторно отправленный ответ' })).json()).saved, true);
  const rows = sql.prepare('SELECT answer FROM answers').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].answer, 'Повторно отправленный ответ');
});

test('only a verified employee owns the recorded answer and analytics requires a leader', async () => {
  const { sql, env } = testDb();
  const publicProfile = staffProfile(env, 'Тестовый Сотрудник', 'smb1', 'manager');
  const tryLogin = (code) => profile({ request: request('/api/profile', { code }), env });
  assert.equal((await tryLogin('wrong')).status, 401);
  assert.equal((await publicTeam({ request: request('/api/team'), env })).status, 401);
  const loggedIn = await tryLogin(await staffCode(env, publicProfile));
  assert.equal(loggedIn.status, 200);
  const cookie = loggedIn.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const auth = { Cookie: cookie.split(';')[0] };
  const loginRequest = (path, body) => request(path, body, auth);
  assert.equal((await currentStaff(loginRequest('/api/config'), env)).name, publicProfile.name);
  assert.equal(await currentStaff(request('/api/config', null, { Cookie: STAFF_COOKIE + '=e30.' + '-'.repeat(43) }), env), null);
  assert.equal((await answer({ request: request('/api/dictation', sample), env })).status, 401);
  assert.equal((await answer({ request: loginRequest('/api/dictation', { ...sample, manager: 'Подставное имя', team: 'warm' }), env })).status, 200);
  const recorded = sql.prepare('SELECT manager, team FROM answers').get();
  assert.equal(recorded.manager, publicProfile.name);
  assert.equal(recorded.team, publicProfile.team);
  assert.equal((await analytics({ request: loginRequest('/api/analytics'), env })).status, 403);
  const leader = staffProfile(env, 'Тестовый Руководитель', '', 'leader');
  const leaderLogin = await profile({ request: request('/api/profile', { code: await staffCode(env, leader) }), env });
  const access = await analytics({ request: request('/api/analytics', null, { Cookie: leaderLogin.headers.get('set-cookie').split(';')[0] }), env });
  assert.equal(access.status, 200);
  assert.equal((await access.json()).calls, 0);
});

test('all recruiter scenarios have a discovery gate in both dialogue and Gemini prompts', () => {
  const recruiters = CATALOG.filter(({ id, type }) => id !== 'random' && type !== 'routing');
  assert.equal(recruiters.length, 14);
  for (const { id } of CATALOG) assert.equal(scenarioExists(id), true);
  for (const { id } of recruiters) for (const level of ['easy', 'medium', 'hard']) for (const mode of ['voice', 'text']) {
    const prompt = buildClientPrompt({ id, level, mode, gender: 'female' });
    assert.match(prompt, /Пока потребность не выяснена, не обсуждай тариф/);
    assert.match(prompt, /Для перехода к презентации менеджер должен выяснить: .+/);
    assert.ok(!prompt.includes('undefined'), id);
    assert.doesNotMatch(prompt, /superjob/i);
  }
  assert.match(buildClientPrompt({ id: 'find-recruiter', mode: 'voice' }), /Покупку, презентацию и обсуждение бюджета отклоняй/);
  for (let i = 0; i < 1000; i++) assert.notEqual(resolveScenario('random', 'medium', () => i / 1000).id, 'find-recruiter');
});

test('a sales evaluation cannot grant closing points when the discovery criterion failed', async () => {
  const { env, sql } = testDb();
  env.AI = { run: async () => ({ response: JSON.stringify({
    criteria: { accept: { score: 1 }, handle: { score: 0 }, alternative: { score: 1 }, nextStep: { score: 1 } },
    mainError: 'нет',
  }) }) };
  const body = { ...sample, mode: 'voice', manager: 'Учебный тест', transcript: [
    { role: 'manager', text: 'Добрый день, звоню по поводу размещений. Купите сразу пакет на месяц, я отправлю предложение сегодня вечером и завтра наберу.' },
  ] };
  const result = await evaluate({ request: request('/api/evaluate', body, await signIn(env)), env });
  assert.equal(result.status, 200);
  const data = await result.json();
  assert.equal(data.score, 1);
  assert.equal(data.mainError, 'не выявил потребность');
  assert.equal(sql.prepare('SELECT score FROM sessions').get().score, 1);
});

test('detailed reviews ground timecodes in the transcript and reject a one-sided follow-up', async () => {
  const { env, sql } = testDb();
  const transcript = [
    { role: 'manager', text: 'Добрый день, я Алексей. Звоню по текущему размещению. Кого сейчас нужно найти и что мешает?', t: 1 },
    { role: 'client', text: 'Двух водителей до пятницы, откликов почти нет.', t: 12 },
    { role: 'manager', text: 'Предлагаю проверить продвижение вакансии водителя. Я вышлю письмо завтра.', t: 20 },
  ];
  env.AI = { run: async (_model, { messages }) => {
    assert.match(messages[1].content, /"turn":2,"time":"00:12","speaker":"Клиент"/);
    assert.match(messages[1].content, /Подробный разбор по этапам/i);
    return { response: JSON.stringify({
      criteria: { accept: { score: 1, quote: transcript[0].text }, handle: { score: 1, quote: 'Выдуманная цитата' },
        alternative: { score: 1 }, nextStep: { score: 1 } },
      clientOutcome: 'КП на почту', mainError: 'нет', howTo: '«Могу дать скидку 20 % при продлении»',
      phases: [
        { key: 'nextStep', status: 'met', turns: [3, 99], comment: 'Письмо согласовано' },
        { key: 'discovery', status: 'met', turns: [1, 2], comment: 'Клиент назвал вакансию и срок.' },
        { key: 'objection', status: 'not_applicable', turns: [] },
        { key: 'extra', status: 'met', turns: [2] },
      ],
    }) };
  } };
  const result = await evaluate({ request: request('/api/evaluate', { ...sample, mode: 'voice', transcript }, await signIn(env)), env });
  assert.equal(result.status, 200);
  const data = await result.json();
  assert.equal(data.score, 3);
  assert.equal(data.criteria.accept.quote, transcript[0].text);
  assert.equal(data.criteria.handle.quote, '');
  assert.equal(data.criteria.nextStep.score, 0);
  assert.equal(data.clientOutcome, 'без итога');
  assert.doesNotMatch(data.howTo, /20|скидк/);
  assert.match(data.howTo, /уточню условия/i);
  assert.deepEqual(data.phases.map(({ key, status }) => [key, status]), [
    ['discovery', 'met'], ['objection', 'not_applicable'], ['nextStep', 'insufficient'],
  ]);
  assert.deepEqual(data.phases[0].evidence[1], transcript[1]);
  assert.equal(sql.prepare('SELECT score FROM sessions').get().score, 3);
});

test('a service issue resolved during the call can earn full credit without another contact', async () => {
  const { env } = testDb();
  const transcript = [
    { role: 'manager', text: 'Позвонил по доступу. Для какой задачи вам сейчас нужен кабинет? Проверьте новую ссылку для входа.' },
    { role: 'client', text: 'Нужно открыть подбор кандидатов. Новая ссылка работает, проблема решена.' },
  ];
  env.AI = { run: async (_model, { messages }) => {
    assert.match(messages[1].content, /Уточнение причины обращения/);
    assert.doesNotMatch(messages[1].content, /Презентация решения/);
    return { response: JSON.stringify({
      criteria: Object.fromEntries(['accept', 'handle', 'alternative', 'nextStep'].map((key) => [key, { score: key !== 'nextStep' ? 1 : 0 }])),
      mainError: 'нет', clientOutcome: 'вопрос решён',
      phases: [
        { key: 'decision', status: 'met', turns: [2] },
        { key: 'nextStep', status: 'insufficient', turns: [] },
      ],
    }) };
  } };
  const result = await evaluate({ request: request('/api/evaluate', { scenario: 'access', mode: 'text', transcript }, await signIn(env)), env });
  const data = await result.json();
  assert.equal(data.score, 4);
  assert.equal(data.phases[1].status, 'not_applicable');
});

test('a cited transfer confirmation uses the preceding request as context', async () => {
  const { env } = testDb();
  const transcript = [
    { role: 'manager', text: 'Добрый день, я из сервиса вакансий. Соедините меня с тем, кто ведёт подбор персонала.' },
    { role: 'client', text: 'Да, переключаю вас в отдел подбора.' },
  ];
  env.AI = { run: async () => ({ response: JSON.stringify({
    criteria: { nextStep: { score: 1 } }, phases: [{ key: 'nextStep', status: 'met', turns: [2] }],
  }) }) };
  const result = await evaluate({ request: request('/api/evaluate', { scenario: 'find-recruiter', mode: 'text', transcript }, await signIn(env)), env });
  const data = await result.json();
  assert.equal(data.criteria.nextStep.score, 1);
  assert.equal(data.clientOutcome, 'связь с рекрутером согласована');
  assert.deepEqual(data.phases[0].evidence.map(({ role }) => role), ['manager', 'client']);
});

test('reward totals count distinct scenarios, retain past weeks, and use Moscow time', () => {
  assert.equal(rewardWeek('2026-11-29T20:59:59Z'), '2026-11-23');
  assert.equal(rewardWeek('2026-11-29T21:00:00Z'), '2026-11-30');
  const scenarios = ['hh', 'hh', 'renewal', 'multicity', 'price', 'hh'];
  const scores = [1, 3, 4, 4, 4, 2];
  const rows = scenarios.map((scenario, index) => ({
    scenario, level: 'medium', created_at: '2026-11-30T09:0' + index + ':00Z', score: scores[index], discovery: index > 0,
  }));
  const result = tallyRewards(rows, '2026-12-01T00:00:00Z');
  assert.equal(result.earned, 65);
  assert.deepEqual(result.weekly, { calls: 3, high: 3, discovery: 2, improvement: true, points: 65 });
  const following = tallyRewards(rows, '2026-12-07T00:00:00Z');
  assert.equal(following.earned, 65);
  assert.equal(following.weekly.points, 0);
});

test('point accrual requires a server-confirmed training, keeps the first score, and scopes the owner', async () => {
  const { env, sql } = testDb();
  const a = await signIn(env);
  const b = await signIn(env, 'Второй Сотрудник');
  let grade = 4;
  env.AI = { run: async (_model, { messages }) => ({ response: /Тренер|тренер/.test(messages[0].content)
    ? JSON.stringify({ criteria: Object.fromEntries(['accept', 'handle', 'alternative', 'nextStep']
      .map((key) => [key, { score: grade ? 1 : 0 }])) })
    : 'Добрый день, слушаю.' }) };
  const body = { ...sample, mode: 'text', level: 'medium', durationSec: 25, transcript: [
    { role: 'client', text: 'Слушаю вас.' },
    { role: 'manager', text: 'Здравствуйте, я Алексей, звоню по действующему размещению. Кого ищете сейчас и какая проблема с откликами?' },
    { role: 'client', text: 'Ищем водителя, мало кандидатов с нужной категорией.' },
    { role: 'manager', text: 'Могу предложить точечный пилот и сверить подходящие отклики в пятницу.' },
  ] };
  const another = { ...body, sid: 'rc1-without-start' };
  assert.equal((await evaluate({ request: request('/api/evaluate', another, a), env })).status, 200);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM reward_results').get().n, 0);
  const start = { sid: body.sid, scenario: body.scenario, level: body.level, messages: [] };
  assert.equal((await chat({ request: request('/api/chat', start, a), env })).status, 200);
  sql.prepare('UPDATE reward_starts SET started_at = ? WHERE id = ?').run(new Date(Date.now() - 30_000).toISOString(), body.sid);
  const exchange = { ...start, messages: body.transcript.slice(0, 2) };
  assert.equal((await chat({ request: request('/api/chat', exchange, a), env })).status, 200);
  assert.equal((await evaluate({ request: request('/api/evaluate', body, a), env })).status, 200);
  grade = 0;
  assert.equal((await evaluate({ request: request('/api/evaluate', body, a), env })).status, 200);
  assert.equal(sql.prepare('SELECT score FROM reward_results').get().score, 4);
  assert.equal((await (await rewards({ request: request('/api/rewards', null, a), env })).json()).balance, 15);
  assert.equal((await (await rewards({ request: request('/api/rewards', null, b), env })).json()).balance, 0);
});

test('reward requests are atomic, idempotent and writable only by a leader in scope', async () => {
  const { env, sql } = testDb();
  const config = JSON.parse(env.STAFF_CONFIG);
  config.leaders.push({ name: 'Другой Руководитель', teams: ['smb2'] });
  env.STAFF_CONFIG = JSON.stringify(config);
  const auth = await signIn(env);
  const leaderCookie = async (name) => ({
    Cookie: STAFF_COOKIE + '=' + await createStaffSession(env, staffProfile(env, name, '', 'leader')),
  });
  const leader = await leaderCookie('Тестовый Руководитель');
  const outsider = await leaderCookie('Другой Руководитель');
  await db(env);
  const seed = sql.prepare('INSERT INTO reward_results VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const [i, scenario] of ['hh', 'hh', 'renewal', 'multicity'].entries()) {
    seed.run('seed-' + i, 'Тестовый Сотрудник', 'smb1', scenario, 'medium', `2026-11-09T09:0${i}:00Z`, i ? 4 : 1, i ? 1 : 0);
  }
  const future = new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10);
  const later = new Date(Date.now() + 6 * 86400_000).toISOString().slice(0, 10);
  const submit = (body) => rewards({ request: request('/api/rewards', body, auth), env });
  const review = (body, cookie) => rewardAdmin({ request: request('/api/rewards-admin', body, cookie), env });
  const create = { id: crypto.randomUUID(), reward: 'leave-early', day: future };
  const contenders = [create, { ...create, id: crypto.randomUUID(), day: later }];
  const responses = await Promise.all(contenders.map(submit));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const accepted = contenders[responses.findIndex(({ status }) => status === 200)];
  const pending = await (await submit(accepted)).json();
  assert.equal(pending.requests.length, 1);
  assert.equal(pending.reserved, 60);
  assert.equal(pending.balance, 5);
  const choice = { id: accepted.id, action: 'approve' };
  assert.equal((await review(choice, auth)).status, 403);
  assert.equal((await review(choice, outsider)).status, 409);
  assert.equal((await (await review(null, outsider)).json()).requests.length, 0);
  assert.equal((await review({ ...choice, action: 'reject' }, leader)).status, 200);
  assert.equal((await (await submit(accepted)).json()).balance, 65);
  const newRequest = { ...create, id: crypto.randomUUID(), reward: 'arrive-late' };
  assert.equal((await submit(newRequest)).status, 200);
  assert.equal((await review({ id: newRequest.id, action: 'approve' }, leader)).status, 200);
  assert.equal((await review({ id: newRequest.id, action: 'approve' }, leader)).status, 409);
  const final = await (await submit(newRequest)).json();
  assert.equal(final.balance, 5);
  assert.equal(final.reserved, 0);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM reward_requests').get().n, 2);
});
