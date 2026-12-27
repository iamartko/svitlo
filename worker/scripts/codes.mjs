// Керування кодами доступу до сповіщень (база D1 на Cloudflare; з --local — локальна база wrangler dev).
//   node scripts/codes.mjs add "мама"         — створити код (показується ОДИН раз: у базі лише його хеш)
//   node scripts/codes.mjs list               — для кого видано, скільки адрес підписано, чи відкликано
//   node scripts/codes.mjs revoke "мама"      — відкликати за підписом (або за самим кодом); сповіщення цій людині припиняться
import { execFileSync } from 'node:child_process';
import { hashCode, normalizeCode } from '../src/index.js';

const args = process.argv.slice(2);
const local = args.includes('--local');
const [cmd, value] = args.filter(a => a !== '--local');
const sqlStr = s => `'${String(s).replace(/'/g, "''")}'`;

function d1(sql) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'svitlo-push', local ? '--local' : '--remote', '--json', '--command', sql], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  return JSON.parse(out).flatMap(r => r.results || []);
}

function newCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без I, O, 0, 1 — щоб не плутати
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const raw = [...bytes].map(b => alphabet[b % alphabet.length]).join('');
  return raw.slice(0, 4) + '-' + raw.slice(4);
}

if (cmd === 'add' && value) {
  const code = newCode();
  d1(`INSERT INTO codes (code_hash, note, created_at) VALUES (${sqlStr(await hashCode(code))}, ${sqlStr(value.slice(0, 60))}, ${Date.now()})`);
  console.log(`Код для «${value}»: ${code}`);
  console.log('Збережіть його зараз — у базі зберігається лише хеш, показати код повторно неможливо.');
} else if (cmd === 'list') {
  const rows = d1(`SELECT c.note, datetime(c.created_at / 1000, 'unixepoch') AS created, c.revoked_at IS NOT NULL AS revoked,
    (SELECT COUNT(*) FROM watches w WHERE w.code_hash = c.code_hash) AS places FROM codes c ORDER BY c.created_at`);
  if (!rows.length) console.log('Кодів ще немає.');
  for (const r of rows) console.log(`${r.revoked ? '✗ відкликано' : '✓ дійсний   '}  ${r.note}  ·  створено ${r.created} UTC  ·  адрес зі сповіщеннями: ${r.places}`);
} else if (cmd === 'revoke' && value) {
  const byCode = normalizeCode(value).length === 8 ? await hashCode(value) : null;
  const where = byCode ? `code_hash = ${sqlStr(byCode)}` : `note = ${sqlStr(value)}`;
  const found = d1(`SELECT note FROM codes WHERE ${where} AND revoked_at IS NULL`);
  if (!found.length) { console.log('Дійсного коду з таким підписом або значенням не знайдено.'); process.exit(1); }
  d1(`DELETE FROM watches WHERE code_hash IN (SELECT code_hash FROM codes WHERE ${where})`);
  d1(`UPDATE codes SET revoked_at = ${Date.now()} WHERE ${where} AND revoked_at IS NULL`);
  console.log(`Відкликано: ${found.map(r => r.note).join(', ')}. Сповіщення за цими кодами більше не надсилатимуться.`);
} else {
  console.log('Використання: node scripts/codes.mjs add "<для кого>" | list | revoke "<підпис або код>"  [--local]');
  process.exit(1);
}
