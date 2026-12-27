// node --no-warnings worker/test/notify.test.mjs — логіка розсилки на SQLite замість D1, push-сервіс — заглушка.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dueBoundary, describeChange, runNotifications, hashCode } from '../src/index.js';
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

// describeChange
const s = [...Array(36).fill('on'), ...Array(6).fill('off'), ...Array(54).fill('on')]; // off 18:00–21:00
assert.match(describeChange(s, 36, 'Дім', false).title, /о 18:00 вимкнуть світло/);
assert.match(describeChange(s, 36, 'Дім', false).body, /до 21:00/);
assert.match(describeChange(s, 42, 'Дім', false).title, /о 21:00 має з'явитися світло/);
assert.equal(describeChange(s, 37, 'Дім', false), null);
assert.equal(describeChange(['none', 'off'], 1, 'Дім', false), null);
console.log('describeChange: OK');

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

let r = await runNotifications(env, kyiv(18, 30), fetchSchedule);
assert.deepEqual([r.checked, r.sent, r.quiet, r.pending], [4, 2, 1, 1]); // відкликаний код і рядок без коду пропущено; ліміт 2
assert.equal(marked(), 2);                                            // записано лише тих, кому надіслали
assert.equal(pushes[0].ttl, '1800');
assert.match(pushes[0].auth, /^vapid t=.+, k=/);
r = await runNotifications(env, kyiv(18, 31), fetchSchedule);
assert.deepEqual([r.checked, r.sent, r.quiet, r.pending], [2, 1, 1, 0]); // дослали решту; «Мама» без змін — перевірена ще раз
r = await runNotifications(env, kyiv(18, 32), fetchSchedule);
assert.equal(r.skipped, 'done');                                     // подію закрито, таблицю не скануємо
assert.equal(pushes.length, 3);

// Наступна межа 19:30 — змін немає, тихо.
r = await runNotifications(env, kyiv(19, 0), fetchSchedule);
const before = marked();
assert.deepEqual([r.sent, r.quiet], [0, 4]);
assert.equal(marked(), before);                                      // без змін — жодного запису в watches
// 21:00 — світло повертається (за 30 хв, о 20:30).
r = await runNotifications(env, kyiv(20, 30), fetchSchedule);
assert.equal(r.sent, 2); // MAX_SENDS=2, третій — pending
// Підписка зникла (410) — рядки видаляються.
globalThis.fetch = async () => new Response(null, { status: 410 });
r = await runNotifications(env, kyiv(20, 31), fetchSchedule);
assert.equal(r.removed, 1);
assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM watches').get().n, 5);
console.log('runNotifications: OK');
