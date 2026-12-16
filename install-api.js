/**
 * JetLab — API монтажных проектов: объекты (видеонаблюдение / электрика),
 * смета по позициям с секциями, справочник типовых позиций, итоги
 * «смета / расход / прибыль», связь с бухгалтерией, экспорт CSV.
 *
 * Права: просмотр и редактирование — admin и manager; удаление проекта
 * и позиций справочника — admin.
 */
const express = require('express');
const { db, INSTALL_KINDS, INSTALL_STATUSES, audit } = require('./db');
const { requirePerm } = require('./permissions');

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const router = express.Router();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const nowIso = () => new Date().toISOString().slice(0, 19).replace('T', ' '); // UTC — как datetime('now') в SQLite
const KIND_IDS = INSTALL_KINDS.map((k) => k.id);
const STATUS_IDS = INSTALL_STATUSES.map((s) => s.id);

function intPrice(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.round(n) !== n || n < 0 || n > 1_000_000_000) return null;
  return n;
}
function qtyVal(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) return null;
  return Math.round(n * 1000) / 1000; // до 3 знаков: 2,5 м.п.
}
function dateVal(v, { required = false } = {}) {
  if (v == null || v === '') return required ? null : null;
  return DATE_RE.test(String(v)) ? String(v) : undefined; // undefined = ошибка
}

/** Итоги по набору позиций (единый расчёт для списка и карточки). */
function calcTotals(items) {
  let cost = 0, sell = 0, work = 0;
  for (const it of items) {
    cost += it.qty * it.price_cost;
    sell += it.qty * it.price_sell;
    work += it.qty * it.price_work;
  }
  const client = sell + work;
  return {
    items_count: items.length,
    total_cost: Math.round(cost),
    total_sell: Math.round(sell),
    total_work: Math.round(work),
    total_client: Math.round(client),
    total_profit: Math.round(client - cost),
  };
}

/** Массовые итоги всех проектов одним запросом (без N+1). */
async function totalsByProject() {
  const rows = await db.prepare(`
    SELECT project_id, COUNT(*) cnt,
           COALESCE(SUM(qty * price_cost), 0) cost,
           COALESCE(SUM(qty * price_sell), 0) sell,
           COALESCE(SUM(qty * price_work), 0) work
    FROM install_items GROUP BY project_id`).all();
  const map = new Map();
  for (const r of rows) {
    const client = r.sell + r.work;
    map.set(r.project_id, {
      items_count: r.cnt,
      total_cost: Math.round(r.cost),
      total_sell: Math.round(r.sell),
      total_work: Math.round(r.work),
      total_client: Math.round(client),
      total_profit: Math.round(client - r.cost),
    });
  }
  return map;
}

function itemFromBody(b, current = {}) {
  const name = b.name !== undefined ? String(b.name || '').trim().slice(0, 300) : current.name;
  if (!name) return { error: 'Укажите наименование позиции' };
  const section = (b.section !== undefined ? String(b.section || '').trim().slice(0, 200) : current.section) || '';
  const unit = (b.unit !== undefined ? String(b.unit || '').trim().slice(0, 32) : current.unit) || 'шт';
  const qty = b.qty !== undefined ? qtyVal(b.qty) : (current.qty ?? 1);
  if (qty == null) return { error: 'Количество — положительное число' };
  const price_cost = b.price_cost !== undefined ? intPrice(b.price_cost) : (current.price_cost ?? 0);
  const price_sell = b.price_sell !== undefined ? intPrice(b.price_sell) : (current.price_sell ?? 0);
  const price_work = b.price_work !== undefined ? intPrice(b.price_work) : (current.price_work ?? 0);
  if (price_cost == null || price_sell == null || price_work == null) {
    return { error: 'Цены — целые неотрицательные числа' };
  }
  return { value: { name, section, unit, qty, price_cost, price_sell, price_work } };
}

/* ================= проекты ================= */

