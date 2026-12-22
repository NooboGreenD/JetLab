/**
 * JetLab — чат техподдержки сайта.
 *
 * Публичная часть (посетитель, без входа):
 *   POST /api/support/start     — создать тему (+ приветствие автоответчика)
 *   GET  /api/support/thread    — тема + сообщения (X-Visitor-Token)
 *   POST /api/support/messages  — сообщение посетителя (+ автоответ)
 *
 * Сотрудническая часть (под requirePerm):
 *   GET  /threads               — список тем (support.view)
 *   GET  /threads/:id           — тема с перепиской (support.view)
 *   POST /threads/:id/messages  — ответ оператора (support.reply)
 *   POST /threads/:id/close|/reopen (support.reply)
 *   GET/PUT /settings           — настройки чата и автоответчика
 *
 * Правило офлайн-ответа: письмо уходит ТОЛЬКО зарегистрированным на сайте
 * клиентам (тема привязана к site_users), у которых последняя активность
 * была более 5 минут назад. Гостям (без аккаунта) письма не отправляются.
 */
const express = require('express');
const crypto = require('crypto');
const { db, audit, getSetting, setSetting } = require('./db');
const { requirePerm } = require('./permissions');
const { sendMail, getSmtpPublic } = require('./mailer');

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const router = express.Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const OFFLINE_MS = 5 * 60 * 1000; // «не онлайн» = не заходил 5 минут

const DEFAULT_GREETING = 'Здравствуйте! Вы в чате техподдержки JetLab. Опишите вопрос — оператор ответит в рабочее время.';
const DEFAULT_HOURS = 'Пн–Пт 9:00–18:00, Сб 10:00–15:00';

/** Настройки чата: приветствие, часы, правила автоответчика, LLM-задел. */
async function getSupportSettings() {
  const rulesRaw = await getSetting('support_rules');
  let rules = [];
  try { rules = JSON.parse(rulesRaw || '[]'); } catch { rules = []; }
  return {
    greeting: (await getSetting('support_greeting')) || DEFAULT_GREETING,
    hours: (await getSetting('support_hours')) || DEFAULT_HOURS,
    rules: Array.isArray(rules) ? rules : [],
    llm_enabled: (await getSetting('llm_enabled')) === '1',
    llm_base_url: await getSetting('llm_base_url'),
    llm_api_key: await getSetting('llm_api_key'),
    llm_model: await getSetting('llm_model'),
  };
}

/** Ответ автоответчика: правило по ключевым словам → LLM (если включён) → заглушка. */
async function autoReply(text, history) {
  const st = await getSupportSettings();
  const q = String(text || '').toLowerCase();
  for (const rule of st.rules) {
    if (!rule || !rule.match || !rule.reply) continue;
    try {
      const re = new RegExp(String(rule.match), 'i');
      if (re.test(q) || re.test(String(text))) return String(rule.reply);
    } catch { /* некорректная регэксп-правило — пропускаем */ }
  }
  if (st.llm_enabled && st.llm_api_key) {
    const fromLlm = await llmReply(text, history, st);
    if (fromLlm) return fromLlm;
  }
  return `Сообщение принято. Режим работы: ${st.hours}. Оператор ответит в ближайшее время.`;
}

/** Запрос к LLM (OpenAI-совместимый API). Ошибки молча → null (фолбэк-ответ). */
async function llmReply(text, history, st) {
  const base = String(st.llm_base_url || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const messages = [
    {
      role: 'system',
      content: 'Ты — оператор техподдержки сервисного центра JetLab. Отвечай коротко, по-русски, по делу. Режим работы: ' + st.hours,
    },
  ];
  const hist = Array.isArray(history) ? history.slice(-10) : [];
  for (const m of hist) {
    if (m.author === 'visitor') messages.push({ role: 'user', content: String(m.text) });
    else if (m.author === 'staff') messages.push({ role: 'assistant', content: String(m.text) });
  }
  messages.push({ role: 'user', content: String(text) });
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + st.llm_api_key },
      body: JSON.stringify({ model: st.llm_model || 'gpt-4o-mini', messages, max_tokens: 400 }),
      signal: ctl.signal,
    });
    clearTimeout(t);
    if (!res.ok) return null;
    const data = await res.json();
    const out = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    return out ? String(out).slice(0, 2000) : null;
  } catch { return null; }
}

function visitorToken(req) {
  return String(req.headers['x-visitor-token'] || '').trim();
}

/** Необязательный вход клиента сайта (X-Site-Token) — для привязки темы. */
async function optionalSiteUser(req) {
  const t = String(req.headers['x-site-token'] || '').trim();
  if (!t) return null;
  const row = await db.prepare(`
    SELECT s.expires_at, u.* FROM site_sessions s
    JOIN site_users u ON u.id = s.user_id WHERE s.token = ?`).get(t);
  if (!row || row.expires_at < Date.now()) return null;
  return row;
}

