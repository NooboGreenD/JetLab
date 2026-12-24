/**
 * JetLab — слой базы данных.
 *
 * Единое асинхронное API:  await db.prepare(sql).get/all/run(...)
 *
 * Два бэкенда за одним API:
 *  - sqlite (по умолчанию) — файл data/jetlab.db: локальная разработка и тесты;
 *  - mysql — БД виртуального хостинга Beget: включается файлом
 *    data/db.config.json  { "driver": "mysql", "user": ..., "password": ...,
 *    "database": ... } (хост localhost по умолчанию; можно socketPath/port).
 *
 * Схема: пользователи, сессии, CRM (клиенты, сделки, события, активности),
 * заявки сайта, журнал аудита.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.JETLAB_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ================= конфигурация ================= */
function loadDbConfig() {
  let fileCfg = {};
  try {
    fileCfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'db.config.json'), 'utf8'));
  } catch { /* нет файла — работаем по умолчанию */ }
  const envCfg = {};
  if (process.env.JETLAB_DB_DRIVER) envCfg.driver = process.env.JETLAB_DB_DRIVER;
  if (process.env.JETLAB_DB_HOST) envCfg.host = process.env.JETLAB_DB_HOST;
  if (process.env.JETLAB_DB_USER) envCfg.user = process.env.JETLAB_DB_USER;
  if (process.env.JETLAB_DB_PASSWORD) envCfg.password = process.env.JETLAB_DB_PASSWORD;
  if (process.env.JETLAB_DB_DATABASE) envCfg.database = process.env.JETLAB_DB_DATABASE;
  if (process.env.JETLAB_DB_SOCKET) envCfg.socketPath = process.env.JETLAB_DB_SOCKET;
  return { driver: 'sqlite', host: 'localhost', ...fileCfg, ...envCfg };
}
const cfg = loadDbConfig();
const driver = cfg.driver === 'mysql' ? 'mysql' : 'sqlite';

/* ================= бэкенды ================= */
function makeSqliteBackend() {
  const Database = require('better-sqlite3');
  const dbFile = path.join(DATA_DIR, 'jetlab.db');
  const conn = new Database(dbFile);
  conn.pragma('journal_mode = WAL');
  conn.pragma('foreign_keys = ON');
  return {
    kind: 'sqlite',
    async exec(sql) { conn.exec(sql); },
    async get(sql, args) { return conn.prepare(sql).get(...args) ?? null; },
    async all(sql, args) { return conn.prepare(sql).all(...args); },
    async run(sql, args) {
      const r = conn.prepare(sql).run(...args);
      return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
    },
    async close() { conn.close(); },
  };
}

function makeMysqlBackend() {
  const mysql = require('mysql2/promise');
  const pool = mysql.createPool({
    host: cfg.host || 'localhost',
    port: cfg.port || undefined,
    socketPath: cfg.socketPath || undefined,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: 'utf8mb4',
    waitForConnections: true,
    connectionLimit: 10,
    // DATETIME/DATE отдаём строками — как это делает SQLite, чтобы
    // ответы API не меняли формат.
    dateStrings: true,
    // SUM() в MySQL — DECIMAL; отдаём числами, как SQLite.
    decimalNumbers: true,
  });
  // Текущая дата/время в DEFAULT CURRENT_TIMESTAMP — по UTC, как datetime('now')
  // в SQLite: смешивание зон сломало бы фильтры «за сегодня».
  const inner = pool.pool || pool; // у promise-пула событие уходит во вложенный callback-пул
  inner.on('connection', (conn) => { conn.query("SET time_zone = '+00:00'", () => {}); });
  return {
    kind: 'mysql',
    async exec(sql) {
      // DDL — по одному оператору за раз (без multipleStatements)
      for (const stmt of sql.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean)) {
        await pool.query(stmt);
      }
    },
    async get(sql, args) {
      const [rows] = await pool.query(sql, args);
      return rows[0] || null;
    },
    async all(sql, args) {
      const [rows] = await pool.query(sql, args);
      return rows;
    },
    async run(sql, args) {
      const [r] = await pool.query(sql, args);
      return { changes: r.affectedRows || 0, lastInsertRowid: r.insertId || 0 };
    },
    async close() { await pool.end(); },
  };
}

const backend = driver === 'mysql' ? makeMysqlBackend() : makeSqliteBackend();

/** Единое API запросов: db.prepare(sql).get/all/run(...) — всегда async. */
const db = {
  prepare(sql) {
    return {
      get: (...args) => backend.get(sql, args),
      all: (...args) => backend.all(sql, args),
      run: (...args) => backend.run(sql, args),
    };
  },
};

/* ================= схема ================= */
const SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'manager',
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

