/**
 * JetLab — API сервисного центра (итерация И1):
 * заказы на ремонт (оборудование, статусы, диагностика, запчасти,
 * ход работ, гарантия), настраиваемые статусы, печать акта (данные).
 *
 * Права: repair.view / repair.create / repair.update / repair.delete
 * (матрица permissions.js). Удаление заказа — только полное право
 * delete; штатное завершение — сменой статуса на «Закрыта»/«Отменена».
 */
const express = require('express');
const { db, audit } = require('./db');
const { requirePerm, can } = require('./permissions');

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const router = express.Router();

const nowIso = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODE_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CLOSED_STATUSES = ['closed', 'cancelled'];
const EVENT_KINDS = ['note', 'work'];

function str(v, max = 500) { return typeof v === 'string' ? v.slice(0, max) : ''; }
function intVal(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.round(n) !== n || n < min || n > max) return null;
  return n;
}
function qtyVal(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) return null;
  return Math.round(n * 1000) / 1000;
}
function dateVal(v) { return DATE_RE.test(String(v || '')) ? String(v) : null; }

async function getStatus(code) {
  return db.prepare('SELECT * FROM repair_statuses WHERE code = ?').get(code);
}

async function getOrder(id) {
  return db.prepare(`
    SELECT o.*, c.name AS client_name, c.phone AS client_phone,
      u.full_name AS engineer_name
    FROM repair_orders o
    JOIN clients c ON c.id = o.client_id
    LEFT JOIN users u ON u.id = o.engineer_id
    WHERE o.id = ?`).get(Number(id));
}

async function fullOrder(id, req) {
  const order = await getOrder(id);
  if (!order) return null;
  const parts = await db.prepare('SELECT * FROM repair_parts WHERE order_id = ? ORDER BY id').all(order.id);
  const events = await db.prepare(`
    SELECT e.*, u.full_name AS user_name,
      fs.name AS from_status_name, ts.name AS to_status_name
    FROM repair_events e
    LEFT JOIN users u ON u.id = e.user_id
    LEFT JOIN repair_statuses fs ON fs.code = e.from_status
    LEFT JOIN repair_statuses ts ON ts.code = e.to_status
    WHERE e.order_id = ? ORDER BY e.id`).all(order.id);
  const partsTotal = parts.reduce((n, p) => n + p.price, 0);
  return { ...order, parts, events, parts_total: partsTotal, rights: await rights(req) };
}

async function rights(req) {
  return {
    create: await can(req.user, 'repair', 'create'),
    update: await can(req.user, 'repair', 'update'),
    delete: await can(req.user, 'repair', 'delete'),
  };
}

/* ================= заказы ================= */

router.get('/orders', requirePerm('repair', 'view'), ah(async (req, res) => {
  const status = String(req.query.status || '').trim();
  const q = String(req.query.q || '').trim();
  const clientId = Number(req.query.client_id) || 0;
  const engineerId = Number(req.query.engineer_id) || 0;

  let sql = `
    SELECT o.*, c.name AS client_name, u.full_name AS engineer_name,
      rq.id AS source_request_id
    FROM repair_orders o
    JOIN clients c ON c.id = o.client_id
    LEFT JOIN users u ON u.id = o.engineer_id
    LEFT JOIN requests rq ON rq.repair_order_id = o.id
    WHERE 1=1`;
  const args = [];
  if (status) { sql += ' AND o.status = ?'; args.push(status); }
  if (clientId) { sql += ' AND o.client_id = ?'; args.push(clientId); }
  if (engineerId) { sql += ' AND o.engineer_id = ?'; args.push(engineerId); }
  if (q) {
    sql += ` AND (o.number LIKE ? OR o.model LIKE ? OR o.manufacturer LIKE ?
      OR o.serial LIKE ? OR c.name LIKE ?)`;
    const like = `%${q}%`;
    args.push(like, like, like, like, like);
  }
  sql += ' ORDER BY o.created_at DESC, o.id DESC LIMIT 300';

  const [orders, statuses, engineers] = await Promise.all([
    db.prepare(sql).all(...args),
    db.prepare('SELECT * FROM repair_statuses ORDER BY sort_order, id').all(),
    db.prepare('SELECT id, username, full_name FROM users WHERE active = 1 ORDER BY full_name, username').all(),
  ]);
  res.json({ orders, statuses, engineers, rights: await rights(req) });
}));

