/**
 * JetLab — сервер сайта сервисного центра.
 * Статика + публичный API контента + авторизация (роли admin/manager)
 * + CRM API + приём заявок с автосозданием лида.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const { ready, db, makePassword, verifyPassword, normalizePhone, audit, STAGES, DATA_DIR, loadContentDoc, saveContentDoc, getRole, getSetting, setSetting } = require('./db');
const crmRouter = require('./crm-api');
const financeRouter = require('./finance-api');
const installRouter = require('./install-api');
const repairRouter = require('./repair-api');
const fieldRouter = require('./field-api');
const chatRouter = require('./chat-api');
const { requirePerm, parsePerms, can } = require('./permissions');
const supportRouter = require('./support-api').router;
const {
  getSmtpPublic, saveSmtpConfig, sendMail,
  resetUrl, makeResetToken, createResetRecord, findResetRecord, markResetUsed,
  RESET_SUBJECT, resetEmailHtml,
} = require('./mailer');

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
  return {
    id: u.id, username: u.username, role: u.role, full_name: u.full_name,
    email: u.email || '', avatar: u.avatar || '',
  };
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
  const role = await getRole(req.user.role);
  res.json({
    ...publicUser(req.user),
    role_name: role ? role.name : req.user.role,
    permissions: role ? parsePerms(role) : [],
  });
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

/* ---------- профиль, аватар, восстановление пароля ---------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Восстановление: 5 писем за 15 мин на «IP+почту»; попытки сброса — 10 за 15 мин на IP.
const forgotLimit = makeWindowCounter(15 * 60 * 1000, 5);
const resetLimit = makeWindowCounter(15 * 60 * 1000, 10);
const AVATARS_DIR = path.join(DATA_DIR, 'avatars');
const AVATAR_MAX = 2 * 1024 * 1024; // 2 МБ
const AVATAR_NAME_RE = /^u\d+-\d+\.(png|jpg|jpeg|webp|gif)$/i;

// Аватар публичный: <img> в чате не шлёт заголовки авторизации.
app.get('/api/users/:id/avatar', ah(async (req, res) => {
  const user = await db.prepare('SELECT avatar FROM users WHERE id = ?').get(req.params.id);
  const name = user && user.avatar;
  if (!name || !AVATAR_NAME_RE.test(name)) return res.status(404).json({ error: 'Аватар не найден' });
  const file = path.join(AVATARS_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Аватар не найден' });
  const type = name.endsWith('.png') ? 'image/png'
    : name.endsWith('.webp') ? 'image/webp'
    : name.endsWith('.gif') ? 'image/gif' : 'image/jpeg';
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(file).on('error', () => res.status(404).end()).pipe(res);
}));

// Собственный профиль: ФИО и почта (для восстановления пароля).
app.put('/api/profile', ah(requireAuth), ah(async (req, res) => {
  const b = req.body || {};
  const fullName = b.full_name !== undefined ? String(b.full_name).trim().slice(0, 200) : req.user.full_name;
  const email = b.email !== undefined ? String(b.email).trim().toLowerCase() : (req.user.email || '');
  if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Некорректный адрес почты' });
  if (email) {
    const dup = await db.prepare('SELECT id FROM users WHERE LOWER(email) = ? AND id != ?').get(email, req.user.id);
    if (dup) return res.status(400).json({ error: 'Эта почта уже привязана к другой учётной записи' });
  }
  await db.prepare('UPDATE users SET full_name = ?, email = ? WHERE id = ?').run(fullName, email, req.user.id);
  await audit(req.user.id, 'profile.update', 'user', req.user.id, `email=${email || '—'}`);
  const row = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json(publicUser(row));
}));

// Загрузка аватара: base64-dataURL, ≤2 МБ; файл в data/avatars/u<id>-<ts>.<ext>.
app.post('/api/profile/avatar', ah(requireAuth), ah(async (req, res) => {
  const b = req.body || {};
  const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image || ''));
  if (!m) return res.status(400).json({ error: 'Ожидается изображение (PNG, JPEG, WebP, GIF) в base64' });
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1] === 'jpg' ? 'jpg' : m[1];
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return res.status(400).json({ error: 'Пустое изображение' });
  if (buf.length > AVATAR_MAX) return res.status(400).json({ error: 'Файл больше 2 МБ' });
  await fs.promises.mkdir(AVATARS_DIR, { recursive: true });
  const name = `u${req.user.id}-${Date.now()}.${ext}`;
  await fs.promises.writeFile(path.join(AVATARS_DIR, name), buf);
  const prev = req.user.avatar;
  await db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(name, req.user.id);
  if (prev) fs.promises.unlink(path.join(AVATARS_DIR, prev)).catch(() => {});
  await audit(req.user.id, 'profile.avatar', 'user', req.user.id, name);
  res.json({ ok: true, avatar: name });
}));

app.delete('/api/profile/avatar', ah(requireAuth), ah(async (req, res) => {
  const prev = req.user.avatar;
  await db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run('', req.user.id);
  if (prev) fs.promises.unlink(path.join(AVATARS_DIR, prev)).catch(() => {});
  await audit(req.user.id, 'profile.avatar_clear', 'user', req.user.id, '');
  res.json({ ok: true });
}));

// «Забыли пароль?»: письмо со ссылкой. Без SMTP — честная подсказка про администратора.
// Ответ одинаков, есть ли почта в базе (не раскрываем список учёток).
app.post('/api/auth/forgot', ah(async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const key = `${req.ip}|${email}`;
  if (forgotLimit.over(key)) return res.status(429).json({ error: 'Слишком много запросов — попробуйте через 15 минут' });
  forgotLimit.hit(key);
  if (!email || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Укажите почту' });
  const smtp = await getSmtpPublic();
  if (!smtp.configured) {
    return res.status(400).json({ error: 'Восстановление пароля по почте не настроено — обратитесь к администратору' });
  }
  const user = await db.prepare('SELECT * FROM users WHERE LOWER(email) = ? AND active = 1').get(email);
  if (user) {
    const { token, hash } = makeResetToken();
    await createResetRecord(user.id, hash);
    const url = resetUrl(req, token);
    const sent = await sendMail({
      to: email, subject: RESET_SUBJECT, html: resetEmailHtml(url),
      text: `Установите новый пароль: ${url}`,
    });
    if (!sent.ok) return res.status(500).json({ error: 'Не удалось отправить письмо — попробуйте позже' });
    await audit(user.id, 'password.reset_requested', 'user', user.id, user.username);
  }
  res.json({ ok: true, message: 'Если почта привязана к учётной записи — письмо отправлено' });
}));

// Применение ссылки сброса: новый пароль, все сессии закрываются, токен одноразовый.
app.post('/api/auth/reset', ah(async (req, res) => {
  const b = req.body || {};
  if (resetLimit.over(req.ip)) return res.status(429).json({ error: 'Слишком много попыток — попробуйте через 15 минут' });
  resetLimit.hit(req.ip);
  const pwd = String(b.password || '');
  if (pwd.length < 6) return res.status(400).json({ error: 'Пароль — минимум 6 символов' });
  const rec = await findResetRecord(b.token);
  if (!rec) return res.status(400).json({ error: 'Ссылка недействительна или устарела' });
  const { salt, hash } = makePassword(pwd);
  await db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, rec.user_id);
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(rec.user_id);
  await markResetUsed(rec.token_hash);
  const user = await db.prepare('SELECT username FROM users WHERE id = ?').get(rec.user_id);
  await audit(rec.user_id, 'password.reset_self', 'user', rec.user_id, user ? user.username : '');
  res.json({ ok: true, message: 'Пароль обновлён — войдите' });
}));

/* ---------- SMTP для писем (админ, раздел «Сотрудники») ---------- */
app.get('/api/admin/settings/smtp', ah(requireAuth), requirePerm('staff', 'manage'), ah(async (req, res) => {
  res.json(await getSmtpPublic());
}));

