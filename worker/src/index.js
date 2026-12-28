// svitlo-push: сповіщення за 30 хв до зміни стану світла і в момент зміни для адрес із сайту «Світло».
//   fetch     — POST /code: перевірка коду доступу; POST /sync: підписка браузера і список адрес зі сповіщеннями.
//   scheduled — у хвилини біля межі півгодини рахує, кому змінюється стан (за 30 хв і щойно), і надсилає Web Push.
import { importVapidKey, sendPush, b64uToBytes } from './webpush.js';
import { kyivParts, addDaysYmd, slotTime, indexFacts, daySchedule, worstState } from './schedule.js';

const SCHEDULE_URL = 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/kyiv.json';
const LEAD_MIN = 30;        // попереджаємо за 30 хв
const CATCH_UP_MIN = 10;    // якщо не встигли (ліміти) — дошлемо протягом наступних 10 хв
const MAX_PLACES = 5;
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
    const routes = { '/sync': handleSync, '/code': handleCode };
    if (request.method === 'POST' && routes[url.pathname]) {
      if (!cors) return json({ error: 'origin not allowed' }, 403);
      if (!(await allowedRate(request, env, url.pathname))) return json({ error: 'rate limit' }, 429, { ...cors, 'Retry-After': '60' });
      try {
        return json(await routes[url.pathname](request, env), 200, cors);
      } catch (err) {
        return json({ error: err.message }, err.status || 500, cors);
      }
    }
    return new Response('not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runNotifications(env, new Date(event.scheduledTime)).then(r => console.log(JSON.stringify(r))));
  },
};

/* ---------- POST /sync ---------- */

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/**
 * Обмеження частоти з однієї IP-адреси (Cloudflare Rate Limiting, лічильник на кожну локацію Cloudflare):
 * /code — щоб не підбирали коди, /sync — щоб не навантажували базу й не розсилали тестові сповіщення.
 * Без прив'язки (тести) — не обмежуємо.
 */
async function allowedRate(request, env, path) {
  const limiter = path === '/code' ? env.CODE_LIMITER : env.SYNC_LIMITER;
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
  const label = String(p.label || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) || 'Адреса';
  return { id: p.id, label, groups: ',' + groups.join(',') + ',' };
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
      `INSERT INTO watches (endpoint, p256dh, auth, place_id, label, groups, code_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint, place_id) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label,
         groups = excluded.groups, code_hash = excluded.code_hash`
    ).bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, p.id, p.label, p.groups, codeHash, Date.now())),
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
    const groups = row.groups.split(',').filter(Boolean);
    const days = groups.map(groupDays);
    const states = days[0].slots.map((_, i) => worstState(days.map(d => d.slots[i])));
    const approximate = days.some(d => d.kinds[ev.k >= 48 ? 1 : 0] === 'plan');
    const msg = describeChange(states, ev.k, row.label, approximate, ev.type);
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
          const status = await sendPush(row, { ...msg, tag: 'svitlo-' + row.place_id, url: './?p=' + row.place_id }, vapid,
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
