// node worker/test/webpush.test.mjs — перевірка шифрування на тестовому векторі RFC 8291 (додаток A) і замір часу.
import assert from 'node:assert/strict';
import { encryptPayload, b64uToBytes, bytesToB64u, vapidJwt } from '../src/webpush.js';

const V = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

const pub = b64uToBytes(V.asPublic);
const jwk = { kty: 'EC', crv: 'P-256', x: bytesToB64u(pub.slice(1, 33)), y: bytesToB64u(pub.slice(33)), d: V.asPrivate, ext: true };
const asKeyPair = {
  privateKey: await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
  publicKey: await crypto.subtle.importKey('raw', pub, { name: 'ECDH', namedCurve: 'P-256' }, true, []),
};
const out = await encryptPayload(new TextEncoder().encode(V.plaintext), { p256dh: V.uaPublic, auth: V.auth }, { asKeyPair, salt: b64uToBytes(V.salt) });
assert.equal(bytesToB64u(out), V.body);
console.log('RFC 8291 test vector: OK');

// VAPID JWT: перевіряємо, що підпис валідний публічним ключем.
const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwt = await vapidJwt('https://fcm.googleapis.com', 'https://example.org/', vk.privateKey);
const [h, c, s] = jwt.split('.');
assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, vk.publicKey, b64uToBytes(s), new TextEncoder().encode(`${h}.${c}`)));
assert.equal(JSON.parse(new TextDecoder().decode(b64uToBytes(c))).aud, 'https://fcm.googleapis.com');
console.log('VAPID JWT signature: OK');

// Замір: скільки коштує шифрування одного сповіщення.
const msg = new TextEncoder().encode(JSON.stringify({ title: '⚡ Дім: о 19:00 світло вимкнуть', body: 'За графіком до 21:30', url: './?p=abc' }));
const N = 200;
const t0 = performance.now();
for (let i = 0; i < N; i++) await encryptPayload(msg, { p256dh: V.uaPublic, auth: V.auth });
console.log(`encrypt: ${((performance.now() - t0) / N).toFixed(3)} ms per message (wall time, Node)`);
