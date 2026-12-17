#!/usr/bin/env bash
# Безопасное обновление JetLab на хостинге ОДНОЙ командой:
#
#   bash scripts/update-beget.sh
#
# Что делает (по порядку):
#   1. Бэкап data/ в ~/jetlab-backups/ — ДО любых изменений;
#   2. Скачивает свежий main с GitHub и кладёт код поверх проекта
#      (в архиве нет data/, node_modules, tmp, .htaccess, public_html —
#      данные и настройки хостинга не затираются);
#   3. npm install (если обновились зависимости);
#   4. scripts/beget-setup.sh: статика из public/, .htaccess, рестарт;
#   5. ПРОВЕРКА: контрольная сумма БД до/после — учётные записи и пароли
#      не изменились (иначе — предупреждение с инструкцией отката).
#
# Откат данных при любом сбое:
#   tar -xzf ~/jetlab-backups/data-ГГГГММДД-ЧЧММСС.tar.gz
#
# Запускать из корня проекта JetLab.
set -euo pipefail

APP_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$APP_ROOT"

if [ ! -f package.json ] || [ ! -f scripts/beget-setup.sh ]; then
  echo "!! Запускайте из корня проекта JetLab (нет package.json / scripts/beget-setup.sh)"
  exit 1
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$HOME/jetlab-backups"
mkdir -p "$BACKUP_DIR"

# ---------- 1. бэкап данных ----------
if [ -d data ] && [ -n "$(ls -A data 2>/dev/null)" ]; then
  tar -czf "$BACKUP_DIR/data-$STAMP.tar.gz" data/
  echo "==> Бэкап данных: $BACKUP_DIR/data-$STAMP.tar.gz"
else
  echo "==> data/ пуста — бэкап не нужен"
fi

# контрольная сумма БД до обновления (sqlite + wal/shm, если есть)
db_sum() {
  if [ -f data/jetlab.db ]; then
    cat data/jetlab.db data/jetlab.db-wal data/jetlab.db-shm 2>/dev/null | cksum
  fi
}
SUM_BEFORE="$(db_sum || true)"

# ---------- 2. свежий код с GitHub ----------
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "==> Скачиваю main с GitHub…"
wget -q "https://github.com/NooboGreenD/JetLab/archive/refs/heads/main.tar.gz" -O "$TMP/main.tar.gz"
tar -xzf "$TMP/main.tar.gz" -C "$TMP"
cp -r "$TMP/JetLab-main/." .
echo "==> Код обновлён (data/ не затронута)"

# ---------- 3. зависимости ----------
if [ -f package.json ]; then
  echo "==> npm install…"
  npm install --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund
fi

# ---------- 4. статика, .htaccess, рестарт ----------
bash scripts/beget-setup.sh

# ---------- 5. проверка: данные и пароли не изменились ----------
SUM_AFTER="$(db_sum || true)"
if [ -n "$SUM_BEFORE" ] && [ "$SUM_BEFORE" = "$SUM_AFTER" ]; then
  echo "==> БД не изменилась (контрольная сумма совпала): пароли и данные сохранены ✓"
elif [ -n "$SUM_BEFORE" ]; then
  echo "!! ВНИМАНИЕ: файл БД ИЗМЕНИЛСЯ во время обновления."
  echo "   Восстановите данные из бэкапа:"
  echo "     tar -xzf $BACKUP_DIR/data-$STAMP.tar.gz"
  exit 1
else
  echo "==> БД до обновления не существовала — создастся при первом входе"
fi

echo "==> Обновление завершено: https://$(grep -m1 -oE '^[[:space:]]*ServerName[[:space:]]+.+' .htaccess 2>/dev/null | awk '{print $2}')/admin/ (бэкап: $BACKUP_DIR/data-$STAMP.tar.gz)"