router.get('/projects', requirePerm('install', 'view'), ah(async (req, res) => {
  const status = String(req.query.status || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();
  const parts = [];
  const args = [];
  if (STATUS_IDS.includes(status)) { parts.push('p.status = ?'); args.push(status); }
  const where = parts.length ? ' WHERE ' + parts.join(' AND ') : '';
  let rows = await db.prepare(`
    SELECT p.*, c.name AS client_name,
      (SELECT COUNT(*) FROM install_items i WHERE i.project_id = p.id) AS items_count
    FROM install_projects p
    LEFT JOIN clients c ON c.id = p.client_id
    ${where}
    ORDER BY CASE p.status WHEN 'work' THEN 0 WHEN 'plan' THEN 1 WHEN 'done' THEN 2 ELSE 3 END,
             p.updated_at DESC, p.id DESC
    LIMIT 500`).all(...args);
  // Поиск — на стороне JS: SQLite LIKE не знает кирирлицу без учёта регистра
  // (MySQL, наоборот, регистронезависим) — так поведение одинаково везде.
  if (q) {
    rows = rows.filter((r) =>
      String(r.title).toLowerCase().includes(q)
      || String(r.address || '').toLowerCase().includes(q)
      || String(r.client_name || '').toLowerCase().includes(q));
  }
  const totals = await totalsByProject();
  res.json(rows.map((r) => {
    const t = totals.get(r.id) || { items_count: 0, total_cost: 0, total_sell: 0, total_work: 0, total_client: 0, total_profit: 0 };
    return { ...r, ...t, items_count: Math.max(t.items_count, r.items_count) };
  }));
}));

router.post('/projects', requirePerm('install', 'create'), ah(async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 200);
  if (title.length < 2) return res.status(400).json({ error: 'Укажите название проекта (от 2 символов)' });
  const kind = KIND_IDS.includes(b.kind) ? b.kind : 'video';
  const status = STATUS_IDS.includes(b.status) ? b.status : 'plan';
  const clientId = Number(b.client_id) > 0 ? Number(b.client_id) : null;
  if (clientId && !(await db.prepare('SELECT id FROM clients WHERE id = ?').get(clientId))) {
    return res.status(400).json({ error: 'Клиент не найден' });
  }
  const start = dateVal(b.start_date);
  const end = dateVal(b.end_date);
  if (start === undefined || end === undefined) return res.status(400).json({ error: 'Дата в формате ГГГГ-ММ-ДД' });

  const r = await db.prepare(`
    INSERT INTO install_projects (title, kind, client_id, address, status, start_date, end_date, comment, created_by)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(title, kind, clientId, String(b.address || '').trim().slice(0, 500),
      status, start, end, String(b.comment || '').trim().slice(0, 2000), req.user.id);
  await audit(req.user.id, 'install.create', 'install_project', r.lastInsertRowid, title);
  res.json(await db.prepare('SELECT * FROM install_projects WHERE id = ?').get(r.lastInsertRowid));
}));

router.get('/projects/:id', requirePerm('install', 'view'), ah(async (req, res) => {
  const p = await db.prepare(`
    SELECT p.*, c.name AS client_name, c.phone AS client_phone, u.full_name AS created_by_name
    FROM install_projects p
    LEFT JOIN clients c ON c.id = p.client_id
    LEFT JOIN users u ON u.id = p.created_by
    WHERE p.id = ?`).get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  const items = await db.prepare(
    'SELECT * FROM install_items WHERE project_id = ? ORDER BY sort_order, id').all(p.id);
  const transactions = await db.prepare(`
    SELECT id, type, category, amount, date, comment
    FROM finance_transactions WHERE project_id = ? ORDER BY date DESC, id DESC`).all(p.id);
  res.json({ ...p, items, transactions, totals: calcTotals(items) });
}));

router.patch('/projects/:id', requirePerm('install', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM install_projects WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Проект не найден' });
  const b = req.body || {};
  const next = { ...row };
  if (b.title !== undefined) {
    const t = String(b.title || '').trim().slice(0, 200);
    if (t.length < 2) return res.status(400).json({ error: 'Название — минимум 2 символа' });
    next.title = t;
  }
  if (b.kind !== undefined) { if (!KIND_IDS.includes(b.kind)) return res.status(400).json({ error: 'Неизвестный тип' }); next.kind = b.kind; }
  if (b.status !== undefined) { if (!STATUS_IDS.includes(b.status)) return res.status(400).json({ error: 'Неизвестный статус' }); next.status = b.status; }
  if (b.client_id !== undefined) next.client_id = Number(b.client_id) > 0 ? Number(b.client_id) : null;
  if (b.address !== undefined) next.address = String(b.address || '').trim().slice(0, 500);
  if (b.comment !== undefined) next.comment = String(b.comment || '').trim().slice(0, 2000);
  if (b.start_date !== undefined) { next.start_date = dateVal(b.start_date); if (next.start_date === undefined) return res.status(400).json({ error: 'Дата в формате ГГГГ-ММ-ДД' }); }
  if (b.end_date !== undefined) { next.end_date = dateVal(b.end_date); if (next.end_date === undefined) return res.status(400).json({ error: 'Дата в формате ГГГГ-ММ-ДД' }); }
  if (next.client_id && !(await db.prepare('SELECT id FROM clients WHERE id = ?').get(next.client_id))) {
    return res.status(400).json({ error: 'Клиент не найден' });
  }

  await db.prepare(`
    UPDATE install_projects SET title=?, kind=?, client_id=?, address=?, status=?,
      start_date=?, end_date=?, comment=?, updated_at=?
    WHERE id=?`)
    .run(next.title, next.kind, next.client_id, next.address, next.status,
      next.start_date, next.end_date, next.comment, nowIso(), row.id);
  if (b.status !== undefined && b.status !== row.status) {
    await audit(req.user.id, 'install.status', 'install_project', row.id,
      `${row.title}: ${row.status} → ${b.status}`);
  } else {
    await audit(req.user.id, 'install.update', 'install_project', row.id, next.title);
  }
  res.json(await db.prepare('SELECT * FROM install_projects WHERE id = ?').get(row.id));
}));

router.delete('/projects/:id', requirePerm('install', 'delete'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM install_projects WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Проект не найден' });
  await db.prepare('DELETE FROM install_projects WHERE id = ?').run(row.id);
  await audit(req.user.id, 'install.delete', 'install_project', row.id, row.title);
  res.json({ ok: true });
}));

/* ---------- позиции сметы ---------- */

router.post('/projects/:id/items', requirePerm('install', 'update'), ah(async (req, res) => {
  const p = await db.prepare('SELECT id FROM install_projects WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  const parsed = itemFromBody(req.body || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  const max = await db.prepare('SELECT COALESCE(MAX(sort_order), -1) m FROM install_items WHERE project_id = ?').get(p.id);
  const r = await db.prepare(`
    INSERT INTO install_items (project_id, section, name, unit, qty, price_cost, price_sell, price_work, sort_order)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(p.id, v.section, v.name, v.unit, v.qty, v.price_cost, v.price_sell, v.price_work, max.m + 1);
  await audit(req.user.id, 'install.item.create', 'install_item', r.lastInsertRowid, v.name);
  res.json(await db.prepare('SELECT * FROM install_items WHERE id = ?').get(r.lastInsertRowid));
}));

