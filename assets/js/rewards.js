import { api } from './api.js';
import { REWARDS, RULES } from './reward-rules.js';
import { store } from './store.js';
import { $, $$, esc, toast } from './ui.js';

const STATUS = {
  pending: 'На согласовании', approved: 'Согласована', rejected: 'Отклонена', cancelled: 'Отменена', expired: 'Дата прошла',
};
const number = (n) => Number(n).toLocaleString('ru-RU');
const date = (str) => str.split('-').reverse().join('.');

function targetReward(data) {
  return data.catalog.find(({ id }) => id === store.rewardGoal())
    || data.catalog.find(({ points }) => points > data.balance) || data.catalog[0];
}

function goalHtml(data, onHome = false) {
  const goal = targetReward(data);
  const percent = Math.min(100, Math.floor(data.balance * 100 / goal.points));
  const left = Math.max(0, goal.points - data.balance);
  return `<div class="reward-goal"><div><h2>${onHome ? 'Баллы и награды' : esc(goal.title)}</h2>
    ${onHome ? `<p>Ваша цель · ${esc(goal.title)}</p>` : ''}
    <p>${left ? `До награды осталось ${number(left)} баллов` : 'Баллов хватает на эту награду'}</p>
    <progress max="100" value="${percent}" aria-label="Прогресс к выбранной награде"></progress>
    <p class="hint">Задание недели · ${data.weekly.discovery} из ${data.rules.goal} сценариев</p></div>
    <a class="btn btn-outline" href="${onHome ? '#/rewards' : '#/'}">${onHome ? 'Баллы и награды' : 'К тренажёрам'}</a></div>`;
}

export function rewardIntro() {
  return `<div class="reward-goal"><div><h2>Баллы и награды</h2>
    <p>Тренируйтесь, копите баллы и выбирайте награду. За первый зачётный сценарий недели — +${RULES.call} баллов.</p></div>
    <a class="btn btn-primary" href="#/rewards">Правила и награды</a></div>`;
}

let pendingHome;
export async function showRewardGoal(element) {
  if (!element) return;
  const owner = store.profileKey();
  if (pendingHome?.owner !== owner) {
    const task = api.rewards();
    pendingHome = { owner, task };
  }
  const { task } = pendingHome;
  try {
    const data = await task;
    if (element.isConnected && owner === store.profileKey()) {
      element.innerHTML = goalHtml(data, true);
    }
  } catch {} finally {
    if (pendingHome?.task === task) pendingHome = null;
  }
}

