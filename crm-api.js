/**
 * JetLab — CRM API: клиенты, сделки (воронка), активности/задачи,
 * статистика, сотрудники, аудит. Экспорт CSV.
 */
const express = require('express');
const { db, STAGES, ACTIVITY_KINDS, makePassword, normalizePhone, audit,
  getRoles, getRole, invalidateRoles } = require('./db');
const { requirePerm, PERM_MATRIX, parsePerms } = require('./permissions');
const { sendMail, resetUrl, makeResetToken, createResetRecord, RESET_SUBJECT, resetEmailHtml } = require('./mailer');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** Валидация почты при привязке к сотруднику: '' разрешён (почта необязательна). */
function normalizeEmail(v) {
  const email = String(v || '').trim().toLowerCase();
  if (email && !EMAIL_RE.test(email)) return { error: 'Некорректный адрес почты' };
  return { email };
}

/** Обёртка async-хендлера: ошибка → next(err) (Express4 не ловит промисы). */
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const router = express.Router();

/* ===== вспомогательное ===== */
const today = () => new Date().toISOString().slice(0, 10);
const monthAgo = () => new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
const staleCutoff = () => new Date(Date.now() - 5 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
const nowIso = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

function isAdmin(req) { return req.user.role === 'admin'; }

// Массовое обогащение списка клиентов:3 запроса вместо 2–3 запросов НА КАЖДУЮ
// строку (раньше список из200 клиентов делал ~400 запросов — на MySQL это
// заметная задержка).
async function clientsWithMeta(rows) {
  if (!rows.length) return [];
  const dealStats = new Map();
  const statRows = await db.prepare(`SELECT client_id, COUNT(*) c, SUM(CASE WHEN stage NOT IN ('done','declined') THEN 1 ELSE 0 END) open FROM deals GROUP BY client_id`).all();
  for (const d of statRows) dealStats.set(d.client_id, { c: d.c, open: d.open || 0 });
  const lastAct = new Map();
  for (const a of await db.prepare('SELECT client_id, MAX(created_at) la FROM activities GROUP BY client_id').all()) {
    lastAct.set(a.client_id, a.la);
  }
  return rows.map((row) => {
    const st = dealStats.get(row.id) || { c: 0, open: 0 };
    return { ...row, deals_total: st.c, deals_open: st.open, last_activity: lastAct.get(row.id) || null };
  });
}

async function dealWithNames(row) {
  const client = await db.prepare('SELECT id, name, phone FROM clients WHERE id = ?').get(row.client_id);
  const owner = await db.prepare('SELECT id, full_name, username FROM users WHERE id = ?').get(row.owner_id);
  return { ...row, client_name: client ? client.name : '—', client_phone: client ? client.phone : '', owner_name: owner ? (owner.full_name || owner.username) : null };
}

// Массовое обогащение списка сделок:2 запроса вместо2 на строку.
async function dealsWithNames(rows) {
  if (!rows.length) return [];
  const clientIds = [...new Set(rows.map((r) => r.client_id).filter((v) => v != null))];
  const ownerIds = [...new Set(rows.map((r) => r.owner_id).filter((v) => v != null))];
  const clients = new Map();
  if (clientIds.length) {
    const ph = clientIds.map(() => '?').join(',');
    for (const c of await db.prepare(`SELECT id, name, phone FROM clients WHERE id IN (${ph})`).all(...clientIds)) clients.set(c.id, c);
  }
  const owners = new Map();
  if (ownerIds.length) {
    const ph = ownerIds.map(() => '?').join(',');
    for (const u of await db.prepare(`SELECT id, full_name, username FROM users WHERE id IN (${ph})`).all(...ownerIds)) owners.set(u.id, u);
  }
  return rows.map((row) => {
    const client = clients.get(row.client_id);
    const owner = owners.get(row.owner_id);
    return { ...row, client_name: client ? client.name : '—', client_phone: client ? client.phone : '', owner_name: owner ? (owner.full_name || owner.username) : null };
  });
}

/* ================= клиенты ================= */
router.get('/clients', requirePerm('crm', 'view'), ah(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const owner = req.query.owner;
  const limit = Math.min(Number(req.query.limit) || 200, 500);
  let sql = 'SELECT * FROM clients';
  const args = [];
  const where = [];
  if (q) {
    where.push('(name LIKE ? OR phone LIKE ? OR email LIKE ? OR tags LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like, like);
  }
  if (owner === 'none') where.push('owner_id IS NULL');
  else if (owner) { where.push('owner_id = ?'); args.push(Number(owner)); }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY updated_at DESC LIMIT ?';
  args.push(limit);
  res.json(await clientsWithMeta(await db.prepare(sql).all(...args)));
}));

router.post('/clients', requirePerm('crm', 'create'), ah(async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (name.length < 2) return res.status(400).json({ error: 'Укажите имя клиента' });
  const r = await db.prepare(`INSERT INTO clients (name, type, phone, email, tags, source, comment, owner_id)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    name,
    b.type === 'company' ? 'company' : 'individual',
    String(b.phone || '').trim(),
    String(b.email || '').trim(),
    String(b.tags || '').trim(),
    String(b.source || '').trim(),
    String(b.comment || '').trim(),
    b.owner_id ? Number(b.owner_id) : (isAdmin(req) ? req.user.id : req.user.id)
  );
  await audit(req.user.id, 'client.create', 'client', r.lastInsertRowid, name);
  const row = await db.prepare('SELECT * FROM clients WHERE id = ?').get(r.lastInsertRowid);
  res.json(row);
}));

/* ================= экспорт CSV (до /clients/:id!) ================= */
router.get('/clients/export.csv', requirePerm('crm', 'export'), ah(async (req, res) => {
  const rows = await db.prepare(`
    SELECT c.*, u.full_name AS owner_name,
      (SELECT COUNT(*) FROM deals d WHERE d.client_id = c.id) AS deals_total
    FROM clients c LEFT JOIN users u ON u.id = c.owner_id
    ORDER BY c.id`).all();
  const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const head = ['ID', 'Имя', 'Тип', 'Телефон', 'E-mail', 'Теги', 'Источник', 'Ответственный', 'Сделок', 'Создан', 'Комментарий'];
  const lines = [head.map(esc).join(';')];
  for (const r of rows) {
    lines.push([r.id, r.name, r.type === 'company' ? 'Юрлицо' : 'Физлицо', r.phone, r.email, r.tags, r.source,
      r.owner_name || '', r.deals_total, r.created_at, r.comment].map(esc).join(';'));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="jetlab-clients.csv"');
  res.send('\ufeff' + lines.join('\r\n'));
}));

router.get('/clients/:id', requirePerm('crm', 'view'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Клиент не найден' });
  const deals = await dealsWithNames(await db.prepare('SELECT * FROM deals WHERE client_id = ? ORDER BY updated_at DESC').all(row.id));
  const activities = await db.prepare(`
    SELECT a.*, u.full_name AS author_name FROM activities a
    LEFT JOIN users u ON u.id = a.author_id
    WHERE a.client_id = ? ORDER BY a.created_at DESC, a.id DESC`).all(row.id);
  const owner = row.owner_id ? await db.prepare('SELECT id, full_name, username FROM users WHERE id = ?').get(row.owner_id) : null;
  res.json({ ...row, owner_name: owner ? (owner.full_name || owner.username) : null, deals, activities });
}));

router.patch('/clients/:id', requirePerm('crm', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Клиент не найден' });
  const b = req.body || {};
  const f = {
    name: b.name !== undefined ? String(b.name).trim() : row.name,
    type: b.type !== undefined ? (b.type === 'company' ? 'company' : 'individual') : row.type,
    phone: b.phone !== undefined ? String(b.phone).trim() : row.phone,
    email: b.email !== undefined ? String(b.email).trim() : row.email,
    tags: b.tags !== undefined ? String(b.tags).trim() : row.tags,
    source: b.source !== undefined ? String(b.source).trim() : row.source,
    comment: b.comment !== undefined ? String(b.comment) : row.comment,
    owner_id: b.owner_id !== undefined ? (b.owner_id ? Number(b.owner_id) : null) : row.owner_id,
  };
  if (f.name.length < 2) return res.status(400).json({ error: 'Имя не может быть пустым' });
  await db.prepare(`UPDATE clients SET name=?, type=?, phone=?, email=?, tags=?, source=?, comment=?, owner_id=?, updated_at=? WHERE id=?`).run(f.name, f.type, f.phone, f.email, f.tags, f.source, f.comment, f.owner_id, nowIso(), row.id);
  await audit(req.user.id, 'client.update', 'client', row.id, f.name);
  res.json(await db.prepare('SELECT * FROM clients WHERE id = ?').get(row.id));
}));

router.delete('/clients/:id', requirePerm('crm', 'delete'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Клиент не найден' });
  await db.prepare('DELETE FROM clients WHERE id = ?').run(row.id);
  await audit(req.user.id, 'client.delete', 'client', row.id, row.name);
  res.json({ ok: true });
}));

/* ================= сделки ================= */
router.get('/deals', requirePerm('crm', 'view'), ah(async (req, res) => {
  const { stage, owner, q } = req.query;
  let sql = 'SELECT * FROM deals';
  const args = [];
  const where = [];
  if (stage) { where.push('stage = ?'); args.push(String(stage)); }
  if (owner) { where.push('owner_id = ?'); args.push(Number(owner)); }
  if (q) { where.push('(title LIKE ? OR service LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY position ASC, id ASC';
  res.json(await dealsWithNames(await db.prepare(sql).all(...args)));
}));

router.post('/deals', requirePerm('crm', 'create'), ah(async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim();
  const clientId = Number(b.client_id);
  if (title.length < 2) return res.status(400).json({ error: 'Укажите название сделки' });
  if (!await db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId)) {
    return res.status(400).json({ error: 'Выберите клиента' });
  }
  const stage = STAGES.find((s) => s.id === b.stage) ? b.stage : 'new';
  const pos = (await db.prepare('SELECT COALESCE(MAX(position), -1) p FROM deals WHERE stage = ?').get(stage)).p + 1;
  const r = await db.prepare(`INSERT INTO deals (client_id, title, service, amount, stage, priority, owner_id, position)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    clientId, title, String(b.service || '').trim(),
    Math.max(0, Math.round(Number(b.amount) || 0)),
    stage,
    ['low', 'normal', 'high'].includes(b.priority) ? b.priority : 'normal',
    b.owner_id ? Number(b.owner_id) : req.user.id,
    pos
  );
  const id = r.lastInsertRowid;
  await db.prepare('INSERT INTO deal_events (deal_id, from_stage, to_stage, user_id) VALUES (?,?,?,?)').run(id, null, stage, req.user.id);
  await audit(req.user.id, 'deal.create', 'deal', id, title);
  res.json(await dealWithNames(await db.prepare('SELECT * FROM deals WHERE id = ?').get(id)));
}));

