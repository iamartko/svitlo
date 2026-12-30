'use strict';

/*
 * Світло — графік відключень для збережених адрес у Києві (до 5).
 *
 * Дані графіка: публічне дзеркало сайту ДТЕК (MIT) — uapowerguardkit/outage-data-ua.
 * Довідник «адреса → черга»: data/addresses.json, зібраний скриптом tools/crawl-addresses.js.
 */

const SCHEDULE_URL = 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/kyiv.json';
const DIRECTORY_URL = 'data/addresses.json';
const TZ = 'Europe/Kyiv';
const MAX_PLACES = 5;
const APP_VERSION = '1.40.1'; // міняти лише через tools/bump-version.sh x.y.z
const LS_PLACES = 'svitlo.places';
const LS_ACTIVE = 'svitlo.active';
const LS_LEGACY_SELECTION = 'svitlo.selection'; // формат першої версії — одна адреса
const LS_SCHEDULE = 'svitlo.schedule';
const LS_CODE = 'svitlo.accessCode'; // код доступу до сповіщень (видається вручну)
const LS_PUSH_PENDING = 'svitlo.pushPending'; // '1' — останню синхронізацію сповіщень із сервером не вдалося завершити
const LS_INSTALL = 'svitlo.installDismissed'; // мітка часу «Не зараз» або 'installed'
const LS_START = 'svitlo.startPlace'; // 'first' — під час запуску відкривати першу адресу; відсутній = останню переглянуту
const LS_THEME = 'svitlo.theme'; // 'light' | 'dark' | відсутній = як у системі
const LS_TEXT = 'svitlo.textSize'; // 'compact' | відсутній = стандартний розмір тексту
// Щохвилинна перевірка: запит із ревалідацією (304 без тіла, якщо дані не змінились; інакше ~7 КБ gzip).
const REFRESH_MS = 60 * 1000;

// Push-сповіщення за 30 хв до зміни і в момент зміни (сервер — worker/ на Cloudflare). Порожні значення = функцію вимкнено.
// VAPID_PUBLIC — публічний ключ сервера (не секрет: браузер передає його push-сервісу під час підписки).
const PUSH_API = location.hostname === 'localhost' ? 'http://localhost:8787' : 'https://svitlo-push.iamartko.workers.dev';
const VAPID_PUBLIC = 'BIgWSKz7F-C8_3Gi19iK2nxpg0VcOXeiulImH-wDWBDB6dQZ7L-wzJHlLZN4a-DpMrJ777TIF48rUEs25hwJuHs';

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

// Іконки-блискавки (SVG, однаково виглядають на всіх телефонах — на відміну від емодзі).
const BOLT = 'M13 2 4 14h7l-1 8 9-12h-7l1-8z';
const ICONS = {
  on: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${BOLT}" class="bolt-on" stroke-width="1.4" stroke-linejoin="round"/></svg>`,
  off: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${BOLT}" fill="none" stroke="#9ca3af" stroke-width="1.6" stroke-linejoin="round"/><path class="gap" d="M3.5 3.5l17 17" stroke-width="4.2" stroke-linecap="round"/><path d="M3.5 3.5l17 17" stroke="#f87171" stroke-width="2" stroke-linecap="round"/></svg>`,
  maybe: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${BOLT}" fill="#fbbf24" fill-opacity=".35" class="bolt-maybe" stroke="#b45309" stroke-width="1.5" stroke-linejoin="round" stroke-dasharray="2.2 1.6"/></svg>`,
  none: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${BOLT}" fill="none" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5" stroke-linejoin="round"/></svg>`,
};


/* Сайт завжди одного розміру: блокуємо масштабування щипком.
   iOS Safari ігнорує user-scalable=no у viewport, тому додатково гасимо жести тут. */
['gesturestart', 'gesturechange', 'gestureend'].forEach(t =>
  document.addEventListener(t, e => e.preventDefault(), { passive: false }));
document.addEventListener('touchmove', e => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
document.addEventListener('wheel', e => { if (e.ctrlKey) e.preventDefault(); }, { passive: false }); // щипок на тачпаді

const STATE_TEXT = {
  on: { icon: ICONS.on, title: 'Світло є' },
  off: { icon: ICONS.off, title: 'Світла немає' },
  maybe: { icon: ICONS.maybe, title: 'Можливе відключення' },
  none: { icon: ICONS.none, title: 'Немає даних' },
};

const app = document.getElementById('app');
let schedule = null;   // розпарсений kyiv.json
let directory = null;  // розпарсений addresses.json
let places = [];       // [{ id, name, street?, house?, groups: ['GPV2.1'], notify? }]
let activeId = null;
let shared = null;     // тимчасова адреса з посилання ?g= (не збережена)
const activeGroupByPlace = {};
let lastScheduleText = null; // щоб не розбирати JSON повторно, якщо дані не змінились
let lastCheck = { at: 0, ok: true };
let cycleTimer = null;
let countdownTimer = null;
let nextRefreshAt = 0;
let refreshing = false;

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

function shortGroup(code) { return String(code).replace(/^GPV/, ''); }
function groupLabel(code) { return 'Черга ' + shortGroup(code); }

function normalizeGroup(raw) {
  const s = String(raw).trim().toUpperCase().replace(/^GPV/, '');
  return /^\d+\.\d+$/.test(s) ? 'GPV' + s : null;
}

function compareGroups(a, b) {
  const [a1, a2] = shortGroup(a).split('.').map(Number);
  const [b1, b2] = shortGroup(b).split('.').map(Number);
  return a1 - b1 || a2 - b2;
}

function normalizeText(s) {
  return String(s).toLowerCase().replace(/[’ʼ`´]/g, "'").replace(/[.,()]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Номер будинку для порівняння: без регістру й пробілів, однакові тире, латинські літери → кириличні.
const LATIN_TO_CYR = { a: 'а', b: 'б', v: 'в', g: 'г', d: 'д', e: 'е' };
function normalizeHouse(s) {
  return String(s).toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[‐‑‒–—]/g, '-')
    .replace(/[abvgde]/g, ch => LATIN_TO_CYR[ch]);
}

/**
 * Текстове поле з випадаючими підказками.
 * search(value) → масив рядків-підказок, null, щоб сховати список, або Promise з масивом (пошук на сервері).
 */
function attachAutocomplete({ input, list, search, onPick, emptyText }) {
  let active = -1;
  let seq = 0; // відповіді сервера на застарілий текст ігноруємо
  const close = () => { seq++; list.hidden = true; active = -1; };
  const options = () => [...list.querySelectorAll('li[role="option"]')];

  function render() {
    const my = ++seq;
    const items = search(input.value);
    if (items && typeof items.then === 'function') {
      list.replaceChildren(el('li', { class: 'empty' }, 'Шукаємо…'));
      active = -1;
      list.hidden = false;
      items.then(res => { if (my === seq) show(res); })
        .catch(() => { if (my === seq) show([], 'Не вдалося знайти: перевірте інтернет і спробуйте ще раз.'); });
      return;
    }
    show(items);
  }

  function show(items, empty = emptyText) {
    list.replaceChildren();
    active = -1;
    if (!items) { list.hidden = true; return; }
    for (const text of items) {
      const li = el('li', { role: 'option' }, text);
      li.addEventListener('mousedown', e => { e.preventDefault(); onPick(text); });
      list.append(li);
    }
    if (!items.length) list.append(el('li', { class: 'empty' }, empty));
    list.hidden = false;
  }

  input.addEventListener('input', render);
  input.addEventListener('focus', render);
  input.addEventListener('blur', () => setTimeout(close, 150));
  input.addEventListener('keydown', e => {
    const items = options();
    if (e.key === 'Escape') { close(); return; }
    if (!items.length || list.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
      items[active].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      onPick(items[Math.max(active, 0)].textContent);
    }
  });
  return { close, render };
}

function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

const partsFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
});
const WEEKDAY = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function kyivParts(date) {
  const p = Object.fromEntries(partsFmt.formatToParts(date).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: WEEKDAY[p.weekday] };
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
  // Кінець доби (слот 48) показуємо як 00:00, а не 24:00.
  const minutes = (index * 30) % (24 * 60);
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
}

function loadJson(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

/* ---------- theme ---------- */

const THEMES = [
  { value: 'auto', label: 'Авто' },
  { value: 'light', label: '☀️ Світла' },
  { value: 'dark', label: '🌙 Темна' },
];
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function currentTheme() {
  const t = localStorage.getItem(LS_THEME);
  return t === 'light' || t === 'dark' ? t : 'auto';
}

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') {
    localStorage.setItem(LS_THEME, theme);
    document.documentElement.setAttribute('data-theme', theme);
  } else {
    localStorage.removeItem(LS_THEME);
    document.documentElement.removeAttribute('data-theme');
  }
  const dark = theme === 'dark' || (theme === 'auto' && darkQuery.matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0b0f17' : '#1f2937');
  renderThemeSwitches();
}

