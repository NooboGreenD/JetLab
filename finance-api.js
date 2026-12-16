/**
 * JetLab — API бухгалтерии: приход/расход по категориям, связи со
 * сделками и монтажными проектами, сводка за период, экспорт CSV.
 *
 * Права: просмотр/создание/правка — admin и manager; удаление — admin.
 */
const express = require('express');
const { db, FINANCE_CATEGORIES, audit } = require('./db');
const { requirePerm } = require('./permissions');

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const router = express.Router();

const today = () => new Date().toISOString().slice(0, 10);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function intAmount(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.round(n) !== n || n <= 0 || n > 1_000_000_000) return null;
  return n;
}

/** Разбор фильтров списка: от/до (включительно), тип, поиск. */
function parseFilters(req) {
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  const type = String(req.query.type || '').trim();
  const q = String(req.query.q || '').trim();
  return {
    from: DATE_RE.test(from) ? from : null,
    to: DATE_RE.test(to) ? to : null,
    type: type === 'income' || type === 'expense' ? type : null,
    q,
  };
}

function whereClause(f) {
  const parts = [];
  const args = [];
  if (f.from) { parts.push('t.date >= ?'); args.push(f.from); }
  if (f.to) { parts.push('t.date <= ?'); args.push(f.to); }
  if (f.type) { parts.push('t.type = ?'); args.push(f.type); }
  // q (поиск) не уходит в SQL: SQLite LIKE регистрозависим для кириллицы —
  // фильтруем строки на стороне JS, чтобы поведение не зависело от драйвера.
  return { sql: parts.length ? ' WHERE ' + parts.join(' AND ') : '', args };
}

const matchesQuery = (r, q) => !q
  || String(r.category || '').toLowerCase().includes(q)
  || String(r.comment || '').toLowerCase().includes(q)
  || String(r.project_title || '').toLowerCase().includes(q)
  || String(r.deal_title || '').toLowerCase().includes(q);

/** Сводка: доход, расход, прибыль и разбивка по категориям за период. */
async function summarize(f) {
  const { sql, args } = whereClause({ ...f, type: null }); // тип не фильтруем: нужен и доход, и расход
  const totals = await db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN type='income' THEN amount END),0) income,
            COALESCE(SUM(CASE WHEN type='expense' THEN amount END),0) expense
     FROM finance_transactions t${sql}`
  ).get(...args);
  const byCategory = await db.prepare(
    `SELECT type, category, SUM(amount) total, COUNT(*) cnt
     FROM finance_transactions t${sql}
     GROUP BY type, category ORDER BY type, total DESC`
  ).all(...args);
  return {
    income: totals.income || 0,
    expense: totals.expense || 0,
    profit: (totals.income || 0) - (totals.expense || 0),
    by_category: byCategory,
  };
}

/* ---------- операции ---------- */
router.get('/transactions', requirePerm('finance', 'view'), ah(async (req, res) => {
  const f = parseFilters(req);
  const { sql, args } = whereClause(f);
  const rows = await db.prepare(`
    SELECT t.*, u.full_name AS created_by_name,
           p.title AS project_title, d.title AS deal_title
    FROM finance_transactions t
    LEFT JOIN users u ON u.id = t.created_by
    LEFT JOIN install_projects p ON p.id = t.project_id
    LEFT JOIN deals d ON d.id = t.deal_id
    ${sql}
    ORDER BY t.date DESC, t.id DESC
    LIMIT 1000`).all(...args);
  const q = f.q.toLowerCase();
  res.json({
    rows: q ? rows.filter((r) => matchesQuery(r, q)) : rows,
    totals: await summarize(f),
    categories: FINANCE_CATEGORIES,
  });
}));

router.post('/transactions', requirePerm('finance', 'create'), ah(async (req, res) => {
  const b = req.body || {};
  const type = b.type === 'income' || b.type === 'expense' ? b.type : null;
  if (!type) return res.status(400).json({ error: 'Тип: income или expense' });
  const amount = intAmount(b.amount);
  if (amount == null) return res.status(400).json({ error: 'Сумма — положительное целое число' });
  const date = DATE_RE.test(String(b.date || '')) ? String(b.date) : today();
  const category = String(b.category || '').trim().slice(0, 120);
  const comment = String(b.comment || '').trim().slice(0, 1000);
  const dealId = Number(b.deal_id) > 0 ? Number(b.deal_id) : null;
  const projectId = Number(b.project_id) > 0 ? Number(b.project_id) : null;

  if (dealId && !(await db.prepare('SELECT id FROM deals WHERE id = ?').get(dealId))) {
    return res.status(400).json({ error: 'Сделка не найдена' });
  }
  if (projectId && !(await db.prepare('SELECT id FROM install_projects WHERE id = ?').get(projectId))) {
    return res.status(400).json({ error: 'Проект не найден' });
  }

  const r = await db.prepare(`
    INSERT INTO finance_transactions (type, category, amount, date, comment, deal_id, project_id, created_by)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(type, category, amount, date, comment, dealId, projectId, req.user.id);
  await audit(req.user.id, 'finance.create', 'finance', r.lastInsertRowid,
    `${type === 'income' ? 'Приход' : 'Расход'} ${amount} ₽ · ${category}`);
  const row = await db.prepare('SELECT * FROM finance_transactions WHERE id = ?').get(r.lastInsertRowid);
  res.json(row);
}));