router.patch('/deals/:id', requirePerm('crm', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM deals WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Сделка не найдена' });
  const b = req.body || {};
  const stage = b.stage !== undefined ? (STAGES.find((s) => s.id === b.stage) ? b.stage : row.stage) : row.stage;
  const stageChanged = stage !== row.stage;

  const f = {
    title: b.title !== undefined ? String(b.title).trim() : row.title,
    service: b.service !== undefined ? String(b.service).trim() : row.service,
    amount: b.amount !== undefined ? Math.max(0, Math.round(Number(b.amount) || 0)) : row.amount,
    priority: b.priority !== undefined && ['low', 'normal', 'high'].includes(b.priority) ? b.priority : row.priority,
    owner_id: b.owner_id !== undefined ? (b.owner_id ? Number(b.owner_id) : null) : row.owner_id,
    client_id: b.client_id !== undefined ? Number(b.client_id) : row.client_id,
    stage,
  };
  if (f.title.length < 2) return res.status(400).json({ error: 'Название не может быть пустым' });

  let position = row.position;
  let closedAt = row.closed_at;
  if (stageChanged) {
    position = (await db.prepare('SELECT COALESCE(MAX(position), -1) p FROM deals WHERE stage = ? AND id != ?').get(stage, row.id)).p + 1;
    if (stage === 'done' || stage === 'declined') closedAt = nowIso();
    else closedAt = null;
    await db.prepare('INSERT INTO deal_events (deal_id, from_stage, to_stage, user_id) VALUES (?,?,?,?)').run(row.id, row.stage, stage, req.user.id);
  }
  if (b.position !== undefined && !stageChanged) position = Number(b.position) || 0;

  await db.prepare(`UPDATE deals SET title=?, service=?, amount=?, stage=?, priority=?, owner_id=?, client_id=?, position=?, updated_at=?, closed_at=? WHERE id=?`).run(f.title, f.service, f.amount, f.stage, f.priority, f.owner_id, f.client_id, position, nowIso(), closedAt, row.id);
  if (stageChanged) await audit(req.user.id, 'deal.stage', 'deal', row.id, `${row.stage} → ${stage}`);
  res.json(await dealWithNames(await db.prepare('SELECT * FROM deals WHERE id = ?').get(row.id)));
}));