function renderThemeSwitches() {
  const active = currentTheme();
  for (const box of document.querySelectorAll('.theme-switch')) {
    box.replaceChildren(...THEMES.map(t => {
      const b = el('button', { type: 'button', 'aria-pressed': String(t.value === active) }, t.label);
      b.addEventListener('click', () => applyTheme(t.value));
      return b;
    }));
  }
}

darkQuery.addEventListener?.('change', () => { if (currentTheme() === 'auto') applyTheme('auto'); });

/* ---------- розмір тексту ---------- */

const TEXT_SIZES = [
  { value: 'standard', label: 'Стандартний' },
  { value: 'compact', label: 'Компактний' },
];

function renderTextSwitch() {
  const box = $('.text-switch');
  if (!box) return;
  const active = localStorage.getItem(LS_TEXT) === 'compact' ? 'compact' : 'standard';
  box.replaceChildren(...TEXT_SIZES.map(t => {
    const b = el('button', { type: 'button', 'aria-pressed': String(t.value === active) }, t.label);
    b.addEventListener('click', () => applyTextSize(t.value));
    return b;
  }));
}

function applyTextSize(size) {
  const box = $('.text-switch');
  const before = box?.getBoundingClientRect().top;
  if (size === 'compact') {
    localStorage.setItem(LS_TEXT, 'compact');
    document.documentElement.setAttribute('data-text', 'compact');
  } else {
    localStorage.removeItem(LS_TEXT);
    document.documentElement.removeAttribute('data-text');
  }
  renderTextSwitch();
  // Висота сторінки змінилася — лишаємо перемикач на тому самому місці екрана.
  if (box) window.scrollBy(0, box.getBoundingClientRect().top - before);
}

/* ---------- актуальна черга (YASNO через наш сервер) ---------- */
// Довідник адрес застаріває: ДТЕК переводить будинки в інші черги. Тому чергу щоразу уточнюємо на сервері
// (worker/ → публічний API YASNO), а довідник лишається для підказок і на випадок, коли сервер недоступний.

const RECHECK_MS = 6 * 60 * 60 * 1000;       // збережені адреси перевіряємо 4 рази на добу (сервер кешує черги на 3 год)
const RECHECK_RETRY_MS = 30 * 60 * 1000;     // після невдалої спроби — не частіше ніж раз на 30 хв
const LOOKUP_TIMEOUT_MS = 6000;

function liveLookupAvailable() { return Boolean(PUSH_API); }

