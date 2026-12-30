// svitlo-push: сповіщення за 30 хв до зміни стану світла і в момент зміни для адрес із сайту «Світло».
//   fetch     — POST /code: перевірка коду доступу; POST /sync: підписка браузера і список адрес зі сповіщеннями.
//   GET /lookup, /streets, /houses — актуальна черга й підказки адрес із публічного API YASNO (див. «адреси»).
//   scheduled — у хвилини біля межі півгодини рахує, кому змінюється стан (за 30 хв і щойно), і надсилає Web Push;
//               раз на годину (cron RECHECK_CRON) уточнює в YASNO черги адрес зі сповіщеннями.
import { importVapidKey, sendPush, b64uToBytes } from './webpush.js';
import { kyivParts, addDaysYmd, slotTime, indexFacts, daySchedule, schedulesSuspended } from './schedule.js';

const SCHEDULE_URL = 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/kyiv.json';
const LEAD_MIN = 30;        // попереджаємо за 30 хв
const CATCH_UP_MIN = 10;    // якщо не встигли (ліміти) — дошлемо протягом наступних 10 хв
const MAX_PLACES = 5;
const RECHECK_CRON = '20 * * * *'; // має збігатися з другим записом crons у wrangler.toml
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/') return new Response('svitlo-push ok', { headers: cors || {} });
    // Лише для локальної перевірки (DEV_ROUTES=1 у .dev.vars): запуск розсилки на довільний момент часу.
    if (env.DEV_ROUTES === '1' && url.pathname === '/__dev/run') {
      return json(await runNotifications(env, new Date(url.searchParams.get('at') || Date.now())));
    }
    const routes = request.method === 'POST' ? { '/sync': handleSync, '/code': handleCode }
      : request.method === 'GET' ? { '/lookup': handleLookup, '/streets': handleStreets, '/houses': handleHouses } : {};
    if (routes[url.pathname]) {
      if (!cors) return json({ error: 'origin not allowed' }, 403);
      if (!(await allowedRate(request, env, url.pathname))) return json({ error: 'rate limit' }, 429, { ...cors, 'Retry-After': '60' });
      try {
        return json(await routes[url.pathname](request, env, url), 200, cors);
      } catch (err) {
        return json({ error: err.message }, err.status || 500, cors);
      }
    }
    return new Response('not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    const job = event.cron === RECHECK_CRON ? recheckQueues : runNotifications;
    ctx.waitUntil(job(env, new Date(event.scheduledTime)).then(r => console.log(JSON.stringify(r))));
  },
};

/* ---------- POST /sync ---------- */

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/**
 * Обмеження частоти з однієї IP-адреси (Cloudflare Rate Limiting, лічильник на кожну локацію Cloudflare):
 * /code — щоб не підбирали коди, /sync — щоб не навантажували базу й не розсилали тестові сповіщення,
 * /lookup, /streets, /houses — щоб наш сервер не став проксі для масового вивантаження YASNO.
 * Без прив'язки (тести) — не обмежуємо.
 */
async function allowedRate(request, env, path) {
  const limiter = path === '/code' ? env.CODE_LIMITER : path === '/sync' ? env.SYNC_LIMITER : env.LOOKUP_LIMITER;
  if (!limiter) return true;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { success } = await limiter.limit({ key: path + ':' + ip });
  return success;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) return null;
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}

function validSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1000) return false;
  let u;
  try { u = new URL(sub.endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || !PUSH_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) return false;
  try {
    return b64uToBytes(sub.keys?.p256dh || '').length === 65 && b64uToBytes(sub.keys?.auth || '').length === 16;
  } catch { return false; }
}

function cleanPlace(p) {
  if (!p || typeof p.id !== 'string' || !/^[a-z0-9]{1,32}$/i.test(p.id)) throw new HttpError(400, 'bad place id');
  const groups = Array.isArray(p.groups) ? p.groups.filter(g => typeof g === 'string' && /^GPV\d{1,2}\.\d$/.test(g)).slice(0, 4) : [];
  if (!groups.length) throw new HttpError(400, 'bad groups');
  const text = (v, max) => String(v || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
  const label = text(p.label, 40) || 'Адреса';
  // Вулиця й будинок — щоб сервер сам уточнював чергу в YASNO (recheckQueues). Без них (черга вручну) — не перевіряємо.
  const street = text(p.street, 120), house = text(p.house, 40);
  return { id: p.id, label, groups: ',' + groups.join(',') + ',', street: street && house ? street : null, house: street && house ? house : null };
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 8000) throw new HttpError(413, 'too large');
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'bad json'); }
}