router.delete('/deals/:id', requirePerm('crm', 'delete'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM deals WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Сделка не найдена' });
  await db.prepare('DELETE FROM deals WHERE id = ?').run(row.id);
  await audit(req.user.id, 'deal.delete', 'deal', row.id, row.title);
  res.json({ ok: true });
}));

router.get('/deals/:id/history', requirePerm('crm', 'view'), ah(async (req, res) => {
  const events = await db.prepare(`
    SELECT e.*, u.full_name AS user_name FROM deal_events e
    LEFT JOIN users u ON u.id = e.user_id
    WHERE e.deal_id = ? ORDER BY e.created_at DESC, e.id DESC`).all(req.params.id);
  res.json(events);
}));

/* ================= активности и задачи ================= */
router.get('/activities', requirePerm('tasks', 'view'), ah(async (req, res) => {
  const { scope, filter, client_id } = req.query;
  let sql = `
    SELECT a.*, c.name AS client_name, d.title AS deal_title, u.full_name AS author_name
    FROM activities a
    JOIN clients c ON c.id = a.client_id
    LEFT JOIN deals d ON d.id = a.deal_id
    LEFT JOIN users u ON u.id = a.author_id
    WHERE 1=1`;
  const args = [];
  if (scope === 'mine') { sql += ' AND a.author_id = ?'; args.push(req.user.id); }
  if (client_id) { sql += ' AND a.client_id = ?'; args.push(Number(client_id)); }
  if (filter === 'open') sql += ' AND a.done = 0';
  else if (filter === 'done') sql += ' AND a.done = 1';
  else if (filter === 'today') { sql += ' AND a.done = 0 AND a.due_date = ?'; args.push(today()); }
  else if (filter === 'overdue') { sql += ' AND a.done = 0 AND a.due_date IS NOT NULL AND a.due_date < ?'; args.push(today()); }
  else if (filter === 'tasks') { sql += " AND a.kind = 'task'"; }
  sql += ' ORDER BY a.done ASC, a.due_date IS NULL, a.due_date ASC, a.created_at DESC LIMIT 300';
  res.json(await db.prepare(sql).all(...args));
}));

