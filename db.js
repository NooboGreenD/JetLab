/**
 * JetLab — слой базы данных (SQLite через better-sqlite3).
 * Схема: пользователи, сессии, CRM (клиенты, сделки, события, активности),
 * заявки сайта, журнал аудита.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.JETLAB_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_FILE = path.join(DATA_DIR, 'jetlab.db');
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/* ================= схема ================= */
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'manager' CHECK (role IN ('admin','manager')),
  full_name TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'individual' CHECK (type IN ('individual','company')),
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  service TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'new' CHECK (stage IN ('new','diagnosis','approval','work','done','declined')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high')),
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  request_id TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT
);

CREATE TABLE IF NOT EXISTS deal_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('call','meeting','email','note','task')),
  text TEXT NOT NULL,
  due_date TEXT,
  done INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  done_at TEXT
);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  service TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_deals_stage ON deals(stage);
CREATE INDEX IF NOT EXISTS idx_deals_client ON deals(client_id);
CREATE INDEX IF NOT EXISTS idx_deals_owner ON deals(owner_id);
CREATE INDEX IF NOT EXISTS idx_clients_phone ON clients(phone);
CREATE INDEX IF NOT EXISTS idx_clients_owner ON clients(owner_id);
CREATE INDEX IF NOT EXISTS idx_activities_client ON activities(client_id);
CREATE INDEX IF NOT EXISTS idx_activities_due ON activities(due_date, done);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
`);

/* ================= константы ================= */
const STAGES = [
  { id: 'new', name: 'Новые', color: '#1e64ff' },
  { id: 'diagnosis', name: 'Диагностика', color: '#ffe800' },
  { id: 'approval', name: 'Согласование', color: '#ff9a00' },
  { id: 'work', name: 'В работе', color: '#e4002b' },
  { id: 'done', name: 'Готово', color: '#3ddc84' },
  { id: 'declined', name: 'Отклонено', color: '#8a8a92' },
];
const ACTIVITY_KINDS = ['call', 'meeting', 'email', 'note', 'task'];

/* ================= пароли ================= */
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function verifyPassword(password, user) {
  const hash = crypto.scryptSync(String(password), user.salt, 64);
  const expected = Buffer.from(user.password_hash, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}
function makePassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: hashPassword(password, salt) };
}

/* ================= миграции старых данных ================= */
function migrateLegacyAuth() {
  const count = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (count > 0) return;
  const authFile = path.join(DATA_DIR, 'auth.json');
  const adminPw = process.env.JETLAB_ADMIN_PASSWORD || 'jetlab2026';
  if (fs.existsSync(authFile)) {
    try {
      const legacy = JSON.parse(fs.readFileSync(authFile, 'utf8'));
      db.prepare('INSERT INTO users (username, password_hash, salt, role, full_name) VALUES (?,?,?,?,?)')
        .run(legacy.username || 'admin', legacy.hash, legacy.salt, 'admin', 'Администратор');
      console.log('[db] учётная запись администратора перенесена из auth.json');
      return;
    } catch (e) {
      console.warn('[db] не удалось перенести auth.json:', e.message);
    }
  }
  const { salt, hash } = makePassword(adminPw);
  db.prepare('INSERT INTO users (username, password_hash, salt, role, full_name) VALUES (?,?,?,?,?)')
    .run('admin', hash, salt, 'admin', 'Администратор');
  console.log('[db] создана учётная запись администратора (admin)');
}

function migrateLegacyRequests() {
  const count = db.prepare('SELECT COUNT(*) c FROM requests').get().c;
  if (count > 0) return;
  const reqFile = path.join(DATA_DIR, 'requests.json');
  if (!fs.existsSync(reqFile)) return;
  try {
    const list = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
    const ins = db.prepare(`INSERT OR IGNORE INTO requests (id, name, phone, email, service, message, read, created_at)
      VALUES (@id, @name, @phone, @email, @service, @message, @read, @createdAt)`);
    for (const r of list) {
      ins.run({
        id: r.id || crypto.randomUUID(),
        name: r.name || '', phone: r.phone || '', email: r.email || '',
        service: r.service || '', message: r.message || '',
        read: r.read ? 1 : 0,
        createdAt: (r.createdAt || new Date().toISOString()).replace('T', ' ').slice(0, 19),
      });
    }
    console.log(`[db] перенесено заявок из requests.json: ${list.length}`);
  } catch (e) {
    console.warn('[db] не удалось перенести requests.json:', e.message);
  }
}

/* ================= демо-данные ================= */
function seedDemo() {
  const userCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (userCount > 1) return; // уже настроено

  // второй сотрудник — менеджер
  const mgrExists = db.prepare('SELECT id FROM users WHERE username = ?').get('manager');
  if (!mgrExists) {
    const { salt, hash } = makePassword('manager2026');
    db.prepare('INSERT INTO users (username, password_hash, salt, role, full_name) VALUES (?,?,?,?,?)')
      .run('manager', hash, salt, 'manager', 'Менеджер по работе с клиентами');
  }
  const admin = db.prepare("SELECT id FROM users WHERE role='admin' LIMIT 1").get();
  const manager = db.prepare("SELECT id FROM users WHERE username='manager'").get();
  const ownerId = manager ? manager.id : admin.id;

  const clientCount = db.prepare('SELECT COUNT(*) c FROM clients').get().c;
  if (clientCount > 0) return;

  const insertClient = db.prepare(`INSERT INTO clients (name, type, phone, email, tags, source, comment, owner_id, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const insertDeal = db.prepare(`INSERT INTO deals (client_id, title, service, amount, stage, priority, owner_id, position, created_at, updated_at, closed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const insertEvent = db.prepare(`INSERT INTO deal_events (deal_id, from_stage, to_stage, user_id, created_at) VALUES (?,?,?,?,?)`);
  const insertAct = db.prepare(`INSERT INTO activities (client_id, deal_id, kind, text, due_date, done, author_id, created_at, done_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);

  const clients = [
    ['ООО «Северный двор»', 'company', '+7 (911) 123-45-67', 'office@sevdvor.ru', 'офис, договор', 'рекомендация', 'Обслуживание офиса: 5 МФУ, 8 ПК', 12],
    ['Ирина Соловьёва', 'individual', '+7 (921) 555-01-02', 'irina.s@mail.ru', 'частый клиент', 'сайт', 'HP LaserJet M404, заправка картриджей', 9],
    ['Сергей Кузнецов', 'individual', '+7 (911) 742-19-88', '', '', 'звонок', 'Ноутбук ASUS не включается', 5],
    ['ИП Петров А.В.', 'company', '+7 (921) 330-77-10', 'petrov@ip-petrov.ru', 'юрлицо', 'рекомендация', 'Копир Canon, обслуживание раз в квартал', 20],
    ['Мария Волкова', 'individual', '+7 (911) 009-33-21', 'volkova.m@yandex.ru', '', 'сайт', 'МФУ Samsung, полосы при печати', 3],
    ['ООО «Псковпечать»', 'company', '+7 (8112) 44-10-10', 'buh@pskovpechat.ru', 'опт', 'выставка', 'Принтеры для типографии, партия 3 шт', 30],
    ['Алексей Морозов', 'individual', '+7 (921) 611-54-03', '', 'гарантия', 'сайт', 'Картридж после заправки пачкает края', 1],
    ['Ольга Зайцева', 'individual', '+7 (911) 817-42-55', 'zayceva.olga@mail.ru', '', 'соцсети', 'Ноутбук греется, шумит кулер', 7],
  ];
  const now = Date.now();
  const iso = (daysAgo) => new Date(now - daysAgo * 86400000).toISOString().replace('T', ' ').slice(0, 19);
  const clientIds = [];
  clients.forEach((c, i) => {
    const created = iso(40 - i * 4);
    clientIds.push(insertClient.run(
      c[0], c[1], c[2], c[3], c[4], c[5], c[6], ownerId, created, created
    ).lastInsertRowid);
  });

  const deals = [
    [0, 'Обслуживание офиса: ТО 5 МФУ', 'Обслуживание офисов', 6000, 'work', 'high', 10],
    [1, 'Заправка картриджа HP CE255X', 'Заправка картриджей', 900, 'done', 'normal', -3],
    [2, 'Ремонт ноутбука ASUS: не включается', 'Ремонт ноутбуков', 3500, 'approval', 'high', 2],
    [3, 'Профилактика копира Canon', 'Обслуживание офисов', 2500, 'diagnosis', 'normal', 1],
    [4, 'Ремонт МФУ Samsung: полосы', 'Ремонт МФУ', 2200, 'new', 'normal', 0],
    [5, 'Партия принтеров для типографии', 'Продажа/ремонт печати', 45000, 'approval', 'high', 6],
    [6, 'Гарантийная перезаправка', 'Заправка картриджей', 0, 'done', 'low', -1],
    [7, 'Чистка ноутбука, замена термопасты', 'Ремонт ноутбуков', 1500, 'work', 'normal', 3],
    [0, 'Замена БП в рабочей станции', 'Ремонт ПК', 2800, 'new', 'normal', 0],
    [4, 'Настройка МФУ по сети', 'Установка и настройка', 900, 'declined', 'low', -5],
  ];
  const dealIds = [];
  deals.forEach((d, i) => {
    const created = iso(Math.max(0, 12 - i));
    const closed = d[4] === 'done' || d[4] === 'declined' ? iso(Math.max(0, 6 - i)) : null;
    const id = insertDeal.run(
      clientIds[d[0]], d[1], d[2], d[3], d[4], d[5], ownerId, i, created,
      closed || created, closed
    ).lastInsertRowid;
    dealIds.push(id);
    if (d[4] !== 'new') insertEvent.run(id, 'new', d[4], ownerId, created);
  });

  const acts = [
    [0, 0, 'call', 'Созвонились: согласовали график ТО на квартал', null, 1, -2],
    [0, 0, 'task', 'Выставить счёт за ТО за октябрь', dateStr(1), 0, -1],
    [1, 1, 'note', 'Картридж заправлен, тест печати пройден', null, 1, -3],
    [2, 2, 'meeting', 'Мастер выезжал на диагностику: вышла плата питания', null, 1, -2],
    [2, 2, 'task', 'Согласовать стоимость ремонта с клиентом', dateStr(2), 0, -1],
    [3, 3, 'call', 'Клиент подтвердил визит мастера', null, 1, -1],
    [4, 4, 'note', 'Клиент прислал фото полос на печати', null, 1, 0],
    [4, 4, 'task', 'Перезвонить и назвать стоимость ремонта', dateStr(0), 0, 0],
    [5, 5, 'email', 'Отправлено коммерческое предложение на 3 принтера', null, 1, -4],
    [6, 6, 'call', 'Перезаправили бесплатно по гарантии', null, 1, -1],
    [7, 7, 'task', 'Записать на чистку удобное время', dateStr(-1), 0, -2],
    [7, 7, 'meeting', 'Осмотрели ноутбук: кулер забит пылью', null, 1, -1],
  ];
  function dateStr(offsetDays) {
    const d = new Date(now + offsetDays * 86400000);
    return d.toISOString().slice(0, 10);
  }
  for (const [ci, di, kind, text, due, done, daysAgo] of acts) {
    insertAct.run(clientIds[ci], dealIds[di], kind, text, due, done, ownerId, iso(Math.abs(daysAgo)), done ? iso(Math.abs(daysAgo)) : null);
  }

  console.log('[db] добавлены демонстрационные данные CRM и пользователь manager/manager2026');
}

/* ================= инициализация ================= */
migrateLegacyAuth();
migrateLegacyRequests();
seedDemo();

// чистка просроченных сессий
db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());

/* ================= хелперы ================= */
function normalizePhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length > 10) d = d.slice(-10); // последние 10 цифр
  return d;
}

function audit(userId, action, entity, entityId, detail) {
  db.prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, detail) VALUES (?,?,?,?,?)')
    .run(userId || null, action, entity || '', String(entityId ?? ''), detail || '');
}

module.exports = { db, STAGES, ACTIVITY_KINDS, hashPassword, verifyPassword, makePassword, normalizePhone, audit, DATA_DIR };