/** Код доступу: регістр, пробіли й дефіси не важливі. */
export function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function hashCode(code) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('svitlo:' + normalizeCode(code)));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Повертає hash дійсного коду або кидає 403. */
async function requireCode(env, code) {
  const normalized = normalizeCode(code);
  if (normalized.length < 6 || normalized.length > 32) throw new HttpError(403, 'code');
  const hash = await hashCode(normalized);
  const row = await env.DB.prepare('SELECT revoked_at FROM codes WHERE code_hash = ?').bind(hash).first();
  if (!row || row.revoked_at) throw new HttpError(403, 'code');
  return hash;
}

async function handleCode(request, env) {
  const data = await readJson(request);
  await requireCode(env, data.code);
  return { ok: true };
}

async function handleSync(request, env) {
  const data = await readJson(request);
  const sub = data.subscription;
  if (!validSubscription(sub)) throw new HttpError(400, 'bad subscription');
  const places = (Array.isArray(data.places) ? data.places : []).slice(0, MAX_PLACES).map(cleanPlace);
  // Вимкнути сповіщення можна завжди; увімкнути — лише з дійсним кодом.
  const codeHash = places.length ? await requireCode(env, data.code) : null;

  const db = env.DB;
  const ids = places.map(p => p.id);
  const stmts = [
    ids.length
      ? db.prepare(`DELETE FROM watches WHERE endpoint = ? AND place_id NOT IN (${ids.map(() => '?').join(',')})`).bind(sub.endpoint, ...ids)
      : db.prepare('DELETE FROM watches WHERE endpoint = ?').bind(sub.endpoint),
    ...places.map(p => db.prepare(
      `INSERT INTO watches (endpoint, p256dh, auth, place_id, label, groups, street, house, code_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint, place_id) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label,
         code_hash = excluded.code_hash, street = excluded.street, house = excluded.house,
         -- Та сама адреса, а сервер щойно звірив чергу з YASNO — лишаємо його чергу (телефон міг не встигнути уточнити свою).
         groups = CASE WHEN watches.street IS excluded.street AND watches.house IS excluded.house AND watches.checked_at > ?
                       THEN watches.groups ELSE excluded.groups END,
         checked_at = CASE WHEN watches.street IS excluded.street AND watches.house IS excluded.house THEN watches.checked_at END`
    ).bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, p.id, p.label, p.groups, p.street, p.house, codeHash, Date.now(),
      Date.now() - RECHECK_AGE_MS)),
  ];
  await db.batch(stmts);

  const result = { ok: true, places: places.length };
  const confirm = places.find(p => p.id === data.confirm);
  if (confirm) {
    const vapid = await vapidFromEnv(env);
    result.confirm = await sendPush(
      { endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      { title: `🔔 ${confirm.label}: сповіщення увімкнено`, body: 'Попередимо за 30 хвилин до вимкнення і появи світла та ще раз у момент зміни.', tag: 'confirm-' + confirm.id, url: './?p=' + confirm.id },
      vapid, { ttl: 600, urgency: 'normal' },
    );
  }
  return result;
}

async function vapidFromEnv(env) {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC) throw new HttpError(500, 'VAPID keys are not configured');
  return { publicKey: env.VAPID_PUBLIC, subject: env.VAPID_SUBJECT, privateKey: await importVapidKey(env.VAPID_PRIVATE_JWK), jwtCache: new Map() };
}

/* ---------- адреси: актуальна черга з YASNO ---------- */
// Довідник адрес на сайті збирається з ДТЕК вручну й застаріває: ДТЕК переводить будинки в інші черги.
// YASNO (той самий ДТЕК для побутових клієнтів) має публічний API з актуальною чергою — питаємо його
// через наш сервер (браузеру він не дозволяє запити з чужих сайтів). Адресу ніде не зберігаємо.
// Будинок з кількома вводами («24 ввод 1», «24 ввод 2») — як у ДТЕК: один будинок, черги всіх вводів.

