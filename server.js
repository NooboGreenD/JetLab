/**
 * JetLab — сервер сайта сервисного центра.
 * Статика + публичный API контента + авторизация (роли admin/manager)
 * + CRM API + приём заявок с автосозданием лида.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const { db, makePassword, verifyPassword, normalizePhone, audit, STAGES, DATA_DIR } = require('./db');
const crmRouter = require('./crm-api');

const app = express();
const PORT = process.env.PORT || 3000;
// За обратным прокси веб-сервера (Apache/Passenger на Beget, nginx и т.п.)
// корректный IP клиента приходит в X-Forwarded-For: нужно для лимита
// попыток входа и журнала аудита. Локально (без прокси) поведение прежнее.
app.set('trust proxy', 'loopback');

const CONTENT_FILE = path.join(DATA_DIR, 'content.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 часов

app.use(express.json({ limit: '2mb' }));

/* ---------- контент сайта (JSON) ---------- */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function loadContent() {
  const content = readJson(CONTENT_FILE, null);
  if (content) return content;
  // эталон лежит в папке проекта; при первой загрузке копируем в рабочую директорию
  const fallback = readJson(path.join(__dirname, 'data', 'content.default.json'), null)
    || readJson(path.join(DATA_DIR, 'content.default.json'), null);
  if (fallback) writeJson(CONTENT_FILE, fallback);
  return fallback;
}
function saveContent(content) { writeJson(CONTENT_FILE, content); }

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function sanitizeText(v, max = 5000) { return typeof v === 'string' ? v.slice(0, max) : ''; }

/* ---------- авторизация ---------- */
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)')
    .run(token, userId, Date.now() + TOKEN_TTL_MS);
  return token;
}

function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, full_name: u.full_name };
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Требуется вход' });
  const row = db.prepare(`
    SELECT s.token, s.expires_at, u.* FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?`).get(token);
  if (!row || row.expires_at < Date.now() || !row.active) {
    if (row) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return res.status(401).json({ error: 'Сессия истекла — войдите заново' });
  }
  req.user = row;
  req.token = token;
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== role) {
      return res.status(403).json({ error: 'Недостаточно прав' });
    }
    next();
  };
}

/* ---------- публичный контент ---------- */
app.get('/api/content', (req, res) => {
  res.json(loadContent());
});

/* ---------- вход/выход ---------- */
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim());
  if (!user || !user.active || !verifyPassword(String(password || ''), user)) {
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  res.json({ token: createSession(user.id), user: publicUser(user) });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json(publicUser(req.user));
});

app.get('/api/admin/check', requireAuth, (req, res) => {
  res.json({ ok: true, user: publicUser(req.user) });
});

/* ---------- контент сайта (только admin) ---------- */
app.get('/api/admin/content', requireAuth, requireRole('admin'), (req, res) => {
  res.json(loadContent());
});

app.put('/api/admin/content', requireAuth, requireRole('admin'), (req, res) => {
  const content = req.body;
  if (!isPlainObject(content) || !isPlainObject(content.settings) || !isPlainObject(content.hero)) {
    return res.status(400).json({ error: 'Некорректные данные' });
  }
  saveContent(content);
  audit(req.user.id, 'content.save', 'content', '', 'Сохранение контента сайта');
  res.json({ ok: true });
});

app.get('/api/admin/export', requireAuth, requireRole('admin'), (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="jetlab-content.json"');
  res.send(JSON.stringify(loadContent(), null, 2));
});

app.post('/api/admin/import', requireAuth, requireRole('admin'), (req, res) => {
  const content = req.body;
  if (!isPlainObject(content) || !isPlainObject(content.settings) || !isPlainObject(content.hero)) {
    return res.status(400).json({ error: 'Файл не похож на контент JetLab' });
  }
  saveContent(content);
  audit(req.user.id, 'content.import', 'content', '', 'Импорт контента сайта');
  res.json({ ok: true });
});

/* ---------- смена собственного пароля ---------- */
app.put('/api/admin/password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!verifyPassword(String(currentPassword || ''), req.user)) {
    return res.status(400).json({ error: 'Текущий пароль указан неверно' });
  }
  const pwd = String(newPassword || '');
  if (pwd.length < 6) return res.status(400).json({ error: 'Новый пароль — минимум 6 символов' });
  const { salt, hash } = makePassword(pwd);
  db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.user.id);
  audit(req.user.id, 'password.change', 'user', req.user.id, req.user.username);
  res.json({ ok: true });
});

/* ---------- заявки сайта → лид в CRM ---------- */
function findClientByPhone(phone) {
  const key = normalizePhone(phone);
  if (key.length < 7) return null;
  const rows = db.prepare('SELECT * FROM clients').all();
  return rows.find((c) => normalizePhone(c.phone) === key) || null;
}

