/**
 * JetLab — внутренний чат сотрудников: история сообщений (постранично),
 * редактирование автором, удаление автором/админом, форматированный текст
 * (хранится исходный, разметка — на клиенте), вложения-файлы, счётчик
 * непрочитанного.
 *
 * Файлы лежат в data/chat-files/<uuid> (не в git, не отдаются статикой):
 * скачивание — через GET с Bearer-токеном (как CSV-экспорт).
 * Права: читают/пишут все вошедшие; редактирует — только автор;
 * удаляет — автор или admin.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, DATA_DIR } = require('./db');

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const router = express.Router();

const FILES_DIR = path.join(DATA_DIR, 'chat-files');
const MAX_TEXT = 4000;
const MAX_FILES = 5;
const MAX_FILE_SIZE = 3 * 1024 * 1024; // 3 МБ на файл
const ALLOWED_MIME = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'application/pdf', 'text/plain', 'text/csv',
  'application/zip', 'application/x-zip-compressed',
  'application/msword', 'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const isAdmin = (req) => req.user.role === 'admin';
const nowIso = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

function displayName(u) {
  return (u && (u.full_name || u.username)) || 'Сотрудник';
}

/** Сообщение + имя автора + вложения одним запросом (без N+1 на строку). */
async function messagesWithMeta(rows) {
  if (!rows.length) return [];
  const userIds = [...new Set(rows.map((r) => r.user_id).filter((v) => v != null))];
  const users = new Map();
  if (userIds.length) {
    const ph = userIds.map(() => '?').join(',');
    for (const u of await db.prepare(`SELECT id, username, full_name, role, avatar FROM users WHERE id IN (${ph})`).all(...userIds)) {
      users.set(u.id, u);
    }
  }
  const msgIds = rows.map((r) => r.id);
  const ph = msgIds.map(() => '?').join(',');
  const atts = await db.prepare(`SELECT * FROM chat_attachments WHERE message_id IN (${ph}) ORDER BY seq`).all(...msgIds);
  const byMsg = new Map();
  for (const a of atts) {
    if (!byMsg.has(a.message_id)) byMsg.set(a.message_id, []);
    byMsg.get(a.message_id).push({ id: a.id, filename: a.filename, mime: a.mime, size: a.size });
  }
  return rows.map((r) => {
    const u = users.get(r.user_id);
    return {
      id: r.id,
      user_id: r.user_id,
      user_name: u ? displayName(u) : 'Удалённый сотрудник',
      is_admin: u ? u.role === 'admin' : false,
      avatar: (u && u.avatar) || '',
      text: r.text,
      edited: !!r.edited_at,
      edited_at: r.edited_at || null,
      created_at: r.created_at,
      attachments: byMsg.get(r.id) || [],
    };
  });
}

/* ---------- сотрудники для @упоминаний (все вошедшие) ---------- */
router.get('/members', ah(async (req, res) => {
  const rows = await db.prepare(
    "SELECT id, username, full_name, role FROM users WHERE active = 1 ORDER BY full_name, username").all();
  res.json(rows.map((u) => ({ id: u.id, name: displayName(u), role: u.role })));
}));

/* ---------- история (снизу вверх, страницами) ---------- */
router.get('/messages', ah(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const before = Number(req.query.before);
  // limit/before — уже числа (инлайн: не все драйверы принимают ? в LIMIT)
  const rows = before > 0
    ? await db.prepare(`SELECT * FROM chat_messages WHERE id < ${Math.floor(before)} ORDER BY id DESC LIMIT ${limit}`).all()
    : await db.prepare(`SELECT * FROM chat_messages ORDER BY id DESC LIMIT ${limit}`).all();
  const hasMore = rows.length === limit;
  const messages = (await messagesWithMeta(rows)).reverse();
  res.json({ messages, has_more: hasMore });
}));

