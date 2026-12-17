/**
 * JetLab — API выездных работ (итерация И2):
 * выезды к клиентам (адрес, плановое время, статус, гео-отметки,
 * ход работ), поддержка мобильного PWA-клиента /field.html.
 *
 * Права: field.view / field.create / field.update / field.delete
 * (матрица permissions.js). Статусы фиксированные (5, из ТЗ):
 * scheduled → on_way → on_site → done / cancelled; завершённые
 * (done/cancelled) нельзя вернуть в работу — только удалить заказ.
 * Геопозиция (lat/lng) прикрепляется к событиям статуса и заметкам.
 */
const express = require('express');
const { db, audit } = require('./db');
const { requirePerm, can } = require('./permissions');

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const router = express.Router();

const nowIso = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const EVENT_KINDS = ['note', 'work'];
// плановый выезд: 'ГГГГ-ММ-ДД' или 'ГГГГ-ММ-ДД ЧЧ:ММ[:СС]'
const PLANNED_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/;

const FIELD_STATUSES = [
  { code: 'scheduled', name: 'Запланирован', color: '#3b82f6' },
  { code: 'on_way', name: 'В пути', color: '#f59e0b' },
  { code: 'on_site', name: 'На месте', color: '#a855f7' },
  { code: 'done', name: 'Выполнен', color: '#3ddc84' },
  { code: 'cancelled', name: 'Отменён', color: '#8a8a92' },
];
const STATUS_MAP = new Map(FIELD_STATUSES.map((s) => [s.code, s]));
const TERMINAL_STATUSES = ['done', 'cancelled'];

function str(v, max = 500) { return typeof v === 'string' ? v.slice(0, max) : ''; }
function intVal(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.round(n) !== n || n < min || n > max) return null;
  return n;
}
function plannedVal(v) {
  if (v == null || v === '') return { value: null };
  const s = String(v).trim().replace('T', ' ');
  if (!PLANNED_RE.test(s)) return { error: 'Плановый выезд: ГГГГ-ММ-ДД или ГГГГ-ММ-ДД ЧЧ:ММ' };
  return { value: s };
}
/** Пара координат: обе невалидны → null; одна из невалидных → ошибка. */
function geoPair(b) {
  const hasLat = b.lat !== undefined && b.lat !== null && b.lat !== '';
  const hasLng = b.lng !== undefined && b.lng !== null && b.lng !== '';
  if (!hasLat && !hasLng) return { value: { lat: null, lng: null } };
  if (!hasLat || !hasLng) return { error: 'Геопозиция: нужны и широта, и долгота' };
  const lat = Number(b.lat);
  const lng = Number(b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return { error: 'Геопозиция: некорректные координаты' };
  }
  return { value: { lat, lng } };
}
const withStatusMeta = (v) => {
  const st = STATUS_MAP.get(v.status);
  return { ...v, status_name: st ? st.name : v.status, status_color: st ? st.color : '#8a8a92' };
};

async function getVisit(id) {
  return db.prepare(`
    SELECT v.*, c.name AS client_name, c.phone AS client_phone,
      u.full_name AS engineer_name, r.number AS repair_number
    FROM field_visits v
    JOIN clients c ON c.id = v.client_id
    LEFT JOIN users u ON u.id = v.engineer_id
    LEFT JOIN repair_orders r ON r.id = v.repair_order_id
    WHERE v.id = ?`).get(Number(id));
}

async function fullVisit(id, req) {
  const visit = await getVisit(id);
  if (!visit) return null;
  const events = await db.prepare(`
    SELECT e.*, u.full_name AS user_name
    FROM field_events e
    LEFT JOIN users u ON u.id = e.user_id
    WHERE e.visit_id = ? ORDER BY e.id`).all(visit.id);
  const named = events.map((e) => ({
    ...e,
    from_status_name: e.from_status ? (STATUS_MAP.get(e.from_status) || {}).name || e.from_status : null,
    to_status_name: e.to_status ? (STATUS_MAP.get(e.to_status) || {}).name || e.to_status : null,
  }));
  return { ...withStatusMeta(visit), events: named, rights: await rights(req) };
}

async function rights(req) {
  return {
    create: await can(req.user, 'field', 'create'),
    update: await can(req.user, 'field', 'update'),
    delete: await can(req.user, 'field', 'delete'),
  };
}

/* ================= выезды ================= */

