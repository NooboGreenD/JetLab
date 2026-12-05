/**
 * Перенос данных из SQLite (data/jetlab.db) в MySQL БД хостинга.
 *
 * Использование (на сервере, в каталоге сайта):
 *   1. Создайте БД в панели Beget (раздел MySQL) и запишите параметры
 *      подключения в data/db.config.json:
 *        { "driver": "mysql", "user": "login_БД", "password": "...", "database": "login_БД" }
 *   2. node scripts/sqlite-to-mysql.js
 *   3. Перезапустите приложение (touch tmp/restart.txt) — оно подключится к MySQL.
 *
 * Скрипт идемпотентен: повторный запуск не задваивает строки (INSERT IGNORE).
 * Схему в MySQL создаёт сам db.js при инициализации, демо-данные при
 * миграции не засеваются (JETLAB_DB_NO_SEED).
 */
process.env.JETLAB_DB_NO_SEED = '1';

const path = require('path');
const fs = require('fs');
const { ready, db, driver, DATA_DIR } = require('../db');

const TABLES = ['users', 'sessions', 'clients', 'deals', 'deal_events', 'activities', 'requests', 'audit_log', 'site_content',
  'install_projects', 'install_items', 'install_catalog', 'finance_transactions',
  'chat_messages', 'chat_attachments', 'chat_reads'];

async function main() {
  await ready;
  if (driver !== 'mysql') {
    console.error('MySQL не настроен: создайте data/db.config.json с {"driver":"mysql",...} и повторите.');
    process.exit(1);
  }
  const sqliteFile = path.join(DATA_DIR, 'jetlab.db');
  if (!fs.existsSync(sqliteFile)) {
    console.error(`Нет файла ${sqliteFile} — переносить нечего.`);
    process.exit(1);
  }
  const Database = require('better-sqlite3');
  const sqlite = new Database(sqliteFile, { readonly: true });

  let total = 0;
  for (const table of TABLES) {
    const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.length) {
      console.log(`— ${table}: нет в SQLite, пропуск`);
      continue;
    }
    const rows = sqlite.prepare(`SELECT * FROM ${table}`).all();
    if (!rows.length) {
      console.log(`— ${table}: 0 строк`);
      continue;
    }
    const colList = cols.map((c) => `\`${c}\``).join(', ');
    const marks = cols.map(() => '?').join(', ');
    const ins = db.prepare(`INSERT IGNORE INTO ${table} (${colList}) VALUES (${marks})`);
    let copied = 0;
    for (const row of rows) {
      const r = await ins.run(...cols.map((c) => (row[c] === undefined ? null : row[c])));
      copied += r.changes; // 0 — строка уже была (повторный запуск)
    }
    total += copied;
    console.log(`✓ ${table}: перенесено ${copied} из ${rows.length}`);
  }
  sqlite.close();
  console.log(`\nГотово. Всего перенесено строк: ${total}.`);
  console.log('Проверьте данные в phpMyAdmin и перезапустите приложение (touch tmp/restart.txt).');
}

main().catch((e) => {
  console.error('Ошибка переноса:', e);
  process.exit(1);
});