async function threadMessages(threadId) {
  const rows = await db.prepare(`
    SELECT m.*, u.full_name, u.username FROM support_messages m
    LEFT JOIN users u ON u.id = m.user_id
    WHERE m.thread_id = ? ORDER BY m.id ASC`).all(threadId);
  return rows.map((m) => ({
    id: m.id,
    author: m.author,
    text: m.text,
    created_at: m.created_at,
    user_name: m.author === 'staff'
      ? (m.full_name || m.username || 'Оператор')
      : m.author === 'auto' ? 'Автоответчик' : '',
  }));
}

/* ================= публичная часть ================= */

// Лимит: 20 в час на IP (создание тем) и 20 в час на тему (сообщения).
const startLimit = (() => {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of hits) {
      const alive = arr.filter((t) => t > now - 3600000);
      if (alive.length) hits.set(k, alive); else hits.delete(k);
    }
  }, 60000);
  if (sweep.unref) sweep.unref();
  return {
    over(k) { return (hits.get(k) || []).filter((t) => t > Date.now() - 3600000).length >= 20; },
    hit(k) { const arr = (hits.get(k) || []).filter((t) => t > Date.now() - 3600000); arr.push(Date.now()); hits.set(k, arr); },
  };
})();

router.post('/start', ah(async (req, res) => {
  if (startLimit.over(req.ip)) return res.status(429).json({ error: 'Слишком много обращений — попробуйте позже' });
  startLimit.hit(req.ip);
  const b = req.body || {};
  const text = String(b.text || '').trim();
  if (text.length < 2) return res.status(400).json({ error: 'Опишите вопрос — хотя бы пару слов' });
  const siteUser = await optionalSiteUser(req);
  const name = String(b.name || '').trim().slice(0, 100) || (siteUser ? siteUser.name : '');
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200) || (siteUser ? siteUser.email : '');
  if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Некорректный email' });
  const visitorToken = crypto.randomBytes(24).toString('base64url');
  const st = await getSupportSettings();
  const r = await db.prepare(`
    INSERT INTO support_threads (visitor_token, site_user_id, name, email) VALUES (?,?,?,?)`)
    .run(visitorToken, siteUser ? siteUser.id : null, name, email);
  const threadId = r.lastInsertRowid;
  await db.prepare('INSERT INTO support_messages (thread_id, author, text) VALUES (?,?,?)')
    .run(threadId, 'visitor', text);
  await db.prepare('INSERT INTO support_messages (thread_id, author, text) VALUES (?,?,?)')
    .run(threadId, 'auto', st.greeting);
  await db.prepare('UPDATE support_threads SET updated_at = ? WHERE id = ?')
    .run(new Date().toISOString().replace('T', ' ').slice(0, 19), threadId);
  await audit(null, 'support.start', 'support_thread', threadId, email || name || '');
  res.json({
    visitor_token: visitorToken,
    thread: { id: threadId, status: 'open', name, email, linked: !!siteUser },
    messages: await threadMessages(threadId),
  });
}));

router.get('/thread', ah(async (req, res) => {
  const vt = visitorToken(req);
  if (!vt) return res.status(400).json({ error: 'Нет идентификатора темы' });
  const thread = await db.prepare('SELECT * FROM support_threads WHERE visitor_token = ?').get(vt);
  if (!thread) return res.status(404).json({ error: 'Тема не найдена' });
  res.json({
    thread: { id: thread.id, status: thread.status, name: thread.name, email: thread.email, linked: !!thread.site_user_id },
    messages: await threadMessages(thread.id),
  });
}));

router.post('/messages', ah(async (req, res) => {
  const vt = visitorToken(req);
  if (!vt) return res.status(400).json({ error: 'Нет идентификатора темы' });
  const thread = await db.prepare('SELECT * FROM support_threads WHERE visitor_token = ?').get(vt);
  if (!thread) return res.status(404).json({ error: 'Тема не найдена' });
  // привязка: клиент вошёл в аккаунт после создания темы — сообщение связывает её,
  // иначе офлайн-письма с ответами поддержки ему не уйдут никогда
  if (!thread.site_user_id) {
    const su = await optionalSiteUser(req);
    if (su) {
      await db.prepare('UPDATE support_threads SET site_user_id = ? WHERE id = ?').run(su.id, thread.id);
      thread.site_user_id = su.id;
    }
  }
  if (thread.status !== 'open') return res.status(400).json({ error: 'Тема закрыта — создайте новое обращение' });
  const key = 'vt|' + thread.id;
  if (startLimit.over(key)) return res.status(429).json({ error: 'Слишком много сообщений — попробуйте позже' });
  startLimit.hit(key);
  const text = String((req.body || {}).text || '').trim();
  if (text.length < 1) return res.status(400).json({ error: 'Пустое сообщение' });
  await db.prepare('INSERT INTO support_messages (thread_id, author, text) VALUES (?,?,?)')
    .run(thread.id, 'visitor', text);
  const history = await threadMessages(thread.id);
  const reply = await autoReply(text, history);
  await db.prepare('INSERT INTO support_messages (thread_id, author, text) VALUES (?,?,?)')
    .run(thread.id, 'auto', reply);
  await db.prepare('UPDATE support_threads SET updated_at = ? WHERE id = ?')
    .run(new Date().toISOString().replace('T', ' ').slice(0, 19), thread.id);
  res.json({ messages: await threadMessages(thread.id) });
}));

