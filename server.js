/**
 * JetLab — сервер сайта сервисного центра.
 * Статика + публичный API контента + авторизация (роли admin/manager)
 * + CRM API + приём заявок с автосозданием лида.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const { ready, db, makePassword, verifyPassword, normalizePhone, audit, STAGES, DATA_DIR, loadContentDoc, saveContentDoc } = require('./db');
const crmRouter = require('./crm-api');
const financeRouter = require('./finance-api');
const installRouter = require('./install-api');
const repairRouter = require('./repair-api');
const fieldRouter = require('./field-api');
const chatRouter = require('./chat-api');
const { requirePerm } = require('./permissions');

/** Обёртка async-хендлера: ошибка → next(err) (Express4 не ловит промисы). */
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const app = express();
const PORT = process.env.PORT || 3000;
// За обратным прокси веб-сервера (Apache/Passenger на Beget, nginx и т.п.)
// корректный IP клиента приходит в X-Forwarded-For: нужно для лимита
// попыток входа и журнала аудита. Локально (без прокси) поведение прежнее.
app.set('trust proxy', 'loopback');

const PUBLIC_DIR = path.join(__dirname, 'public');
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 часов

/* ---------- безопасность: заголовки и лимиты ---------- */
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

/** Скользящее окно: не более `max` срабатываний на ключ за `windowMs`. */
function makeWindowCounter(windowMs, max) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of hits) {
      const alive = arr.filter((t) => t > now - windowMs);
      if (alive.length) hits.set(k, alive); else hits.delete(k);
    }
  }, windowMs);
  if (sweep.unref) sweep.unref();
  const fresh = (key) => (hits.get(key) || []).filter((t) => t > Date.now() - windowMs);
  return {
    over(key) { return fresh(key).length >= max; },
    hit(key) { const arr = fresh(key); arr.push(Date.now()); hits.set(key, arr); },
    reset(key) { hits.delete(key); },
  };
}

// Брутфорс входа: 10 неудачных попыток на «IP+логин» за 5 минут → 429.
// Успешный вход сбрасывает счётчик; разные логины независимы.
const loginFails = makeWindowCounter(5 * 60 * 1000, 10);
// Публичная форма заявок: 20 попыток в час с одного IP (анти-спам).
const publicRequests = makeWindowCounter(60 * 60 * 1000, 20);

// Лимит поднят под чат: вложения уходят base64 внутри JSON
// (5 файлов × 3 МБ × 4/3 ≈ 20 МБ — запас при 24 МБ).
app.use(express.json({ limit: '24mb' }));

/* ---------- контент сайта (хранится в БД: site_content) ---------- */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
async function loadContent() {
  const doc = await loadContentDoc();
  if (doc) return doc;
  // страховка, если таблица пуста: эталон из репозитория
  return readJson(path.join(__dirname, 'data', 'content.default.json'), null)
    || readJson(path.join(DATA_DIR, 'content.default.json'), null);
}
async function saveContent(content) { await saveContentDoc(content); }

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function sanitizeText(v, max = 5000) { return typeof v === 'string' ? v.slice(0, max) : ''; }

/* ---------- авторизация ---------- */
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(token, userId, Date.now() + TOKEN_TTL_MS);
  return token;
}

function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, full_name: u.full_name };
}

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Требуется вход' });
  const row = await db.prepare(`
    SELECT s.token, s.expires_at, u.* FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?`).get(token);
  if (!row || row.expires_at < Date.now() || !row.active) {
    if (row) await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return res.status(401).json({ error: 'Сессия истекла — войдите заново' });
  }
  // скользящее продление: пока пользуетесь — сессия не истекает
  // (пишем не чаще, чем раз в полсроки жизни, чтобы не плодить UPDATE на каждый запрос)
  if (row.expires_at - Date.now() < TOKEN_TTL_MS / 2) {
    row.expires_at = Date.now() + TOKEN_TTL_MS;
    await db.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?').run(row.expires_at, token);
  }
  req.user = row;
  req.token = token;
  next();
}

