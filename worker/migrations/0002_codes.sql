-- Для бази, створеної до появи кодів доступу (застосовано 2026-12-27).
ALTER TABLE watches ADD COLUMN code_hash TEXT;
CREATE TABLE IF NOT EXISTS codes (
  code_hash  TEXT PRIMARY KEY,
  note       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