app.put('/api/admin/settings/smtp', ah(requireAuth), requirePerm('staff', 'manage'), ah(async (req, res) => {
  const b = req.body || {};
  const host = String(b.host || '').trim();
  if (host.length > 200) return res.status(400).json({ error: 'Слишком длинный хост' });
  const port = Number(b.port) || 587;
  if (port < 1 || port > 65535) return res.status(400).json({ error: 'Некорректный порт' });
  const from = String(b.from || '').trim();
  if (from && !EMAIL_RE.test(from)) return res.status(400).json({ error: '«От кого» — адрес вида name@domain.tld' });
  await saveSmtpConfig({ ...b, host, port, from });
  await audit(req.user.id, 'smtp.update', 'settings', 'smtp', `host=${host || '—'} from=${from || '—'}`);
  res.json(await getSmtpPublic());
}));

app.post('/api/admin/settings/smtp/test', ah(requireAuth), requirePerm('staff', 'manage'), ah(async (req, res) => {
  const to = String((req.body || {}).to || '').trim().toLowerCase();
  if (!EMAIL_RE.test(to)) return res.status(400).json({ error: 'Укажите почту для тестового письма' });
  const sent = await sendMail({
    to, subject: 'JetLab — тестовое письмо',
    html: '<p>Тестовое письмо. SMTP настроен правильно ✓</p>',
    text: 'Тестовое письмо. SMTP настроен правильно.',
  });
  if (!sent.ok) {
    return res.status(sent.reason === 'not_configured' ? 400 : 502)
      .json({ error: sent.reason === 'not_configured' ? 'SMTP не настроен' : 'Ошибка отправки: ' + (sent.error || '') });
  }
  await audit(req.user.id, 'smtp.test', 'settings', 'smtp', to);
  res.json({ ok: true });
}));