router.post('/orders', requirePerm('repair', 'create'), ah(async (req, res) => {
  const b = req.body || {};
  const clientId = intVal(b.client_id, 1, 1_000_000_000);
  if (!clientId) return res.status(400).json({ error: 'Клиент обязателен' });
  const client = await db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId);
  if (!client) return res.status(400).json({ error: 'Клиент не найден' });

  let statusCode = str(b.status, 32);
  if (statusCode) {
    if (!await getStatus(statusCode)) return res.status(400).json({ error: 'Неизвестный статус' });
  } else {
    const first = await db.prepare('SELECT code FROM repair_statuses ORDER BY sort_order, id LIMIT 1').get();
    statusCode = first ? first.code : 'new';
  }

  let dealId = intVal(b.deal_id, 1, 1_000_000_000);
  if (dealId && !await db.prepare('SELECT id FROM deals WHERE id = ?').get(dealId)) {
    return res.status(400).json({ error: 'Сделка не найдена' });
  }
  if (!dealId) dealId = null;

  let engineerId = intVal(b.engineer_id, 1, 1_000_000_000);
  if (engineerId && !await db.prepare('SELECT id FROM users WHERE id = ?').get(engineerId)) {
    return res.status(400).json({ error: 'Инженер не найден' });
  }
  if (!engineerId) engineerId = null;

  const due = dateVal(b.due_date);
  const maxId = (await db.prepare('SELECT COALESCE(MAX(id), 0) m FROM repair_orders').get()).m;
  const number = `Р-${String(maxId + 1).padStart(4, '0')}`;
  const now = nowIso();

  const r = await db.prepare(`
    INSERT INTO repair_orders
      (number, client_id, deal_id, unit_type, manufacturer, model, serial,
       complaint, diagnosis, engineer_id, status, price, price_approved,
       due_date, warranty_until, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0,?,?,?,?)`)
    .run(number, clientId, dealId,
      str(b.unit_type, 64), str(b.manufacturer, 64), str(b.model, 128), str(b.serial, 64),
      str(b.complaint, 2000), '', engineerId, statusCode,
      due, null, now, now);

  await db.prepare(`INSERT INTO repair_events (order_id, user_id, kind, text) VALUES (?,?,'create','')`)
    .run(r.lastInsertRowid, req.user.id);
  await audit(req.user.id, 'repair.create', 'repair_order', r.lastInsertRowid, number);

  res.json(await fullOrder(r.lastInsertRowid, req));
}));

router.get('/orders/:id', requirePerm('repair', 'view'), ah(async (req, res) => {
  const order = await fullOrder(req.params.id, req);
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  res.json(order);
}));

router.patch('/orders/:id', requirePerm('repair', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM repair_orders WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Заказ не найден' });
  const b = req.body || {};

  const fields = [];
  const args = [];
  const put = (col, val) => { fields.push(`${col} = ?`); args.push(val); };

  if (b.unit_type !== undefined) put('unit_type', str(b.unit_type, 64));
  if (b.manufacturer !== undefined) put('manufacturer', str(b.manufacturer, 64));
  if (b.model !== undefined) put('model', str(b.model, 128));
  if (b.serial !== undefined) put('serial', str(b.serial, 64));
  if (b.complaint !== undefined) put('complaint', str(b.complaint, 2000));
  if (b.diagnosis !== undefined) put('diagnosis', str(b.diagnosis, 5000));
  if (b.due_date !== undefined) {
    if (b.due_date && !dateVal(b.due_date)) return res.status(400).json({ error: 'Срок: ГГГГ-ММ-ДД' });
    put('due_date', dateVal(b.due_date));
  }
  if (b.warranty_until !== undefined) {
    if (b.warranty_until && !dateVal(b.warranty_until)) return res.status(400).json({ error: 'Гарантия: ГГГГ-ММ-ДД' });
    put('warranty_until', dateVal(b.warranty_until));
  }
  if (b.price !== undefined) {
    const price = intVal(b.price, 0, 1_000_000_000);
    if (price == null) return res.status(400).json({ error: 'Стоимость: целое число ≥ 0' });
    put('price', price);
  }
  if (b.price_approved !== undefined) put('price_approved', b.price_approved ? 1 : 0);
  if (b.deal_id !== undefined) {
    let dealId = intVal(b.deal_id, 1, 1_000_000_000);
    if (b.deal_id && !dealId) return res.status(400).json({ error: 'Сделка: некорректный id' });
    if (dealId && !await db.prepare('SELECT id FROM deals WHERE id = ?').get(dealId)) {
      return res.status(400).json({ error: 'Сделка не найдена' });
    }
    put('deal_id', dealId || null);
  }
  if (b.engineer_id !== undefined) {
    let engineerId = intVal(b.engineer_id, 1, 1_000_000_000);
    if (b.engineer_id && !engineerId) return res.status(400).json({ error: 'Инженер: некорректный id' });
    if (engineerId && !await db.prepare('SELECT id FROM users WHERE id = ?').get(engineerId)) {
      return res.status(400).json({ error: 'Инженер не найден' });
    }
    put('engineer_id', engineerId || null);
  }

  // смена статуса → событие в таймлайне + закрытие/открытие заказа
  let statusChanged = false;
  if (b.status !== undefined && b.status !== row.status) {
    const st = await getStatus(str(b.status, 32));
    if (!st) return res.status(400).json({ error: 'Неизвестный статус' });
    put('status', st.code);
    statusChanged = true;
    const closes = CLOSED_STATUSES.includes(st.code);
    put('closed_at', closes ? nowIso() : null);
  }

  if (!fields.length) return res.json(await getOrder(row.id));
  put('updated_at', nowIso());
  await db.prepare(`UPDATE repair_orders SET ${fields.join(', ')} WHERE id = ?`).run(...args, row.id);

  if (statusChanged) {
    await db.prepare(`INSERT INTO repair_events (order_id, user_id, kind, text, from_status, to_status)
      VALUES (?,?,'status','',?,?)`).run(row.id, req.user.id, row.status, b.status);
    await audit(req.user.id, 'repair.status', 'repair_order', row.id, `${row.status} → ${b.status}`);
  } else {
    await audit(req.user.id, 'repair.update', 'repair_order', row.id, row.number);
  }
  const full = await fullOrder(row.id, req);
  res.json(full);
}));