/* ================= настройки чата (админ) ================= */

router.get('/settings', ah(requireAuthPerm('support', 'view')), ah(async (req, res) => {
  const st = await getSupportSettings();
  res.json({
    greeting: st.greeting, hours: st.hours, rules: st.rules,
    llm_enabled: st.llm_enabled, llm_base_url: st.llm_base_url,
    llm_model: st.llm_model, llm_key_set: Boolean(st.llm_api_key),
  });
}));

router.put('/settings', ah(requireAuthPerm('support', 'reply')), ah(async (req, res) => {
  const b = req.body || {};
  await setSetting('support_greeting', String(b.greeting || '').slice(0, 2000) || DEFAULT_GREETING);
  await setSetting('support_hours', String(b.hours || '').slice(0, 300) || DEFAULT_HOURS);
  const rules = Array.isArray(b.rules) ? b.rules.slice(0, 50) : [];
  const clean = [];
  for (const r of rules) {
    const match = String(r && r.match || '').slice(0, 200);
    const reply = String(r && r.reply || '').slice(0, 2000);
    if (match && reply) clean.push({ match, reply });
  }
  await setSetting('support_rules', JSON.stringify(clean));
  await setSetting('llm_enabled', b.llm_enabled ? '1' : '0');
  if (b.llm_base_url !== undefined) await setSetting('llm_base_url', String(b.llm_base_url || '').slice(0, 300));
  if (b.llm_model !== undefined) await setSetting('llm_model', String(b.llm_model || '').slice(0, 100));
  if (b.llm_api_key !== undefined && String(b.llm_api_key || '') !== '') {
    await setSetting('llm_api_key', String(b.llm_api_key).slice(0, 300));
  }
  await audit(req.user.id, 'support.settings', 'settings', 'support', `rules=${clean.length} llm=${b.llm_enabled ? 1 : 0}`);
  const st = await getSupportSettings();
  res.json({
    greeting: st.greeting, hours: st.hours, rules: st.rules,
    llm_enabled: st.llm_enabled, llm_base_url: st.llm_base_url,
    llm_model: st.llm_model, llm_key_set: Boolean(st.llm_api_key),
  });
}));

/* ================= сотрудническая часть ================= */

router.get('/threads', ah(requireAuthPerm('support', 'view')), ah(async (req, res) => {
  const status = String(req.query.status || 'open');
  const where = status === 'all' ? '' : status === 'closed' ? " AND t.status = 'closed'" : " AND t.status = 'open'";
  const rows = await db.prepare(`
    SELECT t.*,
      (SELECT text FROM support_messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_text,
      (SELECT COUNT(*) FROM support_messages m WHERE m.thread_id = t.id) AS messages_count,
      (SELECT COUNT(*) FROM support_messages m WHERE m.thread_id = t.id AND m.author = 'visitor'
        AND m.id > COALESCE((SELECT MAX(id) FROM support_messages s2
          WHERE s2.thread_id = t.id AND s2.author = 'staff'), 0)) AS visitor_unread,
      su.name AS user_name, su.email AS user_email
    FROM support_threads t
    LEFT JOIN site_users su ON su.id = t.site_user_id
    WHERE 1=1${where}
    ORDER BY t.updated_at DESC, t.id DESC LIMIT 200`).all();
  res.json({ threads: rows });
}));

router.get('/threads/:id', ah(requireAuthPerm('support', 'view')), ah(async (req, res) => {
  const thread = await db.prepare(`
    SELECT t.*, su.name AS user_name, su.email AS user_email, su.last_seen_at,
      su.email_notify
    FROM support_threads t LEFT JOIN site_users su ON su.id = t.site_user_id
    WHERE t.id = ?`).get(req.params.id);
  if (!thread) return res.status(404).json({ error: 'Тема не найдена' });
  res.json({ thread, messages: await threadMessages(thread.id) });
}));

/**
 * Ответ оператора. Правило офлайн-письма: только привязанному (зарегистрированному)
 * клиенту, не заходившему более 5 минут; гостям письма не отправляются.
 */
