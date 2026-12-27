// Web Push без залежностей: шифрування повідомлення (RFC 8291, aes128gcm) і підпис VAPID (RFC 8292).
// Працює на WebCrypto — однаково в Cloudflare Workers і в Node 20+.

const enc = new TextEncoder();

export function b64uToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

export function bytesToB64u(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** Публічний ключ P-256 (65 байт, uncompressed) → JWK для імпорту. */
function rawPublicToJwk(raw) {
  return { kty: 'EC', crv: 'P-256', x: bytesToB64u(raw.slice(1, 33)), y: bytesToB64u(raw.slice(33, 65)), ext: true };
}

/**
 * Шифрує payload для підписки браузера.
 * @param {Uint8Array} payload
 * @param {{p256dh: string, auth: string}} keys — з PushSubscription.toJSON().keys
 * @param {{asKeyPair?: CryptoKeyPair, salt?: Uint8Array}} [fixed] — лише для тестових векторів
 */
export async function encryptPayload(payload, keys, fixed = {}) {
  const uaPublic = b64uToBytes(keys.p256dh);
  const authSecret = b64uToBytes(keys.auth);
  const asKeys = fixed.asKeyPair || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('jwk', rawPublicToJwk(uaPublic), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = fixed.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plaintext = concat(payload, new Uint8Array([2])); // 0x02 — роздільник останнього запису
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plaintext));

  const rs = 4096;
  const header = concat(salt, new Uint8Array([rs >>> 24, (rs >>> 16) & 255, (rs >>> 8) & 255, rs & 255]), new Uint8Array([asPublic.length]), asPublic);
  return concat(header, ciphertext);
}

/** Імпорт приватного ключа VAPID (JWK-рядок) один раз на запуск. */
export async function importVapidKey(jwkJson) {
  const jwk = JSON.parse(jwkJson);
  return crypto.subtle.importKey('jwk', { ...jwk, key_ops: ['sign'] }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

/** JWT для заголовка Authorization: vapid t=…, k=… (ES256, підпис у форматі r||s — саме те, що дає WebCrypto). */
export async function vapidJwt(audience, subject, privateKey, ttlSec = 12 * 3600) {
  const header = bytesToB64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = bytesToB64u(enc.encode(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + ttlSec, sub: subject })));
  const unsigned = `${header}.${claims}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(unsigned));
  return `${unsigned}.${bytesToB64u(sig)}`;
}

/**
 * Надсилає одне сповіщення. Повертає HTTP-статус push-сервісу.
 * @param {{endpoint: string, p256dh: string, auth: string}} sub
 * @param {object} message — буде JSON-ом у payload
 * @param {{publicKey: string, subject: string, privateKey: CryptoKey, jwtCache?: Map}} vapid
 * @param {{ttl?: number, urgency?: string, topic?: string}} [opts]
 */
export async function sendPush(sub, message, vapid, opts = {}) {
  const audience = new URL(sub.endpoint).origin;
  const cache = vapid.jwtCache || new Map();
  let jwt = cache.get(audience);
  if (!jwt) { jwt = await vapidJwt(audience, vapid.subject, vapid.privateKey); cache.set(audience, jwt); }

  const body = await encryptPayload(enc.encode(JSON.stringify(message)), { p256dh: sub.p256dh, auth: sub.auth });
  const headers = {
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(Math.max(60, Math.round(opts.ttl ?? 1800))),
    Urgency: opts.urgency || 'high',
    Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
  };
  if (opts.topic) headers.Topic = opts.topic;
  const res = await fetch(sub.endpoint, { method: 'POST', headers, body });
  return res.status;
}
