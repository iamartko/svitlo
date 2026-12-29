/*
 * Збирає довідник «вулиця → будинок → черга» з сайту ДТЕК Київські електромережі.
 *
 * Як запустити вручну:
 *   1. Відкрийте https://www.dtek-kem.com.ua/ua/shutdowns у звичайному Chrome.
 *   2. Відкрийте DevTools → Console, вставте весь цей файл і натисніть Enter.
 *   3. Зачекайте ~50 хв (≈2 590 вулиць). Прогрес і орієнтовний час завершення видно в консолі.
 *   4. Наприкінці браузер завантажить файл addresses.json — покладіть його в data/addresses.json.
 *
 * Автоматично те саме робить tools/crawl-runner.mjs (Playwright) — його запускає GitHub Action
 * .github/workflows/addresses.yml і сам комітить новий довідник.
 *
 * Якщо вкладку закрили — запустіть знову: прогрес зберігається в localStorage і збір продовжиться.
 * Зупинити: window.__svitloCrawl.stop = true
 * Тестовий запуск на N вулицях: перед вставкою виконайте window.__svitloCrawlLimit = 20
 * Інший бюджет часу: window.__svitloCrawlOptions = { targetMinutes: 40 } (див. DEFAULTS нижче).
 *
 * Скрипт робить рівно ті самі запити, що й форма на сторінці (POST /ua/ajax, method=getHomeNum),
 * по одному на вулицю. Запити рівномірно розподілені на весь бюджет часу (targetMinutes):
 * кожен наступний стартує через ~targetMinutes / кількість вулиць (±30 %), незалежно від того,
 * скільки відповідає сайт, — тому загальний час передбачуваний. Одночасно в роботі не більше
 * concurrency запитів; якщо через збої відстаємо від графіка, інтервал скорочується, але не нижче
 * minIntervalMs, щоб не навантажувати сайт.
 */
