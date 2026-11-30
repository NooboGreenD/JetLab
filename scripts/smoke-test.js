/* Смоук-тест рендеринга главной страницы и админ-панели в jsdom */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const content = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'content.json'), 'utf8'));
let failed = 0;
function check(name, cond) {
  console.log((cond ? '  ✓ ' : '  ✗ ') + name);
  if (!cond) failed++;
}

function mockFetch(map) {
  return async function (url, opts = {}) {
    const u = String(url);
    const key = Object.keys(map).find((k) => u.includes(k));
    if (!key) return { ok: false, status: 404, json: async () => ({}) };
    const h = map[key];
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
  window.fetch = mockFetch({ '/api/content': { body: content } });
  window.scrollTo = () => {};

  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'main.js'), 'utf8');
  window.eval(js);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));

  await new Promise((r) => setTimeout(r, 150));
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
  check('мессенджеры (telegram+vk)', d.querySelectorAll('.messenger').length === 2);
  check('SEO title подставлен', d.title === content.seo.title);
  check('иконки услуг отрисованы', d.querySelectorAll('.service__icon svg').length === content.services.length);

  // тест формы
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
  await new Promise((r) => setTimeout(r, 100));
  check('форма отправляет данные', posted && posted.name === 'Иван');
  check('сообщение об успехе', d.querySelector('#formStatus').classList.contains('is-ok'));
}

async function testAdmin() {
  console.log('\n== Админ-панель ==');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/admin/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.confirm = () => true;
  window.alert = () => {};

  let savedBody = null;
  const requestsList = [{ id: 'r1', name: 'Пётр', phone: '+7999', message: 'Помогите', createdAt: new Date().toISOString(), read: false, service: 'Принтер' }];
  window.fetch = mockFetch({
    '/api/auth/login': { body: { token: 'tok123' } },
    '/api/admin/check': { body: { ok: true } },
    '/api/admin/content': (opts) => {
      if (opts.method === 'PUT') { savedBody = JSON.parse(opts.body); return { body: { ok: true } }; }
      return { body: content };
    },
    '/api/admin/requests': { body: requestsList },
  });

  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin', 'admin.js'), 'utf8');
  window.eval(js);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 150));

  const d = window.document;
  check('экран входа показан', d.querySelector('#loginScreen').style.display !== 'none' && d.querySelector('#app').hidden);

  // вход
  const lf = d.querySelector('#loginForm');
  lf.elements.username.value = 'admin';
  lf.elements.password.value = 'jetlab2026';
  lf.dispatchEvent(new window.Event('submit', { cancelable: true, bubbles: true }));
  await new Promise((r) => setTimeout(r, 200));

  check('панель открыта после входа', !d.querySelector('#app').hidden);
  check('боковое меню: ' + d.querySelectorAll('.nav-item').length + ' пунктов', d.querySelectorAll('.nav-item').length === 12);
  check('бейдж заявок = 1', d.querySelector('#badgeRequests') && d.querySelector('#badgeRequests').textContent === '1');
  check('поля настроек отрисованы', d.querySelectorAll('#tabBody .field').length >= 10);

  // правка и сохранение
  const homeBtn = [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'home');
  homeBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  const h1 = [...d.querySelectorAll('#tabBody input')].find((i) => i.value === content.hero.title);
  check('вкладка Главная: поле H1', !!h1);
  h1.value = 'Новый H1';
  h1.dispatchEvent(new window.Event('input', { bubbles: true }));
  check('панель сохранения появилась', !d.querySelector('#savebar').hidden);

  d.querySelector('#saveBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 100));
  check('контент сохранён через PUT', savedBody && savedBody.hero.title === 'Новый H1');

  // вкладка Заявки
  const reqBtn = [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'requests');
  reqBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 150));
  check('заявка отображена', d.querySelector('.request') && d.querySelector('.request__name').textContent === 'Пётр');

  // вкладка Услуги: добавление
  const svcBtn = [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'services');
  svcBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  const before = d.querySelectorAll('#tabBody .list-item').length;
  check('список услуг отрисован: ' + before, before === content.services.length);
  const addBtn = [...d.querySelectorAll('#tabBody .add-btn')].find((b) => b.textContent.includes('Добавить услугу'));
  addBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const after = d.querySelectorAll('#tabBody .list-item').length;
  check('добавление услуги в список', after === before + 1);

  // вкладка Цены: вложенный список
  const priceBtn = [...d.querySelectorAll('.nav-item')].find((b) => b.dataset.tab === 'prices');
  priceBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 50));
  const priceAdd = [...d.querySelectorAll('#tabBody .add-btn')].find((b) => b.textContent.includes('Добавить категорию'));
  const expectedRows = content.prices.length + content.prices.reduce((n, c) => n + c.items.length, 0);
  check('вложенные редакторы прайса', !!priceAdd && d.querySelectorAll('#tabBody .list-item').length === expectedRows);
}

(async () => {
  await testMainPage();
  await testAdmin();
  console.log(failed ? `\nПРОВАЛЕНО: ${failed}` : '\nВсе проверки пройдены ✓');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
