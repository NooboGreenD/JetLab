/* Смоук-тест рендеринга главной страницы и админ-панели (CRM) в jsdom */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/* data/content.json — runtime-файл пользователя (в git не входит), в чистом
   чекауте его нет; берём дефолтный контент проекта. */
const contentPath = fs.existsSync(path.join(__dirname, '..', 'data', 'content.json'))
  ? path.join(__dirname, '..', 'data', 'content.json')
  : path.join(__dirname, '..', 'data', 'content.default.json');
const content = JSON.parse(fs.readFileSync(contentPath, 'utf8'));
let failed = 0;
function check(name, cond) {
  console.log((cond ? '  ✓ ' : '  ✗ ') + name);
  if (!cond) failed++;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- фикстуры CRM ---------- */
const STAGES = ['new', 'diagnosis', 'approval', 'work', 'done', 'declined'].map((id, i) => ({
  id, name: ['Новые', 'Диагностика', 'Согласование', 'В работе', 'Готово', 'Отклонено'][i],
  color: '#fff', count: 1, sum: 1000,
}));
const FIX = {
  me: { id: 1, username: 'admin', role: 'admin', full_name: 'Администратор' },
  stats: {
    leads_today: 2, clients_total: 8, deals_open: 5, deals_open_sum: 50000, done_count_30d: 1, done_sum_30d: 1000,
    tasks_today: 1, tasks_overdue: 0, funnel: STAGES, stale: [], recent_deals: [],
    recent_requests: [{ name: 'Пётр', phone: '+7999', service: 'Принтер', read: 0, created_at: '2026-11-30 10:00:00' }],
    owners: [{ id: 2, full_name: 'Менеджер', username: 'manager', open_deals: 3 }],
  },
  clients: [{ id: 1, name: 'Тест Клиент', type: 'individual', phone: '+7 999 000-11-22', email: '', tags: 'тест', source: '', comment: '', owner_id: 2, created_at: '2026-11-01 10:00:00', updated_at: '2026-11-29 10:00:00', deals_total: 2, deals_open: 1, last_activity: null, owner_name: 'Менеджер' }],
  clientDetail: null, // заполняется ниже
  deals: [{ id: 1, client_id: 1, title: 'Ремонт МФУ', service: '', amount: 2200, stage: 'new', priority: 'high', owner_id: 2, position: 0, created_at: '2026-11-20 10:00:00', updated_at: '2026-11-29 10:00:00', closed_at: null, client_name: 'Тест Клиент', client_phone: '', owner_name: 'Менеджер' }],
  activities: [{ id: 1, client_id: 1, deal_id: null, kind: 'task', text: 'Позвонить клиенту', due_date: '2026-12-01', done: 0, author_id: 2, created_at: '2026-11-28 10:00:00', done_at: null, client_name: 'Тест Клиент', deal_title: null, author_name: 'Менеджер' }],
  users: [
    { id: 1, username: 'admin', full_name: 'Администратор', role: 'admin', active: 1, created_at: '', clients_count: 0, open_deals: 0 },
    { id: 2, username: 'manager', full_name: 'Менеджер', role: 'manager', active: 1, created_at: '', clients_count: 1, open_deals: 1 },
  ],
  requests: [{ id: 'r1', name: 'Пётр', phone: '+79991234567', message: 'Не печатает', read: 0, created_at: '2026-11-30 09:00:00', service: 'Принтер', email: '', client_id: 1, deal_id: 1, deal_title: 'Ремонт МФУ', deal_stage: 'new', client_name: 'Тест Клиент' }],
};
FIX.clientDetail = Object.assign({}, FIX.clients[0], { deals: FIX.deals, activities: FIX.activities });

function makeFetch(overrides) {
  return async function (url, opts = {}) {
    const u = String(url);
    const key = Object.keys(overrides).find((k) => u.includes(k));
    if (!key) return { ok: false, status: 404, json: async () => ({ error: 'no mock: ' + u }) };
    const h = overrides[key];
    const r = typeof h === 'function' ? h(opts) : h;
    return {
      ok: r.status ? r.status < 400 : true,
      status: r.status || 200,
      json: async () => r.body,
      text: async () => JSON.stringify(r.body),
    };
  };
}

async function testMainPage() {
  console.log('\n== Главная страница ==');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe(el) { this.cb([{ isIntersecting: true, target: el }], this); }
    unobserve() {} disconnect() {}
  };
  window.fetch = makeFetch({ '/api/content': { body: content } });
  window.eval(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'main.js'), 'utf8'));
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await wait(120);
  const d = window.document;

  check('заголовок H1 из контента', d.querySelector('.hero__title').textContent === content.hero.title);
  check('логотип в герое', d.querySelector('.hero__logo-text').textContent === 'JetLab');
  check('бегущая строка заполнена', d.querySelectorAll('.marquee__item').length === content.marquee.length * 2);
  check('карточки преимуществ: ' + content.advantages.length, d.querySelectorAll('.advantage').length === content.advantages.length);
  check('карточки услуг: ' + content.services.length, d.querySelectorAll('.service').length === content.services.length);
  check('цены: вкладки и панели', d.querySelectorAll('.prices__tab').length === content.prices.length && d.querySelectorAll('.price-panel').length === content.prices.length);
  check('строки прайса', d.querySelectorAll('.price-row').length === content.prices.reduce((n, c) => n + c.items.length, 0));
  check('этапы работы', d.querySelectorAll('.step').length === content.process.length);
  check('статистика', d.querySelectorAll('.stat').length === content.about.stats.length);
  check('отзывы', d.querySelectorAll('.review').length === content.reviews.length);
  check('FAQ', d.querySelectorAll('.faq__item').length === content.faq.length);
  check('селект формы заявки', d.querySelectorAll('#formService option').length === content.requestForm.services.length);
  check('SEO title подставлен', d.title === content.seo.title);

  const mapLink = d.querySelector('#mapLink');
  check('карта: ссылка строится из текущего адреса',
    !!mapLink && mapLink.getAttribute('href').startsWith('https://yandex.ru/maps/?text=')
    && mapLink.getAttribute('href').includes(encodeURIComponent(content.settings.address)));

  const form = d.querySelector('#requestForm');
  form.elements.name.value = 'Иван';
  form.elements.phone.value = '+79110000000';
  let posted = null;
  window.fetch = async (url, opts) => {
    if (String(url).includes('/api/requests')) {
      posted = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  form.dispatchEvent(new window.Event('submit', { cancelable: true, bubbles: true }));
  await wait(80);
  check('форма отправляет данные', posted && posted.name === 'Иван');
  check('сообщение об успехе', d.querySelector('#formStatus').classList.contains('is-ok'));
}

async function testAdmin() {
  console.log('\n== Админ-панель (CRM) ==');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/admin/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.confirm = () => true;
  let savedBody = null;

  window.fetch = makeFetch({
    '/api/auth/login': { body: { token: 'tok123', user: FIX.me } },
    '/api/auth/me': { body: FIX.me },
    '/api/admin/content': (opts) => {
      if (opts.method === 'PUT') { savedBody = JSON.parse(opts.body); return { body: { ok: true } }; }
      return { body: content };
    },
    '/api/admin/requests': { body: FIX.requests },
    '/api/crm/stats': { body: FIX.stats },
    '/api/crm/clients/1': { body: FIX.clientDetail },
    '/api/crm/clients': { body: FIX.clients },
    '/api/crm/deals/1/history': { body: [{ from_stage: null, to_stage: 'new', user_name: 'Менеджер', created_at: '2026-11-20 10:00:00' }] },
    '/api/crm/deals': { body: FIX.deals },
    '/api/crm/activities': { body: FIX.activities },
    '/api/crm/users': { body: FIX.users },
    '/api/crm/audit': { body: [{ id: 1, user_id: 1, username: 'admin', action: 'content.save', entity: 'content', entity_id: '', detail: '', created_at: '2026-11-30 10:00:00' }] },
  });

  window.eval(fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8'));
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await wait(80);

  const d = window.document;
  check('экран входа показан', d.querySelector('#loginScreen').style.display !== 'none' && d.querySelector('#app').hidden);

  const lf = d.querySelector('#loginForm');
  lf.elements.username.value = 'admin';
  lf.elements.password.value = 'jetlab2026';
  lf.dispatchEvent(new window.Event('submit', { cancelable: true, bubbles: true }));
  await wait(250);

  check('панель открыта после входа', !d.querySelector('#app').hidden);
  const navCount = d.querySelectorAll('.nav-item').length;
  check('боковое меню: ' + navCount + ' пунктов (18)', navCount === 18);
  check('группы меню: CRM / Сайт / Система', [...d.querySelectorAll('.sidebar__group')].map((g) => g.textContent).join(',') === 'CRM,Сайт,Система');
  check('бейдж заявок = 1', d.querySelector('#badgeRequests') && d.querySelector('#badgeRequests').textContent === '1');
  check('пользователь в шапке', d.querySelector('#userName').textContent === 'Администратор');

  // дашборд
  check('дашборд: 5 стат-карточек', d.querySelectorAll('.stat-card').length === 5);
  check('дашборд: воронка 6 стадий', d.querySelectorAll('.funnel__row').length === 6);
  check('дашборд: KPI-карточки кликабельны (5)', d.querySelectorAll('.stat-card.is-clickable').length === 5);
  check('дашборд: воронка кликабельна (6)', d.querySelectorAll('.funnel__row.is-clickable').length === 6);
  check('дашборд: колонки-виджеты (5+)', d.querySelectorAll('.dash-cols .card').length >= 5);
  check('дашборд: конверсия закрытых', !!d.querySelector('.funnel__winrate'));

  // клиенты
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'clients').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(400); // debounce поиска
  check('клиенты: таблица', d.querySelectorAll('.table tbody tr').length === 1);
  check('клиенты: имя в строке', d.querySelector('.table__main').textContent.includes('Тест Клиент'));
  check('клиенты: сортируемые заголовки (2)', d.querySelectorAll('.th-sort').length === 2);
  check('клиенты: tel-ссылка в таблице', !!d.querySelector('.table__link'));

  // drawer клиента
  d.querySelector('.table tbody tr').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(120);
  check('drawer клиента открыт', !d.querySelector('#drawerRoot').hidden && d.querySelector('.drawer__head h3').textContent === 'Тест Клиент');
  check('drawer: вкладки', d.querySelectorAll('.drawer__tab').length === 3);
  check('drawer: кнопка «Позвонить»', [...d.querySelectorAll('.drawer__head-actions .btn')].some((b) => b.textContent === 'Позвонить'));
  window.eval('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))');
  await wait(30);
  check('drawer закрыт по Escape', d.querySelector('#drawerRoot').hidden);

  // канбан
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'deals').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('канбан: 6 колонок', d.querySelectorAll('.kanban__col').length === 6);
  check('канбан: карточки', d.querySelectorAll('.deal-card').length === 1);
  check('канбан: приоритет важный', d.querySelector('.deal-card').classList.contains('prio-high'));
  check('канбан: подсказка о перетаскивании', d.querySelector('.toolbar__hint') !== null);

  // модалка сделки: инлайн-создание клиента и записи по сделке
  d.querySelector('.deal-card').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(200);
  check('модалка сделки открыта', !!d.querySelector('.modal'));
  check('модалка: инлайн «создать нового клиента»',
    [...d.querySelectorAll('.modal .link-btn')].some((b) => b.textContent.includes('создать нового клиента')));
  check('модалка: блок «Записи и задачи по сделке»',
    [...d.querySelectorAll('.modal .card__title')].some((t) => t.textContent.includes('Записи и задачи')));
  d.querySelector('.modal .modal__head .icon-btn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('модалка закрыта', d.querySelector('#modalRoot').hidden);

  // задачи
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'tasks').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('задачи: строка с чекбоксом', d.querySelectorAll('.task-row input[type=checkbox]').length >= 1);
  check('задачи: форма быстрого добавления', !!d.querySelector('.quick-add'));

  // заявки
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'requests').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('заявка отображена', d.querySelector('.request__name') && d.querySelector('.request__name').textContent === 'Пётр');
  check('заявка: ссылка на сделку в тексте', d.querySelector('.request__msg').textContent.includes('Сделка:'));
  check('заявка: кнопка «К клиенту»', [...d.querySelectorAll('.request__tools .btn')].some((b) => b.textContent.includes('К клиенту')));

  // сотрудники
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'users').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('сотрудники: 2 строки', d.querySelectorAll('.table tbody tr').length === 2);
  check('сотрудники: поле пароля — input[type=password]', !!d.querySelector('#tabBody input[type="password"]'));
  check('сотрудники: кнопка создания', [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent.includes('Создать сотрудника')));

  // журнал
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'audit').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('журнал: запись', d.querySelectorAll('.table tbody tr').length === 1);

  // контент: вкладка Общее
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'settings').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('настройки сайта: поля', d.querySelectorAll('#tabBody .field').length >= 10);

  // контент: правка H1 + сохранение
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'home').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  const h1 = [...d.querySelectorAll('#tabBody input')].find((i) => i.value === content.hero.title);
  check('вкладка Главная: поле H1', !!h1);
  h1.value = 'Новый H1';
  h1.dispatchEvent(new window.Event('input', { bubbles: true }));
  check('панель сохранения появилась', !d.querySelector('#savebar').hidden);
  d.querySelector('#saveBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(80);
  check('контент сохранён через PUT', savedBody && savedBody.hero.title === 'Новый H1');

  // вид меню менеджера
  const mgrDom = new JSDOM(html, { url: 'http://localhost/admin/', runScripts: 'outside-only', pretendToBeVisual: true });
  const mw = mgrDom.window;
  mw.confirm = () => true;
  const MGR = { id: 2, username: 'manager', role: 'manager', full_name: 'Менеджер' };
  mw.fetch = makeFetch({
    '/api/auth/login': { body: { token: 'tok', user: MGR } },
    '/api/auth/me': { body: MGR },
    '/api/crm/stats': { body: FIX.stats },
    '/api/admin/requests': { body: FIX.requests },
  });
  mw.eval(fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8'));
  mw.document.dispatchEvent(new mw.Event('DOMContentLoaded'));
  await wait(60);
  const mlf = mw.document.querySelector('#loginForm');
  mlf.elements.username.value = 'manager';
  mlf.elements.password.value = 'x';
  mlf.dispatchEvent(new mw.Event('submit', { cancelable: true, bubbles: true }));
  await wait(150);
  const mNav = [...mw.document.querySelectorAll('.nav-item')].map((b) => b.dataset.tab);
  check('менеджер: CRM + Заявки + Доступ (6 пунктов)', mNav.length === 6);
  check('менеджер: нет вкладок сайта и сотрудников', !mNav.includes('settings') && !mNav.includes('users') && !mNav.includes('audit'));
  check('менеджер: есть дашборд/клиенты/сделки', mNav.includes('dashboard') && mNav.includes('clients') && mNav.includes('deals'));
}

(async () => {
  await testMainPage();
  await testAdmin();
  console.log(failed ? `\nПРОВАЛЕНО: ${failed}` : '\nВсе проверки пройдены ✓');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