export async function rewardsPage(login, canLogin) {
  const app = $('#app');
  const profile = store.profileKey();
  const role = store.profile().role;
  const current = () => location.hash === '#/rewards' && store.profileKey() === profile;
  window.scrollTo(0, 0);

  if (canLogin && role === 'manager') {
    render(null, '<p role="status">Загружаем ваш баланс и прогресс…</p>');
    try {
      const data = await api.rewards();
      if (current()) render(data);
    } catch (e) {
      if (current()) render(null, `<p role="status">${esc(e.message)}</p>
        <button type="button" id="reloadRewards" class="btn btn-outline">Обновить баланс</button>`);
    }
  } else if (role === 'leader') {
    render(null, '<p>Заявки сотрудников доступны в разделе «Аналитика».</p><a class="btn btn-primary" href="#/analytics">К заявкам</a>');
  } else {
    render(null, canLogin ? '<p>Войдите с личным кодом, чтобы увидеть баланс и запросить награду.</p><button type="button" id="rewardLogin" class="btn btn-primary">Войти по личному коду</button>' : '');
  }

  function render(data, notice = '') {
    const { balance, reserved, weekly, today, requests } = data || {};
    const catalog = data?.catalog || REWARDS;
    const rules = data?.rules || RULES;
    const goal = data && targetReward(data);
    const available = data && catalog.some(({ points }) => points <= balance);
    app.innerHTML = `
      <div class="section-head"><div><h1>Баллы и награды</h1>
        <p class="muted">Получайте баллы за тренировки и обменивайте их на награды.</p></div></div>
      ${notice ? `<section class="reward-goal">${notice}</section>` : ''}
      ${data ? `<div class="stats">
        <div class="kpi"><b class="ext">${number(balance)}</b><span>доступно баллов</span></div>
        <div class="kpi"><b class="ext">${number(weekly.points)}</b><span>заработано за неделю</span></div>
        <div class="kpi"><b class="ext">${number(reserved)}</b><span>в заявках на согласовании</span></div>
      </div>
      <section class="section">${goalHtml(data)}</section>` : ''}
      <section class="section box reward-rules">
        <h2>Как заработать баллы</h2>
        <ul class="lineup">
          <li><b>+${rules.call}</b><span>За каждый из первых трёх разных сценариев с разбором за неделю.</span></li>
          <li><b>+${rules.quality}</b><span>За оценку от ${rules.highScore} из 4 в каждом из этих трёх сценариев.</span></li>
          <li><b>+${rules.challenge}</b><span>За задание недели: выясните задачу и ограничение рекрутера в двух разных сценариях продаж.</span></li>
          <li><b>+${rules.improvement}</b><span>Раз в неделю за новый личный рекорд от ${rules.highScore} из 4 в том же сценарии и на той же сложности.</span></li>
        </ul>
        <p>Засчитываются голос и «Диалог» с разбором. Нужно минимум 15 секунд после соединения и по две реплики с каждой стороны.</p>
        <p>Неделя начинается в понедельник по Москве. Накопленные баллы переносятся.</p>
      </section>
      ${data ? `<section class="section box">
        <h2>Прогресс за неделю</h2>
        <ul class="lineup">
          <li><span>Разные сценарии с разбором</span><b>${weekly.calls} из ${rules.distinct}</b></li>
          <li><span>Из них с оценкой от ${rules.highScore} из 4</span><b>${weekly.high} из ${rules.distinct}</b></li>
          <li><span>Задание недели · выявление потребностей</span><b>${weekly.discovery} из ${rules.goal}</b></li>
          <li><span>Личный рекорд</span><b>${weekly.improvement ? 'Обновлён' : 'Пока без улучшения'}</b></li>
        </ul>
      </section>` : ''}
      <section class="section">
        <div class="section-head"><h2>Каталог наград</h2></div>
        <div class="grid">${catalog.map((reward) => `<div class="box reward-card">
          <span class="tag tag-mint">${number(reward.points)} баллов</span>
          <h3>${esc(reward.title)}</h3><p>${esc(reward.details)}</p>
          ${goal ? `<button type="button" class="btn btn-outline btn-sm" data-reward-goal="${esc(reward.id)}" ${reward.id === goal.id ? 'disabled' : ''}>${reward.id === goal.id ? 'Ваша цель' : 'Сделать целью'}</button>` : ''}
        </div>`).join('')}</div>
      </section>
      <section class="section box reward-rules">
        <h2>Как получить награду</h2>
        <p>Когда хватит баллов, выберите награду и дату. Руководитель увидит заявку в «Аналитике».</p>
        <p>Баллы резервируются до решения и списываются после согласования. При отклонении, отмене или истечении даты баллы снова доступны.</p>
        ${available ? `<form id="rewardRequest" class="reward-form">
          <label>Награда<select name="reward" required>${catalog.filter(({ points }) => points <= balance)
            .map(({ id, title }) => `<option value="${esc(id)}" ${id === goal.id ? 'selected' : ''}>${esc(title)}</option>`).join('')}</select></label>
          <label>Дата<input type="date" name="day" min="${esc(today)}" required></label>
          <button type="submit" class="btn btn-primary">Отправить заявку</button>
        </form>` : ''}
      </section>
      ${data ? `<section class="section box">
        <h2>Мои заявки</h2>
        ${requests.length ? `<ul class="reward-list">${requests.map((r) => `<li><div><b>${esc(r.reward_title)}</b>
          <p>${esc(date(r.day))} · ${number(r.points)} баллов · ${esc(STATUS[r.status])}</p></div>
          ${r.status === 'pending' ? `<button type="button" class="btn btn-outline btn-sm" data-cancel-reward="${esc(r.id)}">Отменить заявку</button>` : ''}</li>`).join('')}</ul>`
          : '<p class="muted">Пока заявок нет.</p>'}
      </section>` : ''}`;
    $('#rewardLogin')?.addEventListener('click', login);
    $('#reloadRewards')?.addEventListener('click', () => rewardsPage(login, canLogin));
    $$('[data-reward-goal]').forEach((button) => button.addEventListener('click', () => {
      store.setRewardGoal(button.dataset.rewardGoal);
      render(data);
    }));
    const form = $('#rewardRequest');
    let lastRequest;
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const values = new FormData(form);
      const reward = values.get('reward');
      const day = values.get('day');
      if (lastRequest?.reward !== reward || lastRequest?.day !== day) lastRequest = { id: crypto.randomUUID(), reward, day };
      return update(lastRequest, form.querySelector('[type="submit"]'), 'Заявка отправлена руководителю');
    });
    $$('[data-cancel-reward]').forEach((button) => button.addEventListener('click', () =>
      update({ id: button.dataset.cancelReward, action: 'cancel' }, button, 'Заявка отменена')));
  }

  async function update(body, button, success) {
    button.disabled = true;
    try {
      const data = await api.rewards(body);
      if (current()) { render(data); toast(success); }
    } catch (error) {
      if (current()) toast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }
}
