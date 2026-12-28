-- Сповіщення в момент зміни стану: окрема позначка, щоб не плутати з попередженням за 30 хв.
ALTER TABLE watches ADD COLUMN last_now_key TEXT;