router.post('/activities', requirePerm('tasks', 'create'), ah(async (req, res) => {
  const b = req.body || {};
  const text = String(b.text || '').trim();
  const clientId = Number(b.client_id);
  if (text.length < 2) return res.status(400).json({ error: 'Опишите активность' });
  if (!await db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId)) {
    return res.status(400).json({ error: 'Клиент не найден' });
  }
  const kind = ACTIVITY_KINDS.includes(b.kind) ? b.kind : 'note';
  const due = kind === 'task' && b.due_date ? String(b.due_date).slice(0, 10) : null;
  const r = await db.prepare(`INSERT INTO activities (client_id, deal_id, kind, text, due_date, done, author_id)
    VALUES (?,?,?,?,?,0,?)`).run(
    clientId,
    b.deal_id && await db.prepare('SELECT id FROM deals WHERE id = ?').get(b.deal_id) ? Number(b.deal_id) : null,
    kind, text, due, req.user.id
  );
  await audit(req.user.id, 'activity.create', 'activity', r.lastInsertRowid, kind);
  res.json(await db.prepare('SELECT * FROM activities WHERE id = ?').get(r.lastInsertRowid));
}));

router.patch('/activities/:id', requirePerm('tasks', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM activities WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Активность не найдена' });
  // Правила как на удаление: свой автор или администратор (админ редактирует все).
  if (!isAdmin(req) && row.author_id !== req.user.id) {
    return res.status(403).json({ error: 'Редактирование чужих записей — только для администратора' });
  }
  const b = req.body || {};
  let done = row.done;
  if (typeof b.done === 'boolean') done = b.done ? 1 : 0;
  const text = b.text !== undefined ? String(b.text).trim() : row.text;
  const due = b.due_date !== undefined ? (b.due_date ? String(b.due_date).slice(0, 10) : null) : row.due_date;
  await db.prepare('UPDATE activities SET done = ?, text = ?, due_date = ?, done_at = ? WHERE id = ?').run(done, text, row.kind === 'task' ? due : row.due_date, done ? nowIso() : null, row.id);
  res.json(await db.prepare('SELECT * FROM activities WHERE id = ?').get(row.id));
}));

