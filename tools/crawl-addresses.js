/*
 * Збирає довідник «вулиця → будинок → черга» з сайту ДТЕК Київські електромережі.
 *
 * Як запустити:
 *   1. Відкрийте https://www.dtek-kem.com.ua/ua/shutdowns у звичайному Chrome.
 *   2. Відкрийте DevTools → Console, вставте весь цей файл і натисніть Enter.
 *   3. Зачекайте (~2 590 вулиць × ~1.5 с ≈ 1¼ год). Прогрес видно в консолі.
 *   4. Наприкінці браузер завантажить файл addresses.json — покладіть його в data/addresses.json.
 *
 * Якщо вкладку закрили — запустіть знову: прогрес зберігається в localStorage і збір продовжиться.
 * Зупинити: window.__svitloCrawl.stop = true
 * Тестовий запуск на N вулицях: перед вставкою виконайте window.__svitloCrawlLimit = 20
 *
 * Скрипт робить рівно ті самі запити, що й форма на сторінці (POST /ua/ajax, method=getHomeNum),
 * по одному на вулицю, з паузою між ними, щоб не навантажувати сайт.
 */
(async () => {
  const DELAY_MS = 1000;          // пауза між запитами (у середньому 1.5 с разом із добавкою)
  const JITTER_MS = 1000;         // випадкова добавка до паузи
  const MAX_RETRIES = 3;
  const MAX_CONSECUTIVE_FAILS = 8; // імовірно, нас заблокували — зупиняємось
  const LS_KEY = 'svitlo.crawl.progress.v1';

  if (typeof $ === 'undefined' || !$.post) {
    console.error('[svitlo] Запускайте скрипт на сторінці https://www.dtek-kem.com.ua/ua/shutdowns');
    return;
  }
  const ajaxUrl = document.querySelector('meta[name="ajaxUrl"]')?.content;
  const inline = [...document.scripts].map(s => s.textContent).find(t => t.includes('DisconSchedule.streets ='));
  if (!ajaxUrl || !inline) {
    console.error('[svitlo] Не знайдено список вулиць або ajaxUrl — структура сайту змінилась.');
    return;
  }
  const start = inline.indexOf('[', inline.indexOf('DisconSchedule.streets ='));
  const streets = JSON.parse(inline.slice(start, inline.indexOf(']', start) + 1));
  const updateFact = $('#discon_form input[name="updateFact"]').val() || '';

  const saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
  const progress = saved && saved.total === streets.length ? saved : { total: streets.length, done: {}, failed: [] };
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

  let consecutiveFails = 0;
  for (let i = 0; i < todo.length; i++) {
    if (state.stop) { console.warn('[svitlo] Зупинено вручну.'); break; }
    const street = todo[i];
    let ok = false;
    for (let attempt = 1; attempt <= MAX_RETRIES && !ok; attempt++) {
      try {
        const ans = await request(street);
        if (!ans || ans.result !== true) throw new Error('result=false');
        const houses = {};
        for (const [house, info] of Object.entries(ans.data || {})) {
          houses[house] = (info && Array.isArray(info.sub_type_reason)) ? info.sub_type_reason : [];
        }
        progress.done[street] = houses;
        ok = true;
      } catch (err) {
        console.warn(`[svitlo] ${street}: спроба ${attempt} — ${err.message}`);
        await sleep(3000 * attempt);
      }
    }
    if (ok) {
      consecutiveFails = 0;
    } else {
      progress.failed.push(street);
      if (++consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
        state.error = 'Забагато помилок поспіль — імовірно, сайт обмежив запити. Спробуйте пізніше (прогрес збережено).';
        console.error('[svitlo] ' + state.error);
        break;
      }
    }
    if (i % 10 === 0 || i === todo.length - 1) {
      localStorage.setItem(LS_KEY, JSON.stringify(progress));
      const n = Object.keys(progress.done).length;
      console.log(`[svitlo] ${n}/${streets.length} (${Math.round(n / streets.length * 100)}%) — ${street}`);
    }
    await sleep(DELAY_MS + Math.random() * JITTER_MS);
  }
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
  } else {
    console.warn('[svitlo] Збір не завершено — запустіть скрипт ще раз, щоб продовжити.');
  }
})();