router.get('/visits', requirePerm('field', 'view'), ah(async (req, res) => {
  const status = String(req.query.status || '').trim();
  const q = String(req.query.q || '').trim();
  const engineerId = Number(req.query.engineer_id) || 0;
  const mine = String(req.query.mine || '') === '1';

  let sql = `
    SELECT v.*, c.name AS client_name, c.phone AS client_phone,
      u.full_name AS engineer_name, r.number AS repair_number
    FROM field_visits v
    JOIN clients c ON c.id = v.client_id
    LEFT JOIN users u ON u.id = v.engineer_id
    LEFT JOIN repair_orders r ON r.id = v.repair_order_id
    WHERE 1=1`;
  const args = [];
  if (status) { sql += ' AND v.status = ?'; args.push(status); }
  if (engineerId) { sql += ' AND v.engineer_id = ?'; args.push(engineerId); }
  if (mine) { sql += ' AND v.engineer_id = ?'; args.push(req.user.id); }
  if (q) {
    sql += ` AND (v.number LIKE ? OR v.title LIKE ? OR v.address LIKE ? OR c.name LIKE ?)`;
    const like = `%${q}%`;
    args.push(like, like, like, like);
  }
  sql += ` ORDER BY (v.planned_at IS NULL), v.planned_at ASC, v.id DESC LIMIT 300`;

  const [visits, engineers] = await Promise.all([
    db.prepare(sql).all(...args),
    db.prepare('SELECT id, username, full_name FROM users WHERE active = 1 ORDER BY full_name, username').all(),
  ]);
  res.json({
    visits: visits.map(withStatusMeta),
    statuses: FIELD_STATUSES,
    engineers,
    rights: await rights(req),
  });
}));

router.post('/visits', requirePerm('field', 'create'), ah(async (req, res) => {
  const b = req.body || {};
  const clientId = intVal(b.client_id, 1, 1_000_000_000);
  if (!clientId) return res.status(400).json({ error: 'Клиент обязателен' });
  const client = await db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId);
  if (!client) return res.status(400).json({ error: 'Клиент не найден' });

  let statusCode = str(b.status, 32);
  if (statusCode && !STATUS_MAP.has(statusCode)) {
    return res.status(400).json({ error: 'Неизвестный статус' });
  }
  if (!statusCode) statusCode = 'scheduled';

  let repairId = intVal(b.repair_order_id, 1, 1_000_000_000);
  if (repairId && !await db.prepare('SELECT id FROM repair_orders WHERE id = ?').get(repairId)) {
    return res.status(400).json({ error: 'Заказ на ремонт не найден' });
  }
  if (!repairId) repairId = null;

  let engineerId = intVal(b.engineer_id, 1, 1_000_000_000);
  if (engineerId && !await db.prepare('SELECT id FROM users WHERE id = ?').get(engineerId)) {
    return res.status(400).json({ error: 'Инженер не найден' });
  }
  if (!engineerId) engineerId = null;

  const planned = plannedVal(b.planned_at);
  if (planned.error) return res.status(400).json({ error: planned.error });

  const maxId = (await db.prepare('SELECT COALESCE(MAX(id), 0) m FROM field_visits').get()).m;
  const number = `В-${String(maxId + 1).padStart(4, '0')}`;
  const now = nowIso();

  const r = await db.prepare(`
    INSERT INTO field_visits
      (number, client_id, repair_order_id, title, address, planned_at,
       engineer_id, status, result, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?, '',?,?)`)
    .run(number, clientId, repairId,
      str(b.title, 300), str(b.address, 500), planned.value,
      engineerId, statusCode, now, now);

  await db.prepare(`INSERT INTO field_events (visit_id, user_id, kind, text) VALUES (?,?,'create','')`)
    .run(r.lastInsertRowid, req.user.id);
  await audit(req.user.id, 'field.create', 'field_visit', r.lastInsertRowid, number);

  res.json(await fullVisit(r.lastInsertRowid, req));
}));

router.get('/visits/:id', requirePerm('field', 'view'), ah(async (req, res) => {
  const visit = await fullVisit(req.params.id, req);
  if (!visit) return res.status(404).json({ error: 'Выезд не найден' });
  res.json(visit);
}));

