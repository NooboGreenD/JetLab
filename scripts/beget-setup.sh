#!/usr/bin/env bash
# ============================================================
# JetLab → виртуальный хостинг Beget: настройка БЕЗ симлинков
# наружу и без чужих (root) каталогов.
#
# Запускать из корня проекта, лежащего ПРЯМО в папке сайта:
#   bash scripts/beget-setup.sh
#
# Что делает:
#   1. проверяет Node.js (18/20/22);
#   2. делает public_html НАСТОЯЩЕЙ папкой (убирает симлинк);
#   3. синхронизирует статику public/ → public_html/ (её отдаёт Apache);
#   4. пишет .htaccess (Passenger) в корень и в public_html;
#   5. создаёт tmp/restart.txt (маркер перезапуска Passenger);
#   6. выставляет читаемые права и права на запись для data/;
#   7. ставит зависимости и проверяет better-sqlite3.
# ============================================================
set -euo pipefail

APP_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_ROOT"
echo "==> Проект: $APP_ROOT"

# ---------- 1. Node.js ----------
if ! command -v node >/dev/null 2>&1; then
  echo "!! node не найден. Установите Node 18/20/22 в ~/.local"
  echo "   (docs/DEPLOY-BEGET.md, раздел «Установка Node.js»), затем повторите."
  exit 1
fi
NODE_BIN="$(command -v node)"
echo "==> Node: $(node -v)  ($NODE_BIN)"

# ---------- 2. public_html — настоящая папка ----------
# Симлинк public_html → чужой каталог нестабилен на Beget (403/FollowSymLinks).
# Источник статики — public/ внутри проекта; public_html — её копия для Apache.
if [ -L public_html ]; then
  OLD="$(readlink -f public_html 2>/dev/null || true)"
  rm -f public_html
  mkdir -p public_html
  if [ -n "$OLD" ] && [ -d "$OLD" ] && [ "$OLD" != "$(pwd -P)/public_html" ]; then
    cp -a "$OLD/." public_html/ 2>/dev/null || true
  fi
  echo "==> public_html был симлинком → заменён настоящей папкой"
else
  mkdir -p public_html
fi

# ---------- 3. Синхронизация статики ----------
cp -a public/. public_html/
echo "==> статика синхронизирована: public/ → public_html/"

# ---------- 4. .htaccess (Apache + Phusion Passenger) ----------
cat > .htaccess <<EOF
PassengerNodejs ${NODE_BIN}
PassengerAppRoot ${APP_ROOT}
PassengerAppType node
PassengerStartupFile server.js
PassengerAppEnv production
# PassengerFriendlyErrorPages on
<IfModule mod_deflate.c>
  AddOutputFilterByType DEFLATE text/html text/plain text/css text/javascript application/javascript application/json image/svg+xml
</IfModule>
# Без Cache-Control браузер кэширует js/css по эвристике («свежесть» = 10%
# от возраста файла) и после обновления показывает СТАРУЮ админку, хотя
# сервер уже новый. no-cache = перепроверка при каждой загрузке (304, дёшево).
<IfModule mod_headers.c>
  <FilesMatch "\\.(js|css|html|svg|png|jpg|jpeg|gif|webp|ico|woff2?)$">
    Header set Cache-Control "no-cache, must-revalidate"
  </FilesMatch>
</IfModule>
EOF
# Строку PassengerFriendlyErrorPages раскомментируйте ВРЕМЕННО для отладки:
# подробный отчёт об ошибке прямо в браузере (после отладки убрать обратно).
cp .htaccess public_html/.htaccess
echo "==> .htaccess создан (корень проекта и public_html)"

# ---------- 5. Маркер перезапуска Passenger ----------
mkdir -p tmp
touch tmp/restart.txt
echo "==> tmp/restart.txt обновлён"

# ---------- 6. Права ----------
# Делаем всё читаемым, data/ — ещё и на запись. Если каталог принадлежит root
# (загружен не тем пользователем) — chmod не сработает: пересоздайте файлы
# под своим пользователем (см. docs/DEPLOY-BEGET.md, «Миграция»).
chmod -R go+rX public public_html tmp 2>/dev/null || true
chmod go+rX .htaccess ./*.js package.json package-lock.json 2>/dev/null || true
mkdir -p data
chmod -R go+rwX data 2>/dev/null || true
chmod 755 . 2>/dev/null || true
echo "==> права выставлены"

# ---------- 7. Зависимости ----------
if [ ! -d node_modules/better-sqlite3 ]; then
  echo "==> npm install ..."
  npm install --no-audit --no-fund
fi
node -e "require('better-sqlite3')(':memory:'); console.log('==> better-sqlite3 работает ✓')"

cat <<'EOF'

============================================================
Готово!
  1. Откройте сайт в браузере (Ctrl+F5): / и /admin.
  2. Админка: логин admin, пароль jetlab2026 → смените пароль.
  3. После ЛЮБЫХ обновлений файлов выполняйте из корня проекта:
       bash scripts/beget-setup.sh
     (синхронизация статики + .htaccess + restart) — этого достаточно.
============================================================
EOF