/* ---------- отправка ---------- */
router.post('/messages', ah(async (req, res) => {
  const b = req.body || {};
  const text = String(b.text || '').slice(0, MAX_TEXT);
  const files = Array.isArray(b.files) ? b.files.slice(0, MAX_FILES) : [];
  if (!text.trim() && !files.length) return res.status(400).json({ error: 'Пустое сообщение' });

  // валидация и декодирование файлов ДО записи в БД
  const decoded = [];
  for (const f of files) {
    const name = String(f && f.name || '').slice(0, 200).trim() || 'файл';
    const mime = String(f && f.mime || '').slice(0, 100);
    if (!ALLOWED_MIME.has(mime)) return res.status(400).json({ error: `Файл «${name}»: недопустимый тип` });
    let buf;
    try { buf = Buffer.from(String(f.data || ''), 'base64'); } catch { buf = Buffer.alloc(0); }
    if (!buf.length) return res.status(400).json({ error: `Файл «${name}» пустой` });
    if (buf.length > MAX_FILE_SIZE) return res.status(400).json({ error: `Файл «${name}» больше 3 МБ` });
    decoded.push({ name, mime, buf });
  }

  const r = await db.prepare('INSERT INTO chat_messages (user_id, text, created_at) VALUES (?,?,?)')
    .run(req.user.id, text, nowIso());
  const messageId = r.lastInsertRowid;

  if (decoded.length) {
    fs.mkdirSync(FILES_DIR, { recursive: true });
    const ins = db.prepare('INSERT INTO chat_attachments (id, message_id, filename, mime, size, seq) VALUES (?,?,?,?,?,?)');
    for (let i = 0; i < decoded.length; i++) {
      const d = decoded[i];
      const id = crypto.randomUUID();
      fs.writeFileSync(path.join(FILES_DIR, id), d.buf);
      await ins.run(id, messageId, d.name, d.mime, d.buf.length, i);
    }
  }

  const row = await db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(messageId);
  const [msg] = await messagesWithMeta([row]);
  res.json(msg);
}));

/* ---------- редактирование (только автор) ---------- */
router.patch('/messages/:id', ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Сообщение не найдено' });
  if (row.user_id !== req.user.id) return res.status(403).json({ error: 'Редактировать может только автор сообщения' });
  const text = String((req.body || {}).text || '').slice(0, MAX_TEXT);
  if (!text.trim() && !row.text.trim()) return res.status(400).json({ error: 'Пустое сообщение' });
  await db.prepare('UPDATE chat_messages SET text = ?, edited_at = ? WHERE id = ?').run(text, nowIso(), row.id);
  const upd = await db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(row.id);
  const [msg] = await messagesWithMeta([upd]);
  res.json(msg);
}));

/* ---------- удаление (автор или admin) ---------- */
router.delete('/messages/:id', ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Сообщение не найдено' });
  if (row.user_id !== req.user.id && !isAdmin(req)) {
    return res.status(403).json({ error: 'Удалить может только автор или администратор' });
  }
  const atts = await db.prepare('SELECT id FROM chat_attachments WHERE message_id = ?').all(row.id);
  await db.prepare('DELETE FROM chat_messages WHERE id = ?').run(row.id); // вложения — каскадом
  for (const a of atts) {
    try { fs.unlinkSync(path.join(FILES_DIR, a.id)); } catch { /* файла могло не быть */ }
  }
  res.json({ ok: true });
}));

/* ---------- скачивание вложения ---------- */
router.get('/attachments/:id', ah(async (req, res) => {
  const a = await db.prepare('SELECT * FROM chat_attachments WHERE id = ?').get(req.params.id);
  if (!a) return res.status(404).json({ error: 'Файл не найден' });
  const file = path.join(FILES_DIR, a.id);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Файл отсутствует на диске' });
  res.setHeader('Content-Type', a.mime);
  res.setHeader('Content-Length', a.size);
  res.setHeader('Content-Disposition',
    `attachment; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
  fs.createReadStream(file).pipe(res);
}));

/* ---------- непрочитанное ----------
 * Храним не время, а последний «увиденный» id: секундная гранулярность
 * created_at теряла сообщения, пришедшие в ту же секунду, что и прочтение. */
router.get('/unread', ah(async (req, res) => {
  const read = await db.prepare('SELECT last_read_id FROM chat_reads WHERE user_id = ?').get(req.user.id);
  if (!read) return res.json({ count: 0 }); // до первого открытия — не считаем историю
  const r = await db.prepare(
    'SELECT COUNT(*) c FROM chat_messages WHERE user_id != ? AND id > ?').get(req.user.id, read.last_read_id);
  res.json({ count: r.c || 0 });
}));

router.post('/read', ah(async (req, res) => {
  const max = await db.prepare('SELECT COALESCE(MAX(id), 0) m FROM chat_messages').get();
  const lastId = max.m || 0;
  const has = await db.prepare('SELECT user_id FROM chat_reads WHERE user_id = ?').get(req.user.id);
  if (has) await db.prepare('UPDATE chat_reads SET last_read_id = ? WHERE user_id = ?').run(lastId, req.user.id);
  else await db.prepare('INSERT INTO chat_reads (user_id, last_read_id) VALUES (?,?)').run(req.user.id, lastId);
  res.json({ ok: true });
}));

module.exports = router;