(async () => {
  const DEFAULTS = {
    targetMinutes: 50,     // бюджет на повний збір (≈1.16 с на вулицю); з повторами й запуском — до години
    concurrency: 2,        // скільки запитів може бути «в дорозі» одночасно (щоб повільні відповіді не з'їдали час)
    minIntervalMs: 700,    // найменший проміжок між стартами запитів
  };
  const opts = Object.assign({}, DEFAULTS, window.__svitloCrawlOptions || {});
  const MAX_RETRIES = 3;
  const MAX_CONSECUTIVE_FAILS = 8; // імовірно, нас заблокували — зупиняємось
  const LS_KEY = 'svitlo.crawl.progress.v1';

  if (typeof $ === 'undefined' || !$.post) {
    console.error('[svitlo] Запускайте скрипт на сторінці https://www.dtek-kem.com.ua/ua/shutdowns');
    return;
  }
  const ajaxUrl = document.querySelector('meta[name="ajaxUrl"]')?.content;
  // Пропускаємо сам цей скрипт, якщо його вставлено тегом <script> (crawl-runner.mjs): у ньому теж є цей рядок.
  const self = document.currentScript;
  const inline = [...document.scripts].filter(s => s !== self).map(s => s.textContent)
    .find(t => t.includes('DisconSchedule.streets ='));
  // Під час екстрених відключень ДТЕК прибирає зі сторінки форму і список вулиць, але запит getHomeNum працює.
  // Тоді список вулиць можна передати ззовні: window.__svitloCrawlStreets = [...] (crawl-runner.mjs бере його з data/addresses.json).
  const fallback = Array.isArray(window.__svitloCrawlStreets) && window.__svitloCrawlStreets.length ? window.__svitloCrawlStreets : null;
  if (!ajaxUrl || (!inline && !fallback)) {
    console.error('[svitlo] Не знайдено список вулиць або ajaxUrl — структура сайту змінилась ' +
      '(або діють екстрені відключення: тоді задайте window.__svitloCrawlStreets).');
    return;
  }
  let streets;
  if (inline) {
    const start = inline.indexOf('[', inline.indexOf('DisconSchedule.streets ='));
    streets = JSON.parse(inline.slice(start, inline.indexOf(']', start) + 1));
  } else {
    streets = fallback;
    console.warn(`[svitlo] На сторінці немає списку вулиць — беру переданий (${streets.length}). Нові вулиці ДТЕК так не з'являться.`);
  }
  const updateFact = $('#discon_form input[name="updateFact"]').val() || '';

  const saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
  const progress = saved && saved.total === streets.length ? saved : { total: streets.length, done: {}, failed: [] };
  progress.failed = []; // невдалі минулого запуску немає в done — їх буде запитано ще раз
  const state = window.__svitloCrawl = { stop: false, progress, total: streets.length, finished: false, error: null };

  const limit = Number(window.__svitloCrawlLimit) || streets.length;
  const todo = streets.slice(0, limit).filter(s => !(s in progress.done));
  console.log(`[svitlo] Вулиць: ${streets.length}, уже зібрано: ${Object.keys(progress.done).length}, залишилось: ${todo.length}`);

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const request = street => new Promise((resolve, reject) => {
    $.post(ajaxUrl, {
      method: 'getHomeNum',
      data: [{ name: 'street', value: street }, { name: 'updateFact', value: updateFact }],
    }, resolve, 'JSON').fail(xhr => reject(new Error('HTTP ' + xhr.status)));
  });

  // Графік стартів: базовий інтервал — бюджет на всі вулиці міста; дедлайн — для тих, що залишились
  // (тож продовження після перерви йде тим самим темпом, а не розтягується на весь бюджет).
  const baseInterval = opts.targetMinutes * 60000 / streets.length;
  const startedAt = Date.now();
  const deadline = startedAt + todo.length * baseInterval;
  let nextAt = startedAt;
  let notStarted = todo.length;
  const takeSlot = async () => {
    const now = Date.now();
    const at = Math.max(now, nextAt);
    const catchUp = (deadline - at) / Math.max(1, notStarted);
    const interval = Math.max(opts.minIntervalMs, Math.min(baseInterval, catchUp));
    nextAt = at + interval * (0.7 + Math.random() * 0.6);
    if (at > now) await sleep(at - now);
  };
  const fmtMin = ms => Math.max(0, Math.round(ms / 60000)) + ' хв';
  console.log(`[svitlo] Темп: ~${(baseInterval / 1000).toFixed(2)} с на вулицю, до ${opts.concurrency} запитів одночасно, ` +
    `орієнтовно ${fmtMin(deadline - startedAt)}.`);

  let consecutiveFails = 0;
  let finishedCount = 0;
  let nextIndex = 0;
  const halted = () => state.stop || state.error;

  const crawlStreet = async street => {
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      if (halted()) return null;
      if (attempt === 1) notStarted--;
      await takeSlot();
      try {
        const ans = await request(street);
        if (!ans || ans.result !== true) throw new Error('result=false');
        const houses = {};
        for (const [house, info] of Object.entries(ans.data || {})) {
          houses[house] = (info && Array.isArray(info.sub_type_reason)) ? info.sub_type_reason : [];
        }
        return houses;
      } catch (err) {
        console.warn(`[svitlo] ${street}: спроба ${attempt} — ${err.message}`);
        if (attempt < MAX_RETRIES) await sleep(3000 * attempt);
      }
    }
    return null;
  };

  const worker = async () => {
    while (!halted() && nextIndex < todo.length) {
      const street = todo[nextIndex++];
      const houses = await crawlStreet(street);
      if (houses) {
        progress.done[street] = houses;
        consecutiveFails = 0;
      } else if (!halted()) {
        progress.failed.push(street);
        if (++consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
          state.error = 'Забагато помилок поспіль — імовірно, сайт обмежив запити. Спробуйте пізніше (прогрес збережено).';
          console.error('[svitlo] ' + state.error);
        }
      }
      finishedCount++;
      if (finishedCount % 10 === 0 || finishedCount === todo.length) {
        localStorage.setItem(LS_KEY, JSON.stringify(progress));
        const n = Object.keys(progress.done).length;
        const elapsed = Date.now() - startedAt;
        const eta = elapsed / finishedCount * (todo.length - finishedCount);
        console.log(`[svitlo] ${n}/${streets.length} (${Math.round(n / streets.length * 100)}%) — ${street}; ` +
          `минуло ${fmtMin(elapsed)}, залишилось ~${fmtMin(eta)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency, todo.length)) }, worker));
  if (state.stop) console.warn('[svitlo] Зупинено вручну.');
  localStorage.setItem(LS_KEY, JSON.stringify(progress));

  // Компактний формат: черги — індекси в масиві groups.
  const groupIndex = new Map();
  const groups = [];
  const idx = g => {
    if (!groupIndex.has(g)) { groupIndex.set(g, groups.length); groups.push(g); }
    return groupIndex.get(g);
  };
  const out = {};
  let houseCount = 0;
  for (const [street, houses] of Object.entries(progress.done)) {
    const compact = {};
    for (const [house, gs] of Object.entries(houses)) {
      const list = gs.filter(g => /^GPV\d+\.\d+$/.test(g)).map(idx);
      compact[house] = list.length === 1 ? list[0] : list;
      houseCount++;
    }
    out[street] = compact;
  }
  const result = {
    v: 1,
    updated: new Date().toISOString().slice(0, 10),
    source: 'https://www.dtek-kem.com.ua/ua/shutdowns',
    streetCount: Object.keys(out).length,
    houseCount,
    groups,
    streets: out,
  };
  state.result = result;
  state.finished = true;

  const complete = Object.keys(progress.done).length === streets.length;
  console.log(`[svitlo] Готово: ${result.streetCount} вулиць, ${houseCount} будинків, черг: ${groups.length}. Невдалих: ${progress.failed.length}.`);
  if ((complete || window.__svitloCrawlLimit) && !window.__svitloCrawlNoDownload) {
    const blob = new Blob([JSON.stringify(result)], { type: 'application/json' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'addresses.json' });
    document.body.append(a);
    a.click();
    a.remove();
    if (complete) localStorage.removeItem(LS_KEY);
  } else if (!complete && !window.__svitloCrawlLimit) {
    console.warn('[svitlo] Збір не завершено — запустіть скрипт ще раз, щоб продовжити.');
  }
})();