const YASNO_API = 'https://app.yasno.ua/api/blackout-service/public/shutdowns/addresses/v2';
const YASNO_KYIV = { regionId: '25', dsoId: '902' };
// Власний кеш відповідей YASNO в D1 (кеш Cloudflare для fetch на workers.dev не працює): скільки б телефонів
// не питали одну адресу, до YASNO йде один запит за TTL. id вулиць і будинків змінюються рідко, але змінюються (30.12.2026 YASNO перенумерував
// базу), тому тримаємо їх добу, а якщо за ними нічого не знайшлось — шукаємо заново (див. lookupGroups).
const HOUR_MS = 60 * 60 * 1000;
const YASNO_TTL = { '/streets': 24 * HOUR_MS, '/houses': 24 * HOUR_MS, '/group': 3 * HOUR_MS };
const YASNO_ID_RETRY_MS = 3 * HOUR_MS;    // за збереженими id нічого не знайшлось — беремо не старіші за це
const YASNO_STALE_GROUP_MS = 12 * HOUR_MS; // YASNO недоступний: старішу чергу не видаємо за актуальну
const YASNO_CACHE_VERSION = '#2';         // змінити, щоб не використовувати все збережене раніше
const YASNO_COOLDOWN_MS = 30 * 60 * 1000; // YASNO відповів 403/429 чи сторінкою захисту від ботів — пауза
const INPUT_SUFFIX = /\s*ввод\s*\d+\s*$/i;
const LATIN_TO_CYR = { a: 'а', b: 'б', v: 'в', g: 'г', d: 'д', e: 'е' };

