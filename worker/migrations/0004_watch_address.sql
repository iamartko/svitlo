-- Сервер сам уточнює черги адрес зі сповіщеннями в YASNO (recheckQueues): потрібні вулиця й будинок.
ALTER TABLE watches ADD COLUMN street TEXT;
ALTER TABLE watches ADD COLUMN house TEXT;
ALTER TABLE watches ADD COLUMN checked_at INTEGER;
