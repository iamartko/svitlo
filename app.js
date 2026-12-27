'use strict';

/*
 * Світло — графік відключень для однієї адреси у Києві.
 *
 * Дані графіка: публічне дзеркало сайту ДТЕК (MIT) — uapowerguardkit/outage-data-ua.
 * Довідник «адреса → черга»: data/addresses.json, зібраний скриптом tools/crawl-addresses.js.
 */

const SCHEDULE_URL = 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/kyiv.json';
const ADDRESSES_URL = 'data/addresses.json';
const TZ = 'Europe/Kyiv';
const LS_SELECTION = 'svitlo.selection';
const LS_SCHEDULE = 'svitlo.schedule';
const REFETCH_MS = 10 * 60 * 1000;
const TICK_MS = 60 * 1000;

// Статус DTEK для години → два півгодинні слоти.
const HOUR_TO_SLOTS = {
  yes: ['on', 'on'],
  no: ['off', 'off'],
  first: ['off', 'on'],
  second: ['on', 'off'],
  maybe: ['maybe', 'maybe'],
  mfirst: ['maybe', 'on'],
  msecond: ['on', 'maybe'],
};

const STATE_TEXT = {
  on: { icon: '💡', title: 'Світло є' },
  off: { icon: '🕯️', title: 'Світла немає' },
  maybe: { icon: '⚠️', title: 'Можливе відключення' },
  none: { icon: '❔', title: 'Немає даних' },
};

const app = document.getElementById('app');
let schedule = null;          // розпарсений kyiv.json
let selection = null;         // { groups: ['GPV2.1'], street?, house? }
let activeGroup = null;
let tickTimer = null;

/* ---------- utils ---------- */

function $(sel, root = document) { return root.querySelector(sel); }

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function groupLabel(code) {
  return 'Черга ' + String(code).replace(/^GPV/, '');
}

function normalizeGroup(raw) {
  const s = String(raw).trim().toUpperCase().replace(/^GPV/, '');
  return /^\d+\.\d+$/.test(s) ? 'GPV' + s : null;
}

function compareGroups(a, b) {
  const [a1, a2] = a.replace('GPV', '').split('.').map(Number);
  const [b1, b2] = b.replace('GPV', '').split('.').map(Number);
  return a1 - b1 || a2 - b2;
}

const partsFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
});
const WEEKDAY = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function kyivParts(date) {
  const p = Object.fromEntries(partsFmt.formatToParts(date).map(x => [x.type, x.value]));
  return {
    ymd: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    minute: Number(p.minute),
    weekday: WEEKDAY[p.weekday],
  };
}