router.patch('/items/:id', requirePerm('install', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM install_items WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Позиция не найдена' });
  const parsed = itemFromBody(req.body || {}, row);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  await db.prepare(`
    UPDATE install_items SET section=?, name=?, unit=?, qty=?, price_cost=?, price_sell=?, price_work=?
    WHERE id=?`)
    .run(v.section, v.name, v.unit, v.qty, v.price_cost, v.price_sell, v.price_work, row.id);
  // пересчёт итогов проекта не требуется — считаются на лету; проект «поднять»
  await db.prepare('UPDATE install_projects SET updated_at = ? WHERE id = ?').run(nowIso(), row.project_id);
  await audit(req.user.id, 'install.item.update', 'install_item', row.id, v.name);
  res.json(await db.prepare('SELECT * FROM install_items WHERE id = ?').get(row.id));
}));

router.delete('/items/:id', requirePerm('install', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM install_items WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Позиция не найдена' });
  await db.prepare('DELETE FROM install_items WHERE id = ?').run(row.id);
  await db.prepare('UPDATE install_projects SET updated_at = ? WHERE id = ?').run(nowIso(), row.project_id);
  await audit(req.user.id, 'install.item.delete', 'install_item', row.id, row.name);
  res.json({ ok: true });
}));

/* ---------- экспорт сметы в CSV ---------- */

