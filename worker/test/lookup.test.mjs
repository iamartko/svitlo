// node --no-warnings worker/test/lookup.test.mjs — GET /lookup, /streets, /houses: черга й підказки адрес через YASNO (заглушка).
// LIVE=1 — додатково одна перевірка на справжньому API YASNO.
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const env = { ALLOWED_ORIGINS: 'https://svitloa.pp.ua' };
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

// YASNO недоступний → 502, сторінка лишається з чергою з довідника.
globalThis.fetch = async () => new Response('down', { status: 503 });
assert.equal((await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).status, 502);
console.log('yasno down: OK');

if (process.env.LIVE) {
  globalThis.fetch = realFetch;
  r = await (await call('/lookup?' + q({ street: 'вул. Хрещатик', house: '22' }))).json();
  assert.deepEqual(r, { groups: ['GPV20.1'] });
  console.log('live YASNO: OK', JSON.stringify(r));
}