/* ---------- публичные аккаунты клиентов (сайт) ---------- */
const SITE_SESSION_TTL_MS = 30 * 86400000; // 30 дней
const siteLoginFails = makeWindowCounter(5 * 60 * 1000, 10);
const siteRegisterLimit = makeWindowCounter(60 * 60 * 1000, 10);

function siteTokenNew() { return crypto.randomBytes(32).toString('base64url'); }
function sha256hex(v) { return crypto.createHash('sha256').update(String(v)).digest('hex'); }
function siteUserPub(u) {
  return {
    id: u.id, email: u.email, name: u.name, phone: u.phone,
    confirmed: !!u.confirmed_at,
    email_notify: Number(u.email_notify ?? 1) !== 0,
  };
}
function absUrl(req, p) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}${p}`;
}
function escHtml(v) {
  return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function siteAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Требуется вход' });
  const row = await db.prepare(`
    SELECT s.token, s.expires_at, u.* FROM site_sessions s
    JOIN site_users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
  if (!row || row.expires_at < Date.now()) {
    if (row) await db.prepare('DELETE FROM site_sessions WHERE token = ?').run(token);
    return res.status(401).json({ error: 'Сессия истекла' });
  }
  // last_seen — питает правило «офлайн-ответ только зарегистрированным»
  if (!row.last_seen_at || Date.now() - row.last_seen_at > 60000) {
    await db.prepare('UPDATE site_users SET last_seen_at = ? WHERE id = ?').run(Date.now(), row.id);
  }
  req.siteUser = row;
  next();
}

app.post('/api/site/register', ah(async (req, res) => {
  const b = req.body || {};
  const key = `${req.ip}`;
  if (siteRegisterLimit.over(key)) return res.status(429).json({ error: 'Слишком много попыток — попробуйте позже' });
  siteRegisterLimit.hit(key);
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const name = String(b.name || '').trim().slice(0, 100);
  const phone = String(b.phone || '').trim().slice(0, 30);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Укажите корректный email' });
  if (password.length < 6) return res.status(400).json({ error: 'Пароль — минимум 6 символов' });
  // публичная оферта: согласие обязательно (акцепт по ст. 437 ГК РФ, ст. 9 152-ФЗ)
  if (b.agreed !== true) {
    return res.status(400).json({ error: 'Примите публичную оферту и пользовательское соглашение' });
  }
  if (await db.prepare('SELECT id FROM site_users WHERE email = ?').get(email)) {
    return res.status(400).json({ error: 'Такая почта уже зарегистрирована — войдите' });
  }
  const { salt, hash } = makePassword(password);
  const confirm = siteTokenNew();
  const r = await db.prepare(`
    INSERT INTO site_users (email, password_hash, salt, name, phone, confirm_hash, confirm_expires, agreed_at)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(email, hash, salt, name, phone, sha256hex(confirm), Date.now() + 24 * 60 * 60 * 1000, Date.now());
  await audit(null, 'site.register', 'site_user', r.lastInsertRowid, email);
  const url = absUrl(req, '/?confirm=' + encodeURIComponent(confirm));
  const smtp = await getSmtpPublic();
  let sent = { ok: false, reason: 'not_configured' };
  if (smtp.configured) {
    sent = await sendMail({
      to: email,
      subject: 'Подтверждение аккаунта — JetLab',
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto">
  <h2>Подтверждение аккаунта</h2>
  <p>${name ? escHtml(name) + ', п' : 'П'}одтвердите вашу почту для входа в личный кабинет JetLab.</p>
  <p style="text-align:center;margin:22px 0">
    <a href="${url}" style="background:#2f6bff;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">Подтвердить аккаунт</a>
  </p>
  <p style="color:#666;font-size:13px">Ссылка действует 24 часа. Если вы не регистрировались — проигнорируйте письмо.</p>
</div>`,
      text: `Подтвердите аккаунт: ${url}`,
    });
  }
  // Ссылка возвращается всегда: подтверждение работает и без письма (фолбэк),
  // как при сбросе пароля в админке.
  res.json({
    ok: true,
    confirm_url: url,
    message: sent.ok ? 'Письмо подтверждения отправлено — проверьте почту'
      : 'Письмо не отправилось — подтвердите аккаунт по ссылке',
  });
}));

app.post('/api/site/confirm', ah(async (req, res) => {
  const token = String((req.body || {}).token || '');
  if (!token) return res.status(400).json({ error: 'Нет токена подтверждения' });
  const user = await db.prepare('SELECT * FROM site_users WHERE confirm_hash = ?').get(sha256hex(token));
  if (!user || user.confirmed_at || !user.confirm_expires || user.confirm_expires < Date.now()) {
    return res.status(400).json({ error: 'Ссылка недействительна или устарела' });
  }
  await db.prepare('UPDATE site_users SET confirmed_at = ?, confirm_hash = NULL, confirm_expires = NULL, last_seen_at = ? WHERE id = ?')
    .run(Date.now(), Date.now(), user.id);
  await audit(null, 'site.confirm', 'site_user', user.id, user.email);
  res.json({ ok: true, message: 'Аккаунт подтверждён — войдите' });
}));

