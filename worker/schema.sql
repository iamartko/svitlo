-- Одна строка = одна адреса з увімкненими сповіщеннями на одному пристрої.
-- Адресу (вулицю, будинок) не зберігаємо — лише черги і назву, яку людина дала адресі.
CREATE TABLE IF NOT EXISTS watches (
  endpoint   TEXT NOT NULL,          -- адреса push-сервісу браузера
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  place_id   TEXT NOT NULL,          -- id адреси в localStorage пристрою
  label      TEXT NOT NULL,          -- «Дім», «Робота» або назва вулиці
  groups     TEXT NOT NULL,          -- ',GPV6.1,' або ',GPV2.1,GPV20.1,'
  last_key   TEXT,                   -- останнє подія, про яку вже сповістили ('2026-12-27/38')
  created_at INTEGER NOT NULL,
  PRIMARY KEY (endpoint, place_id)
);

-- Події, для яких розсилку завершено (щоб не сканувати таблицю повторно).
CREATE TABLE IF NOT EXISTS runs (
  event_key TEXT PRIMARY KEY,
  done_at   INTEGER NOT NULL
);