CREATE TABLE IF NOT EXISTS site_content (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS install_projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'video' CHECK (kind IN ('video','electric','other')),
  client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  address TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'plan' CHECK (status IN ('plan','work','done','cancelled')),
  start_date TEXT,
  end_date TEXT,
  comment TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS install_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES install_projects(id) ON DELETE CASCADE,
  section TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'шт',
  qty REAL NOT NULL DEFAULT 1,
  price_cost INTEGER NOT NULL DEFAULT 0,
  price_sell INTEGER NOT NULL DEFAULT 0,
  price_work INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS install_catalog (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'material' CHECK (kind IN ('material','work')),
  section TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'шт',
  price_cost INTEGER NOT NULL DEFAULT 0,
  price_sell INTEGER NOT NULL DEFAULT 0,
  price_work INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS finance_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK (type IN ('income','expense')),
  category TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL DEFAULT 0,
  date TEXT NOT NULL DEFAULT (date('now')),
  comment TEXT NOT NULL DEFAULT '',
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
  project_id INTEGER REFERENCES install_projects(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  text TEXT NOT NULL DEFAULT '',
  edited_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_attachments (
  id TEXT PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS chat_reads (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_read_id INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_deals_stage ON deals(stage);
CREATE INDEX IF NOT EXISTS idx_deals_client ON deals(client_id);
CREATE INDEX IF NOT EXISTS idx_deals_owner ON deals(owner_id);
CREATE INDEX IF NOT EXISTS idx_clients_phone ON clients(phone);
CREATE INDEX IF NOT EXISTS idx_clients_owner ON clients(owner_id);
CREATE INDEX IF NOT EXISTS idx_activities_client ON activities(client_id);
CREATE INDEX IF NOT EXISTS idx_activities_due ON activities(due_date, done);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
`;

/* MySQL-вариант: TEXT с DEFAULT не поддерживается (до8.0.13) — заменён на
 * VARCHAR; даты — DATETIME со строковым выводом (dateStrings в драйвере);
 * \`read\` — резервное слово MySQL, поэтому везде в обратных кавычках
 * (SQLite обратные кавычки тоже принимает). */
const MYSQL_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(64) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  salt VARCHAR(64) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'manager',
  full_name VARCHAR(255) NOT NULL DEFAULT '',
  active INT NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
  token VARCHAR(128) NOT NULL,
  user_id INT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (token),
  KEY idx_sessions_expires (expires_at),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS clients (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(500) NOT NULL,
  type VARCHAR(16) NOT NULL DEFAULT 'individual',
  phone VARCHAR(64) NOT NULL DEFAULT '',
  email VARCHAR(255) NOT NULL DEFAULT '',
  tags VARCHAR(512) NOT NULL DEFAULT '',
  source VARCHAR(128) NOT NULL DEFAULT '',
  comment VARCHAR(4000) NOT NULL DEFAULT '',
  owner_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_clients_phone (phone),
  KEY idx_clients_owner (owner_id),
  CONSTRAINT fk_clients_owner FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS deals (
  id INT AUTO_INCREMENT PRIMARY KEY,
  client_id INT NOT NULL,
  title VARCHAR(500) NOT NULL,
  service VARCHAR(255) NOT NULL DEFAULT '',
  amount INT NOT NULL DEFAULT 0,
  stage VARCHAR(16) NOT NULL DEFAULT 'new',
  priority VARCHAR(16) NOT NULL DEFAULT 'normal',
  owner_id INT NULL,
  request_id VARCHAR(64) NULL,
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at DATETIME NULL,
  KEY idx_deals_stage (stage),
  KEY idx_deals_client (client_id),
  KEY idx_deals_owner (owner_id),
  CONSTRAINT fk_deals_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
  CONSTRAINT fk_deals_owner FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS deal_events (
  id INT AUTO_INCREMENT PRIMARY KEY,
  deal_id INT NOT NULL,
  from_stage VARCHAR(16) NULL,
  to_stage VARCHAR(16) NOT NULL,
  user_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_deal_events_deal (deal_id),
  CONSTRAINT fk_events_deal FOREIGN KEY (deal_id) REFERENCES deals (id) ON DELETE CASCADE,
  CONSTRAINT fk_events_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS activities (
  id INT AUTO_INCREMENT PRIMARY KEY,
  client_id INT NOT NULL,
  deal_id INT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'note',
  text VARCHAR(4000) NOT NULL,
  due_date DATE NULL,
  done INT NOT NULL DEFAULT 0,
  author_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  done_at DATETIME NULL,
  KEY idx_activities_client (client_id),
  KEY idx_activities_due (due_date, done),
  CONSTRAINT fk_act_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
  CONSTRAINT fk_act_deal FOREIGN KEY (deal_id) REFERENCES deals (id) ON DELETE SET NULL,
  CONSTRAINT fk_act_author FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS requests (
  id VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  phone VARCHAR(64) NOT NULL DEFAULT '',
  email VARCHAR(255) NOT NULL DEFAULT '',
  service VARCHAR(255) NOT NULL DEFAULT '',
  message VARCHAR(4000) NOT NULL DEFAULT '',
  \`read\` INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  client_id INT NULL,
  deal_id INT NULL,
  PRIMARY KEY (id),
  CONSTRAINT fk_req_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE SET NULL,
  CONSTRAINT fk_req_deal FOREIGN KEY (deal_id) REFERENCES deals (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS audit_log (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  action VARCHAR(128) NOT NULL,
  entity VARCHAR(64) NOT NULL DEFAULT '',
  entity_id VARCHAR(64) NOT NULL DEFAULT '',
  detail VARCHAR(2000) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_audit_user (user_id),
  CONSTRAINT fk_audit_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS site_content (
  id INT NOT NULL,
  data MEDIUMTEXT NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS install_projects (
  id INT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'video',
  client_id INT NULL,
  address VARCHAR(500) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'plan',
  start_date DATE NULL,
  end_date DATE NULL,
  comment VARCHAR(2000) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_install_status (status),
  CONSTRAINT fk_ip_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE SET NULL,
  CONSTRAINT fk_ip_user FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS install_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  section VARCHAR(200) NOT NULL DEFAULT '',
  name VARCHAR(300) NOT NULL,
  unit VARCHAR(32) NOT NULL DEFAULT 'шт',
  qty DOUBLE NOT NULL DEFAULT 1,
  price_cost INT NOT NULL DEFAULT 0,
  price_sell INT NOT NULL DEFAULT 0,
  price_work INT NOT NULL DEFAULT 0,
  sort_order INT NOT NULL DEFAULT 0,
  KEY idx_items_project (project_id),
  CONSTRAINT fk_items_project FOREIGN KEY (project_id) REFERENCES install_projects (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS install_catalog (
  id INT AUTO_INCREMENT PRIMARY KEY,
  kind VARCHAR(16) NOT NULL DEFAULT 'material',
  section VARCHAR(200) NOT NULL DEFAULT '',
  name VARCHAR(300) NOT NULL,
  unit VARCHAR(32) NOT NULL DEFAULT 'шт',
  price_cost INT NOT NULL DEFAULT 0,
  price_sell INT NOT NULL DEFAULT 0,
  price_work INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS finance_transactions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  type VARCHAR(16) NOT NULL,
  category VARCHAR(120) NOT NULL DEFAULT '',
  amount INT NOT NULL DEFAULT 0,
  date DATE NOT NULL,
  comment VARCHAR(1000) NOT NULL DEFAULT '',
  deal_id INT NULL,
  project_id INT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_fin_date (date),
  KEY idx_fin_type (type),
  CONSTRAINT fk_fin_deal FOREIGN KEY (deal_id) REFERENCES deals (id) ON DELETE SET NULL,
  CONSTRAINT fk_fin_project FOREIGN KEY (project_id) REFERENCES install_projects (id) ON DELETE SET NULL,
  CONSTRAINT fk_fin_user FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS chat_messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  text TEXT NOT NULL,
  edited_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_chat_created (created_at),
  CONSTRAINT fk_chat_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS chat_attachments (
  id VARCHAR(36) PRIMARY KEY,
  message_id INT NOT NULL,
  filename VARCHAR(255) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  size INT NOT NULL DEFAULT 0,
  seq INT NOT NULL DEFAULT 0,
  KEY idx_chatatt_msg (message_id),
  CONSTRAINT fk_chatatt_msg FOREIGN KEY (message_id) REFERENCES chat_messages (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS chat_reads (
  user_id INT PRIMARY KEY,
  last_read_id INT NOT NULL DEFAULT 0,
  CONSTRAINT fk_chatread_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`;

/* ================= константы ================= */
const STAGES = [
  { id: 'new', name: 'Новые', color: '#22d3ee' },
  { id: 'diagnosis', name: 'Диагностика', color: '#ffe800' },
  { id: 'approval', name: 'Согласование', color: '#ff9a00' },
  { id: 'work', name: 'В работе', color: '#d946ef' },
  { id: 'done', name: 'Готово', color: '#3ddc84' },
  { id: 'declined', name: 'Отклонено', color: '#8a8a92' },
];
const ACTIVITY_KINDS = ['call', 'meeting', 'email', 'note', 'task'];

/* Монтажные проекты: типы объектов и статусы (единые для API и админки). */
const INSTALL_KINDS = [
  { id: 'video', name: 'Видеонаблюдение' },
  { id: 'electric', name: 'Электромонтаж' },
  { id: 'other', name: 'Прочий монтаж' },
];
const INSTALL_STATUSES = [
  { id: 'plan', name: 'Планируется', color: '#22d3ee' },
  { id: 'work', name: 'В работе', color: '#ffe800' },
  { id: 'done', name: 'Сдан', color: '#3ddc84' },
  { id: 'cancelled', name: 'Отменён', color: '#8a8a92' },
];

/* Бухгалтерия: категории операций (подсказки в админке; поле свободное). */
const FINANCE_CATEGORIES = {
  income: ['Ремонт и услуги', 'Монтаж', 'Продажа оборудования', 'Обслуживание', 'Прочее'],
  expense: ['Запчасти и материалы', 'Монтаж (закупка)', 'Транспорт', 'Аренда', 'Зарплата', 'Налоги и взносы', 'Связь и ПО', 'Прочее'],
};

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
async function migrateLegacyAuth() {
  const count = (await db.prepare('SELECT COUNT(*) c FROM users').get()).c;
  if (count > 0) return;
  const authFile = path.join(DATA_DIR, 'auth.json');
  const adminPw = process.env.JETLAB_ADMIN_PASSWORD || 'jetlab2026';
  if (fs.existsSync(authFile)) {
    try {
      const legacy = JSON.parse(fs.readFileSync(authFile, 'utf8'));
      await db.prepare('INSERT INTO users (username, password_hash, salt, role, full_name) VALUES (?,?,?,?,?)')
        .run(legacy.username || 'admin', legacy.hash, legacy.salt, 'admin', 'Администратор');
      console.log('[db] учётная запись администратора перенесена из auth.json');
      return;
    } catch (e) {
      console.warn('[db] не удалось перенести auth.json:', e.message);
    }
  }
  const { salt, hash } = makePassword(adminPw);
  await db.prepare('INSERT INTO users (username, password_hash, salt, role, full_name) VALUES (?,?,?,?,?)')
    .run('admin', hash, salt, 'admin', 'Администратор');
  console.log(`[db] создана учётная запись администратора (admin) [${driver}]`);
}

async function migrateLegacyRequests() {
  const count = (await db.prepare('SELECT COUNT(*) c FROM requests').get()).c;
  if (count > 0) return;
  const reqFile = path.join(DATA_DIR, 'requests.json');
  if (!fs.existsSync(reqFile)) return;
  try {
    const list = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
    const ignore = driver === 'mysql' ? 'INSERT IGNORE' : 'INSERT OR IGNORE';
    const ins = db.prepare(`${ignore} INTO requests (id, name, phone, email, service, message, \`read\`, created_at)
      VALUES (?,?,?,?,?,?,?,?)`);
    for (const r of list) {
      await ins.run(
        r.id || crypto.randomUUID(),
        r.name || '', r.phone || '', r.email || '',
        r.service || '', r.message || '', r.read ? 1 : 0,
        (r.createdAt || new Date().toISOString()).replace('T', ' ').slice(0, 19)
      );
    }
    console.log(`[db] перенесено заявок из requests.json: ${list.length}`);
  } catch (e) {
    console.warn('[db] не удалось перенести requests.json:', e.message);
  }
}

/* ================= версионированные миграции схемы ================= */
/*
 * Базовый DDL выше выполняется при каждом старте (IF NOT EXISTS), а всё,
 * что меняет уже существующие таблицы, живёт здесь: каждая миграция
 * выполняется один раз и фиксируется в schema_migrations.
 * Драйвер-специфичные различия инкапсулированы внутри up().
 */
const SQLITE_ROLES_DDL = `CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  permissions TEXT NOT NULL DEFAULT '[]',
  is_system INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;

const MYSQL_ROLES_DDL = `CREATE TABLE IF NOT EXISTS roles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(128) NOT NULL,
  description VARCHAR(255) NOT NULL DEFAULT '',
  permissions TEXT NOT NULL,
  is_system INT NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_roles_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

// Базовый набор прав, общий для всех рабочих ролей: дашборд, заявки,
// задачи, чат. Дальше — специализация каждой роли.
const BASE_PERMS = [
  'dashboard.view',
  'requests.view', 'requests.update',
  'tasks.view', 'tasks.create', 'tasks.update',
  'chat.view', 'chat.create', 'chat.update',
];

// 13 ролей: 12 из бизнес-ТЗ + легаси-роль manager (действующие сотрудники).
// admin = «Системный администратор» (ТЗ №1), полный доступ «*».
const SEED_ROLES = [
  { code: 'admin', name: 'Системный администратор', description: 'Полный доступ ко всем модулям', permissions: ['*'] },
  { code: 'director', name: 'Руководитель компании', description: 'Полный доступ: финансы, проекты, персонал', permissions: ['*'] },
  { code: 'manager', name: 'Менеджер', description: 'Рабочая роль: CRM, заявки, задачи, чат, бухгалтерия, монтаж — без удаления',
    permissions: [...BASE_PERMS,
      'crm.view', 'crm.create', 'crm.update', 'crm.export',
      'finance.view', 'finance.create', 'finance.update', 'finance.export',
      'install.view', 'install.create', 'install.update', 'install.export',
      'catalog.view', 'catalog.create', 'catalog.update'] },
  { code: 'service_head', name: 'Руководитель сервисного центра', description: 'Сервис: клиенты, заявки, финансы, журнал',
    permissions: [...BASE_PERMS,
      'crm.view', 'crm.create', 'crm.update', 'crm.export',
      'finance.view', 'finance.create', 'finance.update', 'finance.export',
      'install.view', 'catalog.view', 'audit.view'] },
  { code: 'sales_manager', name: 'Менеджер по продажам', description: 'Воронка и предложения, без финансов',
    permissions: [...BASE_PERMS,
      'crm.view', 'crm.create', 'crm.update', 'crm.export',
      'finance.view', 'install.view', 'catalog.view'] },
  { code: 'service_manager', name: 'Сервисный менеджер', description: 'Ремонт-цикл: клиенты, заявки, монтаж, финансы',
    permissions: [...BASE_PERMS,
      'crm.view', 'crm.create', 'crm.update', 'crm.export',
      'finance.view', 'finance.create', 'finance.update', 'finance.export',
      'install.view', 'install.create', 'install.update', 'install.export',
      'catalog.view', 'catalog.create', 'catalog.update', 'audit.view'] },
  { code: 'service_engineer', name: 'Сервисный инженер', description: 'Диагностика и ремонт: клиенты и справочник',
    permissions: [...BASE_PERMS, 'crm.view', 'catalog.view'] },
  { code: 'field_engineer', name: 'Выездной инженер', description: 'Выезды: клиенты, объекты, справочник',
    permissions: [...BASE_PERMS, 'crm.view', 'install.view', 'catalog.view'] },
  { code: 'install_head', name: 'Руководитель монтажных проектов', description: 'Проекты, сметы, бюджеты',
    permissions: [...BASE_PERMS,
      'crm.view',
      'install.view', 'install.create', 'install.update', 'install.export',
      'catalog.view', 'catalog.create', 'catalog.update',
      'finance.view', 'finance.create', 'finance.update', 'finance.export'] },
  { code: 'designer', name: 'Проектировщик', description: 'Спецификации и сметы, без финансов',
    permissions: [...BASE_PERMS, 'install.view', 'install.create', 'install.update', 'catalog.view'] },
  { code: 'supply', name: 'Снабженец', description: 'Справочник позиций и закупки',
    permissions: [...BASE_PERMS, 'catalog.view', 'catalog.create', 'catalog.update', 'install.view', 'finance.view'] },
  { code: 'storekeeper', name: 'Кладовщик', description: 'Склад (остатки появятся в итерации И4)',
    permissions: [...BASE_PERMS, 'catalog.view'] },
  { code: 'accountant', name: 'Бухгалтер', description: 'Финансы и чтение связанных данных',
    permissions: [...BASE_PERMS, 'finance.view', 'finance.create', 'finance.update', 'finance.export', 'crm.view', 'install.view'] },
];

/** Итерация 2: роли и права + снятие CHECK с users.role (SQLite). */
async function migrateRoles() {
  await backend.exec(driver === 'mysql' ? MYSQL_ROLES_DDL : SQLITE_ROLES_DDL);

  if (driver === 'mysql') {
    // запас под будущие роли (самая длинная сейчас — service_engineer, 16 симв.)
    await backend.exec("ALTER TABLE users MODIFY role VARCHAR(32) NOT NULL DEFAULT 'manager'");
  } else {
    const t = await db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
    if (t && String(t.sql).includes('CHECK')) {
      // SQLite не умеет DROP CHECK — пересоздаём таблицу. FK отключаем,
      // чтобы каскады не тронули данные в clients/deals/sessions.
      await backend.exec('PRAGMA foreign_keys = OFF');
      await backend.exec(`CREATE TABLE users_mig (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'manager',
  full_name TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO users_mig (id, username, password_hash, salt, role, full_name, active, created_at)
  SELECT id, username, password_hash, salt, role, full_name, active, created_at FROM users;
DROP TABLE users;
ALTER TABLE users_mig RENAME TO users;`);
      await backend.exec('PRAGMA foreign_keys = ON');
      const broken = await db.prepare('PRAGMA foreign_key_check').all();
      if (broken && broken.length) throw new Error('[db] миграция roles: повреждённые ссылки после пересоздания users');
      console.log('[db] ограничение role IN (admin, manager) снято');
    }
  }

  for (const r of SEED_ROLES) {
    const exists = await db.prepare('SELECT code FROM roles WHERE code = ?').get(r.code);
    if (!exists) {
      await db.prepare('INSERT INTO roles (code, name, description, permissions, is_system) VALUES (?,?,?,?,1)')
        .run(r.code, r.name, r.description, JSON.stringify(r.permissions));
    }
  }
}

/* ---------- Итерация И1: сервисный центр (ремонт) ---------- */
const SQLITE_REPAIR_DDL = `
CREATE TABLE IF NOT EXISTS repair_statuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#8a8a92',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS repair_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
  unit_type TEXT NOT NULL DEFAULT '',
  manufacturer TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  serial TEXT NOT NULL DEFAULT '',
  complaint TEXT NOT NULL DEFAULT '',
  diagnosis TEXT NOT NULL DEFAULT '',
  engineer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'new',
  price INTEGER NOT NULL DEFAULT 0,
  price_approved INTEGER NOT NULL DEFAULT 0,
  due_date TEXT,
  warranty_until TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT
);
CREATE TABLE IF NOT EXISTS repair_parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES repair_orders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 1,
  price INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS repair_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES repair_orders(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'note',
  text TEXT NOT NULL DEFAULT '',
  from_status TEXT,
  to_status TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_repair_orders_status ON repair_orders(status);
CREATE INDEX IF NOT EXISTS idx_repair_orders_client ON repair_orders(client_id);
CREATE INDEX IF NOT EXISTS idx_repair_events_order ON repair_events(order_id);
`;

const MYSQL_REPAIR_DDL = `
CREATE TABLE IF NOT EXISTS repair_statuses (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(128) NOT NULL,
  color VARCHAR(16) NOT NULL DEFAULT '#8a8a92',
  sort_order INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_repair_statuses_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS repair_orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  number VARCHAR(16) NOT NULL,
  client_id INT NOT NULL,
  deal_id INT NULL,
  unit_type VARCHAR(64) NOT NULL DEFAULT '',
  manufacturer VARCHAR(64) NOT NULL DEFAULT '',
  model VARCHAR(128) NOT NULL DEFAULT '',
  serial VARCHAR(64) NOT NULL DEFAULT '',
  complaint TEXT NOT NULL,
  diagnosis TEXT NOT NULL,
  engineer_id INT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'new',
  price INT NOT NULL DEFAULT 0,
  price_approved INT NOT NULL DEFAULT 0,
  due_date DATE NULL,
  warranty_until DATE NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at DATETIME NULL,
  UNIQUE KEY uq_repair_orders_number (number),
  KEY idx_repair_orders_status (status),
  KEY idx_repair_orders_client (client_id),
  CONSTRAINT fk_repair_orders_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
  CONSTRAINT fk_repair_orders_deal FOREIGN KEY (deal_id) REFERENCES deals (id) ON DELETE SET NULL,
  CONSTRAINT fk_repair_orders_engineer FOREIGN KEY (engineer_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS repair_parts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  name VARCHAR(300) NOT NULL,
  qty DOUBLE NOT NULL DEFAULT 1,
  price INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_repair_parts_order (order_id),
  CONSTRAINT fk_repair_parts_order FOREIGN KEY (order_id) REFERENCES repair_orders (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS repair_events (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  user_id INT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'note',
  text TEXT NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_repair_events_order (order_id),
  CONSTRAINT fk_repair_events_order FOREIGN KEY (order_id) REFERENCES repair_orders (id) ON DELETE CASCADE,
  CONSTRAINT fk_repair_events_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`;

// 12 статусов из бизнес-ТЗ (настраиваются администратором)
const SEED_REPAIR_STATUSES = [
  ['new', 'Новая заявка', '#3b82f6', 1],
  ['accepted', 'Принята', '#0ea5e9', 2],
  ['wait_diag', 'Ожидает диагностики', '#ffe800', 3],
  ['diagnosis', 'На диагностике', '#f59e0b', 4],
  ['wait_approval', 'Ожидает согласования', '#ff9a00', 5],
  ['wait_parts', 'Ожидает запчастей', '#a855f7', 6],
  ['repair', 'В ремонте', '#d946ef', 7],
  ['testing', 'На тестировании', '#14b8a6', 8],
  ['ready', 'Готова к выдаче', '#22c55e', 9],
  ['issued', 'Выдана', '#3ddc84', 10],
  ['closed', 'Закрыта', '#8a8a92', 11],
  ['cancelled', 'Отменена', '#ef4444', 12],
];

// Какие роли получают права на ремонт поверх уже засеянных (v2)
const REPAIR_ROLE_PERMS = {
  manager: ['repair.view', 'repair.create', 'repair.update'],
  service_head: ['repair.view', 'repair.create', 'repair.update'],
  sales_manager: ['repair.view', 'repair.create'],
  service_manager: ['repair.view', 'repair.create', 'repair.update'],
  service_engineer: ['repair.view', 'repair.create', 'repair.update'],
  field_engineer: ['repair.view', 'repair.create', 'repair.update'],
  accountant: ['repair.view'],
  supply: ['repair.view'],
  storekeeper: ['repair.view'],
};

async function migrateRepair() {
  await backend.exec(driver === 'mysql' ? MYSQL_REPAIR_DDL : SQLITE_REPAIR_DDL);

  for (const [code, name, color, sort] of SEED_REPAIR_STATUSES) {
    const exists = await db.prepare('SELECT id FROM repair_statuses WHERE code = ?').get(code);
    if (!exists) {
      await db.prepare('INSERT INTO repair_statuses (code, name, color, sort_order) VALUES (?,?,?,?)')
        .run(code, name, color, sort);
    }
  }

  // расширение прав существующих ролей (идемпотентно: добавляем только недостающие)
  for (const [roleCode, perms] of Object.entries(REPAIR_ROLE_PERMS)) {
    const role = await db.prepare('SELECT permissions FROM roles WHERE code = ?').get(roleCode);
    if (!role) continue;
    let list;
    try { list = JSON.parse(role.permissions); } catch { list = []; }
    if (!Array.isArray(list) || list.includes('*')) continue;
    const add = perms.filter((p) => !list.includes(p));
    if (add.length) {
      await db.prepare('UPDATE roles SET permissions = ? WHERE code = ?')
        .run(JSON.stringify([...list, ...add]), roleCode);
    }
  }
  invalidateRoles();
}

/* ---------- Итерация И2: выездные работы ---------- */
const SQLITE_FIELD_DDL = `
CREATE TABLE IF NOT EXISTS field_visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  repair_order_id INTEGER REFERENCES repair_orders(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  planned_at TEXT,
  engineer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  result TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT
);
CREATE TABLE IF NOT EXISTS field_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_id INTEGER NOT NULL REFERENCES field_visits(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'note',
  text TEXT NOT NULL DEFAULT '',
  from_status TEXT,
  to_status TEXT,
  lat REAL,
  lng REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_field_visits_status ON field_visits(status);
CREATE INDEX IF NOT EXISTS idx_field_visits_engineer ON field_visits(engineer_id);
CREATE INDEX IF NOT EXISTS idx_field_events_visit ON field_events(visit_id);
`;

const MYSQL_FIELD_DDL = `
CREATE TABLE IF NOT EXISTS field_visits (
  id INT AUTO_INCREMENT PRIMARY KEY,
  number VARCHAR(16) NOT NULL,
  client_id INT NOT NULL,
  repair_order_id INT NULL,
  title VARCHAR(300) NOT NULL DEFAULT '',
  address VARCHAR(500) NOT NULL DEFAULT '',
  planned_at DATETIME NULL,
  engineer_id INT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'scheduled',
  result TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at DATETIME NULL,
  UNIQUE KEY uq_field_visits_number (number),
  KEY idx_field_visits_status (status),
  KEY idx_field_visits_engineer (engineer_id),
  CONSTRAINT fk_field_visits_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
  CONSTRAINT fk_field_visits_repair FOREIGN KEY (repair_order_id) REFERENCES repair_orders (id) ON DELETE SET NULL,
  CONSTRAINT fk_field_visits_engineer FOREIGN KEY (engineer_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_events (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visit_id INT NOT NULL,
  user_id INT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'note',
  text TEXT NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NULL,
  lat DOUBLE NULL,
  lng DOUBLE NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_field_events_visit (visit_id),
  CONSTRAINT fk_field_events_visit FOREIGN KEY (visit_id) REFERENCES field_visits (id) ON DELETE CASCADE,
  CONSTRAINT fk_field_events_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`;

// Какие роли получают права на выезды поверх уже засеянных (v2/v3)
const FIELD_ROLE_PERMS = {
  manager: ['field.view', 'field.create', 'field.update'],
  service_head: ['field.view', 'field.create', 'field.update'],
  sales_manager: ['field.view', 'field.create'],
  service_manager: ['field.view', 'field.create', 'field.update'],
  service_engineer: ['field.view', 'field.create', 'field.update'],
  field_engineer: ['field.view', 'field.create', 'field.update'],
  accountant: ['field.view'],
  supply: ['field.view'],
  storekeeper: ['field.view'],
};

async function migrateField() {
  await backend.exec(driver === 'mysql' ? MYSQL_FIELD_DDL : SQLITE_FIELD_DDL);

  // расширение прав существующих ролей (идемпотентно: добавляем только недостающие)
  for (const [roleCode, perms] of Object.entries(FIELD_ROLE_PERMS)) {
    const role = await db.prepare('SELECT permissions FROM roles WHERE code = ?').get(roleCode);
    if (!role) continue;
    let list;
    try { list = JSON.parse(role.permissions); } catch { list = []; }
    if (!Array.isArray(list) || list.includes('*')) continue;
    const add = perms.filter((p) => !list.includes(p));
    if (add.length) {
      await db.prepare('UPDATE roles SET permissions = ? WHERE code = ?')
        .run(JSON.stringify([...list, ...add]), roleCode);
    }
  }
  invalidateRoles();
}

/* ---------- итерация «Профили и авторизация» (v5) ---------- */
// Почта и аватар в профиле + токены сброса пароля + хранилище настроек (SMTP).
const SQLITE_PROFILE_DDL = `
ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);`;

const MYSQL_PROFILE_DDL = `
ALTER TABLE users ADD COLUMN email VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN avatar VARCHAR(255) NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash VARCHAR(64) PRIMARY KEY,
  user_id INT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  used_at BIGINT NULL,
  CONSTRAINT fk_resets_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS settings (
  \`key\` VARCHAR(64) PRIMARY KEY,
  \`value\` TEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

async function migrateProfiles() {
  await backend.exec(driver === 'mysql' ? MYSQL_PROFILE_DDL : SQLITE_PROFILE_DDL);
}

/* ---------- итерация «Почта, поддержка, документы» (v6) ---------- */
// Публичные аккаунты клиентов (регистрация на сайте + подтверждение почты),
// чат техподдержки сайта, журнал исходящих писем почтового клиента.
const SQLITE_SUPPORT_DDL = `
CREATE TABLE IF NOT EXISTS site_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  confirm_hash TEXT,
  confirm_expires INTEGER,
  confirmed_at INTEGER,
  last_seen_at INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS site_sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES site_users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS support_threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  visitor_token TEXT NOT NULL UNIQUE,
  site_user_id INTEGER REFERENCES site_users(id) ON DELETE SET NULL,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS support_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES support_threads(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('visitor','staff','auto')),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','failed')),
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`;

const MYSQL_SUPPORT_DDL = `
CREATE TABLE IF NOT EXISTS site_users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  salt VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  phone VARCHAR(64) NOT NULL DEFAULT '',
  confirm_hash VARCHAR(64) NULL,
  confirm_expires BIGINT NULL,
  confirmed_at BIGINT NULL,
  last_seen_at BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_site_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS site_sessions (
  token VARCHAR(128) PRIMARY KEY,
  user_id INT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_site_sessions_expires (expires_at),
  CONSTRAINT fk_site_sessions_user FOREIGN KEY (user_id) REFERENCES site_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS support_threads (
  id INT AUTO_INCREMENT PRIMARY KEY,
  visitor_token VARCHAR(64) NOT NULL,
  site_user_id INT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  email VARCHAR(255) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_support_visitor (visitor_token),
  CONSTRAINT fk_support_site_user FOREIGN KEY (site_user_id) REFERENCES site_users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS support_messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  thread_id INT NOT NULL,
  author VARCHAR(16) NOT NULL,
  user_id INT NULL,
  text TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_support_msg_thread (thread_id),
  CONSTRAINT fk_support_msg_thread FOREIGN KEY (thread_id) REFERENCES support_threads (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS mail_log (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  from_addr VARCHAR(255) NOT NULL,
  to_addr VARCHAR(255) NOT NULL,
  subject VARCHAR(500) NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'sent',
  error VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_mail_log_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

// Расширение прав существующих ролей (идемпотентно; admin/director со '*' пропускаются)
const SUPPORT_ROLE_PERMS = {
  manager: ['support.view', 'support.reply'],
  service_manager: ['support.view', 'support.reply'],
  service_head: ['support.view', 'support.reply'],
  service_engineer: ['support.view', 'support.reply', 'mail.view', 'mail.send'],
};

async function migrateSupportMail() {
  await backend.exec(driver === 'mysql' ? MYSQL_SUPPORT_DDL : SQLITE_SUPPORT_DDL);
  for (const [roleCode, perms] of Object.entries(SUPPORT_ROLE_PERMS)) {
    const role = await db.prepare('SELECT permissions FROM roles WHERE code = ?').get(roleCode);
    if (!role) continue;
    let list;
    try { list = JSON.parse(role.permissions); } catch { list = []; }
    if (!Array.isArray(list) || list.includes('*')) continue;
    const add = perms.filter((p) => !list.includes(p));
    if (add.length) {
      await db.prepare('UPDATE roles SET permissions = ? WHERE code = ?')
        .run(JSON.stringify([...list, ...add]), roleCode);
    }
  }
  invalidateRoles();
}

/** Преднастройка SMTP (ijetlab.ru, Beget): только если пусто — правки админа не затирает. */
async function seedSmtpDefaults() {
  const cur = await getSetting('smtp_host');
  if (cur) return;
  const d = {
    smtp_host: 'smtp.beget.tech',
    smtp_port: '465',
    smtp_secure: '1',
    smtp_user: 'no-reply@ijetlab.ru',
    smtp_pass: '6103365Qwerty!',
    smtp_from: 'no-reply@ijetlab.ru',
  };
  for (const [k, v] of Object.entries(d)) await setSetting(k, v);
  console.log('[db] SMTP предзаполнен (no-reply@ijetlab.ru) — смените пароль в настройках после первого входа');
}

/**
 * Реклассификация заявок и настройки уведомлений профиля:
 *  - requests.repair_order_id — заявка «в ремонте» (связь с сервисным заказом);
 *  - site_users.email_notify  — почтовые уведомления о ответах (по умолчанию вкл).
 */
const SQLITE_REQUEST_REPAIR_DDL = `
ALTER TABLE requests ADD COLUMN repair_order_id INTEGER;
ALTER TABLE site_users ADD COLUMN email_notify INTEGER NOT NULL DEFAULT 1;
`;
const MYSQL_REQUEST_REPAIR_DDL = `
ALTER TABLE requests ADD COLUMN repair_order_id INT NULL;
ALTER TABLE site_users ADD COLUMN email_notify INT NOT NULL DEFAULT 1;
`;

async function migrateRequestRepairProfile() {
  await backend.exec(driver === 'mysql' ? MYSQL_REQUEST_REPAIR_DDL : SQLITE_REQUEST_REPAIR_DDL);
}

/**
 * Оферта и согласие при регистрации:
 *  - site_users.agreed_at — момент принятия публичной оферты (152-ФЗ);
 *  - content.offer.text   — текст оферты для страницы /offer (эталон, только если пусто);
 *  - content.footer.text  — копирайт в подвале (только если пусто).
 */
const SQLITE_OFFER_DDL = `
ALTER TABLE site_users ADD COLUMN agreed_at INTEGER;
`;
const MYSQL_OFFER_DDL = `
ALTER TABLE site_users ADD COLUMN agreed_at BIGINT NULL;
`;

async function migrateOfferAgreement() {
  await backend.exec(driver === 'mysql' ? MYSQL_OFFER_DDL : SQLITE_OFFER_DDL);
  const doc = await loadContentDoc();
  if (!doc) return; // контент подсадит seedContent из эталона
  let changed = false;
  if (!doc.offer || !String(doc.offer.text || '').trim()) {
    try {
      doc.offer = { text: fs.readFileSync(path.join(__dirname, 'data', 'offer.default.txt'), 'utf8').trim() };
      changed = true;
    } catch (e) { console.warn('[db] эталон оферты не прочитан:', e.message); }
  }
  if (!doc.footer || !String(doc.footer.text || '').trim()) {
    doc.footer = Object.assign({}, doc.footer, {
      text: `© ${new Date().getFullYear()} JetLab — сервисный центр оргтехники и компьютерной техники, Псков`,
    });
    changed = true;
  }
  if (changed) await saveContentDoc(doc);
}

/**
 * Правка контактных данных в контенте (оферта и настройки): старые значения
 * заменяются на актуальные; настройки трогаем ТОЛЬКО если они всё ещё равны
 * старым значениям по умолчанию (правки админа не затираются).
 */
const CONTACT_FIX = [
  ['г. Псков, ул. Некрасова, 25, офис 3', 'г. Псков, ул. Народная, 23/17'],
  ['+7 (8112) 55-45-05', '+7-911-692-50-75'],
  ['+78112554505', '+79116925075'],
  ['info@jetlab-pskov.ru', 'jetlabpskov@gmail.com'],
];

async function migrateOfferContacts() {
  const doc = await loadContentDoc();
  if (!doc) return;
  let changed = false;

  if (doc.offer && typeof doc.offer.text === 'string') {
    let t = doc.offer.text;
    for (const [from, to] of CONTACT_FIX) t = t.split(from).join(to);
    if (!t.includes('yandex.ru/maps/-/CXh3nPzL')) {
      t = t.replace('\n\nРеквизиты Оператора:',
        '\n\nКарта организации (Яндекс Карты): https://yandex.ru/maps/-/CXh3nPzL\n\nРеквизиты Оператора:');
    }
    if (t !== doc.offer.text) { doc.offer.text = t; changed = true; }
  }

  const st = doc.settings || {};
  if (st.phone === '+7 (8112) 55-45-05') { st.phone = '+7-911-692-50-75'; changed = true; }
  if (st.phoneHref === '+78112554505') { st.phoneHref = '+79116925075'; changed = true; }
  if (st.email === 'info@jetlab-pskov.ru') { st.email = 'jetlabpskov@gmail.com'; changed = true; }
  if (st.address === 'г. Псков, ул. Некрасова, 25, офис 3') { st.address = 'г. Псков, ул. Народная, 23/17'; changed = true; }
  doc.settings = st;

  const ct = doc.contacts || {};
  if (!String(ct.mapUrl || '').trim()) {
    ct.mapUrl = 'https://yandex.ru/maps/-/CXh3nPzL';
    changed = true;
  }
  doc.contacts = ct;

  if (changed) await saveContentDoc(doc);
}

const MIGRATIONS = [
  { v: 1, name: 'baseline', up: async () => { /* базовый DDL уже выполнен в init() */ } },
  { v: 2, name: 'roles_and_permissions', up: migrateRoles },
  { v: 3, name: 'repair_service_center', up: migrateRepair },
  { v: 4, name: 'field_visits', up: migrateField },
  { v: 5, name: 'profiles_password_resets', up: migrateProfiles },
  { v: 6, name: 'site_support_mail', up: migrateSupportMail },
  { v: 7, name: 'request_repair_link_profile_notify', up: migrateRequestRepairProfile },
  { v: 8, name: 'offer_footer_agreement', up: migrateOfferAgreement },
  { v: 9, name: 'offer_contacts_fix', up: migrateOfferContacts },
];

async function runMigrations() {
  await backend.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const cur = (await db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).v || 0;
  for (const m of MIGRATIONS) {
    if (m.v <= cur) continue;
    await m.up();
    await db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?,?,?)')
      .run(m.v, m.name, new Date().toISOString().replace('T', ' ').slice(0, 19));
    console.log(`[db] миграция ${m.v} применена: ${m.name}`);
  }
}

/* ================= роли и права (кэш) ================= */
let rolesCache = null;

async function getRoles() {
  if (!rolesCache) rolesCache = await db.prepare('SELECT * FROM roles ORDER BY id').all();
  return rolesCache;
}

async function getRole(code) {
  if (!code) return null;
  const roles = await getRoles();
  return roles.find((r) => r.code === code) || null;
}

function invalidateRoles() { rolesCache = null; }

/* ================= демо-данные ================= */
async function seedDemo() {
  if (process.env.JETLAB_DB_NO_SEED) return; // миграция реальных данных (scripts/sqlite-to-mysql.js)
  const userCount = (await db.prepare('SELECT COUNT(*) c FROM users').get()).c;
  if (userCount > 1) return; // уже настроено

  // второй сотрудник — менеджер
  const mgrExists = await db.prepare('SELECT id FROM users WHERE username = ?').get('manager');
  if (!mgrExists) {
    const { salt, hash } = makePassword('manager2026');
    await db.prepare('INSERT INTO users (username, password_hash, salt, role, full_name) VALUES (?,?,?,?,?)')
      .run('manager', hash, salt, 'manager', 'Менеджер по работе с клиентами');
  }
  const admin = await db.prepare("SELECT id FROM users WHERE role='admin' LIMIT 1").get();
  const manager = await db.prepare("SELECT id FROM users WHERE username='manager'").get();
  const ownerId = manager ? manager.id : admin.id;

  const clientCount = (await db.prepare('SELECT COUNT(*) c FROM clients').get()).c;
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
  for (let i = 0; i < clients.length; i++) {
    const c = clients[i];
    const created = iso(40 - i * 4);
    const r = await insertClient.run(
      c[0], c[1], c[2], c[3], c[4], c[5], c[6], ownerId, created, created
    );
    clientIds.push(r.lastInsertRowid);
  }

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
  for (let i = 0; i < deals.length; i++) {
    const d = deals[i];
    const created = iso(Math.max(0, 12 - i));
    const closed = d[4] === 'done' || d[4] === 'declined' ? iso(Math.max(0, 6 - i)) : null;
    const r = await insertDeal.run(
      clientIds[d[0]], d[1], d[2], d[3], d[4], d[5], ownerId, i, created,
      closed || created, closed
    );
    dealIds.push(r.lastInsertRowid);
    if (d[4] !== 'new') await insertEvent.run(r.lastInsertRowid, 'new', d[4], ownerId, created);
  }

  function dateStr(offsetDays) {
    const d = new Date(now + offsetDays * 86400000);
    return d.toISOString().slice(0, 10);
  }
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
  for (const [ci, di, kind, text, due, done, daysAgo] of acts) {
    await insertAct.run(clientIds[ci], dealIds[di], kind, text, due, done, ownerId, iso(Math.abs(daysAgo)), done ? iso(Math.abs(daysAgo)) : null);
  }

  console.log('[db] добавлены демонстрационные данные CRM и пользователь manager/manager2026');
}

/* ================= контент сайта (в БД) ================= */
// Весь контент редактора «Сайт» хранится одной строкой в site_content:
// обновления кода его больше не трогают (файл data/content.json — только
// исторический источник для первой загрузки).
function nowStamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

async function loadContentDoc() {
  const row = await db.prepare('SELECT data FROM site_content WHERE id = ?').get(1);
  if (!row) return null;
  try { return JSON.parse(row.data); } catch (e) { console.warn('[db] контент в БД повреждён:', e.message); return null; }
}

async function saveContentDoc(content) {
  const json = JSON.stringify(content);
  const r = await db.prepare('UPDATE site_content SET data = ?, updated_at = ? WHERE id = ?').run(json, nowStamp(), 1);
  if (!r.changes) await db.prepare('INSERT INTO site_content (id, data) VALUES (?, ?)').run(1, json);
}

async function seedContent() {
  if (await db.prepare('SELECT id FROM site_content WHERE id = ?').get(1)) return;
  let doc = null;
  const candidates = [
    path.join(DATA_DIR, 'content.json'),                            // правки, сделанные до переезда в БД
    path.join(__dirname, 'data', 'content.default.json'),           // эталон из репозитория
    path.join(DATA_DIR, 'content.default.json'),
  ];
  for (const f of candidates) {
    try {
      doc = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (doc) break;
    } catch { /* пробуем следующий файл */ }
  }
  if (doc) { await saveContentDoc(doc); console.log('[db] контент сайта загружен в БД'); }
  else console.warn('[db] не удалось загрузить контент сайта — нет файлов-источников');
}

/* Справочник позиций для смет: типовые работы и материалы по видеонаблюдению
 * и электромонтажу. Загружается один раз при пустой таблице; далее
 * редактируется в админке (вкладка «Справочник смет»). */
async function seedInstallCatalog() {
  const count = (await db.prepare('SELECT COUNT(*) c FROM install_catalog').get()).c;
  if (count > 0) return;
  // [kind, section, name, unit, price_cost, price_sell, price_work]
  const rows = [
    // ——— Видеонаблюдение: работы ———
    ['work', 'Видеонаблюдение — работы', 'Монтаж уличной камеры', 'точка', 0, 0, 800],
    ['work', 'Видеонаблюдение — работы', 'Монтаж внутренней камеры', 'точка', 0, 0, 600],
    ['work', 'Видеонаблюдение — работы', 'Прокладка кабеля в гофре', 'м.п.', 0, 0, 150],
    ['work', 'Видеонаблюдение — работы', 'Прокладка кабеля в кабель-канале', 'м.п.', 0, 0, 100],
    ['work', 'Видеонаблюдение — работы', 'Установка и настройка видеорегистратора', 'шт', 0, 0, 1000],
    ['work', 'Видеонаблюдение — работы', 'Монтаж и настройка PoE-коммутатора', 'шт', 0, 0, 700],
    ['work', 'Видеонаблюдение — работы', 'Установка монтажного шкафа', 'шт', 0, 0, 1500],
    ['work', 'Видеонаблюдение — работы', 'Сверление отверстий в стене', 'шт', 0, 0, 200],
    ['work', 'Видеонаблюдение — работы', 'Обжатие и маркировка кабеля', 'точка', 0, 0, 100],
    ['work', 'Видеонаблюдение — работы', 'Настройка удалённого доступа (P2P)', 'компл', 0, 0, 500],
    ['work', 'Видеонаблюдение — работы', 'Монтаж ИБП для регистратора', 'шт', 0, 0, 600],
    ['work', 'Видеонаблюдение — работы', 'Пусконаладка системы видеонаблюдения', 'компл', 0, 0, 2000],
    // ——— Видеонаблюдение: материалы ———
    ['material', 'Видеонаблюдение — оборудование', 'Камера уличная IP 4МП (IP67)', 'шт', 2500, 3500, 0],
    ['material', 'Видеонаблюдение — оборудование', 'Камера внутренняя IP 4МП', 'шт', 2000, 2900, 0],
    ['material', 'Видеонаблюдение — оборудование', 'Видеорегистратор NVR, 8 каналов', 'шт', 4500, 6000, 0],
    ['material', 'Видеонаблюдение — оборудование', 'HDD 1 ТБ для регистратора', 'шт', 3500, 4500, 0],
    ['material', 'Видеонаблюдение — оборудование', 'Коммутатор PoE, 8 портов', 'шт', 3000, 4000, 0],
    ['material', 'Видеонаблюдение — оборудование', 'ИБП 12В / 9А·ч', 'шт', 2200, 3000, 0],
    ['material', 'Видеонаблюдение — кабели', 'Кабель UTP Cat.5e', 'м.п.', 12, 16, 0],
    ['material', 'Видеонаблюдение — кабели', 'Коннектор RJ-45', 'шт', 15, 40, 0],
    ['material', 'Видеонаблюдение — кабели', 'Гофра ПВХ Ø16 мм', 'м.п.', 12, 20, 0],
    ['material', 'Видеонаблюдение — кабели', 'Кабель-канал 40×60 мм', 'м.п.', 25, 45, 0],
    ['material', 'Видеонаблюдение — расходники', 'Кронштейн для камеры', 'шт', 80, 150, 0],
    ['material', 'Видеонаблюдение — расходники', 'Монтажная коробка герметичная IP65', 'шт', 350, 550, 0],
    ['material', 'Видеонаблюдение — расходники', 'Хомуты стяжные', 'шт', 3, 10, 0],
    // ——— Электромонтаж: работы ———
    ['work', 'Электромонтаж — работы', 'Установка розетки', 'точка', 0, 0, 350],
    ['work', 'Электромонтаж — работы', 'Установка выключателя', 'точка', 0, 0, 300],
    ['work', 'Электромонтаж — работы', 'Установка люстры / светильника', 'шт', 0, 0, 500],
    ['work', 'Электромонтаж — работы', 'Монтаж подрозетника', 'шт', 0, 0, 150],
    ['work', 'Электромонтаж — работы', 'Прокладка кабеля открытым способом', 'м.п.', 0, 0, 120],
    ['work', 'Электромонтаж — работы', 'Штробление и прокладка кабеля в стене', 'м.п.', 0, 0, 350],
    ['work', 'Электромонтаж — работы', 'Сборка и монтаж щита', 'шт', 0, 0, 2500],
    ['work', 'Электромонтаж — работы', 'Установка автомата / УЗО', 'шт', 0, 0, 250],
    ['work', 'Электромонтаж — работы', 'Заземление контура', 'компл', 0, 0, 3000],
    ['work', 'Электромонтаж — работы', 'Прозвонка и маркировка линий', 'точка', 0, 0, 100],
    ['work', 'Электромонтаж — работы', 'Пусконаладка электросети', 'компл', 0, 0, 1500],
    // ——— Электромонтаж: материалы ———
    ['material', 'Электромонтаж — кабели', 'Кабель ВВГнг 3×2,5', 'м.п.', 28, 40, 0],
    ['material', 'Электромонтаж — кабели', 'Кабель ВВГнг 3×1,5', 'м.п.', 18, 28, 0],
    ['material', 'Электромонтаж — кабели', 'Кабель ВВГнг 5×4 (ввод)', 'м.п.', 85, 120, 0],
    ['material', 'Электромонтаж — кабели', 'Провод ПВС 2×0,75', 'м.п.', 12, 20, 0],
    ['material', 'Электромонтаж — щит и защита', 'Автомат ABB/Schneider C16', 'шт', 350, 550, 0],
    ['material', 'Электромонтаж — щит и защита', 'УЗО 30 мА / 40 А', 'шт', 1200, 1700, 0],
    ['material', 'Электромонтаж — щит и защита', 'Монтажный щит на 24 модуля', 'шт', 850, 1300, 0],
    ['material', 'Электромонтаж — щит и защита', 'Клеммники WAGO (уп. 5 шт.)', 'уп.', 90, 160, 0],
    ['material', 'Электромонтаж — точка', 'Розетка 16 А с заземлением', 'шт', 120, 250, 0],
    ['material', 'Электромонтаж — точка', 'Выключатель одноклавишный', 'шт', 80, 180, 0],
    ['material', 'Электромонтаж — точка', 'Подрозетник Ø68 мм', 'шт', 40, 90, 0],
  ];
  const ins = db.prepare(`INSERT INTO install_catalog (kind, section, name, unit, price_cost, price_sell, price_work)
    VALUES (?,?,?,?,?,?,?)`);
  for (const r of rows) await ins.run(...r);
  console.log(`[db] справочник смет загружен: ${rows.length} позиций`);
}

/* ================= инициализация ================= */
async function init() {
  if (driver === 'mysql') {
    if (!cfg.user || !cfg.database) {
      throw new Error('[db] driver=mysql требует user и database (data/db.config.json)');
    }
    await backend.exec(MYSQL_DDL);
  } else {
    await backend.exec(SQLITE_DDL);
  }
  await runMigrations();
  await migrateLegacyAuth();
  await migrateLegacyRequests();
  await seedContent();
  await seedInstallCatalog();
  await seedDemo();
  await seedSmtpDefaults();
  // чистка просроченных сессий
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  console.log(`[db] инициализация завершена (драйвер: ${driver})`);
}

const ready = init().catch((e) => {
  console.error('[db] ошибка инициализации:', e);
  throw e;
});

/* ================= хелперы ================= */
function normalizePhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length > 10) d = d.slice(-10); // последние 10 цифр
  return d;
}

/* ================= настроек (key-value, например SMTP) ================= */
async function getSetting(key) {
  const row = await db.prepare('SELECT value FROM settings WHERE `key` = ?').get(key);
  return row ? row.value : '';
}

async function setSetting(key, value) {
  const v = String(value ?? '');
  const row = await db.prepare('SELECT `key` FROM settings WHERE `key` = ?').get(key);
  if (row) await db.prepare('UPDATE settings SET value = ? WHERE `key` = ?').run(v, key);
  else await db.prepare('INSERT INTO settings (`key`, value) VALUES (?,?)').run(key, v);
}

async function audit(userId, action, entity, entityId, detail) {
  await db.prepare('INSERT INTO audit_log (user_id, action, entity, entity_id, detail) VALUES (?,?,?,?,?)')
    .run(userId || null, action, entity || '', String(entityId ?? ''), detail || '');
}

module.exports = {
  ready, db, driver, loadContentDoc, saveContentDoc,
  STAGES, ACTIVITY_KINDS, INSTALL_KINDS, INSTALL_STATUSES, FINANCE_CATEGORIES,
  hashPassword, verifyPassword, makePassword, normalizePhone, audit, DATA_DIR,
  getRoles, getRole, invalidateRoles, getSetting, setSetting,
};
