#!/usr/bin/env node
/*
 * Автоматичний збір довідника адрес: відкриває сайт ДТЕК у справжньому Chrome (Playwright),
 * проходить перевірку Incapsula як звичайний відвідувач і запускає всередині сторінки той самий
 * tools/crawl-addresses.js, що й ручний збір через консоль. Результат пише в data/addresses.json.
 *
 *   cd tools && npm install
 *   node crawl-runner.mjs                       # повний збір (~50 хв)
 *   CRAWL_LIMIT=20 node crawl-runner.mjs        # пробний збір 20 вулиць у tools/.crawl-debug/
 *
 * Змінні середовища:
 *   CRAWL_LIMIT           — зібрати лише перші N вулиць (пробний запуск; data/addresses.json не змінюється)
 *   CRAWL_TARGET_MINUTES  — бюджет часу на повний збір (за замовчуванням 50)
 *   CRAWL_CONCURRENCY     — запитів одночасно (за замовчуванням 2)
 *   CRAWL_PASSES          — скільки разів повторювати збір для вулиць, що не вдались (за замовчуванням 3)
 *   CRAWL_OUT             — куди писати результат
 *   HEADLESS=1            — без вікна (Incapsula частіше блокує; на сервері краще xvfb-run)
 *
 * Код виходу: 0 — готово (файл оновлено або без змін), 2 — сайт не пустив / структура змінилась,
 * 3 — зібрано підозріло мало (файл не перезаписано).
 */
import { chromium } from 'playwright';
import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'tools/crawl-addresses.js');
const DEBUG_DIR = path.join(ROOT, 'tools/.crawl-debug');
const PAGE_URL = 'https://www.dtek-kem.com.ua/ua/shutdowns';

const LIMIT = Number(process.env.CRAWL_LIMIT) || 0;
const TARGET_MINUTES = Number(process.env.CRAWL_TARGET_MINUTES) || 50;
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY) || 2;
const PASSES = Number(process.env.CRAWL_PASSES) || 3;
const HEADLESS = process.env.HEADLESS === '1';
const OUT = process.env.CRAWL_OUT
  ? path.resolve(process.env.CRAWL_OUT)
  : LIMIT ? path.join(DEBUG_DIR, 'addresses.sample.json') : path.join(ROOT, 'data/addresses.json');

// Запобіжники для повного збору: не перезаписуємо довідник, якщо зібрано помітно менше, ніж було.
const MIN_SHARE_OF_PREVIOUS = 0.95;   // вулиць і будинків — не менше 95 % від попереднього довідника
const MAX_MISSING_SHARE = 0.02;       // вулиць, які так і не вдалося зібрати, — не більше 2 % (беремо з попереднього)

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
/** «57/2582 (2%)»; округлюємо вниз, щоб 100% було лише тоді, коли зібрано все. */
const progressText = (done, total) => `${done}/${total} (${total ? Math.floor(done / total * 100) : 0}%)`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function launch() {
  const args = ['--disable-blink-features=AutomationControlled'];
  try {
    return await chromium.launch({ channel: 'chrome', headless: HEADLESS, args });
  } catch (err) {
    log('Google Chrome не знайдено, пробую Chromium з Playwright:', err.message.split('\n')[0]);
    return chromium.launch({ headless: HEADLESS, args });
  }
}

async function dumpDebug(page, name) {
  try {
    await mkdir(DEBUG_DIR, { recursive: true });
    await page.screenshot({ path: path.join(DEBUG_DIR, name + '.png'), fullPage: true });
    await writeFile(path.join(DEBUG_DIR, name + '.html'), await page.content());
    log(`Знімок сторінки: tools/.crawl-debug/${name}.png`);
  } catch { /* сторінка могла вже закритись */ }
}

/** Відкриває сторінку й чекає, поки Incapsula пропустить і з'явиться форма зі списком вулиць. */
async function openShutdownsPage(page) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      // Чекаємо, поки Incapsula пропустить: на справжній сторінці є jQuery і ajaxUrl.
      await page.waitForFunction(() =>
        typeof window.jQuery === 'function' && document.querySelector('meta[name="ajaxUrl"]'),
      null, { timeout: 90_000, polling: 1000 });
      return true;
    } catch (err) {
      const seen = await page.evaluate(() => ({
        url: location.href,
        jquery: typeof window.jQuery,
        ajaxUrl: !!document.querySelector('meta[name="ajaxUrl"]'),
        streets: [...document.scripts].some(s => s.textContent.includes('DisconSchedule.streets =')),
        form: !!document.querySelector('#discon_form'),
        scripts: document.scripts.length,
        text: document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 200) : '',
      })).catch(e => ({ error: e.message }));
      log(`Сторінка ДТЕК не відкрилась (спроба ${attempt}): ${err.message.split('\n')[0]}. Заголовок: «${await page.title().catch(() => '?')}»`);
      log('Що є на сторінці:', JSON.stringify(seen));
      if (attempt === 3) { await dumpDebug(page, 'blocked'); return false; }
      await sleep(15_000 * attempt);
    }
  }
  return false;
}