router.post('/threads/:id/messages', ah(requireAuthPerm('support', 'reply')), ah(async (req, res) => {
  const thread = await db.prepare('SELECT * FROM support_threads WHERE id = ?').get(req.params.id);
  if (!thread) return res.status(404).json({ error: 'Тема не найдена' });
  const text = String((req.body || {}).text || '').trim();
  if (text.length < 1) return res.status(400).json({ error: 'Пустое сообщение' });
  await db.prepare('INSERT INTO support_messages (thread_id, author, user_id, text) VALUES (?,?,?,?)')
    .run(thread.id, 'staff', req.user.id, text);
  await db.prepare('UPDATE support_threads SET updated_at = ? WHERE id = ?')
    .run(new Date().toISOString().replace('T', ' ').slice(0, 19), thread.id);

  let emailed = false;
  if (thread.site_user_id) {
    const su = await db.prepare('SELECT * FROM site_users WHERE id = ?').get(thread.site_user_id);
    const online = su && su.last_seen_at && (Date.now() - su.last_seen_at < OFFLINE_MS);
    if (su && su.email && Number(su.email_notify ?? 1) !== 0 && !online) {
      // клиент зарегистрирован, не «онлайн» → ответ дублируем письмом с support@
      const url = `${req.protocol}://${req.headers.host}/?thread=${thread.id}`;
      const subject = 'Ответ техподдержки JetLab — обращение №' + thread.id;
      const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto">
  <h3>Здравствуйте${su.name ? ', ' + escHtml(su.name) : ''}!</h3>
  <p>Оператор техподдержки ответил на ваше обращение №${thread.id}:</p>
  <blockquote style="background:#f5f5f5;padding:10px 14px;border-left:3px solid #2f6bff;margin:12px 0">${escHtml(text)}</blockquote>
  <p style="color:#666;font-size:13px">Ответы в чате: <a href="${url}">${url}</a></p>
</div>`;
      const mailText = `Оператор техподдержки ответил:\n\n${text}\n\n${url}`;
      let from = 'support@ijetlab.ru';
      let sent = await sendMail({ from, to: su.email, subject, html, text: mailText });
      // хостинг может не пускать From, отличный от SMTP-ящика → повтор с адресом по умолчанию
      if (!sent.ok && sent.reason === 'send_failed'
        && /auth|535|550|553|sender|mailbox|from/i.test(sent.error || '')) {
        from = '';
        sent = await sendMail({ to: su.email, subject, html, text: mailText });
      }
      if (!from) {
        try { from = (await getSmtpPublic()).from || 'no-reply@ijetlab.ru'; } catch { from = 'no-reply@ijetlab.ru'; }
      }
      await db.prepare(`
        INSERT INTO mail_log (user_id, from_addr, to_addr, subject, body, status, error)
        VALUES (?,?,?,?,?,?,?)`).run(
        req.user.id, from, su.email, subject, text,
        sent.ok ? 'sent' : 'failed', sent.ok ? '' : (sent.error || sent.reason || ''),
      );
      emailed = sent.ok;
    }
  }
  await audit(req.user.id, 'support.reply', 'support_thread', thread.id, `emailed=${emailed ? 1 : 0}`);
  res.json({ ok: true, emailed, messages: await threadMessages(thread.id) });
}));

router.post('/threads/:id/close', ah(requireAuthPerm('support', 'reply')), ah(async (req, res) => {
  const r = await db.prepare("UPDATE support_threads SET status = 'closed', updated_at = ? WHERE id = ?")
    .run(new Date().toISOString().replace('T', ' ').slice(0, 19), req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Тема не найдена' });
  await audit(req.user.id, 'support.close', 'support_thread', req.params.id, '');
  res.json({ ok: true });
}));

router.post('/threads/:id/reopen', ah(requireAuthPerm('support', 'reply')), ah(async (req, res) => {
  const r = await db.prepare("UPDATE support_threads SET status = 'open', updated_at = ? WHERE id = ?")
    .run(new Date().toISOString().replace('T', ' ').slice(0, 19), req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'Тема не найдена' });
  res.json({ ok: true });
}));

function escHtml(v) {
  return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** requireAuth + requirePerm одной строкой (роутер монтируется без общего auth). */
function requireAuthPerm(module, action) {
  return async (req, res, next) => {
    try {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!token) return res.status(401).json({ error: 'Требуется вход' });
      const row = await db.prepare(`
        SELECT s.token, s.expires_at, u.* FROM sessions s
        JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
      if (!row || row.expires_at < Date.now() || !row.active) {
        if (row) await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
        return res.status(401).json({ error: 'Сессия истекла — войдите заново' });
      }
      req.user = row;
      req.token = token;
      return requirePerm(module, action)(req, res, next);
    } catch (e) { next(e); }
  };
}

module.exports = { router, autoReply, getSupportSettings };
