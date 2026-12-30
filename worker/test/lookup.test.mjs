// node --no-warnings worker/test/lookup.test.mjs — GET /lookup, /streets, /houses: черга й підказки адрес через YASNO (заглушка).
// LIVE=1 — додатково одна перевірка на справжньому API YASNO.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const stmt = (q, a = []) => ({ bind: (...b) => stmt(q, b), run: async () => sql.prepare(q).run(...a), first: async () => sql.prepare(q).get(...a) ?? null, all: async () => ({ results: sql.prepare(q).all(...a) }) });
const env = { ALLOWED_ORIGINS: 'https://svitloa.pp.ua', DB: { prepare: q => stmt(q), batch: async l => { for (const x of l) await x.run(); } } };
const clearCache = () => sql.exec('DELETE FROM yasno_cache; DELETE FROM meta;');
const call = (path, origin = 'https://svitloa.pp.ua') =>
  worker.fetch(new Request('https://w.example' + path, { headers: origin ? { Origin: origin } : {} }), env);
const q = (o) => new URLSearchParams(o).toString();

const realFetch = globalThis.fetch;
const STREETS = [{ id: 907, value: 'вул. Хрещатик' }, { id: 766, value: 'вул. Саперно-Слобідська' }, { id: 1198, value: 'просп. Берестейський' }, { id: 500, value: 'вул. Лобановського Валерія' }];
const HOUSES = {
  907: [{ id: 1, value: '20-22' }, { id: 2, value: '22' }, { id: 3, value: '122' }],
  766: [{ id: 11, value: '24 ввод 1' }, { id: 12, value: '24 ввод 2' }, { id: 13, value: '8, НЕЖ ПР' }],
  1198: [{ id: 21, value: '123' }],
  500: [{ id: 31, value: '26/К1' }, { id: 32, value: '26/К2' }],
};
const GROUPS = { 1: [20, 1], 2: [20, 1], 11: [1, 1], 12: [33, 1], 21: [1, 1], 31: [6, 1], 32: [7, 1] };
const seen = [];
globalThis.fetch = async (url) => {
  const u = new URL(url);
  seen.push(u.pathname.split('/').pop() + '?' + u.searchParams.get('query'));
  assert.equal(u.searchParams.get('regionId'), '25');
  assert.equal(u.searchParams.get('dsoId'), '902');
  const query = (u.searchParams.get('query') || '').toLowerCase();
  let body;
  if (u.pathname.endsWith('/streets')) body = STREETS.filter(s => s.value.toLowerCase().includes(query));
  else if (u.pathname.endsWith('/houses')) body = (HOUSES[u.searchParams.get('streetId')] || []).filter(h => h.value.toLowerCase().includes(query));
  else if (u.pathname.endsWith('/group')) { const [group, subgroup] = GROUPS[u.searchParams.get('houseId')]; body = { group, subgroup }; }
  return new Response(JSON.stringify(body));
};

let r = await (await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).json();
assert.deepEqual(r, { groups: ['GPV20.1'] });                                    // не «20-22» і не «122»
r = await (await call('/lookup?' + q({ street: 'вул. Саперно-Слобідська', house: '24' }))).json();
assert.deepEqual(r, { groups: ['GPV1.1', 'GPV33.1'] });                           // обидва вводи
r = await (await call('/lookup?' + q({ street: 'просп. Берестейський', house: '123' }))).json();
assert.deepEqual(r, { groups: ['GPV1.1'] });
r = await (await call('/lookup?' + q({ street: 'вул. Лобановського Валерія', house: '26/К.2' }))).json();
assert.deepEqual(r, { groups: ['GPV7.1'] });                                      // ДТЕК «26/К.2» = YASNO «26/К2»
r = await (await call('/lookup?' + q({ street: 'вул. Невідома', house: '1' }))).json();
assert.deepEqual(r, { groups: null });
r = await (await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '999' }))).json();
assert.deepEqual(r, { groups: null });
assert.equal((await call('/lookup?' + q({ street: 'вул. Хрещатик' }))).status, 400);
assert.equal((await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }), 'https://evil.example')).status, 403);
console.log('lookup: OK');

r = await (await call('/streets?' + q({ q: 'хрещ' }))).json();
assert.deepEqual(r, { streets: ['вул. Хрещатик'] });
assert.equal((await call('/streets?' + q({ q: 'х' }))).status, 400);
r = await (await call('/houses?' + q({ street: 'вул. Саперно-Слобідська', q: '' }))).json();
assert.deepEqual(r, { houses: ['8, НЕЖ ПР', '24'] });                             // вводи об'єднано
r = await (await call('/houses?' + q({ street: 'вул. Невідома', q: '1' }))).json();
assert.deepEqual(r, { houses: [] });
console.log('streets/houses: OK');