router.patch('/transactions/:id', requirePerm('finance', 'update'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM finance_transactions WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Операция не найдена' });
  const b = req.body || {};
  const next = {
    type: b.type !== undefined ? (b.type === 'income' || b.type === 'expense' ? b.type : null) : row.type,
    category: b.category !== undefined ? String(b.category || '').trim().slice(0, 120) : row.category,
    amount: b.amount !== undefined ? intAmount(b.amount) : row.amount,
    date: b.date !== undefined ? (DATE_RE.test(String(b.date || '')) ? String(b.date) : null) : row.date,
    comment: b.comment !== undefined ? String(b.comment || '').trim().slice(0, 1000) : row.comment,
    deal_id: b.deal_id !== undefined ? (Number(b.deal_id) > 0 ? Number(b.deal_id) : null) : row.deal_id,
    project_id: b.project_id !== undefined ? (Number(b.project_id) > 0 ? Number(b.project_id) : null) : row.project_id,
  };
  if (!next.type) return res.status(400).json({ error: 'Тип: income или expense' });
  if (next.amount == null) return res.status(400).json({ error: 'Сумма — положительное целое число' });
  if (!next.date) return res.status(400).json({ error: 'Дата в формате ГГГГ-ММ-ДД' });

  await db.prepare(`
    UPDATE finance_transactions SET type=?, category=?, amount=?, date=?, comment=?, deal_id=?, project_id=?
    WHERE id=?`)
    .run(next.type, next.category, next.amount, next.date, next.comment, next.deal_id, next.project_id, row.id);
  await audit(req.user.id, 'finance.update', 'finance', row.id,
    `${next.type === 'income' ? 'Приход' : 'Расход'} ${next.amount} ₽ · ${next.category}`);
  res.json(await db.prepare('SELECT * FROM finance_transactions WHERE id = ?').get(row.id));
}));

router.delete('/transactions/:id', requirePerm('finance', 'delete'), ah(async (req, res) => {
  const row = await db.prepare('SELECT * FROM finance_transactions WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Операция не найдена' });
  await db.prepare('DELETE FROM finance_transactions WHERE id = ?').run(row.id);
  await audit(req.user.id, 'finance.delete', 'finance', row.id,
    `${row.type === 'income' ? 'Приход' : 'Расход'} ${row.amount} ₽ · ${row.category}`);
  res.json({ ok: true });
}));

/* ---------- экспорт CSV ---------- */
router.get('/export.csv', requirePerm('finance', 'export'), ah(async (req, res) => {
  const f = parseFilters(req);
  const { sql, args } = whereClause(f);
  const rows = await db.prepare(`
    SELECT t.*, p.title AS project_title, d.title AS deal_title
    FROM finance_transactions t
    LEFT JOIN install_projects p ON p.id = t.project_id
    LEFT JOIN deals d ON d.id = t.deal_id
    ${sql}
    ORDER BY t.date, t.id`).all(...args);
  const q = f.q.toLowerCase();
  const filtered = q ? rows.filter((r) => matchesQuery(r, q)) : rows;
  const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const head = ['Дата', 'Тип', 'Категория', 'Сумма, ₽', 'Комментарий', 'Проект', 'Сделка'];
  const lines = [head.map(esc).join(';')];
  for (const r of filtered) {
    lines.push([
      r.date, r.type === 'income' ? 'Приход' : 'Расход', r.category, r.amount,
      r.comment, r.project_title || '', r.deal_title || '',
    ].map(esc).join(';'));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="jetlab-finance.csv"');
  res.send('\ufeff' + lines.join('\r\n'));
}));

module.exports = router;