export const normStreet = s => String(s).toLowerCase().replace(/[’ʼ`´]/g, "'").replace(/[.,()]/g, ' ').replace(/\s+/g, ' ').trim();
// Номер будинку для порівняння: ДТЕК пише «26/К.2», YASNO — «26/К2», тож крапки й пробіли ігноруємо.
export const normHouse = s => String(s).toLowerCase().replace(/[\s.]+/g, '').replace(/[‐‑‒–—]/g, '-').replace(/[abvgde]/g, c => LATIN_TO_CYR[c]);
const houseBase = value => String(value).replace(INPUT_SUFFIX, '');

const cleanList = data => (Array.isArray(data) ? data.filter(x => x && Number.isFinite(x.id) && typeof x.value === 'string') : data);

/**
 * Запит до YASNO через кеш у D1. Якщо YASNO нас обмежує (403/429 або HTML-сторінка захисту замість JSON) —
 * 30 хв не звертаємось до нього взагалі: віддаємо збережене (чергу — не старішу за 12 год) або 503, і сайт
 * працює за довідником. «Не знайдено» (404) — не збій: повертаємо null, щоб шукати адресу заново.
 */
async function yasno(env, path, params, maxAge = Infinity) {
  const url = new URL(YASNO_API + path);
  const all = { ...YASNO_KYIV, ...params };
  for (const k of Object.keys(all).sort()) url.searchParams.set(k, all[k]);
  const key = path + url.search + YASNO_CACHE_VERSION;
  const db = env.DB;
  const now = Date.now();
  const cached = await db.prepare('SELECT body, fetched_at FROM yasno_cache WHERE key = ?').bind(key).first();
  if (cached && now - cached.fetched_at < Math.min(YASNO_TTL[path], maxAge)) return cleanList(JSON.parse(cached.body));
  const stale = () => {
    if (cached && (path !== '/group' || now - cached.fetched_at < YASNO_STALE_GROUP_MS)) return cleanList(JSON.parse(cached.body));
    throw new HttpError(503, 'yasno unavailable');
  };
  const pause = await db.prepare("SELECT value FROM meta WHERE key = 'yasno_pause_until'").first();
  if (pause && Number(pause.value) > now) return stale();

  let res, data;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch (err) {
    console.warn('yasno fetch', err.message);
    return stale(); // мережева помилка — без паузи, спробуємо наступного разу
  }
  if (res.status === 404) {
    const problem = await res.json().catch(() => null);
    if (problem?.code === 'EntryNotFound') return null;
  }
  if (res.ok) {
    try { data = await res.json(); } catch { data = undefined; } // HTML замість JSON — сторінка захисту від ботів
  }
  if (data === undefined) {
    if (res.status === 403 || res.status === 429 || res.ok) {
      await db.prepare("INSERT INTO meta (key, value) VALUES ('yasno_pause_until', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .bind(String(now + YASNO_COOLDOWN_MS)).run();
      console.warn('yasno blocked us, pausing', res.status);
    }
    return stale();
  }
  await db.prepare('INSERT INTO yasno_cache (key, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at')
    .bind(key, JSON.stringify(data), now).run();
  return cleanList(data);
}

function param(url, name, max, min = 1) {
  const v = String(url.searchParams.get(name) || '').replace(/[\u0000-\u001f]/g, '').trim();
  if (v.length < min || v.length > max) throw new HttpError(400, 'bad ' + name);
  return v;
}

/** Вулиця YASNO з тією ж назвою, що й у довіднику ДТЕК («просп. Берестейський»), або null. */
async function findStreet(env, name, maxAge) {
  const want = normStreet(name);
  const core = name.replace(/^\S+\.\s*/, ''); // без «вул.», якщо за повною назвою не знайшлось
  for (const query of core && core !== name ? [name, core] : [name]) {
    const hit = (await yasno(env, '/streets', { query }, maxAge) || []).find(x => normStreet(x.value) === want);
    if (hit) return hit;
  }
  return null;
}

/**
 * Будинок і всі його вводи. Пошук YASNO — за підрядком і не більше 20 результатів, тож пробуємо по черзі:
 * номер як є, без крапок і пробілів («26/К.2» → «26/К2»), лише числову частину («26»).
 */
async function findHouses(env, streetId, house, maxAge) {
  const want = normHouse(house);
  const queries = [...new Set([house, house.replace(/[\s.]+/g, ''), (house.match(/^\d+/) || [house])[0]])];
  for (const query of queries) {
    const hits = (await yasno(env, '/houses', { streetId, query }, maxAge) || []).filter(x => normHouse(houseBase(x.value)) === want);
    if (hits.length) return hits;
  }
  return [];
}

const groupCode = g => (Number.isInteger(g?.group) && Number.isInteger(g?.subgroup) ? `GPV${g.group}.${g.subgroup}` : null);
const byGroup = (a, b) => {
  const [a1, a2] = a.slice(3).split('.').map(Number), [b1, b2] = b.slice(3).split('.').map(Number);
  return a1 - b1 || a2 - b2;
};

/** Одна спроба: { groups, complete }; complete = false, якщо вулицю, будинок чи якийсь ввід не знайдено. */
async function tryLookup(env, streetName, house, maxAge) {
  const street = await findStreet(env, streetName, maxAge);
  const houses = street ? (await findHouses(env, street.id, house, maxAge)).slice(0, 6) : [];
  const found = [];
  for (const h of houses) found.push(await yasno(env, '/group', { streetId: street.id, houseId: h.id })); // по черзі, не пачкою
  const groups = [...new Set(found.map(groupCode).filter(Boolean))].sort(byGroup);
  return { groups, complete: found.length > 0 && !found.includes(null) };
}

/**
 * Актуальні черги адреси з YASNO (['GPV1.1', 'GPV33.1']) або null, якщо YASNO її не знає.
 * Не знайшлось за збереженими id — можливо, YASNO їх змінив: один раз шукаємо вулицю й будинок заново.
 */
export async function lookupGroups(env, streetName, house) {
  let result = await tryLookup(env, streetName, house);
  if (!result.complete) result = await tryLookup(env, streetName, house, YASNO_ID_RETRY_MS);
  return result.groups.length ? result.groups : null;
}

/** GET /lookup?street=&house= → { groups: ['GPV1.1'] } або { groups: null }, якщо YASNO адреси не знає. */
async function handleLookup(request, env, url) {
  return { groups: await lookupGroups(env, param(url, 'street', 120), param(url, 'house', 40)) };
}

/* ---------- перевірка черг адрес зі сповіщеннями ---------- */
// ДТЕК переводить будинки в інші черги; телефон уточнює чергу, лише коли сайт відкрито. Тому сервер сам
// перевіряє адреси зі сповіщеннями (вулиця й будинок приходять із /sync) — кожну раз на 6 год — і, якщо черга
// змінилась, оновлює її для розсилки та повідомляє людину. Запуск щогодини, але за раз — кілька адрес,
// найдавніше перевірені першими, з паузою між ними: запити до YASNO розподілені по добі, без сплесків.

const RECHECK_AGE_MS = 6 * HOUR_MS;   // 4 рази на добу
const RECHECK_PER_RUN = 3;
const RECHECK_GAP_MS = 1000;          // пауза між адресами

export async function recheckQueues(env, now = new Date()) {
  const db = env.DB;
  const due = (await db.prepare(
    `SELECT street, house, MIN(COALESCE(checked_at, 0)) AS checked FROM watches
     WHERE street IS NOT NULL AND house IS NOT NULL AND COALESCE(checked_at, 0) < ?
     GROUP BY street, house ORDER BY checked LIMIT ?`
  ).bind(now.getTime() - RECHECK_AGE_MS + 60000, RECHECK_PER_RUN).all()).results;
  const result = { checked: 0, changed: 0, notified: 0, failed: 0 };
  let vapid = null;
  for (const [i, { street, house }] of due.entries()) {
    if (i) await new Promise(r => setTimeout(r, RECHECK_GAP_MS));
    let groups;
    try { groups = await lookupGroups(env, street, house); } catch (err) { result.failed++; console.warn('recheck', err.message); continue; }
    result.checked++;
    const stamp = db.prepare('UPDATE watches SET checked_at = ? WHERE street = ? AND house = ?').bind(now.getTime(), street, house);
    if (!groups) { await stamp.run(); continue; } // YASNO адреси не знає — лишаємо чергу з телефона
    const value = ',' + groups.join(',') + ',';
    const rows = (await db.prepare(
      `SELECT w.rowid AS id, w.endpoint, w.p256dh, w.auth, w.place_id, w.label, w.groups
       FROM watches w JOIN codes c ON c.code_hash = w.code_hash AND c.revoked_at IS NULL
       WHERE w.street = ? AND w.house = ? AND w.groups <> ?`
    ).bind(street, house, value).all()).results;
    await db.batch([
      db.prepare('UPDATE watches SET groups = ? WHERE street = ? AND house = ?').bind(value, street, house),
      stamp,
    ]);
    if (!rows.length) continue;
    result.changed += rows.length;
    vapid = vapid || await vapidFromEnv(env);
    const short = g => g.split(',').filter(Boolean).map(x => x.replace(/^GPV/, '')).join(', ');
    for (const row of rows) {
      try {
        const status = await sendPush(row, {
          title: `🔄 ${row.label}: змінилась черга`,
          body: `Тепер черга ${short(value)} (була ${short(row.groups)}). Сповіщення надсилаємо вже за новою.`,
          tag: 'queue-' + row.place_id, url: './?p=' + row.place_id,
        }, vapid, { ttl: 12 * 3600, urgency: 'normal' });
        if (status >= 200 && status < 300) result.notified++;
        else if (status === 404 || status === 410) await db.prepare('DELETE FROM watches WHERE endpoint = ?').bind(row.endpoint).run();
      } catch (err) { console.warn('recheck push', err.message); }
    }
  }
  await db.prepare('DELETE FROM yasno_cache WHERE fetched_at < ?').bind(now.getTime() - 8 * 24 * HOUR_MS).run(); // старий кеш
  return result;
}

/** GET /streets?q= → { streets: [...] } — підказки для вулиць, яких немає в довіднику. */
async function handleStreets(request, env, url) {
  const list = await yasno(env, '/streets', { query: param(url, 'q', 80, 2) });
  return { streets: [...new Set(list.map(x => x.value))].slice(0, 20) };
}

/** GET /houses?street=&q= → { houses: [...] } — номери будинків вулиці (вводи об'єднано). */
async function handleHouses(request, env, url) {
  const name = param(url, 'street', 120), query = param(url, 'q', 40, 0);
  const find = async maxAge => {
    const street = await findStreet(env, name, maxAge);
    return street ? await yasno(env, '/houses', { streetId: street.id, query }, maxAge) || [] : [];
  };
  let list = await find();
  if (!list.length) list = await find(YASNO_ID_RETRY_MS); // id вулиці міг змінитися
  const houses = [...new Set(list.map(x => houseBase(x.value)))];
  return { houses: houses.sort((a, b) => a.localeCompare(b, 'uk', { numeric: true })) };
}

/* ---------- розсилка за розкладом ---------- */
// Дві події на кожну межу півгодини: «за 30 хв» (lead) і «зараз» (now). Кожна має власний ключ у runs
// і власну колонку в watches, бо в одну хвилину збігаються «зараз» для xx:00 і «за 30 хв» для xx:30.

const LAST_COLUMN = { lead: 'last_key', now: 'last_now_key' };
const yesterdayWeekday = w => (w + 5) % 7 + 1;
const slotKey = (ymd, k) => `${ymd}/${String(k).padStart(2, '0')}`;

/**
 * Межа, про яку час попередити за 30 хв, або null. k — індекс слота в парі днів [day, day+1]
 * (0..48, 48 = 00:00 наступного дня).
 */
export function dueBoundary(now) {
  const p = kyivParts(now);
  const nowMin = p.hour * 60 + p.minute;
  const k = Math.floor((nowMin + LEAD_MIN) / 30);
  const minutesUntil = k * 30 - nowMin;
  if (minutesUntil <= LEAD_MIN - CATCH_UP_MIN || minutesUntil > LEAD_MIN) return null;
  const key = k >= 48 ? slotKey(addDaysYmd(p.ymd, 1), 0) : slotKey(p.ymd, k);
  return { type: 'lead', k, day: { ymd: p.ymd, weekday: p.weekday }, ttl: minutesUntil * 60, key };
}

/** Межа, яка щойно настала (протягом CATCH_UP_MIN хв), — для сповіщення «зараз», або null. */
export function nowBoundary(now) {
  const p = kyivParts(now);
  const nowMin = p.hour * 60 + p.minute;
  const since = nowMin % 30;
  if (since >= CATCH_UP_MIN) return null;
  const slot = Math.floor(nowMin / 30);
  const key = slotKey(p.ymd, slot) + '/now';
  // Північ: попередній слот — останній учорашній, тож рахуємо від учорашнього дня (k = 48).
  const day = slot === 0 ? { ymd: addDaysYmd(p.ymd, -1), weekday: yesterdayWeekday(p.weekday) } : { ymd: p.ymd, weekday: p.weekday };
  return { type: 'now', k: slot === 0 ? 48 : slot, day, ttl: (CATCH_UP_MIN - since) * 60, key };
}

const EMOJI = { off: '🔌', on: '💡', maybe: '⚠️' };

/**
 * Текст сповіщення для зміни стану адреси на межі k, або null, якщо повідомляти нічого.
 * mode 'lead' — «о 18:00 вимкнуть світло», 'now' — «зараз мають вимкнути світло».
 */
export function describeChange(states, k, label, approximate, mode = 'lead') {
  const before = states[k - 1], after = states[k];
  if (before === after || before === 'none' || after === 'none') return null;
  const at = slotTime(k);
  const soon = mode === 'now';
  let end = k;
  while (end < states.length && states[end] === after) end++;
  const until = end >= states.length ? '' : slotTime(end);
  let title, body;
  if (after === 'off') {
    title = soon ? 'зараз мають вимкнути світло' : `о ${at} вимкнуть світло`;
    body = until ? `За графіком світла не буде до ${until}.` : 'За графіком ДТЕК.';
  } else if (after === 'on') {
    title = soon ? "зараз має з'явитися світло" : `о ${at} має з'явитися світло`;
    body = until ? `За графіком світло буде до ${until}.` : 'За графіком ДТЕК.';
  } else if (before === 'on') {
    title = soon ? 'зараз можливе відключення' : `о ${at} можливе відключення`;
    body = until ? `Можливе відключення до ${until}.` : 'За графіком ДТЕК.';
  } else {
    title = soon ? "зараз світло може з'явитися" : `о ${at} світло може з'явитися`;
    body = until ? `Можлива поява світла, орієнтовно до ${until} — можливі відключення.` : 'За графіком ДТЕК.';
  }
  if (approximate) body += ' Орієнтовно, за тижневим графіком.';
  return { title: `${EMOJI[after]} ${label}: ${title}`, body };
}