app.post('/api/site/resend-confirm', ah(async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const key = `${req.ip}|${email}`;
  if (siteRegisterLimit.over(key)) return res.status(429).json({ error: 'Слишком много попыток — попробуйте позже' });
  siteRegisterLimit.hit(key);
  const user = await db.prepare('SELECT * FROM site_users WHERE email = ?').get(email);
  const smtp = await getSmtpPublic();
  // generic-ответ без токена: адрес не подтверждён — ссылку НЕ выдаём
  // (иначе подтвердить чужой аккаунт смог бы кто угодно)
  const generic = { ok: true, message: 'Если аккаунт не подтверждён — письмо отправлено' };
  if (!user || user.confirmed_at || !smtp.configured) return res.json(generic);
  const confirm = siteTokenNew();
  await db.prepare('UPDATE site_users SET confirm_hash = ?, confirm_expires = ? WHERE id = ?')
    .run(sha256hex(confirm), Date.now() + 24 * 60 * 60 * 1000, user.id);
  const url = absUrl(req, '/?confirm=' + encodeURIComponent(confirm));
  await sendMail({
    to: user.email,
    subject: 'Подтверждение аккаунта — JetLab',
    html: `<p>Подтвердите аккаунт: <a href="${url}">${url}</a></p>`,
    text: `Подтвердите аккаунт: ${url}`,
  });
  res.json(generic);
}));

app.post('/api/site/login', ah(async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  const key = `${req.ip}|${email}`;
  if (siteLoginFails.over(key)) {
    return res.status(429).json({ error: 'Слишком много попыток — попробуйте через 5 минут' });
  }
  const user = await db.prepare('SELECT * FROM site_users WHERE email = ?').get(email);
  if (!user || !verifyPassword(String(b.password || ''), user)) {
    siteLoginFails.hit(key);
    return res.status(401).json({ error: 'Неверная почта или пароль' });
  }
  if (!user.confirmed_at) {
    siteLoginFails.hit(key);
    return res.status(403).json({ error: 'Аккаунт не подтверждён — проверьте почту' });
  }
  siteLoginFails.reset(key);
  const token = siteTokenNew();
  await db.prepare('INSERT INTO site_sessions (token, user_id, expires_at) VALUES (?,?,?)')
    .run(token, user.id, Date.now() + SITE_SESSION_TTL_MS);
  await db.prepare('UPDATE site_users SET last_seen_at = ? WHERE id = ?').run(Date.now(), user.id);
  res.json({ token, user: siteUserPub(user) });
}));

app.post('/api/site/logout', ah(siteAuth), ah(async (req, res) => {
  const header = req.headers.authorization || '';
  await db.prepare('DELETE FROM site_sessions WHERE token = ?').run(header.slice(7));
  res.json({ ok: true });
}));

app.get('/api/site/me', ah(siteAuth), ah(async (req, res) => {
  res.json(siteUserPub(req.siteUser));
}));

/** Профиль: правка имени/телефона и переключатель почтовых уведомлений. */
app.patch('/api/site/me', ah(siteAuth), ah(async (req, res) => {
  const b = req.body || {};
  const cur = req.siteUser;
  const name = b.name !== undefined ? String(b.name).trim().slice(0, 120) : cur.name;
  const phone = b.phone !== undefined ? String(b.phone).trim().slice(0, 32) : cur.phone;
  let notify = Number(cur.email_notify ?? 1);
  if (typeof b.email_notify === 'boolean') notify = b.email_notify ? 1 : 0;
  await db.prepare('UPDATE site_users SET name = ?, phone = ?, email_notify = ? WHERE id = ?')
    .run(name, phone, notify, cur.id);
  const u = await db.prepare('SELECT * FROM site_users WHERE id = ?').get(cur.id);
  res.json(siteUserPub(u));
}));

/** Смена пароля профиля: текущий + новый (от 8 символов). */
app.post('/api/site/password', ah(siteAuth), ah(async (req, res) => {
  const current = String(req.body?.current || '');
  const next = String(req.body?.next || '');
  if (!verifyPassword(current, req.siteUser)) {
    return res.status(400).json({ error: 'Текущий пароль неверен' });
  }
  if (next.length < 8 || next.length > 72) {
    return res.status(400).json({ error: 'Новый пароль — от 8 до 72 символов' });
  }
  const { salt, hash } = makePassword(next);
  await db.prepare('UPDATE site_users SET password_hash = ?, salt = ? WHERE id = ?')
    .run(hash, salt, req.siteUser.id);
  res.json({ ok: true });
}));

