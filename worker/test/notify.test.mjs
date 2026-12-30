// node --no-warnings worker/test/notify.test.mjs — логіка розсилки на SQLite замість D1, push-сервіс — заглушка.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dueBoundary, nowBoundary, describeChange, describePlace, runNotifications, hashCode } from '../src/index.js';
import { bytesToB64u } from '../src/webpush.js';

/* --- мінімальна імітація D1 --- */
function fakeD1() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => sql.prepare(q).run(...args),
  });
  return { sql, prepare: q => stmt(q), batch: async list => { for (const s of list) await s.run(); } };
}

/* --- час: 2026-12-27 (неділя, weekday 7) у Києві = UTC+2 --- */
const kyiv = (hh, mm) => new Date(Date.UTC(2026, 11, 27, hh - 2, mm));

// dueBoundary
assert.equal(dueBoundary(kyiv(18, 30)).key, '2026-12-27/38');      // 19:00 — рівно за 30 хв
assert.equal(dueBoundary(kyiv(18, 39)).key, '2026-12-27/38');      // ще у вікні дозавантаження
assert.equal(dueBoundary(kyiv(18, 40)), null);                     // поза вікном
assert.equal(dueBoundary(kyiv(18, 29)), null);
assert.equal(dueBoundary(kyiv(23, 30)).key, '2026-12-28/00');      // 00:00 завтра
console.log('dueBoundary: OK');

// nowBoundary — межа, яка щойно настала
assert.equal(nowBoundary(kyiv(19, 0)).key, '2026-12-27/38/now');
assert.equal(nowBoundary(kyiv(19, 0)).ttl, 600);
assert.equal(nowBoundary(kyiv(19, 9)).key, '2026-12-27/38/now');
assert.equal(nowBoundary(kyiv(19, 10)), null);
assert.equal(nowBoundary(kyiv(18, 59)), null);
const midnight = nowBoundary(kyiv(0, 5));                            // 00:00 — рахуємо від учорашнього дня
assert.deepEqual([midnight.key, midnight.k, midnight.day.ymd, midnight.day.weekday], ['2026-12-27/00/now', 48, '2026-12-26', 6]);
console.log('nowBoundary: OK');