async function lookupApi(path, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const res = await fetch(pushApi(path) + '?' + new URLSearchParams(params), { signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Актуальні черги адреси або null, якщо YASNO її не знає. Кидає помилку, якщо сервер недоступний. */
async function liveGroups(street, house) {
  const { groups } = await lookupApi('/lookup', { street, house });
  const list = Array.isArray(groups) ? groups.map(normalizeGroup).filter(Boolean) : [];
  return list.length ? [...new Set(list)].sort(compareGroups) : null;
}

/** Пауза перед запитом до сервера, поки людина друкує; якщо текст змінився — запит не потрібен. */
function debounced(input, value, fn) {
  return new Promise(r => setTimeout(r, 350)).then(() => (input.value === value ? fn() : []));
}

const sameGroups = (a, b) => a.join() === b.join();
const groupsText = groups => groups.map(shortGroup).join(', ');

let recheckRunning = false;
let recheckAttemptAt = 0;
let queueChangeMsg = null; // показати на головному екрані, якщо зміну знайшли, поки був відкритий інший

/** Раз на 6 год (при відкритті, поверненні з фону й поки сайт відкритий) уточнює черги збережених адрес. */
async function recheckPlaces() {
  if (!liveLookupAvailable() || recheckRunning || Date.now() - recheckAttemptAt < RECHECK_RETRY_MS) return;
  const due = places.filter(p => p.street && p.house && !(Date.now() - (p.checkedAt || 0) < RECHECK_MS));
  if (!due.length) return;
  recheckRunning = true;
  recheckAttemptAt = Date.now();
  const changes = [];
  try {
    for (const p of due) {
      let groups;
      try { groups = await liveGroups(p.street, p.house); } catch { continue; } // немає зв'язку — наступного разу
      if (!places.includes(p)) continue; // адресу вже видалили
      p.checkedAt = Date.now();
      if (groups && !sameGroups(groups, p.groups)) {
        changes.push({ place: p, from: p.groups });
        p.groups = groups;
      }
    }
  } finally {
    recheckRunning = false;
  }
  savePlaces();
  if (!changes.length) return;
  if (changes.some(c => c.place.notify)) syncPushQuietly();
  const msg = changes.map(c => `Черга адреси «${placeLabel(c.place)}» змінилась: ${groupsText(c.from)} → ${groupsText(c.place.groups)}.`).join(' ')
    + ' Графік' + (changes.some(c => c.place.notify) ? ' і сповіщення' : '') + ' оновлено.';
  if ($('#now')) { renderMain(); showNotifyMsg(msg, true); } else queueChangeMsg = msg;
}

/* ---------- saved places ---------- */

function loadPlaces() {
  const saved = loadJson(LS_PLACES);
  places = Array.isArray(saved) ? saved.filter(p => p && Array.isArray(p.groups) && p.groups.length).slice(0, MAX_PLACES) : [];
  if (!places.length) {
    const legacy = loadJson(LS_LEGACY_SELECTION);
    if (legacy?.groups?.length) {
      places = [{ id: newId(), name: '', street: legacy.street, house: legacy.house, groups: legacy.groups }];
      savePlaces();
    }
  }
  localStorage.removeItem(LS_LEGACY_SELECTION);
  activeId = localStorage.getItem(LS_ACTIVE);
  if (startMode() === 'first' || !places.some(p => p.id === activeId)) activeId = places[0]?.id || null;
}

function savePlaces() {
  localStorage.setItem(LS_PLACES, JSON.stringify(places));
  if (activeId) localStorage.setItem(LS_ACTIVE, activeId);
  else localStorage.removeItem(LS_ACTIVE);
}

/* ---------- яку адресу відкривати під час запуску ---------- */

const START_MODES = [
  { value: 'last', label: 'Останню переглянуту' },
  { value: 'first', label: 'Першу в списку' },
];
const RESUME_FIRST_MS = 15 * 60 * 1000; // повернення з фону після такої паузи вважаємо новим відкриттям

function startMode() {
  return localStorage.getItem(LS_START) === 'first' ? 'first' : 'last';
}

function renderStartPref() {
  const box = $('#start-pref');
  if (!box) return;
  box.hidden = places.length < 2; // з однією адресою вибирати нема з чого
  const mode = startMode();
  box.querySelector('.start-switch').replaceChildren(...START_MODES.map(m => {
    const b = el('button', { type: 'button', 'aria-pressed': String(m.value === mode) }, m.label);
    b.addEventListener('click', () => {
      if (m.value === 'first') localStorage.setItem(LS_START, 'first');
      else localStorage.removeItem(LS_START);
      renderStartPref();
    });
    return b;
  }));
}

/** Режим «першу адресу»: після довгої паузи у фоні повертаємо першу адресу (iPhone не перезапускає застосунок). */
function resumeOnFirstPlace() {
  if (startMode() !== 'first' || shared || !$('#now')) return;
  const first = places[0];
  if (!first || first.id === activeId) return;
  activeId = first.id;
  savePlaces();
  showMain();
}

function currentPlace() {
  return shared || places.find(p => p.id === activeId) || null;
}

function streetShort(street) {
  return String(street).replace(/^(вул|пров|просп|бул|пл|наб)\.\s*/i, '');
}

function placeLabel(p) {
  if (p.name) return p.name;
  if (p.street) return `${streetShort(p.street)}, ${p.house}`;
  return p.groups.map(groupLabel).join(', ');
}

function addOrUpdatePlace(entry, editId) {
  if (editId) {
    const i = places.findIndex(p => p.id === editId);
    if (i >= 0) {
      const notify = places[i].notify;
      places[i] = { ...entry, id: editId, ...(notify ? { notify } : {}) };
      if (notify) syncPushQuietly();
    }
    activeId = editId;
  } else {
    const dup = places.find(p => entry.street
      ? p.street === entry.street && p.house === entry.house
      : !p.street && p.groups.join() === entry.groups.join());
    if (dup) {
      // Черга з довідника (не уточнена) не перезаписує вже уточнену.
      const regroup = (entry.checkedAt || !dup.checkedAt) && !sameGroups(dup.groups, entry.groups);
      if (entry.name) dup.name = entry.name;
      if (regroup) dup.groups = entry.groups;
      if (entry.checkedAt) dup.checkedAt = entry.checkedAt;
      const regrouped = regroup;
      if ((entry.name || regrouped) && dup.notify) syncPushQuietly();
      activeId = dup.id;
    } else {
      const id = newId();
      places.push({ ...entry, id });
      activeId = id;
    }
  }
  savePlaces();
}

function clearSharedFromUrl() {
  shared = null;
  if (location.search) history.replaceState(null, '', location.pathname);
}

/* ---------- schedule data ---------- */

/** Повертає true, якщо свіжі дані отримано з мережі. */
async function fetchSchedule() {
  try {
    // no-cache = ревалідація: якщо файл не змінився, сервер відповідає 304 без тіла.
    const res = await fetch(SCHEDULE_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    if (text !== lastScheduleText || !schedule) {
      const data = JSON.parse(text);
      if (!data.fact && !data.preset) throw new Error('unexpected format');
      try { localStorage.setItem(LS_SCHEDULE, text); } catch { /* quota — не критично */ }
      schedule = data;
      lastScheduleText = text;
    }
    schedule._offline = false;
    return true;
  } catch (err) {
    if (schedule) {
      schedule._offline = true;
    } else {
      const cached = loadJson(LS_SCHEDULE);
      if (!cached) throw err;
      schedule = cached;
      schedule._offline = true;
    }
    return false;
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
  for (let h = 1; h <= 24; h++) slots.push(...(HOUR_TO_SLOTS[hours[String(h)]] || ['none', 'none']));
  return slots;
}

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

function todayContext() {
  const now = kyivParts(new Date());
  return {
    now,
    nowMinutes: now.hour * 60 + now.minute,
    tomorrowYmd: addDaysYmd(now.ymd, 1),
    tomorrowWeekday: now.weekday % 7 + 1,
  };
}

/** Найгірший поточний стан серед черг адреси — для крапки в перемикачі. */
function placeStateNow(place, ctx) {
  const slot = Math.floor(ctx.nowMinutes / 30);
  const states = place.groups.map(g => daySchedule(ctx.now.ymd, ctx.now.weekday, g).slots[slot]);
  for (const s of ['off', 'maybe', 'on']) if (states.includes(s)) return s;
  return 'none';
}

/* ---------- setup screen ---------- */

/**
 * @param {{ mode: 'add'|'edit', place?: object }} opts
 */
async function showSetup(opts = { mode: 'add' }) {
  stopCycle();
  nowLabelObserver?.disconnect(); // старі шкали зникають разом з екраном
  app.replaceChildren(document.getElementById('tpl-setup').content.cloneNode(true));
  renderThemeSwitches();

  const editing = opts.mode === 'edit' && opts.place && !opts.place.transient ? opts.place : null;
  const canCancel = places.length > 0 || !!shared;
  const streetInput = $('#street');
  const list = $('#street-list');
  const houseInput = $('#house');
  const houseList = $('#house-list');
  const result = $('#setup-result');
  const nameInput = $('#place-name');
  const saveBtn = $('#save');
  let chosen = null; // { street, house, groups }

  $('#setup-title').textContent = editing ? 'Змінити адресу' : (places.length ? 'Нова адреса' : 'Ваша адреса');
  $('#setup-hint').textContent = editing
    ? 'Оберіть іншу вулицю чи будинок або змініть назву.'
    : places.length
      ? `Можна зберегти до ${MAX_PLACES} адрес і перемикатися між ними.`
      : 'Вкажіть адресу один раз — далі сторінка одразу показуватиме ваш графік.';
  if (editing) nameInput.value = editing.name || '';

  const cancelBtn = $('#cancel');
  cancelBtn.hidden = !canCancel;
  cancelBtn.addEventListener('click', () => showMain());

  fillManualGroups(editing);

  // Назву можна змінити й без зміни адреси.
  nameInput.addEventListener('input', () => {
    if (editing && !editing.street && !chosen && !pickedStreet) saveBtn.disabled = false;
  });

  try {
    if (!directory) {
      const res = await fetch(DIRECTORY_URL);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      directory = await res.json();
      directory._names = Object.keys(directory.streets);
      directory._norm = directory._names.map(normalizeText);
    }
    const updated = String(directory.updated || '').replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3.$2.$1'); // 2026-12-29 → 29.12.2026
    $('#data-date').textContent = 'Довідник адрес від ' + updated + ' (' + directory._names.length + ' вулиць).';
  } catch {
    streetInput.disabled = true;
    streetInput.placeholder = 'Довідник адрес недоступний';
    $('#data-date').textContent = 'Не вдалося завантажити довідник адрес. Оберіть чергу вручну нижче.';
    $('.manual').open = true;
    return;
  }

  let pickedStreet = null;
  let houses = [];               // номери будинків обраної вулиці (відсортовані)
  let houseByNorm = new Map();   // нормалізований номер → номер як у довіднику

  function searchStreets(value) {
    const q = normalizeText(value);
    if (q.length < 2) return null;
    const tokens = q.split(' ').filter(Boolean);
    const found = [];
    directory._norm.forEach((norm, i) => { if (tokens.every(t => norm.includes(t))) found.push(i); });
    const core = n => n.replace(/^\S+\s/, '');
    found.sort((a, b) => {
      const sa = core(directory._norm[a]).startsWith(tokens[0]) ? 0 : 1;
      const sb = core(directory._norm[b]).startsWith(tokens[0]) ? 0 : 1;
      return sa - sb || directory._names[a].localeCompare(directory._names[b], 'uk');
    });
    if (found.length || q.length < 3 || !liveLookupAvailable()) return found.slice(0, 40).map(i => directory._names[i]);
    // Вулиці немає в довіднику (нова або перейменована) — шукаємо в YASNO.
    return debounced(streetInput, value, () => lookupApi('/streets', { q: value.trim() }).then(r => r.streets || []));
  }

  function remoteHouses(value) {
    const street = pickedStreet;
    return debounced(houseInput, value, () => lookupApi('/houses', { street, q: value.trim() }).then(r => r.houses || []));
  }

  function searchHouses(value) {
    const q = normalizeHouse(value);
    if (!houses.length) return liveLookupAvailable() ? remoteHouses(value) : []; // вулиця лише з YASNO
    if (!q) return houses.slice(0, 600);
    const starts = [];
    const contains = [];
    for (const h of houses) {
      const n = normalizeHouse(h);
      if (n.startsWith(q)) starts.push(h);
      else if (n.includes(q)) contains.push(h);
    }
    if (!starts.length && !contains.length && liveLookupAvailable()) return remoteHouses(value); // будинку немає в довіднику
    return [...starts, ...contains].slice(0, 600);
  }

  function directoryGroups(street, house) {
    const raw = directory.streets[street]?.[house];
    const idx = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]);
    return idx.map(i => directory.groups[i]).filter(Boolean);
  }

  // Спершу показуємо чергу з довідника, потім уточнюємо на сервері (довідник міг застаріти).
  let lookupSeq = 0;
  let pendingLookup = null;
  function showResult(house) {
    const street = pickedStreet;
    const local = directoryGroups(street, house);
    const my = ++lookupSeq;
    renderResult(street, house, local, liveLookupAvailable() ? 'checking' : 'final');
    if (!liveLookupAvailable()) return;
    // Пауза: поки номер друкують («1» → «12» → «123»), проміжні номери на сервері не перевіряємо.
    pendingLookup = new Promise(r => setTimeout(r, 300))
      .then(() => (my === lookupSeq ? liveGroups(street, house) : null))
      .then(groups => {
        if (my !== lookupSeq) return;
        if (groups) renderResult(street, house, groups, 'final', local, Date.now());
        else renderResult(street, house, local, 'final');
      })
      .catch(() => { if (my === lookupSeq) renderResult(street, house, local, 'final'); })
      .finally(() => { if (my === lookupSeq) pendingLookup = null; });
  }

  function renderResult(street, house, groups, state, local = groups, checkedAt = 0) {
    result.hidden = false;
    if (groups.length) {
      let text = (groups.length > 1 ? 'Черги: ' : 'Черга: ') + groupsText(groups);
      if (state === 'checking') text += ' · уточнюємо…';
      else if (checkedAt && local.length && !sameGroups(local, groups)) text += ` (оновлено; у довіднику — ${groupsText(local)})`;
      result.textContent = text;
      chosen = { street, house, groups, ...(checkedAt ? { checkedAt } : {}) };
      saveBtn.disabled = false;
    } else if (state === 'checking') {
      result.textContent = 'Уточнюємо чергу…';
      chosen = null;
      saveBtn.disabled = true;
    } else {
      result.textContent = 'Для цієї адреси черга не вказана. Оберіть її вручну нижче.';
      chosen = null;
      saveBtn.disabled = true;
      $('.manual').open = true;
    }
  }

  function clearResult() {
    lookupSeq++;
    pendingLookup = null;
    chosen = null;
    result.hidden = true;
    // Зберегти без адреси можна лише назву «ручної» черги (адреса без вулиці), поки вулицю не почали змінювати.
    saveBtn.disabled = !(editing && !editing.street && !pickedStreet);
  }

  function resetHouse(placeholder) {
    houseInput.value = '';
    houseInput.disabled = true;
    houseInput.placeholder = placeholder;
    houseList.hidden = true;
    houses = [];
    houseByNorm = new Map();
    clearResult();
  }

  function pickStreet(name, focusHouse = true) {
    streetInput.value = name;
    pickedStreet = name;
    streetAc.close();
    houses = Object.keys(directory.streets[name] || {}).sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }));
    houseByNorm = new Map(houses.map(h => [normalizeHouse(h), h]));
    const remote = !houses.length && liveLookupAvailable(); // вулиця з YASNO: номери підкаже сервер
    houseInput.value = '';
    houseInput.disabled = !houses.length && !remote;
    houseInput.placeholder = houses.length || remote ? 'Номер будинку, наприклад 12' : 'Немає будинків';
    clearResult();
    if ((houses.length || remote) && focusHouse) houseInput.focus();
  }

  function pickHouse(house) {
    houseInput.value = house;
    houseAc.close();
    showResult(house);
  }

  const streetAc = attachAutocomplete({
    input: streetInput,
    list,
    search: searchStreets,
    onPick: name => pickStreet(name),
    emptyText: 'Нічого не знайдено. Спробуйте іншу частину назви.',
  });

  const houseAc = attachAutocomplete({
    input: houseInput,
    list: houseList,
    search: searchHouses,
    onPick: pickHouse,
    emptyText: 'Такого номера на цій вулиці немає. Перевірте номер або оберіть зі списку.',
  });

  // Якщо вулицю змінили вручну після вибору — номер будинку вже не актуальний.
  streetInput.addEventListener('input', () => {
    if (pickedStreet && streetInput.value !== pickedStreet) {
      pickedStreet = null;
      resetHouse('Спочатку оберіть вулицю');
    }
  });

  // Точний збіг номера обираємо одразу, без натискання на підказку.
  houseInput.addEventListener('input', () => {
    const match = houseByNorm.get(normalizeHouse(houseInput.value));
    if (match) showResult(match);
    else clearResult();
  });
  houseInput.addEventListener('blur', () => {
    const match = houseByNorm.get(normalizeHouse(houseInput.value));
    if (match) houseInput.value = match;
  });

  // Редагування: підставити поточну адресу.
  if (editing?.street) {
    pickStreet(editing.street, false);
    const match = houseByNorm.get(normalizeHouse(editing.house));
    houseInput.value = match || editing.house;
    showResult(match || editing.house);
  }
  if (editing) saveBtn.disabled = false;

  saveBtn.addEventListener('click', async () => {
    if (pendingLookup) { // дочекатися уточненої черги (не довше за тайм-аут запиту)
      saveBtn.disabled = true;
      await pendingLookup.catch(() => {});
      saveBtn.disabled = false;
    }
    const name = nameInput.value.trim();
    if (chosen) {
      addOrUpdatePlace({ name, ...chosen }, editing?.id);
    } else if (editing) {
      addOrUpdatePlace({ ...editing, name }, editing.id); // змінено лише назву
    } else {
      return;
    }
    if (!editing) clearSharedFromUrl();
    showMain();
  });
}

