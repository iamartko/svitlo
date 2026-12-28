-- Одна строка = одна адреса з увімкненими сповіщеннями на одному пристрої.
-- Вулицю й будинок зберігаємо лише для адрес зі сповіщеннями — щоб щогодини звіряти чергу з YASNO;
-- рядок видаляється, щойно сповіщення для адреси вимкнули.
CREATE TABLE IF NOT EXISTS watches (
  endpoint   TEXT NOT NULL,          -- адреса push-сервісу браузера
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  place_id   TEXT NOT NULL,          -- id адреси в localStorage пристрою
  label      TEXT NOT NULL,          -- «Дім», «Робота» або назва вулиці
  groups     TEXT NOT NULL,          -- ',GPV6.1,' або ',GPV2.1,GPV20.1,'
  street     TEXT,                   -- вулиця й будинок (як у довіднику) — щоб сервер сам уточнював чергу в YASNO;
  house      TEXT,                   --   NULL, якщо чергу обрано вручну
  checked_at INTEGER,                -- коли чергу востаннє звіряли з YASNO
  last_key   TEXT,                   -- остання межа, про яку вже попередили за 30 хв ('2026-12-27/38')
  last_now_key TEXT,                 -- остання межа, про яку сповістили в момент зміни ('2026-12-27/38/now')
  code_hash  TEXT,                   -- SHA-256 коду доступу, з яким увімкнено сповіщення
  created_at INTEGER NOT NULL,
  PRIMARY KEY (endpoint, place_id)
);

-- Події, для яких розсилку завершено (щоб не сканувати таблицю повторно).
CREATE TABLE IF NOT EXISTS runs (
  event_key TEXT PRIMARY KEY,
  done_at   INTEGER NOT NULL
);

-- Коди доступу до сповіщень (окремий код для кожної людини). Зберігаємо лише SHA-256 коду.
CREATE TABLE IF NOT EXISTS codes (
  code_hash  TEXT PRIMARY KEY,
  note       TEXT NOT NULL,          -- для кого код («мама», «Олег»)
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

-- Кеш відповідей YASNO (id вулиць і будинків — 7 днів, черги — 3 год): один запит до YASNO на адресу за TTL.
CREATE TABLE IF NOT EXISTS yasno_cache (
  key        TEXT PRIMARY KEY,       -- шлях і параметри запиту до YASNO
  body       TEXT NOT NULL,          -- відповідь (JSON)
  fetched_at INTEGER NOT NULL
);

-- Службові значення: yasno_pause_until — до коли не звертаємось до YASNO (він нас обмежив).
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
