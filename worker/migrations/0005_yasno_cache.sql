-- Власний кеш відповідей YASNO і пауза, якщо YASNO нас обмежив (кеш Cloudflare для fetch на workers.dev не працює).
CREATE TABLE IF NOT EXISTS yasno_cache (
  key        TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