function fillManualGroups(editing) {
  const select = $('#manual-group');
  const fromSchedule = Object.keys(schedule?.preset?.sch_names || schedule?.preset?.data || {});
  const fromDirectory = directory?.groups || [];
  const groups = [...new Set([...fromSchedule, ...fromDirectory])].filter(g => /^GPV\d+\.\d+$/.test(g)).sort(compareGroups);
  select.replaceChildren(...groups.map(g => el('option', { value: g }, groupLabel(g))));
  if (editing && !editing.street) select.value = editing.groups[0];
  $('#save-manual').addEventListener('click', () => {
    if (!select.value) return;
    addOrUpdatePlace({ name: $('#place-name').value.trim(), groups: [select.value] }, editing?.id);
    if (!editing) clearSharedFromUrl();
    showMain();
  });
}

/* ---------- main screen ---------- */

/* ---------- push notifications ---------- */

const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function pushConfigured() { return Boolean(PUSH_API && VAPID_PUBLIC); }
function accessCode() { return localStorage.getItem(LS_CODE) || ''; }
function pushApi(path) { return PUSH_API.replace(/\/$/, '') + path; }

/** Сервер відхилив код (відкликано) — прибираємо дзвіночок і позначки. */
function dropAccess() {
  localStorage.removeItem(LS_CODE);
  places.forEach(p => { delete p.notify; });
  savePlaces();
  localStorage.setItem(LS_PUSH_PENDING, '1'); // прибрати записи пристрою на сервері (без коду це дозволено)
  setTimeout(flushPendingPush, 0);
  renderMain();
  showNotifyMsg('Код доступу до сповіщень більше не дійсний.', true);
}
function pushSupported() {
  return pushConfigured() && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function b64uToBytes(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

/** Назва адреси для тексту сповіщення. Вулицю й будинок на сервер не передаємо. */
function notifyLabel(p) {
  return p.name || p.groups.map(groupLabel).join(', ');
}

async function pushRegistration() {
  return navigator.serviceWorker.getRegistration().then(r => r || navigator.serviceWorker.register('sw.js'))
    .then(() => navigator.serviceWorker.ready);
}

/**
 * Надсилає серверу поточний список адрес зі сповіщеннями для цього пристрою.
 * Запити йдуть строго по черзі: інакше старий список (напр. синхронізація під час запуску) міг дійти
 * до сервера пізніше за новий (після оновлення черги) і перезаписати його. Кожен запит бере список у момент відправки.
 */
let syncChain = Promise.resolve();
function syncPush(opts) {
  const run = () => sendPushSync(opts);
  const next = syncChain.then(run, run);
  syncChain = next.catch(() => {});
  return next;
}

async function sendPushSync({ confirm, subscription } = {}) {
  try {
    const sub = subscription || await (await pushRegistration()).pushManager.getSubscription();
    if (!sub) { localStorage.removeItem(LS_PUSH_PENDING); return null; } // підписки немає — на сервері нема що оновлювати
    // Вулиця й будинок — щоб сервер сам звіряв чергу з YASNO (раз на 6 год), навіть коли сайт не відкривають.
    const watched = places.filter(p => p.notify).map(p => ({
      id: p.id, label: notifyLabel(p), groups: p.groups, ...(p.street && p.house ? { street: p.street, house: p.house } : {}),
    }));
    const res = await fetch(pushApi('/sync'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), places: watched, confirm, code: accessCode() }),
    });
    if (res.status === 403) {
      dropAccess();
      throw Object.assign(new Error('access code rejected'), { handled: true });
    }
    if (res.status === 429) throw Object.assign(new Error('rate limit'), { rateLimited: true });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    localStorage.removeItem(LS_PUSH_PENDING);
    if (!watched.length) await sub.unsubscribe().catch(() => {});
    return res.json();
  } catch (err) {
    // Сервер міг лишитися зі старим списком (напр. видалена адреса й далі отримує сповіщення) — повторимо пізніше.
    if (!err.handled) localStorage.setItem(LS_PUSH_PENDING, '1');
    throw err;
  }
}

/**
 * Повторює невдалу синхронізацію (на старті, щохвилини, коли з'явився інтернет) —
 * навіть якщо адрес зі сповіщеннями вже не лишилось: тоді сервер видалить записи цього пристрою.
 */
let flushingPush = false;
async function flushPendingPush() {
  if (flushingPush || !localStorage.getItem(LS_PUSH_PENDING) || !pushSupported()) return;
  flushingPush = true;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (!sub) { localStorage.removeItem(LS_PUSH_PENDING); return; }
    await syncPush({ subscription: sub });
  } catch { /* лишаємо позначку — спробуємо ще */ } finally {
    flushingPush = false;
  }
}
window.addEventListener('online', () => { flushPendingPush(); });

function syncPushQuietly() {
  if (pushSupported()) syncPush().catch(() => {});
}

let notifyMsgTimer = null;
function showNotifyMsg(text, sticky = false) {
  const msg = $('#notify-msg');
  if (!msg) return;
  clearTimeout(notifyMsgTimer);
  msg.textContent = text;
  msg.hidden = !text;
  if (text && !sticky) notifyMsgTimer = setTimeout(() => { msg.hidden = true; }, 6000);
}

async function toggleNotify() {
  const place = currentPlace();
  if (!place || place.transient) return;
  if (!pushSupported()) {
    showNotifyMsg(isIos && !isStandalone
      ? 'На iPhone сповіщення працюють, лише якщо додати сайт на головний екран: «Поділитися» → «На початковий екран», і відкрити його звідти (iOS 16.4 або новіша).'
      : 'Цей браузер не підтримує сповіщення.', true);
    return;
  }
  const btn = $('#notify');
  btn.disabled = true;
  const turningOff = Boolean(place.notify);
  try {
    if (place.notify) {
      place.notify = false;
      savePlaces();
      renderNotifyButton(place);
      await syncPush();
      showNotifyMsg('Сповіщення для цієї адреси вимкнено.');
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      showNotifyMsg('Сповіщення заборонені для цього сайту. Дозвольте їх у налаштуваннях браузера й спробуйте ще раз.', true);
      return;
    }
    const reg = await pushRegistration();
    const subscription = await reg.pushManager.getSubscription()
      || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(VAPID_PUBLIC) });
    place.notify = true;
    savePlaces();
    renderNotifyButton(place);
    await syncPush({ confirm: place.id, subscription });
    showNotifyMsg('Сповіщення увімкнено: попередимо за 30 хвилин до вимкнення і появи світла та ще раз у момент зміни.');
  } catch (err) {
    if (err.handled) return;
    place.notify = false;
    savePlaces();
    renderNotifyButton(place);
    showNotifyMsg(turningOff
      ? 'Сповіщення вимкнено на цьому пристрої. Сервер оновимо автоматично, щойно буде зв’язок.'
      : err.rateLimited
        ? 'Забагато спроб. Зачекайте хвилину й спробуйте ще раз.'
        : 'Не вдалося увімкнути сповіщення. Перевірте інтернет і спробуйте ще раз.', true);
    console.warn('push', err);
  } finally {
    btn.disabled = false;
  }
}