function addDaysYmd(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function formatDayTitle(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Intl.DateTimeFormat('uk-UA', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' })
    .format(new Date(Date.UTC(y, m - 1, d)));
}

function slotTime(index) {
  const minutes = index * 30;
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
}

function loadJson(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

/* ---------- schedule data ---------- */

async function fetchSchedule() {
  try {
    const res = await fetch(SCHEDULE_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    const data = JSON.parse(text);
    if (!data.fact && !data.preset) throw new Error('unexpected format');
    try { localStorage.setItem(LS_SCHEDULE, text); } catch { /* quota — не критично */ }
    schedule = data;
    schedule._offline = false;
  } catch (err) {
    const cached = loadJson(LS_SCHEDULE);
    if (cached) {
      schedule = cached;
      schedule._offline = true;
    } else if (!schedule) {
      throw err;
    }
  }
}

/** Повертає { kind: 'fact'|'plan'|'none', slots: string[48] } для дати ymd і черги. */
function daySchedule(ymd, weekday, group) {
  const factData = schedule?.fact?.data || {};
  for (const [ts, groups] of Object.entries(factData)) {
    if (kyivParts(new Date(Number(ts) * 1000)).ymd === ymd && groups[group]) {
      return { kind: 'fact', slots: hoursToSlots(groups[group]) };
    }
  }
  // Тижневий шаблон ДТЕК показує лише «можливі» відключення. Якщо в ньому все «світло є» —
  // це не означає відсутність відключень, а лише те, що фактичний графік ще не опубліковано.
  const plan = schedule?.preset?.data?.[group]?.[String(weekday)];
  if (plan) {
    const slots = hoursToSlots(plan);
    if (slots.some(s => s === 'off' || s === 'maybe')) return { kind: 'plan', slots };
  }
  return { kind: 'none', slots: new Array(48).fill('none') };
}

function hoursToSlots(hours) {
  const slots = [];
  for (let h = 1; h <= 24; h++) {
    slots.push(...(HOUR_TO_SLOTS[hours[String(h)]] || ['none', 'none']));
  }
  return slots;
}

/** Злиття сусідніх однакових слотів у періоди. */
function toPeriods(slots) {
  const periods = [];
  let start = 0;
  for (let i = 1; i <= slots.length; i++) {
    if (i === slots.length || slots[i] !== slots[start]) {
      periods.push({ state: slots[start], from: start, to: i });
      start = i;
    }
  }
  return periods;
}

/* ---------- setup screen ---------- */

let addresses = null;

async function showSetup() {
  stopTick();
  app.replaceChildren(document.getElementById('tpl-setup').content.cloneNode(true));

  const streetInput = $('#street');
  const list = $('#street-list');
  const houseSelect = $('#house');
  const result = $('#setup-result');
  const saveBtn = $('#save');
  let chosen = null; // { street, house, groups }

  fillManualGroups();

  try {
    if (!addresses) {
      const res = await fetch(ADDRESSES_URL);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      addresses = await res.json();
      addresses._names = Object.keys(addresses.streets);
      addresses._norm = addresses._names.map(normalizeText);
    }
    $('#data-date').textContent = 'Довідник адрес від ' + addresses.updated + ' (' + addresses._names.length + ' вулиць).';
  } catch {
    streetInput.disabled = true;
    streetInput.placeholder = 'Довідник адрес недоступний';
    $('#data-date').textContent = 'Не вдалося завантажити довідник адрес. Оберіть чергу вручну нижче.';
    $('.manual').open = true;
    return;
  }

  let activeIndex = -1;

  function renderSuggestions() {
    const q = normalizeText(streetInput.value);
    list.replaceChildren();
    activeIndex = -1;
    if (q.length < 2) { list.hidden = true; return; }
    const tokens = q.split(' ').filter(Boolean);
    const found = [];
    addresses._norm.forEach((norm, i) => {
      if (tokens.every(t => norm.includes(t))) found.push(i);
    });
    // Спочатку ті, де назва (без «вул.») починається із запиту.
    const core = n => n.replace(/^\S+\s/, '');
    found.sort((a, b) => {
      const sa = core(addresses._norm[a]).startsWith(tokens[0]) ? 0 : 1;
      const sb = core(addresses._norm[b]).startsWith(tokens[0]) ? 0 : 1;
      return sa - sb || addresses._names[a].localeCompare(addresses._names[b], 'uk');
    });
    for (const i of found.slice(0, 40)) {
      const li = el('li', { role: 'option' }, addresses._names[i]);
      li.addEventListener('mousedown', e => { e.preventDefault(); pickStreet(addresses._names[i]); });
      list.append(li);
    }
    if (!found.length) list.append(el('li', { class: 'empty' }, 'Нічого не знайдено. Спробуйте іншу частину назви.'));
    list.hidden = false;
  }

  function pickStreet(name) {
    streetInput.value = name;
    list.hidden = true;
    const houses = Object.keys(addresses.streets[name] || {})
      .sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }));
    houseSelect.replaceChildren(el('option', { value: '' }, houses.length ? 'Оберіть номер будинку' : 'Немає будинків'));
    for (const h of houses) houseSelect.append(el('option', { value: h }, h));
    houseSelect.disabled = !houses.length;
    chosen = null;
    result.hidden = true;
    saveBtn.disabled = true;
    if (houses.length) houseSelect.focus();
  }

  streetInput.addEventListener('input', renderSuggestions);
  streetInput.addEventListener('focus', renderSuggestions);
  streetInput.addEventListener('blur', () => setTimeout(() => { list.hidden = true; }, 150));
  streetInput.addEventListener('keydown', e => {
    const items = [...list.querySelectorAll('li[role="option"]')];
    if (!items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      activeIndex = (activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach((li, i) => li.setAttribute('aria-selected', String(i === activeIndex)));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pickStreet(items[Math.max(activeIndex, 0)].textContent);
    }
  });

  houseSelect.addEventListener('change', () => {
    const street = streetInput.value;
    const house = houseSelect.value;
    if (!house) { saveBtn.disabled = true; result.hidden = true; return; }
    const raw = addresses.streets[street]?.[house];
    const idx = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]);
    const groups = idx.map(i => addresses.groups[i]).filter(Boolean);
    result.hidden = false;
    if (groups.length) {
      result.textContent = 'Ваша черга: ' + groups.map(g => g.replace('GPV', '')).join(', ');
      chosen = { street, house, groups };
      saveBtn.disabled = false;
    } else {
      result.textContent = 'Для цієї адреси черга не вказана. Оберіть її вручну нижче.';
      chosen = null;
      saveBtn.disabled = true;
      $('.manual').open = true;
    }
  });

  saveBtn.addEventListener('click', () => {
    if (!chosen) return;
    saveSelection(chosen);
  });
}