const AUTO_LABEL = /^Черга \d+\.\d+(, Черга \d+\.\d+)*$/; // адреса без назви: сайт підписує її чергами
const CHANGE_ORDER = ['🔌', '⚠️', '💡']; // якщо в одну хвилину зміни різні — у заголовку найважливіша

/**
 * Сповіщення для адреси на межі k: { title, body, groups } або null, якщо жодна черга не змінюється.
 * queues — [{ group: 'GPV6.1', states, approximate }]. Одна черга — звичайний текст. Кілька — кожну рахуємо
 * окремо й називаємо в тексті: «🔌 Дім, черга 6.1: о 18:00 вимкнуть світло». Зміни кількох черг на тій самій
 * межі — одне сповіщення. groups — черги, яких воно стосується (порожньо, якщо в адреси одна черга).
 */
export function describePlace(queues, k, label, mode = 'lead') {
  if (queues.length === 1) {
    const msg = describeChange(queues[0].states, k, label, queues[0].approximate, mode);
    return msg && { ...msg, groups: [] };
  }
  const changes = [];
  for (const q of queues) {
    const msg = describeChange(q.states, k, '', q.approximate, mode);
    if (!msg) continue;
    const [emoji, what] = msg.title.split(' : ');
    changes.push({ group: q.group, name: q.group.replace(/^GPV/, ''), emoji, what, body: msg.body });
  }
  if (!changes.length) return null;
  changes.sort((a, b) => CHANGE_ORDER.indexOf(a.emoji) - CHANGE_ORDER.indexOf(b.emoji));
  const { emoji, what } = changes[0];
  const main = changes.filter(c => c.what === what);
  const names = (main.length > 1 ? 'черги ' : 'черга ') + main.map(c => c.name).join(', ');
  const title = AUTO_LABEL.test(label) ? names[0].toUpperCase() + names.slice(1) : `${label}, ${names}`;
  const same = changes.every(c => c.what === what && c.body === changes[0].body);
  const body = same ? changes[0].body
    : changes.map(c => `Черга ${c.name}: ${c.what === what ? '' : c.what + '. '}${c.body}`).join('\n');
  return { title: `${emoji} ${title}: ${what}`, body, groups: changes.map(c => c.group) };
}