router.delete('/activities/:id', ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM activities WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Активность не найдена' });
  if (!isAdmin(req) && row.author_id !== req.user.id) {
    return res.status(403).json({ error: 'Можно удалять только свои записи' });
  }
  await db.prepare('DELETE FROM activities WHERE id = ?').run(row.id);
  res.json({ ok: true });
}));

/* ================= статистика / дашборд ================= */
router.get('/stats', requirePerm('dashboard', 'view'), ah(async (req, res) => {
  const t = today();
  // Волна1: сводные счётчики параллельно (один round-trip вместо шести).
  const [leads, clientsCnt, openDeals, doneMonth, tToday, tOverdue] = await Promise.all([
    db.prepare("SELECT COUNT(*) c FROM requests WHERE date(created_at) = ?").get(t),
    db.prepare('SELECT COUNT(*) c FROM clients').get(),
    db.prepare("SELECT COUNT(*) c, COALESCE(SUM(amount),0) s FROM deals WHERE stage NOT IN ('done','declined')").get(),
    db.prepare("SELECT COUNT(*) c, COALESCE(SUM(amount),0) s FROM deals WHERE stage='done' AND date(closed_at) >= ?").get(monthAgo()),
    db.prepare("SELECT COUNT(*) c FROM activities WHERE kind='task' AND done=0 AND due_date = ?").get(t),
    db.prepare("SELECT COUNT(*) c FROM activities WHERE kind='task' AND done=0 AND due_date IS NOT NULL AND due_date < ?").get(t),
  ]);
  const leadsToday = leads.c;
  const clientsTotal = clientsCnt.c;
  const tasksToday = tToday.c;
  const tasksOverdue = tOverdue.c;
  // Волна2: воронка, списки и владельцы параллельно.
  const [funnel, staleRows, recentRows, recentRequests, owners] = await Promise.all([
    Promise.all(STAGES.map(async (s) => {
      const r = await db.prepare('SELECT COUNT(*) c, COALESCE(SUM(amount),0) s FROM deals WHERE stage = ?').get(s.id);
      return { ...s, count: r.c, sum: r.s };
    })),
    // «залипшие» сделки: нет обновлений 5+ дней, не закрыты
    db.prepare(`
      SELECT d.*, c.name AS client_name FROM deals d JOIN clients c ON c.id = d.client_id
      WHERE d.stage NOT IN ('done','declined') AND d.updated_at < ?
      ORDER BY d.updated_at ASC LIMIT 10`).all(staleCutoff()),
    db.prepare(`
      SELECT d.*, c.name AS client_name FROM deals d JOIN clients c ON c.id = d.client_id
      ORDER BY d.updated_at DESC LIMIT 8`).all(),
    db.prepare('SELECT * FROM requests ORDER BY created_at DESC LIMIT 5').all(),
    db.prepare(`
      SELECT u.id, u.full_name, u.username,
        (SELECT COUNT(*) FROM deals d WHERE d.owner_id = u.id AND d.stage NOT IN ('done','declined')) AS open_deals
      FROM users u WHERE u.active = 1 ORDER BY u.username`).all(),
  ]);
  const stale = await dealsWithNames(staleRows);
  const recentDeals = await dealsWithNames(recentRows);
  res.json({
    leads_today: leadsToday,
    clients_total: clientsTotal,
    deals_open: openDeals.c,
    deals_open_sum: openDeals.s,
    done_count_30d: doneMonth.c,
    done_sum_30d: doneMonth.s,
    tasks_today: tasksToday,
    tasks_overdue: tasksOverdue,
    funnel, stale, recent_deals: recentDeals, recent_requests: recentRequests, owners,
  });
}));

/* ================= сотрудники (admin) ================= */
router.get('/users', requirePerm('staff', 'view'), ah(async (req, res) => {
  const rows = await db.prepare(`
    SELECT u.id, u.username, u.full_name, u.email, u.role, u.active, u.created_at,
      (SELECT COUNT(*) FROM clients c WHERE c.owner_id = u.id) AS clients_count,
      (SELECT COUNT(*) FROM deals d WHERE d.owner_id = u.id AND d.stage NOT IN ('done','declined')) AS open_deals
    FROM users u ORDER BY u.role, u.username`).all();
  res.json(rows);
}));

