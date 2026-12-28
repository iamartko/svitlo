// node --no-warnings worker/test/recheck.test.mjs — щогодинна перевірка черг адрес зі сповіщеннями в YASNO (заглушка).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { recheckQueues, hashCode } from '../src/index.js';
import { bytesToB64u } from '../src/webpush.js';

const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const stmt = (q, a = []) => ({ bind: (...b) => stmt(q, b), run: async () => sql.prepare(q).run(...a), first: async () => sql.prepare(q).get(...a) ?? null, all: async () => ({ results: sql.prepare(q).all(...a) }) });
const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
const env = {
  DB: { prepare: q => stmt(q), batch: async l => { for (const s of l) await s.run(); } },
  VAPID_SUBJECT: 'https://example.org/',
  VAPID_PUBLIC: bytesToB64u(await crypto.subtle.exportKey('raw', vk.publicKey)),
  VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', vk.privateKey)),
};
const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const p256dh = bytesToB64u(await crypto.subtle.exportKey('raw', ua.publicKey));
const auth = bytesToB64u(crypto.getRandomValues(new Uint8Array(16)));
const code = await hashCode('ABCD-2345');
sql.prepare('INSERT INTO codes (code_hash, note, created_at) VALUES (?, ?, 0)').run(code, 'test');
const ins = sql.prepare('INSERT INTO watches (endpoint, p256dh, auth, place_id, label, groups, street, house, checked_at, code_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,0)');
ins.run('https://web.push.apple.com/a', p256dh, auth, 'p1', 'Дім', ',GPV6.1,', 'просп. Берестейський', '123', null, code);
ins.run('https://fcm.googleapis.com/b', p256dh, auth, 'p2', 'Мама', ',GPV6.1,', 'просп. Берестейський', '123', null, code);
ins.run('https://fcm.googleapis.com/c', p256dh, auth, 'p3', 'Робота', ',GPV20.1,', 'вул. Хрещатик', '22', null, code);
ins.run('https://fcm.googleapis.com/d', p256dh, auth, 'p4', 'Черга 22.1', ',GPV22.1,', null, null, null, code);
ins.run('https://fcm.googleapis.com/e', p256dh, auth, 'p5', 'Нова', ',GPV9.1,', 'вул. Невідома', '1', null, code);

const GROUPS = { '123': [1, 1], '22': [20, 1] };
const pushes = [];
globalThis.fetch = async (url, init) => {
  const u = new URL(url);
  if (u.hostname !== 'app.yasno.ua') { pushes.push(u.href); return new Response(null, { status: 201 }); }
  const query = u.searchParams.get('query') || '';
  if (u.pathname.endsWith('/streets')) return Response.json([{ id: 1198, value: 'просп. Берестейський' }, { id: 907, value: 'вул. Хрещатик' }].filter(s => s.value.includes(query.replace(/^\S+\.\s*/, ''))));
  if (u.pathname.endsWith('/houses')) return Response.json(GROUPS[query] ? [{ id: Number(query), value: query }] : []);
  const [group, subgroup] = GROUPS[u.searchParams.get('houseId')];
  return Response.json({ group, subgroup });
};

const now = new Date('2026-12-28T18:20:00Z');
let r = await recheckQueues(env, now);
assert.deepEqual(r, { checked: 3, changed: 2, notified: 2, failed: 0 });
const rows = Object.fromEntries(sql.prepare('SELECT place_id, groups, checked_at FROM watches').all().map(x => [x.place_id, x]));
assert.equal(rows.p1.groups, ',GPV1.1,');
assert.equal(rows.p2.groups, ',GPV1.1,');                 // обидва пристрої з цією адресою
assert.equal(rows.p3.groups, ',GPV20.1,');                // без змін — без сповіщення
assert.equal(rows.p4.checked_at, null);                    // черга вручну — не перевіряємо
assert.equal(rows.p5.groups, ',GPV9.1,');                 // YASNO не знає — лишаємо як є
assert.equal(rows.p5.checked_at, now.getTime());
assert.equal(pushes.length, 2);
// Через 5 год — ще не час (раз на 6 год); через 6 год — знову, але змін уже немає.
r = await recheckQueues(env, new Date(now.getTime() + 5 * 3600000));
assert.equal(r.checked, 0);
sql.exec("UPDATE yasno_cache SET fetched_at = fetched_at - 6 * 3600000");          // кеш черг (3 год) застарів
r = await recheckQueues(env, new Date(now.getTime() + 6 * 3600000));
assert.deepEqual([r.checked, r.changed], [3, 0]);
// YASNO нас обмежив (403) — пауза, кеш застарів → адреси пропускаємо, нічого не ламаємо.
sql.exec("DELETE FROM yasno_cache");
globalThis.fetch = async () => new Response('no', { status: 403 });
r = await recheckQueues(env, new Date(now.getTime() + 12 * 3600000));
assert.deepEqual([r.checked, r.failed], [0, 3]);
assert.ok(Number(sql.prepare("SELECT value FROM meta WHERE key = 'yasno_pause_until'").get().value) > Date.now());
console.log('recheckQueues: OK');