/**
 * Обидві події, які припадають на цю хвилину. Спершу «зараз» — воно швидше застаріває,
 * тож при вичерпаному ліміті надсилань першим отримує місце.
 */
export async function runNotifications(env, now, fetchImpl = fetch) {
  const events = [nowBoundary(now), dueBoundary(now)].filter(Boolean);
  if (!events.length) return { skipped: 'outside window' };
  let schedule = null;
  const loadSchedule = async () => {
    if (!schedule) {
      const res = await fetchImpl(SCHEDULE_URL, { cf: { cacheTtl: 60 } });
      if (!res.ok) throw new HttpError(502, 'schedule HTTP ' + res.status);
      schedule = await res.json();
    }
    return schedule;
  };
  let budget = Number(env.MAX_SENDS) || 15; // безкоштовний тариф: не більше ~50 вихідних запитів на запуск
  const result = {};
  for (const ev of events) {
    try {
      const r = await runEvent(env, ev, budget, loadSchedule);
      budget -= r.sent || 0;
      result[ev.type] = r;
    } catch (err) {
      result[ev.type] = { error: err.message, key: ev.key };
    }
  }
  return result;
}

async function runEvent(env, ev, budget, loadSchedule) {
  const db = env.DB;
  if (await db.prepare('SELECT 1 FROM runs WHERE event_key = ?').bind(ev.key).first()) return { skipped: 'done', key: ev.key };
  const column = LAST_COLUMN[ev.type];

  // Лише адреси з дійсним (не відкликаним) кодом доступу.
  const rows = (await db.prepare(
    `SELECT w.rowid AS id, w.endpoint, w.p256dh, w.auth, w.place_id, w.label, w.groups
     FROM watches w JOIN codes c ON c.code_hash = w.code_hash AND c.revoked_at IS NULL
     WHERE w.${column} IS NULL OR w.${column} <> ?`
  ).bind(ev.key).all()).results;

  const schedule = rows.length ? await loadSchedule() : null;
  // Графіки не діють (екстрені відключення) — сповіщення «за графіком» вводили б в оману. Подію не закриваємо:
  // якщо ДТЕК скасує екстрені відключення в межах вікна, наступна хвилина надішле як звичайно.
  if (schedule && schedulesSuspended(schedule.attention?.text)) return { skipped: 'schedules suspended', key: ev.key };
  const facts = schedule ? indexFacts(schedule) : {};
  const nextYmd = addDaysYmd(ev.day.ymd, 1), nextWeekday = ev.day.weekday % 7 + 1;
  const cache = new Map();
  const groupDays = g => {
    if (!cache.has(g)) {
      const t = daySchedule(schedule, facts, ev.day.ymd, ev.day.weekday, g);
      const m = daySchedule(schedule, facts, nextYmd, nextWeekday, g);
      cache.set(g, { slots: [...t.slots, ...m.slots], kinds: [t.kind, m.kind] });
    }
    return cache.get(g);
  };

  let quiet = 0;     // зміни немає — нічого не пишемо в базу (подію закриває таблиця runs)
  const toSend = [];
  for (const row of rows) {
    const queues = row.groups.split(',').filter(Boolean).map(group => {
      const d = groupDays(group);
      return { group, states: d.slots, approximate: d.kinds[ev.k >= 48 ? 1 : 0] === 'plan' };
    });
    const msg = describePlace(queues, ev.k, row.label, ev.type);
    if (msg) toSend.push({ row, msg }); else quiet++;
  }

  const batch = toSend.slice(0, Math.max(0, budget));
  const sent = [], gone = new Set();
  let retry = toSend.length - batch.length;
  if (batch.length) {
    const vapid = await vapidFromEnv(env);
    for (let i = 0; i < batch.length; i += 6) { // не більше 6 одночасних з'єднань
      await Promise.all(batch.slice(i, i + 6).map(async ({ row, msg }) => {
        try {
          // Той самий tag, що й у попередження: «зараз» замінює в шторці «за 30 хв», а не додається поруч.
          // Черги в tag — щоб сповіщення про одну чергу не витісняло сповіщення про іншу.
          const { title, body, groups } = msg;
          const status = await sendPush(row, { title, body, tag: ['svitlo', row.place_id, ...groups].join('-'), url: './?p=' + row.place_id }, vapid,
            { ttl: ev.ttl, urgency: 'high' });
          if (status >= 200 && status < 300) sent.push(row.id);
          else if (status === 404 || status === 410) gone.add(row.endpoint);
          else { retry++; console.warn('push status', status, new URL(row.endpoint).hostname); }
        } catch (err) {
          retry++;
          console.warn('push error', err.message);
        }
      }));
    }
  }

  // У базу пишемо лише тих, кому надіслали: адреси без змін не позначаємо (економія записів D1).
  // Якщо частина лишилася на наступну хвилину, адреси без змін просто перевіряться ще раз.
  const stmts = [];
  for (let i = 0; i < sent.length; i += 90) {
    const chunk = sent.slice(i, i + 90);
    stmts.push(db.prepare(`UPDATE watches SET ${column} = ? WHERE rowid IN (${chunk.map(() => '?').join(',')})`).bind(ev.key, ...chunk));
  }
  for (const endpoint of gone) stmts.push(db.prepare('DELETE FROM watches WHERE endpoint = ?').bind(endpoint));
  if (retry === 0) {
    stmts.push(db.prepare('INSERT OR IGNORE INTO runs (event_key, done_at) VALUES (?, ?)').bind(ev.key, Date.now()));
    stmts.push(db.prepare('DELETE FROM runs WHERE done_at < ?').bind(Date.now() - 3 * 86400000));
  }
  if (stmts.length) await db.batch(stmts);
  return { key: ev.key, checked: rows.length, sent: sent.length, quiet, removed: gone.size, pending: retry };
}