/** Один прохід crawl-addresses.js у сторінці. Продовжує з localStorage, якщо попередній прохід щось не зібрав. */
async function runPass(page, pass, previous) {
  const hasList = await page.evaluate(() =>
    [...document.scripts].some(s => s.textContent.includes('DisconSchedule.streets =')));
  const fallbackStreets = !hasList && previous ? Object.keys(previous.streets) : null;
  if (!hasList) {
    if (!fallbackStreets) throw new Error('на сторінці немає списку вулиць, а попереднього довідника немає');
    if (pass === 1) log(`На сторінці немає форми і списку вулиць (екстрені відключення?) — беру ${fallbackStreets.length} вулиць з попереднього довідника.`);
  }
  await page.evaluate(({ limit, options, fallbackStreets }) => {
    window.__svitloCrawlNoDownload = true;
    window.__svitloCrawlOptions = options;
    if (fallbackStreets) window.__svitloCrawlStreets = fallbackStreets; else delete window.__svitloCrawlStreets;
    if (limit) window.__svitloCrawlLimit = limit; else delete window.__svitloCrawlLimit;
    delete window.__svitloCrawl;
  }, { limit: LIMIT, options: { targetMinutes: TARGET_MINUTES, concurrency: CONCURRENCY }, fallbackStreets });
  await page.addScriptTag({ path: SCRIPT });

  // Скрипт асинхронний — опитуємо його стан. Якщо стан так і не з'явився, скрипт завершився з помилкою одразу.
  const startedAt = Date.now();
  let lastLogged = 0;
  while (true) {
    await sleep(5000);
    const s = await page.evaluate(() => {
      const st = window.__svitloCrawl;
      if (!st) return null;
      return { finished: st.finished, error: st.error, done: Object.keys(st.progress.done).length, total: st.total };
    });
    if (!s) {
      if (Date.now() - startedAt > 60_000) throw new Error('crawl-addresses.js не стартував (див. консоль сторінки)');
      continue;
    }
    if (s.finished) break;
    if (Date.now() - lastLogged > 60_000) {
      log(`Прохід ${pass}: ${progressText(s.done, LIMIT ? Math.min(LIMIT, s.total) : s.total)}`);
      lastLogged = Date.now();
    }
  }
  return page.evaluate(() => ({
    result: window.__svitloCrawl.result,
    error: window.__svitloCrawl.error,
    total: window.__svitloCrawl.total,
    done: Object.keys(window.__svitloCrawl.progress.done),
    failed: window.__svitloCrawl.progress.failed,
  }));
}

/** Перетворює стиснений довідник у { вулиця: { будинок: ['GPV1.1', ...] } } для порівняння. */
function expand(dir) {
  const out = {};
  for (const [street, houses] of Object.entries(dir.streets)) {
    const h = {};
    for (const [house, g] of Object.entries(houses)) {
      h[house] = (Array.isArray(g) ? g : [g]).map(i => dir.groups[i]).sort();
    }
    out[street] = h;
  }
  return out;
}

function canonical(expanded) {
  const sortObj = o => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));
  return JSON.stringify(sortObj(Object.fromEntries(Object.entries(expanded).map(([s, h]) => [s, sortObj(h)]))));
}

/** Додає в результат вулиці, яких цього разу не вдалося зібрати, з попереднього довідника. */
function fillFromPrevious(result, previous, missingStreets) {
  const groupIndex = new Map(result.groups.map((g, i) => [g, i]));
  const idx = g => {
    if (!groupIndex.has(g)) { groupIndex.set(g, result.groups.length); result.groups.push(g); }
    return groupIndex.get(g);
  };
  const prev = expand(previous);
  const filled = [];
  for (const street of missingStreets) {
    if (!prev[street]) continue;
    const compact = {};
    for (const [house, gs] of Object.entries(prev[street])) {
      const list = gs.map(idx);
      compact[house] = list.length === 1 ? list[0] : list;
      result.houseCount++;
    }
    result.streets[street] = compact;
    filled.push(street);
  }
  result.streetCount = Object.keys(result.streets).length;
  return filled;
}

async function summary(lines) {
  const text = lines.join('\n');
  console.log('\n' + text);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, text + '\n');
}