/** Чи доступна користувачу функція сповіщень для цієї адреси (тоді видно дзвіночок). */
function notifyAvailable(place) {
  return Boolean(place && !place.transient && pushConfigured() && accessCode() && (pushSupported() || isIos));
}

function renderNotifyButton(place) {
  const btn = $('#notify');
  if (!btn) return;
  btn.hidden = !notifyAvailable(place);
  const on = Boolean(place?.notify);
  btn.setAttribute('aria-pressed', String(on));
  const label = on ? 'Сповіщення увімкнено — натисніть, щоб вимкнути' : 'Сповіщати про вимкнення і появу світла: за 30 хв і в момент зміни';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  // Поки графіки не діють, сервер не надсилає сповіщень — кажемо про це там, де їх увімкнено.
  $('#push-paused').hidden = !(on && notifyAvailable(place) && schedulesSuspended(schedule?.attention?.text));
}

/** На старті: якщо дозвіл забрали — знімаємо позначки; інакше оновлюємо підписку на сервері. */
async function checkPushOnStart() {
  await flushPendingPush();
  if (!places.some(p => p.notify)) return;
  if (!accessCode()) {
    places.forEach(p => { delete p.notify; });
    savePlaces();
    renderMain();
    return;
  }
  if (!pushSupported()) return;
  const sub = Notification.permission === 'granted'
    ? await (await pushRegistration()).pushManager.getSubscription().catch(() => null)
    : null;
  if (!sub) {
    places.forEach(p => { delete p.notify; });
    savePlaces();
    renderMain();
    return;
  }
  syncPush({ subscription: sub }).catch(() => {});
}

/* ---------- access code ---------- */

function renderAccess() {
  const box = $('#access');
  if (box) box.hidden = !pushConfigured() || Boolean(accessCode());
}

function setupAccessForm() {
  const open = $('#access-open'), form = $('#access-form'), input = $('#access-code'), msg = $('#access-msg');
  const say = text => { msg.textContent = text; msg.hidden = !text; };
  open.addEventListener('click', () => {
    form.hidden = !form.hidden;
    open.setAttribute('aria-expanded', String(!form.hidden));
    if (!form.hidden) input.focus();
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const code = input.value.trim().toUpperCase();
    if (!code) return;
    const button = form.querySelector('button');
    button.disabled = true;
    say('Перевіряємо…');
    try {
      const res = await fetch(pushApi('/code'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
      });
      if (res.status === 403) { say('Код не підходить. Перевірте його й спробуйте ще раз.'); return; }
      if (res.status === 429) { say('Забагато спроб. Зачекайте хвилину й спробуйте ще раз.'); return; }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      localStorage.setItem(LS_CODE, code);
      say('');
      renderMain();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showNotifyMsg('Код прийнято. Біля адреси з’явився дзвіночок 🔔 — натисніть його, щоб увімкнути сповіщення.', true);
    } catch {
      say('Немає зв’язку із сервером. Спробуйте ще раз.');
    } finally {
      button.disabled = false;
    }
  });
}

let settingsOpen = false; // стан акордеона «Налаштування» у футері (лише на час сесії)

function showMain() {
  const place = currentPlace();
  if (!place) { showSetup({ mode: 'add' }); return; }
  nowLabelObserver?.disconnect(); // старі шкали зникають разом з екраном
  app.replaceChildren(document.getElementById('tpl-main').content.cloneNode(true));
  renderThemeSwitches();
  renderTextSwitch();
  renderStartPref();
  $('.foot').append(el('p', { class: 'version' }, 'версія ' + APP_VERSION));
  // Налаштування згорнуті під час запуску; розгорнуті лишаються такими, поки користувач у застосунку.
  const settings = $('#settings');
  settings.open = settingsOpen;
  settings.addEventListener('toggle', () => { settingsOpen = settings.open; });

  $('#change').addEventListener('click', () => {
    const p = currentPlace();
    showSetup(p?.transient ? { mode: 'add' } : { mode: 'edit', place: p });
  });
  $('#remove').addEventListener('click', askRemove);
  $('#notify').addEventListener('click', toggleNotify);
  $('#push-paused').addEventListener('click', () => {
    // Повторне натискання ховає пояснення (як перемикач).
    const text = 'Поки ДТЕК повідомляє, що графіки не діють, сповіщення за графіком не надсилаються. Коли графіки знову діятимуть — сповіщення відновляться самі.';
    const msg = $('#notify-msg');
    showNotifyMsg(!msg.hidden && msg.textContent === text ? '' : text);
  });
  setupAccessForm();
  $('#confirm-no').addEventListener('click', () => { $('#confirm').hidden = true; });
  $('#confirm-yes').addEventListener('click', removeCurrent);
  $('#shared-save').addEventListener('click', () => {
    if (!shared) return;
    if (places.length >= MAX_PLACES) {
      $('#shared-text').textContent = `Уже збережено ${MAX_PLACES} адрес. Видаліть одну, щоб додати нову.`;
      return;
    }
    addOrUpdatePlace({ name: '', groups: shared.groups, ...(shared.street ? { street: shared.street, house: shared.house } : {}) });
    clearSharedFromUrl();
    showMain();
  });
  $('#share').addEventListener('click', share);
  $('#backup').addEventListener('click', backup);
  setupMenu();
  setupInstall();
  renderMain();
  startCycle();
  if (queueChangeMsg) { showNotifyMsg(queueChangeMsg, true); queueChangeMsg = null; }
}

/* ---------- пропозиція встановити як додаток ---------- */

const INSTALL_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000; // після «Не зараз» не показуємо місяць
let installPrompt = null; // відкладена системна пропозиція Chrome / Android

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); // замість міні-панелі Chrome показуємо власний банер
  installPrompt = e;
  renderInstall();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  localStorage.setItem(LS_INSTALL, 'installed');
  renderInstall();
});

function installMode() {
  if (isStandalone) return null;
  const v = localStorage.getItem(LS_INSTALL);
  if (v === 'installed' || (v && Date.now() - Number(v) < INSTALL_SNOOZE_MS)) return null;
  if (installPrompt && window.matchMedia('(pointer: coarse)').matches) return 'prompt';
  if (isIos) return 'ios'; // на iOS системної пропозиції немає — показуємо інструкцію
  return null;
}

function renderInstall() {
  const box = $('#install');
  if (!box) return;
  const mode = installMode();
  box.hidden = !mode;
  if (!mode) return;
  const btn = $('#install-btn');
  const steps = $('#install-ios');
  if (mode === 'ios') {
    btn.textContent = steps.hidden ? 'Як додати' : 'Сховати';
    btn.setAttribute('aria-expanded', String(!steps.hidden));
    btn.setAttribute('aria-controls', 'install-ios');
    $('#install-text').textContent = pushConfigured() && accessCode()
      ? 'Відкривається як додаток. Сповіщення на iPhone працюють лише так.'
      : 'Відкривається одним дотиком, як звичайний додаток.';
  } else {
    steps.hidden = true;
    btn.textContent = 'Встановити';
    btn.removeAttribute('aria-expanded');
    btn.removeAttribute('aria-controls');
  }
}

async function onInstallClick() {
  if (installPrompt) {
    const prompt = installPrompt;
    installPrompt = null; // одну подію можна показати лише раз
    prompt.prompt();
    const choice = await prompt.userChoice.catch(() => null);
    if (choice?.outcome === 'dismissed') localStorage.setItem(LS_INSTALL, String(Date.now()));
    renderInstall();
    return;
  }
  const steps = $('#install-ios');
  steps.hidden = !steps.hidden;
  renderInstall();
}

function setupInstall() {
  $('#install-btn').addEventListener('click', onInstallClick);
  $('#install-close').addEventListener('click', () => {
    localStorage.setItem(LS_INSTALL, String(Date.now()));
    renderInstall();
  });
  renderInstall();
}

/** Меню «⋯» біля адреси: поділитися, змінити, резервна копія, видалити. */
function closeMenu() {
  const menu = $('#menu');
  if (!menu || menu.hidden) return false;
  menu.hidden = true;
  $('#menu-btn').setAttribute('aria-expanded', 'false');
  return true;
}

