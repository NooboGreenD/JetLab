#!/usr/bin/env bash
# ============================================================
# JetLab → виртуальный хостинг Beget: первичная настройка.
#
# Запускать ВНУТРИ docker-окружения (после `ssh localhost -p 222`),
# из корня загруженного проекта:
#   bash scripts/beget-setup.sh
#
# Скрипт: проверяет Node, создаёт .htaccess (Passenger),
# симлинк public_html → public, tmp/restart.txt,
# ставит зависимости и проверяет нативный модуль SQLite.
# ============================================================
set -euo pipefail

APP_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_ROOT"
echo "==> Каталог проекта: $APP_ROOT"

# ---------- 1. Node.js ----------
if ! command -v node >/dev/null 2>&1; then
  echo "!! node не найден. Установите Node.js 20.x или 22.x в ~/.local"
  echo "   (инструкция: docs/DEPLOY-BEGET.md, раздел «Установка Node.js»)."
  exit 1
fi
NODE_BIN="$(command -v node)"
echo "==> Node: $(node -v)  ($NODE_BIN)"
case "$(node -v)" in
  v18.*|v20.*|v22.*) ;;
  *)
    echo "!! Рекомендуется Node 18/20/22 — под них у better-sqlite3 есть готовые"
    echo "   бинарники. На других версиях потребуется компиляция (g++/python3)."
    ;;
esac

# ---------- 2. .htaccess (Apache + Phusion Passenger) ----------
# Основной — в корне папки сайта (рядом с public_html),
# дубль — внутри public/ (он станет DocumentRoot через симлинк).
HT_CONTENT="PassengerNodejs ${NODE_BIN}
PassengerAppRoot ${APP_ROOT}
PassengerAppType node
PassengerStartupFile server.js
PassengerAppEnv production"
printf '%s\n' "$HT_CONTENT" > "$APP_ROOT/.htaccess"
printf '%s\n' "$HT_CONTENT" > "$APP_ROOT/public/.htaccess"
echo "==> .htaccess создан (корень сайта и public/)"

# ---------- 3. public_html → public ----------
# Apache отдаёт DocumentRoot напрямую: в нём должны лежать только
# публичные файлы (public/), иначе станут доступны server.js и data/*.db.
if [ -L "$APP_ROOT/public_html" ]; then
  ln -sfn public "$APP_ROOT/public_html"
  echo "==> public_html (симлинк) обновлён → public"
elif [ -e "$APP_ROOT/public_html" ]; then
  # стандартная пустая директория от панели Beget — заменяем симлинком
  rm -rf "$APP_ROOT/public_html"
  ln -s public "$APP_ROOT/public_html"
  echo "==> public_html (директория от панели) заменена симлинком → public"
else
  ln -s public "$APP_ROOT/public_html"
  echo "==> public_html создан как симлинк → public"
fi

# ---------- 4. Маркер перезапуска Passenger ----------
mkdir -p "$APP_ROOT/tmp"
touch "$APP_ROOT/tmp/restart.txt"
echo "==> tmp/restart.txt создан/обновлён (перезапуск Passenger)"

# ---------- 5. Права (изоляция сайтов) ----------
chmod 755 "$APP_ROOT" "$APP_ROOT/public" 2>/dev/null || true
# Если включена изоляция сайтов, веб-сервер должен видеть ~/.local:
chmod 755 "$HOME" "$HOME/.local" "$HOME/.local/bin" 2>/dev/null || true

# ---------- 6. Зависимости ----------
if [ -d "$APP_ROOT/node_modules/better-sqlite3" ]; then
  echo "==> node_modules уже установлены (пропускаем npm install)"
else
  echo "==> npm install ..."
  npm install --no-audit --no-fund
fi

# ---------- 7. Проверка нативного модуля ----------
node -e "
const db = require('better-sqlite3')(':memory:');
db.exec('CREATE TABLE t(a)');
console.log('==> better-sqlite3 работает ✓');
"

cat <<'EOF'

============================================================
Готово! Дальше:
  1. Откройте сайт в браузере — приложение стартует с первого
     запроса (Passenger). Первый старт занимает ~1–2 секунды.
  2. Админка: /admin  (логин admin, пароль jetlab2026)
     → сразу смените пароль в разделе «Доступ».
  3. После любого обновления файлов выполняйте:
       touch tmp/restart.txt
     (из корня проекта) — иначе останется старый код.
============================================================
EOF