router.post('/users', requirePerm('staff', 'manage'), ah(async (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!/^[a-z0-9_.-]{3,30}$/.test(username)) return res.status(400).json({ error: 'Логин: 3–30 символов, латиница' });
  if (password.length < 6) return res.status(400).json({ error: 'Пароль — минимум 6 символов' });
  if (!await getRole(b.role)) return res.status(400).json({ error: 'Неизвестная роль' });
  if (await db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
    return res.status(400).json({ error: 'Такой логин уже существует' });
  }
  const em = normalizeEmail(b.email);
  if (em.error) return res.status(400).json({ error: em.error });
  if (em.email && await db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(em.email)) {
    return res.status(400).json({ error: 'Эта почта уже привязана к другой учётной записи' });
  }
  const { salt, hash } = makePassword(password);
  const r = await db.prepare('INSERT INTO users (username, password_hash, salt, role, full_name, email) VALUES (?,?,?,?,?,?)').run(username, hash, salt, b.role, String(b.full_name || '').trim(), em.email || '');
  await audit(req.user.id, 'user.create', 'user', r.lastInsertRowid, `${username} (${b.role})`);
  res.json(await db.prepare('SELECT id, username, full_name, email, role, active, created_at FROM users WHERE id = ?').get(r.lastInsertRowid));
}));

router.patch('/users/:id', requirePerm('staff', 'manage'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Сотрудник не найден' });
  const b = req.body || {};
  if (row.id === req.user.id && (b.active === false || (b.role && b.role !== 'admin'))) {
    return res.status(400).json({ error: 'Нельзя отключить или понизить самого себя' });
  }
  if (b.role !== undefined && !await getRole(b.role)) return res.status(400).json({ error: 'Неизвестная роль' });
  const role = b.role !== undefined ? b.role : row.role;
  const active = b.active !== undefined ? (b.active ? 1 : 0) : row.active;
  const fullName = b.full_name !== undefined ? String(b.full_name).trim() : row.full_name;
  let email = row.email || '';
  if (b.email !== undefined) {
    const em = normalizeEmail(b.email);
    if (em.error) return res.status(400).json({ error: em.error });
    email = em.email || '';
    if (email) {
      const dup = await db.prepare('SELECT id FROM users WHERE LOWER(email) = ? AND id != ?').get(email, row.id);
      if (dup) return res.status(400).json({ error: 'Эта почта уже привязана к другой учётной записи' });
    }
  }
  await db.prepare('UPDATE users SET role = ?, active = ?, full_name = ?, email = ? WHERE id = ?').run(role, active, fullName, email, row.id);
  if (active === 0) await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
  if (b.password) {
    const pwd = String(b.password);
    if (pwd.length < 6) return res.status(400).json({ error: 'Пароль — минимум 6 символов' });
    const { salt, hash } = makePassword(pwd);
    await db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, row.id);
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
    await audit(req.user.id, 'user.password_reset', 'user', row.id, row.username);
  }
  await audit(req.user.id, 'user.update', 'user', row.id, `${row.username}: role=${role}, active=${active}`);
  res.json(await db.prepare('SELECT id, username, full_name, email, role, active, created_at FROM users WHERE id = ?').get(row.id));
}));

/* Письмо со ссылкой сброса пароля. SMTP настроен → письмо;
   нет/ошибка → { sent:false, reset_url } — админ копирует ссылку вручную. */
router.post('/users/:id/send-reset', requirePerm('staff', 'manage'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Сотрудник не найден' });
  if (!row.active) return res.status(400).json({ error: 'Сотрудник отключён — письмо не отправить' });
  if (!row.email) return res.status(400).json({ error: 'У сотрудника не указана почта — привяжите её в профиле' });
  const { token, hash } = makeResetToken();
  await createResetRecord(row.id, hash);
  const url = resetUrl(req, token);
  const sent = await sendMail({
    to: row.email, subject: RESET_SUBJECT, html: resetEmailHtml(url),
    text: `Установите новый пароль: ${url}`,
  });
  await audit(req.user.id, 'user.reset_email', 'user', row.id, `${row.username} → ${row.email} (sent=${sent.ok ? 1 : 0})`);
  if (sent.ok) return res.json({ ok: true, sent: true });
  res.json({ ok: true, sent: false, reset_url: url, reason: sent.reason, error: sent.error || null });
}));