function setupMenu() {
  const btn = $('#menu-btn');
  const menu = $('#menu');
  btn.addEventListener('click', () => {
    if (closeMenu()) return;
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    menu.querySelector('.menu-item:not([hidden])')?.focus();
  });
  menu.addEventListener('click', e => { if (e.target.closest('.menu-item')) closeMenu(); });
}

// Один раз на всю сторінку: клік поза меню або Escape закривають його.
document.addEventListener('click', e => { if (!e.target.closest('.menu-wrap')) closeMenu(); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && closeMenu()) $('#menu-btn')?.focus();
});

function renderPlaces(ctx) {
  const nav = $('#places');
  const list = shared ? [shared, ...places] : places;
  const current = currentPlace();
  const buttons = list.map(p => {
    const b = el('button', { class: 'place', 'aria-current': String(p === current), title: placeLabel(p) });
    b.append(el('span', { class: 'dot ' + placeStateNow(p, ctx) }), el('span', { class: 'label' }, placeLabel(p)));
    b.addEventListener('click', () => {
      if (p === current) return;
      if (shared && p !== shared) clearSharedFromUrl();
      activeId = p.id;
      savePlaces();
      showMain();
    });
    return b;
  });
  if (places.length < MAX_PLACES) {
    const add = el('button', { class: 'place add', title: 'Додати адресу', 'aria-label': 'Додати адресу' });
    // Іконка, а не символ «+»: у шрифтах він сидить нижче середини.
    add.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
    add.addEventListener('click', () => showSetup({ mode: 'add' }));
    buttons.push(add);
  }
  // Без scrollIntoView: адреси переносяться на новий рядок (без прокручування вбік), а він прокручував
  // сторінку — щохвилинне оновлення кидало екран угору до списку адрес.
  nav.replaceChildren(...buttons);
}

function renderMain() {
  if (!$('#now')) return;
  const place = currentPlace();
  if (!place) return;
  if (!place.groups.includes(activeGroupByPlace[place.id])) activeGroupByPlace[place.id] = place.groups[0];
  const group = activeGroupByPlace[place.id];
  const ctx = todayContext();

  renderPlaces(ctx);

  $('#shared-banner').hidden = !place.transient;
  if (place.transient) {
    const queue = (place.groups.length > 1 ? 'черги ' : 'чергу ') + place.groups.map(shortGroup).join(', ');
    $('#shared-text').textContent = place.street
      ? `Ви відкрили посилання на адресу ${place.street}, ${place.house} (${queue}).`
      : `Ви відкрили посилання на ${queue}.`;
  }
  const changeLabel = place.transient ? 'Обрати адресу' : 'Змінити адресу';
  $('#change-label').textContent = changeLabel;
  $('#remove').hidden = !!place.transient;
  $('#backup-item').hidden = !places.length;
  if (!places.length) { $('#backup-msg').hidden = true; $('#backup-fallback').hidden = true; }
  renderNotifyButton(place);
  renderAccess();

  // Завжди три рядки однакової висоти (назва, адреса, черга) — щоб сторінка не стрибала між адресами.
  const queue = place.groups.length > 1 ? 'Черги ' + place.groups.map(shortGroup).join(', ') : groupLabel(group);
  $('#group-name').textContent = $('#group-name').title = place.name || queue;
  // Довга вулиця скорочується трьома крапками, а номер будинку видно завжди.
  $('#address').replaceChildren(...(place.street
    ? [el('span', { class: 'street' }, place.street), el('span', {}, ', ' + place.house)]
    : [el('span', {}, 'Адресу не вказано')]));
  $('#address').title = place.street ? `${place.street}, ${place.house}` : '';
  $('#queue').textContent = place.name ? queue : '';

  const tabs = $('#group-tabs');
  tabs.hidden = place.groups.length < 2;
  if (place.groups.length > 1) {
    tabs.replaceChildren(...place.groups.map(g => {
      const b = el('button', { class: 'btn', 'aria-pressed': String(g === group) }, groupLabel(g));
      b.addEventListener('click', () => { activeGroupByPlace[place.id] = g; renderMain(); });
      return b;
    }));
  }

  const today = daySchedule(ctx.now.ymd, ctx.now.weekday, group);
  const tomorrow = daySchedule(ctx.tomorrowYmd, ctx.tomorrowWeekday, group);

  const attention = schedule?.attention?.text || '';
  const suspended = schedulesSuspended(attention);
  $('#attention').hidden = !attention;
  $('#attention').classList.toggle('alert', suspended); // графіки не діють — повідомлення червоним
  // У резервних даних текст пише дзеркало, а не ДТЕК.
  $('#attention-label').textContent = schedule?.meta?.fallback ? '📢 Повідомлення' : '📢 Повідомлення від ДТЕК';
  $('#attention-text').textContent = attention;

  renderNow(today, tomorrow, Math.floor(ctx.nowMinutes / 30), suspended);

  $('#today-title').replaceChildren('Сьогодні, ' + formatDayTitle(ctx.now.ymd), kindBadge(today.kind));
  renderTimeline($('#today'), today, ctx.nowMinutes);
  renderDaySummary($('#today-summary'), today);
  renderPeriods($('#today-list'), today, Math.floor(ctx.nowMinutes / 30));

  $('#tomorrow-title').replaceChildren('Завтра, ' + formatDayTitle(ctx.tomorrowYmd), kindBadge(tomorrow.kind));
  renderTimeline($('#tomorrow'), tomorrow, null);
  renderDaySummary($('#tomorrow-summary'), tomorrow);
  renderPeriods($('#tomorrow-list'), tomorrow, null);
  $('#today').classList.toggle('suspended', suspended);

  const parts = [];
  parts.push(...updatedText(schedule));
  if (schedule?._offline) parts.push('Немає зв’язку — показано збережені дані.');
  $('#updated').textContent = parts.join(' ');
}

/** Коли оновлено графік: дата від ДТЕК, а якщо її немає — час, коли дані отримало дзеркало. */
function updatedText(data) {
  if (data?.fact?.update) return ['Графік ДТЕК оновлено: ' + data.fact.update + '.'];
  const received = new Date(data?.lastUpdated || NaN);
  if (isNaN(received)) return [];
  const { ymd, hour, minute } = kyivParts(received);
  const time = [hour, minute].map(n => String(n).padStart(2, '0')).join(':');
  return [
    `Дані отримано: ${ymd.split('-').reverse().join('.')} ${time}.`,
    data.meta?.fallback ? 'Це резервні дані, час оновлення від ДТЕК невідомий.' : 'Час оновлення від ДТЕК невідомий.',
  ];
}

function askRemove() {
  const p = currentPlace();
  if (!p || p.transient) return;
  $('#confirm-text').textContent = `Видалити адресу «${placeLabel(p)}»?`;
  $('#confirm').hidden = false;
}

function removeCurrent() {
  const p = currentPlace();
  if (!p || p.transient) return;
  places = places.filter(x => x.id !== p.id);
  delete activeGroupByPlace[p.id];
  activeId = places[0]?.id || null;
  savePlaces();
  if (p.notify) syncPushQuietly();
  if (places.length || shared) showMain();
  else showSetup({ mode: 'add' });
}

function kindBadge(kind) {
  // 'none' — без позначки: під шкалою і так написано «Графік ще не опубліковано.»
  if (kind !== 'plan') return '';
  return el('span', { class: 'badge' }, 'плановий графік');
}

/**
 * Чи діють зараз графіки. ДТЕК пише про це лише текстом у повідомленні (kyiv.json → attention.text),
 * напр. «…введені екстрені відключення… Графіки відключень при цьому не діють…».
 */
function schedulesSuspended(text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, ' ');
  return /графік\S*( \S+){0,3} не діють/.test(t) || /екстрен\S* відключен/.test(t);
}

function renderNow(today, tomorrow, slot, suspended = false) {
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
  // Поки графік не діє, картка нейтральна: зелений фон обіцяв би світло, якого може й не бути.
  box.className = 'card now ' + (suspended ? 'suspended' : state || 'unknown');
  const icon = el('div', { class: 'icon' });
  icon.innerHTML = t.icon; // статичні SVG-константи, не дані користувача

  let until = '';
  let next = '';
  if (state === 'none') next = 'Графік для цієї черги не опубліковано';
  else if (end >= all.length) until = state === 'on' ? 'Відключень не заплановано' : '';
  else if (nextState === 'none') {
    until = 'до кінця доби';
    next = 'Графік на завтра ще не опубліковано';
  } else {
    if (state === 'off') until = `Увімкнуть ${end >= 48 ? 'завтра ' : ''}близько ${slotTime(end % 48)}`;
    else until = 'до ' + at(end);
    const label = { on: 'Далі світло', off: 'Далі відключення', maybe: 'Можливе відключення' }[nextState];
    // «Можливе відключення: завтра 02:00–05:30» не влазить у рядок на 360px — тоді лише початок
    const time = nextEnd >= all.length || (nextState === 'maybe' && end >= 48) ? at(end) : `${end >= 48 ? 'завтра ' : ''}${slotTime(end % 48)}–${slotTime(nextEnd % 48)}`;
    if (label) next = `${label}: ${time}`;
  }

  // Рядки завжди ті самі, навіть порожні: висота картки не залежить від стану.
  box.replaceChildren(
    icon,
    el('div', { class: 'state' }, t.title),
    el('div', { class: 'until' }, until),
    el('div', { class: 'next' }, next),
  );
  if (suspended) {
    const note = el('div', { class: 'suspended-note' });
    note.append(el('span', {}, state === 'none' ? 'Графік зараз не діє' : 'Графік не діє · за графіком:'));
    box.prepend(note);
  }
}

