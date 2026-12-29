// Та сама логіка графіка, що й у app.js (daySchedule / hoursToSlots), — щоб сповіщення збігалися зі сторінкою.

export const TZ = 'Europe/Kyiv';

const HOUR_TO_SLOTS = {
  yes: ['on', 'on'], no: ['off', 'off'], first: ['off', 'on'], second: ['on', 'off'],
  maybe: ['maybe', 'maybe'], mfirst: ['maybe', 'on'], msecond: ['on', 'maybe'],
};

const partsFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
});
const WEEKDAY = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function kyivParts(date) {
  const p = Object.fromEntries(partsFmt.formatToParts(date).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: WEEKDAY[p.weekday] };
}

export function addDaysYmd(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function slotTime(index) {
  const minutes = (index * 30) % (24 * 60);
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
}

function hoursToSlots(hours) {
  const slots = [];
  for (let h = 1; h <= 24; h++) slots.push(...(HOUR_TO_SLOTS[hours[String(h)]] || ['none', 'none']));
  return slots;
}

/** Індекс fact.data: дата (Київ) → дані черг, щоб не перераховувати часові пояси для кожної черги. */
export function indexFacts(schedule) {
  const byYmd = {};
  for (const [ts, groups] of Object.entries(schedule?.fact?.data || {})) byYmd[kyivParts(new Date(Number(ts) * 1000)).ymd] = groups;
  return byYmd;
}

/** { kind: 'fact'|'plan'|'none', slots: string[48] } */
export function daySchedule(schedule, factsByYmd, ymd, weekday, group) {
  const fact = factsByYmd[ymd]?.[group];
  if (fact) return { kind: 'fact', slots: hoursToSlots(fact) };
  const plan = schedule?.preset?.data?.[group]?.[String(weekday)];
  if (plan) {
    const slots = hoursToSlots(plan);
    if (slots.some(s => s === 'off' || s === 'maybe')) return { kind: 'plan', slots };
  }
  return { kind: 'none', slots: new Array(48).fill('none') };
}

const RANK = { none: -1, on: 0, maybe: 1, off: 2 };

/** Найгірший стан серед черг адреси (як крапка в перемикачі на сторінці). */
export function worstState(states) {
  return states.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'none');
}

/**
 * Чи діють зараз графіки. ДТЕК повідомляє це лише текстом (kyiv.json → attention.text), напр.
 * «…введені екстрені відключення… Графіки відключень при цьому не діють…». Та сама перевірка, що й у app.js.
 */
export function schedulesSuspended(text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, ' ');
  return /графік\S*( \S+){0,3} не діють/.test(t) || /екстрен\S* відключен/.test(t);
}