app.post('/api/requests', (req, res) => {
  const body = req.body || {};
  if (body.website) return res.json({ ok: true }); // honeypot

  const name = sanitizeText(body.name, 120).trim();
  const phone = sanitizeText(body.phone, 40).trim();
  const email = sanitizeText(body.email, 120).trim();
  const service = sanitizeText(body.service, 120).trim();
  const message = sanitizeText(body.message, 2000).trim();

  if (name.length < 2) return res.status(400).json({ error: 'Укажите имя' });
  if (phone.length < 5) return res.status(400).json({ error: 'Укажите телефон' });

  const id = crypto.randomUUID();

  // лид: клиент + сделка в стадии «Новые»
  let client = findClientByPhone(phone);
  let clientId = null;
  if (client) {
    clientId = client.id;
    db.prepare('UPDATE clients SET updated_at = ? WHERE id = ?').run(new Date().toISOString().slice(0, 19).replace('T', ' '), clientId);
  } else {
    const r = db.prepare(`INSERT INTO clients (name, phone, email, source, comment) VALUES (?,?,?,?,?)`)
      .run(name, phone, email, 'сайт', message ? message.slice(0, 500) : '');
    clientId = r.lastInsertRowid;
  }

  const dealTitle = `Заявка с сайта: ${service || 'консультация'} — ${name}`;
  const pos = db.prepare("SELECT COALESCE(MAX(position), -1) p FROM deals WHERE stage='new'").get().p + 1;
  const deal = db.prepare(`INSERT INTO deals (client_id, title, service, stage, position, request_id)
    VALUES (?,?,?,'new',?,?)`).run(clientId, dealTitle, service, pos, id);
  db.prepare("INSERT INTO deal_events (deal_id, from_stage, to_stage) VALUES (?,NULL,'new')").run(deal.lastInsertRowid);

  db.prepare(`INSERT INTO requests (id, name, phone, email, service, message, client_id, deal_id)
    VALUES (?,?,?,?,?,?,?,?)`).run(id, name, phone, email, service, message, clientId, deal.lastInsertRowid);

  res.json({ ok: true });
});

/* ---------- заявки в админке ---------- */
app.get('/api/admin/requests', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT r.*, d.title AS deal_title, d.stage AS deal_stage, c.name AS client_name
    FROM requests r
    LEFT JOIN deals d ON d.id = r.deal_id
    LEFT JOIN clients c ON c.id = r.client_id
    ORDER BY r.created_at DESC, r.rowid DESC LIMIT 300`).all();
  res.json(rows);
});

app.patch('/api/admin/requests/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Заявка не найдена' });
  if (typeof req.body?.read === 'boolean') {
    db.prepare('UPDATE requests SET read = ? WHERE id = ?').run(req.body.read ? 1 : 0, row.id);
  }
  res.json({ ok: true });
});

app.delete('/api/admin/requests/:id', requireAuth, requireRole('admin'), (req, res) => {
  const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Заявка не найдена' });
  db.prepare('DELETE FROM requests WHERE id = ?').run(row.id);
  audit(req.user.id, 'request.delete', 'request', row.id, row.name);
  res.json({ ok: true });
});

/* ---------- CRM ---------- */
app.use('/api/crm', requireAuth, crmRouter);

/* ---------- статика ---------- */
app.use('/fontsource', express.static(path.join(__dirname, 'node_modules', '@fontsource', 'montserrat')));
app.use(express.static(PUBLIC_DIR));

app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin', 'index.html')));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Не найдено' });
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Слушаем БЕЗУСЛОВНО. Passenger запускает стартовый файл через require(),
// поэтому require.main === module под ним равен false — и приложение никогда
// не вызвало бы listen(): Passenger не дождался бы сигнала готовности,
// а nginx отдавал бы 504 Gateway Time-out. (При ручном запуске на
// виртуальном хостинге listen() закономерно вернёт EPERM — см. ниже.)
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`JetLab server: http://0.0.0.0:${PORT}  (админка: /admin)`);
});
server.on('error', (err) => {
  if (err && err.code === 'EPERM') {
    // Виртуальный хостинг (Beget и подобные) запрещает открывать порты
    // вручную: приложение поднимает Passenger по HTTP-запросу.
    console.log('Порт открыть нельзя (EPERM) — это нормально на виртуальном хостинге.');
    console.log('Сайтом управляет Passenger: просто откройте его в браузере.');
    console.log('Ручной запуск node server.js для проверки не требуется.');
    process.exit(0);
  }
  throw err;
});

module.exports = app;