router.delete('/orders/:id', requirePerm('repair', 'delete'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM repair_orders WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Заказ не найден' });
  await db.prepare('DELETE FROM repair_orders WHERE id = ?').run(row.id);
  await db.prepare('UPDATE requests SET repair_order_id = NULL WHERE repair_order_id = ?').run(row.id);
  await audit(req.user.id, 'repair.delete', 'repair_order', row.id, row.number);
  res.json({ ok: true });
}));

/* ================= запчасти ================= */

function partFromBody(b, prev) {
  const name = (b.name !== undefined ? str(b.name, 300) : (prev ? prev.name : '')).trim();
  if (name.length < 2) return { error: 'Название запчасти — минимум 2 символа' };
  const qty = b.qty !== undefined ? qtyVal(b.qty) : (prev ? prev.qty : 1);
  if (qty == null) return { error: 'Количество — положительное число' };
  const price = b.price !== undefined ? intVal(b.price, 0, 1_000_000_000) : (prev ? prev.price : 0);
  if (price == null) return { error: 'Цена: целое число ≥ 0' };
  return { value: { name, qty, price } };
}

router.post('/orders/:id/parts', requirePerm('repair', 'update'), ah(async (req, res) => {
  const order = await db.prepare('SELECT id, number FROM repair_orders WHERE id = ?').get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  const parsed = partFromBody(req.body || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  const r = await db.prepare('INSERT INTO repair_parts (order_id, name, qty, price) VALUES (?,?,?,?)')
    .run(order.id, v.name, v.qty, v.price);
  await db.prepare('UPDATE repair_orders SET updated_at = ? WHERE id = ?').run(nowIso(), order.id);
  await audit(req.user.id, 'repair.part.create', 'repair_part', r.lastInsertRowid, `${order.number}: ${v.name}`);
  res.json(await db.prepare('SELECT * FROM repair_parts WHERE id = ?').get(r.lastInsertRowid));
}));

router.patch('/parts/:id', requirePerm('repair', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM repair_parts WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Позиция не найдена' });
  const parsed = partFromBody(req.body || {}, row);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  await db.prepare('UPDATE repair_parts SET name = ?, qty = ?, price = ? WHERE id = ?')
    .run(v.name, v.qty, v.price, row.id);
  await audit(req.user.id, 'repair.part.update', 'repair_part', row.id, v.name);
  res.json(await db.prepare('SELECT * FROM repair_parts WHERE id = ?').get(row.id));
}));

router.delete('/parts/:id', requirePerm('repair', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM repair_parts WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Позиция не найдена' });
  await db.prepare('DELETE FROM repair_parts WHERE id = ?').run(row.id);
  await audit(req.user.id, 'repair.part.delete', 'repair_part', row.id, row.name);
  res.json({ ok: true });
}));

/* ================= ход работ (таймлайн) ================= */