/** Підпис «зараз HH:MM» — серединою точно над рискою; упирається в край шкали, лише коли його торкається. */
function positionNowLabel(wrap) {
  const label = wrap.querySelector('.now-time');
  if (!label) return;
  const width = wrap.clientWidth;
  const w = label.offsetWidth;
  const x = (Number(wrap.dataset.nowPct) / 100) * width;
  label.style.left = Math.round(Math.min(Math.max(x - w / 2, 0), Math.max(width - w, 0))) + 'px';
}
// Перераховуємо при будь-якій зміні ширини шкали: поворот телефона, розмір вікна, зміна макета.
const nowLabelObserver = 'ResizeObserver' in window
  ? new ResizeObserver(entries => entries.forEach(e => positionNowLabel(e.target)))
  : null;
if (!nowLabelObserver) window.addEventListener('resize', () => document.querySelectorAll('.timeline-wrap.has-now').forEach(positionNowLabel));

function renderTimeline(container, day, nowMinutes) {
  const nowSlot = nowMinutes === null ? -1 : Math.floor(nowMinutes / 30);
  const cells = day.slots.map((s, i) => el('div', {
    class: 's ' + s + (i < nowSlot ? ' past' : ''), // минулі пів години — блідіші, щоб «зараз» було видно одразу
    title: `${slotTime(i)}–${slotTime(i + 1)}`,
  }));
  container.replaceChildren(...cells);
  const wrap = container.parentElement;
  wrap.querySelector('.now-marker')?.remove();
  wrap.querySelector('.now-time')?.remove();
  wrap.classList.toggle('has-now', nowMinutes !== null);
  if (nowMinutes !== null) {
    const pct = (nowMinutes / 1440) * 100;
    const hhmm = String(Math.floor(nowMinutes / 60)).padStart(2, '0') + ':' + String(Math.floor(nowMinutes % 60)).padStart(2, '0');
    const marker = el('div', { class: 'now-marker', title: 'Зараз ' + hhmm });
    marker.append(el('span', { class: 'now-line' }));
    marker.style.left = pct + '%';
    const label = el('span', { class: 'now-time' }, 'зараз ' + hhmm);
    wrap.dataset.nowPct = String(pct);
    wrap.append(marker, label);
    positionNowLabel(wrap);
    nowLabelObserver?.observe(wrap); // повторний observe того самого елемента нічого не дублює
  }
  const scale = el('div', { class: 'timeline-scale' });
  for (const h of ['00', '06', '12', '18', '24']) scale.append(el('span', {}, h));
  if (container.nextElementSibling?.classList.contains('timeline-scale')) container.nextElementSibling.replaceWith(scale);
  else container.after(scale);
}

/** 17 → «8 год 30 хв»: кількість пів-годинних слотів у години й хвилини. */
function formatDuration(slots) {
  const h = Math.floor(slots / 2), m = (slots % 2) * 30;
  return [h ? h + ' год' : '', m ? m + ' хв' : ''].filter(Boolean).join(' ') || '0 год';
}

/** Підсумок за добу: скільки годин світло є, скільки немає (і скільки можливих відключень, якщо є). */
function renderDaySummary(box, day) {
  if (!box) return;
  const count = s => day.slots.filter(x => x === s).length;
  const on = count('on'), off = count('off'), maybe = count('maybe');
  box.hidden = day.kind === 'none' || on + off + maybe === 0;
  if (box.hidden) { box.replaceChildren(); return; }
  const item = (state, label, n) => {
    const span = el('span', { class: 'sum-item' });
    span.append(el('span', { class: 'dot ' + state }), label + ' ', el('b', {}, formatDuration(n)));
    return span;
  };
  const items = [item('on', 'Світло є', on), item('off', 'Немає', off)];
  if (maybe) items.push(item('maybe', 'Можливо', maybe));
  box.replaceChildren(...items);
}

const PERIOD_LABEL = { on: 'світло є', off: 'світла немає', maybe: 'можливе відключення', none: 'графік не опубліковано' };

/** Увесь день по порядку: і «світло є», і «світла немає». Поточний інтервал виділено, минулі — блідіші. */
function renderPeriods(list, day, nowSlot) {
  list.replaceChildren();
  if (day.kind === 'none') {
    list.append(el('li', { class: 'empty' }, 'Графік ще не опубліковано.'));
    return;
  }
  const periods = toPeriods(day.slots);
  if (!periods.some(p => p.state === 'off' || p.state === 'maybe')) {
    list.append(el('li', { class: 'empty' }, 'Відключень не заплановано 🎉'));
    return;
  }
  for (const p of periods) {
    const current = nowSlot !== null && nowSlot >= p.from && nowSlot < p.to;
    const past = nowSlot !== null && p.to <= nowSlot;
    const li = el('li', { class: p.state + (current ? ' current' : '') + (past ? ' past' : '') });
    const label = el('span', { class: 'label' }, PERIOD_LABEL[p.state] || '');
    if (current) label.append(el('span', { class: 'now-tag' }, 'зараз'));
    li.append(el('span', { class: 'dot ' + p.state }), el('span', { class: 't' }, `${slotTime(p.from)} – ${slotTime(p.to)}`), label);
    list.append(li);
  }
}

/** Посилання на адресу: черга(и) + вулиця/будинок (особиста назва адреси не передається). */
function shareUrl(place) {
  const params = new URLSearchParams({ g: place.groups.map(shortGroup).join(',') });
  if (place.street && place.house) {
    params.set('s', place.street);
    params.set('h', place.house);
  }
  return location.origin + location.pathname + '?' + params.toString();
}

function shareText(place) {
  const groups = place.groups.map(shortGroup).join(', ');
  const queue = (place.groups.length > 1 ? 'черги ' : 'черга ') + groups;
  return place.street
    ? `Графік відключень світла: ${place.street}, ${place.house} (${queue})`
    : `Графік відключень світла: ${queue}`;
}

/**
 * На телефоні — системне меню «Поділитися»; на комп'ютері — копіювання в буфер;
 * якщо буфер недоступний — поле з посиланням для ручного копіювання. Підтвердження — рядком під заголовком.
 */
async function shareOrCopy({ title, text, url, copiedMsg = 'Посилання скопійовано ✓', copiedSticky = false,
  say = showNotifyMsg, fallback = '#share-fallback' }) {
  $(fallback).hidden = true;
  if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
    try {
      // iOS: пункт «Скопіювати» в меню «Поділитися» бере лише text і відкидає url — тому там посилання йде в кінці тексту.
      await navigator.share(isIos && text ? { title, text: text + '\n' + url } : { title, text, url });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return; // користувач закрив меню — нічого не робимо
      // інша помилка — пробуємо скопіювати
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    say(copiedMsg, copiedSticky);
  } catch {
    const box = $(fallback);
    box.hidden = false;
    box.value = url;
    box.focus();
    box.select();
    say('Скопіюйте посилання з поля нижче.', true);
  }
}

async function share() {
  const place = currentPlace();
  if (!place) return;
  await shareOrCopy({ title: 'Світло — графік відключень', text: shareText(place), url: shareUrl(place) });
}

/* ---------- backup / restore ---------- */