// describeChange
const s = [...Array(36).fill('on'), ...Array(6).fill('off'), ...Array(54).fill('on')]; // off 18:00–21:00
assert.match(describeChange(s, 36, 'Дім', false).title, /о 18:00 вимкнуть світло/);
assert.match(describeChange(s, 36, 'Дім', false).body, /до 21:00/);
assert.match(describeChange(s, 42, 'Дім', false).title, /о 21:00 має з'явитися світло/);
assert.equal(describeChange(s, 37, 'Дім', false), null);
assert.equal(describeChange(s, 36, 'Дім', false, 'now').title, '🔌 Дім: зараз мають вимкнути світло');
assert.equal(describeChange(s, 42, 'Дім', false, 'now').title, "💡 Дім: зараз має з'явитися світло");
assert.equal(describeChange(s, 36, 'Дім', false, 'now').body, describeChange(s, 36, 'Дім', false).body);
assert.equal(describeChange(['none', 'off'], 1, 'Дім', false), null);
console.log('describeChange: OK');

// describePlace — адреса з кількома чергами: кожну рахуємо окремо й називаємо
const slots = (from, to) => Array.from({ length: 96 }, (_, i) => (i >= from && i < to ? 'off' : 'on'));
const q = (group, from, to, approximate = false) => ({ group, states: slots(from, to), approximate });
const two = [q('GPV38.1', 20, 28), q('GPV1.1', 24, 32)];              // 38.1: 10–14, 1.1: 12–16
assert.deepEqual(describePlace([two[0]], 20, 'Дім'), { title: '🔌 Дім: о 10:00 вимкнуть світло', body: 'За графіком світла не буде до 14:00.', groups: [] });
assert.deepEqual(describePlace(two, 20, 'Дім'), { title: '🔌 Дім, черга 38.1: о 10:00 вимкнуть світло', body: 'За графіком світла не буде до 14:00.', groups: ['GPV38.1'] });
assert.equal(describePlace(two, 24, 'Дім', 'now').title, '🔌 Дім, черга 1.1: зараз мають вимкнути світло');
assert.equal(describePlace(two, 28, 'Дім').title, "💡 Дім, черга 38.1: о 14:00 має з'явитися світло");
assert.equal(describePlace(two, 26, 'Дім'), null);
assert.equal(describePlace(two, 20, 'Черга 38.1, Черга 1.1').title, '🔌 Черга 38.1: о 10:00 вимкнуть світло'); // адреса без назви
assert.deepEqual(describePlace([q('GPV38.1', 20, 28), q('GPV1.1', 20, 28)], 20, 'Дім'),
  { title: '🔌 Дім, черги 38.1, 1.1: о 10:00 вимкнуть світло', body: 'За графіком світла не буде до 14:00.', groups: ['GPV38.1', 'GPV1.1'] });
assert.equal(describePlace([q('GPV38.1', 20, 28), q('GPV1.1', 20, 30)], 20, 'Дім').body,
  'Черга 38.1: За графіком світла не буде до 14:00.\nЧерга 1.1: За графіком світла не буде до 15:00.');
const swap = describePlace([q('GPV38.1', 20, 28), q('GPV1.1', 28, 32)], 28, 'Дім'); // одну вмикають, іншу вимикають
assert.equal(swap.title, '🔌 Дім, черга 1.1: о 14:00 вимкнуть світло');
assert.equal(swap.body, "Черга 1.1: За графіком світла не буде до 16:00.\nЧерга 38.1: о 14:00 має з'явитися світло. За графіком ДТЕК.");
console.log('describePlace: OK');

/* --- runNotifications --- */
const hours = st => Object.fromEntries(Array.from({ length: 24 }, (_, i) => [String(i + 1), st(i + 1)]));
const dayTs = String(Date.UTC(2026, 11, 26, 22) / 1000); // 27.12 00:00 Київ
const schedule = { fact: { data: { [dayTs]: {
  'GPV6.1': hours(h => (h >= 20 && h <= 21 ? 'no' : 'yes')),   // година 20 = 19:00–20:00 → off з 19:00 до 21:00
  'GPV1.1': hours(() => 'yes'),
} } }, preset: { data: {} } };
const fetchSchedule = async () => new Response(JSON.stringify(schedule));

const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const p256dh = bytesToB64u(await crypto.subtle.exportKey('raw', ua.publicKey));
const auth = bytesToB64u(crypto.getRandomValues(new Uint8Array(16)));
const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
const env = {
  DB: fakeD1(), MAX_SENDS: '2', VAPID_SUBJECT: 'https://example.org/',
  VAPID_PUBLIC: bytesToB64u(await crypto.subtle.exportKey('raw', vapid.publicKey)),
  VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', vapid.privateKey)),
};
const pushes = [];
globalThis.fetch = async (url, init) => { pushes.push({ url, ttl: init.headers.TTL, auth: init.headers.Authorization }); return new Response(null, { status: 201 }); };

const good = await hashCode('ABCD-2345'), revoked = await hashCode('ZZZZ-9999');
env.DB.sql.prepare('INSERT INTO codes (code_hash, note, created_at, revoked_at) VALUES (?, ?, 0, ?)').run(good, 'test', null);
env.DB.sql.prepare('INSERT INTO codes (code_hash, note, created_at, revoked_at) VALUES (?, ?, 0, ?)').run(revoked, 'old', 1);
const insert = env.DB.sql.prepare('INSERT INTO watches (endpoint, p256dh, auth, place_id, label, groups, code_hash, created_at) VALUES (?,?,?,?,?,?,?,0)');
insert.run('https://fcm.googleapis.com/fcm/send/a', p256dh, auth, 'home1', 'Дім', ',GPV6.1,', good);
insert.run('https://fcm.googleapis.com/fcm/send/b', p256dh, auth, 'home2', 'Робота', ',GPV6.1,', good);
insert.run('https://fcm.googleapis.com/fcm/send/c', p256dh, auth, 'home3', 'Дача', ',GPV6.1,GPV1.1,', good);
insert.run('https://fcm.googleapis.com/fcm/send/d', p256dh, auth, 'home4', 'Мама', ',GPV1.1,', good);
insert.run('https://fcm.googleapis.com/fcm/send/e', p256dh, auth, 'home5', 'Відкликаний', ',GPV6.1,', revoked);
insert.run('https://fcm.googleapis.com/fcm/send/f', p256dh, auth, 'home6', 'Без коду', ',GPV6.1,', null);
const marked = () => env.DB.sql.prepare('SELECT COUNT(*) AS n FROM watches WHERE last_key IS NOT NULL').get().n;

const counts = x => [x.checked, x.sent, x.quiet, x.pending];
// 18:30: «зараз» для 18:30 — змін немає; «за 30 хв» для 19:00 — вимкнення у трьох адрес.
let r = await runNotifications(env, kyiv(18, 30), fetchSchedule);
assert.deepEqual(counts(r.now), [4, 0, 4, 0]);
assert.deepEqual(counts(r.lead), [4, 2, 1, 1]);                      // відкликаний код і рядок без коду пропущено; ліміт 2
assert.equal(marked(), 2);                                            // записано лише тих, кому надіслали
assert.equal(pushes[0].ttl, '1800');
assert.match(pushes[0].auth, /^vapid t=.+, k=/);
r = await runNotifications(env, kyiv(18, 31), fetchSchedule);
assert.equal(r.now.skipped, 'done');
assert.deepEqual(counts(r.lead), [2, 1, 1, 0]);                      // дослали решту; «Мама» без змін — перевірена ще раз
r = await runNotifications(env, kyiv(18, 32), fetchSchedule);
assert.deepEqual([r.now.skipped, r.lead.skipped], ['done', 'done']); // події закрито, таблицю не скануємо
assert.equal(pushes.length, 3);

// 19:00: «зараз» про вимкнення (ліміт 2, третій — наступної хвилини); «за 30 хв» для 19:30 — тихо.
const nowMarked = () => env.DB.sql.prepare('SELECT COUNT(*) AS n FROM watches WHERE last_now_key IS NOT NULL').get().n;
const leadBefore = marked();
r = await runNotifications(env, kyiv(19, 0), fetchSchedule);
assert.deepEqual(counts(r.now), [4, 2, 1, 1]);
assert.deepEqual(counts(r.lead), [4, 0, 4, 0]);
assert.equal(pushes.at(-1).ttl, '600');
assert.equal(nowMarked(), 2);
assert.equal(marked(), leadBefore);                                  // позначки попередження не зачеплено
r = await runNotifications(env, kyiv(19, 1), fetchSchedule);
assert.deepEqual(counts(r.now), [2, 1, 1, 0]);
assert.equal(r.lead.skipped, 'done');
// Графіки не діють (повідомлення ДТЕК про екстрені відключення) — нічого не надсилаємо і подію не закриваємо.
const suspendedSchedule = { ...schedule, attention: { text: 'За наказом НЕК Укренерго введені екстрені відключення електроенергії.\nГрафіки відключень при цьому не діють.' } };
const pushesBefore = pushes.length;
r = await runNotifications(env, kyiv(20, 30), async () => new Response(JSON.stringify(suspendedSchedule)));
assert.deepEqual([r.now.skipped, r.lead.skipped], ['schedules suspended', 'schedules suspended']);
assert.equal(pushes.length, pushesBefore);
// Звичайне повідомлення ДТЕК сповіщенням не заважає (перевіряємо на тій самій хвилині нижче).
schedule.attention = { text: 'У Києві діють графіки стабілізаційних відключень.' };
// 21:00 — світло повертається (попередження о 20:30).
r = await runNotifications(env, kyiv(20, 30), fetchSchedule);
assert.equal(r.now.sent, 0);
assert.equal(r.lead.sent, 2); // MAX_SENDS=2, третій — pending
// Підписка зникла (410) — рядки видаляються.
globalThis.fetch = async () => new Response(null, { status: 410 });
r = await runNotifications(env, kyiv(20, 31), fetchSchedule);
assert.equal(r.lead.removed, 1);
assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM watches').get().n, 5);
assert.equal((await runNotifications(env, kyiv(20, 15), fetchSchedule)).skipped, 'outside window');
console.log('runNotifications: OK');
