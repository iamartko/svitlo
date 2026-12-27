// Віддає приватний ключ VAPID із .dev.vars у stdout — лише для передачі в `wrangler secret put` через конвеєр.
import { readFileSync } from 'node:fs';
const line = readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').split('\n').find(l => l.startsWith('VAPID_PRIVATE_JWK='));
process.stdout.write(line.slice('VAPID_PRIVATE_JWK='.length).replace(/^'|'$/g, ''));