function b64uEncodeText(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecodeText(s) {
  return new TextDecoder().decode(b64uToBytes(s));
}

/** Посилання з усіма збереженими адресами (назва, вулиця, будинок, черги). Сповіщення й код не входять. */
function backupUrl() {
  const data = { v: 1, p: places.map(p => ({
    ...(p.name ? { n: p.name } : {}),
    ...(p.street ? { s: p.street, h: p.house } : {}),
    g: p.groups.map(shortGroup),
  })) };
  return location.origin + location.pathname + '?backup=' + b64uEncodeText(JSON.stringify(data));
}

/** Розбирає ?backup=…; повертає масив адрес або null, якщо посилання пошкоджене. */
function parseBackup(raw) {
  try {
    const data = JSON.parse(b64uDecodeText(raw));
    if (!data || !Array.isArray(data.p)) return null;
    const list = data.p.slice(0, MAX_PLACES).map(e => {
      const groups = (Array.isArray(e.g) ? e.g : []).map(normalizeGroup).filter(Boolean).slice(0, 4);
      if (!groups.length) return null;
      const entry = { name: String(e.n || '').trim().slice(0, 24), groups };
      const street = String(e.s || '').trim().slice(0, 120);
      const house = String(e.h || '').trim().slice(0, 40);
      if (street && house) Object.assign(entry, { street, house });
      return entry;
    }).filter(Boolean);
    return list.length ? list : null;
  } catch {
    return null;
  }
}

function samePlace(a, b) {
  return a.street ? (a.street === b.street && a.house === b.house) : (!b.street && a.groups.join() === b.groups.join());
}

async function backup() {
  if (!places.length) return;
  await shareOrCopy({
    title: 'Світло — резервна копія адрес',
    text: `Резервна копія адрес для «Світло» (${places.length}). Відкрийте посилання, щоб відновити адреси на будь-якому телефоні.`,
    url: backupUrl(),
    copiedMsg: 'Посилання резервної копії скопійовано ✓ Збережіть його в нотатках або надішліть собі — з ним можна відновити всі адреси.',
    copiedSticky: true,
    say: text => { const msg = $('#backup-msg'); msg.textContent = text; msg.hidden = !text; },
    fallback: '#backup-fallback',
  });
}

function showRestore(list) {
  stopCycle();
  nowLabelObserver?.disconnect(); // старі шкали зникають разом з екраном
  app.replaceChildren(document.getElementById('tpl-restore').content.cloneNode(true));
  renderThemeSwitches();
  const ul = $('#restore-list');
  let free = MAX_PLACES - places.length;
  const plan = list.map(entry => {
    const existing = places.find(p => samePlace(entry, p));
    const action = existing ? 'exists' : (free-- > 0 ? 'add' : 'full');
    return { entry, existing, action };
  });
  for (const { entry, action } of plan) {
    const li = el('li', { class: action });
    const title = entry.name || (entry.street ? `${streetShort(entry.street)}, ${entry.house}` : entry.groups.map(groupLabel).join(', '));
    const sub = [entry.street ? `${entry.street}, ${entry.house}` : '', entry.groups.map(groupLabel).join(', ')].filter(Boolean).join(' · ');
    li.append(el('strong', {}, title), el('span', {}, sub));
    if (action === 'exists') li.append(el('em', {}, 'вже є'));
    if (action === 'full') li.append(el('em', {}, `не поміститься — максимум ${MAX_PLACES} адрес`));
    ul.append(li);
  }
  const toAdd = plan.filter(x => x.action === 'add' || (x.action === 'exists' && x.entry.name && !x.existing.name));
  const yes = $('#restore-yes');
  yes.disabled = !toAdd.length;
  if (!toAdd.length) $('#restore-note').hidden = false;

  const finish = () => {
    if (location.search) history.replaceState(null, '', location.pathname);
    showMain();
  };
  $('#restore-no').addEventListener('click', finish);
  yes.addEventListener('click', () => {
    let added = 0;
    let firstId = null;
    for (const { entry, existing, action } of plan) {
      if (action === 'add') {
        const id = newId();
        places.push({ ...entry, id });
        firstId = firstId || id;
        added++;
      } else if (action === 'exists' && entry.name && !existing.name) {
        existing.name = entry.name;
      }
    }
    if (firstId) activeId = firstId;
    savePlaces();
    finish();
    showNotifyMsg(added ? `Відновлено адрес: ${added}.` : 'Назви адрес оновлено.');
  });
}

/* ---------- lifecycle ---------- */

/*
 * Цикл оновлення: поки сторінка відкрита й видима — раз на хвилину перевіряємо нові дані
 * і перераховуємо «зараз». Коли вкладку згорнуто — нічого не робимо; при поверненні — одразу оновлюємо.
 */

function startCycle() {
  stopCycle();
  if (document.hidden || !$('#now')) return;
  nextRefreshAt = Date.now() + REFRESH_MS;
  cycleTimer = setTimeout(runCycle, REFRESH_MS);
  countdownTimer = setInterval(updateCountdown, 1000);
  restartBar();
  updateCountdown();
}

function stopCycle() {
  clearTimeout(cycleTimer);
  clearInterval(countdownTimer);
  cycleTimer = countdownTimer = null;
}

async function runCycle() {
  stopCycle();
  flushPendingPush();
  recheckPlaces();
  await refresh();
  renderMain();
  startCycle();
}

async function refresh() {
  refreshing = true;
  updateCountdown();
  let ok = false;
  try { ok = await fetchSchedule(); } catch { /* лишаємо попередні дані */ }
  lastCheck = { at: Date.now(), ok };
  refreshing = false;
}

function restartBar() {
  const bar = $('#refresh-bar span');
  if (!bar) return;
  bar.style.animation = 'none';
  void bar.offsetWidth; // перезапуск CSS-анімації
  bar.style.animation = `refresh-fill ${REFRESH_MS}ms linear forwards`;
}

function updateCountdown() {
  const text = $('#refresh-text');
  if (!text) return;
  if (refreshing) { text.textContent = 'Оновлюємо…'; return; }
  const secs = Math.max(0, Math.ceil((nextRefreshAt - Date.now()) / 1000));
  const p = kyivParts(new Date(lastCheck.at || Date.now()));
  const at = String(p.hour).padStart(2, '0') + ':' + String(p.minute).padStart(2, '0');
  text.textContent = lastCheck.ok
    ? `Оновлено о ${at} · наступне через ${secs} с`
    : `Немає зв’язку · наступна спроба через ${secs} с`;
}

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  if (!$('#now')) return;
  if (document.hidden) { stopCycle(); return; }
  if (hiddenAt && Date.now() - hiddenAt >= RESUME_FIRST_MS) resumeOnFirstPlace();
  checkForUpdate();
  recheckPlaces();
  runCycle();
});

/*
 * Оновлення сайту. iPhone, повертаючи застосунок із фону, не перезавантажує сторінку, тож перевіряємо
 * новий sw.js самі. Коли нова версія стала активною (skipWaiting + clients.claim), один раз
 * перезавантажуємося — але лише на головному екрані, щоб не збити введення адреси.
 */
function checkForUpdate() {
  navigator.serviceWorker?.getRegistration().then(r => r?.update()).catch(() => {});
}

// Не частіше ніж раз на 2 хв: одразу після публікації сервери Cloudflare якийсь час віддають то старий, то новий
// sw.js, і кожна перевірка бачила «нову» версію — сторінка перезавантажувалась по колу («Завантаження…» щосекунди).
const UPDATE_RELOAD_GAP_MS = 2 * 60 * 1000;
const SS_UPDATE_RELOAD = 'svitlo.updateReloadAt';
let reloadOnUpdate = false;
function watchForUpdates() {
  if (!navigator.serviceWorker?.controller) return; // перше встановлення — сторінка й так свіжа
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadOnUpdate) return;
    reloadOnUpdate = true;
    if (!$('#now')) return; // не на головному екрані — нова версія буде з наступного відкриття
    let last = 0;
    try { last = Number(sessionStorage.getItem(SS_UPDATE_RELOAD)) || 0; } catch { /* приватний режим */ }
    if (Date.now() - last < UPDATE_RELOAD_GAP_MS) return; // щойно перезавантажувались — нова версія з наступного відкриття
    try { sessionStorage.setItem(SS_UPDATE_RELOAD, String(Date.now())); } catch { /* приватний режим */ }
    location.reload();
  });
}

async function init() {
  applyTheme(currentTheme());
  loadPlaces();

  const query = new URLSearchParams(location.search);
  const restoreList = query.has('backup') ? parseBackup(query.get('backup')) : null;
  if (query.has('backup') && !restoreList) history.replaceState(null, '', location.pathname); // пошкоджене посилання
  const fromNotification = query.get('p');
  if (fromNotification && places.some(p => p.id === fromNotification)) {
    activeId = fromNotification;
    savePlaces();
    history.replaceState(null, '', location.pathname);
  }
  const urlGroups = (query.get('g') || '').split(',').map(normalizeGroup).filter(Boolean).slice(0, 4);
  const urlStreet = (query.get('s') || '').trim().slice(0, 120);
  const urlHouse = (query.get('h') || '').trim().slice(0, 40);
  if (urlGroups.length) {
    const saved = urlStreet && urlHouse
      ? places.find(p => p.street === urlStreet && p.house === urlHouse)
      : (places.find(p => !p.street && p.groups.join() === urlGroups.join())
        || places.find(p => p.groups.join() === urlGroups.join()));
    if (saved) {
      activeId = saved.id;
      savePlaces();
      history.replaceState(null, '', location.pathname);
    } else {
      shared = { id: 'shared', name: '', groups: urlGroups, transient: true };
      if (urlStreet && urlHouse) Object.assign(shared, { street: urlStreet, house: urlHouse });
    }
  }

  try {
    lastCheck = { at: Date.now(), ok: await fetchSchedule() };
  } catch {
    app.replaceChildren(el('p', { class: 'loading' }, 'Не вдалося завантажити графік. Перевірте інтернет і оновіть сторінку.'));
    return;
  }

  if (restoreList) showRestore(restoreList);
  else showMain();

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    watchForUpdates();
    navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(() => {});
  }
  checkPushOnStart().catch(() => {});
  recheckPlaces();
}

init();
