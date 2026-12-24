/**
 * Интеграционный тест API: поднимает сервер на свободном порту
 * со временной БД и проверяет авторизацию, роли и полный цикл CRM.
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PORT = process.env.API_TEST_PORT || 3211;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jetlab-test-'));

let failed = 0;
function check(name, cond, extra) {
  console.log((cond ? '  ✓ ' : '  ✗ ') + name + (cond ? '' : (extra ? `  [${extra}]` : '')));
  if (!cond) failed++;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(method, url, { token, body, headers: extra } = {}) {
  const headers = Object.assign({}, extra || {});
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('json')) data = await res.json().catch(() => null);
  else data = await res.text();
  return { status: res.status, data, headers: Object.fromEntries(res.headers.entries()) };
}

async function main() {
  // Имитируем существующую БД прошлой версии: role с CHECK-ограничением
  // (до итерации И0) и одна строка данных — миграция v2 должна снять
  // ограничение и сохранить сотрудника.
  const crypto = require('crypto');
  const Database = require('better-sqlite3');
  const oldDb = new Database(path.join(DATA_DIR, 'jetlab.db'));
  // пароль — тот же, что передаётся серверу в JETLAB_ADMIN_PASSWORD
  const salt = crypto.randomBytes(16).toString('hex');
  const adminHash = crypto.scryptSync('admin-test-99', salt, 64).toString('hex');
  oldDb.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'manager' CHECK (role IN ('admin','manager')),
    full_name TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
  oldDb.prepare('INSERT INTO users (username, password_hash, salt, role, full_name) VALUES (?,?,?,?,?)')
    .run('admin', adminHash, salt, 'admin', 'Администратор из старой БД');
  oldDb.close();

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), JETLAB_DATA_DIR: DATA_DIR, JETLAB_ADMIN_PASSWORD: 'admin-test-99' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });

  // ждём готовности
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/api/content'); up = true; break; } catch { await wait(200); }
  }
  if (!up) {
    console.error('Сервер не поднялся:\n' + log);
    child.kill();
    process.exit(1);
  }

  try {
    console.log('\n== Авторизация и роли ==');
    let r = await req('POST', '/api/auth/login', { body: { username: 'admin', password: 'admin-test-99' } });
    check('вход админа', r.status === 200 && r.data.token && r.data.user.role === 'admin');
    const AT = r.data.token;

    r = await req('POST', '/api/auth/login', { body: { username: 'manager', password: 'manager2026' } });
    check('вход менеджера (создан при сиде)', r.status === 200 && r.data.user.role === 'manager');
    const MT = r.data.token;

    r = await req('POST', '/api/auth/login', { body: { username: 'admin', password: 'wrong' } });
    check('неверный пароль → 401', r.status === 401);

    r = await req('GET', '/api/auth/me', { token: MT });
    check('me возвращает профиль', r.status === 200 && r.data.username === 'manager');

    r = await req('GET', '/api/crm/stats');
    check('без токена → 401', r.status === 401);

    r = await req('PUT', '/api/admin/content', { token: MT, body: {} });
    check('менеджер не редактирует контент → 403', r.status === 403);
    r = await req('GET', '/api/crm/users', { token: MT });
    check('менеджер не видит список сотрудников → 403', r.status === 403);
    r = await req('GET', '/api/crm/audit', { token: MT });
    check('менеджер не видит журнал → 403', r.status === 403);
    r = await req('DELETE', '/api/crm/clients/1', { token: MT });
    check('менеджер не удаляет клиентов → 403', r.status === 403);

    console.log('\n== Демо-данные ==');
    r = await req('GET', '/api/crm/clients', { token: MT });
    check('клиенты засеяны', r.status === 200 && r.data.length >= 8, `got ${r.data.length}`);
    r = await req('GET', '/api/crm/deals', { token: MT });
    check('сделки засеяны', r.status === 200 && r.data.length >= 10, `got ${r.data.length}`);
    r = await req('GET', '/api/crm/stats', { token: MT });
    check('воронка из 6 стадий', r.status === 200 && r.data.funnel.length === 6);
    check('владельцы для фильтров', Array.isArray(r.data.owners) && r.data.owners.length >= 2);
    check('клиентов в базе ≥ 8', r.status === 200 && r.data.clients_total >= 8, `got ${r.data.clients_total}`);

    console.log('\n== Полный цикл CRM ==');
    r = await req('POST', '/api/crm/clients', { token: MT, body: { name: 'Интегро Клиент', phone: '+7 900 111-22-33', source: 'тест' } });
    check('создание клиента', r.status === 200 && r.data.id);
    const CID = r.data.id;

    r = await req('POST', '/api/crm/deals', { token: MT, body: { client_id: CID, title: 'Интегро сделка', amount: 5000, stage: 'new' } });
    check('создание сделки', r.status === 200 && r.data.stage === 'new');
    const DID = r.data.id;

    r = await req('PATCH', `/api/crm/deals/${DID}`, { token: MT, body: { stage: 'work' } });
    check('перенос стадии new → work', r.status === 200 && r.data.stage === 'work');

    r = await req('GET', `/api/crm/deals/${DID}/history`, { token: MT });
    check('история стадий записана (2 события)', r.status === 200 && r.data.length === 2);

    r = await req('POST', '/api/crm/activities', { token: MT, body: { client_id: CID, kind: 'task', text: 'Позвонить', due_date: '2026-12-05' } });
    check('создание задачи', r.status === 200 && r.data.kind === 'task');
    const AID = r.data.id;
    r = await req('PATCH', `/api/crm/activities/${AID}`, { token: MT, body: { done: true } });
    check('выполнение задачи', r.status === 200 && r.data.done === 1);

    r = await req('GET', '/api/crm/activities?filter=done', { token: MT });
    check('фильтр выполненных', r.status === 200 && r.data.some((a) => a.id === AID));

    console.log('\n== Заявка → лид ==');
    const phone = '+7 900 111-22-33'; // уже существующий клиент
    r = await req('POST', '/api/requests', { body: { name: 'Интегро Клиент', phone, service: 'Принтер', message: 'Не печатает' } });
    check('заявка принята', r.status === 200 && r.data.ok === true);
    r = await req('GET', '/api/admin/requests', { token: MT });
    const leadReq = r.data[0];
    check('заявка в админке со связью', r.status === 200 && leadReq.client_id && leadReq.deal_id && leadReq.deal_stage === 'new');
    r = await req('GET', '/api/crm/clients/' + CID, { token: MT });
    check('клиент не задвоился, сделка-лид добавлена', r.status === 200 && r.data.deals.some((d) => d.request_id));

    r = await req('POST', '/api/requests', { body: { name: '', phone: '' } });
    check('валидация заявки → 400', r.status === 400);

    console.log('\n== Бухгалтерия ==');
    r = await req('GET', '/api/install/catalog', { token: MT });
    check('справочник смет засеян (≥ 40 позиций)', r.status === 200 && r.data.length >= 40, `got ${r.data.length}`);

    r = await req('POST', '/api/finance/transactions', { token: MT, body: { type: 'expense', category: 'Запчасти и материалы', amount: 1500, date: '2026-11-30', comment: 'Кабель UTP' } });
    check('создание расхода менеджером', r.status === 200 && r.data.id);
    const FIN1 = r.data.id;
    r = await req('POST', '/api/finance/transactions', { token: MT, body: { type: 'income', category: 'Монтаж', amount: 5000, date: '2026-11-30' } });
    check('создание прихода', r.status === 200 && r.data.type === 'income');
    const FIN2 = r.data.id;

    r = await req('GET', '/api/finance/transactions?from=2026-11-30&to=2026-11-30', { token: MT });
    check('сводка за период: доход 5000 / расход 1500 / прибыль 3500',
      r.status === 200 && r.data.totals.income === 5000 && r.data.totals.expense === 1500 && r.data.totals.profit === 3500,
      JSON.stringify(r.data.totals && { i: r.data.totals.income, e: r.data.totals.expense }));
    check('строки операций вернулись', r.data.rows.length === 2, `got ${r.data.rows.length}`);
    check('категории-подсказки отданы клиенту', Array.isArray(r.data.categories.income));

    r = await req('POST', '/api/finance/transactions', { token: MT, body: { type: 'weird', amount: 100 } });
    check('невалидный тип операции → 400', r.status === 400);
    r = await req('POST', '/api/finance/transactions', { token: MT, body: { type: 'income', amount: -5 } });
    check('отрицательная сумма → 400', r.status === 400);

    r = await req('PATCH', `/api/finance/transactions/${FIN1}`, { token: MT, body: { amount: 2000 } });
    check('правка суммы операции', r.status === 200 && r.data.amount === 2000);

    r = await req('DELETE', `/api/finance/transactions/${FIN1}`, { token: MT });
    check('менеджер не удаляет операции → 403', r.status === 403);

    r = await req('GET', '/api/finance/export.csv', { token: MT });
    check('CSV-экспорт бухгалтерии', r.status === 200 && String(r.data).includes('Запчасти и материалы'));

    console.log('\n== Монтажные проекты и сметы ==');
    r = await req('POST', '/api/install/projects', { token: MT, body: { title: '', kind: 'video' } });
    check('проект без названия → 400', r.status === 400);
    r = await req('POST', '/api/install/projects', { token: MT, body: { title: 'Видеонаблюдение склад', kind: 'video', client_id: CID, address: 'Псков, ул. Складская, 1', status: 'work' } });
    check('создание проекта', r.status === 200 && r.data.id && r.data.status === 'work');
    const PID = r.data.id;

    r = await req('POST', `/api/install/projects/${PID}/items`, { token: MT, body: { section: 'Работы', name: 'Монтаж уличной камеры', unit: 'точка', qty: 4, price_work: 800 } });
    check('позиция: работы', r.status === 200 && r.data.price_work === 800);
    r = await req('POST', `/api/install/projects/${PID}/items`, { token: MT, body: { section: 'Оборудование', name: 'Камера IP', unit: 'шт', qty: 4, price_cost: 2500, price_sell: 3500 } });
    check('позиция: оборудование', r.status === 200);
    r = await req('POST', `/api/install/projects/${PID}/items`, { token: MT, body: { section: 'Оборудование', name: 'Видеорегистратор', unit: 'шт', qty: 1, price_cost: 4500, price_sell: 6000 } });
    check('позиция: регистратор', r.status === 200);
    r = await req('POST', `/api/install/projects/${PID}/items`, { token: MT, body: { section: 'Работы', name: 'Некорректная', qty: 0 } });
    check('кол-во 0 → 400', r.status === 400);

    r = await req('GET', `/api/install/projects/${PID}`, { token: MT });
    check('итоги сметы: клиент 23200 / расход 14500 / прибыль 8700',
      r.status === 200 && r.data.totals.total_client === 23200 && r.data.totals.total_cost === 14500 && r.data.totals.total_profit === 8700,
      JSON.stringify(r.data.totals));
    check('3 позиции в проекте', r.data.items.length === 3);
    check('имя клиента подтянуто', r.data.client_name === 'Интегро Клиент');

    r = await req('POST', '/api/finance/transactions', { token: MT, body: { type: 'income', category: 'Монтаж', amount: 23200, date: '2026-11-30', project_id: PID } });
    check('приход со связью с проектом', r.status === 200 && r.data.project_id === PID);

    r = await req('GET', `/api/install/projects/${PID}`, { token: MT });
    check('операция видна в карточке проекта', r.data.transactions.length === 1 && r.data.transactions[0].amount === 23200);

    r = await req('GET', `/api/install/projects/${PID}/export.csv`, { token: MT });
    check('экспорт сметы CSV', r.status === 200 && String(r.data).includes('Смета для клиента') && String(r.data).includes('23200'));

    r = await req('GET', '/api/install/projects?status=work&q=склад', { token: MT });
    check('фильтр списка проектов', r.status === 200 && r.data.length === 1 && r.data[0].id === PID && r.data[0].total_client === 23200);

    r = await req('GET', '/api/install/catalog?q=камер', { token: MT });
    check('поиск по справочнику', r.status === 200 && r.data.some((c) => c.name.includes('Камера уличная')));
    r = await req('POST', '/api/install/catalog', { token: MT, body: { kind: 'work', section: 'Прочее', name: 'Выезд на объект', unit: 'выезд', price_work: 500 } });
    check('добавление позиции в справочник', r.status === 200 && r.data.id);
    const CAT1 = r.data.id;
    r = await req('DELETE', `/api/install/catalog/${CAT1}`, { token: MT });
    check('менеджер не удаляет из справочника → 403', r.status === 403);
    r = await req('DELETE', `/api/install/catalog/${CAT1}`, { token: AT });
    check('админ удаляет из справочника', r.status === 200);

    r = await req('PATCH', `/api/install/projects/${PID}`, { token: MT, body: { status: 'done' } });
    check('смена статуса проекта', r.status === 200 && r.data.status === 'done');
    r = await req('PATCH', `/api/install/projects/${PID}`, { token: MT, body: { status: 'alien' } });
    check('неизвестный статус → 400', r.status === 400);

    r = await req('DELETE', `/api/install/projects/${PID}`, { token: MT });
    check('менеджер не удаляет проекты → 403', r.status === 403);
    r = await req('DELETE', `/api/install/projects/${PID}`, { token: AT });
    check('админ удаляет проект', r.status === 200);
    r = await req('GET', `/api/install/projects/${PID}`, { token: AT });
    check('удалённый проект → 404', r.status === 404);
    r = await req('GET', '/api/finance/transactions', { token: AT });
    const linked = r.data.rows.find((t) => t.amount === 23200);
    check('связь операции с проектом обнулена (ON DELETE SET NULL)', !!linked && linked.project_id == null);

    console.log('\n== Внутренний чат ==');
    r = await req('GET', '/api/chat/members', { token: MT });
    check('список сотрудников для @упоминаний', r.status === 200 && r.data.length >= 2
      && r.data.some((u) => u.name.includes('Менеджер')) && r.data.every((u) => u.id && u.name));

    r = await req('GET', '/api/chat/messages', { token: MT });
    check('история пуста', r.status === 200 && r.data.messages.length === 0 && r.data.has_more === false);

    r = await req('POST', '/api/chat/messages', { token: MT, body: { text: '   ' } });
    check('пустое сообщение → 400', r.status === 400);

    r = await req('POST', '/api/chat/messages', { token: MT, body: { text: 'Привет, **все**!' } });
    check('отправка сообщения', r.status === 200 && r.data.id && String(r.data.user_name).includes('Менеджер'), `got ${r.data.user_name}`);
    const M1 = r.data.id;

    const png1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    r = await req('POST', '/api/chat/messages', { token: MT, body: { text: 'Скан чека', files: [{ name: 'чек.png', mime: 'image/png', data: png1 }] } });
    check('сообщение с вложением', r.status === 200 && r.data.attachments.length === 1 && r.data.attachments[0].filename === 'чек.png');
    const M2 = r.data.id;
    const CHATATT = r.data.attachments[0].id;

    r = await req('POST', '/api/chat/messages', { token: MT, body: { text: 'x', files: [{ name: 'virus.exe', mime: 'application/x-msdownload', data: png1 }] } });
    check('недопустимый тип файла → 400', r.status === 400);
    r = await req('POST', '/api/chat/messages', { token: MT, body: { text: 'x', files: [{ name: 'big.png', mime: 'image/png', data: 'A'.repeat(4.2 * 1024 * 1024) }] } });
    check('файл > 3 МБ → 400', r.status === 400);

    r = await req('GET', '/api/chat/attachments/' + CHATATT, { token: MT });
    check('скачивание вложения', r.status === 200);

    r = await req('GET', '/api/chat/messages', { token: AT });
    check('админ видит историю (2)', r.status === 200 && r.data.messages.length === 2, `got ${r.data.messages.length}`);
    check('формат исходный сохранён (**…**)', r.data.messages.some((m) => m.text.includes('**все**')));

    r = await req('PATCH', '/api/chat/messages/' + M1, { token: AT, body: { text: 'Хак' } });
    check('чужое сообщение не редактируется → 403', r.status === 403);
    r = await req('PATCH', '/api/chat/messages/' + M1, { token: MT, body: { text: 'Привет, **все**! (обновлено)' } });
    check('автор редактирует + отметка edited', r.status === 200 && r.data.edited === true);

    r = await req('POST', '/api/chat/messages', { token: AT, body: { text: 'От админа' } });
    const M3 = r.data.id;
    r = await req('DELETE', '/api/chat/messages/' + M3, { token: MT });
    check('чужое сообщение не удаляется → 403', r.status === 403);

    r = await req('POST', '/api/chat/read', { token: MT });
    check('отметка «прочитано»', r.status === 200 && r.data.ok === true);
    r = await req('GET', '/api/chat/unread', { token: MT });
    check('непрочитанного нет (до новых)', r.status === 200 && r.data.count === 0, `got ${r.data.count}`);
    r = await req('POST', '/api/chat/messages', { token: AT, body: { text: 'Новое после прочтения' } });
    const M4 = r.data.id;
    r = await req('GET', '/api/chat/unread', { token: MT });
    check('непрочитанное: +1 от админа', r.status === 200 && r.data.count === 1, `got ${r.data.count}`);
    r = await req('GET', '/api/chat/unread', { token: AT });
    check('у автора без отметки —0', r.status === 200 && r.data.count === 0);

    r = await req('DELETE', '/api/chat/messages/' + M2, { token: MT });
    check('автор удаляет своё сообщение', r.status === 200);
    r = await req('GET', '/api/chat/attachments/' + CHATATT, { token: MT });
    check('файл вложения удалён вместе с сообщением → 404', r.status === 404);
    r = await req('DELETE', '/api/chat/messages/' + M4, { token: AT });
    check('админ удаляет своё', r.status === 200);

    r = await req('GET', '/api/chat/messages', { token: MT });
    check('остались M1 и M3', r.data.messages.length === 2, `got ${r.data.messages.length}`);

    console.log('\n== Сотрудники ==');
    r = await req('POST', '/api/crm/users', { token: AT, body: { username: 'sidorov', password: 'pass12345', role: 'manager', full_name: 'Сидоров' } });
    check('создание сотрудника', r.status === 200 && r.data.username === 'sidorov');
    r = await req('POST', '/api/crm/users', { token: AT, body: { username: 'sidorov', password: 'pass12345', role: 'manager' } });
    check('дубликат логина → 400', r.status === 400);
    r = await req('POST', '/api/auth/login', { body: { username: 'sidorov', password: 'pass12345' } });
    check('вход нового сотрудника', r.status === 200);
    const ST = r.data.token;
    r = await req('GET', '/api/crm/clients', { token: ST });
    check('новый сотрудник видит CRM', r.status === 200 && r.data.length > 0);

    r = await req('GET', '/api/crm/users', { token: AT });
    const sidorov = r.data.find((u) => u.username === 'sidorov');
    r = await req('PATCH', '/api/crm/users/' + sidorov.id, { token: AT, body: { active: false } });
    check('отключение сотрудника', r.status === 200 && r.data.active === 0);
    r = await req('POST', '/api/auth/login', { body: { username: 'sidorov', password: 'pass12345' } });
    check('отключённый не входит → 401', r.status === 401);

    console.log('\n== Смена пароля ==');
    r = await req('PUT', '/api/admin/password', { token: AT, body: { currentPassword: 'wrong', newPassword: 'abcdef' } });
    check('неверный текущий → 400', r.status === 400);
    r = await req('PUT', '/api/admin/password', { token: AT, body: { currentPassword: 'admin-test-99', newPassword: 'admin-test-99' } });
    check('смена пароля', r.status === 200);
    r = await req('GET', '/api/auth/me', { token: AT });
    check('старая сессия отозвана → 401', r.status === 401);
    r = await req('POST', '/api/auth/login', { body: { username: 'admin', password: 'admin-test-99' } });
    check('повторный вход тем же паролем', r.status === 200);
    const AT2 = r.data.token;

    console.log('\n== Контент, экспорт, аудит ==');
    r = await req('GET', '/api/content');
    check('публичный контент', r.status === 200 && r.data.settings.siteName === 'JetLab');
    check('оферта в контенте (страница /offer, правится в админке)',
      r.status === 200 && r.data.offer && typeof r.data.offer.text === 'string'
      && r.data.offer.text.includes('ПУБЛИЧНАЯ ОФЕРТА'),
      JSON.stringify(Object.keys(r.data)).slice(0, 200));
    check('копирайт в подвале контента', !!(r.data.footer && r.data.footer.text && r.data.footer.text.includes('©')));
    r = await req('GET', '/');
    check('главная отдаётся со счётчиком Яндекс.Метрики',
      r.status === 200 && typeof r.data === 'string' && r.data.includes('mc.yandex.ru/metrika/tag.js?id=115547344'),
      String(r.status));
    r = await req('GET', '/robots.txt');
    check('robots.txt отдаётся в корне сайта',
      r.status === 200 && typeof r.data === 'string'
      && r.data.includes('User-agent: Yandex') && r.data.includes('User-agent: *')
      && r.data.includes('Disallow: /admin') && r.data.includes('Disallow: /api/'),
      String(r.status));
    r = await req('GET', '/offer');
    check('страница /offer открывается',
      r.status === 200 && typeof r.data === 'string' && r.data.includes('Публичная оферта'), String(r.status));
    check('оферта: 152-ФЗ и персональные данные',
      typeof r.data === 'string' && r.data.includes('152-ФЗ') && r.data.includes('персональных данных'));
    check('оферта: пользовательское соглашение и ст. 437 ГК РФ',
      typeof r.data === 'string' && r.data.includes('пользовательское соглашение') && r.data.includes('437'));
    check('страница /offer: счётчик Яндекс.Метрики',
      typeof r.data === 'string' && r.data.includes('mc.yandex.ru/metrika/tag.js?id=115547344'));
    check('оферта: актуальные контакты (Народная 23/17, +7-911-692-50-75, gmail)',
      typeof r.data === 'string' && r.data.includes('Народная, 23/17')
      && r.data.includes('+7-911-692-50-75') && r.data.includes('jetlabpskov@gmail.com')
      && r.data.includes('yandex.ru/maps/-/CXh3nPzL')
      && !r.data.includes('Некрасова') && !r.data.includes('info@jetlab-pskov.ru'));
    r = await req('GET', '/api/content');
    check('настройки сайта: новые контакты',
      r.status === 200 && r.data.settings.phone === '+7-911-692-50-75'
      && r.data.settings.email === 'jetlabpskov@gmail.com'
      && r.data.settings.address === 'г. Псков, ул. Народная, 23/17'
      && r.data.settings.phoneHref === '+79116925075',
      JSON.stringify(r.data.settings).slice(0, 200));
    r = await req('GET', '/api/admin/content', { token: AT2 });
    check('контент для админа', r.status === 200 && r.data.hero);
    r.data.hero.title = 'Тест-заголовок';
    r = await req('PUT', '/api/admin/content', { token: AT2, body: r.data });
    check('сохранение контента', r.status === 200);
    r = await req('GET', '/api/content');
    check('контент обновился публично', r.data.hero.title === 'Тест-заголовок');
    r = await req('GET', '/api/crm/clients/export.csv', { token: AT2 });
    check('CSV-экспорт клиентов', r.status === 200 && String(r.data).includes('Интегро Клиент'));
    r = await req('GET', '/api/crm/audit', { token: AT2 });
    check('журнал пишется', r.status === 200 && r.data.some((a) => a.action === 'content.save'));

    r = await req('GET', '/api/crm/clients/99999', { token: AT2 });
    check('несуществующий клиент → 404', r.status === 404);
    r = await req('GET', '/api/nope');
    check('неизвестный API → 404', r.status === 404);

    console.log('\n== Роли и права (матрица доступа) ==');
    r = await req('GET', '/api/crm/roles', { token: AT2 });
    check('справочник ролей: 13 ролей', r.status === 200 && r.data.roles.length === 13,
      `got ${r.data.roles && r.data.roles.length}`);
    check('матрица прав: 15 модулей (crm,repair,field,install,catalog,requests,site,finance,staff,audit,content,chat,support,mail,settings)',
      r.status === 200 && r.data.matrix.length === 15,
      `got ${r.data.matrix && r.data.matrix.length}`);
    r = await req('GET', '/api/crm/users', { token: AT2 });
    check('миграция старой БД: данные сохранены, CHECK снят',
      r.status === 200 && r.data.some((u) => u.username === 'admin' && u.full_name === 'Администратор из старой БД'),
      `got ${r.status}`);

    r = await req('GET', '/api/crm/roles', { token: AT2 });
    const mgrRole = r.data.roles.find((x) => x.code === 'manager');
    check('роль manager: рабочие права без удаления',
      !!mgrRole && mgrRole.permissions.includes('crm.view') && !mgrRole.permissions.includes('crm.delete'));

    r = await req('GET', '/api/crm/roles', { token: MT });
    check('менеджер не видит роли → 403', r.status === 403);
    r = await req('PATCH', '/api/crm/roles/manager', { token: MT, body: { permissions: ['*'] } });
    check('менеджер не редактирует права → 403', r.status === 403);

    // права работают «вживую»: выдали finance.delete менеджеру — он сразу применяется
    r = await req('PATCH', '/api/crm/roles/manager', { token: AT2,
      body: { permissions: [...mgrRole.permissions, 'finance.delete'] } });
    check('админ выдал finance.delete менеджеру', r.status === 200);
    r = await req('DELETE', `/api/finance/transactions/${FIN2}`, { token: MT });
    check('с новым правом менеджер удаляет операцию', r.status === 200, String(r.status));
    r = await req('PATCH', '/api/crm/roles/manager', { token: AT2, body: { permissions: mgrRole.permissions } });
    check('права менеджера возвращены', r.status === 200);
    r = await req('POST', '/api/finance/transactions', { token: MT,
      body: { type: 'income', category: 'Монтаж', amount: 777, date: '2026-11-30' } });
    const FIN3 = r.data && r.data.id;
    r = await req('DELETE', `/api/finance/transactions/${FIN3}`, { token: MT });
    check('после возврата прав — снова 403', r.status === 403, String(r.status));

    r = await req('GET', '/api/crm/audit', { token: AT2 });
    check('смена прав записана в журнал', r.status === 200 && r.data.some((a) => a.action === 'role.update'));

    // ограничение role IN ('admin','manager') снято миграцией И0
    r = await req('POST', '/api/crm/users', { token: AT2,
      body: { username: 'buh1', password: 'pass12345', role: 'accountant', full_name: 'Бухгалтер' } });
    check('сотрудник с ролью accountant создаётся', r.status === 200 && r.data.role === 'accountant',
      JSON.stringify(r.data && r.data.error ? r.data.error : r.data));
    const BUID = r.data && r.data.id;
    r = await req('POST', '/api/crm/users', { token: AT2,
      body: { username: 'ghost1', password: 'pass12345', role: 'ghost' } });
    check('неизвестная роль → 400', r.status === 400);
    r = await req('DELETE', `/api/crm/users/${BUID}`, { token: AT2 });
    check('сотрудник с новой ролью удаляется', r.status === 200);

    console.log('\n== Сервисный центр (ремонт) ==');
    r = await req('GET', '/api/repair/orders', { token: MT });
    check('список ремонтов: 12 статусов и права менеджера',
      r.status === 200 && r.data.statuses.length === 12 && r.data.rights.create === true,
      `st=${r.data.statuses && r.data.statuses.length}`);
    const STNEW = (r.data.statuses.find((x) => x.code === 'new') || {}).id;
    const STDIAG = (r.data.statuses.find((x) => x.code === 'diagnosis') || {}).id;
    check('статусы: new и diagnosis в справочнике', !!STNEW && !!STDIAG);

    r = await req('POST', '/api/repair/orders', { token: MT, body: {
      client_id: CID, unit_type: 'Принтер', manufacturer: 'HP', model: 'LaserJet M404',
      serial: 'SN-777', complaint: 'Не печатает, полосы при печати',
    } });
    check('создание заказа: номер Р-0001, статус new',
      r.status === 200 && r.data.number === 'Р-0001' && r.data.status === 'new',
      JSON.stringify(r.data && r.data.number ? r.data.number : r.data));
    check('событие «зарегистрировано» в таймлайне',
      r.data.events.length >= 1 && r.data.events[0].kind === 'create');
    const ROID = r.data.id;

    r = await req('POST', '/api/repair/orders', { token: MT, body: { unit_type: 'ПК' } });
    check('заказ без клиента → 400', r.status === 400);
    r = await req('POST', '/api/repair/orders', { token: MT, body: { client_id: CID, status: 'alien' } });
    check('заказ с неизвестным статусом → 400', r.status === 400);

    r = await req('PATCH', '/api/repair/orders/' + ROID, { token: MT,
      body: { diagnosis: 'Заменён фотобарабан, прогон теста', status: 'diagnosis' } });
    check('диагностика и смена статуса',
      r.status === 200 && r.data.status === 'diagnosis' && r.data.diagnosis.includes('фотобарабан'));
    check('событие статуса from → to записано',
      r.data.events.some((e) => e.kind === 'status' && e.from_status === 'new' && e.to_status === 'diagnosis'));

    r = await req('PATCH', '/api/repair/orders/' + ROID, { token: MT, body: { status: 'alien' } });
    check('неизвестный статус → 400', r.status === 400);

    r = await req('GET', '/api/auth/me', { token: MT });
    const MID = r.data.id;
    r = await req('PATCH', '/api/repair/orders/' + ROID, { token: MT, body: { engineer_id: MID } });
    check('назначение инженера',
      r.status === 200 && r.data.engineer_id === MID && !!r.data.engineer_name, JSON.stringify(r.data && r.data.engineer_name));

    r = await req('POST', '/api/repair/orders/' + ROID + '/parts', { token: MT,
      body: { name: 'Фотобарабан', qty: 1, price: 4500 } });
    check('запчасть добавлена', r.status === 200 && r.data.id, String(r.status));
    const RP = r.data.id;
    r = await req('PATCH', '/api/repair/parts/' + RP, { token: MT, body: { price: 4700 } });
    check('цена запчасти обновлена', r.status === 200 && r.data.price === 4700);
    r = await req('POST', '/api/repair/orders/' + ROID + '/parts', { token: MT, body: { name: 'x' } });
    check('запчасть без названия → 400', r.status === 400);

    r = await req('POST', '/api/repair/orders/' + ROID + '/events', { token: MT,
      body: { kind: 'work', text: 'Фотобарабан заманен, тест печати ОК' } });
    check('запись хода работ', r.status === 200 && r.data.kind === 'work');
    r = await req('POST', '/api/repair/orders/' + ROID + '/events', { token: MT, body: { text: '' } });
    check('пустая запись → 400', r.status === 400);

    r = await req('GET', '/api/repair/orders/' + ROID, { token: MT });
    check('карточка: запчасти, сумма, события',
      r.status === 200 && r.data.parts.length === 1 && r.data.parts_total === 4700 && r.data.events.length >= 3,
      `parts=${r.data.parts && r.data.parts.length} ev=${r.data.events && r.data.events.length}`);

    r = await req('PATCH', '/api/repair/orders/' + ROID, { token: MT,
      body: { price: 6700, price_approved: true, warranty_until: '2027-05-30', due_date: '2026-12-10' } });
    check('стоимость, согласование и гарантия',
      r.status === 200 && r.data.price === 6700 && r.data.price_approved === 1
      && r.data.warranty_until === '2027-05-30' && r.data.due_date === '2026-12-10');
    r = await req('PATCH', '/api/repair/orders/' + ROID, { token: MT, body: { due_date: '30.12.2026' } });
    check('некорректный срок → 400', r.status === 400);

    // роль без прав на ремонт (accountant — только view)
    r = await req('POST', '/api/crm/users', { token: AT2,
      body: { username: 'buh2', password: 'pass12345', role: 'accountant', full_name: 'Бухгалтер' } });
    check('создан бухгалтер', r.status === 200);
    const BUID2 = r.data.id;
    r = await req('POST', '/api/auth/login', { body: { username: 'buh2', password: 'pass12345' } });
    const BT = r.data.token;
    r = await req('GET', '/api/repair/orders', { token: BT });
    check('бухгалтер видит список (view без create)', r.status === 200 && r.data.rights.create === false);
    r = await req('PATCH', '/api/repair/orders/' + ROID, { token: BT, body: { price: 1 } });
    check('бухгалтер не правит заказ → 403', r.status === 403);
    r = await req('POST', '/api/repair/statuses', { token: BT, body: { code: 'x1', name: 'X' } });
    check('бухгалтер не настраивает статусы → 403', r.status === 403);
    r = await req('DELETE', '/api/crm/users/' + BUID2, { token: AT2 });
    check('бухгалтер удалён', r.status === 200);

    // настройка статусов
    r = await req('POST', '/api/repair/statuses', { token: AT2,
      body: { code: 'wait_client', name: 'Ждём клиента', color: '#0ea5e9' } });
    check('новый статус создан (порядок 13)', r.status === 200 && r.data.sort_order === 13,
      JSON.stringify(r.data && r.data.sort_order !== undefined ? r.data.sort_order : r.data));
    const STID = r.data.id;
    r = await req('POST', '/api/repair/statuses', { token: AT2, body: { code: 'wait_client', name: 'Дубль' } });
    check('дубликат кода → 400', r.status === 400);
    r = await req('POST', '/api/repair/statuses', { token: AT2, body: { code: 'BAD CODE!', name: 'X' } });
    check('некорректный код → 400', r.status === 400);
    r = await req('PATCH', '/api/repair/statuses/' + STID, { token: AT2, body: { name: 'Ждём решение клиента' } });
    check('статус переименован', r.status === 200 && r.data.name === 'Ждём решение клиента');
    r = await req('PATCH', '/api/repair/statuses/' + STID, { token: AT2, body: { color: 'red' } });
    check('некорректный цвет → 400', r.status === 400);
    r = await req('DELETE', '/api/repair/statuses/' + STDIAG, { token: AT2 });
    check('используемый статус не удаляется → 400', r.status === 400, String(r.status));
    r = await req('DELETE', '/api/repair/statuses/' + STID, { token: AT2 });
    check('свободный статус удаляется', r.status === 200);

    // удаление заказа
    r = await req('DELETE', '/api/repair/orders/' + ROID, { token: MT });
    check('менеджер не удаляет заказ → 403', r.status === 403);
    r = await req('DELETE', '/api/repair/orders/' + ROID, { token: AT2 });
    check('админ удаляет заказ', r.status === 200);
    r = await req('GET', '/api/repair/orders/' + ROID, { token: AT2 });
    check('удалённый заказ → 404', r.status === 404);

    r = await req('GET', '/api/crm/audit', { token: AT2 });
    check('аудит: repair.create, repair.status, repair.status.create',
      r.data.some((a) => a.action === 'repair.create')
      && r.data.some((a) => a.action === 'repair.status')
      && r.data.some((a) => a.action === 'repair.status.create'));

    console.log('\n== Выездные работы (И2) ==');
    r = await req('GET', '/api/field/visits', { token: MT });
    check('список выездов: 5 статусов и права менеджера',
      r.status === 200 && r.data.statuses.length === 5 && r.data.rights.create === true,
      `st=${r.data.statuses && r.data.statuses.length}`);
    check('статусы — маршрут из ТЗ',
      r.status === 200
      && r.data.statuses.map((x) => x.code).join(',') === 'scheduled,on_way,on_site,done,cancelled',
      r.status === 200 ? r.data.statuses.map((x) => x.code).join(',') : String(r.status));

    r = await req('POST', '/api/field/visits', { token: MT, body: {
      client_id: CID, title: 'Обследование офиса', address: 'Псков, ул. Ленина, 5',
      planned_at: '2026-12-01 10:00',
    } });
    check('создание выезда: номер В-0001 и статус scheduled',
      r.status === 200 && r.data.number === 'В-0001' && r.data.status === 'scheduled'
      && r.data.status_name === 'Запланирован',
      JSON.stringify(r.data && r.data.number ? r.data.number + '/' + r.data.status : r.data));
    check('событие «создан» в таймлайне',
      r.data.events.length >= 1 && r.data.events[0].kind === 'create');
    const FVID = r.data.id;

    r = await req('POST', '/api/field/visits', { token: MT, body: { title: 'Без клиента' } });
    check('выезд без клиента → 400', r.status === 400);
    r = await req('POST', '/api/field/visits', { token: MT, body: { client_id: CID, status: 'alien' } });
    check('выезд с неизвестным статусом → 400', r.status === 400);
    r = await req('POST', '/api/field/visits', { token: MT, body: { client_id: CID, planned_at: '30.12.2026' } });
    check('некорректный плановый срок → 400', r.status === 400);

    r = await req('GET', '/api/field/visits/' + FVID, { token: MT });
    check('карточка: клиент, адрес, права на правку',
      r.status === 200 && r.data.client_name && r.data.address.includes('Ленина')
      && r.data.rights.update === true,
      JSON.stringify(r.data && r.data.error ? r.data.error : {}));

    r = await req('PATCH', '/api/field/visits/' + FVID, { token: MT,
      body: { title: 'Обследование офиса, 2 этаж', result: 'Осмотрели, согласовали монтаж' } });
    check('правка объекта и результата',
      r.status === 200 && r.data.title.includes('2 этаж') && r.data.result.includes('согласовали'));

    r = await req('PATCH', '/api/field/visits/' + FVID, { token: MT,
      body: { status: 'on_way', lat: 57.8, lng: 28.3 } });
    check('статус «В пути» + гео-метка',
      r.status === 200 && r.data.status === 'on_way' && r.data.closed_at === null,
      JSON.stringify(r.data && r.data.error ? r.data.error : r.data.status));
    const geoEv = (r.data.events || []).find((e) => e.kind === 'status' && e.to_status === 'on_way');
    check('событие статуса с координатами',
      !!geoEv && geoEv.lat === 57.8 && geoEv.lng === 28.3,
      JSON.stringify(geoEv ? { lat: geoEv.lat, lng: geoEv.lng } : null));

    r = await req('PATCH', '/api/field/visits/' + FVID, { token: MT, body: { status: 'on_site' } });
    check('статус «На месте»', r.status === 200 && r.data.status === 'on_site');
    r = await req('PATCH', '/api/field/visits/' + FVID, { token: MT, body: { status: 'alien' } });
    check('неизвестный статус → 400', r.status === 400);
    r = await req('PATCH', '/api/field/visits/' + FVID, { token: MT, body: { lat: 57 } });
    check('гео без пары координат → 400', r.status === 400, String(r.status));

    r = await req('POST', '/api/field/visits/' + FVID + '/events', { token: MT,
      body: { kind: 'work', text: 'Камеры размечены', lat: 57.801, lng: 28.31 } });
    check('запись хода работ с гео',
      r.status === 200 && r.data.kind === 'work' && r.data.lat === 57.801);
    r = await req('POST', '/api/field/visits/' + FVID + '/events', { token: MT, body: { text: '' } });
    check('пустая запись → 400', r.status === 400);

    // роль field_engineer: view/create/update, без delete
    r = await req('POST', '/api/crm/users', { token: AT2,
      body: { username: 'fieldeng1', password: 'pass12345', role: 'field_engineer', full_name: 'Выездной Инженер' } });
    check('создан выездной инженер', r.status === 200, String(r.status));
    const FENGID = r.data && r.data.id;
    r = await req('POST', '/api/auth/login', { body: { username: 'fieldeng1', password: 'pass12345' } });
    const FT = r.data.token;
    r = await req('PATCH', '/api/field/visits/' + FVID, { token: AT2, body: { engineer_id: FENGID } });
    check('выезд назначен инженеру',
      r.status === 200 && r.data.engineer_id === FENGID && !!r.data.engineer_name,
      JSON.stringify(r.data && r.data.engineer_name));

    r = await req('GET', '/api/field/visits?mine=1', { token: FT });
    check('инженер видит только свой выезд (mine=1)',
      r.status === 200 && r.data.visits.length === 1 && r.data.visits[0].id === FVID,
      `n=${r.data.visits && r.data.visits.length}`);
    r = await req('GET', '/api/field/visits?mine=1', { token: MT });
    check('менеджер (не назначен) в «мои» не видит',
      r.status === 200 && r.data.visits.length === 0,
      `n=${r.data.visits && r.data.visits.length}`);

    r = await req('PATCH', '/api/field/visits/' + FVID, { token: FT, body: { result: 'Работы выполнены' } });
    check('инженер правит результат (update)', r.status === 200 && r.data.result === 'Работы выполнены');
    r = await req('DELETE', '/api/field/visits/' + FVID, { token: FT });
    check('инженер не удаляет выезд → 403', r.status === 403);

    // завершение и запрет возврата в работу
    r = await req('PATCH', '/api/field/visits/' + FVID, { token: MT, body: { status: 'done' } });
    check('статус «Выполнен» закрывает выезд',
      r.status === 200 && r.data.status === 'done' && !!r.data.closed_at,
      JSON.stringify(r.data && r.data.closed_at !== undefined ? r.data.closed_at : r.data));
    r = await req('PATCH', '/api/field/visits/' + FVID, { token: MT, body: { status: 'scheduled' } });
    check('завершённый выезд не вернуть → 400', r.status === 400, String(r.status));
    r = await req('PATCH', '/api/field/visits/' + FVID, { token: FT, body: { result: 'правка после done' } });
    check('после done результат всё ещё правится', r.status === 200 && r.data.result === 'правка после done');

    r = await req('DELETE', '/api/crm/users/' + FENGID, { token: AT2 });
    check('выездной инженер удалён (выезд остаётся)', r.status === 200);
    r = await req('GET', '/api/field/visits/' + FVID, { token: AT2 });
    check('после удаления инженера выезд на месте, инженер снят',
      r.status === 200 && r.data.engineer_id === null);

    r = await req('DELETE', '/api/field/visits/' + FVID, { token: MT });
    check('менеджер не удаляет выезд → 403', r.status === 403);
    r = await req('DELETE', '/api/field/visits/' + FVID, { token: AT2 });
    check('админ удаляет выезд (каскад событий)', r.status === 200);
    r = await req('GET', '/api/field/visits/' + FVID, { token: AT2 });
    check('удалённый выезд → 404', r.status === 404);

    r = await req('GET', '/api/crm/audit', { token: AT2 });
    check('аудит: field.create, field.status, field.delete',
      r.data.some((a) => a.action === 'field.create')
      && r.data.some((a) => a.action === 'field.status')
      && r.data.some((a) => a.action === 'field.delete'));

    console.log('\n== Профили, аватары и восстановление пароля ==');
    // профиль: почта, права и название роли в /api/auth/me
    r = await req('GET', '/api/auth/me', { token: AT2 });
    check('me: email и permissions в ответе', r.status === 200
      && r.data.email !== undefined && Array.isArray(r.data.permissions) && r.data.permissions.length > 0,
      JSON.stringify(r.data).slice(0, 160));
    check('me: название роли', r.status === 200 && !!r.data.role_name, String(r.data.role_name));

    r = await req('PUT', '/api/profile', { token: AT2, body: { full_name: 'Администратор', email: 'admin@jetlab.test' } });
    check('профиль: привязка почты', r.status === 200 && r.data.email === 'admin@jetlab.test', JSON.stringify(r.data));

    r = await req('PUT', '/api/profile', { token: AT2, body: { email: 'not-an-email' } });
    check('профиль: некорректная почта → 400', r.status === 400);

    r = await req('POST', '/api/crm/users', { token: AT2, body: {
      username: 'eng1', password: 'secret99', role: 'service_engineer',
      full_name: 'Инженер', email: 'eng@jetlab.test',
    } });
    check('сотрудник с почтой создан', r.status === 200 && r.data.email === 'eng@jetlab.test', JSON.stringify(r.data));
    const ET = (await req('POST', '/api/auth/login', { body: { username: 'eng1', password: 'secret99' } })).data.token;

    r = await req('PUT', '/api/profile', { token: ET, body: { email: 'admin@jetlab.test' } });
    check('профиль: почта уже занята → 400', r.status === 400);
    r = await req('POST', '/api/crm/users', { token: AT2, body: {
      username: 'eng2', password: 'secret99', role: 'manager', email: 'admin@jetlab.test',
    } });
    check('сотрудник с занятой почтой → 400', r.status === 400);

    // аватар: загрузка → публичная отдача → удаление
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    r = await req('POST', '/api/profile/avatar', { token: AT2, body: { image: 'data:image/png;base64,' + pngB64 } });
    check('аватар загружен', r.status === 200 && !!r.data.avatar, JSON.stringify(r.data));
    r = await req('GET', '/api/users/1/avatar');
    check('аватар отдаётся публично (image/png)', r.status === 200
      && String(r.headers['content-type'] || '').includes('image/png'));
    r = await req('DELETE', '/api/profile/avatar', { token: AT2 });
    check('аватар удалён', r.status === 200);
    r = await req('GET', '/api/users/1/avatar');
    check('аватар после удаления → 404', r.status === 404);
    r = await req('GET', '/api/users/999/avatar');
    check('аватар несуществующего → 404', r.status === 404);

    // SMTP засеян настройками Beget — forgot пытается отправить письмо
    // (в песочнице SMTP недоступен → 500; с рабочим SMTP → 200)
    r = await req('POST', '/api/auth/forgot', { body: { email: 'admin@jetlab.test' } });
    check('forgot: SMTP настроен (сид) — попытка отправки, не «обратитесь к администратору»',
      (r.status === 200 || r.status === 500) && !/администратор/i.test(r.data.error || ''),
      JSON.stringify(r.data) + ' status=' + r.status);
    // лимит считается на «IP+почту» — те же 5 запросов одной почты
    for (let i = 0; i < 4; i++) {
      await req('POST', '/api/auth/forgot', { body: { email: 'admin@jetlab.test' } });
    }
    r = await req('POST', '/api/auth/forgot', { body: { email: 'admin@jetlab.test' } });
    check('forgot: лимит 5/15 мин → 429', r.status === 429, String(r.status));

    // ручной фолбэк: админ получает ссылку сброса для сотрудника
    r = await req('POST', '/api/crm/users', { token: AT2, body: {
      username: 'resetter', password: 'oldpass77', role: 'manager',
      full_name: 'Тест Сброса', email: 'reset@jetlab.test',
    } });
    check('сотрудник для сброса создан', r.status === 200, JSON.stringify(r.data));
    const resetterId = r.data.id;
    const RT = (await req('POST', '/api/auth/login', { body: { username: 'resetter', password: 'oldpass77' } })).data.token;
    r = await req('GET', '/api/auth/me', { token: RT });
    check('сессия сотрудника жива до сброса', r.status === 200);

    r = await req('POST', `/api/crm/users/${resetterId}/send-reset`, { token: ET });
    check('send-reset: инженер без staff.manage → 403', r.status === 403, String(r.status));
    r = await req('POST', `/api/crm/users/${resetterId}/send-reset`, { token: AT2 });
    check('send-reset без SMTP → ссылка для копирования', r.status === 200
      && r.data.sent === false && /reset=/.test(r.data.reset_url || ''), JSON.stringify(r.data));
    const resetLink = new URL(r.data.reset_url);
    const resetTok = resetLink.searchParams.get('reset');

    // применение ссылки: новый пароль, токен одноразовый, сессии закрыты
    r = await req('POST', '/api/auth/reset', { body: { token: 'bad-token', password: 'newpass777' } });
    check('reset: неверный токен → 400', r.status === 400);
    r = await req('POST', '/api/auth/reset', { body: { token: resetTok, password: 'short' } });
    check('reset: короткий пароль → 400', r.status === 400);
    r = await req('POST', '/api/auth/reset', { body: { token: resetTok, password: 'newpass777' } });
    check('reset: пароль применён', r.status === 200 && r.data.ok, JSON.stringify(r.data));
    r = await req('POST', '/api/auth/reset', { body: { token: resetTok, password: 'newpass777' } });
    check('reset: токен одноразовый → 400', r.status === 400);
    r = await req('GET', '/api/auth/me', { token: RT });
    check('reset: прошлые сессии закрыты → 401', r.status === 401);
    r = await req('POST', '/api/auth/login', { body: { username: 'resetter', password: 'oldpass77' } });
    check('reset: старый пароль не работает', r.status === 401);
    r = await req('POST', '/api/auth/login', { body: { username: 'resetter', password: 'newpass777' } });
    check('reset: вход новым паролем', r.status === 200 && !!r.data.token);

    // настройки SMTP: права, сохранение, пароль не отдаётся
    r = await req('GET', '/api/admin/settings/smtp', { token: ET });
    check('smtp: GET без staff.manage → 403', r.status === 403, String(r.status));
    r = await req('PUT', '/api/admin/settings/smtp', { token: ET, body: { host: 'smtp.example.com' } });
    check('smtp: PUT без staff.manage → 403', r.status === 403, String(r.status));
    r = await req('GET', '/api/admin/settings/smtp', { token: AT2 });
    check('smtp: GET (админ), сид Beget настроен', r.status === 200 && r.data.configured === true
      && r.data.host === 'smtp.beget.tech' && r.data.pass_set === true, JSON.stringify(r.data));
    r = await req('PUT', '/api/admin/settings/smtp', { token: AT2, body: {
      host: 'smtp.example.com', port: 465, secure: true, user: 'u1', pass: 'secret-smtp', from: 'no-reply@example.com',
    } });
    check('smtp: сохранено, configured=true, pass_set=true', r.status === 200
      && r.data.configured === true && r.data.pass_set === true, JSON.stringify(r.data));
    r = await req('GET', '/api/admin/settings/smtp', { token: AT2 });
    check('smtp: пароль не отдаётся', r.status === 200 && r.data.pass === undefined && r.data.pass_set === true);
    r = await req('PUT', '/api/admin/settings/smtp', { token: AT2, body: {
      host: '', port: 587, secure: false, user: '', from: '',
    } });
    check('smtp: очищен (pass не затёрт)', r.status === 200 && r.data.configured === false
      && r.data.pass_set === true, JSON.stringify(r.data));

    // журнал аудита зафиксировал операции профиля
    r = await req('GET', '/api/crm/audit', { token: AT2 });
    const acts = Array.isArray(r.data) ? r.data.map((a) => a.action) : [];
    check('аудит: profile.update и password.reset_self', acts.includes('profile.update')
      && acts.includes('password.reset_self'), acts.slice(0, 12).join(','));

    console.log('\n== Публичные аккаунты клиентов ==');
    r = await req('POST', '/api/site/register', { body: { name: 'Без Согласия', email: 'no-agree@example.com', password: 'secret123' } });
    check('регистрация без согласия с офертой → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/site/register', { body: { name: 'Пётр Сайтовый', email: 'site-client@example.com', password: 'secret123', agreed: true } });
    check('регистрация клиента (confirm_url в ответе)',
      r.status === 200 && r.data.ok === true && !!r.data.confirm_url,
      JSON.stringify(r.data).slice(0, 160));
    const siteConfirm = r.data && r.data.confirm_url ? new URL(r.data.confirm_url).searchParams.get('confirm') : '';
    r = await req('POST', '/api/site/confirm', { body: { token: 'bogus-token' } });
    check('неверный токен подтверждения → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/site/confirm', { body: { token: siteConfirm } });
    check('подтверждение аккаунта', r.status === 200 && r.data.ok === true, String(r.status));
    r = await req('POST', '/api/site/confirm', { body: { token: siteConfirm } });
    check('повторное подтверждение → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/site/login', { body: { email: 'site-client@example.com', password: 'wrong-pass' } });
    check('неверный пароль клиента → 401', r.status === 401, String(r.status));
    r = await req('POST', '/api/site/login', { body: { email: 'site-client@example.com', password: 'secret123' } });
    check('вход клиента', r.status === 200 && r.data.token && r.data.user.email === 'site-client@example.com',
      String(r.status));
    const SITE_TOK = r.data && r.data.token;
    r = await req('GET', '/api/site/me', { token: SITE_TOK });
    check('профиль клиента (подтверждён)', r.status === 200 && r.data.name === 'Пётр Сайтовый' && r.data.confirmed === true,
      JSON.stringify(r.data));
    r = await req('POST', '/api/site/register', { body: { email: 'site-client@example.com', password: 'another1', agreed: true } });
    check('дубль регистрации → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/site/register', { body: { email: 'unconf@example.com', password: 'secret123', agreed: true } });
    check('вторая регистрация для входа без подтверждения', r.status === 200 && !!r.data.confirm_url, String(r.status));
    r = await req('POST', '/api/site/login', { body: { email: 'unconf@example.com', password: 'secret123' } });
    check('вход без подтверждения → 403', r.status === 403, String(r.status));
    // обращения клиента: тема привязывается к аккаунту через X-Site-Token
    r = await req('POST', '/api/support/start', { headers: { 'X-Site-Token': SITE_TOK }, body: { text: 'Нужна диагностика МФУ' } });
    check('тема клиента привязана к аккаунту (linked)',
      r.status === 200 && r.data.thread && r.data.thread.linked === true,
      JSON.stringify(r.data).slice(0, 200));
    const MYT = r.data && r.data.thread && r.data.thread.id;
    r = await req('GET', '/api/site/threads', { token: SITE_TOK });
    check('список обращений клиента (для профиля)',
      r.status === 200 && (r.data.threads || []).some((t) => t.id === MYT
        && Number(t.messages_count) >= 2 && !!t.last_text),
      JSON.stringify(r.data).slice(0, 240));
    r = await req('GET', '/api/site/threads/' + MYT, { token: SITE_TOK });
    check('обращение открывается владельцу (visitor_token + сообщения)',
      r.status === 200 && !!r.data.visitor_token && (r.data.messages || []).length >= 2,
      JSON.stringify(r.data).slice(0, 200));
    r = await req('GET', '/api/site/threads/99999', { token: SITE_TOK });
    check('несуществующее обращение → 404', r.status === 404, String(r.status));

    r = await req('POST', '/api/site/logout', { token: SITE_TOK });
    check('выход клиента', r.status === 200, String(r.status));
    r = await req('GET', '/api/site/me', { token: SITE_TOK });
    check('сессия клиента отозвана → 401', r.status === 401, String(r.status));
    r = await req('GET', '/api/site/threads', { token: SITE_TOK });
    check('список обращений без сессии → 401', r.status === 401, String(r.status));

    console.log('\n== Чат поддержки на сайте ==');
    r = await req('POST', '/api/support/start', { body: { text: 'Не включается принтер', name: 'Гость Чата', email: 'guest@example.com' } });
    check('тема гостя создана + приветствие-автоответ',
      r.status === 200 && r.data.visitor_token && r.data.thread && r.data.thread.id
      && (r.data.messages || []).some((m) => m.author === 'auto'),
      JSON.stringify(r.data).slice(0, 200));
    const VT = r.data && r.data.visitor_token;
    const TID = r.data && r.data.thread && r.data.thread.id;
    r = await req('POST', '/api/support/messages', { headers: { 'X-Visitor-Token': VT }, body: { text: 'Не включается принтер, модель HP' } });
    check('гость пишет в чат', r.status === 200
      && (r.data.messages || []).some((m) => m.author === 'visitor' && String(m.text).includes('модель HP')),
      String(r.status));
    r = await req('GET', '/api/support/thread', { headers: { 'X-Visitor-Token': VT } });
    check('тема гостя: сообщения на месте', r.status === 200 && r.data.messages.length >= 3,
      `got ${r.data && r.data.messages && r.data.messages.length}`);
    r = await req('POST', '/api/support/messages', { headers: { 'X-Visitor-Token': 'forged-visitor-token' }, body: { body: 'x' } });
    check('чужой visitor-token → 404', r.status === 404, String(r.status));
    r = await req('GET', '/api/support/threads', { token: AT2 });
    const th = (r.data && r.data.threads || []).find((t) => t.id === TID);
    check('тема видна поддержке, непрочитанные есть', r.status === 200 && th && th.visitor_unread >= 1,
      JSON.stringify(r.data).slice(0, 200));
    r = await req('GET', '/api/support/threads', { token: MT });
    check('менеджер видит темы (support.view)', r.status === 200, String(r.status));
    r = await req('POST', '/api/support/threads/' + TID + '/messages', { token: AT2, body: { text: 'Здравствуйте! Опишите модель устройства.' } });
    check('ответ поддержки гостю: письмо НЕ отправляется (emailed=false)',
      r.status === 200 && r.data.emailed === false, JSON.stringify(r.data).slice(0, 200));
    r = await req('GET', '/api/support/thread', { headers: { 'X-Visitor-Token': VT } });
    check('ответ staff виден в чате', r.status === 200
      && r.data.messages.some((m) => m.author === 'staff'), String(r.status));
    r = await req('POST', '/api/support/threads/' + TID + '/close', { token: AT2 });
    check('закрытие темы', r.status === 200, String(r.status));
    r = await req('GET', '/api/support/threads?status=open', { token: AT2 });
    check('закрытая тема не в открытых', r.status === 200
      && !(r.data.threads || []).some((t) => t.id === TID), JSON.stringify(r.data).slice(0, 160));
    r = await req('POST', '/api/support/threads/' + TID + '/reopen', { token: AT2 });
    check('переоткрытие темы', r.status === 200, String(r.status));

    // линковка: клиент вошёл ПОСЛЕ создания гостевой темы — сообщение привязывает
    // аккаунту (иначе офлайн-письма с ответами ему не уйдут никогда)
    r = await req('POST', '/api/site/login', { body: { email: 'site-client@example.com', password: 'secret123' } });
    check('клиент снова вошёл (для линковки темы)', r.status === 200, String(r.status));
    const SITE_TOK2 = r.data && r.data.token;
    r = await req('POST', '/api/support/messages', {
      headers: { 'X-Visitor-Token': VT, 'X-Site-Token': SITE_TOK2 },
      body: { text: 'Я зарегистрировался, продолжаем здесь' },
    });
    check('сообщение принято, тема привязалась к аккаунту', r.status === 200, String(r.status));
    r = await req('GET', '/api/support/threads/' + TID, { token: AT2 });
    check('тема видна с email клиента (site_user_id проставлен)',
      r.status === 200 && r.data.thread && r.data.thread.user_email === 'site-client@example.com',
      JSON.stringify(r.data && r.data.thread).slice(0, 220));
    r = await req('POST', '/api/site/logout', { token: SITE_TOK2 });
    check('клиент вышел', r.status === 200, String(r.status));

    r = await req('GET', '/api/support/settings', { token: AT2 });
    check('настройки чата по умолчанию', r.status === 200 && !!r.data.hours && Array.isArray(r.data.rules)
      && r.data.llm_enabled === false, JSON.stringify(r.data).slice(0, 200));
    r = await req('PUT', '/api/support/settings', { token: AT2, body: {
      greeting: 'Привет из теста', hours: 'Пн–Пт 9:00–18:00',
      rules: [{ match: 'цена', reply: 'Стоимость уточняем по модели устройства' }],
      llm_enabled: false, llm_api_key: 'sk-test-key-123',
    } });
    check('сохранение настроек чата + LLM-ключ', r.status === 200, String(r.status));
    r = await req('GET', '/api/support/settings', { token: AT2 });
    check('ключ маскируется (llm_key_set, значения нет)', r.status === 200
      && r.data.llm_key_set === true && r.data.llm_api_key === undefined
      && r.data.greeting === 'Привет из теста', JSON.stringify(r.data).slice(0, 200));
    r = await req('GET', '/api/support/settings', { token: MT });
    check('менеджер читает настройки чата', r.status === 200, String(r.status));
    r = await req('POST', '/api/support/start', { body: { text: 'Здравствуйте', name: 'Ценник', email: '' } });
    check('третья тема создана', r.status === 200 && !!r.data.visitor_token, String(r.status));
    const VT3 = r.data && r.data.visitor_token;
    r = await req('POST', '/api/support/messages', { headers: { 'X-Visitor-Token': VT3 }, body: { text: 'Сколько стоит ремонт? цена интересует' } });
    check('правило автоответчика сработало', r.status === 200
      && (r.data.messages || []).some((m) => m.author === 'auto'
        && String(m.text).includes('Стоимость уточняем')),
      JSON.stringify(r.data && r.data.messages).slice(0, 300));

    console.log('\n== Почтовый клиент (исходящие) ==');
    // предыдущая секция очистила SMTP — для проверки отправки настраиваем снова
    r = await req('PUT', '/api/admin/settings/smtp', { token: AT2, body: {
      host: 'smtp.example.com', port: 465, secure: true, user: 'u1', pass: 'secret-smtp', from: 'no-reply@example.com',
    } });
    check('почта: SMTP настроен для теста отправки', r.status === 200 && r.data.configured === true,
      JSON.stringify(r.data));
    r = await req('GET', '/api/mail/log', { token: AT2 });
    check('журнал почты + from-list (4 адреса)', r.status === 200 && Array.isArray(r.data.log)
      && Array.isArray(r.data.from) && r.data.from.length === 4
      && r.data.from.includes('no-reply@ijetlab.ru') && r.data.from.includes('support@ijetlab.ru'),
      JSON.stringify(r.data).slice(0, 200));
    r = await req('GET', '/api/mail/log', { token: MT });
    check('менеджер без mail.view → 403', r.status === 403, String(r.status));
    r = await req('POST', '/api/mail/send', { token: AT2, body: { from: 'evil@example.com', to: 'x@example.com', subject: 'T', body: 'B' } });
    check('чужой from → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/mail/send', { token: MT, body: { to: 'x@example.com', subject: 'T', body: 'B' } });
    check('менеджер без mail.send → 403', r.status === 403, String(r.status));
    r = await req('GET', '/api/mail/log', { token: AT2 });
    const logBefore = r.data.log.length;
    r = await req('POST', '/api/mail/send', { token: AT2, body: {
      from: 'support@ijetlab.ru', to: 'client@example.com',
      subject: 'Ответ по заказу', body: 'Здравствуйте! Ваш принтер готов к выдаче.',
    } });
    check('отправка письма (200 при живом SMTP, 502 если недоступен)',
      r.status === 200 || r.status === 502, String(r.status) + ' ' + JSON.stringify(r.data));
    r = await req('PUT', '/api/admin/settings/smtp', { token: AT2, body: {
      host: '', port: 587, secure: false, user: '', from: '',
    } });
    check('почта: SMTP очищен после теста', r.status === 200 && r.data.configured === false, JSON.stringify(r.data));
    r = await req('GET', '/api/mail/log', { token: AT2 });
    check('письмо записано в журнал', r.data.log.length === logBefore + 1
      && r.data.log[0].subject === 'Ответ по заказу'
      && ['sent', 'failed'].includes(r.data.log[0].status),
      JSON.stringify(r.data.log[0]).slice(0, 200));

    console.log('\n== Создание и удаление ролей ==');
    r = await req('POST', '/api/crm/roles', { token: AT2, body: { code: 'test_role', name: 'Тестовая роль', description: 'Для проверки', permissions: ['support.view'] } });
    check('создание роли', r.status === 200 && r.data.code === 'test_role', String(r.status));
    r = await req('GET', '/api/crm/roles', { token: AT2 });
    check('ролей стало 14', r.status === 200 && r.data.roles.length === 14,
      `got ${r.data && r.data.roles && r.data.roles.length}`);
    r = await req('POST', '/api/crm/roles', { token: AT2, body: { code: 'test_role', name: 'Дубль' } });
    check('дубль кода роли → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/crm/roles', { token: AT2, body: { code: 'BAD CODE!', name: 'x' } });
    check('невалидный код роли → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/crm/roles', { token: MT, body: { code: 'mgr_role', name: 'X' } });
    check('менеджер не создаёт роли → 403', r.status === 403, String(r.status));
    r = await req('DELETE', '/api/crm/roles/manager', { token: AT2 });
    check('системную роль удалить нельзя → 400', r.status === 400, String(r.status));
    r = await req('DELETE', '/api/crm/roles/test_role', { token: AT2 });
    check('удаление своей роли', r.status === 200, String(r.status));
    r = await req('DELETE', '/api/crm/roles/test_role', { token: AT2 });
    check('удалённая роль → 404', r.status === 404, String(r.status));

    console.log('\n== Пользователи сайта (администрирование) ==');
    r = await req('GET', '/api/admin/site-users', { token: AT2 });
    check('список: подтверждённый и неподтверждённый клиенты',
      r.status === 200
      && (r.data.users || []).some((u) => u.email === 'site-client@example.com' && u.confirmed_at)
      && (r.data.users || []).some((u) => u.email === 'unconf@example.com' && !u.confirmed_at),
      JSON.stringify(r.data).slice(0, 240));
    const unconfU = (r.data.users || []).find((u) => u.email === 'unconf@example.com');
    r = await req('GET', '/api/admin/site-users', { token: MT });
    check('менеджер видит список (support.view)', r.status === 200, String(r.status));
    r = await req('POST', '/api/admin/site-users/' + unconfU.id + '/resend-confirm', { token: AT2 });
    check('повторное письмо подтверждения (SMTP очищен → sent:false + ссылка)',
      r.status === 200 && r.data.sent === false && /confirm=/.test(r.data.confirm_url || ''),
      JSON.stringify(r.data).slice(0, 220));
    r = await req('POST', '/api/admin/site-users/' + unconfU.id + '/confirm', { token: AT2 });
    check('ручное подтверждение почты админом', r.status === 200, String(r.status));
    r = await req('POST', '/api/admin/site-users/' + unconfU.id + '/confirm', { token: AT2 });
    check('повторное подтверждение → 400', r.status === 400, String(r.status));
    r = await req('DELETE', '/api/admin/site-users/' + unconfU.id, { token: MT });
    check('менеджер не удаляет пользователей сайта → 403', r.status === 403, String(r.status));
    r = await req('DELETE', '/api/admin/site-users/99999', { token: AT2 });
    check('несуществующий пользователь → 404', r.status === 404, String(r.status));
    r = await req('DELETE', '/api/admin/site-users/' + unconfU.id, { token: AT2 });
    check('удаление аккаунта сайта (темы остаются)', r.status === 200, String(r.status));
    r = await req('GET', '/api/admin/site-users', { token: AT2 });
    check('удалённый пользователь исчез из списка',
      r.status === 200 && !(r.data.users || []).some((u) => u.id === unconfU.id),
      JSON.stringify(r.data).slice(0, 200));

    console.log('== Профиль клиента: данные, пароль, уведомления ==');
    r = await req('POST', '/api/site/login', { body: { email: 'site-client@example.com', password: 'secret123' } });
    check('вход клиента для профиля', r.status === 200, String(r.status));
    const PROF_TOK = r.data.token;
    r = await req('GET', '/api/site/me', { token: PROF_TOK });
    check('me: уведомления включены по умолчанию', r.status === 200 && r.data.email_notify === true, JSON.stringify(r.data));
    r = await req('PATCH', '/api/site/me', { token: PROF_TOK, body: { name: 'Новое Имя', phone: '+79990001122' } });
    check('правка имени и телефона',
      r.status === 200 && r.data.name === 'Новое Имя' && r.data.phone === '+79990001122', JSON.stringify(r.data));
    r = await req('PATCH', '/api/site/me', { token: PROF_TOK, body: { email_notify: false } });
    check('выключение почтовых уведомлений', r.status === 200 && r.data.email_notify === false, String(r.data.email_notify));
    r = await req('PATCH', '/api/site/me', { token: PROF_TOK, body: { email_notify: true } });
    check('включение почтовых уведомлений обратно', r.status === 200 && r.data.email_notify === true);
    r = await req('POST', '/api/site/password', { token: PROF_TOK, body: { current: 'wrong-pass', next: 'newpass123' } });
    check('неверный текущий пароль → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/site/password', { token: PROF_TOK, body: { current: 'secret123', next: 'short' } });
    check('короткий новый пароль → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/site/password', { token: PROF_TOK, body: { current: 'secret123', next: 'newpass123' } });
    check('смена пароля', r.status === 200, String(r.status));
    r = await req('POST', '/api/site/login', { body: { email: 'site-client@example.com', password: 'secret123' } });
    check('старый пароль больше не работает → 401', r.status === 401, String(r.status));
    r = await req('POST', '/api/site/login', { body: { email: 'site-client@example.com', password: 'newpass123' } });
    check('новый пароль работает', r.status === 200, String(r.status));
    r = await req('POST', '/api/site/password', { token: PROF_TOK, body: { current: 'newpass123', next: 'secret123' } });
    check('пароль возвращён для остальных тестов', r.status === 200, String(r.status));
    r = await req('POST', '/api/site/logout', { token: PROF_TOK });
    check('выход клиента', r.status === 200, String(r.status));

    console.log('== Реклассификация заявки: ремонт и обратно ==');
    r = await req('POST', '/api/requests', { body: { name: 'Рекласс Тест', phone: '+79997654321', service: 'Монитор', message: 'Не включается, мигает' } });
    check('заявка создана', r.status === 200 && r.data.ok === true, JSON.stringify(r.data));
    r = await req('GET', '/api/admin/requests', { token: AT2 });
    const rcReq = (r.data || []).find((x) => x.name === 'Рекласс Тест');
    check('заявка видна в админке', r.status === 200 && !!rcReq, String(r.status));
    r = await req('POST', '/api/admin/requests/' + rcReq.id + '/to-repair', { token: AT2 });
    check('в ремонт: сервисный заказ создан', r.status === 200 && r.data.order_id && r.data.number, JSON.stringify(r.data));
    const rcOrder = r.data;
    r = await req('GET', '/api/admin/requests', { token: AT2 });
    let rcRow = (r.data || []).find((x) => x.id === rcReq.id);
    check('заявка связана с заказом',
      rcRow && rcRow.repair_order_id === rcOrder.order_id && rcRow.repair_number === rcOrder.number,
      JSON.stringify(rcRow && { o: rcRow.repair_order_id, n: rcRow.repair_number }));
    r = await req('GET', '/api/repair/orders', { token: AT2 });
    const rcList = (r.data.orders || []).find((o) => o.id === rcOrder.order_id);
    check('заказ в Ремонте с пометкой «из заявки»',
      !!rcList && rcList.source_request_id === rcReq.id, String(rcList && rcList.source_request_id));
    r = await req('POST', '/api/admin/requests/' + rcReq.id + '/to-repair', { token: AT2 });
    check('повторно в ремонт → 400', r.status === 400, String(r.status));
    r = await req('POST', '/api/repair/orders/' + rcOrder.order_id + '/events', { token: AT2, body: { kind: 'note', text: 'Диагностика начата' } });
    check('событие в заказе', r.status === 200, String(r.status));
    r = await req('POST', '/api/admin/requests/' + rcReq.id + '/from-repair', { token: AT2 });
    check('обратно в заявки (заказ с работой сохраняется)', r.status === 200, String(r.status));
    r = await req('GET', '/api/admin/requests', { token: AT2 });
    rcRow = (r.data || []).find((x) => x.id === rcReq.id);
    check('связь снята', !!rcRow && !rcRow.repair_order_id, String(rcRow && rcRow.repair_order_id));
    r = await req('GET', '/api/repair/orders', { token: AT2 });
    const rcKeep = (r.data.orders || []).find((o) => o.id === rcOrder.order_id);
    check('заказ с работой остался в Ремонте (без ссылки)', !!rcKeep && !rcKeep.source_request_id, String(!!rcKeep));
    r = await req('POST', '/api/admin/requests/' + rcReq.id + '/to-repair', { token: AT2 });
    check('в ремонт второй раз', r.status === 200, String(r.status));
    const rcOrder2 = r.data;
    r = await req('POST', '/api/admin/requests/' + rcReq.id + '/from-repair', { token: AT2 });
    check('обратно: незатронутый заказ удалён', r.status === 200, String(r.status));
    r = await req('GET', '/api/repair/orders', { token: AT2 });
    check('удалённого заказа нет в списке', !(r.data.orders || []).some((o) => o.id === rcOrder2.order_id));
    r = await req('POST', '/api/admin/requests/' + rcReq.id + '/from-repair', { token: AT2 });
    check('не в ремонте → 400', r.status === 400, String(r.status));

    console.log('== Настройки CRM: интеграции и выгрузки ==');
    r = await req('GET', '/api/admin/settings/crm', { token: AT2 });
    check('чтение настроек CRM', r.status === 200 && r.data.integrations && r.data.integrations.telegram !== undefined,
      JSON.stringify(r.data).slice(0, 200));
    r = await req('PUT', '/api/admin/settings/crm', { token: AT2, body: { integrations: {
      max: { enabled: true, token: 'mtest', endpoint: 'https://max.example' },
      telegram: { enabled: false, token: '', endpoint: '' },
      vk: { enabled: false, token: '', endpoint: '' },
    } } });
    check('сохранение интеграции MAX',
      r.status === 200 && r.data.integrations.max.enabled === true && r.data.integrations.max.token === 'mtest',
      JSON.stringify(r.data.integrations && r.data.integrations.max));
    r = await req('GET', '/api/admin/settings/crm', { token: AT2 });
    check('настройки пережили перезагрузку',
      r.status === 200 && r.data.integrations.max.endpoint === 'https://max.example', String(r.status));
    r = await req('GET', '/api/admin/settings/crm', { token: MT });
    check('менеджер без staff.manage → 403', r.status === 403, String(r.status));
    r = await req('GET', '/api/admin/export/requests', { token: AT2 });
    check('выгрузка заявок: CSV с заголовком',
      r.status === 200 && typeof r.data === 'string' && r.data.includes('created_at') && r.data.includes('Рекласс Тест'),
      String(r.status));
    // BOM реально уходит (сервер), но text() клиента его срезает по спецификации Fetch
    check('CSV-кодировка: BOM в источнике (открывается в Excel)',
      require('fs').readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').includes('uFEFF'));
    r = await req('GET', '/api/admin/export/repair', { token: AT2 });
    check('выгрузка ремонта: CSV', r.status === 200 && typeof r.data === 'string' && r.data.includes('number'), String(r.status));
    r = await req('GET', '/api/admin/export/nonsense', { token: AT2 });
    check('неизвестная выгрузка → 404', r.status === 404, String(r.status));
    r = await req('GET', '/api/admin/export/requests', { token: MT });
    check('выгрузка менеджеру → 403', r.status === 403, String(r.status));

    console.log('\n== Защита: лимиты и заголовки ==');
    const attempts = [];
    for (let i = 0; i < 11; i++) {
      attempts.push((await req('POST', '/api/auth/login', { body: { username: 'rl_probe', password: 'wrong-' + i } })).status);
    }
    check('10 неудачных входов → 401', attempts.slice(0, 10).every((x) => x === 401), JSON.stringify(attempts));
    check('11-я попытка входа → 429 (брутфорс-лимит)', attempts[10] === 429, String(attempts[10]));
    r = await req('POST', '/api/auth/login', { body: { username: 'admin', password: 'admin-test-99' } });
    check('лимит по логину не блокирует другие учётки', r.status === 200, String(r.status));

    let lastStatus = 0;
    for (let i = 0; i < 25 && lastStatus !== 429; i++) {
      lastStatus = (await req('POST', '/api/requests', { body: { name: '', phone: '' } })).status;
    }
    check('форма заявок: лимит 20/час → 429', lastStatus === 429, String(lastStatus));

    r = await req('GET', '/api/content');
    check('security-заголовки',
      r.headers['x-content-type-options'] === 'nosniff'
      && r.headers['x-frame-options'] === 'SAMEORIGIN'
      && r.headers['referrer-policy'] === 'strict-origin-when-cross-origin',
      JSON.stringify({ n: r.headers['x-content-type-options'], f: r.headers['x-frame-options'] }));
    check('API без кэша (Cache-Control: no-store)', r.headers['cache-control'] === 'no-store',
      String(r.headers['cache-control']));
  } finally {
    child.kill('SIGTERM');
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(failed ? `\nПРОВАЛЕНО: ${failed}` : '\nВсе проверки пройдены ✓');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