function normalizeText(s) {
  return String(s).toLowerCase().replace(/[’ʼ`´]/g, "'").replace(/[.,()]/g, ' ').replace(/\s+/g, ' ').trim();
}

function fillManualGroups() {
  const select = $('#manual-group');
  const fromSchedule = Object.keys(schedule?.preset?.sch_names || schedule?.preset?.data || {});
  const fromAddresses = addresses?.groups || [];
  const groups = [...new Set([...fromSchedule, ...fromAddresses])].filter(g => /^GPV\d+\.\d+$/.test(g)).sort(compareGroups);
  select.replaceChildren(...groups.map(g => el('option', { value: g }, groupLabel(g))));
  $('#save-manual').addEventListener('click', () => {
    if (select.value) saveSelection({ groups: [select.value] });
  });
}

function saveSelection(sel) {
  selection = sel;
  localStorage.setItem(LS_SELECTION, JSON.stringify(sel));
  activeGroup = sel.groups[0];
  // Прибрати ?g= з адреси, щоб збережений вибір мав пріоритет.
  if (location.search) history.replaceState(null, '', location.pathname);
  showMain();
}

/* ---------- main screen ---------- */

function showMain() {
  app.replaceChildren(document.getElementById('tpl-main').content.cloneNode(true));
  $('#change').addEventListener('click', () => {
    localStorage.removeItem(LS_SELECTION);
    if (location.search) history.replaceState(null, '', location.pathname);
    selection = null;
    showSetup();
  });
  $('#share').addEventListener('click', share);
  renderMain();
  startTick();
}

function renderMain() {
  if (!$('#now')) return;
  const group = activeGroup;
  $('#group-name').textContent = selection.groups.length > 1
    ? 'Черги ' + selection.groups.map(g => g.replace('GPV', '')).join(', ')
    : groupLabel(group);
  $('#address').textContent = selection.street ? `${selection.street}, ${selection.house}` : '';

  const tabs = $('#group-tabs');
  if (selection.groups.length > 1) {
    tabs.hidden = false;
    tabs.replaceChildren(...selection.groups.map(g => {
      const b = el('button', { class: 'btn', 'aria-pressed': String(g === group) }, groupLabel(g));
      b.addEventListener('click', () => { activeGroup = g; renderMain(); });
      return b;
    }));
  }

  const now = kyivParts(new Date());
  const tomorrowYmd = addDaysYmd(now.ymd, 1);
  const tomorrowWeekday = now.weekday % 7 + 1;
  const today = daySchedule(now.ymd, now.weekday, group);
  const tomorrow = daySchedule(tomorrowYmd, tomorrowWeekday, group);
  const nowMinutes = now.hour * 60 + now.minute;

  renderNow(today, tomorrow, Math.floor(nowMinutes / 30));

  $('#today-title').replaceChildren('Сьогодні, ' + formatDayTitle(now.ymd), kindBadge(today.kind));
  renderTimeline($('#today'), today, nowMinutes);
  renderPeriods($('#today-list'), today);

  $('#tomorrow-title').replaceChildren('Завтра, ' + formatDayTitle(tomorrowYmd), kindBadge(tomorrow.kind));
  renderTimeline($('#tomorrow'), tomorrow, null);
  renderPeriods($('#tomorrow-list'), tomorrow);

  const attention = schedule?.attention?.text;
  const att = $('#attention');
  att.hidden = !attention;
  att.textContent = attention || '';

  const parts = [];
  if (schedule?.fact?.update) parts.push('Графік ДТЕК оновлено: ' + schedule.fact.update + '.');
  if (schedule?._offline) parts.push('Немає зв’язку — показано збережені дані.');
  $('#updated').textContent = parts.join(' ');
}

function kindBadge(kind) {
  if (kind === 'fact') return '';
  return el('span', { class: 'badge' }, kind === 'plan' ? 'плановий графік' : 'ще не опубліковано');
}

function renderNow(today, tomorrow, slot) {
  const box = $('#now');
  const all = [...today.slots, ...tomorrow.slots];
  const state = all[slot];
  let end = slot;
  while (end < all.length && all[end] === state) end++;
  const nextState = all[end];
  let nextEnd = end;
  while (nextEnd < all.length && all[nextEnd] === nextState) nextEnd++;

  const at = i => (i >= 48 ? 'завтра о ' + slotTime(i - 48) : slotTime(i));
  const t = STATE_TEXT[state] || STATE_TEXT.none;
  box.className = 'card now ' + (state || 'unknown');
  box.replaceChildren(el('div', { class: 'icon' }, t.icon), el('div', { class: 'state' }, t.title));

  if (state === 'none') {
    box.append(el('div', { class: 'next' }, 'Графік для цієї черги зараз не опубліковано.'));
    return;
  }
  let until;
  if (end >= all.length) until = state === 'on' ? 'Відключень не заплановано' : '';
  else if (nextState === 'none') until = state === 'off' ? 'До кінця доби (графік на завтра ще не опубліковано)' : 'до кінця доби';
  else if (state === 'off') until = 'Увімкнуть орієнтовно ' + (end >= 48 ? at(end) : 'о ' + at(end));
  else until = 'до ' + at(end);
  if (until) box.append(el('div', { class: 'until' }, until));

  if (end < all.length && nextState && nextState !== 'none') {
    const label = { on: 'Далі світло', off: 'Далі відключення', maybe: 'Далі можливе відключення' }[nextState];
    const to = nextEnd >= all.length ? '' : '–' + (nextEnd >= 48 ? slotTime(nextEnd - 48) : slotTime(nextEnd));
    if (state !== 'off') box.append(el('div', { class: 'next' }, `${label}: ${at(end)}${to}`));
  }
  if (today.kind === 'plan') box.append(el('div', { class: 'next' }, 'За плановим графіком — фактичний ще не опубліковано.'));
}

function renderTimeline(container, day, nowMinutes) {
  const cells = day.slots.map((s, i) => el('div', { class: 's ' + s, title: `${slotTime(i)}–${slotTime(i + 1)}` }));
  container.replaceChildren(...cells);
  if (nowMinutes !== null) {
    const line = el('div', { class: 'nowline' });
    line.style.left = `calc(${(nowMinutes / 1440) * 100}% - 1px)`;
    container.append(line);
  }
  const scale = el('div', { class: 'timeline-scale' });
  for (const h of ['00', '06', '12', '18', '24']) scale.append(el('span', {}, h));
  container.nextElementSibling?.classList.contains('timeline-scale')
    ? container.nextElementSibling.replaceWith(scale)
    : container.after(scale);
}

function renderPeriods(list, day) {
  list.replaceChildren();
  if (day.kind === 'none') {
    list.append(el('li', { class: 'empty' }, 'Графік ще не опубліковано.'));
    return;
  }
  const periods = toPeriods(day.slots).filter(p => p.state === 'off' || p.state === 'maybe');
  if (!periods.length) {
    list.append(el('li', { class: 'empty' }, 'Відключень не заплановано 🎉'));
    return;
  }
  for (const p of periods) {
    const li = el('li', { class: p.state });
    li.append(
      el('span', { class: 't' }, `${slotTime(p.from)} – ${slotTime(p.to)}`),
      el('span', { class: 'label' }, p.state === 'off' ? 'світла немає' : 'можливе відключення'),
    );
    list.append(li);
  }
}

async function share() {
  const url = location.origin + location.pathname + '?g=' + selection.groups.map(g => g.replace('GPV', '')).join(',');
  const btn = $('#share');
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Графік відключень', text: selection.groups.map(groupLabel).join(', '), url });
      return;
    }
    await navigator.clipboard.writeText(url);
    btn.textContent = 'Посилання скопійовано';
  } catch {
    btn.textContent = url;
  }
}

/* ---------- lifecycle ---------- */

let lastFetch = 0;

function startTick() {
  stopTick();
  tickTimer = setInterval(async () => {
    if (Date.now() - lastFetch > REFETCH_MS) await refresh();
    renderMain();
  }, TICK_MS);
}

function stopTick() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
}

async function refresh() {
  lastFetch = Date.now();
  try { await fetchSchedule(); } catch { /* лишаємо попередні дані */ }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && selection && Date.now() - lastFetch > 60 * 1000) {
    await refresh();
    renderMain();
  }
});

async function init() {
  const fromUrl = new URLSearchParams(location.search).get('g');
  const urlGroups = (fromUrl || '').split(',').map(normalizeGroup).filter(Boolean);
  if (urlGroups.length) selection = { groups: urlGroups };
  else selection = loadJson(LS_SELECTION);

  try {
    lastFetch = Date.now();
    await fetchSchedule();
  } catch {
    app.replaceChildren(el('p', { class: 'loading' }, 'Не вдалося завантажити графік. Перевірте інтернет і оновіть сторінку.'));
    return;
  }

  if (selection?.groups?.length) {
    activeGroup = selection.groups[0];
    showMain();
  } else {
    showSetup();
  }

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init();
