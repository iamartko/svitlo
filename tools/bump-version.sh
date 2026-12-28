#!/bin/sh
# Нова версія сайту у форматі x.y.z: міняє номер усюди, де він потрібен, щоб телефони точно підхопили оновлення.
#   app.js     — APP_VERSION (напис «версія …» унизу сторінки)
#   sw.js      — назва кешу сервіс-воркера і ?v= у списку файлів оболонки
#   index.html — ?v= у посиланнях на style.css і app.js
# x — велика переробка, y — нова можливість, z — виправлення.   Приклад: tools/bump-version.sh 1.35.0
set -e
v="$1"
echo "$v" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "Використання: $0 x.y.z" >&2; exit 1; }
cd "$(dirname "$0")/.."
perl -pi -e "s/const APP_VERSION = '[^']*'/const APP_VERSION = '$v'/" app.js
perl -pi -e "s/const CACHE = 'svitlo-[^']*'/const CACHE = 'svitlo-$v'/; s/\?v=[0-9.]+/?v=$v/g" sw.js
perl -pi -e "s/\?v=[0-9.]+/?v=$v/g" index.html
grep -n "APP_VERSION = \|const CACHE\|?v=" app.js sw.js index.html
