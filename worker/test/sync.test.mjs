// node --no-warnings worker/test/sync.test.mjs — POST /sync: CORS, перевірка даних, оновлення без втрати last_key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { hashCode } from '../src/index.js';
import { bytesToB64u } from '../src/webpush.js';

const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const stmt = (q, a = []) => ({ bind: (...b) => stmt(q, b), run: async () => sql.prepare(q).run(...a), first: async () => sql.prepare(q).get(...a) ?? null, all: async () => ({ results: sql.prepare(q).all(...a) }) });
const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
const env = {
  DB: { prepare: q => stmt(q), batch: async l => { for (const s of l) await s.run(); } },
  ALLOWED_ORIGINS: 'https://iamartko.github.io,http://localhost:8765', VAPID_SUBJECT: 'https://example.org/',
  VAPID_PUBLIC: bytesToB64u(await crypto.subtle.exportKey('raw', vk.publicKey)),
  VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', vk.privateKey)),
};
const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/xyz', keys: {
  p256dh: bytesToB64u(await crypto.subtle.exportKey('raw', ua.publicKey)), auth: bytesToB64u(crypto.getRandomValues(new Uint8Array(16))) } };
sql.prepare('INSERT INTO codes (code_hash, note, created_at, revoked_at) VALUES (?, ?, 0, ?)').run(await hashCode('K7M2QX4P'), 'test', null);
sql.prepare('INSERT INTO codes (code_hash, note, created_at, revoked_at) VALUES (?, ?, 0, ?)').run(await hashCode('OLDOLD99'), 'old', 1);
const code = 'k7m2-qx4p'; // регістр і дефіс не важливі
const pushes = [];
globalThis.fetch = async url => { pushes.push(url); return new Response(null, { status: 201 }); };

const call = (body, origin = 'https://iamartko.github.io', path = '/sync') => worker.fetch(new Request('https://w.example' + path, {
  method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env);

// POST /code
assert.equal((await call({ code }, undefined, '/code')).status, 200);
assert.equal((await call({ code: 'WRONG123' }, undefined, '/code')).status, 403);
assert.equal((await call({ code: 'OLDOLD99' }, undefined, '/code')).status, 403); // відкликаний
// /sync без коду або з поганим кодом — 403
assert.equal((await call({ subscription, places: [{ id: 'abc123', label: 'Дім', groups: ['GPV6.1'] }] })).status, 403);
assert.equal((await call({ subscription, places: [{ id: 'abc123', label: 'Дім', groups: ['GPV6.1'] }], code: 'WRONG123' })).status, 403);

let res = await call({ subscription, places: [{ id: 'abc123', label: 'Дім', groups: ['GPV6.1'] }], code }, 'https://evil.example');
assert.equal(res.status, 403);
res = await call({ subscription: { ...subscription, endpoint: 'https://evil.example/push' }, places: [] });
assert.equal(res.status, 400);
res = await call({ subscription, places: [{ id: 'abc123', label: 'Дім', groups: ['GPV6.1', 'DROP TABLE'] }], confirm: 'abc123', code });
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), { ok: true, places: 1, confirm: 201 });
assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://iamartko.github.io');
assert.equal(pushes.length, 1);
assert.equal(sql.prepare('SELECT groups FROM watches').get().groups, ',GPV6.1,');
assert.equal(sql.prepare('SELECT code_hash FROM watches').get().code_hash, await hashCode('K7M2QX4P'));

sql.exec("UPDATE watches SET last_key = '2026-12-27/38'");
res = await call({ subscription, places: [{ id: 'abc123', label: 'Домівка', groups: ['GPV6.1'] }, { id: 'def456', label: 'Робота', groups: ['GPV2.1'] }], code });
assert.equal((await res.json()).places, 2);
const rows = sql.prepare('SELECT place_id, label, last_key FROM watches ORDER BY place_id').all();
assert.deepEqual(rows.map(r => [r.place_id, r.label, r.last_key]), [['abc123', 'Домівка', '2026-12-27/38'], ['def456', 'Робота', null]]);
// Вулиця й будинок зберігаються (для перевірки черги в YASNO); чергу, яку сервер щойно звірив, телефон не перезаписує.
res = await call({ subscription, places: [{ id: 'abc123', label: 'Домівка', groups: ['GPV6.1'], street: 'просп. Берестейський', house: '123' }], code });
assert.equal(res.status, 200);
let row = sql.prepare("SELECT street, house, groups, checked_at FROM watches WHERE place_id = 'abc123'").get();
assert.deepEqual([row.street, row.house, row.groups, row.checked_at], ['просп. Берестейський', '123', ',GPV6.1,', null]);
sql.prepare("UPDATE watches SET groups = ',GPV1.1,', checked_at = ? WHERE place_id = 'abc123'").run(Date.now());
await call({ subscription, places: [{ id: 'abc123', label: 'Домівка', groups: ['GPV6.1'], street: 'просп. Берестейський', house: '123' }], code });
row = sql.prepare("SELECT groups, checked_at FROM watches WHERE place_id = 'abc123'").get();
assert.equal(row.groups, ',GPV1.1,');                                   // свіжа черга сервера лишилась
assert.ok(row.checked_at);
await call({ subscription, places: [{ id: 'abc123', label: 'Домівка', groups: ['GPV2.1'], street: 'вул. Хрещатик', house: '22' }], code });
row = sql.prepare("SELECT groups, checked_at, street FROM watches WHERE place_id = 'abc123'").get();
assert.deepEqual([row.groups, row.checked_at, row.street], [',GPV2.1,', null, 'вул. Хрещатик']); // інша адреса — черга з телефона
await call({ subscription, places: [{ id: 'abc123', label: 'Черга', groups: ['GPV2.1'], street: 'вул. Хрещатик' }], code });
row = sql.prepare("SELECT street, house FROM watches WHERE place_id = 'abc123'").get();
assert.deepEqual([row.street, row.house], [null, null]);               // без будинку адресу не зберігаємо

res = await call({ subscription, places: [] }); // вимкнути можна й без коду
assert.equal(res.status, 200);
assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM watches').get().n, 0);
assert.equal(pushes.length, 1); // без confirm — тестового сповіщення немає
// Обмеження частоти: 11-та перевірка коду з тієї ж IP — 429.
let used = 0;
env.CODE_LIMITER = { limit: async ({ key }) => ({ success: key.startsWith('/code:1.2.3.4') && ++used <= 10 }) };
const fromIp = () => worker.fetch(new Request('https://w.example/code', { method: 'POST',
  headers: { Origin: 'https://iamartko.github.io', 'CF-Connecting-IP': '1.2.3.4' }, body: JSON.stringify({ code }) }), env);
for (let i = 0; i < 10; i++) assert.equal((await fromIp()).status, 200);
res = await fromIp();
assert.equal(res.status, 429);
assert.equal(res.headers.get('Retry-After'), '60');
assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://iamartko.github.io');
console.log('sync: OK');
