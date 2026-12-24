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
function check(name, cond, extra) {
  console.log((cond ? '  ✓ ' : '  ✗ ') + name + (cond || !extra ? '' : ` [${extra}]`));
  if (!cond) failed++;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- фикстуры CRM ---------- */
const STAGES = ['new', 'diagnosis', 'approval', 'work', 'done', 'declined'].map((id, i) => ({
  id, name: ['Новые', 'Диагностика', 'Согласование', 'В работе', 'Готово', 'Отклонено'][i],
  color: '#fff', count: 1, sum: 1000,
}));
const FIX = {
  me: { id: 1, username: 'admin', role: 'admin', full_name: 'Администратор',
    email: 'admin@jetlab.test', avatar: '', permissions: ['*'] },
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
    { id: 1, username: 'admin', full_name: 'Администратор', email: 'admin@jetlab.test', role: 'admin', active: 1, created_at: '', clients_count: 0, open_deals: 0 },
    { id: 2, username: 'manager', full_name: 'Менеджер', email: 'manager@jetlab.test', role: 'manager', active: 1, created_at: '', clients_count: 1, open_deals: 1 },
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
  window.eval(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'account.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'support.js'), 'utf8'));
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await wait(120);
  const d = window.document;
  check('DOM: ссылка «Оферта» есть в футере главной',
    !!d.querySelector('.footer__nav a[href="/offer"]'));

  // вход/регистрация и чат поддержки (задача 5)
  check('шапка: кнопка «Вход»', (d.querySelector('#accountBtn') || {}).textContent === 'Вход');
  check('чат: скрыт в маленький значок (круглая кнопка без надписи)',
    !!d.querySelector('.chat-fab') && !d.querySelector('.chat-fab__label'));
  check('чат: бейдж непрочитанных на значке (скрыт без темы)',
    !!d.querySelector('.chat-fab__badge') && d.querySelector('.chat-fab__badge').hidden);
  check('чат: карточка живого уведомления для онлайн-клиента (скрыта)',
    !!d.querySelector('.site-notice') && d.querySelector('.site-notice').hidden);
  d.querySelector('#accountBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('вход: модалка с вкладками Вход/Регистрация',
    !!d.querySelector('#siteModalRoot') && !d.querySelector('#siteModalRoot').hidden
    && d.querySelectorAll('.site-tab').length === 2
    && !!d.querySelector('#siteModalRoot input[type="email"]'));
  d.querySelector('.site-modal__close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(20);
  check('вход: модалка закрывается', d.querySelector('#siteModalRoot').hidden);
  d.querySelector('.chat-fab').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('чат: панель открылась, форма старта темы',
    !d.querySelector('.chat-panel').hidden && !d.querySelector('.chat-meta').hidden);
  d.querySelector('.chat-panel__close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(260); // свёртка: панель скрывается с анимацией (~160 мс)
  check('чат: закрытие — панель скрыта, значок остался',
    d.querySelector('.chat-panel').hidden && !!d.querySelector('.chat-fab'));

  // клиентский контракт: токен в X-Visitor-Token, сеть не обнуляет чат, профиль со списком обращений
  const supportSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'support.js'), 'utf8');
  const accountSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'account.js'), 'utf8');
  check('чат: visitor-токен уходит в X-Visitor-Token (иначе400 и переписка не грузится)',
    supportSrc.includes("headers['X-Visitor-Token'] = token"));
  check('чат: сбой сети не стирает токен (только 400/404)',
    supportSrc.includes('e.status !== 400') && supportSrc.includes('e.status !== 404'));
  check('профиль: список обращений клиента (site/threads + openThread)',
    accountSrc.includes('/api/site/threads') && supportSrc.includes('openThread'));
  check('чат: фоновый опрос бейджа при свёрнутой панели (F5 не теряет ответы)',
    supportSrc.includes('chat-fab__badge') && supportSrc.includes('jetlab_support_seen')
    && supportSrc.includes('syncBadgeTimer'));
  check('чат: уведомление один раз на ответ (notifyIfNew + notified-map)',
    supportSrc.includes('notifyIfNew') && supportSrc.includes('jetlab_support_notified')
    && supportSrc.includes('site-notice'));
  const adminSrc2 = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
  check('CRM: бейдж поддержки — опрос 15с + звук при новых',
    adminSrc2.includes('setInterval(pollSupportUnread, 15000)')
    && adminSrc2.includes("if (chatNotifyOn()) chatBeep()"));
  check('CRM: настройки CRM в админке (интеграции MAX/TG/ВК + выгрузки)',
    adminSrc2.includes("title: 'Настройки CRM'")
    && adminSrc2.includes('/api/admin/settings/crm')
    && adminSrc2.includes('exportCsv')
    && adminSrc2.includes("'max', name: 'MAX'")
    && adminSrc2.includes("'telegram', name: 'Telegram'")
    && adminSrc2.includes("'vk', name: 'ВКонтакте'"));
  check('CRM: реклассификация заявки в ремонт и обратно (кнопки)',
    adminSrc2.includes('to-repair') && adminSrc2.includes('from-repair')
    && adminSrc2.includes('🔧 В ремонт') && adminSrc2.includes('В заявки'));
  const accountSrc2 = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'account.js'), 'utf8');
  check('профиль: данные, смена пароля и почтовые уведомления',
    accountSrc2.includes('/api/site/me') && accountSrc2.includes('/api/site/password')
    && accountSrc2.includes('email_notify') && accountSrc2.includes('data-profile')
    && accountSrc2.includes('data-pass'));
  check('профиль: широкая модалка и блочная сетка (не сплошной список)',
    accountSrc2.includes('site-modal--wide') && accountSrc2.includes('site-account__grid')
    && accountSrc2.includes('site-account__block'));
  check('CRM: Сделки, задачи и заявки объединены в один раздел',
    adminSrc2.includes("id: 'work', title: 'Сделки и заявки'")
    && adminSrc2.includes('renderWorkTab')
    && adminSrc2.includes('work-tabs'));
  const idxSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('футер: ссылка «Оферта» на страницу /offer', idxSrc.includes('href="/offer"'));
  const METRIKA = 'mc.yandex.ru/metrika/tag.js?id=115547344';
  const pages = ['index.html', 'about.html', 'field.html'].map((f) =>
    [f, fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8')]);
  const serverSrcMet = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  pages.push(['server.js (/offer)', serverSrcMet]);
  pages.forEach(([name, src]) => {
    const at = src.indexOf(METRIKA);
    const headEnd = src.indexOf('</head>') >= 0 ? src.indexOf('</head>') : src.length;
    check('Метрика 115547344: ' + name + ' — в <head>, выше </head>',
      at > 0 && at < headEnd && src.indexOf('ym(115547344') > 0
      && src.includes('mc.yandex.ru/watch/115547344'));
    if (name.endsWith('.html')) {
      check('Метрика рано: ' + name + ' — до <title>', at < src.indexOf('<title>'));
    }
  });
  const robotsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'robots.txt'), 'utf8');
  check('robots.txt: правила для Яндекса и запрет админки/ API',
    robotsSrc.includes('User-agent: Yandex') && robotsSrc.includes('Allow: /')
    && robotsSrc.includes('Disallow: /admin') && robotsSrc.includes('Disallow: /api/')
    && robotsSrc.includes('Disallow: /field.html'));
  const offerSrc = fs.readFileSync(path.join(__dirname, '..', 'data', 'offer.default.txt'), 'utf8');
  check('оферта: актуальные контакты (Народная, телефон, gmail, карта)',
    offerSrc.includes('Народная, 23/17') && offerSrc.includes('+7-911-692-50-75')
    && offerSrc.includes('jetlabpskov@gmail.com') && offerSrc.includes('CXh3nPzL')
    && !offerSrc.includes('Некрасова') && !offerSrc.includes('info@jetlab-pskov.ru'));
  check('шапка: статический фолбэк телефона обновлён',
    idxSrc.includes('+7-911-692-50-75') && !idxSrc.includes('55-45-05'));
  check('регистрация: чекбокс согласия с офертой (обязательный)',
    accountSrc2.includes('site-agree') && accountSrc2.includes('agreed') && accountSrc2.includes('/offer'));
  check('админ: вкладка «Оферта» — текст и копирайт подвала',
    adminSrc2.includes("title: 'Оферта'") && adminSrc2.includes("key: 'offer'")
    && adminSrc2.includes('Строка копирайта'));

  check('заголовок H1 из контента', d.querySelector('.hero__title').textContent === content.hero.title);
  check('логотип в герое', d.querySelector('.hero__logo-text').textContent === 'JetLab');
  check('бегущая строка заполнена', d.querySelectorAll('.marquee__item').length === content.marquee.length * 2);
  check('карточки преимуществ: ' + content.advantages.length, d.querySelectorAll('.advantage').length === content.advantages.length);
  check('карточки услуг: ' + content.services.length, d.querySelectorAll('.service').length === content.services.length);
  check('цены: вкладки и панели', d.querySelectorAll('.prices__tab').length === content.prices.length && d.querySelectorAll('.price-panel').length === content.prices.length);
  check('строки прайса', d.querySelectorAll('.price-row').length === content.prices.reduce((n, c) => n + c.items.length, 0));
  check('этапы работы', d.querySelectorAll('.step').length === content.process.length);
  check('блок «О компании» переехал с главной', !d.querySelector('#about') && !d.querySelector('#statsGrid'));
  const proc = d.querySelector('#process');
  const adv = d.querySelector('#advantages');
  const hero = d.querySelector('.hero');
  check('«Как мы работаем» — сразу под главным блоком',
    !!(hero && proc && adv)
    && !!(hero.compareDocumentPosition(proc) & 4 /* DOCUMENT_POSITION_FOLLOWING */)
    && !!(proc.compareDocumentPosition(adv) & 4 /* DOCUMENT_POSITION_FOLLOWING */));
  check('ссылка «О нас» ведёт на /about.html',
    [...d.querySelectorAll('a')].filter((a) => a.getAttribute('href') === '/about.html').length >= 2);
  check('секции отзывов и вопросов убраны',
    !d.querySelector('#reviews') && !d.querySelector('#faq')
    && ![...d.querySelectorAll('a')].some((a) => a.hash === '#reviews' || a.hash === '#faq'));

  // светлая тема и анимированный фон (читаем палитру из файла стилей)
  const siteCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  check('палитра: светлая тема сайта',
    /color-scheme:\s*light/.test(siteCss) && /--bg:\s*#ffffff/.test(siteCss)
    && !/--bg:\s*#070707/.test(siteCss));
  check('логотип: серая полоса стала чёрной', /--gray:\s*#101013/.test(siteCss));
  check('чат скрыт по [hidden]: display:none !important (панель не видна при открытии)',
    /\[hidden\]\s*\{\s*display:\s*none\s*!important/.test(siteCss));
  check('шапка: обводка + закругление, при скролле без тёмного фона',
    /\.header__inner \{[^}]*border: 1px solid var\(--line\)/.test(siteCss)
    && /\.header__inner \{[^}]*border-radius: var\(--radius\)/.test(siteCss)
    && !/\.header\.is-solid\s*\{[^}]*rgba\(7/.test(siteCss));
  const streaksSvg = fs.readFileSync(path.join(__dirname, '..', 'public', 'img', 'streaks.svg'), 'utf8');
  check('логотип и фон: розовый → красный',
    /--red:\s*#dc2626/.test(siteCss)
    && streaksSvg.includes('hsl(0 100%') && !streaksSvg.includes('hsl(315'));
  check('бирюзовый → синий (палитра и фон)',
    /--blue:\s*#2563eb/.test(siteCss) && /--blue-ink:\s*#1d4ed8/.test(siteCss)
    && streaksSvg.includes('hsl(217') && !streaksSvg.includes('hsl(190'));
  check('серые зоны — матовое стекло (frosted glass)',
    /\.section--alt \{[^}]*backdrop-filter: blur\(16px\)/.test(siteCss)
    && /\.marquee \{[^}]*backdrop-filter: blur\(14px\)/.test(siteCss)
    && /\.footer \{[^}]*backdrop-filter: blur\(16px\)/.test(siteCss)
    && /\.about__panel \{[^}]*backdrop-filter: blur\(14px\)/.test(siteCss)
    && /\.map \{[^}]*backdrop-filter: blur\(14px\)/.test(siteCss)
    && siteCss.includes('rgba(245,245,247,.55)')); // секции: дымка, а не плотный серый
  check('фон: слой штрихов с дрейфом от прокрутки',
    siteCss.includes('body::before') && siteCss.includes('--bg-shift'));

  // параллакс при прокрутке
  Object.defineProperty(window, 'scrollY', { value: 600, configurable: true });
  window.dispatchEvent(new window.Event('scroll'));
  await wait(60);
  check('параллакс: штрихи героя сдвигаются при прокрутке',
    (d.querySelector('.hero__streaks').style.transform || '').includes('210'),
    `got ${d.querySelector('.hero__streaks').style.transform}`);
  check('параллакс: общий фон дрейфует (CSS-переменная)',
    d.documentElement.style.getPropertyValue('--bg-shift') !== '');
  check('селект формы заявки', d.querySelectorAll('#formService option').length === content.requestForm.services.length);
  check('SEO title подставлен', d.title === content.seo.title);

  const mapLink = d.querySelector('#mapLink');
  check('карта: явная ссылка из настроек (карточка Яндекс) важнее поиска по адресу',
    !!mapLink && mapLink.getAttribute('href') === 'https://yandex.ru/maps/-/CXh3nPzL',
    mapLink ? mapLink.getAttribute('href') : 'нет #mapLink');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'main.js'), 'utf8');
  check('карта: фолбэк поиска по адресу сохранён', mainSrc.includes('yandex.ru/maps/?text='));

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

async function testAboutPage() {
  console.log('\n== Отдельная страница /about.html ==');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'about.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/about.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.IntersectionObserver = class { constructor(cb) { this.cb = cb; } observe(el) { this.cb([{ target: el }]); } disconnect() {} unobserve() {} };
  window.fetch = makeFetch({
    '/api/content': { body: content },
    '/api/reviews': { body: [] },
    '/api/settings': { body: {} },
  });
  window.eval(fs.readFileSync(path.join(__dirname, '..', 'public', 'js/main.js'), 'utf8'));
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await wait(120);
  const d = window.document;

  check('H1 — заголовок about.title', (d.querySelector('.hero__title') || {}).textContent === content.about.title);
  check('тексты о компании на месте', d.querySelectorAll('.about__body p').length >= 2);
  check('статистика переехала сюда', d.querySelectorAll('.stat').length === content.about.stats.length);
  const cta = d.querySelector('.about__panel .btn');
  check('CTA ведёт на главную #contacts', !!cta && cta.getAttribute('href') === '/#contacts');
  check('шапка и бургер страницы', !!d.querySelector('#header') && !!d.querySelector('#burger'));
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
    '/api/admin/settings/smtp': { body: { host: '', port: 587, secure: false, user: '', from: '', pass_set: false, configured: false } },
    '/api/crm/stats': { body: FIX.stats },
    '/api/crm/clients/1': { body: FIX.clientDetail },
    '/api/crm/clients': { body: FIX.clients },
    '/api/crm/deals/1/history': { body: [{ from_stage: null, to_stage: 'new', user_name: 'Менеджер', created_at: '2026-11-20 10:00:00' }] },
    '/api/crm/deals': { body: FIX.deals },
    '/api/crm/activities': { body: FIX.activities },
    '/api/crm/users': { body: FIX.users },
    // порядок ключей важен: '/api/field/visits/1' должен матчиться раньше '/api/field/visits'
    '/api/field/visits/1': { body: {
      id: 1, number: 'В-0001', client_id: 1, client_name: 'Тест Клиент', client_phone: '',
      repair_order_id: null, repair_number: null, title: 'Обследование офиса',
      address: 'Псков, ул. Ленина, 5', planned_at: '2026-12-01 10:00',
      engineer_id: 2, engineer_name: 'Менеджер', status: 'scheduled',
      status_name: 'Запланирован', status_color: '#3b82f6', result: '',
      created_at: '2026-11-30 10:00:00', updated_at: '2026-11-30 10:00:00', closed_at: null,
      rights: { create: true, update: true, delete: false },
      events: [{ id: 1, kind: 'create', text: '', user_name: 'Администратор',
        created_at: '2026-11-30 10:00:00', lat: null, lng: null }],
    } },
    '/api/field/visits': { body: {
      visits: [{
        id: 1, number: 'В-0001', client_id: 1, client_name: 'Тест Клиент', client_phone: '',
        repair_order_id: null, repair_number: null, title: 'Обследование офиса',
        address: 'Псков, ул. Ленина, 5', planned_at: '2026-12-01 10:00',
        engineer_id: 2, engineer_name: 'Менеджер', status: 'scheduled',
        status_name: 'Запланирован', status_color: '#3b82f6', result: '',
        created_at: '2026-11-30 10:00:00', updated_at: '2026-11-30 10:00:00', closed_at: null,
      }],
      statuses: [
        { code: 'scheduled', name: 'Запланирован', color: '#3b82f6' },
        { code: 'on_way', name: 'В пути', color: '#f59e0b' },
        { code: 'on_site', name: 'На месте', color: '#a855f7' },
        { code: 'done', name: 'Выполнен', color: '#3ddc84' },
        { code: 'cancelled', name: 'Отменён', color: '#8a8a92' },
      ],
      engineers: [{ id: 2, username: 'manager', full_name: 'Менеджер' }],
      rights: { create: true, update: true, delete: false },
    } },
    '/api/repair/orders/1': { body: {
      id: 1, number: 'Р-0001', client_id: 1, client_name: 'Интегро Клиент', client_phone: '',
      deal_id: null, unit_type: 'Принтер', manufacturer: 'HP', model: 'LaserJet M404',
      serial: 'SN-9', complaint: 'Не печатает', diagnosis: 'Заменён картридж', engineer_id: null, engineer_name: null,
      status: 'new', price: 4500, price_approved: 1, due_date: null, warranty_until: null,
      created_at: '2026-11-30 10:00:00', updated_at: '2026-11-30 10:00:00', closed_at: null,
      parts: [{ name: 'Картридж CF259X', qty: 1, price: 3500 }], events: [], parts_total: 3500,
      rights: { create: true, update: true, delete: true },
    } },
    '/api/support/threads/1': { body: {
      thread: {
        id: 1, status: 'open', name: 'Гость Чата', email: 'guest@example.com',
        site_user_id: null, created_at: '2026-11-30 11:00:00', updated_at: '2026-11-30 11:01:00',
        user_name: null, user_email: null, last_seen_at: null,
      },
      messages: [
        { id: 1, author: 'visitor', text: 'Не включается принтер', created_at: '2026-11-30 11:00:00', user_name: '' },
        { id: 2, author: 'auto', text: 'Здравствуйте! Мы на связи.', created_at: '2026-11-30 11:00:30', user_name: 'Автоответчик' },
        { id: 3, author: 'staff', text: 'Опишите модель устройства.', created_at: '2026-11-30 11:01:00', user_name: 'Администратор' },
      ],
    } },
    '/api/support/threads': { body: { threads: [{
      id: 1, status: 'open', name: 'Гость Чата', email: 'guest@example.com',
      site_user_id: null, visitor_unread: 2, messages_count: 3,
      last_text: 'Не включается принтер', updated_at: '2026-11-30 11:01:00',
      user_name: null, user_email: null,
    }] } },
    '/api/admin/site-users': { body: { users: [
      { id: 1, email: 'client@site.test', name: 'Клиент Сайта', phone: '+79990001122',
        confirmed_at: null, last_seen_at: '2026-11-30 10:00:00', created_at: '2026-11-30 09:00:00', threads_count: 2 },
      { id: 2, email: 'confirmed@site.test', name: 'Подтверждённый', phone: '',
        confirmed_at: '2026-11-30 09:30:00', last_seen_at: null, created_at: '2026-11-30 08:00:00', threads_count: 0 },
    ] } },
    '/api/support/settings': { body: {
      greeting: 'Здравствуйте! Мы на связи.', hours: 'Пн–Пт 9:00–18:00', rules: [],
      llm_enabled: false, llm_base_url: 'https://api.openai.com/v1', llm_model: '', llm_key_set: false,
    } },
    '/api/mail/log': { body: {
      log: [{ id: 1, created_at: '2026-11-30 11:00:00', from_addr: 'support@ijetlab.ru',
        to_addr: 'client@example.com', subject: 'Заказ готов', status: 'sent', error: '', sender: 'Администратор' }],
      from: ['no-reply@ijetlab.ru', 'support@ijetlab.ru', 'service@ijetlab.ru', 'info@ijetlab.ru'],
    } },
    '/api/repair/orders': { body: {
      orders: [{
        id: 1, number: 'Р-0001', client_id: 1, client_name: 'Интегро Клиент', client_phone: '',
        deal_id: null, unit_type: 'Принтер', manufacturer: 'HP', model: 'LaserJet M404',
        serial: 'SN-9', complaint: 'Не печатает', diagnosis: '', engineer_id: null, engineer_name: null,
        status: 'new', price: 4500, price_approved: 1, due_date: null, warranty_until: null,
        created_at: '2026-11-30 10:00:00', updated_at: '2026-11-30 10:00:00', closed_at: null,
        parts: [], events: [], parts_total: 0,
        rights: { create: true, update: true, delete: true },
      }],
      statuses: [
        { id: 1, code: 'new', name: 'Новая заявка', color: '#3b82f6', sort_order: 1 },
        { id: 2, code: 'ready', name: 'Готова к выдаче', color: '#22c55e', sort_order: 9 },
      ],
      engineers: [{ id: 2, username: 'manager', full_name: 'Менеджер' }],
      rights: { create: true, update: true, delete: true },
    } },
    '/api/repair/statuses': { body: [
      { id: 1, code: 'new', name: 'Новая заявка', color: '#3b82f6', sort_order: 1 },
      { id: 2, code: 'ready', name: 'Готова к выдаче', color: '#22c55e', sort_order: 9 },
    ] },
    '/api/crm/roles': { body: {
      roles: [
        { code: 'admin', name: 'Системный администратор', description: '', permissions: ['*'], is_system: true },
        { code: 'manager', name: 'Менеджер', description: '', permissions: ['dashboard.view', 'crm.view'], is_system: true },
        { code: 'accountant', name: 'Бухгалтер', description: '', permissions: ['finance.view'], is_system: true },
      ],
      matrix: [
        { module: 'crm', title: 'Клиенты и сделки', actions: ['view', 'create', 'delete'] },
        { module: 'finance', title: 'Бухгалтерия', actions: ['view', 'delete'] },
      ],
    } },
    '/api/crm/audit': { body: [{ id: 1, user_id: 1, username: 'admin', action: 'content.save', entity: 'content', entity_id: '', detail: '', created_at: '2026-11-30 10:00:00' }] },
    '/api/finance/transactions': { body: {
      rows: [
        { id: 1, type: 'income', category: 'Монтаж', amount: 23200, date: '2026-11-30', comment: 'Приход по смете', project_title: 'Склад', deal_title: null, created_by_name: 'Администратор' },
        { id: 2, type: 'expense', category: 'Запчасти и материалы', amount: 14500, date: '2026-11-30', comment: '', project_title: null, deal_title: null, created_by_name: 'Администратор' },
      ],
      totals: {
        income: 23200, expense: 14500, profit: 8700,
        by_category: [
          { type: 'income', category: 'Монтаж', total: 23200, cnt: 1 },
          { type: 'expense', category: 'Запчасти и материалы', total: 14500, cnt: 1 },
        ],
      },
      categories: { income: ['Монтаж'], expense: ['Запчасти и материалы'] },
    } },
    // порядок ключей важен: '/projects/1' должен матчиться раньше '/projects'
    '/api/install/projects/1': { body: {
      id: 1, title: 'Видеонаблюдение склад', kind: 'video', status: 'work',
      client_id: 1, client_name: 'Тест Клиент', client_phone: '', address: 'Псков, ул. Складская, 1',
      start_date: null, end_date: null, comment: '', created_by_name: 'Администратор',
      created_at: '2026-11-20 10:00:00', updated_at: '2026-11-30 10:00:00',
      items: [
        { id: 11, project_id: 1, section: 'Работы', name: 'Монтаж уличной камеры', unit: 'точка', qty: 4, price_cost: 0, price_sell: 0, price_work: 800, sort_order: 0 },
        { id: 12, project_id: 1, section: 'Оборудование', name: 'Камера IP', unit: 'шт', qty: 4, price_cost: 2500, price_sell: 3500, price_work: 0, sort_order: 1 },
      ],
      transactions: [{ id: 1, type: 'income', category: 'Монтаж', amount: 23200, date: '2026-11-30', comment: 'Приход по смете' }],
      totals: { items_count: 2, total_cost: 10000, total_sell: 14000, total_work: 3200, total_client: 17200, total_profit: 7200 },
    } },
    '/api/install/projects': { body: [
      { id: 1, title: 'Видеонаблюдение склад', kind: 'video', status: 'work', client_name: 'Тест Клиент', address: 'Псков, ул. Складская, 1', items_count: 2, total_cost: 10000, total_sell: 14000, total_work: 3200, total_client: 17200, total_profit: 7200, updated_at: '2026-11-30 10:00:00' },
    ] },
    '/api/install/catalog': { body: [
      { id: 1, kind: 'work', section: 'Видеонаблюдение — работы', name: 'Монтаж уличной камеры', unit: 'точка', price_cost: 0, price_sell: 0, price_work: 800 },
      { id: 2, kind: 'material', section: 'Видеонаблюдение — оборудование', name: 'Камера уличная IP 4МП (IP67)', unit: 'шт', price_cost: 2500, price_sell: 3500, price_work: 0 },
    ] },
    '/api/chat/unread': { body: { count: 2 } },
    '/api/chat/read': { body: { ok: true } },
    '/api/chat/members': { body: [
      { id: 1, name: 'Администратор', role: 'admin' },
      { id: 2, name: 'Менеджер', role: 'manager' },
    ] },
    '/api/chat/messages': (opts) => {
      if (opts.method === 'POST') {
        const b = JSON.parse(opts.body);
        return { body: {
          id: 99, user_id: 1, user_name: 'Администратор', is_admin: true,
          text: b.text, edited: false, edited_at: null,
          created_at: '2026-11-30 13:00:00',
          attachments: (b.files || []).map((f, i) => ({ id: 'att' + i, filename: f.name, mime: f.mime, size: 100 })),
        } };
      }
      return { body: {
        messages: [{
          id: 1, user_id: 2, user_name: 'Менеджер', is_admin: false,
          text: 'Привет, **жирный** и *курсив*\n> цитата\n@Администратор, посмотри',
          edited: true, edited_at: '2026-11-30 12:01:00',
          created_at: '2026-11-30 12:00:00', attachments: [], avatar: 'u2-1700000000000.png',
        }],
        has_more: true,
      } };
    },
  });

  window.eval(fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8'));
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await wait(80);

  const d = window.document;
  check('экран входа показан', d.querySelector('#loginScreen').style.display !== 'none' && d.querySelector('#app').hidden);

  // восстановление пароля: вид «Забыли пароль?»
  check('логин: ссылка «Забыли пароль?»', !!d.querySelector('#forgotLink'));
  d.querySelector('#forgotLink').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('логин: вид восстановления открыт', !d.querySelector('#forgotView').hidden && d.querySelector('#loginForm').hidden);
  d.querySelector('#forgotBack').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('логин: возврат к форме входа', !d.querySelector('#loginForm').hidden && d.querySelector('#forgotView').hidden);

  const lf = d.querySelector('#loginForm');
  lf.elements.username.value = 'admin';
  lf.elements.password.value = 'jetlab2026';
  lf.dispatchEvent(new window.Event('submit', { cancelable: true, bubbles: true }));
  await wait(250);

  check('панель открыта после входа', !d.querySelector('#app').hidden);
  const navCount = d.querySelectorAll('.nav-item').length;
  check('боковое меню: ' + navCount + ' пунктов (24)', navCount === 24);
  await wait(150); // первый опрос бейджа поддержки (showApp → pollSupportUnread)
  const supBadge = d.querySelector('#badgeSupport');
  check('уведомление в CRM: бейдж «Поддержка» = 2 (mock visitor_unread)',
    !!supBadge && !supBadge.hidden && supBadge.textContent === '2',
    supBadge ? `hidden=${supBadge.hidden} text=${supBadge.textContent}` : 'нет элемента');
  check('группы меню: CRM / Монтаж / Финансы / Сайт / Система',
    [...d.querySelectorAll('.sidebar__group')].map((g) => g.textContent).join(',') === 'CRM,Монтаж,Финансы,Сайт,Система');
  check('бейдж заявок = 1', d.querySelector('#badgeRequests') && d.querySelector('#badgeRequests').textContent === '1');
  check('бейдж чата = 2', d.querySelector('#badgeChat') && d.querySelector('#badgeChat').textContent === '2' && !d.querySelector('#badgeChat').hidden);
  check('пользователь в шапке', d.querySelector('#userName').textContent === 'Администратор');

  // меню профиля: кнопка, пункки по правам, модалка профиля
  check('шапка: кнопка меню профиля с аватаром', !!d.querySelector('#profileMenuBtn') && !!d.querySelector('#userAvatar'));
  d.querySelector('#profileMenuBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('меню профиля открылось', !d.querySelector('#profileMenu').hidden);
  check('меню: Профиль / Админ-панель / CRM / Выйти',
    !!d.querySelector('#menuProfile') && !d.querySelector('#menuAdmin').hidden
    && !d.querySelector('#menuCrm').hidden && !!d.querySelector('#menuLogout'));
  d.querySelector('#menuProfile').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(50);
  check('профиль: модалка открыта', !d.querySelector('#modalRoot').hidden
    && /Профиль/.test((d.querySelector('#modalRoot .modal') || {}).textContent || ''));
  check('профиль: аватар, почта, смена пароля',
    !!d.querySelector('#modalRoot .profile-av')
    && [...d.querySelectorAll('#modalRoot input')].some((i) => i.type === 'email')
    && /Смена пароля/.test(d.querySelector('#modalRoot').textContent || ''));
  const pmOv = d.querySelector('#modalRoot .modal-overlay');
  pmOv.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  pmOv.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('профиль: модалка закрыта', d.querySelector('#modalRoot').hidden);
  check('меню закрылось после действия', d.querySelector('#profileMenu').hidden);
  check('вкладок «Отзывы» и «Вопросы» нет',
    ![...d.querySelectorAll('.nav-item')].some((b) => /Отзыв|Вопрос/.test(b.textContent)));

  // поддержка (чат сайта) и почта — новые разделы (задача 5)
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'support').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(140);
  check('поддержка: вкладка открывается',
    /Настройки чата и автоответчика/.test((d.querySelector('#tabBody') || {}).textContent || ''));
  check('поддержка: темы + правила автоответчика + LLM-задел',
    !!d.querySelector('.support-threads .support-thread')
    && !!d.querySelector('.rules-box')
    && /ИИ-автоответчик/.test((d.querySelector('#tabBody') || {}).textContent || ''),
    'threads=' + d.querySelectorAll('.support-thread').length
    + ' rules=' + !!d.querySelector('.rules-box')
    + ' txt=' + ((d.querySelector('#tabBody') || {}).textContent || '').slice(0, 600));
  d.querySelector('.support-thread').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(90);
  check('поддержка: переписка и поле ответа', !!d.querySelector('.support-msg') && !!d.querySelector('.support-reply'));
  await wait(120); // асинхронная карточка «Пользователи сайта»
  check('поддержка: карточка «Пользователи сайта» (список + действия)',
    /Пользователи сайта/.test((d.querySelector('#tabBody') || {}).textContent || '')
    && /client@site\.test/.test((d.querySelector('#tabBody') || {}).textContent || '')
    && [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent === 'Подтвердить')
    && [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent === 'Письмо'),
    ((d.querySelector('#tabBody') || {}).textContent || '').slice(0, 300));
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'mail').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(140);
  check('почта: отправка + журнал исходящих',
    /Новое письмо/.test((d.querySelector('#tabBody') || {}).textContent || '')
    && /Журнал исходящих/.test((d.querySelector('#tabBody') || {}).textContent || ''));
  check('почта: from-list (4 адреса)',
    d.querySelectorAll('#tabBody [name=from] option').length === 4,
    `got ${d.querySelectorAll('#tabBody [name=from] option').length}`);
  // вернуться на дашборд для последующих проверок
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'dashboard').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(80);

  // переключатель тем: тёмная по умолчанию, светлая — как на сайте
  check('переключатель темы в шапке', !!d.querySelector('#themeSwitch')
    && d.querySelectorAll('.theme-switch__btn').length === 2);
  check('тема по умолчанию тёмная', d.documentElement.dataset.theme === 'dark');
  d.querySelector('[data-theme-set="light"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  check('тема переключена на светлую и сохранена',
    d.documentElement.dataset.theme === 'light'
    && window.localStorage.getItem('jetlab_theme') === 'light'
    && d.querySelector('[data-theme-set="light"]').classList.contains('is-active'));
  d.querySelector('[data-theme-set="dark"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  check('тема возвращена в тёмную',
    d.documentElement.dataset.theme === 'dark' && window.localStorage.getItem('jetlab_theme') === 'dark');

  // сворачиваемые группы меню
  const clickGroup = async (name) => {
    const g = [...d.querySelectorAll('.sidebar__group')].find((x) => x.textContent === name);
    g.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(30);
  };
  await clickGroup('CRM');
  check('группа CRM свёрнута: 17 пунктов (7 скрыто)', d.querySelectorAll('.nav-item').length === 17,
    `got ${d.querySelectorAll('.nav-item').length}`);
  check('состояние группы в localStorage',
    (JSON.parse(window.localStorage.getItem('jetlab_menuGroups') || '{}').CRM) === 1);
  check('свёрнутая группа помечена is-collapsed',
    [...d.querySelectorAll('.sidebar__group')].find((x) => x.textContent === 'CRM').classList.contains('is-collapsed'));
  await clickGroup('CRM');
  check('группа CRM раскрыта: 24 пункта', d.querySelectorAll('.nav-item').length === 24,
    `got ${d.querySelectorAll('.nav-item').length}`);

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
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'work').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('объединённый раздел: вкладки Сделки / Задачи / Заявки',
    d.querySelectorAll('.work-tabs__btn').length === 3
    && d.querySelector('.work-tabs__btn.is-active').dataset.sub === 'deals');
  d.querySelector('.work-tabs__btn[data-sub="deals"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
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
  d.querySelector('.work-tabs__btn[data-sub="tasks"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('задачи: строка с чекбоксом', d.querySelectorAll('.task-row input[type=checkbox]').length >= 1);
  check('задачи: форма быстрого добавления', !!d.querySelector('.quick-add'));

  // заявки
  d.querySelector('.work-tabs__btn[data-sub="requests"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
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
  check('сотрудники: колонка «Почта»', /Почта/.test((d.querySelector('#tabBody table thead') || {}).textContent || ''));
  check('сотрудники: поле почты при создании', !!d.querySelector('#tabBody input[type="email"]'));
  check('сотрудники: карточка SMTP-настроек',
    /Восстановление пароля по почте/.test((d.querySelector('#tabBody') || {}).textContent || ''));
  check('сотрудники: почта в строках', /admin@jetlab\.test/.test((d.querySelector('#tabBody table tbody') || {}).textContent || ''));

  // доступ: роли и права
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'access').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(80);
  check('доступ: карточка «Роли и права»', !!d.querySelector('.roles-card'));
  check('доступ: чипы ролей и матрица прав',
    d.querySelectorAll('.roles-chip').length === 3
    && d.querySelectorAll('.roles-matrix input[type="checkbox"]').length === 5,
    `chips=${d.querySelectorAll('.roles-chip').length} cb=${d.querySelectorAll('.roles-matrix input[type="checkbox"]').length}`);
  check('доступ: кнопка «Новая роль»',
    [...d.querySelectorAll('.roles-card .btn')].some((b) => b.textContent.includes('Новая роль')));

  // сервисный центр: экран «Ремонт»
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'repair').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(80);
  check('ремонт: статистика (4 карточки)', d.querySelectorAll('#tabBody .stat-card').length === 4,
    `got ${d.querySelectorAll('#tabBody .stat-card').length}`);
  check('ремонт: список заказов и статус-чип',
    d.querySelectorAll('#tabBody .table tbody tr').length === 1
    && /Новая заявка/.test(d.querySelector('#tabBody .table tbody tr td:nth-child(4)')?.textContent || ''));
  check('ремонт: кнопки «Новый ремонт» и «Статусы»',
    [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent.includes('Новый ремонт'))
    && [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent.includes('Статусы')));

  // документы: Акт/Счёт/Чек — модалка с iframe (фикс попап-блокера)
  d.querySelector('#tabBody .table tbody tr').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(160);
  const docBtns = [...d.querySelectorAll('#modalRoot .btn')].map((b) => b.textContent);
  check('ремонт: кнопки Акт работ / Счёт / Чек',
    docBtns.includes('Акт работ') && docBtns.includes('Счёт') && docBtns.includes('Чек'),
    docBtns.join('|'));
  [...d.querySelectorAll('#modalRoot .btn')].find((b) => b.textContent === 'Акт работ')
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(70);
  const docFrame = d.querySelector('#modalRoot .doc-frame');
  check('ремонт: акт в модалке (iframe srcdoc, без window.open)',
    !!docFrame && (docFrame.getAttribute('srcdoc') || '').includes('АКТ ВЫПОЛНЕННЫХ РАБОТ'));
  const docOv = d.querySelector('#modalRoot .modal-overlay');
  docOv.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  docOv.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(50);

  // === окно ремонта: устойчивость к Esc / перетаскиванию + черновик ===
  const rNewBtn = [...d.querySelectorAll('#app button')].find((b) => b.textContent === '+ Новый ремонт');
  rNewBtn.click();
  await wait(150); // сборка окна + подгрузка клиентов
  check('ремонт: окно создания открылось', !!d.querySelector('#modalRoot .modal') && !d.querySelector('#modalRoot').hidden);

  const rInp = d.querySelector('#modalRoot input');
  if (rInp) {
    // Esc в поле ввода не должен «сбрасывать» окно (иначе теряется ввод)
    rInp.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(30);
    check('ремонт: Esc в поле ввода не закрывает окно', !d.querySelector('#modalRoot').hidden);

    // черновик: заполняем поле (debounce 300мс)…
    rInp.value = 'Тест-черновик-1';
    rInp.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait(400);
  } else {
    check('ремонт: Esc в поле ввода не закрывает окно', false, 'нет поля ввода в окне');
  }

  // перетаскивание: нажатие началось на карточке, «отпускание» на подложке — окно не закрывается
  const rOverlay = d.querySelector('#modalRoot .modal-overlay');
  const rCard = d.querySelector('#modalRoot .modal');
  rCard.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  rOverlay.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(50);
  check('ремонт: перетаскивание с кнопки не закрывает окно', !d.querySelector('#modalRoot').hidden);

  // честный клик по подложке — закрывает
  rOverlay.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  rOverlay.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(50);
  check('ремонт: клик по подложке закрывает окно', d.querySelector('#modalRoot').hidden);

  // черновик пережил закрытие — переоткрываем, ввод восстановлен
  rNewBtn.click();
  await wait(150);
  const rInp2 = d.querySelector('#modalRoot input');
  check('ремонт: черновик восстановился после переоткрытия', !!rInp2 && rInp2.value === 'Тест-черновик-1',
    `value=${rInp2 ? rInp2.value : 'null'}`);
  const rOv2 = d.querySelector('#modalRoot .modal-overlay');
  if (rOv2) {
    rOv2.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    rOv2.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  }
  try { window.sessionStorage.removeItem('jetlab_draft_repair'); } catch (e) { /* ignore */ }
  await wait(50);

  // выездные работы: экран «Выезды»
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'field').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(80);
  check('выезды: статистика (4 карточки)', d.querySelectorAll('#tabBody .stat-card').length === 4,
    `got ${d.querySelectorAll('#tabBody .stat-card').length}`);
  check('выезды: список и статус-чип',
    d.querySelectorAll('#tabBody .table tbody tr').length === 1
    && /Запланирован/.test(d.querySelector('#tabBody .table tbody tr td:nth-child(4)')?.textContent || ''));
  check('выезды: кнопки «Новый выезд» и «Мобильный»',
    [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent.includes('Новый выезд'))
    && [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent.includes('Мобильный')));

  // журнал
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'audit').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(60);
  check('журнал: запись', d.querySelectorAll('.table tbody tr').length === 1);

  // бухгалтерия
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'finance').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(120);
  check('бухгалтерия: 4 стат-карточки', d.querySelectorAll('.stat-card').length === 4,
    `got ${d.querySelectorAll('.stat-card').length}`);
  check('бухгалтерия: прибыль 8 700 ₽',
    [...d.querySelectorAll('.stat-card')].some((c) => c.querySelector('.stat-card__label').textContent === 'Прибыль'
      && c.querySelector('.stat-card__value').textContent.replace(/\u00A0/g, ' ').includes('8 700')));
  check('бухгалтерия: 2 строки операций', d.querySelectorAll('#tabBody .table tbody tr').length === 2);
  check('бухгалтерия: пилюли приход/расход',
    !!d.querySelector('.pill--in') && !!d.querySelector('.pill--out'));
  check('бухгалтерия: разбивка по категориям (2)', d.querySelectorAll('.cat-row').length === 2);

  // монтаж: список проектов
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'install').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(120);
  check('проекты: 5 стат-карточек', d.querySelectorAll('.stat-card').length === 5,
    `got ${d.querySelectorAll('.stat-card').length}`);
  check('проекты: строка в таблице', d.querySelectorAll('#tabBody .table tbody tr').length === 1);
  check('проекты: пилюли статуса и типа',
    !!d.querySelector('.pill--status-work') && !!d.querySelector('.pill--kind-video'));

  // монтаж: карточка проекта со сметой
  d.querySelector('#tabBody .table tbody tr').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(150);
  check('проект: заголовок', (d.querySelector('.install-head__title') || {}).textContent === 'Видеонаблюдение склад');
  check('проект: итоги (5 карточек)', d.querySelectorAll('.stat-card').length === 5);
  check('смета: 2 позиции', d.querySelectorAll('.est tbody tr:not(.est-section)').length === 2,
    `got ${d.querySelectorAll('.est tbody tr:not(.est-section)').length}`);
  check('смета: 2 секции', d.querySelectorAll('.est-section').length === 2);
  check('смета: итого для клиента в футере (17 200)',
    !!d.querySelector('.est-foot') && d.querySelector('.est-foot').textContent.replace(/\u00A0/g, ' ').includes('17 200'));
  check('смета: поля-инлайн-редактор', d.querySelectorAll('.est .cell-in').length >= 8);
  check('проект: движения по бухгалтерии (1)', d.querySelectorAll('.card .table tbody tr').length >= 1);
  check('проект: кнопки прихода/расхода',
    [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent.includes('Приход по смете'))
    && [...d.querySelectorAll('#tabBody .btn')].some((b) => b.textContent.includes('Расход по смете')));

  // справочник смет
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'catalog').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(120);
  check('справочник: 2 позиции', d.querySelectorAll('#tabBody .table tbody tr:not(.est-section)').length === 2,
    `got ${d.querySelectorAll('#tabBody .table tbody tr:not(.est-section)').length}`);
  check('справочник: пилюли типов', !!d.querySelector('.pill--work') && !!d.querySelector('.pill--mat'));
  check('справочник: подсказка про конструктор', d.body.textContent.includes('конструктор смет'));

  // чат
  [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'chat').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(150);
  check('чат: поле ввода', !!d.querySelector('.chat__input'));
  const chatHtml = (d.querySelector('.chat__list') || {}).innerHTML || '';
  check('чат: форматирование **жирный**', chatHtml.includes('<b>жирный</b>'));
  check('чат: форматирование *курсив*', chatHtml.includes('<i>курсив</i>'));
  check('чат: цитата', chatHtml.includes('<blockquote>цитата</blockquote>'));
  check('чат: упоминание подсвечено', chatHtml.includes('<span class="mention">@Администратор</span>'));
  check('чат: отметка «изменено»', chatHtml.includes('изменено'));
  check('чат: аватар-картинка вместо инициалов', chatHtml.includes('<img') && chatHtml.includes('/api/users/2/avatar'));
  check('чат: бейдж сброшен после открытия', d.querySelector('#badgeChat').hidden);
  check('чат: кнопка «показать ранее»', !!d.querySelector('.chat__older'));
  check('чат: 5 кнопок форматирования', d.querySelectorAll('.chat__fmt[data-fmt]').length === 5,
    `got ${d.querySelectorAll('.chat__fmt[data-fmt]').length}`);

  // эмодзи-панель
  d.querySelector('.chat__emoji-btn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(20);
  check('чат: панель эмодзи открылась', !d.querySelector('.chat__emoji').hidden);
  d.querySelector('.chat__emoji-item').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(20);
  check('чат: эмодзи вставлено в поле', d.querySelector('.chat__input').value.includes('😀'));

  // форматирование выделения
  const cta = d.querySelector('.chat__input');
  cta.value = 'слово';
  cta.focus();
  cta.setSelectionRange(0, 5);
  d.querySelector('.chat__fmt[data-fmt="bold"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(20);
  check('чат: кнопка B оборачивает выделение', cta.value === '**слово**', `got ${JSON.stringify(cta.value)}`);

  // отправка (мок POST вернёт сообщение id 99)
  d.querySelector('.chat__input-row .btn--primary').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(80);
  check('чат: сообщение отправлено и отрисовано', d.querySelectorAll('.msg').length === 2,
    `got ${d.querySelectorAll('.msg').length}`);
  check('чат: отправленный текст отформатирован', (d.querySelector('.chat__list').innerHTML || '').includes('<b>слово</b>'));

  // цитирование
  const quoteBtn = [...d.querySelectorAll('.msg .msg__action')].find((b) => b.textContent === 'Цитировать');
  check('чат: кнопка «Цитировать» у всех сообщений', !!quoteBtn);
  quoteBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  const qta = d.querySelector('.chat__input-row .chat__input');
  check('чат: цитата вставлена в композер', qta.value.startsWith('> **Менеджер**'), `got ${JSON.stringify(qta.value.slice(0, 30))}`);

  // @упоминание
  qta.value = '';
  qta.dispatchEvent(new window.Event('input', { bubbles: true }));
  qta.value = '@Мен';
  qta.focus();
  qta.setSelectionRange(qta.value.length, qta.value.length);
  qta.dispatchEvent(new window.Event('input', { bubbles: true }));
  await wait(30);
  check('чат: выпадающий список @упоминаний',
    !d.querySelector('.chat__mention').hidden && d.querySelectorAll('.chat__mention-item').length === 1,
    `hidden=${d.querySelector('.chat__mention').hidden} items=${d.querySelectorAll('.chat__mention-item').length}`);
  qta.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait(30);
  check('чат: Enter вставил @Менеджер', qta.value === '@Менеджер ', `got ${JSON.stringify(qta.value)}`);

  // колокольчик уведомлений
  check('чат: кнопка уведомлений (🔔)', !!d.querySelector('.chat__bell') && d.querySelector('.chat__bell').textContent === '🔔');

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
  const MGR = { id: 2, username: 'manager', role: 'manager', full_name: 'Менеджер',
    permissions: ['dashboard.view', 'crm.view', 'repair.view', 'field.view', 'install.view',
      'finance.view', 'support.view', 'support.reply'] };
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
  check('менеджер: CRM + Ремонт + Выезды + Чат + Монтаж + Финансы + Поддержка + Доступ (11 пунктов)', mNav.length === 11, `got ${mNav.length}`);
  check('менеджер: Поддержка видна, Почта скрыта (нет mail.*)', mNav.includes('support') && !mNav.includes('mail'));
  check('менеджер: нет вкладок сайта и сотрудников', !mNav.includes('settings') && !mNav.includes('users') && !mNav.includes('audit'));
  check('менеджер: есть дашборд/клиенты/сделки', mNav.includes('dashboard') && mNav.includes('clients') && mNav.includes('work'));
}

/* ---------- мобильный PWA-клиент /field.html ---------- */
async function testFieldPage() {
  console.log('\n== Мобильный PWA /field.html ==');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'field.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/field.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const FME = { id: 1, username: 'admin', role: 'admin', full_name: 'Администратор',
    email: 'admin@jetlab.test', avatar: '', permissions: ['*'] };
  const FST = [
    { code: 'scheduled', name: 'Запланирован', color: '#3b82f6' },
    { code: 'on_way', name: 'В пути', color: '#f59e0b' },
    { code: 'on_site', name: 'На месте', color: '#a855f7' },
    { code: 'done', name: 'Выполнен', color: '#3ddc84' },
    { code: 'cancelled', name: 'Отменён', color: '#8a8a92' },
  ];
  const fvisit = {
    id: 1, number: 'В-0001', client_id: 1, client_name: 'Тест Клиент', client_phone: '+7 999 000-11-22',
    repair_order_id: null, repair_number: null, title: 'Обследование офиса',
    address: 'Псков, ул. Ленина, 5', planned_at: '2026-12-01 10:00',
    engineer_id: 1, engineer_name: 'Администратор', status: 'scheduled',
    status_name: 'Запланирован', status_color: '#3b82f6', result: '',
    created_at: '2026-11-30 10:00:00', updated_at: '2026-11-30 10:00:00', closed_at: null,
    rights: { create: true, update: true, delete: false },
    events: [{ id: 1, kind: 'create', text: '', user_name: 'Администратор',
      created_at: '2026-11-30 10:00:00', lat: null, lng: null }],
  };
  let fPatch = null;
  window.fetch = makeFetch({
    // порядок ключей важен: '/api/field/visits/1' раньше '/api/field/visits'
    '/api/field/visits/1': (opts) => {
      if (opts && opts.method === 'PATCH') {
        const b = JSON.parse(opts.body);
        fPatch = b;
        if (b.status) {
          fvisit.status = b.status;
          const st = FST.find((x) => x.code === b.status);
          if (st) { fvisit.status_name = st.name; fvisit.status_color = st.color; }
          fvisit.events.push({
            id: 2, kind: 'status', text: '', from_status_name: 'Запланирован',
            to_status_name: st ? st.name : b.status, user_name: 'Администратор',
            created_at: '2026-11-30 11:00:00', lat: b.lat !== undefined ? b.lat : null, lng: b.lng !== undefined ? b.lng : null,
          });
        }
      }
      return { body: JSON.parse(JSON.stringify(fvisit)) };
    },
    '/api/field/visits': { body: {
      visits: [JSON.parse(JSON.stringify(fvisit))],
      statuses: FST,
      engineers: [{ id: 1, username: 'admin', full_name: 'Администратор' }],
      rights: { create: true, update: true, delete: false },
    } },
    '/api/auth/login': { body: { token: 'tok-field', user: FME } },
    '/api/auth/me': { body: FME },
  });
  window.eval(fs.readFileSync(path.join(__dirname, '..', 'public', 'field.js'), 'utf8'));
  await wait(80);

  const d = window.document;
  check('field: экран входа до авторизации', !d.querySelector('#loginScreen').hidden && d.querySelector('#app').hidden);
  const fieldJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'field.js'), 'utf8');
  check('field: страница — PWA (manifest + theme-color + регистрация SW)',
    html.includes('manifest.webmanifest') && html.includes('theme-color')
    && fieldJs.includes('serviceWorker.register'));

  // восстановление пароля на экране входа
  check('field: ссылка «Забыли пароль?»', !!d.querySelector('#forgotLink'));
  d.querySelector('#forgotLink').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('field: вид восстановления открыт', !d.querySelector('#forgotView').hidden && d.querySelector('#loginForm').hidden);
  d.querySelector('#forgotBack').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('field: возврат к форме входа', !d.querySelector('#loginForm').hidden && d.querySelector('#forgotView').hidden);

  const flf = d.querySelector('#loginForm');
  flf.elements.username.value = 'admin';
  flf.elements.password.value = 'x';
  flf.dispatchEvent(new window.Event('submit', { cancelable: true, bubbles: true }));
  await wait(250);

  check('field: приложение после входа', !d.querySelector('#app').hidden && d.querySelector('#loginScreen').hidden);
  const cards = d.querySelectorAll('#visitList .visit-card');
  check('field: список выездов (1 карточка)', cards.length === 1, `got ${cards.length}`);
  check('field: карточка В-0001 и статус-чип',
    !!cards[0] && cards[0].textContent.includes('В-0001') && /Запланирован/.test(cards[0].textContent));
  check('field: кнопка «+ Выезд» по правам', !d.querySelector('#newBtn').hidden);
  check('field: чипы статусов (Все + 5)', d.querySelectorAll('#statusChips .chip').length === 6,
    `got ${d.querySelectorAll('#statusChips .chip').length}`);

  // меню профиля: кнопка, ссылки по правам, модалка
  check('field: кнопка профиля в топбаре', !!d.querySelector('#profileBtn') && !!d.querySelector('#profileAv'));
  d.querySelector('#profileBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('field: меню профиля открылось', !d.querySelector('#profileMenu').hidden);
  check('field: меню — Профиль / Админ-панель / CRM / Выйти',
    !!d.querySelector('#menuProfile') && !d.querySelector('#menuAdmin').hidden
    && !d.querySelector('#menuCrm').hidden && !!d.querySelector('#menuLogout'));
  d.querySelector('#menuProfile').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(50);
  check('field: модалка профиля открыта (аватар, почта, пароль)',
    !d.querySelector('#profileModal').hidden
    && !!d.querySelector('#profileBody .profile-av')
    && [...d.querySelectorAll('#profileBody input')].some((i) => i.type === 'email')
    && /Смена пароля/.test(d.querySelector('#profileBody').textContent || ''));
  d.querySelector('#profileClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(30);
  check('field: модалка профиля закрыта', d.querySelector('#profileModal').hidden);
  check('field: меню закрылось', d.querySelector('#profileMenu').hidden);

  // карточка
  cards[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(120);
  const body = d.querySelector('#detailBody');
  check('field: карточка открыта (объект и адрес)',
    body.textContent.includes('Обследование офиса') && body.textContent.includes('Ленина'));
  const sBtns = [...body.querySelectorAll('.status-actions .btn')];
  check('field: маршрут статусов (В пути / Отменён)',
    sBtns.length === 2 && sBtns.some((b) => b.textContent === 'В пути')
    && sBtns.some((b) => b.textContent === 'Отменён'));

  // смена статуса: в jsdom геолокации нет → PATCH без координат
  sBtns.find((b) => b.textContent === 'В пути').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(150);
  check('field: PATCH статуса ушёл на сервер', !!fPatch && fPatch.status === 'on_way',
    JSON.stringify(fPatch));
  check('field: карточка перерисована — впереди «На месте»',
    [...d.querySelectorAll('#detailBody .status-actions .btn')].some((b) => b.textContent === 'На месте'));
}

(async () => {
  await testMainPage();
  await testAboutPage();
  await testAdmin();
  await testFieldPage();
  console.log(failed ? `\nПРОВАЛЕНО: ${failed}` : '\nВсе проверки пройдены ✓');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