// Кеш у D1: та сама адреса вдруге — без жодного запиту до YASNO.
const before = seen.length;
r = await (await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).json();
assert.deepEqual(r, { groups: ['GPV20.1'] });
assert.equal(seen.length, before);
// Черга застаріла (3 год) — оновлюємо лише її, id вулиці й будинку беремо з кешу.
sql.prepare("UPDATE yasno_cache SET fetched_at = fetched_at - 4 * 3600000 WHERE key LIKE '/group%'").run();
await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }));
assert.deepEqual(seen.slice(before).map(x => x.split('?')[0]), ['group']);
console.log('cache: OK');

// YASNO недоступний (5xx) — віддаємо збережене; без кешу — 503, сайт лишається з чергою з довідника.
const mock = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => { calls++; return new Response('down', { status: 503 }); };
sql.prepare("UPDATE yasno_cache SET fetched_at = fetched_at - 7 * 3600000").run();
r = await (await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).json();
assert.deepEqual(r, { groups: ['GPV20.1'] });                                     // застаріле (до 12 год), але є
sql.prepare("UPDATE yasno_cache SET fetched_at = fetched_at - 6 * 3600000").run();
assert.equal((await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).status, 503); // надто стара черга
clearCache();
assert.equal((await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).status, 503);
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM meta").get().n, 0);           // 5xx — без паузи
console.log('yasno down: OK');

// YASNO нас обмежив: 403 або HTML-сторінка захисту з кодом 200 → 30 хв не звертаємось.
for (const blocked of [new Response('<html>Incapsula</html>', { status: 200 }), new Response('no', { status: 403 })]) {
  clearCache();
  globalThis.fetch = async () => { calls++; return blocked.clone(); };
  assert.equal((await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).status, 503);
  const pausedAt = calls;
  assert.equal((await call('/lookup?' + q({ street: 'просп. Берестейський', house: '123' }))).status, 503);
  assert.equal(calls, pausedAt);                                                  // під час паузи — жодного запиту
  sql.prepare("UPDATE meta SET value = '0'").run();                               // пауза минула
  globalThis.fetch = mock;
  r = await (await call('/lookup?' + q({ street: 'просп. Берестейський', house: '123' }))).json();
  assert.deepEqual(r, { groups: ['GPV1.1'] });
}
console.log('yasno pause: OK');

// YASNO перенумерував вулиці й будинки: за старими id — 404 або порожньо → шукаємо заново, стару чергу не віддаємо.
const notFound = () => Response.json({ status: 404, code: 'EntryNotFound' }, { status: 404 });
let renumbered = false, requests = 0;
globalThis.fetch = async url => {
  const u = new URL(url), id = u.searchParams.get('streetId'), house = u.searchParams.get('houseId');
  requests++;
  const [streetId, houseId, group] = renumbered ? ['2000', '900', 6] : ['1000', '800', 1];
  if (u.pathname.endsWith('/streets')) return Response.json([{ id: Number(streetId), value: 'вул. Тестова' }]);
  if (u.pathname.endsWith('/houses')) return Response.json(id === streetId && '5'.includes(u.searchParams.get('query')) ? [{ id: Number(houseId), value: '5' }] : []);
  return id === streetId && house === houseId ? Response.json({ group, subgroup: 1 }) : notFound();
};
const age = h => sql.prepare('UPDATE yasno_cache SET fetched_at = fetched_at - ?').run(h * 3600000);
const testLookup = async house => (await call('/lookup?' + q({ street: 'вул. Тестова', house }))).json();
clearCache();
assert.deepEqual(await testLookup('5'), { groups: ['GPV1.1'] });
renumbered = true;
age(4);
assert.deepEqual(await testLookup('5'), { groups: ['GPV6.1'] });                   // 404 → нові id → нова черга
renumbered = false;
clearCache();
await call('/streets?' + q({ q: 'вул. Тестова' }));                               // збережено лише старий id вулиці
renumbered = true;
age(4);
assert.deepEqual(await (await call('/houses?' + q({ street: 'вул. Тестова', q: '5' }))).json(), { houses: ['5'] });
assert.deepEqual(await testLookup('77'), { groups: null });                       // такого будинку справді немає
requests = 0;
assert.deepEqual(await testLookup('77'), { groups: null });
assert.equal(requests, 0);                                                        // і повторно YASNO не питаємо
globalThis.fetch = async url => (/group/.test(new URL(url).pathname) ? notFound() : Response.json([{ id: 7, value: /houses/.test(url) ? '5' : 'вул. Тестова' }]));
clearCache();
assert.deepEqual(await testLookup('5'), { groups: null });                        // черги немає й за новими id
console.log('yasno renumbered: OK');

if (process.env.LIVE) {
  globalThis.fetch = realFetch;
  clearCache();
  r = await (await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).json();
  assert.deepEqual(r, { groups: ['GPV20.1'] });
  console.log('live YASNO: OK', JSON.stringify(r));
}