/* ---------- публичный контент ---------- */
app.get('/api/content', ah(async (req, res) => {
  res.json(await loadContent());
}));

/* ---------- вход/выход ---------- */
app.post('/api/auth/login', ah(async (req, res) => {
  const { username, password } = req.body || {};
  const userKey = `${req.ip}|${String(username || '').trim().toLowerCase()}`;
  if (loginFails.over(userKey)) {
    return res.status(429).json({ error: 'Слишком много попыток входа — попробуйте через 5 минут' });
  }
  const user = await db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim());
  if (!user || !user.active || !verifyPassword(String(password || ''), user)) {
    loginFails.hit(userKey);
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  loginFails.reset(userKey);
  res.json({ token: await createSession(user.id), user: publicUser(user) });
}));

app.post('/api/auth/logout', ah(requireAuth), ah(async (req, res) => {
  await db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.json({ ok: true });
}));

app.get('/api/auth/me', ah(requireAuth), ah(async (req, res) => {
  res.json(publicUser(req.user));
}));

app.get('/api/admin/check', ah(requireAuth), ah(async (req, res) => {
  res.json({ ok: true, user: publicUser(req.user) });
}));

/* ---------- контент сайта (только admin) ---------- */
app.get('/api/admin/content', ah(requireAuth), requirePerm('site', 'manage'), ah(async (req, res) => {
  res.json(await loadContent());
}));

app.put('/api/admin/content', ah(requireAuth), requirePerm('site', 'manage'), ah(async (req, res) => {
  const content = req.body;
  if (!isPlainObject(content) || !isPlainObject(content.settings) || !isPlainObject(content.hero)) {
    return res.status(400).json({ error: 'Некорректные данные' });
  }
  await saveContent(content);
  await audit(req.user.id, 'content.save', 'content', '', 'Сохранение контента сайта');
  res.json({ ok: true });
}));

app.get('/api/admin/export', ah(requireAuth), requirePerm('site', 'manage'), ah(async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="jetlab-content.json"');
  res.send(JSON.stringify(await loadContent(), null, 2));
}));

app.post('/api/admin/import', ah(requireAuth), requirePerm('site', 'manage'), ah(async (req, res) => {
  const content = req.body;
  if (!isPlainObject(content) || !isPlainObject(content.settings) || !isPlainObject(content.hero)) {
    return res.status(400).json({ error: 'Файл не похож на контент JetLab' });
  }
  await saveContent(content);
  await audit(req.user.id, 'content.import', 'content', '', 'Импорт контента сайта');
  res.json({ ok: true });
}));

/* ---------- смена собственного пароля ---------- */
app.put('/api/admin/password', ah(requireAuth), ah(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!verifyPassword(String(currentPassword || ''), req.user)) {
    return res.status(400).json({ error: 'Текущий пароль указан неверно' });
  }
  const pwd = String(newPassword || '');
  if (pwd.length < 6) return res.status(400).json({ error: 'Новый пароль — минимум 6 символов' });
  const { salt, hash } = makePassword(pwd);
  await db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, req.user.id);
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.user.id);
  await audit(req.user.id, 'password.change', 'user', req.user.id, req.user.username);
  res.json({ ok: true });
}));

/* ---------- заявки сайта → лид в CRM ---------- */
async function findClientByPhone(phone) {
  const key = normalizePhone(phone);
  if (key.length < 7) return null;
  const rows = await db.prepare('SELECT * FROM clients').all();
  return rows.find((c) => normalizePhone(c.phone) === key) || null;
}

