#!/usr/bin/env bash
# Збір довідника адрес на власному комп'ютері — те саме, що робить GitHub Action «Довідник адрес».
#
#   tools/crawl-local.sh          повний збір (~50 хв) → data/addresses.json, потім питає, чи комітити й пушити
#   tools/crawl-local.sh 20       пробний збір 20 вулиць → tools/.crawl-debug/addresses.sample.json (нічого не комітить)
#
# Потрібні Node.js 18+ і Google Chrome. Під час збору відкриється вікно Chrome — не закривайте його.
# Комп'ютер не засне, поки триває збір (caffeinate на macOS).
# Змінні для тонкого налаштування: CRAWL_TARGET_MINUTES, CRAWL_CONCURRENCY, CRAWL_PASSES (див. README).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
FILE="data/addresses.json"
LIMIT="${1:-}"

if [[ -n "$LIMIT" && ! "$LIMIT" =~ ^[0-9]+$ ]]; then
  echo "Використання: tools/crawl-local.sh [кількість вулиць для пробного збору]" >&2
  exit 1
fi
command -v node >/dev/null || { echo "Потрібен Node.js 18+ (https://nodejs.org)" >&2; exit 1; }

# Повний збір порівнюється з поточним довідником — беремо найсвіжіший з GitHub.
if [[ -z "$LIMIT" ]]; then
  if ! git diff --quiet -- "$FILE"; then
    echo "У $FILE є незакомічені зміни. Закомітьте або скасуйте їх перед збором." >&2
    exit 1
  fi
  echo "Оновлюю репозиторій (git pull)…"
  git pull --ff-only --quiet || echo "Не вдалося оновитися з GitHub — збираю з тим, що є локально."
fi

# Залежності (Playwright) — лише якщо їх ще немає або змінився package-lock.json.
if [[ ! -d tools/node_modules/playwright || tools/package-lock.json -nt tools/node_modules/.package-lock.json ]]; then
  echo "Встановлюю залежності…"
  (cd tools && npm ci --no-audit --no-fund --silent)
fi

KEEP_AWAKE=()
command -v caffeinate >/dev/null && KEEP_AWAKE=(caffeinate -dims)

set +e
CRAWL_LIMIT="$LIMIT" ${KEEP_AWAKE[@]+"${KEEP_AWAKE[@]}"} node tools/crawl-runner.mjs
code=$?
set -e
case $code in
  0) ;;
  2) echo "Сайт ДТЕК не пустив або збір зупинився через помилки. Знімки — у tools/.crawl-debug/." >&2; exit $code ;;
  3) echo "Результат підозрілий (замало вулиць чи будинків) — $FILE не змінено." >&2; exit $code ;;
  *) echo "Збір завершився з помилкою (код $code)." >&2; exit $code ;;
esac

[[ -n "$LIMIT" ]] && { echo "Пробний збір готовий: tools/.crawl-debug/addresses.sample.json"; exit 0; }

if git diff --quiet -- "$FILE"; then
  echo "Довідник не змінився — комітити нічого."
  exit 0
fi

git --no-pager diff --stat -- "$FILE"
[[ -t 0 ]] || { echo "Довідник оновлено, але не закомічено (неінтерактивний запуск)."; exit 0; }
read -r -p "Закомітити й запушити новий довідник у main? [т/N] " answer
if [[ ! "$answer" =~ ^([тТyY]|так|yes)$ ]]; then
  echo "Не комічу. Файл оновлено локально: $FILE"
  exit 0
fi

# Публікувати можна лише з акаунта iamartko (див. CLAUDE.md).
login="$(gh api user -q .login 2>/dev/null || true)"
if [[ "$login" != "iamartko" ]]; then
  echo "gh увійшов як «${login:-ніхто}», а потрібен iamartko (gh auth login). Файл оновлено локально, не запушено." >&2
  exit 1
fi

git add "$FILE"
git commit -q -m "Довідник адрес: оновлення $(date -u +%Y-%m-%d) (збір з власного комп'ютера)"
git pull --rebase --autostash --quiet
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push --quiet
echo "Готово: довідник запушено, GitHub Pages опублікує його за кілька хвилин."
