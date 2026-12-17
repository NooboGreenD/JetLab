/**
 * JetLab — отправка писем (SMTP) и токены восстановления пароля.
 *
 * SMTP-настройки хранятся в таблице settings (ключи smtp_*), заполняются
 * администратором в разделе «Сотрудники → Восстановление пароля по почте».
 * Пока SMTP не настроен, sendMail() возвращает { ok:false, reason:'not_configured' }
 * — вызывающий код показывает ручной фолбэк (админ копирует ссылку сброса).
 */
const crypto = require('crypto');
const { db, getSetting, setSetting } = require('./db');

const SMTP_KEYS = ['smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_pass', 'smtp_from'];

/** Настройки SMTP; configured=true, когда достаточно данных для отправки. */
async function getSmtpConfig() {
  const cfg = {};
  for (const k of SMTP_KEYS) cfg[k] = (await getSetting(k)) || '';
  cfg.port = Number(cfg.smtp_port) || 587;
  cfg.secure = cfg.smtp_secure === '1' || cfg.smtp_secure === 'true';
  cfg.configured = Boolean(cfg.smtp_host && cfg.smtp_from);
  return cfg;
}

/** Сохранение настроек SMTP (pass пустой/undefined → прежний пароль). */
async function saveSmtpConfig(b) {
  const put = async (k, v) => setSetting(k, v == null ? '' : String(v));
  await put('smtp_host', String(b.host || '').trim());
  await put('smtp_port', String(Number(b.port) || 587));
  await put('smtp_secure', b.secure ? '1' : '0');
  await put('smtp_user', String(b.user || '').trim());
  if (b.pass !== undefined && b.pass !== null && String(b.pass) !== '') await put('smtp_pass', String(b.pass));
  await put('smtp_from', String(b.from || '').trim());
  return getSmtpConfig();
}

/** Публичный вид настроек (без пароля — только признак pass_set). */
async function getSmtpPublic() {
  const cfg = await getSmtpConfig();
  return {
    host: cfg.smtp_host, port: cfg.port, secure: cfg.secure,
    user: cfg.smtp_user, from: cfg.smtp_from,
    pass_set: Boolean(cfg.smtp_pass), configured: cfg.configured,
  };
}

/** Отправка письма. { ok:true } | { ok:false, reason:'not_configured'|'send_failed', error? }. */
async function sendMail({ to, subject, html, text, from }) {
  const cfg = await getSmtpConfig();
  if (!cfg.configured) return { ok: false, reason: 'not_configured' };
  let nodemailer;
  try { nodemailer = require('nodemailer'); } catch { return { ok: false, reason: 'not_configured' }; }
  const transport = nodemailer.createTransport({
    host: cfg.smtp_host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.smtp_user ? { user: cfg.smtp_user, pass: cfg.smtp_pass } : undefined,
    connectionTimeout: 8000,
    greetingTimeout: 5000,
    socketTimeout: 12000,
  });
  try {
    await transport.sendMail({ from: from || cfg.smtp_from, to, subject, html, text });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'send_failed', error: e.message || String(e) };
  }
}

/** Абсолютная ссылка сброса: https://хост/admin/?reset=<token>. */
function resetUrl(req, token) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = req.headers.host || 'localhost';
  return `${proto}://${host}/admin/?reset=${encodeURIComponent(token)}`;
}

/** Новый токен: сырой — в письмо, sha256 — в БД (утечка БД не раскрывает ссылки). */
function makeResetToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  return { token, hash };
}

/** Создать запись токена сброса (24 часа). */
async function createResetRecord(userId, hash) {
  await db.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL').run(userId);
  await db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?,?,?)')
    .run(hash, userId, Date.now() + 24 * 60 * 60 * 1000);
}

/** Найти живую запись токена по сырому значению. */
async function findResetRecord(token) {
  const hash = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  const row = await db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(hash);
  if (!row || row.used_at || row.expires_at < Date.now()) return null;
  return row;
}

/** Пометить токен использованным. */
async function markResetUsed(hash) {
  await db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?').run(Date.now(), hash);
}

const RESET_SUBJECT = 'Восстановление пароля — JetLab';

function resetEmailHtml(url) {
  return `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;color:#111">
  <h2 style="margin:0 0 12px">Восстановление пароля</h2>
  <p>Вы получили это письмо, потому что запросили восстановление пароля в JetLab.</p>
  <p style="text-align:center;margin:24px 0">
    <a href="${url}" style="background:#2f6bff;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">Установить новый пароль</a>
  </p>
  <p style="color:#666;font-size:13px">Ссылка действует 24 часа. Если вы не запрашивали восстановление — просто проигнорируйте письмо.</p>
  <p style="color:#666;font-size:13px;margin-top:16px">Ссылка: <a href="${url}">${url}</a></p>
</div>`;
}

module.exports = {
  getSmtpConfig, saveSmtpConfig, getSmtpPublic, sendMail,
  resetUrl, makeResetToken, createResetRecord, findResetRecord, markResetUsed,
  RESET_SUBJECT, resetEmailHtml,
};
