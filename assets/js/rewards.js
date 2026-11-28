import { api } from './api.js';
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

function goalHtml(data) {
  const goal = targetReward(data);
  const percent = Math.min(100, Math.floor(data.balance * 100 / goal.points));
  const left = Math.max(0, goal.points - data.balance);
  return `<div class="reward-goal"><div><h2>${esc(goal.title)}</h2>
    <p>${left ? `До награды осталось ${number(left)} баллов` : 'Баллов хватает на эту награду'}</p>
    <progress max="100" value="${percent}" aria-label="Прогресс к выбранной награде"></progress>
    <p class="hint">Задание недели · ${data.weekly.discovery} из ${data.rules.goal} сценариев</p></div>
    <a class="btn btn-outline" href="#/rewards">К наградам</a></div>`;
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
      element.innerHTML = goalHtml(data);
      element.hidden = false;
    }
  } catch {} finally {
    if (pendingHome?.task === task) pendingHome = null;
  }
}

export async function rewardsPage() {
  const app = $('#app');
  const profile = store.profileKey();
  const current = () => location.hash === '#/rewards' && store.profileKey() === profile;
  if (store.profile().role !== 'manager') {
    app.innerHTML = '<div class="empty"><h2>Награды для сотрудников</h2><p>Войдите с личным кодом сотрудника.</p></div>';
    return;
  }
  app.innerHTML = '<div class="loader"><h1>Награды</h1><p>Загружаем прогресс…</p></div>';
  window.scrollTo(0, 0);
  try {
    const data = await api.rewards();
    if (current()) render(data);
  } catch (e) {
    if (!current()) return;
    app.innerHTML = `<div class="empty"><h2>Награды временно недоступны</h2><p>${esc(e.message)}</p><button id="reloadRewards" class="btn btn-outline">Попробовать ещё раз</button></div>`;
    $('#reloadRewards')?.addEventListener('click', rewardsPage);
  }

  function render(data) {
    const { balance, reserved, weekly, rules, catalog, today, requests } = data;
    const goal = targetReward(data);
    const available = catalog.some(({ points }) => points <= balance);
    app.innerHTML = `
      <div class="section-head"><h1>Награды</h1></div>
      <div class="stats">
        <div class="kpi"><b class="ext">${number(balance)}</b><span>доступно баллов</span></div>
        <div class="kpi"><b class="ext">${number(weekly.points)}</b><span>заработано за неделю</span></div>
        <div class="kpi"><b class="ext">${number(reserved)}</b><span>в заявках на согласовании</span></div>
      </div>
      <section class="section">${goalHtml(data)}</section>
      <section class="section box">
        <h2>Задание недели</h2>
        <p>Выясните задачу и ограничение рекрутера в двух разных сценариях продаж.</p>
        <p><b>${weekly.discovery} из ${rules.goal}</b> · ${weekly.discovery === rules.goal ? 'Выполнено' : `+${rules.challenge} баллов за выполнение`}</p>
        <details class="tr reward-rules">
          <summary>Как начисляются баллы</summary>
          <ul>
            <li>+${rules.call} за каждый из первых трёх разных сценариев с разбором за неделю.</li>
            <li>+${rules.quality} за результат от ${rules.highScore} из 4 в каждом из этих сценариев.</li>
            <li>+${rules.improvement} за новый личный результат от ${rules.highScore} из 4 в том же сценарии и на той же сложности, раз в неделю.</li>
          </ul>
          <p>Засчитываются новые голосовые и текстовые тренировки с разбором. Для зачёта нужны минимум 15 секунд после соединения и по две реплики с каждой стороны. Неделя начинается в понедельник по Москве.</p>
        </details>
      </section>
      <section class="section">
        <div class="section-head"><h2>Каталог наград</h2></div>
        <div class="grid">${catalog.map((reward) => `<div class="box reward-card">
          <span class="tag tag-mint">${number(reward.points)} баллов</span>
          <h3>${esc(reward.title)}</h3><p>${esc(reward.details)}</p>
          <button class="btn btn-outline btn-sm" data-reward-goal="${esc(reward.id)}" ${reward.id === goal.id ? 'disabled' : ''}>${reward.id === goal.id ? 'Ваша цель' : 'Сделать целью'}</button>
        </div>`).join('')}</div>
      </section>
      ${available ? `<section class="section box"><h2>Запросить награду</h2><p>Баллы резервируются до решения руководителя.</p>
        <form id="rewardRequest" class="reward-form">
          <label>Награда<select name="reward" required>${catalog.filter(({ points }) => points <= balance)
            .map(({ id, title }) => `<option value="${esc(id)}" ${id === goal.id ? 'selected' : ''}>${esc(title)}</option>`).join('')}</select></label>
          <label>Дата<input type="date" name="day" min="${esc(today)}" required></label>
          <button type="submit" class="btn btn-primary">Отправить заявку</button>
        </form></section>` : ''}
      <section class="section box">
        <h2>Мои заявки</h2>
        ${requests.length ? `<ul class="reward-list">${requests.map((r) => `<li><div><b>${esc(r.reward_title)}</b>
          <p>${esc(date(r.day))} · ${number(r.points)} баллов · ${esc(STATUS[r.status])}</p></div>
          ${r.status === 'pending' ? `<button class="btn btn-outline btn-sm" data-cancel-reward="${esc(r.id)}">Отменить заявку</button>` : ''}</li>`).join('')}</ul>`
          : '<p class="muted">Пока заявок нет.</p>'}
      </section>`;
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