router.delete('/users/:id', requirePerm('staff', 'manage'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Сотрудник не найден' });
  if (row.id === req.user.id) return res.status(400).json({ error: 'Нельзя удалить самого себя' });
  await db.prepare('DELETE FROM users WHERE id = ?').run(row.id);
  await audit(req.user.id, 'user.delete', 'user', row.id, row.username);
  res.json({ ok: true });
}));

/* ================= журнал аудита (admin) ================= */
router.get('/audit', requirePerm('audit', 'view'), ah(async (req, res) => {
  const rows = await db.prepare(`
    SELECT a.*, u.username FROM audit_log a
    LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.id DESC LIMIT 200`).all();
  res.json(rows);
}));

/* ================= роли и права (матрица доступа) ================= */
/* Создание своей конфигурации прав (не-system роль). */
router.post('/roles', requirePerm('staff', 'manage'), ah(async (req, res) => {
  const b = req.body || {};
  const code = String(b.code || '').trim().toLowerCase();
  const name = String(b.name || '').trim().slice(0, 100);
  const description = String(b.description || '').trim().slice(0, 300);
  if (!/^[a-z][a-z0-9_]{2,31}$/.test(code)) {
    return res.status(400).json({ error: 'Код роли: 3–32 символа, латиница, начинается с буквы' });
  }
  if (!name) return res.status(400).json({ error: 'Укажите название роли' });
  if (await db.prepare('SELECT id FROM roles WHERE code = ?').get(code)) {
    return res.status(400).json({ error: 'Роль с таким кодом уже существует' });
  }
  const valid = (p) => p === '*' || /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(p);
  const perms = Array.isArray(b.permissions)
    ? [...new Set(b.permissions.filter((p) => typeof p === 'string' && valid(p)))]
    : [];
  await db.prepare('INSERT INTO roles (code, name, description, permissions, is_system) VALUES (?,?,?,?,0)')
    .run(code, name, description, JSON.stringify(perms));
  invalidateRoles();
  await audit(req.user.id, 'role.create', 'role', code, `${name}: ${perms.length} прав`);
  res.json({ ok: true, code, name, description, permissions: perms, is_system: false });
}));

router.delete('/roles/:code', requirePerm('staff', 'manage'), ah(async (req, res) => {
  const role = await getRole(req.params.code);
  if (!role) return res.status(404).json({ error: 'Роль не найдена' });
  if (role.is_system) return res.status(400).json({ error: 'Системную роль нельзя удалить' });
  const used = (await db.prepare('SELECT COUNT(*) c FROM users WHERE role = ?').get(role.code)).c;
  if (used > 0) {
    return res.status(400).json({ error: `К роли привязаны сотрудники (${used}) — сначала переведите их на другую роль` });
  }
  await db.prepare('DELETE FROM roles WHERE code = ?').run(role.code);
  invalidateRoles();
  await audit(req.user.id, 'role.delete', 'role', role.code, role.name);
  res.json({ ok: true });
}));

router.get('/roles', requirePerm('staff', 'view'), ah(async (req, res) => {
  const roles = (await getRoles()).map((r) => ({
    code: r.code, name: r.name, description: r.description,
    permissions: parsePerms(r), is_system: !!r.is_system,
  }));
  res.json({ roles, matrix: PERM_MATRIX });
}));

router.patch('/roles/:code', requirePerm('staff', 'manage'), ah(async (req, res) => {
  const role = await getRole(req.params.code);
  if (!role) return res.status(404).json({ error: 'Роль не найдена' });
  const perms = req.body && req.body.permissions;
  const valid = (p) => p === '*' || /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(p);
  if (!Array.isArray(perms) || perms.some((p) => typeof p !== 'string' || !valid(p))) {
    return res.status(400).json({ error: 'Формат прав: «модуль.действие» или «*»' });
  }
  const unique = [...new Set(perms)];
  await db.prepare('UPDATE roles SET permissions = ? WHERE code = ?').run(JSON.stringify(unique), role.code);
  invalidateRoles();
  await audit(req.user.id, 'role.update', 'role', role.code, `${role.name}: ${unique.length} прав`);
  res.json({ ok: true, code: role.code, permissions: unique });
}));

module.exports = router;