router.get('/projects/:id/export.csv', requirePerm('install', 'export'), ah(async (req, res) => {
  const p = await db.prepare(`
    SELECT p.*, c.name AS client_name FROM install_projects p
    LEFT JOIN clients c ON c.id = p.client_id WHERE p.id = ?`).get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Проект не найден' });
  const items = await db.prepare(
    'SELECT * FROM install_items WHERE project_id = ? ORDER BY sort_order, id').all(p.id);
  const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const num = (n) => String(n).replace('.', ',');
  const lines = [];
  lines.push([esc('Смета'), esc(p.title)].join(';'));
  lines.push([esc('Заказчик'), esc(p.client_name || '—')].join(';'));
  lines.push([esc('Адрес'), esc(p.address || '—')].join(';'));
  lines.push([esc('Дата'), esc(new Date().toISOString().slice(0, 10))].join(';'));
  lines.push('');
  lines.push(['Раздел', 'Наименование', 'Ед.', 'Кол-во', 'Закупка, ₽', 'Продажа, ₽', 'Работа, ₽', 'Итого клиенту, ₽'].map(esc).join(';'));
  let section = null;
  const t = calcTotals(items);
  let secCost = 0, secClient = 0, secOpen = false;
  const flushSection = () => {
    if (secOpen) lines.push([esc(section || 'Без раздела'), '', '', '', esc('расход ' + num(secCost)), '', '', esc(num(secClient))].join(';'));
  };
  for (const it of items) {
    if (it.section !== section) {
      flushSection();
      section = it.section;
      secCost = 0; secClient = 0; secOpen = true;
    }
    const client = it.qty * (it.price_sell + it.price_work);
    secCost += it.qty * it.price_cost;
    secClient += client;
    lines.push([
      esc(it.section || ''), esc(it.name), esc(it.unit), num(it.qty),
      num(it.price_cost), num(it.price_sell), num(it.price_work), num(Math.round(client)),
    ].join(';'));
  }
  flushSection();
  lines.push('');
  lines.push([esc('Смета для клиента, ₽'), esc(num(t.total_client))].join(';'));
  lines.push([esc('Наш расход (закупка), ₽'), esc(num(t.total_cost))].join(';'));
  lines.push([esc('Работы, ₽'), esc(num(t.total_work))].join(';'));
  lines.push([esc('Прибыль, ₽'), esc(num(t.total_profit))].join(';'));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="smeta-${p.id}.csv"`);
  res.send('\ufeff' + lines.join('\r\n'));
}));

/* ================= справочник ================= */

router.get('/catalog', requirePerm('catalog', 'view'), ah(async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const kind = String(req.query.kind || '').trim();
  const parts = [];
  const args = [];
  if (kind === 'material' || kind === 'work') { parts.push('kind = ?'); args.push(kind); }
  const where = parts.length ? ' WHERE ' + parts.join(' AND ') : '';
  let rows = await db.prepare(
    `SELECT * FROM install_catalog ${where} ORDER BY section, name LIMIT 1000`).all(...args);
  if (q) rows = rows.filter((r) => String(r.name).toLowerCase().includes(q) || String(r.section).toLowerCase().includes(q));
  res.json(rows);
}));

router.post('/catalog', requirePerm('catalog', 'create'), ah(async (req, res) => {
  const parsed = itemFromBody(req.body || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  const kind = req.body.kind === 'work' ? 'work' : 'material';
  const r = await db.prepare(`
    INSERT INTO install_catalog (kind, section, name, unit, price_cost, price_sell, price_work)
    VALUES (?,?,?,?,?,?,?)`)
    .run(kind, v.section, v.name, v.unit, v.price_cost, v.price_sell, v.price_work);
  await audit(req.user.id, 'catalog.create', 'install_catalog', r.lastInsertRowid, v.name);
  res.json(await db.prepare('SELECT * FROM install_catalog WHERE id = ?').get(r.lastInsertRowid));
}));

router.patch('/catalog/:id', requirePerm('catalog', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM install_catalog WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Позиция не найдена' });
  const parsed = itemFromBody(req.body || {}, row);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  const kind = req.body.kind !== undefined ? (req.body.kind === 'work' ? 'work' : 'material') : row.kind;
  await db.prepare(`
    UPDATE install_catalog SET kind=?, section=?, name=?, unit=?, price_cost=?, price_sell=?, price_work=?
    WHERE id=?`)
    .run(kind, v.section, v.name, v.unit, v.price_cost, v.price_sell, v.price_work, row.id);
  await audit(req.user.id, 'catalog.update', 'install_catalog', row.id, v.name);
  res.json(await db.prepare('SELECT * FROM install_catalog WHERE id = ?').get(row.id));
}));

router.delete('/catalog/:id', requirePerm('catalog', 'delete'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM install_catalog WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Позиция не найдена' });
  await db.prepare('DELETE FROM install_catalog WHERE id = ?').run(row.id);
  await audit(req.user.id, 'catalog.delete', 'install_catalog', row.id, row.name);
  res.json({ ok: true });
}));

module.exports = router;