router.patch('/visits/:id', requirePerm('field', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM field_visits WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Выезд не найден' });
  const b = req.body || {};

  const fields = [];
  const args = [];
  const put = (col, val) => { fields.push(`${col} = ?`); args.push(val); };

  if (b.title !== undefined) put('title', str(b.title, 300));
  if (b.address !== undefined) put('address', str(b.address, 500));
  if (b.result !== undefined) put('result', str(b.result, 5000));
  if (b.planned_at !== undefined) {
    const planned = plannedVal(b.planned_at);
    if (planned.error) return res.status(400).json({ error: planned.error });
    put('planned_at', planned.value);
  }
  if (b.client_id !== undefined) {
    const clientId = intVal(b.client_id, 1, 1_000_000_000);
    if (b.client_id && !clientId) return res.status(400).json({ error: 'Клиент: некорректный id' });
    if (clientId && !await db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId)) {
      return res.status(400).json({ error: 'Клиент не найден' });
    }
    put('client_id', clientId || null);
  }
  if (b.repair_order_id !== undefined) {
    let repairId = intVal(b.repair_order_id, 1, 1_000_000_000);
    if (b.repair_order_id && !repairId) return res.status(400).json({ error: 'Заказ: некорректный id' });
    if (repairId && !await db.prepare('SELECT id FROM repair_orders WHERE id = ?').get(repairId)) {
      return res.status(400).json({ error: 'Заказ на ремонт не найден' });
    }
    put('repair_order_id', repairId || null);
  }
  if (b.engineer_id !== undefined) {
    let engineerId = intVal(b.engineer_id, 1, 1_000_000_000);
    if (b.engineer_id && !engineerId) return res.status(400).json({ error: 'Инженер: некорректный id' });
    if (engineerId && !await db.prepare('SELECT id FROM users WHERE id = ?').get(engineerId)) {
      return res.status(400).json({ error: 'Инженер не найден' });
    }
    put('engineer_id', engineerId || null);
  }

  // геопозиция — только вместе со сменой статуса или в заметке (см. events)
  let geo = { lat: null, lng: null };
  if (b.lat !== undefined || b.lng !== undefined) {
    const parsed = geoPair(b);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    geo = parsed.value;
  }

  // смена статуса → событие в таймлайне (+гео) + закрытие/открытие выезда
  let statusChanged = false;
  let newStatusCode = row.status;
  if (b.status !== undefined && b.status !== row.status) {
    const st = STATUS_MAP.get(str(b.status, 32));
    if (!st) return res.status(400).json({ error: 'Неизвестный статус' });
    if (TERMINAL_STATUSES.includes(row.status)) {
      return res.status(400).json({ error: 'Завершённый выезд нельзя вернуть в работу — создайте новый' });
    }
    put('status', st.code);
    newStatusCode = st.code;
    statusChanged = true;
    const closes = TERMINAL_STATUSES.includes(st.code);
    put('closed_at', closes ? nowIso() : null);
  }

  if (!fields.length) return res.json(await fullVisit(row.id, req));
  put('updated_at', nowIso());
  await db.prepare(`UPDATE field_visits SET ${fields.join(', ')} WHERE id = ?`).run(...args, row.id);

  if (statusChanged) {
    await db.prepare(`INSERT INTO field_events (visit_id, user_id, kind, text, from_status, to_status, lat, lng)
      VALUES (?,?,'status','',?,?,?,?)`)
      .run(row.id, req.user.id, row.status, newStatusCode, geo.lat, geo.lng);
    await audit(req.user.id, 'field.status', 'field_visit', row.id, `${row.status} → ${newStatusCode}`);
  } else {
    await audit(req.user.id, 'field.update', 'field_visit', row.id, row.number);
  }
  res.json(await fullVisit(row.id, req));
}));

router.delete('/visits/:id', requirePerm('field', 'delete'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM field_visits WHERE id = ?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Выезд не найден' });
  await db.prepare('DELETE FROM field_visits WHERE id = ?').run(row.id);
  await audit(req.user.id, 'field.delete', 'field_visit', row.id, row.number);
  res.json({ ok: true });
}));

/* ================= ход работ (таймлайн) ================= */

router.post('/visits/:id/events', requirePerm('field', 'update'), ah(async (req, res) => {
  const visit = await db.prepare('SELECT id, number FROM field_visits WHERE id = ?').get(Number(req.params.id));
  if (!visit) return res.status(404).json({ error: 'Выезд не найден' });
  const b = req.body || {};
  const kind = EVENT_KINDS.includes(b.kind) ? b.kind : 'note';
  const text = str(b.text, 5000).trim();
  if (text.length < 2) return res.status(400).json({ error: 'Опишите запись' });
  const geo = geoPair(b);
  if (geo.error) return res.status(400).json({ error: geo.error });
  const r = await db.prepare('INSERT INTO field_events (visit_id, user_id, kind, text, lat, lng) VALUES (?,?,?,?,?,?)')
    .run(visit.id, req.user.id, kind, text, geo.value.lat, geo.value.lng);
  await db.prepare('UPDATE field_visits SET updated_at = ? WHERE id = ?').run(nowIso(), visit.id);
  res.json(await db.prepare('SELECT * FROM field_events WHERE id = ?').get(r.lastInsertRowid));
}));

module.exports = router;