app.post('/api/requests', (req, res, next) => {
  if (publicRequests.over(req.ip)) {
    return res.status(429).json({ error: 'Слишком много заявок — отправьте форму позже' });
  }
  publicRequests.hit(req.ip);
  next();
}, ah(async (req, res) => {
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
  let client = await findClientByPhone(phone);
  let clientId = null;
  if (client) {
    clientId = client.id;
    await db.prepare('UPDATE clients SET updated_at = ? WHERE id = ?').run(new Date().toISOString().slice(0, 19).replace('T', ' '), clientId);
  } else {
    const r = await db.prepare(`INSERT INTO clients (name, phone, email, source, comment) VALUES (?,?,?,?,?)`).run(name, phone, email, 'сайт', message ? message.slice(0, 500) : '');
    clientId = r.lastInsertRowid;
  }

  const dealTitle = `Заявка с сайта: ${service || 'консультация'} — ${name}`;
  const pos = (await db.prepare("SELECT COALESCE(MAX(position), -1) p FROM deals WHERE stage='new'").get()).p + 1;
  const deal = await db.prepare(`INSERT INTO deals (client_id, title, service, stage, position, request_id)
    VALUES (?,?,?,'new',?,?)`).run(clientId, dealTitle, service, pos, id);
  await db.prepare("INSERT INTO deal_events (deal_id, from_stage, to_stage) VALUES (?,NULL,'new')").run(deal.lastInsertRowid);

  await db.prepare(`INSERT INTO requests (id, name, phone, email, service, message, client_id, deal_id)
    VALUES (?,?,?,?,?,?,?,?)`).run(id, name, phone, email, service, message, clientId, deal.lastInsertRowid);

  res.json({ ok: true });
}));

/* ---------- заявки в админке ---------- */
app.get('/api/admin/requests', ah(requireAuth), ah(async (req, res) => {
  const rows = await db.prepare(`
    SELECT r.*, d.title AS deal_title, d.stage AS deal_stage, c.name AS client_name
    FROM requests r
    LEFT JOIN deals d ON d.id = r.deal_id
    LEFT JOIN clients c ON c.id = r.client_id
    ORDER BY r.created_at DESC, r.id DESC LIMIT 300`).all();
  res.json(rows);
}));

app.patch('/api/admin/requests/:id', ah(requireAuth), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Заявка не найдена' });
  if (typeof req.body?.read === 'boolean') {
    await db.prepare('UPDATE requests SET `read` = ? WHERE id = ?').run(req.body.read ? 1 : 0, row.id);
  }
  res.json({ ok: true });
}));

app.delete('/api/admin/requests/:id', ah(requireAuth), requirePerm('requests', 'delete'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM requests WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Заявка не найдена' });
  await db.prepare('DELETE FROM requests WHERE id = ?').run(row.id);
  await audit(req.user.id, 'request.delete', 'request', row.id, row.name);
  res.json({ ok: true });
}));

/* ---------- CRM ---------- */
app.use('/api/crm', ah(requireAuth), crmRouter);

/* ---------- бухгалтерия и монтажные проекты ---------- */
app.use('/api/finance', ah(requireAuth), financeRouter);
app.use('/api/install', ah(requireAuth), installRouter);
app.use('/api/repair', ah(requireAuth), repairRouter);
app.use('/api/field', ah(requireAuth), fieldRouter);

/* ---------- внутренний чат сотрудников ---------- */
app.use('/api/chat', ah(requireAuth), chatRouter);

/* ---------- статика ---------- */
app.use('/fontsource', express.static(path.join(__dirname, 'node_modules', '@fontsource', 'montserrat')));
app.use(express.static(PUBLIC_DIR));

app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin', 'index.html')));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Не найдено' });
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Ошибки async-хендлеров: JSON для API (Express4 по умолчанию отдаёт HTML
// со стеком, а необработанный промис роняет процесс).
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error('[server]', err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/')) return res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  res.status(500).send('Ошибка сервера');
});

// Инициализация БД (схема + миграции + сид) должна завершиться ДО listen():
// Passenger стартует приложение только по сигналу listen(), а API не должен
// ответить раньше, чем создана схема.
ready.then(() => {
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
}).catch((err) => {
  console.error('[server] база данных не инициализирована:', err);
  process.exit(1);
});

module.exports = app;
