/**
 * JetLab — сервер сайта сервисного центрa.
 * Отдаёт статику сайта и админ-панели, REST API контента и заявок.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONTENT_FILE = path.join(DATA_DIR, 'content.json');
const REQUESTS_FILE = path.join(DATA_DIR, 'requests.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 часов

fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.json({ limit: '2mb' }));

/* ---------- хранилище ---------- */
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function loadContent() {
  const fallback = readJson(path.join(__dirname, 'data', 'content.default.json'), null);
  const content = readJson(CONTENT_FILE, null);
  if (!content) {
    if (fallback) writeJson(CONTENT_FILE, fallback);
    return fallback;
  }
  return content;
}

function saveContent(content) {
  writeJson(CONTENT_FILE, content);
}

/* ---------- авторизация ---------- */
function ensureAuth() {
  let auth = readJson(AUTH_FILE, null);
  if (!auth || !auth.salt || !auth.hash) {
    const salt = crypto.randomBytes(16).toString('hex');
    const password = process.env.JETLAB_ADMIN_PASSWORD || 'jetlab2026';
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    auth = { username: 'admin', salt, hash };
    writeJson(AUTH_FILE, auth);
    console.log(`[auth] создан учётная запись администратора (логин: ${auth.username})`);
  }
  return auth;
}

function verifyPassword(password, auth) {
  const hash = crypto.scryptSync(String(password), auth.salt, 64);
  const expected = Buffer.from(auth.hash, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

ensureAuth();
const sessions = new Map(); // token -> expiresAt

function createSession() {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + TOKEN_TTL_MS);
  return token;
}

function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const expires = token && sessions.get(token);
  if (!expires || expires < Date.now()) {
    if (token) sessions.delete(token);
    return res.status(401).json({ error: 'Требуется вход в админ-панель' });
  }
  next();
}

/* ---------- валидация ---------- */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeText(v, max = 5000) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

/* ---------- API ---------- */
app.get('/api/content', (req, res) => {
  res.json(loadContent());
});

// приём заявки с сайта
app.post('/api/requests', (req, res) => {
  const body = req.body || {};
  if (body.website) return res.json({ ok: true }); // honeypot: тихо игнорируем ботов

  const name = sanitizeText(body.name, 120).trim();
  const phone = sanitizeText(body.phone, 40).trim();
  const email = sanitizeText(body.email, 120).trim();
  const service = sanitizeText(body.service, 120).trim();
  const message = sanitizeText(body.message, 2000).trim();

  if (name.length < 2) return res.status(400).json({ error: 'Укажите имя' });
  if (phone.length < 5) return res.status(400).json({ error: 'Укажите телефон' });

  const requests = readJson(REQUESTS_FILE, []);
  requests.unshift({
    id: crypto.randomUUID(),
    name,
    phone,
    email,
    service,
    message,
    createdAt: new Date().toISOString(),
    read: false,
  });
  writeJson(REQUESTS_FILE, requests.slice(0, 500));
  res.json({ ok: true });
});

// вход в админку
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const auth = ensureAuth();
  if (String(username) !== auth.username || !verifyPassword(String(password || ''), auth)) {
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  res.json({ token: createSession() });
});

app.post('/api/auth/logout', (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (token) sessions.delete(token);
  res.json({ ok: true });
});

app.get('/api/admin/check', authRequired, (req, res) => {
  res.json({ ok: true });
});

// полный контент сайта
app.get('/api/admin/content', authRequired, (req, res) => {
  res.json(loadContent());
});

app.put('/api/admin/content', authRequired, (req, res) => {
  const content = req.body;
  if (!isPlainObject(content)) return res.status(400).json({ error: 'Некорректные данные' });
  if (!isPlainObject(content.settings) || !isPlainObject(content.hero)) {
    return res.status(400).json({ error: 'Обязательные разделы отсутствуют' });
  }
  saveContent(content);
  res.json({ ok: true });
});

// заявки
app.get('/api/admin/requests', authRequired, (req, res) => {
  res.json(readJson(REQUESTS_FILE, []));
});

app.patch('/api/admin/requests/:id', authRequired, (req, res) => {
  const requests = readJson(REQUESTS_FILE, []);
  const item = requests.find((r) => r.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Заявка не найдена' });
  if (typeof req.body?.read === 'boolean') item.read = req.body.read;
  writeJson(REQUESTS_FILE, requests);
  res.json({ ok: true });
});

app.delete('/api/admin/requests/:id', authRequired, (req, res) => {
  const requests = readJson(REQUESTS_FILE, []);
  const next = requests.filter((r) => r.id !== req.params.id);
  if (next.length === requests.length) return res.status(404).json({ error: 'Заявка не найдена' });
  writeJson(REQUESTS_FILE, next);
  res.json({ ok: true });
});

// смена пароля
app.put('/api/admin/password', authRequired, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const auth = ensureAuth();
  if (!verifyPassword(String(currentPassword || ''), auth)) {
    return res.status(400).json({ error: 'Текущий пароль указан неверно' });
  }
  const pwd = String(newPassword || '');
  if (pwd.length < 6) return res.status(400).json({ error: 'Новый пароль — минимум 6 символов' });
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pwd, salt, 64).toString('hex');
  writeJson(AUTH_FILE, { username: auth.username, salt, hash });
  sessions.clear();
  res.json({ ok: true });
});

// экспорт / импорт контента
app.get('/api/admin/export', authRequired, (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="jetlab-content.json"');
  res.send(JSON.stringify(loadContent(), null, 2));
});

app.post('/api/admin/import', authRequired, (req, res) => {
  const content = req.body;
  if (!isPlainObject(content) || !isPlainObject(content.settings) || !isPlainObject(content.hero)) {
    return res.status(400).json({ error: 'Файл не похож на контент JetLab' });
  }
  saveContent(content);
  res.json({ ok: true });
});

/* ---------- статика ---------- */
app.use('/fontsource', express.static(path.join(__dirname, 'node_modules', '@fontsource', 'montserrat')));
app.use(express.static(PUBLIC_DIR));

app.get('/admin', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'admin', 'index.html'));
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Не найдено' });
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`JetLab server: http://0.0.0.0:${PORT}  (админка: /admin)`);
});