router.post('/orders/:id/events', requirePerm('repair', 'update'), ah(async (req, res) => {
  const order = await db.prepare('SELECT id, number FROM repair_orders WHERE id = ?').get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  const b = req.body || {};
  const kind = EVENT_KINDS.includes(b.kind) ? b.kind : 'note';
  const text = str(b.text, 5000).trim();
  if (text.length < 2) return res.status(400).json({ error: 'Опишите запись' });
  const r = await db.prepare('INSERT INTO repair_events (order_id, user_id, kind, text) VALUES (?,?,?,?)')
    .run(order.id, req.user.id, kind, text);
  await db.prepare('UPDATE repair_orders SET updated_at = ? WHERE id = ?').run(nowIso(), order.id);
  res.json(await db.prepare('SELECT * FROM repair_events WHERE id = ?').get(r.lastInsertRowid));
}));

/* ================= статусы (настраиваются) ================= */

router.get('/statuses', requirePerm('repair', 'view'), ah(async (req, res) => {
  res.json(await db.prepare('SELECT * FROM repair_statuses ORDER BY sort_order, id').all());
}));

router.post('/statuses', requirePerm('repair', 'update'), ah(async (req, res) => {
  const b = req.body || {};
  const code = str(b.code, 32).trim().toLowerCase();
  const name = str(b.name, 128).trim();
  const color = str(b.color, 16).trim() || '#8a8a92';
  if (!CODE_RE.test(code)) return res.status(400).json({ error: 'Код: латиница, 2–32 символа (a-z, 0-9, _-)' });
  if (name.length < 2) return res.status(400).json({ error: 'Название — минимум 2 символа' });
  if (!COLOR_RE.test(color)) return res.status(400).json({ error: 'Цвет: #rrggbb' });
  if (await db.prepare('SELECT id FROM repair_statuses WHERE code = ?').get(code)) {
    return res.status(400).json({ error: 'Такой код уже существует' });
  }
  const sort = intVal(b.sort_order, 0, 10_000);
  const maxSort = (await db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM repair_statuses').get()).m;
  const r = await db.prepare('INSERT INTO repair_statuses (code, name, color, sort_order) VALUES (?,?,?,?)')
    .run(code, name, color, sort != null ? sort : maxSort + 1);
  await audit(req.user.id, 'repair.status.create', 'repair_status', r.lastInsertRowid, `${code}: ${name}`);
  res.json(await db.prepare('SELECT * FROM repair_statuses WHERE id = ?').get(r.lastInsertRowid));
}));

router.patch('/statuses/:id', requirePerm('repair', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM repair_statuses WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Статус не найден' });
  const b = req.body || {};
  const fields = [];
  const args = [];
  if (b.name !== undefined) {
    const name = str(b.name, 128).trim();
    if (name.length < 2) return res.status(400).json({ error: 'Название — минимум 2 символа' });
    fields.push('name = ?'); args.push(name);
  }
  if (b.color !== undefined) {
    const color = str(b.color, 16).trim();
    if (!COLOR_RE.test(color)) return res.status(400).json({ error: 'Цвет: #rrggbb' });
    fields.push('color = ?'); args.push(color);
  }
  if (b.sort_order !== undefined) {
    const sort = intVal(b.sort_order, 0, 10_000);
    if (sort == null) return res.status(400).json({ error: 'Порядок: целое ≥ 0' });
    fields.push('sort_order = ?'); args.push(sort);
  }
  if (!fields.length) return res.json(row);
  await db.prepare(`UPDATE repair_statuses SET ${fields.join(', ')} WHERE id = ?`).run(...args, row.id);
  const updated = await db.prepare('SELECT * FROM repair_statuses WHERE id = ?').get(row.id);
  await audit(req.user.id, 'repair.status.update', 'repair_status', row.id, `${row.code}: ${updated.name}`);
  res.json(updated);
}));

router.delete('/statuses/:id', requirePerm('repair', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM repair_statuses WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Статус не найден' });
  const used = (await db.prepare('SELECT COUNT(*) c FROM repair_orders WHERE status = ?').get(row.code)).c;
  if (used > 0) {
    return res.status(400).json({ error: `Статус используется в заказах: ${used}. Сначала переведите их` });
  }
  const total = (await db.prepare('SELECT COUNT(*) c FROM repair_statuses').get()).c;
  if (total <= 1) return res.status(400).json({ error: 'Нельзя удалить последний статус' });
  await db.prepare('DELETE FROM repair_statuses WHERE id = ?').run(row.id);
  await audit(req.user.id, 'repair.status.delete', 'repair_status', row.id, `${row.code}: ${row.name}`);
  res.json({ ok: true });
}));

module.exports = router;