/* ---------- обращения клиента (для профиля на сайте) ---------- */
app.get('/api/site/threads', ah(siteAuth), ah(async (req, res) => {
  const rows = await db.prepare(`
    SELECT t.id, t.status, t.created_at, t.updated_at,
      (SELECT text FROM support_messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_text,
      (SELECT COUNT(*) FROM support_messages m WHERE m.thread_id = t.id) AS messages_count
    FROM support_threads t WHERE t.site_user_id = ?
    ORDER BY t.updated_at DESC`).all(req.siteUser.id);
  res.json({ threads: rows });
}));

app.get('/api/site/threads/:id', ah(siteAuth), ah(async (req, res) => {
  const t = await db.prepare('SELECT * FROM support_threads WHERE id = ? AND site_user_id = ?')
    .get(req.params.id, req.siteUser.id);
  if (!t) return res.status(404).json({ error: 'Обращение не найдено' });
  const messages = await db.prepare(`
    SELECT m.id, m.author, m.text, m.created_at, u.full_name, u.username
    FROM support_messages m LEFT JOIN users u ON u.id = m.user_id
    WHERE m.thread_id = ? ORDER BY m.id ASC`).all(t.id);
  res.json({
    thread: {
      id: t.id, status: t.status, name: t.name, email: t.email,
      created_at: t.created_at, updated_at: t.updated_at,
    },
    messages: messages.map((m) => ({
      id: m.id, author: m.author, text: m.text, created_at: m.created_at,
      user_name: m.author === 'staff' ? (m.full_name || m.username || 'Оператор')
        : m.author === 'auto' ? 'Автоответчик' : '',
    })),
    // токен темы — только владельцу (подтверждено аккаунтом сайта)
    visitor_token: t.visitor_token,
  });
}));

/* ---------- пользователи сайта (администрирование) ---------- */
app.get('/api/admin/site-users', ah(requireAuth), requirePerm('support', 'view'), ah(async (req, res) => {
  const rows = await db.prepare(`
    SELECT su.id, su.email, su.name, su.phone, su.confirmed_at, su.last_seen_at, su.created_at,
      (SELECT COUNT(*) FROM support_threads t WHERE t.site_user_id = su.id) AS threads_count
    FROM site_users su ORDER BY su.created_at DESC, su.id DESC`).all();
  res.json({ users: rows });
}));