async function main() {
  const started = Date.now();
  const previous = await readFile(path.join(ROOT, 'data/addresses.json'), 'utf8').then(JSON.parse).catch(() => null);

  const browser = await launch();
  const context = await browser.newContext({
    locale: 'uk-UA',
    timezoneId: 'Europe/Kyiv',
    viewport: { width: 1366, height: 900 },
    bypassCSP: true, // інакше політика безпеки сайту може не дати вставити скрипт збору
  });
  const page = await context.newPage();
  page.on('console', msg => {
    const t = msg.text();
    if (t.startsWith('[svitlo]') && (msg.type() !== 'log' || /Темп|Готово|Вулиць:/.test(t))) log(t);
  });
  page.on('pageerror', err => log('Помилка JS на сторінці:', err.message));

  let run = null;
  try {
    for (let pass = 1; pass <= PASSES; pass++) {
      if (!(await openShutdownsPage(page))) {
        await summary(['### Довідник адрес: ❌ сайт ДТЕК не пустив (Incapsula або зміна сторінки)']);
        return 2;
      }
      log(`Прохід ${pass} з ${PASSES}…`);
      run = await runPass(page, pass, previous);
      const wanted = LIMIT ? Math.min(LIMIT, run.total) : run.total;
      const missing = wanted - run.done.length;
      log(`Прохід ${pass}: зібрано ${progressText(run.done.length, wanted)}${run.error ? '; ' + run.error : ''}`);
      if (missing <= 0) break;
      if (pass < PASSES) await sleep(run.error ? 5 * 60_000 : 30_000); // після обмеження частоти — довша пауза
    }
  } catch (err) {
    log('Помилка:', err.message);
    await dumpDebug(page, 'error');
    await summary(['### Довідник адрес: ❌ ' + err.message]);
    return 2;
  } finally {
    await browser.close();
  }

  const { result } = run;
  const minutes = Math.round((Date.now() - started) / 60000);

  if (LIMIT) {
    await mkdir(path.dirname(OUT), { recursive: true });
    await writeFile(OUT, JSON.stringify(result));
    await summary([`### Довідник адрес: пробний збір ${result.streetCount} вулиць, ${result.houseCount} будинків за ${minutes} хв`,
      `Файл: ${path.relative(ROOT, OUT)}`]);
    return 0;
  }

  // Вулиці, які не вдалося зібрати за всі проходи, — з попереднього довідника (якщо їх небагато).
  const doneSet = new Set(run.done);
  const missingStreets = [...new Set(run.failed)].filter(s => !doneSet.has(s));
  const unknownMissing = run.total - run.done.length - missingStreets.length; // зупинились раніше, ніж дійшли до них
  if ((missingStreets.length + unknownMissing) / run.total > MAX_MISSING_SHARE) {
    await summary([`### Довідник адрес: ❌ не зібрано ${run.total - run.done.length} з ${run.total} вулиць — файл не змінено`,
      run.error || '']);
    return 3;
  }
  const filled = previous ? fillFromPrevious(result, previous, missingStreets) : [];

  if (previous) {
    const lowStreets = result.streetCount < previous.streetCount * MIN_SHARE_OF_PREVIOUS;
    const lowHouses = result.houseCount < previous.houseCount * MIN_SHARE_OF_PREVIOUS;
    if (lowStreets || lowHouses) {
      await summary([`### Довідник адрес: ❌ підозріло мало даних — файл не змінено`,
        `Було ${previous.streetCount} вулиць / ${previous.houseCount} будинків, зібрано ${result.streetCount} / ${result.houseCount}.`]);
      return 3;
    }
  }

  const changedStreets = previous ? countChangedStreets(expand(previous), expand(result)) : result.streetCount;
  const unchanged = previous && canonical(expand(previous)) === canonical(expand(result));
  if (unchanged) {
    await summary([`### Довідник адрес: без змін (${result.streetCount} вулиць, ${result.houseCount} будинків, ${minutes} хв)`]);
  } else {
    await writeFile(OUT, JSON.stringify(result));
    await summary([
      `### Довідник адрес оновлено: ${result.streetCount} вулиць, ${result.houseCount} будинків, ${result.groups.length} черг (${minutes} хв)`,
      previous ? `Було: ${previous.streetCount} вулиць, ${previous.houseCount} будинків. Змінилось вулиць: ${changedStreets}.` : '',
      filled.length ? `Не вдалося зібрати й узято з попереднього довідника: ${filled.join(', ')}` : '',
    ].filter(Boolean));
  }
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${unchanged ? 'false' : 'true'}\n`);
  return 0;
}

function countChangedStreets(a, b) {
  let n = 0;
  for (const s of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (JSON.stringify(a[s] && Object.entries(a[s]).sort()) !== JSON.stringify(b[s] && Object.entries(b[s]).sort())) n++;
  }
  return n;
}

process.exitCode = await main();
