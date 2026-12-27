// Генерує пару ключів VAPID. Приватний ключ пише в .dev.vars (у .gitignore) і НЕ виводить на екран;
// друкує лише публічний ключ — його вставляють у wrangler.toml (VAPID_PUBLIC) і app.js (VAPID_PUBLIC).
import { existsSync, writeFileSync } from 'node:fs';
import { bytesToB64u } from '../src/webpush.js';

const path = new URL('../.dev.vars', import.meta.url);
if (existsSync(path) && !process.argv.includes('--force')) {
  console.error('.dev.vars уже існує — нові ключі зламають наявні підписки. Додайте --force, якщо це справді потрібно.');
  process.exit(1);
}
const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
const pub = bytesToB64u(await crypto.subtle.exportKey('raw', keys.publicKey));
// Одинарні лапки: у .dev.vars (формат dotenv) так значення береться дослівно, без розбору екранування.
const privateJson = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d });
writeFileSync(path, `VAPID_PRIVATE_JWK='${privateJson}'\nVAPID_PUBLIC=${pub}\n`, { mode: 0o600 });
console.log(pub);