app.post('/api/admin/site-users/:id/confirm', ah(requireAuth), requirePerm('support', 'reply'), ah(async (req, res) => {
  const u = await db.prepare('SELECT * FROM site_users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  if (u.confirmed_at) return res.status(400).json({ error: 'Почта уже подтверждена' });
  await db.prepare('UPDATE site_users SET confirmed_at = ?, confirm_hash = NULL, confirm_expires = NULL WHERE id = ?')
    .run(Date.now(), u.id);
  await audit(req.user.id, 'site_user.confirm', 'site_user', u.id, u.email);
  res.json({ ok: true });
}));

app.post('/api/admin/site-users/:id/resend-confirm', ah(requireAuth), requirePerm('support', 'reply'), ah(async (req, res) => {
  const u = await db.prepare('SELECT * FROM site_users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  if (u.confirmed_at) return res.status(400).json({ error: 'Почта уже подтверждена' });
  const confirm = siteTokenNew();
  await db.prepare('UPDATE site_users SET confirm_hash = ?, confirm_expires = ? WHERE id = ?')
    .run(sha256hex(confirm), Date.now() + 24 * 60 * 60 * 1000, u.id);
  const url = absUrl(req, '/?confirm=' + encodeURIComponent(confirm));
  const sent = await sendMail({
    to: u.email,
    subject: 'Подтверждение аккаунта — JetLab',
    html: `<p>Подтвердите аккаунт: <a href="${url}">${url}</a></p>`,
    text: `Подтвердите аккаунт: ${url}`,
  });
  await audit(req.user.id, 'site_user.resend_confirm', 'site_user', u.id, u.email);
  // confirm_url отдаём администратору — можно передать ссылку вручную
  res.json({ ok: true, sent: sent.ok, confirm_url: url });
}));

app.delete('/api/admin/site-users/:id', ah(requireAuth), requirePerm('staff', 'manage'), ah(async (req, res) => {
  const u = await db.prepare('SELECT * FROM site_users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  await db.prepare('DELETE FROM site_users WHERE id = ?').run(u.id); // темы остаются (site_user_id → NULL)
  await audit(req.user.id, 'site_user.delete', 'site_user', u.id, u.email);
  res.json({ ok: true });
}));

/* ---------- почтовый клиент: журнал и исходящие ---------- */
const MAIL_FROM_LIST = ['no-reply@ijetlab.ru', 'support@ijetlab.ru', 'service@ijetlab.ru', 'info@ijetlab.ru'];

app.get('/api/mail/log', ah(requireAuth), requirePerm('mail', 'view'), ah(async (req, res) => {
  const rows = await db.prepare(`
    SELECT ml.*, u.username AS sender FROM mail_log ml
    LEFT JOIN users u ON u.id = ml.user_id
    ORDER BY ml.id DESC LIMIT 200`).all();
  res.json({ log: rows, from: MAIL_FROM_LIST });
}));

app.post('/api/mail/send', ah(requireAuth), requirePerm('mail', 'send'), ah(async (req, res) => {
  const b = req.body || {};
  const to = String(b.to || '').trim().toLowerCase();
  const subject = String(b.subject || '').trim().slice(0, 300);
  const body = String(b.body || '').trim().slice(0, 20000);
  const from = String(b.from || '').trim().toLowerCase() || MAIL_FROM_LIST[0];
  if (!EMAIL_RE.test(to)) return res.status(400).json({ error: 'Укажите корректный адрес получателя' });
  if (!subject) return res.status(400).json({ error: 'Укажите тему' });
  if (!body) return res.status(400).json({ error: 'Введите текст письма' });
  if (!MAIL_FROM_LIST.includes(from)) return res.status(400).json({ error: 'Адрес отправителя не из списка разрешённых' });
  const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;white-space:pre-wrap">${escHtml(body)}</div>`;
  const sent = await sendMail({ from, to, subject, html, text: body });
  await db.prepare(`
    INSERT INTO mail_log (user_id, from_addr, to_addr, subject, body, status, error)
    VALUES (?,?,?,?,?,?,?)`).run(
    req.user.id, from, to, subject, body,
    sent.ok ? 'sent' : 'failed', sent.ok ? '' : (sent.error || sent.reason || ''),
  );
  await audit(req.user.id, 'mail.send', 'mail', to, `${from} → ${to}: ${subject} (${sent.ok ? 'sent' : 'failed'})`);
  if (!sent.ok && sent.reason === 'not_configured') {
    return res.status(400).json({ error: 'SMTP не настроен — письмо не отправлено (запись в журнале)' });
  }
  if (!sent.ok) return res.status(502).json({ error: 'Ошибка отправки: ' + (sent.error || sent.reason || '') });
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
    SELECT r.*, d.title AS deal_title, d.stage AS deal_stage, c.name AS client_name,
      ro.number AS repair_number
    FROM requests r
    LEFT JOIN deals d ON d.id = r.deal_id
    LEFT JOIN clients c ON c.id = r.client_id
    LEFT JOIN repair_orders ro ON ro.id = r.repair_order_id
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

/**
 * Реклассификация заявки В РЕМОНТ: создаёт сервисный заказ (Ремонт) из данных
 * заявки, связывает заявку с заказом. Права: заявки + создание ремонтных заказов.
 */
app.post('/api/admin/requests/:id/to-repair', ah(requireAuth),
  requirePerm('requests', 'update'), requirePerm('repair', 'create'),
  ah(async (req, res) => {
    const row = await db.prepare('SELECT * FROM requests WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Заявка не найдена' });
    if (row.repair_order_id) return res.status(400).json({ error: 'Заявка уже в ремонте' });

    // клиент: привязанный, иначе по телефону/email, иначе создаём (как при заявке с сайта)
    let clientId = row.client_id || null;
    if (!clientId && row.phone) {
      const c = await db.prepare('SELECT id FROM clients WHERE phone = ? ORDER BY id LIMIT 1').get(row.phone);
      if (c) clientId = c.id;
    }
    if (!clientId && row.email) {
      const c = await db.prepare('SELECT id FROM clients WHERE email = ? ORDER BY id LIMIT 1').get(row.email);
      if (c) clientId = c.id;
    }
    if (!clientId) {
      const r2 = await db.prepare(`INSERT INTO clients (name, phone, email, source, comment)
        VALUES (?,?,?,?,?)`).run(
        row.name || 'Клиент', row.phone || '', row.email || '', 'сайт',
        row.message ? row.message.slice(0, 500) : '');
      clientId = r2.lastInsertRowid;
    }
    await db.prepare('UPDATE requests SET client_id = ? WHERE id = ? AND client_id IS NULL')
      .run(clientId, row.id);

    // первый статус — как в POST /api/repair/orders
    const first = await db.prepare('SELECT code FROM repair_statuses ORDER BY sort_order, id LIMIT 1').get();
    const statusCode = first ? first.code : 'new';
    const maxId = (await db.prepare('SELECT COALESCE(MAX(id), 0) m FROM repair_orders').get()).m;
    const number = `Р-${String(maxId + 1).padStart(4, '0')}`;
    const now = new Date().toISOString();
    const ins = await db.prepare(`INSERT INTO repair_orders
      (number, client_id, complaint, status, price, price_approved, created_at, updated_at)
      VALUES (?,?,?,?,0,0,?,?)`)
      .run(number, clientId, String(row.message || '').slice(0, 2000), statusCode, now, now);
    await db.prepare(`INSERT INTO repair_events (order_id, user_id, kind, text)
      VALUES (?,?, 'create', ?)`).run(ins.lastInsertRowid, req.user.id, `Создано из заявки №${row.id}`);
    await db.prepare('UPDATE requests SET repair_order_id = ?, `read` = 1 WHERE id = ?')
      .run(ins.lastInsertRowid, row.id);
    await audit(req.user.id, 'request.to_repair', 'request', row.id, `${row.name || '—'} → ${number}`);
    res.json({ ok: true, order_id: ins.lastInsertRowid, number });
  }));

/**
 * Реклассификация ОБРАТНО в заявки: отвязка. Незатронутый заказ (первый статус,
 * без запчастей и событий) удаляется; с работой — остаётся в Ремонте с пометкой.
 */
app.post('/api/admin/requests/:id/from-repair', ah(requireAuth),
  requirePerm('requests', 'update'), ah(async (req, res) => {
    const row = await db.prepare('SELECT * FROM requests WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Заявка не найдена' });
    if (!row.repair_order_id) return res.status(400).json({ error: 'Заявка не в ремонте' });

    const order = await db.prepare('SELECT * FROM repair_orders WHERE id = ?').get(row.repair_order_id);
    if (order) {
      const parts = (await db.prepare('SELECT COUNT(*) c FROM repair_parts WHERE order_id = ?').get(order.id)).c;
      const events = (await db.prepare(`SELECT COUNT(*) c FROM repair_events
        WHERE order_id = ? AND kind != 'create'`).get(order.id)).c;
      const first = await db.prepare('SELECT code FROM repair_statuses ORDER BY sort_order, id LIMIT 1').get();
      const firstCode = first ? first.code : 'new';
      const untouched = order.status === firstCode && !parts && !events;
      if (untouched && await can(req.user, 'repair', 'delete')) {
        await db.prepare('DELETE FROM repair_orders WHERE id = ?').run(order.id);
      } else {
        await db.prepare(`INSERT INTO repair_events (order_id, user_id, kind, text)
          VALUES (?,?, 'note', ?)`).run(order.id, req.user.id, `Реклассифицирован обратно в заявку №${row.id}`);
      }
    }
    await db.prepare('UPDATE requests SET repair_order_id = NULL WHERE id = ?').run(row.id);
    await audit(req.user.id, 'request.from_repair', 'request', row.id, row.name || '—');
    res.json({ ok: true });
  }));

/* ---------- выгрузки отчётов (Настройки CRM) ---------- */
const EXPORT_QUERIES = {
  requests: 'SELECT * FROM requests ORDER BY created_at DESC LIMIT 10000',
  deals: 'SELECT * FROM deals ORDER BY created_at DESC LIMIT 10000',
  clients: 'SELECT * FROM clients ORDER BY created_at DESC LIMIT 10000',
  finance: 'SELECT * FROM finance_transactions ORDER BY created_at DESC LIMIT 10000',
  repair: `SELECT o.number, o.status, c.name AS client_name, o.unit_type, o.manufacturer,
      o.model, o.serial, o.complaint, o.diagnosis, u.full_name AS engineer,
      o.price, o.price_approved, o.due_date, o.created_at, o.closed_at
    FROM repair_orders o
    LEFT JOIN clients c ON c.id = o.client_id
    LEFT JOIN users u ON u.id = o.engineer_id
    ORDER BY o.created_at DESC LIMIT 10000`,
};

app.get('/api/admin/export/:entity', ah(requireAuth), requirePerm('staff', 'manage'), ah(async (req, res) => {
  const sql = EXPORT_QUERIES[req.params.entity];
  if (!sql) return res.status(404).json({ error: 'Неизвестная выгрузка' });
  const rows = await db.prepare(sql).all();
  const keys = rows.length ? Object.keys(rows[0]) : [];
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const csv = '\uFEFF' + (keys.length ? keys.join(';') + '\r\n' : '')
    + rows.map((r) => keys.map((k) => esc(r[k])).join(';')).join('\r\n');
  await audit(req.user.id, `export.${req.params.entity}`, 'export', req.params.entity, `${rows.length} строк`);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="${req.params.entity}-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
}));

/* ---------- настройки CRM (администратор): интеграции ---------- */
const CRM_INTEGRATION_KEYS = ['max', 'telegram', 'vk'];

function crmIntegrationsPub(raw) {
  let saved = {};
  try { saved = JSON.parse(raw || '{}') || {}; } catch { saved = {}; }
  const out = {};
  for (const key of CRM_INTEGRATION_KEYS) {
    const it = saved[key] || {};
    out[key] = {
      enabled: !!it.enabled,
      token: String(it.token || ''),
      endpoint: String(it.endpoint || ''),
    };
  }
  return out;
}

app.get('/api/admin/settings/crm', ah(requireAuth), requirePerm('staff', 'manage'), ah(async (req, res) => {
  res.json({ integrations: crmIntegrationsPub(await getSetting('crm_integrations')) });
}));

app.put('/api/admin/settings/crm', ah(requireAuth), requirePerm('staff', 'manage'), ah(async (req, res) => {
  const src = (req.body || {}).integrations || {};
  const out = {};
  for (const key of CRM_INTEGRATION_KEYS) {
    const it = src[key] || {};
    out[key] = {
      enabled: !!it.enabled,
      token: String(it.token || '').slice(0, 500),
      endpoint: String(it.endpoint || '').slice(0, 500),
    };
  }
  await setSetting('crm_integrations', JSON.stringify(out));
  await audit(req.user.id, 'crm_settings.update', 'settings', 'crm',
    CRM_INTEGRATION_KEYS.map((k) => `${k}=${out[k].enabled ? 'вкл' : 'выкл'}`).join(' '));
  res.json({ integrations: out });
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
app.use('/api/support', supportRouter);

/* ---------- статика ---------- */
/* ---------- страница публичной оферты (/offer) ---------- */
app.get('/offer', ah(async (req, res) => {
  const content = await loadContent();
  const settings = content.settings || {};
  const siteName = escHtml(settings.siteName || 'JetLab');
  const raw = String((content.offer && content.offer.text) || '').trim();
  const bodyHtml = raw
    ? raw.split(/\n{2,}/).map((p) => {
        const t = escHtml(p.trim());
        // заголовки разделов — короткие строки без точки в конце («1. ОБЩИЕ ПОЛОЖЕНИЯ»)
        if (p.trim().length < 90 && p.trim() === p.trim().toUpperCase()) return '<h2>' + t + '</h2>';
        return '<p>' + t.replace(/\n/g, '<br>') + '</p>';
      }).join('')
    : '<p>Текст оферты пока не заполнен.</p>';
  const copyright = escHtml(String((content.footer && content.footer.text) || ''));
  res.type('html').send(`<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <!-- Yandex.Metrika counter -->
  <script type="text/javascript">
      (function(m,e,t,r,i,k,a){
          m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};
          m[i].l=1*new Date();
          for (var j = 0; j < document.scripts.length; j++) {if (document.scripts[j].src === r) { return; }}
          k=e.createElement(t),a=e.getElementsByTagName(t)[0],k.async=1,k.src=r,a.parentNode.insertBefore(k,a)
      })(window, document,'script','https://mc.yandex.ru/metrika/tag.js?id=115547344', 'ym');

      ym(115547344, 'init', {ssr:true, webvisor:true, clickmap:true, ecommerce:"dataLayer", referrer: document.referrer, url: location.href, accurateTrackBounce:true, trackLinks:true});
  </script>
  <noscript><div><img src="https://mc.yandex.ru/watch/115547344" style="position:absolute; left:-9999px;" alt="" /></div></noscript>
  <!-- /Yandex.Metrika counter -->
  <title>Публичная оферта — ${siteName}</title>
  <meta name="description" content="Публичная оферта и пользовательское соглашение ${siteName}: порядок заявок, обработка персональных данных (152-ФЗ).">
  <meta name="robots" content="index, follow">
  <link rel="icon" type="image/svg+xml" href="/img/favicon.svg">
  <link rel="stylesheet" href="/fontsource/400.css">
  <link rel="stylesheet" href="/fontsource/600.css">
  <link rel="stylesheet" href="/fontsource/700.css">
  <link rel="stylesheet" href="/fontsource/800.css">
  <link rel="stylesheet" href="/css/style.css">
</head>
<body>
  <header class="header">
    <div class="container header__inner">
      <a href="/" class="logo logo--sm" aria-label="${siteName}">
        <span class="logo__bars" aria-hidden="true"><i class="bar-red"></i><i class="bar-yellow"></i><i class="bar-gray"></i><i class="bar-blue"></i></span>
        <span class="logo__text">${siteName}</span>
      </a>
      <nav class="nav">
        <a href="/#services" class="nav__link">Услуги</a>
        <a href="/#prices" class="nav__link">Цены</a>
        <a href="/about.html" class="nav__link">О нас</a>
        <a href="/#contacts" class="nav__link">Контакты</a>
      </nav>
      <div class="header__actions">
        <a href="/#contacts" class="btn btn--sm btn--primary">Оставить заявку</a>
      </div>
    </div>
  </header>
  <main id="top">
    <section class="hero hero--page">
      <div class="hero__streaks" aria-hidden="true"></div>
      <div class="hero__scrim" aria-hidden="true"></div>
      <div class="container hero__inner">
        <div class="hero__content">
          <h1>Публичная оферта</h1>
          <p class="hero__subtitle">Условия использования сайта и согласие на обработку персональных данных</p>
        </div>
      </div>
    </section>
    <section class="section">
      <div class="container legal">
        ${bodyHtml}
        <p class="legal__back"><a href="/">← На главную</a></p>
      </div>
    </section>
  </main>
  <footer class="footer">
    <div class="container footer__bottom">
      <p>${copyright}</p>
      <p class="footer__note"><a href="/offer">Публичная оферта</a> · <a href="/about.html">О нас</a></p>
    </div>
  </footer>
</body>
</html>`);
}));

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
