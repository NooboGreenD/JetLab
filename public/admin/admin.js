/* JetLab — админ-панель: CRM (клиенты, сделки, задачи) + редактор контента сайта */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let token = localStorage.getItem('jetlab_token') || '';
  let content = null;   // контент сайта (рабочая копия)
  let saved = null;
  let activeTab = 'dashboard';
  const state = {
    user: null,       // {id, username, role, full_name}
    owners: [],       // для фильтров и форм
    clientsCache: [], // для селектов
    requestsCache: [],
  };

  const STAGES = [
    { id: 'new', name: 'Новые', color: '#22d3ee' },
    { id: 'diagnosis', name: 'Диагностика', color: '#ffe800' },
    { id: 'approval', name: 'Согласование', color: '#ff9a00' },
    { id: 'work', name: 'В работе', color: '#d946ef' },
    { id: 'done', name: 'Готово', color: '#3ddc84' },
    { id: 'declined', name: 'Отклонено', color: '#8a8a92' },
  ];
  const KIND_LABELS = { call: 'Звонок', meeting: 'Встреча', email: 'Письмо', note: 'Заметка', task: 'Задача' };
  const PRIORITY_LABELS = { low: 'низкий', normal: 'обычный', high: 'важный' };

  const isAdmin = () => state.user && state.user.role === 'admin';
  // Скрыт ли раздел «Сайт» (редактирование контента) — переключатель в сайдбаре,
  // хранится в этом браузере и не мешает работе CRM.
  const siteHidden = () => { try { return localStorage.getItem('jetlab_hideSite') === '1'; } catch { return false; } };

  /* ================= API ================= */
  async function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (token) headers.Authorization = 'Bearer ' + token;
    if (opts.body && typeof opts.body !== 'string') {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, Object.assign({}, opts, { headers }));
    if (res.status === 401) {
      showLogin('Сессия истекла — войдите заново');
      throw new Error('unauthorized');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Ошибка запроса');
    return data;
  }

  function toast(msg, isErr) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.toggle('is-err', !!isErr);
    el.classList.add('is-show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('is-show'), 2800);
  }

  const fmtDate = (s) => {
    if (!s) return '—';
    const d = new Date(String(s).replace(' ', 'T') + (String(s).length === 16 ? ':00' : ''));
    if (isNaN(d)) return s;
    return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const daysSince = (s) => Math.max(0, Math.floor((Date.now() - new Date(String(s).replace(' ', 'T')).getTime()) / 86400000));
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  function openModal(title, buildBody) {
    const root = $('#modalRoot');
    root.hidden = false;
    root.innerHTML = '';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const card = document.createElement('div');
    card.className = 'modal';
    const head = document.createElement('div');
    head.className = 'modal__head';
    const h = document.createElement('h3');
    h.textContent = title;
    const close = document.createElement('button');
    close.className = 'icon-btn';
    close.textContent = '✕';
    close.addEventListener('click', closeModal);
    head.appendChild(h); head.appendChild(close);
    card.appendChild(head);
    const bodyEl = document.createElement('div');
    bodyEl.className = 'modal__body';
    card.appendChild(bodyEl);
    overlay.appendChild(card);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
    root.appendChild(overlay);
    buildBody(bodyEl, closeModal);
  }
  function closeModal() { const r = $('#modalRoot'); r.hidden = true; r.innerHTML = ''; }

  function openDrawer(build) {
    const root = $('#drawerRoot');
    root.hidden = false;
    root.innerHTML = '';
    const overlay = document.createElement('div');
    overlay.className = 'drawer-overlay';
    const panel = document.createElement('div');
    panel.className = 'drawer';
    overlay.appendChild(panel);
    root.appendChild(overlay);
    build(panel, closeDrawer);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeDrawer(); });
  }
  function closeDrawer() { const r = $('#drawerRoot'); r.hidden = true; r.innerHTML = ''; }

  /* ======================================================================
     КОНТЕНТ САЙТА — схемы и редакторы
     ====================================================================== */
  const ICON_OPTIONS = [
    ['printer', 'Принтер'], ['mfp', 'МФУ'], ['laptop', 'Ноутбук'], ['desktop', 'Компьютер'],
    ['cpu', 'Железо / чип'], ['droplet', 'Картридж / краска'], ['windows', 'ПО / Windows'],
    ['database', 'Данные'], ['briefcase', 'Офис / юрлица'], ['clock', 'Время'],
    ['shield', 'Гарантия'], ['truck', 'Выезд'], ['tag', 'Цена'],
  ];

  const CONTENT_TABS = [
    { id: 'settings', title: 'Общее', subtitle: 'Название, контакты, режим работы, SEO и подвал сайта', sections: [
      { type: 'object', key: 'settings', title: 'Основные данные', fields: [
        { k: 'siteName', l: 'Название сайта', t: 'text' },
        { k: 'tagline', l: 'Подпись под логотипом', t: 'text' },
        { k: 'phone', l: 'Телефон (отображение)', t: 'text' },
        { k: 'phoneHref', l: 'Телефон для ссылки', t: 'text', hint: 'Только цифры, например +78112554505' },
        { k: 'email', l: 'E-mail', t: 'text' },
        { k: 'address', l: 'Адрес мастерской', t: 'text', hint: 'Кнопка «Открыть в Яндекс Картах» всегда использует этот адрес' },
        { k: 'workHours', l: 'Режим работы', t: 'text' },
        { k: 'workHoursShort', l: 'Режим работы (подвал)', t: 'text' },
        { k: 'ctaButton', l: 'Кнопка в шапке', t: 'text' },
        { k: 'telegram', l: 'Ссылка Telegram', t: 'text', hint: 'Пусто — кнопка не показывается' },
        { k: 'vk', l: 'Ссылка ВКонтакте', t: 'text' },
        { k: 'whatsapp', l: 'Ссылка WhatsApp', t: 'text' },
      ]},
      { type: 'object', key: 'seo', title: 'SEO', fields: [
        { k: 'title', l: 'Заголовок вкладки (title)', t: 'text' },
        { k: 'description', l: 'Описание (meta description)', t: 'textarea' },
        { k: 'keywords', l: 'Ключевые слова', t: 'textarea' },
      ]},
      { type: 'object', key: 'footer', title: 'Подвал сайта', fields: [
        { k: 'text', l: 'Строка копирайта', t: 'text' },
        { k: 'note', l: 'Сноска', t: 'textarea' },
      ]},
    ]},
    { id: 'home', title: 'Главная', subtitle: 'Первый экран в стиле постера и бегущая строка', sections: [
      { type: 'object', key: 'hero', title: 'Первый экран (герой)', fields: [
        { k: 'badge', l: 'Бейдж сверху', t: 'text' },
        { k: 'title', l: 'Заголовок H1', t: 'text' },
        { k: 'subtitle', l: 'Подзаголовок', t: 'textarea' },
        { k: 'ctaPrimary', l: 'Основная кнопка', t: 'text' },
        { k: 'ctaSecondary', l: 'Вторая кнопка', t: 'text' },
        { k: 'note', l: 'Подпись под кнопками', t: 'text' },
      ]},
      { type: 'strlist', key: 'marquee', title: 'Бегущая строка — пункты' },
    ]},
    { id: 'advantages', title: 'Преимущества', subtitle: 'Блок «Почему нас выбирают»', sections: [
      { type: 'list', key: 'advantages', title: 'Преимущества', add: 'Добавить преимущество',
        make: () => ({ icon: 'clock', title: 'Новое преимущество', text: 'Описание преимущества' }),
        itemFields: [
          { k: 'icon', l: 'Иконка', t: 'select', options: ICON_OPTIONS },
          { k: 'title', l: 'Заголовок', t: 'text' },
          { k: 'text', l: 'Описание', t: 'textarea' },
        ]},
    ]},
    { id: 'services', title: 'Услуги', subtitle: 'Карточки услуг на главной', sections: [
      { type: 'list', key: 'services', title: 'Услуги', add: 'Добавить услугу',
        make: () => ({ icon: 'printer', title: 'Новая услуга', description: 'Описание услуги', price: 'от 1 000 ₽', features: ['Пункт'] }),
        itemFields: [
          { k: 'icon', l: 'Иконка', t: 'select', options: ICON_OPTIONS },
          { k: 'title', l: 'Название', t: 'text' },
          { k: 'price', l: 'Цена', t: 'text' },
          { k: 'description', l: 'Описание', t: 'textarea' },
          { k: 'features', l: 'Плюсы в карточке (список)', t: 'strlist' },
        ]},
    ]},
    { id: 'prices', title: 'Цены', subtitle: 'Категории и прайс-лист', sections: [
      { type: 'list', key: 'prices', title: 'Категории цен', add: 'Добавить категорию',
        make: () => ({ category: 'Новая категория', items: [{ name: 'Услуга', price: 'от 1 000 ₽', note: '' }] }),
        itemFields: [
          { k: 'category', l: 'Название категории', t: 'text' },
          { k: 'items', l: 'Позиции прайса', t: 'list',
            make: () => ({ name: '', price: '', note: '' }),
            itemFields: [
              { k: 'name', l: 'Название работы', t: 'text' },
              { k: 'price', l: 'Цена', t: 'text' },
              { k: 'note', l: 'Сноска', t: 'text' },
            ]},
        ]},
    ]},
    { id: 'about', title: 'О компании', subtitle: 'Текст о сервисном центре и цифры', sections: [
      { type: 'object', key: 'about', title: 'Текст', fields: [
        { k: 'title', l: 'Заголовок раздела', t: 'text' },
        { k: 'text1', l: 'Первый блок текста', t: 'textarea' },
        { k: 'text2', l: 'Второй блок текста', t: 'textarea' },
        { k: 'stats', l: 'Цифры (статистика)', t: 'list',
          make: () => ({ value: '1+', label: 'показатель' }),
          itemFields: [
            { k: 'value', l: 'Значение', t: 'text' },
            { k: 'label', l: 'Подпись', t: 'text' },
          ]},
      ]},
    ]},
    { id: 'process', title: 'Этапы работы', subtitle: 'Блок «Как мы работаем»', sections: [
      { type: 'list', key: 'process', title: 'Этапы', add: 'Добавить этап',
        make: () => ({ step: '05', title: 'Новый этап', text: 'Описание этапа' }),
        itemFields: [
          { k: 'step', l: 'Номер', t: 'text' },
          { k: 'title', l: 'Название', t: 'text' },
          { k: 'text', l: 'Описание', t: 'textarea' },
        ]},
    ]},
    { id: 'reviews', title: 'Отзывы', subtitle: 'Отзывы клиентов', sections: [
      { type: 'list', key: 'reviews', title: 'Отзывы', add: 'Добавить отзыв',
        make: () => ({ name: 'Имя клиента', place: 'Псков', date: '', rating: 5, text: '' }),
        itemFields: [
          { k: 'name', l: 'Имя', t: 'text' },
          { k: 'place', l: 'Город', t: 'text' },
          { k: 'date', l: 'Дата', t: 'text' },
          { k: 'rating', l: 'Оценка (1–5)', t: 'number' },
          { k: 'text', l: 'Текст отзыва', t: 'textarea' },
        ]},
    ]},
    { id: 'faq', title: 'Вопросы', subtitle: 'Частые вопросы (FAQ)', sections: [
      { type: 'list', key: 'faq', title: 'Вопросы', add: 'Добавить вопрос',
        make: () => ({ q: 'Новый вопрос?', a: 'Ответ на вопрос.' }),
        itemFields: [
          { k: 'q', l: 'Вопрос', t: 'text' },
          { k: 'a', l: 'Ответ', t: 'textarea' },
        ]},
    ]},
    { id: 'contacts', title: 'Контакты и форма', subtitle: 'Контактный блок и форма заявки', sections: [
      { type: 'object', key: 'contacts', title: 'Контакты', fields: [
        { k: 'title', l: 'Заголовок раздела', t: 'text' },
        { k: 'text', l: 'Описание', t: 'textarea' },
        { k: 'directions', l: 'Как найти', t: 'text' },
        { k: 'mapEmbedUrl', l: 'Карта (iframe-код, src)', t: 'text', hint: 'Пусто — заглушка со ссылкой' },
      ]},
      { type: 'object', key: 'requestForm', title: 'Форма заявки', fields: [
        { k: 'title', l: 'Заголовок формы', t: 'text' },
        { k: 'text', l: 'Подзаголовок', t: 'textarea' },
        { k: 'successMessage', l: 'Сообщение об успехе', t: 'text' },
        { k: 'nameLabel', l: 'Подпись поля «Имя»', t: 'text' },
        { k: 'phoneLabel', l: 'Подпись поля «Телефон»', t: 'text' },
        { k: 'serviceLabel', l: 'Подпись поля «Категория»', t: 'text' },
        { k: 'messageLabel', l: 'Подпись поля «Сообщение»', t: 'text' },
        { k: 'submitText', l: 'Текст кнопки', t: 'text' },
        { k: 'services', l: 'Категории в списке', t: 'strlist' },
      ]},
    ]},
  ];

  
  /* ---------- меню ---------- */
  const MENU = [
    { group: 'CRM' },
    { id: 'dashboard', title: 'Дашборд', special: 'dashboard' },
    { id: 'clients', title: 'Клиенты', special: 'clients' },
    { id: 'deals', title: 'Сделки', special: 'deals' },
    { id: 'tasks', title: 'Задачи', special: 'tasks' },
    { id: 'requests', title: 'Заявки', special: 'requests' },
    { group: 'Сайт', adminOnly: true, siteSection: true },
    ...CONTENT_TABS.map((t) => ({ ...t, adminOnly: true, siteSection: true })),
    { group: 'Система' },
    { id: 'users', title: 'Сотрудники', special: 'users', adminOnly: true },
    { id: 'audit', title: 'Журнал', special: 'audit', adminOnly: true },
    { id: 'access', title: 'Доступ', special: 'access' },
  ];

  /* ---------- отметка изменений контента ---------- */
  function markDirty() {
    const bar = $('#savebar');
    bar.hidden = false;
    const st = $('#saveStatus');
    st.textContent = 'Есть несохранённые изменения';
    st.classList.remove('is-saved');
  }
  async function saveContent() {
    try {
      await api('/api/admin/content', { method: 'PUT', body: content });
      saved = clone(content);
      const st = $('#saveStatus');
      st.textContent = 'Все изменения сохранены';
      st.classList.add('is-saved');
      setTimeout(() => { $('#savebar').hidden = true; }, 1400);
      toast('Сохранено — изменения уже на сайте');
    } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
  }
  function revertContent() {
    content = clone(saved);
    renderTab(activeTab);
    $('#savebar').hidden = true;
    toast('Изменения отменены');
  }

  /* ---------- поля ---------- */
  function buildField(f, obj) {
    if (f.t === 'strlist') return buildStrList(f, obj);
    if (f.t === 'list') return buildList(f, obj);

    const wrap = document.createElement('label');
    wrap.className = 'field';
    const cap = document.createElement('span');
    cap.textContent = f.l;
    wrap.appendChild(cap);

    let input;
    if (f.t === 'textarea') {
      input = document.createElement('textarea');
      input.rows = 4;
    } else if (f.t === 'select') {
      input = document.createElement('select');
      (f.options || []).forEach(([val, label]) => {
        const o = document.createElement('option');
        o.value = val; o.textContent = label;
        input.appendChild(o);
      });
      input.value = obj[f.k] != null ? obj[f.k] : '';
    } else {
      input = document.createElement('input');
      input.type = f.t === 'number' ? 'number' : 'text';
      if (f.t === 'number') { input.min = 1; input.max = 5; }
    }
    if (f.t !== 'select') input.value = obj[f.k] != null ? obj[f.k] : '';
    input.addEventListener('input', () => {
      obj[f.k] = f.t === 'number' ? Number(input.value) : input.value;
      markDirty();
    });
    wrap.appendChild(input);
    if (f.hint) {
      const h = document.createElement('small');
      h.className = 'hint';
      h.textContent = f.hint;
      wrap.appendChild(h);
    }
    if (f.t === 'textarea' || f.t === 'list' || f.t === 'strlist') wrap.style.gridColumn = '1 / -1';
    return wrap;
  }

  function buildStrList(f, obj) {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    wrap.style.gridColumn = '1 / -1';
    const cap = document.createElement('span');
    cap.textContent = f.l;
    wrap.appendChild(cap);
    const list = document.createElement('div');
    list.className = 'strlist';
    if (!Array.isArray(obj[f.k])) obj[f.k] = [];

    const redraw = () => {
      list.innerHTML = '';
      obj[f.k].forEach((val, i) => {
        const row = document.createElement('div');
        row.className = 'strlist__row';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.value = val;
        inp.addEventListener('input', () => { obj[f.k][i] = inp.value; markDirty(); });
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'icon-btn icon-btn--del';
        del.textContent = '✕';
        del.addEventListener('click', () => { obj[f.k].splice(i, 1); markDirty(); redraw(); });
        row.appendChild(inp); row.appendChild(del);
        list.appendChild(row);
      });
      if (!obj[f.k].length) list.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Пока пусто.' }));
    };
    redraw();
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'add-btn';
    add.textContent = '+ Добавить пункт';
    add.addEventListener('click', () => { obj[f.k].push(''); markDirty(); redraw(); });
    wrap.appendChild(list); wrap.appendChild(add);
    return wrap;
  }

  function buildList(f, obj) {
    const listKey = f.k || f.key;
    const label = f.l || f.title || 'Элемент';
    const wrap = document.createElement('div');
    wrap.className = 'field';
    wrap.style.gridColumn = '1 / -1';
    const cap = document.createElement('span');
    cap.textContent = label;
    wrap.appendChild(cap);
    const editor = document.createElement('div');
    editor.className = 'list-editor';
    if (!Array.isArray(obj[listKey])) obj[listKey] = [];

    const redraw = () => {
      editor.innerHTML = '';
      obj[listKey].forEach((item, i) => {
        const card = document.createElement('div');
        card.className = 'list-item';
        const head = document.createElement('div');
        head.className = 'list-item__head';
        const num = document.createElement('span');
        num.className = 'list-item__num';
        num.textContent = `${label} · ${i + 1}`;
        const tools = document.createElement('div');
        tools.className = 'list-item__tools';
        const mkBtn = (txt, title, cls, fn) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'icon-btn' + (cls ? ' ' + cls : '');
          b.title = title;
          b.textContent = txt;
          b.addEventListener('click', fn);
          return b;
        };
        tools.appendChild(mkBtn('↑', 'Выше', '', () => {
          if (i > 0) { [obj[listKey][i - 1], obj[listKey][i]] = [obj[listKey][i], obj[listKey][i - 1]]; markDirty(); redraw(); }
        }));
        tools.appendChild(mkBtn('↓', 'Ниже', '', () => {
          if (i < obj[listKey].length - 1) { [obj[listKey][i + 1], obj[listKey][i]] = [obj[listKey][i], obj[listKey][i + 1]]; markDirty(); redraw(); }
        }));
        tools.appendChild(mkBtn('✕', 'Удалить', 'icon-btn--del', () => {
          obj[listKey].splice(i, 1); markDirty(); redraw();
        }));
        head.appendChild(num); head.appendChild(tools);
        card.appendChild(head);
        const grid = document.createElement('div');
        grid.className = 'grid-2';
        (f.itemFields || []).forEach((sf) => grid.appendChild(buildField(sf, item)));
        card.appendChild(grid);
        editor.appendChild(card);
      });
      if (!obj[listKey].length) editor.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Список пуст.' }));
    };
    redraw();
    if (f.add) {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'add-btn';
      add.textContent = '+ ' + f.add;
      add.addEventListener('click', () => { obj[listKey].push(f.make()); markDirty(); redraw(); });
      wrap.appendChild(editor); wrap.appendChild(add);
    } else {
      wrap.appendChild(editor);
    }
    return wrap;
  }

  /* ======================================================================
     CRM: ДАШБОРД
     ====================================================================== */
  async function renderDashboard(body) {
    const loading = document.createElement('p');
    loading.className = 'empty-note';
    loading.textContent = 'Загрузка…';
    body.appendChild(loading);

    let stats;
    try { stats = await api('/api/crm/stats'); } catch (e) {
      body.innerHTML = '<p class="empty-note">Не удалось загрузить статистику.</p>';
      return;
    }
    body.innerHTML = '';

    const actions = document.createElement('div');
    actions.className = 'tab-actions';
    const addDeal = document.createElement('button');
    addDeal.className = 'btn btn--primary';
    addDeal.textContent = '+ Сделка';
    addDeal.addEventListener('click', () => openDealModal(null, 'new'));
    const addClient = document.createElement('button');
    addClient.className = 'btn btn--ghost';
    addClient.textContent = '+ Клиент';
    addClient.addEventListener('click', () => openClientModal(null, () => renderTab('clients')));
    actions.appendChild(addDeal); actions.appendChild(addClient);
    body.appendChild(actions);

    const cards = document.createElement('div');
    cards.className = 'stat-cards';
    const card = (label, value, sub, accent, go) => {
      const el = document.createElement('div');
      el.className = 'stat-card' + (go ? ' is-clickable' : '');
      if (accent) el.style.setProperty('--accent', accent);
      el.innerHTML = `<div class="stat-card__value"></div><div class="stat-card__label"></div><div class="stat-card__sub"></div>`;
      el.querySelector('.stat-card__value').textContent = value;
      el.querySelector('.stat-card__label').textContent = label;
      el.querySelector('.stat-card__sub').textContent = sub || '';
      if (go) {
        el.title = 'Открыть раздел';
        el.addEventListener('click', () => { if (go.stage) dealsBoard.stage = go.stage; renderTab(go.tab); });
      }
      return el;
    };
    cards.appendChild(card('Обращения сегодня', stats.leads_today, 'заявки с сайта', 'var(--blue)', { tab: 'requests' }));
    cards.appendChild(card('Клиентов в базе', stats.clients_total, 'в CRM', 'var(--white)', { tab: 'clients' }));
    cards.appendChild(card('Сделок в работе', stats.deals_open, (stats.deals_open_sum || 0).toLocaleString('ru-RU') + ' ₽', 'var(--yellow)', { tab: 'deals' }));
    cards.appendChild(card('Закрыто за 30 дней', stats.done_count_30d, (stats.done_sum_30d || 0).toLocaleString('ru-RU') + ' ₽', 'var(--ok)', { tab: 'deals', stage: 'done' }));
    cards.appendChild(card('Задачи на сегодня', stats.tasks_today, stats.tasks_overdue ? `просрочено: ${stats.tasks_overdue}` : 'просроченных нет', stats.tasks_overdue ? 'var(--red)' : 'var(--white)', { tab: 'tasks' }));
    body.appendChild(cards);

    // воронка
    const funnelCard = document.createElement('div');
    funnelCard.className = 'card';
    funnelCard.innerHTML = '<div class="card__title">Воронка сделок</div>';
    const funnel = document.createElement('div');
    funnel.className = 'funnel';
    const max = Math.max(1, ...stats.funnel.map((f) => f.count));
    stats.funnel.forEach((f) => {
      const row = document.createElement('div');
      row.className = 'funnel__row is-clickable';
      row.title = 'Показать стадию «' + f.name + '» в канбане';
      row.innerHTML = `
        <span class="funnel__name"><i style="background:${f.color}"></i><b></b></span>
        <span class="funnel__bar"><span class="funnel__fill" style="width:0;background:${f.color}"></span></span>
        <span class="funnel__count"></span>
        <span class="funnel__sum"></span>`;
      row.querySelector('b').textContent = f.name;
      row.querySelector('.funnel__count').textContent = f.count + ' сдел.';
      row.querySelector('.funnel__sum').textContent = (f.sum || 0).toLocaleString('ru-RU') + ' ₽';
      row.addEventListener('click', () => { dealsBoard.stage = f.id; renderTab('deals'); });
      funnel.appendChild(row);
      requestAnimationFrame(() => { row.querySelector('.funnel__fill').style.width = Math.round((f.count / max) * 100) + '%'; });
    });
    funnelCard.appendChild(funnel);
    const doneN = (stats.funnel.find((x) => x.id === 'done') || {}).count || 0;
    const decN = (stats.funnel.find((x) => x.id === 'declined') || {}).count || 0;
    const winRate = doneN + decN > 0 ? Math.round((doneN / (doneN + decN)) * 100) + '%' : '—';
    const wr = document.createElement('p');
    wr.className = 'funnel__winrate';
    wr.textContent = `Конверсия закрытых сделок: ${winRate}  ·  готово ${doneN}  ·  отклонено ${decN}`;
    funnelCard.appendChild(wr);
    body.appendChild(funnelCard);

    // колонки: задачи, без движения, заявки, нагрузка
    const cols = document.createElement('div');
    cols.className = 'dash-cols';

    // задачи
    const tasksCard = document.createElement('div');
    tasksCard.className = 'card';
    tasksCard.innerHTML = '<div class="card__title">Задачи: сегодня и просроченные</div>';
    try {
      const acts = await api('/api/crm/activities?filter=overdue');
      const today = await api('/api/crm/activities?filter=today');
      const list = [...acts, ...today].slice(0, 8);
      if (!list.length) tasksCard.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Просроченных и срочных задач нет 🎉' }));
      list.forEach((a) => tasksCard.appendChild(taskRow(a, () => renderTab('dashboard'))));
    } catch { /* ignore */ }
    cols.appendChild(tasksCard);

    // без движения
    const staleCard = document.createElement('div');
    staleCard.className = 'card';
    staleCard.innerHTML = '<div class="card__title">Без движения 5+ дней</div>';
    if (!stats.stale.length) staleCard.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Все сделки в работе — отставаний нет.' }));
    stats.stale.forEach((d) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mini-row';
      row.innerHTML = '<span class="mini-row__title"></span><span class="mini-row__meta"></span>';
      row.querySelector('.mini-row__title').textContent = d.title;
      row.querySelector('.mini-row__meta').textContent = `${d.client_name} · ${daysSince(d.updated_at)} дн. без обновлений`;
      row.addEventListener('click', () => openDealModal(d));
      staleCard.appendChild(row);
    });
    cols.appendChild(staleCard);

    // заявки
    const reqCard = document.createElement('div');
    reqCard.className = 'card';
    reqCard.innerHTML = '<div class="card__title">Последние заявки с сайта</div>';
    if (!stats.recent_requests.length) reqCard.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Заявок пока нет.' }));
    stats.recent_requests.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'mini-row';
      row.innerHTML = '<span class="mini-row__title"></span><span class="mini-row__meta"></span>';
      row.querySelector('.mini-row__title').textContent = `${r.name} · ${r.phone}`;
      row.querySelector('.mini-row__meta').textContent = `${fmtDate(r.created_at)}${r.service ? ' · ' + r.service : ''}${r.read ? '' : ' · новая'}`;
      reqCard.appendChild(row);
    });
    cols.appendChild(reqCard);

    // нагрузка
    const ownCard = document.createElement('div');
    ownCard.className = 'card';
    ownCard.innerHTML = '<div class="card__title">Нагрузка сотрудников</div>';
    stats.owners.forEach((o) => {
      const row = document.createElement('div');
      row.className = 'mini-row';
      row.innerHTML = '<span class="mini-row__title"></span><span class="mini-row__meta"></span>';
      row.querySelector('.mini-row__title').textContent = o.full_name || o.username;
      row.querySelector('.mini-row__meta').textContent = `${o.open_deals} откр. сделок`;
      ownCard.appendChild(row);
    });
    cols.appendChild(ownCard);

    // последние сделки
    const recCard = document.createElement('div');
    recCard.className = 'card';
    recCard.innerHTML = '<div class="card__title">Последние сделки</div>';
    if (!stats.recent_deals.length) recCard.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Сделок пока нет.' }));
    stats.recent_deals.forEach((d) => {
      const st = STAGES.find((s) => s.id === d.stage);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mini-row';
      row.innerHTML = '<span class="mini-row__title"></span><span class="mini-row__meta"></span>';
      row.querySelector('.mini-row__title').textContent = d.title;
      const meta = document.createElement('span');
      meta.innerHTML = `<i class="stage-dot" style="background:${st ? st.color : '#888'}"></i> `;
      meta.appendChild(document.createTextNode(`${d.client_name} · ${(d.amount || 0).toLocaleString('ru-RU')} ₽ · ${fmtDate(d.updated_at)}`));
      row.querySelector('.mini-row__meta').appendChild(meta);
      row.addEventListener('click', () => openDealModal(d));
      recCard.appendChild(row);
    });
    cols.appendChild(recCard);

    body.appendChild(cols);
  }

  /* ======================================================================
     CRM: КЛИЕНТЫ
     ====================================================================== */
  async function renderClients(body) {
    body.innerHTML = '';

    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Поиск: имя, телефон, e-mail, теги…';
    search.className = 'toolbar__search';
    const ownerSel = document.createElement('select');
    ownerSel.innerHTML = '<option value="">Все ответственные</option><option value="none">Не назначен</option>';
    state.owners.forEach((o) => {
      const opt = document.createElement('option');
      opt.value = o.id;
      opt.textContent = o.full_name || o.username;
      ownerSel.appendChild(opt);
    });
    const exportBtn = document.createElement('a');
    exportBtn.className = 'btn btn--ghost btn--sm';
    exportBtn.textContent = 'Экспорт CSV';
    exportBtn.addEventListener('click', (e) => { e.preventDefault(); exportClients(); });
    const addBtn = document.createElement('button');
    addBtn.className = 'btn btn--primary btn--sm';
    addBtn.textContent = '+ Клиент';
    addBtn.addEventListener('click', () => openClientModal(null, () => renderTab('clients')));
    toolbar.appendChild(search); toolbar.appendChild(ownerSel); toolbar.appendChild(exportBtn); toolbar.appendChild(addBtn);
    body.appendChild(toolbar);

    const tableWrap = document.createElement('div');
    tableWrap.className = 'table-wrap';
    body.appendChild(tableWrap);

    let lastRows = [];
    let sort = { key: 'updated', dir: -1 };

    const applySort = (rows) => {
      const { key, dir } = sort;
      rows.sort((a, b) => (key === 'name'
        ? a.name.localeCompare(b.name, 'ru')
        : String(a.updated_at || '').localeCompare(String(b.updated_at || ''))) * dir);
    };

    const drawTable = (rows) => {
      tableWrap.innerHTML = '';
      if (!rows.length) {
        const p = document.createElement('p');
        p.className = 'empty-note';
        p.textContent = (search.value || ownerSel.value) ? 'Клиенты не найдены по запросу.' : 'Клиентов пока нет — создайте первого.';
        const btn = document.createElement('button');
        btn.className = 'btn btn--primary btn--sm';
        btn.style.marginTop = '10px';
        btn.textContent = '+ Добавить клиента';
        btn.addEventListener('click', () => openClientModal(null, () => renderTab('clients')));
        tableWrap.appendChild(p);
        tableWrap.appendChild(btn);
        return;
      }
      const table = document.createElement('table');
      table.className = 'table';
      table.innerHTML = `<thead><tr>
        <th class="th-sort" data-sort="name">Клиент</th>
        <th>Телефон</th><th>Теги</th><th>Ответственный</th><th>Сделки</th>
        <th class="th-sort" data-sort="updated">Обновлён</th></tr></thead>`;
      const tbody = document.createElement('tbody');
      rows.forEach((c) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td class="table__main"></td><td class="table__mono"></td><td class="table__tags"></td><td></td><td></td><td class="table__muted"></td>`;
        tr.querySelector('.table__main').textContent = c.name + (c.type === 'company' ? '  · ООО/ИП' : '');
        const phoneTd = tr.querySelector('.table__mono');
        if (c.phone) {
          const a = document.createElement('a');
          a.className = 'table__link';
          a.href = 'tel:' + String(c.phone).replace(/[^\d+]/g, '');
          a.textContent = c.phone;
          a.title = 'Позвонить клиенту';
          a.addEventListener('click', (e) => e.stopPropagation());
          phoneTd.appendChild(a);
        } else {
          phoneTd.textContent = '—';
        }
        tr.querySelector('.table__tags').textContent = c.tags || '—';
        tr.children[3].textContent = c.owner_name || '—';
        tr.children[4].textContent = c.deals_open ? `${c.deals_open} / ${c.deals_total}` : String(c.deals_total);
        tr.querySelector('.table__muted').textContent = fmtDate(c.updated_at);
        tr.addEventListener('click', () => openClientDrawer(c.id));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      table.querySelectorAll('.th-sort').forEach((th) => {
        if (sort.key === th.dataset.sort) th.classList.add('is-sorted');
        th.addEventListener('click', () => {
          const k = th.dataset.sort;
          if (sort.key === k) sort.dir *= -1;
          else sort = { key: k, dir: k === 'name' ? 1 : -1 };
          drawTable(lastRows.slice());
        });
      });
      tableWrap.appendChild(table);
    };

    const load = debounce(async () => {
      let rows;
      try {
        const qs = new URLSearchParams();
        if (search.value.trim()) qs.set('q', search.value.trim());
        if (ownerSel.value) qs.set('owner', ownerSel.value);
        rows = await api('/api/crm/clients?' + qs.toString());
      } catch (e) {
        tableWrap.innerHTML = '<p class="empty-note">Ошибка загрузки.</p>';
        return;
      }
      lastRows = rows;
      applySort(rows);
      drawTable(rows);
    }, 250);

    search.addEventListener('input', load);
    ownerSel.addEventListener('change', load);
    await load();
  }

  function exportClients() {
    fetch('/api/crm/clients/export.csv', { headers: { Authorization: 'Bearer ' + token } })
      .then((r) => { if (!r.ok) throw new Error('Ошибка выгрузки'); return r.blob(); })
      .then((blob) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'jetlab-clients.csv';
        a.click();
        URL.revokeObjectURL(a.href);
      })
      .catch((e) => toast(e.message, true));
  }

  /* ---------- карточка клиента (drawer) ---------- */
  async function openClientDrawer(clientId, afterMutate) {
    let data;
    try { data = await api('/api/crm/clients/' + clientId); } catch (e) { toast(e.message, true); return; }

    openDrawer((panel, close) => {
      panel.innerHTML = '';

      const head = document.createElement('div');
      head.className = 'drawer__head';
      const titleBox = document.createElement('div');
      const h = document.createElement('h3');
      h.textContent = data.name;
      const sub = document.createElement('p');
      sub.textContent = `${data.type === 'company' ? 'Юрлицо' : 'Физлицо'} · создан ${fmtDate(data.created_at)}`;
      titleBox.appendChild(h); titleBox.appendChild(sub);
      const headActions = document.createElement('div');
      headActions.className = 'drawer__head-actions';
      if (data.phone) {
        const call = document.createElement('a');
        call.className = 'btn btn--ghost btn--sm';
        call.href = 'tel:' + String(data.phone).replace(/[^\d+]/g, '');
        call.textContent = 'Позвонить';
        headActions.appendChild(call);
      }
      if (data.email) {
        const mail = document.createElement('a');
        mail.className = 'btn btn--ghost btn--sm';
        mail.href = 'mailto:' + data.email;
        mail.textContent = 'Написать';
        headActions.appendChild(mail);
      }
      const closeBtn = document.createElement('button');
      closeBtn.className = 'icon-btn';
      closeBtn.textContent = '✕';
      closeBtn.addEventListener('click', close);
      headActions.appendChild(closeBtn);
      head.appendChild(titleBox); head.appendChild(headActions);
      panel.appendChild(head);

      const tabs = document.createElement('div');
      tabs.className = 'drawer__tabs';
      const panes = {};
      [['info', 'Клиент'], ['deals', 'Сделки'], ['timeline', 'История']].forEach(([id, label], idx) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'drawer__tab' + (idx === 0 ? ' is-active' : '');
        b.textContent = label;
        b.addEventListener('click', () => {
          $$('.drawer__tab', tabs).forEach((x) => x.classList.remove('is-active'));
          b.classList.add('is-active');
          Object.entries(panes).forEach(([k, v]) => { v.hidden = k !== id; });
        });
        tabs.appendChild(b);
      });
      panel.appendChild(tabs);

      /* --- вкладка «Клиент»: форма --- */
      const infoPane = document.createElement('div');
      infoPane.className = 'drawer__pane';
      const f = (label, key, type) => {
        const wrap = document.createElement('label');
        wrap.className = 'field';
        const cap = document.createElement('span');
        cap.textContent = label;
        wrap.appendChild(cap);
        const inp = document.createElement(type || 'input');
        inp.value = data[key] != null ? data[key] : '';
        inp.addEventListener('input', () => { data[key] = inp.value; });
        wrap.appendChild(inp);
        return wrap;
      };
      const grid = document.createElement('div');
      grid.className = 'grid-2';
      grid.appendChild(f('Имя / название', 'name'));
      const typeWrap = document.createElement('label');
      typeWrap.className = 'field';
      typeWrap.innerHTML = '<span>Тип</span>';
      const typeSel = document.createElement('select');
      typeSel.innerHTML = '<option value="individual">Физлицо</option><option value="company">Юрлицо</option>';
      typeSel.value = data.type;
      typeSel.addEventListener('change', () => { data.type = typeSel.value; });
      typeWrap.appendChild(typeSel);
      grid.appendChild(typeWrap);
      grid.appendChild(f('Телефон', 'phone'));
      grid.appendChild(f('E-mail', 'email'));
      grid.appendChild(f('Теги (через запятую)', 'tags'));
      grid.appendChild(f('Источник', 'source'));
      const ownerWrap = document.createElement('label');
      ownerWrap.className = 'field';
      ownerWrap.innerHTML = '<span>Ответственный</span>';
      const ownerSel = document.createElement('select');
      ownerSel.innerHTML = '<option value="">Не назначен</option>';
      state.owners.forEach((o) => {
        const opt = document.createElement('option');
        opt.value = o.id;
        opt.textContent = o.full_name || o.username;
        ownerSel.appendChild(opt);
      });
      ownerSel.value = data.owner_id || '';
      ownerSel.addEventListener('change', () => { data.owner_id = ownerSel.value; });
      ownerWrap.appendChild(ownerSel);
      grid.appendChild(ownerWrap);
      const commentWrap = f('Комментарий', 'comment', 'textarea');
      commentWrap.style.gridColumn = '1 / -1';
      grid.appendChild(commentWrap);
      infoPane.appendChild(grid);

      const infoActions = document.createElement('div');
      infoActions.className = 'row-actions';
      const saveBtn = document.createElement('button');
      saveBtn.className = 'btn btn--primary';
      saveBtn.textContent = 'Сохранить';
      saveBtn.addEventListener('click', async () => {
        try {
          await api('/api/crm/clients/' + data.id, { method: 'PATCH', body: {
            name: data.name, type: data.type, phone: data.phone, email: data.email,
            tags: data.tags, source: data.source, comment: data.comment,
            owner_id: data.owner_id || null,
          }});
          toast('Клиент сохранён');
          if (afterMutate) afterMutate();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      infoActions.appendChild(saveBtn);
      if (isAdmin()) {
        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn--danger';
        delBtn.textContent = 'Удалить клиента';
        delBtn.addEventListener('click', async () => {
          if (!confirm(`Удалить клиента «${data.name}» вместе со сделками и историей?`)) return;
          try {
            await api('/api/crm/clients/' + data.id, { method: 'DELETE' });
            toast('Клиент удалён');
            close();
            if (afterMutate) afterMutate();
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        infoActions.appendChild(delBtn);
      }
      infoPane.appendChild(infoActions);
      panes.info = infoPane;
      panel.appendChild(infoPane);

      /* --- вкладка «Сделки» --- */
      const dealsPane = document.createElement('div');
      dealsPane.className = 'drawer__pane';
      dealsPane.hidden = true;
      if (!data.deals.length) dealsPane.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Сделок пока нет.' }));
      data.deals.forEach((d) => {
        const st = STAGES.find((s) => s.id === d.stage);
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mini-row';
        row.innerHTML = '<span class="mini-row__title"></span><span class="mini-row__meta"></span>';
        row.querySelector('.mini-row__title').textContent = d.title;
        const meta = document.createElement('span');
        meta.innerHTML = `<i class="stage-dot" style="background:${st ? st.color : '#888'}"></i> `;
        meta.appendChild(document.createTextNode(`${st ? st.name : d.stage} · ${d.amount.toLocaleString('ru-RU')} ₽ · ${fmtDate(d.updated_at)}`));
        row.querySelector('.mini-row__meta').appendChild(meta);
        row.addEventListener('click', () => openDealModal(d, null, () => openClientDrawer(data.id, afterMutate)));
        dealsPane.appendChild(row);
      });
      const addDealBtn = document.createElement('button');
      addDealBtn.className = 'add-btn';
      addDealBtn.style.marginTop = '12px';
      addDealBtn.textContent = '+ Сделка по этому клиенту';
      addDealBtn.addEventListener('click', () => openDealModal(null, 'new', () => openClientDrawer(data.id, afterMutate), data.id));
      dealsPane.appendChild(addDealBtn);
      panes.deals = dealsPane;
      panel.appendChild(dealsPane);

      /* --- вкладка «История»: таймлайн + добавление --- */
      const tlPane = document.createElement('div');
      tlPane.className = 'drawer__pane';
      tlPane.hidden = true;

      const addCard = document.createElement('div');
      addCard.className = 'card';
      addCard.style.marginBottom = '14px';
      const kindSel = document.createElement('select');
      Object.entries(KIND_LABELS).forEach(([k, v]) => {
        const o = document.createElement('option');
        o.value = k; o.textContent = v;
        kindSel.appendChild(o);
      });
      const textInp = document.createElement('input');
      textInp.type = 'text';
      textInp.placeholder = 'Что произошло / что нужно сделать?';
      const dateInp = document.createElement('input');
      dateInp.type = 'date';
      dateInp.hidden = true;
      kindSel.addEventListener('change', () => { dateInp.hidden = kindSel.value !== 'task'; });
      const addActBtn = document.createElement('button');
      addActBtn.className = 'btn btn--primary btn--sm';
      addActBtn.textContent = 'Добавить';
      addActBtn.addEventListener('click', async () => {
        try {
          await api('/api/crm/activities', { method: 'POST', body: {
            client_id: data.id, kind: kindSel.value, text: textInp.value,
            due_date: kindSel.value === 'task' ? dateInp.value : null,
          }});
          toast('Запись добавлена');
          openClientDrawer(data.id, afterMutate);
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      addCard.appendChild(kindSel);
      addCard.appendChild(textInp);
      addCard.appendChild(dateInp);
      addCard.appendChild(addActBtn);
      tlPane.appendChild(addCard);

      const timeline = document.createElement('div');
      timeline.className = 'timeline';
      if (!data.activities.length) timeline.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'История пуста.' }));
      data.activities.forEach((a) => {
        timeline.appendChild(taskRow(a, () => openClientDrawer(data.id, afterMutate), true));
      });
      tlPane.appendChild(timeline);
      panes.timeline = tlPane;
      panel.appendChild(tlPane);
    });
  }

  /* ---------- строка активности/задачи ---------- */
  // Права: администратор редактирует и удаляет ВСЕ записи; менеджер — только свои
  // (то же правило, что на сервере в CRM API).
  function canManageActivity(a) {
    return isAdmin() || (state.user && a.author_id === state.user.id);
  }

  function openActivityEdit(a, reload) {
    openModal('Редактировать запись', (body, close) => {
      const wrap = document.createElement('label');
      wrap.className = 'field';
      wrap.innerHTML = '<span>Текст</span>';
      const ta = document.createElement('textarea');
      ta.rows = 4;
      ta.value = a.text;
      wrap.appendChild(ta);
      body.appendChild(wrap);

      let dueInp = null;
      if (a.kind === 'task') {
        const dw = document.createElement('label');
        dw.className = 'field';
        dw.innerHTML = '<span>Срок</span>';
        dueInp = document.createElement('input');
        dueInp.type = 'date';
        dueInp.value = a.due_date || '';
        dw.appendChild(dueInp);
        body.appendChild(dw);
      }

      const foot = document.createElement('div');
      foot.className = 'modal__foot';
      const save = document.createElement('button');
      save.className = 'btn btn--primary';
      save.textContent = 'Сохранить';
      save.addEventListener('click', async () => {
        const text = ta.value.trim();
        if (text.length < 2) { toast('Текст слишком короткий', true); return; }
        const patch = { text };
        if (dueInp) patch.due_date = dueInp.value || null;
        try {
          await api('/api/crm/activities/' + a.id, { method: 'PATCH', body: patch });
          toast('Запись обновлена');
          close();
          reload();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      const cancel = document.createElement('button');
      cancel.className = 'btn btn--ghost';
      cancel.textContent = 'Отмена';
      cancel.addEventListener('click', close);
      foot.appendChild(save); foot.appendChild(cancel);
      body.appendChild(foot);
      setTimeout(() => ta.focus(), 50);
    });
  }

  function taskRow(a, reload, withClient) {
    const row = document.createElement('div');
    row.className = 'task-row' + (a.done ? ' is-done' : '') + (a.kind === 'task' && !a.done && a.due_date && a.due_date < new Date().toISOString().slice(0, 10) ? ' is-overdue' : '');
    const canManage = canManageActivity(a);

    if (a.kind === 'task') {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!a.done;
      cb.disabled = !canManage;
      if (!canManage) cb.title = 'Запись другого сотрудника — отмечать может только администратор';
      cb.addEventListener('change', async () => {
        try { await api('/api/crm/activities/' + a.id, { method: 'PATCH', body: { done: cb.checked } }); reload(); }
        catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      row.appendChild(cb);
    } else {
      const dot = document.createElement('span');
      dot.className = 'task-row__kind';
      dot.textContent = KIND_LABELS[a.kind] || a.kind;
      row.appendChild(dot);
    }

    const main = document.createElement('div');
    main.className = 'task-row__main';
    const text = document.createElement('div');
    text.className = 'task-row__text';
    text.textContent = a.text;
    const meta = document.createElement('div');
    meta.className = 'task-row__meta';
    meta.textContent = [
      withClient ? a.client_name : null,
      a.deal_title || null,
      a.kind === 'task' && a.due_date ? 'срок: ' + a.due_date : null,
      a.author_name || null,
      fmtDate(a.created_at),
    ].filter(Boolean).join(' · ');
    main.appendChild(text); main.appendChild(meta);
    row.appendChild(main);

    const edit = document.createElement('button');
    edit.className = 'icon-btn icon-btn--edit';
    edit.textContent = '✎';
    edit.title = canManage ? 'Редактировать' : 'Редактирование чужих записей — только для администратора';
    edit.disabled = !canManage;
    edit.addEventListener('click', () => openActivityEdit(a, reload));
    row.appendChild(edit);

    const del = document.createElement('button');
    del.className = 'icon-btn icon-btn--del';
    del.textContent = '✕';
    del.title = canManage ? 'Удалить' : 'Удаление чужих записей — только для администратора';
    del.disabled = !canManage;
    del.addEventListener('click', async () => {
      if (!confirm('Удалить запись?')) return;
      try { await api('/api/crm/activities/' + a.id, { method: 'DELETE' }); reload(); }
      catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });
    row.appendChild(del);
    return row;
  }

  /* ---------- модальная форма нового клиента ---------- */
  function openClientModal(prefill, onSaved) {
    openModal('Новый клиент', (body, close) => {
      const grid = document.createElement('div');
      grid.className = 'grid-2';
      const mk = (label, key, type) => {
        const wrap = document.createElement('label');
        wrap.className = 'field';
        wrap.innerHTML = `<span>${esc(label)}</span>`;
        const inp = document.createElement(type === 'textarea' ? 'textarea' : 'input');
        if (type && type !== 'textarea' && type !== 'input') inp.type = type;
        if (prefill && prefill[key]) inp.value = prefill[key];
        wrap.appendChild(inp);
        grid.appendChild(wrap);
        return inp;
      };
      const name = mk('Имя / название *', 'name');
      const phone = mk('Телефон', 'phone');
      const email = mk('E-mail', 'email');
      const typeSel = document.createElement('select');
      typeSel.innerHTML = '<option value="individual">Физлицо</option><option value="company">Юрлицо</option>';
      const typeWrap = document.createElement('label');
      typeWrap.className = 'field';
      typeWrap.innerHTML = '<span>Тип</span>';
      typeWrap.appendChild(typeSel);
      grid.appendChild(typeWrap);
      const tags = mk('Теги', 'tags');
      const source = mk('Источник', 'source');
      body.appendChild(grid);

      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'Создать';
      btn.addEventListener('click', async () => {
        try {
          const created = await api('/api/crm/clients', { method: 'POST', body: {
            name: name.value, phone: phone.value, email: email.value,
            type: typeSel.value, tags: tags.value, source: source.value,
          }});
          toast('Клиент создан');
          close();
          if (onSaved) onSaved(created);
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      body.appendChild(btn);
      setTimeout(() => name.focus(), 50);
    });
  }

  /* ======================================================================
     CRM: СДЕЛКИ (канбан)
     ====================================================================== */
  let dealsBoard = { q: '', owner: '', stage: '' };

  async function renderDeals(body) {
    body.innerHTML = '';

    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Поиск сделки или клиента…';
    search.className = 'toolbar__search';
    search.value = dealsBoard.q;
    const ownerSel = document.createElement('select');
    ownerSel.innerHTML = '<option value="">Все ответственные</option>';
    state.owners.forEach((o) => {
      const opt = document.createElement('option');
      opt.value = o.id;
      opt.textContent = o.full_name || o.username;
      ownerSel.appendChild(opt);
    });
    ownerSel.value = dealsBoard.owner;
    const hint = document.createElement('span');
    hint.className = 'toolbar__hint';
    hint.textContent = 'Перетащите карточку в другую колонку — стадия изменится';
    const addBtn = document.createElement('button');
    addBtn.className = 'btn btn--primary btn--sm';
    addBtn.textContent = '+ Сделка';
    addBtn.addEventListener('click', () => openDealModal(null, 'new'));
    toolbar.appendChild(search); toolbar.appendChild(ownerSel); toolbar.appendChild(hint); toolbar.appendChild(addBtn);
    if (dealsBoard.stage) {
      const stName = (STAGES.find((s) => s.id === dealsBoard.stage) || {}).name || '';
      const clearBtn = document.createElement('button');
      clearBtn.className = 'btn btn--ghost btn--sm';
      clearBtn.textContent = 'Стадия: ' + stName + '  ✕';
      clearBtn.title = 'Показать все стадии';
      clearBtn.addEventListener('click', () => { dealsBoard.stage = ''; renderTab('deals'); });
      toolbar.insertBefore(clearBtn, addBtn);
    }
    body.appendChild(toolbar);

    const board = document.createElement('div');
    board.className = 'kanban';
    body.appendChild(board);

    const load = debounce(() => drawBoard(), 200);
    search.addEventListener('input', () => { dealsBoard.q = search.value; load(); });
    ownerSel.addEventListener('change', () => { dealsBoard.owner = ownerSel.value; drawBoard(); });

    async function drawBoard() {
      let deals;
      try {
        const qs = new URLSearchParams();
        if (dealsBoard.owner) qs.set('owner', dealsBoard.owner);
        deals = await api('/api/crm/deals?' + qs.toString());
      } catch (e) {
        board.innerHTML = '<p class="empty-note">Ошибка загрузки сделок.</p>';
        return;
      }
      const q = dealsBoard.q.trim().toLowerCase();
      if (q) deals = deals.filter((d) => d.title.toLowerCase().includes(q) || (d.client_name || '').toLowerCase().includes(q));

      board.innerHTML = '';
      if (!deals.length) {
        board.appendChild(Object.assign(document.createElement('p'), {
          className: 'empty-note',
          textContent: 'Пока нет сделок — нажмите «+ Сделка» или отправьте заявку с сайта.',
        }));
      }
      const stageList = dealsBoard.stage ? STAGES.filter((s) => s.id === dealsBoard.stage) : STAGES;
      stageList.forEach((stage) => {
        const col = document.createElement('div');
        col.className = 'kanban__col';
        col.dataset.stage = stage.id;
        col.style.borderTop = '3px solid ' + stage.color;
        const items = deals.filter((d) => d.stage === stage.id);
        const sum = items.reduce((n, d) => n + (d.amount || 0), 0);

        const colHead = document.createElement('div');
        colHead.className = 'kanban__head';
        colHead.innerHTML = `<i style="background:${stage.color}"></i><span class="kanban__title"></span><span class="kanban__badge"></span>`;
        colHead.querySelector('.kanban__title').textContent = stage.name;
        colHead.querySelector('.kanban__badge').textContent = items.length;
        colHead.title = sum.toLocaleString('ru-RU') + ' ₽';
        col.appendChild(colHead);

        const colBody = document.createElement('div');
        colBody.className = 'kanban__body';
        items.forEach((d) => colBody.appendChild(dealCard(d)));
        if (!items.length) colBody.appendChild(Object.assign(document.createElement('p'), { className: 'kanban__empty', textContent: '—' }));
        col.appendChild(colBody);

        const plus = document.createElement('button');
        plus.type = 'button';
        plus.className = 'kanban__plus';
        plus.textContent = '+';
        plus.title = 'Сделка в «' + stage.name + '»';
        plus.addEventListener('click', () => openDealModal(null, stage.id));
        col.appendChild(plus);

        // drag & drop
        colBody.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('is-over'); });
        colBody.addEventListener('dragleave', () => col.classList.remove('is-over'));
        colBody.addEventListener('drop', async (e) => {
          e.preventDefault();
          col.classList.remove('is-over');
          const id = Number(e.dataTransfer.getData('text/plain'));
          if (!id) return;
          try {
            await api('/api/crm/deals/' + id, { method: 'PATCH', body: { stage: stage.id } });
            drawBoard();
          } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
        });

        board.appendChild(col);
      });
    }

    await drawBoard();
  }

  function dealCard(d) {
    const card = document.createElement('div');
    card.className = 'deal-card prio-' + d.priority;
    card.draggable = true;
    const age = daysSince(d.updated_at);
    card.innerHTML = `
      <div class="deal-card__title"></div>
      <div class="deal-card__client"></div>
      <div class="deal-card__row">
        <span class="deal-card__amount"></span>
        <span class="deal-card__age ${age >= 5 ? 'is-stale' : ''}"></span>
      </div>`;
    card.querySelector('.deal-card__title').textContent = d.title;
    card.querySelector('.deal-card__client').textContent = d.client_name + (d.owner_name ? ' · ' + d.owner_name : '');
    card.querySelector('.deal-card__amount').textContent = d.amount ? d.amount.toLocaleString('ru-RU') + ' ₽' : 'без суммы';
    card.querySelector('.deal-card__age').textContent = age + ' дн.';
    card.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', d.id); card.classList.add('is-drag'); });
    card.addEventListener('dragend', () => card.classList.remove('is-drag'));
    card.addEventListener('click', () => openDealModal(d));
    return card;
  }

  /* ---------- модалка сделки ---------- */
  function openDealModal(deal, presetStage, afterMutate, presetClientId) {
    const isNew = !deal;
    openModal(isNew ? 'Новая сделка' : 'Сделка #' + deal.id, async (body, close) => {
      body.innerHTML = '<p class="empty-note">Загрузка…</p>';
      let clients = state.clientsCache;
      if (!clients.length) {
        try { clients = await api('/api/crm/clients?limit=500'); state.clientsCache = clients; } catch { clients = []; }
      }
      body.innerHTML = '';
      const d = deal ? Object.assign({}, deal) : {
        title: '', client_id: presetClientId || (clients[0] && clients[0].id) || '',
        amount: 0, stage: presetStage || 'new', priority: 'normal',
        owner_id: state.user.id, service: '',
      };

      const grid = document.createElement('div');
      grid.className = 'grid-2';
      const mkField = (label, node) => {
        const wrap = document.createElement('label');
        wrap.className = 'field';
        wrap.innerHTML = `<span>${esc(label)}</span>`;
        wrap.appendChild(node);
        grid.appendChild(wrap);
        return node;
      };
      const title = document.createElement('input');
      title.value = d.title;
      mkField('Название *', title);
      const amount = document.createElement('input');
      amount.type = 'number';
      amount.min = 0;
      amount.value = d.amount || 0;
      mkField('Сумма, ₽', amount);

      const clientSel = document.createElement('select');
      clients.forEach((c) => {
        const o = document.createElement('option');
        o.value = c.id;
        o.textContent = c.name;
        clientSel.appendChild(o);
      });
      clientSel.value = d.client_id || '';
      const clientWrap = document.createElement('label');
      clientWrap.className = 'field';
      clientWrap.innerHTML = '<span>Клиент</span>';
      clientWrap.appendChild(clientSel);
      const newClientLink = document.createElement('button');
      newClientLink.type = 'button';
      newClientLink.className = 'link-btn';
      newClientLink.textContent = '+ создать нового клиента';
      const miniWrap = document.createElement('div');
      miniWrap.className = 'inline-client';
      miniWrap.hidden = true;
      const ncName = document.createElement('input');
      ncName.type = 'text';
      ncName.placeholder = 'Имя *';
      const ncPhone = document.createElement('input');
      ncPhone.type = 'tel';
      ncPhone.placeholder = 'Телефон';
      const ncBtn = document.createElement('button');
      ncBtn.type = 'button';
      ncBtn.className = 'btn btn--primary btn--sm';
      ncBtn.textContent = 'Создать и выбрать';
      miniWrap.appendChild(ncName); miniWrap.appendChild(ncPhone); miniWrap.appendChild(ncBtn);
      clientWrap.appendChild(newClientLink);
      clientWrap.appendChild(miniWrap);
      grid.appendChild(clientWrap);
      newClientLink.addEventListener('click', () => {
        miniWrap.hidden = !miniWrap.hidden;
        if (!miniWrap.hidden) ncName.focus();
      });
      ncBtn.addEventListener('click', async () => {
        if (ncName.value.trim().length < 2) return toast('Укажите имя клиента', true);
        try {
          const created = await api('/api/crm/clients', {
            method: 'POST',
            body: { name: ncName.value.trim(), phone: ncPhone.value.trim(), source: 'сделка' },
          });
          state.clientsCache.push(created);
          const o = document.createElement('option');
          o.value = created.id;
          o.textContent = created.name;
          clientSel.appendChild(o);
          clientSel.value = created.id;
          miniWrap.hidden = true;
          ncName.value = ''; ncPhone.value = '';
          toast('Клиент создан и выбран');
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });

      const ownerSel = document.createElement('select');
      state.owners.forEach((o) => {
        const opt = document.createElement('option');
        opt.value = o.id;
        opt.textContent = o.full_name || o.username;
        ownerSel.appendChild(opt);
      });
      ownerSel.value = d.owner_id || '';
      mkField('Ответственный', ownerSel);

      const stageSel = document.createElement('select');
      STAGES.forEach((s) => {
        const o = document.createElement('option');
        o.value = s.id;
        o.textContent = s.name;
        stageSel.appendChild(o);
      });
      stageSel.value = d.stage;
      mkField('Стадия', stageSel);

      const prioSel = document.createElement('select');
      Object.entries(PRIORITY_LABELS).forEach(([k, v]) => {
        const o = document.createElement('option');
        o.value = k; o.textContent = v;
        prioSel.appendChild(o);
      });
      prioSel.value = d.priority;
      mkField('Приоритет', prioSel);

      const service = document.createElement('input');
      service.value = d.service || '';
      mkField('Услуга', service);
      body.appendChild(grid);

      const actions = document.createElement('div');
      actions.className = 'row-actions';
      const save = document.createElement('button');
      save.className = 'btn btn--primary';
      save.textContent = isNew ? 'Создать' : 'Сохранить';
      save.addEventListener('click', async () => {
        const payload = {
          title: title.value, client_id: Number(clientSel.value), amount: Number(amount.value),
          stage: stageSel.value, priority: prioSel.value, owner_id: ownerSel.value || null,
          service: service.value,
        };
        try {
          if (isNew) await api('/api/crm/deals', { method: 'POST', body: payload });
          else await api('/api/crm/deals/' + deal.id, { method: 'PATCH', body: payload });
          toast(isNew ? 'Сделка создана' : 'Сделка сохранена');
          close();
          if (afterMutate) afterMutate();
          else if (activeTab === 'deals') renderTab('deals');
          else renderTab(activeTab);
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      actions.appendChild(save);

      if (!isNew) {
        const del = document.createElement('button');
        del.className = 'btn btn--danger';
        del.textContent = 'Удалить';
        del.disabled = !isAdmin();
        del.title = isAdmin() ? '' : 'Удаление сделок — только для администратора';
        del.addEventListener('click', async () => {
          if (!confirm(`Удалить сделку «${deal.title}»?`)) return;
          try {
            await api('/api/crm/deals/' + deal.id, { method: 'DELETE' });
            toast('Сделка удалена');
            close();
            if (afterMutate) afterMutate();
            else renderTab(activeTab);
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        actions.appendChild(del);
      }
      body.appendChild(actions);

      // история стадий
      if (!isNew) {
        try {
          const hist = await api('/api/crm/deals/' + deal.id + '/history');
          if (hist.length) {
            const histCard = document.createElement('div');
            histCard.className = 'card';
            histCard.style.marginTop = '16px';
            histCard.innerHTML = '<div class="card__title">История стадий</div>';
            hist.forEach((e) => {
              const row = document.createElement('div');
              row.className = 'mini-row';
              const from = e.from_stage ? (STAGES.find((s) => s.id === e.from_stage) || {}).name || e.from_stage : '—';
              const to = (STAGES.find((s) => s.id === e.to_stage) || {}).name || e.to_stage;
              row.innerHTML = '<span class="mini-row__title"></span><span class="mini-row__meta"></span>';
              row.querySelector('.mini-row__title').textContent = `${from} → ${to}`;
              row.querySelector('.mini-row__meta').textContent = `${e.user_name || 'система'} · ${fmtDate(e.created_at)}`;
              histCard.appendChild(row);
            });
            body.appendChild(histCard);
          }
        } catch { /* ignore */ }
      }
      // записи и задачи по сделке
      if (!isNew) {
        const actsCard = document.createElement('div');
        actsCard.className = 'card';
        actsCard.style.marginTop = '16px';
        actsCard.innerHTML = '<div class="card__title">Записи и задачи по сделке</div>';
        const actsList = document.createElement('div');
        const actForm = document.createElement('div');
        actForm.className = 'quick-add';
        const kindSel = document.createElement('select');
        Object.entries(KIND_LABELS).forEach(([k, v]) => {
          const o = document.createElement('option');
          o.value = k; o.textContent = v;
          kindSel.appendChild(o);
        });
        const actText = document.createElement('input');
        actText.type = 'text';
        actText.placeholder = 'Что сделано / что нужно сделать?';
        const actDate = document.createElement('input');
        actDate.type = 'date';
        actDate.hidden = true;
        kindSel.addEventListener('change', () => { actDate.hidden = kindSel.value !== 'task'; });
        const actBtn = document.createElement('button');
        actBtn.className = 'btn btn--primary btn--sm';
        actBtn.textContent = 'Добавить';
        actBtn.addEventListener('click', async () => {
          try {
            await api('/api/crm/activities', {
              method: 'POST',
              body: {
                client_id: deal.client_id, deal_id: deal.id, kind: kindSel.value,
                text: actText.value, due_date: kindSel.value === 'task' ? (actDate.value || null) : null,
              },
            });
            toast('Запись добавлена');
            actText.value = '';
            drawActs();
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        actForm.appendChild(kindSel); actForm.appendChild(actText); actForm.appendChild(actDate); actForm.appendChild(actBtn);
        actsCard.appendChild(actForm);
        actsCard.appendChild(actsList);

        async function drawActs() {
          actsList.innerHTML = '<p class="empty-note">Загрузка…</p>';
          try {
            const all = await api('/api/crm/activities?client_id=' + deal.client_id);
            const list = all.filter((a) => a.deal_id === deal.id);
            actsList.innerHTML = '';
            if (!list.length) {
              actsList.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Записей пока нет — добавьте первую.' }));
              return;
            }
            list.forEach((a) => actsList.appendChild(taskRow(a, drawActs, false)));
          } catch {
            actsList.innerHTML = '<p class="empty-note">Ошибка загрузки записей.</p>';
          }
        }
        drawActs();
        body.appendChild(actsCard);
      }

      setTimeout(() => title.focus(), 50);
    });
  }

  /* ======================================================================
     CRM: ЗАДАЧИ
     ====================================================================== */
  let tasksFilter = { scope: 'all', filter: 'open' };

  async function renderTasks(body) {
    body.innerHTML = '';

    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';
    const scopeSel = document.createElement('select');
    scopeSel.innerHTML = '<option value="all">Все сотрудники</option><option value="mine">Только мои</option>';
    scopeSel.value = tasksFilter.scope;
    const filterSel = document.createElement('select');
    filterSel.innerHTML = `
      <option value="open">Открытые</option>
      <option value="today">На сегодня</option>
      <option value="overdue">Просроченные</option>
      <option value="done">Выполненные</option>
      <option value="all">Все записи</option>`;
    filterSel.value = tasksFilter.filter;
    toolbar.appendChild(scopeSel); toolbar.appendChild(filterSel);
    body.appendChild(toolbar);

    // быстрое добавление задачи
    const quick = document.createElement('div');
    quick.className = 'card quick-add';
    const clientSel = document.createElement('select');
    clientSel.innerHTML = '<option value="">Клиент…</option>';
    try {
      state.clientsCache = await api('/api/crm/clients?limit=500');
      state.clientsCache.forEach((c) => {
        const o = document.createElement('option');
        o.value = c.id;
        o.textContent = c.name;
        clientSel.appendChild(o);
      });
    } catch { /* ignore */ }
    const text = document.createElement('input');
    text.placeholder = 'Текст задачи…';
    const date = document.createElement('input');
    date.type = 'date';
    const btn = document.createElement('button');
    btn.className = 'btn btn--primary btn--sm';
    btn.textContent = 'Добавить задачу';
    btn.addEventListener('click', async () => {
      if (!clientSel.value) return toast('Выберите клиента', true);
      try {
        await api('/api/crm/activities', { method: 'POST', body: {
          client_id: Number(clientSel.value), kind: 'task', text: text.value, due_date: date.value || null,
        }});
        toast('Задача добавлена');
        text.value = '';
        draw();
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });
    quick.appendChild(clientSel); quick.appendChild(text); quick.appendChild(date); quick.appendChild(btn);
    body.appendChild(quick);

    const listEl = document.createElement('div');
    listEl.className = 'card';
    body.appendChild(listEl);

    async function draw() {
      tasksFilter.scope = scopeSel.value;
      tasksFilter.filter = filterSel.value;
      listEl.innerHTML = '<div class="card__title">Задачи и записи</div><p class="empty-note">Загрузка…</p>';
      let rows;
      try {
        rows = await api(`/api/crm/activities?scope=${tasksFilter.scope}&filter=${tasksFilter.filter}`);
      } catch (e) {
        listEl.innerHTML = '<div class="card__title">Задачи и записи</div><p class="empty-note">Ошибка загрузки.</p>';
        return;
      }
      listEl.innerHTML = '<div class="card__title">Задачи и записи</div>';
      if (!rows.length) {
        listEl.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Ничего не найдено.' }));
        return;
      }
      rows.forEach((a) => listEl.appendChild(taskRow(a, draw, true)));
    }
    scopeSel.addEventListener('change', draw);
    filterSel.addEventListener('change', draw);
    await draw();
  }

  /* ======================================================================
     CRM: ЗАЯВКИ С САЙТА
     ====================================================================== */
  async function renderRequestsTab(body) {
    body.innerHTML = '<p class="empty-note">Загрузка…</p>';
    let rows;
    try { rows = await api('/api/admin/requests'); }
    catch (e) {
      if (e.message === 'unauthorized') return;
      body.innerHTML = '<p class="empty-note">Не удалось загрузить заявки.</p>';
      return;
    }
    state.requestsCache = rows;
    updateBadge();
    drawRequests(body, rows);
  }

  function drawRequests(body, rows) {
    body.innerHTML = '';
    if (!rows.length) {
      body.innerHTML = '<p class="empty-note">Заявок пока нет. Они появятся здесь после отправки формы на сайте (автоматически создаётся клиент и сделка).</p>';
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'requests';
    rows.forEach((r) => {
      const el = document.createElement('article');
      el.className = 'request' + (r.read ? '' : ' is-unread');

      const top = document.createElement('div');
      top.className = 'request__top';
      const name = document.createElement('span');
      name.className = 'request__name';
      name.textContent = r.name;
      const meta = document.createElement('span');
      meta.className = 'request__meta';
      if (!r.read) {
        const dot = document.createElement('span');
        dot.className = 'unread-dot';
        dot.style.marginRight = '8px';
        meta.appendChild(dot);
      }
      meta.appendChild(document.createTextNode(`${fmtDate(r.created_at)} · ${r.phone}`));
      if (r.service) {
        const s = document.createElement('b');
        s.textContent = ' · ' + r.service;
        meta.appendChild(s);
      }
      top.appendChild(name); top.appendChild(meta);

      const tools = document.createElement('div');
      tools.className = 'request__tools';
      const toggle = document.createElement('button');
      toggle.className = 'btn btn--ghost btn--sm';
      toggle.textContent = r.read ? 'Не прочитано' : 'Прочитано';
      toggle.addEventListener('click', async () => {
        try {
          await api('/api/admin/requests/' + r.id, { method: 'PATCH', body: { read: !r.read } });
          r.read = !r.read;
          el.classList.toggle('is-unread', !r.read);
          updateBadge();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      tools.appendChild(toggle);

      if (r.client_id) {
        const open = document.createElement('button');
        open.className = 'btn btn--ghost btn--sm';
        open.textContent = 'К клиенту →';
        open.addEventListener('click', () => openClientDrawer(r.client_id, () => renderTab('requests')));
        tools.appendChild(open);
      }
      if (isAdmin()) {
        const del = document.createElement('button');
        del.className = 'btn btn--danger btn--sm';
        del.textContent = 'Удалить';
        del.addEventListener('click', async () => {
          if (!confirm('Удалить заявку?')) return;
          try {
            await api('/api/admin/requests/' + r.id, { method: 'DELETE' });
            drawRequests(body, rows.filter((x) => x.id !== r.id));
            updateBadge();
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        tools.appendChild(del);
      }

      const msg = document.createElement('div');
      msg.className = 'request__msg';
      const bits = [];
      if (r.message) bits.push(r.message);
      if (r.deal_title) bits.push(`Сделка: ${r.deal_title} (${(STAGES.find((s) => s.id === r.deal_stage) || {}).name || r.deal_stage})`);
      msg.textContent = bits.join('\n') || '—';

      el.appendChild(top); el.appendChild(tools); el.appendChild(msg);
      wrap.appendChild(el);
    });
    body.appendChild(wrap);
  }

  function updateBadge() {
    const badge = $('#badgeRequests');
    if (!badge) return;
    const n = state.requestsCache.filter((r) => !r.read).length;
    badge.textContent = n;
    badge.hidden = n === 0;
  }

  /* ======================================================================
     СИСТЕМА: СОТРУДНИКИ, ЖУРНАЛ, ДОСТУП
     ====================================================================== */
  async function renderUsersTab(body) {
    body.innerHTML = '';
    // форма создания
    const addCard = document.createElement('div');
    addCard.className = 'card';
    addCard.innerHTML = '<div class="card__title">Новый сотрудник</div>';
    const addGrid = document.createElement('div');
    addGrid.className = 'grid-3';
    const mk = (label, type) => {
      const wrap = document.createElement('label');
      wrap.className = 'field';
      wrap.innerHTML = `<span>${esc(label)}</span>`;
      const inp = document.createElement('input');
      if (type) inp.type = type; // 'password', 'text'...
      wrap.appendChild(inp);
      addGrid.appendChild(wrap);
      return inp;
    };
    const uLogin = mk('Логин *');
    const uName = mk('Имя / ФИО');
    const uPw = mk('Пароль *', 'password');
    const uRole = document.createElement('select');
    uRole.innerHTML = '<option value="manager">Менеджер (CRM)</option><option value="admin">Администратор (всё)</option>';
    const uRoleWrap = document.createElement('label');
    uRoleWrap.className = 'field';
    uRoleWrap.innerHTML = '<span>Роль</span>';
    uRoleWrap.appendChild(uRole);
    addGrid.appendChild(uRoleWrap);
    addCard.appendChild(addGrid);
    const addBtn = document.createElement('button');
    addBtn.className = 'btn btn--primary';
    addBtn.textContent = 'Создать сотрудника';
    addBtn.addEventListener('click', async () => {
      try {
        await api('/api/crm/users', { method: 'POST', body: {
          username: uLogin.value, full_name: uName.value, password: uPw.value, role: uRole.value,
        }});
        toast('Сотрудник создан');
        renderTab('users');
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });
    addCard.appendChild(addBtn);
    body.appendChild(addCard);

    const tableWrap = document.createElement('div');
    tableWrap.className = 'card';
    tableWrap.innerHTML = '<div class="card__title">Сотрудники</div><p class="empty-note">Загрузка…</p>';
    body.appendChild(tableWrap);

    try {
      const users = await api('/api/crm/users');
      tableWrap.innerHTML = '<div class="card__title">Сотрудники</div>';
      const table = document.createElement('table');
      table.className = 'table';
      table.innerHTML = '<thead><tr><th>Логин</th><th>Имя</th><th>Роль</th><th>Статус</th><th>Клиентов</th><th>Сделок</th><th>Действия</th></tr></thead>';
      const tbody = document.createElement('tbody');
      users.forEach((u) => {
        const tr = document.createElement('tr');
        tr.innerHTML = '<td class="table__mono"></td><td class="table__main"></td><td></td><td></td><td></td><td></td><td></td>';
        tr.querySelector('.table__mono').textContent = u.username;
        tr.querySelector('.table__main').textContent = u.full_name || '—';

        const roleSel = document.createElement('select');
        roleSel.innerHTML = '<option value="admin">admin</option><option value="manager">manager</option>';
        roleSel.value = u.role;
        roleSel.addEventListener('change', async () => {
          try { await api('/api/crm/users/' + u.id, { method: 'PATCH', body: { role: roleSel.value } }); toast('Роль обновлена'); }
          catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); renderTab('users'); }
        });
        tr.children[2].appendChild(roleSel);

        const activeBtn = document.createElement('button');
        activeBtn.className = 'btn btn--sm ' + (u.active ? 'btn--ghost' : 'btn--danger');
        activeBtn.textContent = u.active ? 'Активен' : 'Отключён';
        activeBtn.disabled = u.id === state.user.id;
        activeBtn.addEventListener('click', async () => {
          try {
            await api('/api/crm/users/' + u.id, { method: 'PATCH', body: { active: !u.active } });
            renderTab('users');
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        tr.children[3].appendChild(activeBtn);
        tr.children[4].textContent = u.clients_count;
        tr.children[5].textContent = u.open_deals;

        const tools = document.createElement('div');
        tools.style.display = 'flex';
        tools.style.gap = '6px';
        const reset = document.createElement('button');
        reset.className = 'btn btn--ghost btn--sm';
        reset.textContent = 'Пароль';
        reset.addEventListener('click', () => openResetPassword(u));
        tools.appendChild(reset);
        const del = document.createElement('button');
        del.className = 'btn btn--danger btn--sm';
        del.textContent = 'Удалить';
        del.disabled = u.id === state.user.id;
        del.addEventListener('click', async () => {
          if (!confirm(`Удалить сотрудника ${u.username}?`)) return;
          try { await api('/api/crm/users/' + u.id, { method: 'DELETE' }); renderTab('users'); }
          catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        tools.appendChild(del);
        tr.children[6].appendChild(tools);
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      tableWrap.appendChild(table);
    } catch {
      tableWrap.innerHTML = '<div class="card__title">Сотрудники</div><p class="empty-note">Ошибка загрузки.</p>';
    }
  }

  function openResetPassword(user) {
    openModal(`Сброс пароля — ${user.username}`, (body, close) => {
      const wrap = document.createElement('label');
      wrap.className = 'field';
      wrap.innerHTML = '<span>Новый пароль (мин. 6 символов)</span>';
      const inp = document.createElement('input');
      inp.type = 'password';
      wrap.appendChild(inp);
      body.appendChild(wrap);
      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'Сменить пароль';
      btn.addEventListener('click', async () => {
        try {
          await api('/api/crm/users/' + user.id, { method: 'PATCH', body: { password: inp.value } });
          toast('Пароль изменён');
          close();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      body.appendChild(btn);
      setTimeout(() => inp.focus(), 50);
    });
  }

  async function renderAuditTab(body) {
    body.innerHTML = '<p class="empty-note">Загрузка…</p>';
    let rows;
    try { rows = await api('/api/crm/audit'); }
    catch (e) {
      if (e.message !== 'unauthorized') body.innerHTML = '<p class="empty-note">Ошибка загрузки журнала.</p>';
      return;
    }
    body.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = '<div class="card__title">Журнал действий (последние 200)</div>';
    if (!rows.length) card.appendChild(Object.assign(document.createElement('p'), { className: 'empty-note', textContent: 'Записей пока нет.' }));
    const table = document.createElement('table');
    table.className = 'table';
    table.innerHTML = '<thead><tr><th>Когда</th><th>Кто</th><th>Действие</th><th>Объект</th><th>Детали</th></tr></thead>';
    const tbody = document.createElement('tbody');
    rows.forEach((r) => {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td class="table__muted"></td><td class="table__mono"></td><td class="table__mono"></td><td></td><td class="table__muted"></td>';
      tr.children[0].textContent = fmtDate(r.created_at);
      tr.children[1].textContent = r.username || '—';
      tr.children[2].textContent = r.action;
      tr.children[3].textContent = r.entity ? `${r.entity}#${r.entity_id}` : '—';
      tr.children[4].textContent = r.detail || '';
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    card.appendChild(table);
    body.appendChild(card);
  }

  /* ---------- доступ: пароль + экспорт/импорт ---------- */
  function renderAccessTab(body) {
    const c1 = document.createElement('div');
    c1.className = 'card';
    c1.innerHTML = '<div class="card__title">Смена пароля</div>';
    const pwForm = document.createElement('form');
    pwForm.innerHTML = `
      <div class="grid-2">
        <label class="field"><span>Текущий пароль</span><input type="password" name="current" autocomplete="current-password" required></label>
        <label class="field"><span>Новый пароль</span><input type="password" name="next" autocomplete="new-password" required minlength="6"></label>
        <label class="field"><span>Повторите новый пароль</span><input type="password" name="again" autocomplete="new-password" required minlength="6"></label>
      </div>
      <button class="btn btn--primary" type="submit">Сменить пароль</button>`;
    pwForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(pwForm);
      if (fd.get('next') !== fd.get('again')) return toast('Пароли не совпадают', true);
      try {
        await api('/api/admin/password', { method: 'PUT', body: { currentPassword: fd.get('current'), newPassword: fd.get('next') } });
        toast('Пароль изменён — войдите заново');
        setTimeout(() => showLogin('Пароль успешно изменён'), 900);
      } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
    });
    c1.appendChild(pwForm);
    body.appendChild(c1);

    if (!isAdmin()) return; // экспорт/импорт контента — только админ

    const c2 = document.createElement('div');
    c2.className = 'card';
    c2.innerHTML = '<div class="card__title">Экспорт и импорт контента сайта</div>';
    const desc = document.createElement('p');
    desc.style.cssText = 'color:var(--muted);font-size:14px;margin-bottom:14px;';
    desc.textContent = 'Экспорт сохраняет весь контент сайта в JSON (резервная копия). Импорт полностью заменяет текущий контент. Данные CRM хранятся в базе и не входят в этот файл.';
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const exportBtn = document.createElement('button');
    exportBtn.className = 'btn btn--ghost';
    exportBtn.textContent = '⬇ Экспорт контента (JSON)';
    exportBtn.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/admin/export', { headers: { Authorization: 'Bearer ' + token } });
        if (!res.ok) throw new Error('Ошибка выгрузки');
        const blob = await res.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'jetlab-content.json';
        a.click();
        URL.revokeObjectURL(a.href);
      } catch (e) { toast(e.message, true); }
    });

    const importWrap = document.createElement('span');
    importWrap.style.display = 'inline-flex';
    const importBtn = document.createElement('button');
    importBtn.className = 'btn btn--ghost';
    importBtn.textContent = '⬆ Импорт из файла';
    const file = document.createElement('input');
    file.type = 'file';
    file.accept = '.json,application/json';
    file.style.display = 'none';
    file.addEventListener('change', async () => {
      if (!file.files[0]) return;
      if (!confirm('Импорт заменит весь текущий контент сайта. Продолжить?')) { file.value = ''; return; }
      try {
        const data = JSON.parse(await file.files[0].text());
        await api('/api/admin/import', { method: 'POST', body: data });
        content = data;
        saved = clone(data);
        renderTab(activeTab);
        toast('Контент импортирован');
      } catch (e) { toast(e.message || 'Ошибка импорта', true); }
      file.value = '';
    });
    importBtn.addEventListener('click', () => file.click());
    importWrap.appendChild(importBtn); importWrap.appendChild(file);

    actions.appendChild(exportBtn);
    actions.appendChild(importWrap);
    c2.appendChild(desc);
    c2.appendChild(actions);
    body.appendChild(c2);
  }

  /* ======================================================================
     КАРКАС: вкладки, меню, вход
     ====================================================================== */
  function renderTab(tabId) {
    const item = MENU.find((m) => m.id === tabId && !m.group);
    if (!item || (item.siteSection && siteHidden())) tabId = 'dashboard';
    activeTab = tabId;
    const tab = MENU.find((m) => m.id === tabId);
    $('#tabTitle').textContent = tab.title;
    $('#tabSubtitle').textContent = tab.subtitle || '';
    $$('.nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === tabId));
    $('#savebar').hidden = true;

    const body = $('#tabBody');
    body.innerHTML = '';

    try {
      switch (tab.special) {
        case 'dashboard': renderDashboard(body); break;
        case 'clients': renderClients(body); break;
        case 'deals': renderDeals(body); break;
        case 'tasks': renderTasks(body); break;
        case 'requests': renderRequestsTab(body); break;
        case 'users': renderUsersTab(body); break;
        case 'audit': renderAuditTab(body); break;
        case 'access': renderAccessTab(body); break;
        default: renderContentTab(tab, body);
      }
    } catch (e) {
      body.innerHTML = '<p class="empty-note">Ошибка отрисовки вкладки.</p>';
      console.error(e);
    }
  }

  function renderContentTab(tab, body) {
    tab.sections.forEach((sec) => {
      const card = document.createElement('div');
      card.className = 'card';
      const title = document.createElement('div');
      title.className = 'card__title';
      title.textContent = sec.title || '';
      card.appendChild(title);
      const grid = document.createElement('div');
      grid.className = 'grid-2';
      if (sec.type === 'object') {
        const obj = content[sec.key] || (content[sec.key] = {});
        sec.fields.forEach((f) => grid.appendChild(buildField(f, obj)));
      } else if (sec.type === 'list') {
        grid.appendChild(buildList(sec, content));
      } else if (sec.type === 'strlist') {
        grid.appendChild(buildField({ k: sec.key, l: sec.title, t: 'strlist' }, content));
      }
      card.appendChild(grid);
      body.appendChild(card);
    });
  }

  function buildSidebar() {
    const sb = $('#sidebar');
    sb.innerHTML = '';
    MENU.forEach((m) => {
      if (m.siteSection && siteHidden()) return; // раздел «Сайт» скрыт переключателем
      if (m.group) {
        if (m.adminOnly && !isAdmin()) return;
        const g = document.createElement('div');
        g.className = 'sidebar__group';
        g.textContent = m.group;
        sb.appendChild(g);
        return;
      }
      if (m.adminOnly && !isAdmin()) return;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nav-item';
      b.dataset.tab = m.id;
      b.innerHTML = '<span></span>';
      b.firstChild.textContent = m.title;
      if (m.id === 'requests') {
        const badge = document.createElement('span');
        badge.className = 'nav-item__badge';
        badge.id = 'badgeRequests';
        badge.hidden = true;
        b.appendChild(badge);
      }
      b.addEventListener('click', () => renderTab(m.id));
      sb.appendChild(b);
    });

    // Переключатель видимости раздела «Сайт» (только админ; хранится в браузере)
    if (isAdmin()) {
      const tog = document.createElement('button');
      tog.type = 'button';
      tog.className = 'sidebar__toggle';
      tog.textContent = siteHidden() ? 'Показать раздел «Сайт»' : 'Скрыть раздел «Сайт»';
      tog.title = 'Редактирование контента сайта: показать/скрыть в этом браузере';
      tog.addEventListener('click', () => {
        try { localStorage.setItem('jetlab_hideSite', siteHidden() ? '0' : '1'); } catch { /* ignore */ }
        buildSidebar();
        const cur = MENU.find((m) => m.id === activeTab);
        if (cur && cur.siteSection && siteHidden()) renderTab('dashboard');
        else renderTab(activeTab);
      });
      sb.appendChild(tog);
    }
  }

  /* ---------- вход / выход ---------- */
  function showLogin(msg) {
    $('#app').hidden = true;
    $('#loginScreen').style.display = 'flex';
    $('#savebar').hidden = true;
    $('#loginError').textContent = msg || '';
    token = '';
    state.user = null;
    localStorage.removeItem('jetlab_token');
    closeDrawer();
    closeModal();
  }

  async function showApp() {
    $('#loginScreen').style.display = 'none';
    $('#app').hidden = false;
    try {
      state.user = await api('/api/auth/me');
    } catch { return; }

    $('#userName').textContent = state.user.full_name || state.user.username;
    $('#userRole').textContent = state.user.role === 'admin' ? 'администратор' : 'менеджер';
    buildSidebar();

    try {
      const owners = await api('/api/crm/stats');
      state.owners = owners.owners || [];
    } catch { state.owners = []; }

    // контент сайта нужен только админу (для вкладок «Сайт»)
    if (isAdmin()) {
      try {
        content = await api('/api/admin/content');
        saved = clone(content);
      } catch { content = null; }
    }

    activeTab = 'dashboard';
    renderTab('dashboard');
    api('/api/admin/requests').then((r) => { state.requestsCache = r; updateBadge(); }).catch(() => {});
  }

  function initLogin() {
    $('#loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      $('#loginError').textContent = '';
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: fd.get('username'), password: fd.get('password') }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Ошибка входа');
        token = data.token;
        localStorage.setItem('jetlab_token', token);
        await showApp();
      } catch (err) {
        $('#loginError').textContent = err.message;
      }
    });

    $('#logoutBtn').addEventListener('click', async () => {
      try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
      showLogin();
    });
  }

  /* ---------- старт ---------- */
  let inited = false;
  function init() {
    if (inited) return;
    inited = true;
    initLogin();

    $('#saveBtn').addEventListener('click', saveContent);
    $('#revertBtn').addEventListener('click', revertContent);
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        if (!$('#savebar').hidden) saveContent();
      }
      if (e.key === 'Escape') { closeModal(); closeDrawer(); }
    });

    if (token) {
      api('/api/auth/me').then(showApp).catch(() => showLogin());
    } else {
      showLogin();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
