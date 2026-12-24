/* JetLab — админ-панель: CRM (клиенты, сделки, задачи) + редактор контента сайта */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const escAttr = (s) => esc(s);

  let token = localStorage.getItem('jetlab_token') || '';
  let content = null;   // контент сайта (рабочая копия)
  let saved = null;
  let activeTab = 'dashboard';
  const state = {
    user: null,       // {id, username, role, full_name}
    owners: [],       // для фильтров и форм
    clientsCache: [], // для селектов
    requestsCache: [],
    finance: { preset: 'month', from: '', to: '', type: '', q: '' },
    installFilter: { status: '', q: '' },
    installOpenId: null,
    catalogFilter: { kind: '', q: '' },
    catalogCache: null, // справочник смет (загружается лениво)
    chat: { loaded: false, messages: [], hasMore: false, pendingFiles: [], editingId: null },
    chatUnread: 0,
    supportUnread: 0,   // непрочитанные сообщения посетителей в чате поддержки
    supportTimer: null, // опрос бейджа «Поддержка»
    chatTimer: null,
    chatNotifyTimer: null, // глобальный опрос непрочитанного (живёт вне вкладки)
    chatMembers: [],       // сотрудники для @упоминаний
    chatBlobUrls: new Map(), // attachmentId → objectURL (кэш картинок)
  };

  const STAGES = [
    { id: 'new', name: 'Новые', color: '#3b82f6' },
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

  /** Блокирует кнопку на время запроса: защита от двойного клика
   *  (двойное «Создать» = дубль записи) и явная обратная связь. */
  async function withBusy(btn, label, fn) {
    if (btn.disabled) return;
    const oldLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = label || 'Сохранение…';
    try { await fn(); } finally { btn.disabled = false; btn.textContent = oldLabel; }
  }

  /* ---------- черновики незавершённого создания ----------
     sessionStorage переживает перезагрузку вкладки (F5, восстановление
     после сбоя) — введённое не теряется, даже если страница «мигнёт». */
  const DRAFT_TTL = 7 * 86400000; // черновик живёт 7 дней
  function draftSave(key, data) {
    try { sessionStorage.setItem(key, JSON.stringify({ d: data, ts: Date.now() })); } catch { /* ignore */ }
  }
  function draftLoad(key) {
    try {
      const r = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (r && r.d && Date.now() - (r.ts || 0) < DRAFT_TTL) return r.d;
    } catch { /* ignore */ }
    return null;
  }
  function draftClear(key) { try { sessionStorage.removeItem(key); } catch { /* ignore */ } }
  const draftHas = (d) => !!d && Object.values(d).some((v) => v !== '' && v != null);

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
    overlay.addEventListener('mousedown', (e) => { overlay._pressOnOverlay = e.target === overlay; });
    overlay.addEventListener('click', (e) => {
      // закрываем только если и нажатие началось на подложке:
      // перетаскивание курсора с кнопки на подложку окно не «сбрасывает»
      if (e.target === overlay && overlay._pressOnOverlay) closeModal();
      overlay._pressOnOverlay = false;
    });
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
    overlay.addEventListener('mousedown', (e) => { overlay._pressOnOverlay = e.target === overlay; });
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay && overlay._pressOnOverlay) closeDrawer();
      overlay._pressOnOverlay = false;
    });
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
        { k: 'phoneHref', l: 'Телефон для ссылки', t: 'text', hint: 'Только цифры, например +79116925075' },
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
    { id: 'offer', title: 'Оферта', subtitle: 'Публичная оферта и соглашение — страница /offer и ссылка в подвале', sections: [
      { type: 'object', key: 'offer', title: 'Текст оферты (страница /offer)', fields: [
        { k: 'text', l: 'Текст оферты — разделы разделяйте пустой строкой, ЗАГОЛОВКИ РАЗДЕЛОВ ПИШИТЕ ЗАГЛАВНЫМИ', t: 'textarea' },
      ]},
      { type: 'object', key: 'footer', title: 'Подвал: копирайт и сноска', fields: [
        { k: 'text', l: 'Строка копирайта (© …)', t: 'text' },
        { k: 'note', l: 'Сноска под копирайтом', t: 'textarea' },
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
    { id: 'work', title: 'Сделки и заявки', special: 'work',
      subtitle: 'Сделки, задачи и входящие заявки — в одном разделе' },
    { id: 'repair', title: 'Ремонт', special: 'repair', subtitle: 'Сервисные заявки: оборудование, статусы, запчасти, акты' },
    { id: 'field', title: 'Выезды', special: 'field', subtitle: 'Выездные работы: адрес, статус, гео-отметки, мобильный PWA' },
    { id: 'chat', title: 'Чат', special: 'chat', subtitle: 'Внутренние сообщения сотрудников' },
    { id: 'support', title: 'Поддержка', special: 'support', perm: 'support.view', subtitle: 'Чат техподдержки на сайте: темы, переписка, автоответчик' },
    { group: 'Монтаж' },
    { id: 'install', title: 'Проекты', special: 'install', subtitle: 'Монтажные объекты: видеонаблюдение и электромонтаж, сметы и прибыль' },
    { id: 'catalog', title: 'Справочник смет', special: 'catalog', subtitle: 'Типовые работы и материалы для быстрой сборки смет' },
    { group: 'Финансы' },
    { id: 'finance', title: 'Бухгалтерия', special: 'finance', subtitle: 'Приход и расход: категории, периоды, связи со сделками и проектами' },
    { group: 'Сайт', adminOnly: true, siteSection: true },
    ...CONTENT_TABS.map((t) => ({ ...t, adminOnly: true, siteSection: true })),
    { group: 'Система' },
    { id: 'users', title: 'Сотрудники', special: 'users', adminOnly: true },
    { id: 'mail', title: 'Почта', special: 'mail', perm: 'mail.view', subtitle: 'Исходящие письма: support, service, no-reply' },
    { id: 'audit', title: 'Журнал', special: 'audit', adminOnly: true },
    { id: 'access', title: 'Доступ', special: 'access' },
    { id: 'crmsettings', title: 'Настройки CRM', adminOnly: true, special: 'crmsettings',
      subtitle: 'Интеграции (MAX, Telegram, ВК) и выгрузки отчётов' },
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

      // черновик: восстановить ввод после случайной перезагрузки страницы
      const CDRAFT = 'jetlab_draft_client';
      const draftFields = [name, phone, email, tags, source, typeSel];
      if (!prefill) {
        const dr = draftLoad(CDRAFT);
        if (dr && draftHas(dr)) {
          if (dr.name) name.value = dr.name;
          if (dr.phone) phone.value = dr.phone;
          if (dr.email) email.value = dr.email;
          if (dr.tags) tags.value = dr.tags;
          if (dr.source) source.value = dr.source;
          if (dr.type) typeSel.value = dr.type;
          toast('Восстановлен черновик незавершённого клиента');
        }
      }
      const saveDraft = debounce(() => draftSave(CDRAFT, {
        name: name.value, phone: phone.value, email: email.value,
        tags: tags.value, source: source.value, type: typeSel.value,
      }), 300);
      draftFields.forEach((el) => {
        el.addEventListener('input', saveDraft);
        el.addEventListener('change', saveDraft);
      });

      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'Создать';
      btn.addEventListener('click', () => withBusy(btn, 'Создание…', async () => {
        try {
          const created = await api('/api/crm/clients', { method: 'POST', body: {
            name: name.value, phone: phone.value, email: email.value,
            type: typeSel.value, tags: tags.value, source: source.value,
          }});
          draftClear(CDRAFT);
          toast('Клиент создан');
          close();
          if (onSaved) onSaved(created);
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      }));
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

      // реклассификация: заявка ↔ сервисный заказ (Ремонт) — по необходимости
      if (r.repair_order_id) {
        const back = document.createElement('button');
        back.className = 'btn btn--ghost btn--sm';
        back.textContent = '🔧 ' + (r.repair_number || 'в ремонте');
        back.title = 'Вернуть заявку из ремонта в заявки';
        back.addEventListener('click', async () => {
          if (!confirm('Вернуть заявку из ремонта в заявки?')) return;
          try {
            await api('/api/admin/requests/' + r.id + '/from-repair', { method: 'POST' });
            r.repair_order_id = null;
            r.repair_number = null;
            drawRequests(body, rows);
            toast('Заявка вернулась в раздел «Заявки»');
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        tools.appendChild(back);
      } else {
        const toRep = document.createElement('button');
        toRep.className = 'btn btn--ghost btn--sm';
        toRep.textContent = '🔧 В ремонт';
        toRep.title = 'Реклассифицировать заявку в сервисный заказ (раздел «Ремонт»)';
        toRep.addEventListener('click', async () => {
          if (!confirm('Отправить заявку в ремонт? Будет создан сервисный заказ.')) return;
          try {
            const res = await api('/api/admin/requests/' + r.id + '/to-repair', { method: 'POST' });
            r.repair_order_id = res.order_id;
            r.repair_number = res.number;
            drawRequests(body, rows);
            toast('Заявка в ремонте: ' + res.number);
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        tools.appendChild(toRep);
      }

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

  function updateChatBadge() {
    const badge = $('#badgeChat');
    if (!badge) return;
    badge.textContent = state.chatUnread;
    badge.hidden = !state.chatUnread;
  }

  function updateSupportBadge() {
    const badge = $('#badgeSupport');
    if (!badge) return;
    badge.textContent = state.supportUnread;
    badge.hidden = !state.supportUnread;
  }

  /** Уведомление в CRM: непрочитанные сообщения посетителей в чате поддержки. */
  async function pollSupportUnread() {
    if (!userHasPerm('support.view')) return;
    try {
      const res = await api('/api/support/threads?status=open');
      const n = (res.threads || []).reduce((a, t) => a + (Number(t.visitor_unread) || 0), 0);
      const grew = n > state.supportUnread;
      state.supportUnread = n;
      updateSupportBadge();
      if (grew && n > 0) {
        toast('Поддержка: новые сообщения от посетителей — ' + n);
        try { if (chatNotifyOn()) chatBeep(); } catch { /* ignore */ }
      }
    } catch { /* нет прав/сеть — бейдж просто не обновляется */ }
  }

  /* ======================================================================
     СИСТЕМА: СОТРУДНИКИ, ЖУРНАЛ, ДОСТУП
     ====================================================================== */
  /** Карточка SMTP-настроек: письма для восстановления пароля. */
  function buildSmtpCard() {
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = '<div class="card__title">Восстановление пароля по почте (SMTP)</div>'
      + '<p class="empty-note">Загрузка…</p>';
    return card;
  }

  async function renderSmtpCard(card) {
    let st;
    try { st = await api('/api/admin/settings/smtp'); }
    catch (e) {
      card.innerHTML = '<div class="card__title">Восстановление пароля по почте (SMTP)</div>'
        + `<p class="empty-note">${e.message === 'unauthorized' ? 'Требуется вход.' : 'Ошибка загрузки настроек.'}</p>`;
      return;
    }
    card.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'card__title';
    title.textContent = 'Восстановление пароля по почте (SMTP)';
    card.appendChild(title);
    const status = document.createElement('p');
    status.className = 'empty-note';
    status.textContent = st.configured
      ? `✓ Настроено: ${st.host}:${st.port} → ${st.from}`
      : '✗ SMTP не настроен: «Забыли пароль?» отправит сотрудника к администратору, а письмо-сброс заменится копированием ссылки.';
    card.appendChild(status);

    const grid = document.createElement('div');
    grid.className = 'grid-3';
    const mk = (label, type, value) => {
      const wrap = document.createElement('label');
      wrap.className = 'field';
      wrap.innerHTML = `<span>${esc(label)}</span>`;
      const inp = document.createElement('input');
      if (type) inp.type = type;
      inp.value = value == null ? '' : String(value);
      wrap.appendChild(inp);
      grid.appendChild(wrap);
      return inp;
    };
    const hHost = mk('SMTP-хост', 'text', st.host);
    const hPort = mk('Порт', 'number', st.port);
    const hFrom = mk('От кого (адрес)', 'text', st.from);
    const hUser = mk('Логин SMTP', 'text', st.user);
    const hPass = mk('Пароль SMTP', 'password', '');
    hPass.placeholder = st.pass_set ? '•••••• (сохранён)' : '';
    const hSec = document.createElement('label');
    hSec.className = 'field field--check';
    hSec.innerHTML = '<span>Защищённое соединение (TLS)</span>';
    const hSecInp = document.createElement('input');
    hSecInp.type = 'checkbox';
    hSecInp.checked = !!st.secure;
    hSec.appendChild(hSecInp);
    grid.appendChild(hSec);
    card.appendChild(grid);

    const row = document.createElement('div');
    row.className = 'btn-row';
    const save = document.createElement('button');
    save.className = 'btn btn--primary';
    save.textContent = 'Сохранить';
    save.addEventListener('click', () => withBusy(save, 'Сохранение…', async () => {
      try {
        await api('/api/admin/settings/smtp', { method: 'PUT', body: {
          host: hHost.value.trim(), port: Number(hPort.value) || 587,
          secure: hSecInp.checked, user: hUser.value.trim(),
          pass: hPass.value, from: hFrom.value.trim(),
        }});
        toast('Настройки почты сохранены');
        renderSmtpCard(card);
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    }));
    row.appendChild(save);

    const toInp = document.createElement('input');
    toInp.type = 'email';
    toInp.placeholder = 'Тест: кому отправить';
    const test = document.createElement('button');
    test.className = 'btn btn--ghost';
    test.textContent = 'Тестовое письмо';
    test.addEventListener('click', () => withBusy(test, 'Отправка…', async () => {
      try {
        await api('/api/admin/settings/smtp/test', { method: 'POST', body: { to: toInp.value.trim() } });
        toast('Тестовое письмо отправлено');
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    }));
    row.append(toInp, test);
    card.appendChild(row);
  }

  async function renderUsersTab(body) {
    body.innerHTML = '';
    // SMTP-настройки (восстановление пароля по почте)
    const smtpCard = buildSmtpCard();
    body.appendChild(smtpCard);
    renderSmtpCard(smtpCard).catch(() => {});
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
    const uEmail = mk('Почта');
    uEmail.type = 'email';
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
          username: uLogin.value, full_name: uName.value, email: uEmail.value,
          password: uPw.value, role: uRole.value,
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
      table.innerHTML = '<thead><tr><th>Логин</th><th>Имя</th><th>Почта</th><th>Роль</th><th>Статус</th><th>Клиентов</th><th>Сделок</th><th>Действия</th></tr></thead>';
      const tbody = document.createElement('tbody');
      users.forEach((u) => {
        const tr = document.createElement('tr');
        tr.innerHTML = '<td class="table__mono"></td><td class="table__main"></td><td class="table__email"></td><td></td><td></td><td></td><td></td><td></td>';
        tr.querySelector('.table__mono').textContent = u.username;
        tr.querySelector('.table__main').textContent = u.full_name || '—';
        tr.querySelector('.table__email').textContent = u.email || '—';
        tr.querySelector('.table__email').title = u.email || 'Почта не привязана';

        const roleSel = document.createElement('select');
        roleSel.innerHTML = '<option value="admin">admin</option><option value="manager">manager</option>';
        roleSel.value = u.role;
        // роли — из справочника на сервере (13 ролей), с фолбэком на два старых
        (async () => {
          try {
            const list = state.roleOptions || (state.roleOptions = (await api('/api/crm/roles')).roles || []);
            roleSel.innerHTML = '';
            list.forEach((r) => {
              const o = document.createElement('option');
              o.value = r.code; o.textContent = r.name;
              roleSel.appendChild(o);
            });
            roleSel.value = u.role;
            if (roleSel.value !== u.role) {
              const o = document.createElement('option');
              o.value = u.role; o.textContent = u.role;
              roleSel.appendChild(o);
              roleSel.value = u.role;
            }
          } catch { /* остаются options admin/manager */ }
        })();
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
        tr.children[7].appendChild(tools);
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
      btn.addEventListener('click', () => withBusy(btn, 'Смена…', async () => {
        try {
          await api('/api/crm/users/' + user.id, { method: 'PATCH', body: { password: inp.value } });
          toast('Пароль изменён');
          close();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      }));
      body.appendChild(btn);

      // письмо со ссылкой восстановления: SMTP или ручной фолбэк (копирование ссылки)
      const mailSec = document.createElement('div');
      mailSec.className = 'reset-mail';
      const mailTitle = document.createElement('div');
      mailTitle.className = 'card__title';
      mailTitle.textContent = 'Восстановление по почте';
      const mailInfo = document.createElement('p');
      mailInfo.className = 'empty-note';
      mailInfo.textContent = user.email
        ? `Привязана почта: ${user.email}`
        : 'Почта не привязана — письмо отправить нельзя (укажите её в профиле сотрудника).';
      const mailBtn = document.createElement('button');
      mailBtn.className = 'btn btn--ghost';
      mailBtn.textContent = 'Отправить письмо со ссылкой';
      mailBtn.disabled = !user.email;
      const linkWrap = document.createElement('label');
      linkWrap.className = 'field';
      linkWrap.hidden = true;
      linkWrap.innerHTML = '<span>Ссылка сброса (действует 24 часа)</span>';
      const linkInp = document.createElement('input');
      linkInp.readOnly = true;
      linkWrap.appendChild(linkInp);
      mailBtn.addEventListener('click', () => withBusy(mailBtn, 'Отправка…', async () => {
        try {
          const r = await api('/api/crm/users/' + user.id + '/send-reset', { method: 'POST' });
          if (r.sent) {
            toast('Письмо отправлено на ' + user.email);
            linkWrap.hidden = true;
            return;
          }
          linkWrap.hidden = false;
          linkInp.value = r.reset_url || '';
          mailInfo.textContent = 'Письмо не отправляется (SMTP не настроен) — скопируйте ссылку и передайте сотруднику.';
          linkInp.focus();
          linkInp.select();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      }));
      mailSec.append(mailTitle, mailInfo, mailBtn, linkWrap);
      body.appendChild(mailSec);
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

    // --- Роли и права: матрица «модуль × действие» ---
    const c3 = document.createElement('div');
    c3.className = 'card roles-card';
    c3.innerHTML = '<div class="card__title">Роли и права</div><p class="empty-note">Загрузка…</p>';
    body.appendChild(c3);
    (async () => {
      try {
        renderRolesEditor(c3, await api('/api/crm/roles'));
      } catch (e) {
        if (e.message !== 'unauthorized') {
          c3.innerHTML += '<p class="empty-note">Не удалось загрузить роли: ' + e.message + '</p>';
        }
      }
    })();
  }

  /* ---------- редактор матрицы прав (вкладка «Доступ») ---------- */
  function renderRolesEditor(card, data) {
    const roles = data.roles || [];
    const matrix = data.matrix || [];
    const actions = [...new Set(matrix.flatMap((m) => m.actions))];
    card.innerHTML = '<div class="card__title">Роли и права</div>' +
      '<p class="roles-hint">Право — «модуль.действие». Звёздочка у роли означает полный доступ. ' +
      'Изменения применяются сразу на сервере и ограничивают API.</p>';
    const roleActions = document.createElement('div');
    roleActions.className = 'row-actions';
    const newRoleBtn = document.createElement('button');
    newRoleBtn.type = 'button';
    newRoleBtn.className = 'btn btn--ghost';
    newRoleBtn.textContent = '＋ Новая роль';
    roleActions.appendChild(newRoleBtn);
    card.appendChild(roleActions);
    const chips = document.createElement('div');
    chips.className = 'roles-chips';
    card.appendChild(chips);
    const wrap = document.createElement('div');
    wrap.className = 'roles-matrix-wrap';
    card.appendChild(wrap);
    const saveRow = document.createElement('div');
    saveRow.className = 'row-actions';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn--primary';
    saveBtn.textContent = 'Сохранить права';
    saveBtn.hidden = true;
    saveRow.appendChild(saveBtn);
    card.appendChild(saveRow);

    let current = roles.find((r) => r.code === 'manager') || roles[0] || null;

    async function reload() {
      try { renderRolesEditor(card, await api('/api/crm/roles')); }
      catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    }

    newRoleBtn.addEventListener('click', () => {
      openModal('Новая роль (конфигурация прав)', (body) => {
        const f = document.createElement('form');
        f.innerHTML =
          '<div class="grid-2">' +
          '<label class="field"><span>Код (латиница, 3–32)</span><input name="code" pattern="[a-z][a-z0-9_]{2,31}" placeholder="my_role" required></label>' +
          '<label class="field"><span>Название</span><input name="name" placeholder="Моя роль" required maxlength="100"></label>' +
          '</div>' +
          '<label class="field" style="margin-top:12px"><span>Описание</span><input name="description" maxlength="300" placeholder="Для чего эта роль"></label>' +
          '<p class="roles-hint" style="margin-top:10px">Права задаются в матрице после создания — пока роль без единого права.</p>' +
          '<div class="row-actions"><button class="btn btn--primary" type="submit">Создать роль</button></div>';
        f.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const fd = new FormData(f);
          try {
            await api('/api/crm/roles', { method: 'POST', body: {
              code: fd.get('code'), name: fd.get('name'), description: fd.get('description'),
            } });
            closeModal();
            toast('Роль создана — отметьте её права в матрице');
            reload();
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        body.appendChild(f);
      });
    });

    function draw() {
      chips.innerHTML = '';
      roles.forEach((r) => {
        const cell = document.createElement('span');
        cell.className = 'roles-chip-cell';
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'roles-chip' + (current && r.code === current.code ? ' is-active' : '');
        b.textContent = r.name;
        b.title = r.description || r.code;
        b.addEventListener('click', () => { current = r; saveBtn.hidden = true; draw(); });
        cell.appendChild(b);
        if (!r.is_system) {
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'roles-chip-del';
          del.textContent = '✕';
          del.title = 'Удалить роль (нельзя, если к ней привязаны сотрудники)';
          del.addEventListener('click', async () => {
            if (!confirm('Удалить роль «' + r.name + '»?')) return;
            try {
              await api('/api/crm/roles/' + r.code, { method: 'DELETE' });
              toast('Роль удалена');
              if (current && current.code === r.code) current = null;
              reload();
            } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
          });
          cell.appendChild(del);
        }
        chips.appendChild(cell);
      });
      wrap.innerHTML = '';
      if (!current) return;
      if ((current.permissions || []).includes('*')) {
        const note = document.createElement('p');
        note.className = 'roles-hint';
        note.textContent = 'Полный доступ (*) — матрица для этой роли не редактируется.';
        wrap.appendChild(note);
        saveBtn.hidden = true;
        return;
      }
      const table = document.createElement('table');
      table.className = 'table roles-matrix';
      const perms = new Set(current.permissions || []);
      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      const th0 = document.createElement('th');
      th0.textContent = 'Модуль';
      hr.appendChild(th0);
      actions.forEach((a) => {
        const th = document.createElement('th');
        th.textContent = a;
        hr.appendChild(th);
      });
      thead.appendChild(hr);
      table.appendChild(thead);
      const tb = document.createElement('tbody');
      matrix.forEach((m) => {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.textContent = m.title;
        tr.appendChild(td);
        m.actions.forEach((a) => {
          const cell = document.createElement('td');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = perms.has(m.module + '.' + a);
          cb.dataset.perm = m.module + '.' + a;
          cb.addEventListener('change', () => { saveBtn.hidden = false; });
          cell.appendChild(cb);
          tr.appendChild(cell);
        });
        tb.appendChild(tr);
      });
      table.appendChild(tb);
      wrap.appendChild(table);
      saveBtn.hidden = true;
    }

    saveBtn.addEventListener('click', async () => {
      const perms = [...wrap.querySelectorAll('input[data-perm]:checked')].map((c) => c.dataset.perm);
      try {
        const r = await api('/api/crm/roles/' + current.code, { method: 'PATCH', body: { permissions: perms } });
        current.permissions = r.permissions || perms;
        state.roleOptions = null; // список ролей в других экранах не менялся, но на всякий случай
        toast('Права роли «' + current.name + '» сохранены');
        saveBtn.hidden = true;
        draw();
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });

    draw();
  }

  /* ------------------------- СЕРВИСНЫЙ ЦЕНТР (РЕМОНТ) ------------------------- */

  let repairStatusesCache = [];
  let repairEngineersCache = [];
  let repairRights = { create: false, update: false, delete: false };

  function repairChip(statusCode) {
    const st = repairStatusesCache.find((x) => x.code === statusCode);
    const el = document.createElement('span');
    el.className = 'pill';
    el.textContent = st ? st.name : statusCode;
    if (st) {
      el.style.borderColor = st.color + '59';
      el.style.color = st.color;
      el.style.background = st.color + '1f';
    }
    return el;
  }

  async function renderRepairTab(body) {
    body.innerHTML = '';
    const filt = state.repairFilter || (state.repairFilter = { status: '', q: '' });

    const bar = document.createElement('div');
    bar.className = 'toolbar';
    const statusSel = document.createElement('select');
    statusSel.innerHTML = '<option value="">Все статусы</option>';
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'toolbar__search';
    search.placeholder = 'Поиск: номер, модель, серийник, клиент…';
    search.value = filt.q;
    const newBtn = document.createElement('button');
    newBtn.className = 'btn btn--primary';
    newBtn.textContent = '+ Новый ремонт';
    newBtn.hidden = true;
    const stBtn = document.createElement('button');
    stBtn.className = 'btn btn--ghost';
    stBtn.textContent = '⚙ Статусы';
    stBtn.hidden = true;
    bar.append(statusSel, search, newBtn, stBtn);
    body.appendChild(bar);

    const cards = document.createElement('div');
    cards.className = 'stat-cards';
    const listCard = document.createElement('div');
    listCard.className = 'card';
    body.append(cards, listCard);

    statusSel.addEventListener('change', () => { filt.status = statusSel.value; draw(); });
    search.addEventListener('input', debounce(() => { filt.q = search.value.trim(); draw(); }, 300));
    newBtn.addEventListener('click', () => openRepairModal(null, () => draw()));
    stBtn.addEventListener('click', () => openRepairStatusesModal(() => draw()));

    async function draw() {
      const qs = new URLSearchParams();
      if (filt.status) qs.set('status', filt.status);
      if (filt.q) qs.set('q', filt.q);
      let data;
      try { data = await api('/api/repair/orders' + (qs.toString() ? '?' + qs : '')); }
      catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); return; }

      repairStatusesCache = data.statuses || [];
      repairEngineersCache = data.engineers || [];
      repairRights = data.rights || repairRights;
      newBtn.hidden = !repairRights.create;
      stBtn.hidden = !repairRights.update;

      // фильтр статусов (пересобираем, сохраняя выбор)
      const keep = statusSel.value;
      statusSel.innerHTML = '<option value="">Все статусы</option>'
        + repairStatusesCache.map((x) => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join('');
      statusSel.value = keep;

      const orders = data.orders || [];
      const isClosed = (o) => ['closed', 'cancelled', 'issued'].includes(o.status);
      const active = orders.filter((o) => !isClosed(o));
      const today = new Date().toISOString().slice(0, 10);
      const overdue = active.filter((o) => o.due_date && o.due_date < today);
      const inWork = active.filter((o) => ['wait_diag', 'diagnosis', 'wait_approval', 'wait_parts', 'repair', 'testing'].includes(o.status));
      const ready = orders.filter((o) => o.status === 'ready');

      cards.innerHTML = '';
      cards.append(
        statCard('Активных', String(active.length), 'заказов в работе', 'var(--blue)'),
        statCard('В ремонте', String(inWork.length), 'диагностика и работы', 'var(--gold)'),
        statCard('Готовы к выдаче', String(ready.length), 'ждут клиента', 'var(--ok)'),
        statCard('Просроченные', String(overdue.length), 'срок вышел', overdue.length ? 'var(--red)' : 'var(--white)'),
      );

      listCard.innerHTML = '<div class="card__title">Сервисные заявки</div>';
      if (!orders.length) {
        listCard.appendChild(noteEl(filt.q || filt.status
          ? 'Ничего не найдено — измените фильтр.'
          : 'Заказов на ремонт нет. Нажмите «+ Новый ремонт», чтобы зарегистрировать поступившее оборудование.'));
        return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'table';
      tbl.innerHTML = '<thead><tr><th>№</th><th>Клиент</th><th>Оборудование</th><th>Статус</th><th>Инженер</th><th>Стоимость</th><th>Срок</th><th></th></tr></thead><tbody></tbody>';
      const tb = tbl.querySelector('tbody');
      orders.forEach((o) => {
        const tr = document.createElement('tr');
        tr.style.cursor = 'pointer';
        tr.title = 'Открыть заказ';
        tr.addEventListener('click', () => openRepairModal(o.id, () => draw()));

        const numTd = document.createElement('td');
        numTd.className = 'table__mono';
        numTd.textContent = o.number;
        if (o.source_request_id) {
          const src = document.createElement('div');
          src.className = 'table__muted';
          src.textContent = 'из заявки';
          numTd.appendChild(src);
        }
        tr.appendChild(numTd);

        const cliTd = document.createElement('td');
        cliTd.className = 'table__muted';
        cliTd.textContent = o.client_name || '—';
        tr.appendChild(cliTd);

        const unitTd = document.createElement('td');
        const unitMain = document.createElement('div');
        unitMain.className = 'table__main';
        unitMain.textContent = [o.manufacturer, o.model].filter(Boolean).join(' ')
          || o.unit_type || '—';
        unitTd.appendChild(unitMain);
        if (o.serial) {
          const sn = document.createElement('div');
          sn.className = 'table__muted';
          sn.textContent = 'SN: ' + o.serial;
          unitTd.appendChild(sn);
        }
        tr.appendChild(unitTd);

        const stTd = document.createElement('td');
        stTd.appendChild(repairChip(o.status));
        tr.appendChild(stTd);

        const engTd = document.createElement('td');
        engTd.className = 'table__muted';
        engTd.textContent = o.engineer_name || '—';
        tr.appendChild(engTd);

        const priceTd = document.createElement('td');
        priceTd.textContent = o.price ? fmtMoney(o.price) : '—';
        if (o.price_approved && o.price) {
          priceTd.title = 'Согласовано с клиентом';
          priceTd.style.color = 'var(--ok)';
        }
        tr.appendChild(priceTd);

        const dueTd = document.createElement('td');
        dueTd.textContent = o.due_date || '—';
        if (!isClosed(o) && o.due_date && o.due_date < today) dueTd.style.color = 'var(--red)';
        tr.appendChild(dueTd);

        const actTd = document.createElement('td');
        if (o.source_request_id) {
          const back = document.createElement('button');
          back.className = 'btn btn--ghost btn--sm';
          back.textContent = 'В заявки';
          back.title = 'Реклассифицировать обратно в заявку';
          back.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!confirm('Вернуть заказ в заявку? Заказ будет отвязан (при отсутствии работ — удалён).')) return;
            try {
              await api('/api/admin/requests/' + o.source_request_id + '/from-repair', { method: 'POST' });
              toast('Возвращено в заявки');
              draw();
            } catch (err) { if (err.message !== 'unauthorized') toast(err.message, true); }
          });
          actTd.appendChild(back);
        }
        tr.appendChild(actTd);

        tb.appendChild(tr);
      });
      wrap.appendChild(tbl);
      listCard.appendChild(wrap);
    }

    await draw();
  }

  /* ---------- настройки CRM (администратор): интеграции и выгрузки ---------- */
  async function renderCrmSettingsTab(body) {
    body.innerHTML = '';

    const intCard = document.createElement('div');
    intCard.className = 'card';
    intCard.innerHTML =
      '<div class="card__title">Интеграции</div>' +
      '<p class="empty-note">Блок синхронизации подготовлен: MAX, Telegram и ВКонтакте. ' +
      'Токены сохраняются в настройках; подключение синхронизации включается после проверки учётных данных.</p>';

    const expCard = document.createElement('div');
    expCard.className = 'card';
    expCard.style.marginTop = '14px';
    expCard.innerHTML = '<div class="card__title">Выгрузки отчётов</div>' +
      '<p class="empty-note">CSV с разделителем «;» и BOM — открывается в Excel/Таблицах. Доступно администратору.</p>';
    const expRow = document.createElement('div');
    expRow.className = 'export-row';
    expCard.appendChild(expRow);

    body.append(intCard, expCard);

    let data = { integrations: {} };
    try { data = await api('/api/admin/settings/crm'); }
    catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }

    const INTEG = [
      { key: 'max', name: 'MAX', desc: 'Мессенджер MAX: заявки и уведомления' },
      { key: 'telegram', name: 'Telegram', desc: 'Telegram: уведомления и бот поддержки' },
      { key: 'vk', name: 'ВКонтакте', desc: 'VK: сообщества и сообщения' },
    ];

    INTEG.forEach((it) => {
      const cfg = (data.integrations || {})[it.key] || {};
      const row = document.createElement('div');
      row.className = 'integration';
      row.innerHTML =
        '<div class="integration__head"><b>' + esc(it.name) + '</b>' +
        '<span class="integration__status' + (cfg.enabled ? ' is-on' : '') + '">' +
        (cfg.enabled ? 'Включено' : 'Заготовка') + '</span></div>' +
        '<p class="integration__desc">' + esc(it.desc) + ' — синхронизация: подготовлена, подключение позже.</p>' +
        '<label>Токен<input type="password" data-f="token" value="' + esc(cfg.token || '') +
        '" placeholder="Токен интеграции" autocomplete="off"></label>' +
        '<label>Ссылка / ID чата<input type="text" data-f="endpoint" value="' + esc(cfg.endpoint || '') +
        '" placeholder="https://… или id канала"></label>' +
        '<label class="integration__on"><input type="checkbox" data-f="enabled"' +
        (cfg.enabled ? ' checked' : '') + '> Включить интеграцию</label>' +
        '<div><button type="button" class="btn btn--ghost btn--sm" data-save>Сохранить</button></div>';

      row.querySelector('[data-save]').addEventListener('click', async () => {
        const payload = { integrations: Object.assign({}, data.integrations || {}) };
        payload.integrations[it.key] = {
          enabled: row.querySelector('[data-f="enabled"]').checked,
          token: row.querySelector('[data-f="token"]').value,
          endpoint: row.querySelector('[data-f="endpoint"]').value,
        };
        try {
          const res = await api('/api/admin/settings/crm', { method: 'PUT', body: payload });
          data.integrations = res.integrations;
          const pill = row.querySelector('.integration__status');
          pill.textContent = payload.integrations[it.key].enabled ? 'Включено' : 'Заготовка';
          pill.classList.toggle('is-on', payload.integrations[it.key].enabled);
          toast('Интеграция «' + it.name + '» сохранена');
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      intCard.appendChild(row);
    });

    const ENTITIES = [
      ['requests', 'Заявки'], ['deals', 'Сделки'], ['clients', 'Клиенты'],
      ['repair', 'Ремонт'], ['finance', 'Финансы'],
    ];
    ENTITIES.forEach(([key, title]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn--ghost btn--sm';
      b.textContent = '⬇ ' + title;
      b.addEventListener('click', () => exportCsv(key, title));
      expRow.appendChild(b);
    });
  }

  /** Скачивание выгрузки: CSV-файл с авторизацией сессии админки. */
  async function exportCsv(entity, title) {
    try {
      const res = await fetch('/api/admin/export/' + entity, {
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || 'Ошибка выгрузки');
      }
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = entity + '-' + new Date().toISOString().slice(0, 10) + '.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Выгрузка «' + title + '» скачана');
    } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
  }

  /* ---------- карточка заказа на ремонт ---------- */
  async function openRepairModal(id, afterSave) {
    openModal(id ? 'Заказ на ремонт' : 'Новый ремонт', async (m, close) => {
      m.innerHTML = '<p class="empty-note">Загрузка…</p>';
      let order = null;
      if (id) {
        try { order = await api('/api/repair/orders/' + id); }
        catch (e) { m.innerHTML = `<p class="empty-note">${esc(e.message)}</p>`; return; }
      }
      m.innerHTML = '';

      // --- заголовок: номер + статус-чип ---
      const head = document.createElement('div');
      head.className = 'row-actions';
      head.style.marginBottom = '12px';
      if (order) {
        const num = document.createElement('strong');
        num.textContent = order.number;
        head.appendChild(num);
        head.appendChild(repairChip(order.status));
        const cli = document.createElement('span');
        cli.className = 'empty-note';
        cli.textContent = `${order.client_name}${order.client_phone ? ' · ' + order.client_phone : ''}`;
        head.appendChild(cli);
      }
      m.appendChild(head);

      const grid = document.createElement('div');
      grid.className = 'grid-2';
      m.appendChild(grid);
      const mkField = (label, node) => {
        const wrap = document.createElement('label');
        wrap.className = 'field';
        wrap.innerHTML = `<span>${esc(label)}</span>`;
        wrap.appendChild(node);
        grid.appendChild(wrap);
        return node;
      };

      // --- клиент / оборудование ---
      const clientSel = document.createElement('select');
      if (order) {
        clientSel.innerHTML = `<option value="${order.client_id}">${esc(order.client_name)}</option>`;
        clientSel.disabled = true;
      } else {
        await loadClientsForSelect(clientSel, 'Выберите клиента…');
      }
      mkField('Клиент *', clientSel);

      const unitType = document.createElement('input');
      unitType.value = order ? order.unit_type : '';
      unitType.placeholder = 'Принтер, МФУ, ПК, ноутбук…';
      mkField('Тип устройства', unitType);

      const manufacturer = document.createElement('input');
      manufacturer.value = order ? order.manufacturer : '';
      manufacturer.placeholder = 'HP, Canon, Samsung…';
      mkField('Производитель', manufacturer);

      const model = document.createElement('input');
      model.value = order ? order.model : '';
      mkField('Модель', model);

      const serial = document.createElement('input');
      serial.value = order ? order.serial : '';
      mkField('Серийный номер', serial);

      const engSel = document.createElement('select');
      engSel.innerHTML = '<option value="">Не назначен</option>';
      if (!repairEngineersCache.length) {
        try { repairEngineersCache = (await api('/api/repair/orders')).engineers || []; } catch { /* ignore */ }
      }
      repairEngineersCache.forEach((u) => {
        const o = document.createElement('option');
        o.value = u.id;
        o.textContent = u.full_name || u.username;
        engSel.appendChild(o);
      });
      if (order && order.engineer_id) engSel.value = String(order.engineer_id);
      mkField('Инженер', engSel);

      const due = document.createElement('input');
      due.type = 'date';
      due.value = order && order.due_date ? order.due_date : '';
      mkField('Срок готовности', due);

      const warranty = document.createElement('input');
      warranty.type = 'date';
      warranty.value = order && order.warranty_until ? order.warranty_until : '';
      mkField('Гарантия до', warranty);

      const price = document.createElement('input');
      price.type = 'number'; price.min = 0;
      price.value = order ? order.price : 0;
      mkField('Стоимость, ₽', price);

      const approved = document.createElement('input');
      approved.type = 'checkbox';
      approved.checked = !!(order && order.price_approved);
      const apWrap = document.createElement('label');
      apWrap.className = 'field';
      apWrap.innerHTML = '<span>Согласовано с клиентом</span>';
      apWrap.appendChild(approved);
      grid.appendChild(apWrap);

      // статус — только у существующего заказа
      let statusSel = null;
      if (order) {
        statusSel = document.createElement('select');
        repairStatusesCache.forEach((x) => {
          const o = document.createElement('option');
          o.value = x.code; o.textContent = x.name;
          statusSel.appendChild(o);
        });
        statusSel.value = order.status;
        mkField('Статус', statusSel);
      }

      const complaint = document.createElement('textarea');
      complaint.rows = 2;
      complaint.value = order ? order.complaint : '';
      complaint.placeholder = 'Неисправность со слов клиента…';
      const cWrap = document.createElement('label');
      cWrap.className = 'field';
      cWrap.innerHTML = '<span>Жалоба клиента</span>';
      cWrap.appendChild(complaint);
      m.appendChild(cWrap);

      const diagnosis = document.createElement('textarea');
      diagnosis.rows = 3;
      diagnosis.value = order ? order.diagnosis : '';
      diagnosis.placeholder = 'Первичная диагностика, ход ремонта…';
      const dWrap = document.createElement('label');
      dWrap.className = 'field';
      dWrap.innerHTML = '<span>Диагностика / работы</span>';
      dWrap.appendChild(diagnosis);
      m.appendChild(dWrap);

      // --- кнопки ---
      const actions = document.createElement('div');
      actions.className = 'row-actions';
      actions.style.marginTop = '14px';
      m.appendChild(actions);

      if (!order) {
        // черновик: восстановить ввод после случайной перезагрузки страницы
        const RDRAFT = 'jetlab_draft_repair';
        const draftList = [clientSel, unitType, manufacturer, model, serial, complaint, due];
        const dr = draftLoad(RDRAFT);
        if (dr && draftHas(dr)) {
          if (dr.client_id && clientSel.querySelector('option[value="' + dr.client_id + '"]')) {
            clientSel.value = String(dr.client_id);
          }
          unitType.value = dr.unit_type || '';
          manufacturer.value = dr.manufacturer || '';
          model.value = dr.model || '';
          serial.value = dr.serial || '';
          complaint.value = dr.complaint || '';
          due.value = dr.due_date || '';
          toast('Восстановлен черновик незавершённого ремонта');
        }
        const saveDraft = debounce(() => draftSave(RDRAFT, {
          client_id: clientSel.value, unit_type: unitType.value,
          manufacturer: manufacturer.value, model: model.value,
          serial: serial.value, complaint: complaint.value, due_date: due.value,
        }), 300);
        draftList.forEach((el) => {
          el.addEventListener('input', saveDraft);
          el.addEventListener('change', saveDraft);
        });

        const createBtn = document.createElement('button');
        createBtn.className = 'btn btn--primary';
        createBtn.textContent = 'Зарегистрировать ремонт';
        createBtn.addEventListener('click', () => withBusy(createBtn, 'Создание…', async () => {
          try {
            const r = await api('/api/repair/orders', { method: 'POST', body: {
              client_id: Number(clientSel.value) || null,
              unit_type: unitType.value, manufacturer: manufacturer.value,
              model: model.value, serial: serial.value,
              complaint: complaint.value, due_date: due.value || null,
            } });
            draftClear(RDRAFT);
            close();
            toast('Создан ' + r.number);
            openRepairModal(r.id, afterSave);
            if (afterSave) afterSave();
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        }));
        actions.appendChild(createBtn);
        return;
      }

      // --- существующий заказ: запчасти ---
      const partsCard = document.createElement('div');
      partsCard.className = 'card';
      partsCard.style.marginTop = '14px';
      partsCard.innerHTML = '<div class="card__title">Запчасти</div>';
      m.appendChild(partsCard);
      const rights = order.rights || repairRights;

      async function reloadOrder() {
        try { order = await api('/api/repair/orders/' + id); return true; }
        catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); return false; }
      }

      function drawParts() {
        partsCard.querySelectorAll('.table-wrap, .empty-note, .row-actions').forEach((x) => x.remove());
        if (!order.parts.length) {
          partsCard.appendChild(noteEl('Запчасти не добавлялись.'));
        } else {
          const wrap = document.createElement('div');
          wrap.className = 'table-wrap';
          const tbl = document.createElement('table');
          tbl.className = 'table';
          tbl.innerHTML = '<thead><tr><th>Наименование</th><th>Кол-во</th><th>Цена, ₽</th><th>Сумма, ₽</th><th></th></tr></thead><tbody></tbody>';
          const tb = tbl.querySelector('tbody');
          order.parts.forEach((pt) => {
            const tr = document.createElement('tr');
            const nameTd = document.createElement('td');
            const nameIn = document.createElement('input');
            nameIn.value = pt.name;
            nameTd.appendChild(nameIn);
            const qtyTd = document.createElement('td');
            const qtyIn = document.createElement('input');
            qtyIn.type = 'number'; qtyIn.min = 0; qtyIn.step = 'any'; qtyIn.value = pt.qty;
            qtyTd.appendChild(qtyIn);
            const priceTd = document.createElement('td');
            const priceIn = document.createElement('input');
            priceIn.type = 'number'; priceIn.min = 0; priceIn.value = pt.price;
            priceTd.appendChild(priceIn);
            const sumTd = document.createElement('td');
            sumTd.textContent = fmtMoney(pt.qty * pt.price);
            const actTd = document.createElement('td');
            const saveP = document.createElement('button');
            saveP.className = 'btn btn--sm btn--ghost';
            saveP.textContent = '💾';
            saveP.title = 'Сохранить строку';
            saveP.addEventListener('click', async () => {
              try {
                await api('/api/repair/parts/' + pt.id, { method: 'PATCH', body: { name: nameIn.value, qty: Number(qtyIn.value), price: Number(priceIn.value) } });
                if (await reloadOrder()) { drawParts(); drawTotal(); toast('Запчасть обновлена'); }
              } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
            });
            const delP = document.createElement('button');
            delP.className = 'btn btn--sm btn--ghost';
            delP.textContent = '✕';
            delP.title = 'Удалить позицию';
            delP.addEventListener('click', async () => {
              if (!confirm('Удалить позицию «' + pt.name + '»?')) return;
              try {
                await api('/api/repair/parts/' + pt.id, { method: 'DELETE' });
                if (await reloadOrder()) { drawParts(); drawTotal(); toast('Позиция удалена'); }
              } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
            });
            actTd.append(saveP, delP);
            tr.append(nameTd, qtyTd, priceTd, sumTd, actTd);
            tb.appendChild(tr);
          });
          wrap.appendChild(tbl);
          partsCard.appendChild(wrap);
        }
        // добавление
        const add = document.createElement('div');
        add.className = 'row-actions';
        const aName = document.createElement('input');
        aName.placeholder = 'Наименование';
        const aQty = document.createElement('input');
        aQty.type = 'number'; aQty.min = 0; aQty.step = 'any'; aQty.value = 1; aQty.style.width = '80px';
        const aPrice = document.createElement('input');
        aPrice.type = 'number'; aPrice.min = 0; aPrice.value = 0; aPrice.style.width = '110px';
        const aBtn = document.createElement('button');
        aBtn.className = 'btn btn--sm btn--primary';
        aBtn.textContent = '+ Запчасть';
        aBtn.addEventListener('click', async () => {
          try {
            await api('/api/repair/orders/' + id + '/parts', { method: 'POST', body: { name: aName.value, qty: Number(aQty.value), price: Number(aPrice.value) } });
            if (await reloadOrder()) { drawParts(); drawTotal(); toast('Запчасть добавлена'); }
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        add.append(aName, aQty, aPrice, aBtn);
        if (rights.update) partsCard.appendChild(add);
      }

      let totalEl = null;
      function drawTotal() {
        if (totalEl) totalEl.remove();
        totalEl = document.createElement('div');
        totalEl.className = 'row-actions';
        totalEl.style.marginTop = '8px';
        const t = document.createElement('strong');
        t.textContent = 'Запчасти: ' + fmtMoney(order.parts_total || 0);
        totalEl.appendChild(t);
        partsCard.appendChild(totalEl);
      }

      // --- ход работ (таймлайн) ---
      const evCard = document.createElement('div');
      evCard.className = 'card';
      evCard.style.marginTop = '14px';
      evCard.innerHTML = '<div class="card__title">Ход работ</div>';
      m.appendChild(evCard);

      function drawEvents() {
        evCard.querySelectorAll('.repair-events, .row-actions').forEach((x) => x.remove());
        const list = document.createElement('div');
        list.className = 'repair-events';
        order.events.forEach((ev) => {
          const row = document.createElement('div');
          row.className = 'repair-event';
          const meta = document.createElement('div');
          meta.className = 'repair-event__meta';
          let label;
          if (ev.kind === 'status') {
            label = 'Статус: ' + (ev.from_status_name || ev.from_status || '—') + ' → ' + (ev.to_status_name || ev.to_status || '—');
          } else if (ev.kind === 'create') {
            label = 'Заказ зарегистрирован';
          } else {
            label = (ev.kind === 'work' ? 'Работы: ' : 'Заметка: ') + (ev.user_name || '');
          }
          meta.textContent = label + (ev.kind !== 'status' && ev.kind !== 'create' && ev.user_name ? '' : '')
            + ' · ' + String(ev.created_at || '').slice(0, 16).replace('T', ' ');
          row.appendChild(meta);
          if (ev.text) {
            const txt = document.createElement('div');
            txt.textContent = ev.text;
            row.appendChild(txt);
          }
          list.appendChild(row);
        });
        if (!order.events.length) list.appendChild(noteEl('Событий пока нет.'));
        evCard.appendChild(list);

        if (rights.update) {
          const add = document.createElement('div');
          add.className = 'row-actions';
          const kindSel = document.createElement('select');
          kindSel.innerHTML = '<option value="note">Заметка</option><option value="work">Выполненные работы</option>';
          const evText = document.createElement('input');
          evText.placeholder = 'Что сделано / что планируется…';
          evText.style.flex = '1';
          const evBtn = document.createElement('button');
          evBtn.className = 'btn btn--sm btn--primary';
          evBtn.textContent = 'Добавить';
          evBtn.addEventListener('click', async () => {
            try {
              await api('/api/repair/orders/' + id + '/events', { method: 'POST', body: { kind: kindSel.value, text: evText.value } });
              if (await reloadOrder()) { drawEvents(); toast('Запись добавлена'); }
            } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
          });
          add.append(kindSel, evText, evBtn);
          evCard.appendChild(add);
        }
      }

      // --- кнопки действий ---
      const saveBtn = document.createElement('button');
      saveBtn.className = 'btn btn--primary';
      saveBtn.textContent = 'Сохранить';
      saveBtn.addEventListener('click', () => withBusy(saveBtn, 'Сохранение…', async () => {
        const body = {
          unit_type: unitType.value, manufacturer: manufacturer.value,
          model: model.value, serial: serial.value,
          complaint: complaint.value, diagnosis: diagnosis.value,
          due_date: due.value || null, warranty_until: warranty.value || null,
          price: Number(price.value) || 0, price_approved: approved.checked,
          engineer_id: engSel.value ? Number(engSel.value) : null,
        };
        if (statusSel) body.status = statusSel.value;
        try {
          order = await api('/api/repair/orders/' + id, { method: 'PATCH', body });
          toast('Заказ сохранён');
          drawParts(); drawTotal(); drawEvents();
          if (afterSave) afterSave();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      }));

      const actBtn = document.createElement('button');
      actBtn.className = 'btn btn--ghost';
      actBtn.textContent = 'Акт работ';
      actBtn.title = 'Акт выполненных работ (печать)';
      actBtn.addEventListener('click', () => openRepairDoc('act', order));
      const billBtn = document.createElement('button');
      billBtn.className = 'btn btn--ghost';
      billBtn.textContent = 'Счёт';
      billBtn.title = 'Счёт для юрлиц';
      billBtn.addEventListener('click', () => openRepairDoc('bill', order));
      const receiptBtn = document.createElement('button');
      receiptBtn.className = 'btn btn--ghost';
      receiptBtn.textContent = 'Чек';
      receiptBtn.title = 'Товарный чек';
      receiptBtn.addEventListener('click', () => openRepairDoc('receipt', order));

      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn--danger';
      delBtn.textContent = 'Удалить';
      delBtn.hidden = !rights.delete;
      delBtn.addEventListener('click', async () => {
        if (!confirm('Удалить заказ ' + order.number + ' вместе с запчастями и историей?')) return;
        try {
          await api('/api/repair/orders/' + id, { method: 'DELETE' });
          close();
          toast('Заказ удалён');
          if (afterSave) afterSave();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });

      actions.append(saveBtn, actBtn, billBtn, receiptBtn, delBtn);
      if (!rights.update) { saveBtn.disabled = true; saveBtn.title = 'Нет прав на редактирование'; }

      drawParts(); drawTotal(); drawEvents();
    });
  }

  /* ---------- настройка статусов ---------- */
  function openRepairStatusesModal(afterSave) {
    openModal('Статусы ремонта', async (m, close) => {
      m.innerHTML = '<p class="empty-note">Загрузка…</p>';
      let statuses = [];
      try { statuses = await api('/api/repair/statuses'); }
      catch (e) { m.innerHTML = `<p class="empty-note">${esc(e.message)}</p>`; return; }
      m.innerHTML = '<p class="empty-note">Статусы применяются к заказам: порядок, название и цвет. Код нельзя менять — он связан с уже созданными заказами.</p>';

      const list = document.createElement('div');
      m.appendChild(list);

      function drawList() {
        list.innerHTML = '';
        statuses.forEach((st) => {
          const row = document.createElement('div');
          row.className = 'row-actions';
          row.style.marginBottom = '8px';
          const color = document.createElement('input');
          color.type = 'color';
          color.value = st.color;
          color.style.width = '42px';
          color.style.padding = '0';
          color.addEventListener('change', async () => {
            try {
              await api('/api/repair/statuses/' + st.id, { method: 'PATCH', body: { color: color.value } });
              toast('Цвет обновлён');
              if (afterSave) afterSave();
            } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
          });
          const name = document.createElement('input');
          name.value = st.name;
          name.style.flex = '1';
          name.addEventListener('change', async () => {
            try {
              await api('/api/repair/statuses/' + st.id, { method: 'PATCH', body: { name: name.value } });
              toast('Название обновлено');
              if (afterSave) afterSave();
            } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
          });
          const sort = document.createElement('input');
          sort.type = 'number'; sort.min = 0; sort.value = st.sort_order;
          sort.style.width = '70px';
          sort.title = 'Порядок';
          sort.addEventListener('change', async () => {
            try {
              await api('/api/repair/statuses/' + st.id, { method: 'PATCH', body: { sort_order: Number(sort.value) } });
              if (afterSave) afterSave();
            } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
          });
          const code = document.createElement('span');
          code.className = 'empty-note';
          code.textContent = st.code;
          const del = document.createElement('button');
          del.className = 'btn btn--sm btn--ghost';
          del.textContent = '✕';
          del.title = 'Удалить статус';
          del.addEventListener('click', async () => {
            if (!confirm('Удалить статус «' + st.name + '»?')) return;
            try {
              await api('/api/repair/statuses/' + st.id, { method: 'DELETE' });
              statuses = statuses.filter((x) => x.id !== st.id);
              drawList();
              toast('Статус удалён');
              if (afterSave) afterSave();
            } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
          });
          row.append(color, name, sort, code, del);
          list.appendChild(row);
        });
      }
      drawList();

      // добавление нового статуса
      const add = document.createElement('div');
      add.className = 'row-actions';
      add.style.marginTop = '12px';
      const nCode = document.createElement('input');
      nCode.placeholder = 'код (latin, a-z)';
      nCode.style.width = '140px';
      const nName = document.createElement('input');
      nName.placeholder = 'Название';
      nName.style.flex = '1';
      const nColor = document.createElement('input');
      nColor.type = 'color';
      nColor.value = '#0ea5e9';
      nColor.style.width = '42px'; nColor.style.padding = '0';
      const nBtn = document.createElement('button');
      nBtn.className = 'btn btn--sm btn--primary';
      nBtn.textContent = '+ Добавить';
      nBtn.addEventListener('click', async () => {
        try {
          const st = await api('/api/repair/statuses', { method: 'POST', body: { code: nCode.value, name: nName.value, color: nColor.value } });
          statuses.push(st);
          drawList();
          nCode.value = ''; nName.value = '';
          toast('Статус добавлен');
          if (afterSave) afterSave();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      add.append(nCode, nName, nColor, nBtn);
      m.appendChild(add);
    });
  }

  /* ---------- акт выполненных работ (печать) ---------- */
  /** Реквизиты организации для счетов/чеков (из настроек контента). */
  function orgInfo() {
    const st = (typeof content !== 'undefined' && content && content.settings) || {};
    return {
      name: st.siteName || 'JetLab',
      address: st.address || '',
      phone: st.phone || '',
    };
  }

  function docCss() {
    return `
      body{font-family:Arial,sans-serif;color:#111;margin:32px;font-size:14px}
      h1{font-size:20px;margin:0 0 4px} .muted{color:#555}
      table{width:100%;border-collapse:collapse;margin:14px 0}
      th,td{border:1px solid #999;padding:6px 8px;text-align:left}
      th{background:#f2f2f2} .r{text-align:right}
      .sign{display:flex;justify-content:space-between;margin-top:40px}
      .line{border-bottom:1px solid #333;width:200px;display:inline-block}
      .doc-head{display:flex;justify-content:space-between;margin-bottom:10px}
      @media print{button{display:none}}`;
  }

  function docHead(order) {
    const org = orgInfo();
    return `<div class="doc-head">
      <div><strong>${esc(org.name)}</strong><div class="muted">${esc(org.address)}${org.phone ? ' · ' + esc(org.phone) : ''}</div></div>
      <div class="muted">${esc(new Date().toISOString().slice(0, 10))}</div>
    </div>`;
  }

  function partsTableHtml(order, title) {
    const rows = (order.parts || []).map((p) =>
      `<tr><td>${esc(p.name)}</td><td class="r">${esc(String(p.qty))}</td><td class="r">${esc(fmtMoney(p.price))}</td><td class="r">${esc(fmtMoney(p.qty * p.price))}</td></tr>`).join('');
    if (!rows) return '';
    return `<table><thead><tr><th>${esc(title)}</th><th class="r">Кол-во</th><th class="r">Цена</th><th class="r">Сумма</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function buildRepairActHtml(order) {
    const statusName = (repairStatusesCache.find((x) => x.code === order.status) || {}).name || order.status;
    return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>Акт ${esc(order.number)}</title><style>${docCss()}</style></head><body>
      ${docHead(order)}
      <h1>АКТ ВЫПОЛНЕННЫХ РАБОТ № ${esc(order.number)}</h1>
      <div class="muted">Статус: ${esc(statusName)}${order.warranty_until ? ' · Гарантия до ' + esc(order.warranty_until) : ''}</div>
      <p><strong>Заказчик:</strong> ${esc(order.client_name)}${order.client_phone ? ', ' + esc(order.client_phone) : ''}</p>
      <p><strong>Изделие:</strong> ${esc([order.unit_type, order.manufacturer, order.model].filter(Boolean).join(' '))}${order.serial ? ', SN ' + esc(order.serial) : ''}</p>
      <p><strong>Заявленная неисправность:</strong> ${esc(order.complaint || '—')}</p>
      <p><strong>Выполненные работы:</strong> ${esc(order.diagnosis || '—')}</p>
      ${partsTableHtml(order, 'Запчасти и материалы')}
      <p style="text-align:right;font-size:16px"><strong>ИТОГО: ${esc(fmtMoney(order.price))}</strong>${order.price_approved ? ' <span class="muted">(согласовано с клиентом)</span>' : ''}</p>
      <div class="sign">
        <div>Исполнитель <span class="line">&nbsp;</span></div>
        <div>Заказчик <span class="line">&nbsp;</span></div>
      </div>
    </body></html>`;
  }

  function buildRepairBillHtml(order) {
    const unit = [order.unit_type, order.manufacturer, order.model].filter(Boolean).join(' ');
    const worksRow = (order.diagnosis || order.complaint)
      ? `<tr><td>Работы по ремонту: ${esc(order.diagnosis || order.complaint)}</td><td class="r">1</td><td class="r">${esc(fmtMoney(order.price))}</td><td class="r">${esc(fmtMoney(order.price))}</td></tr>`
      : '';
    const partsRows = (order.parts || []).map((p) =>
      `<tr><td>${esc(p.name)}</td><td class="r">${esc(String(p.qty))}</td><td class="r">${esc(fmtMoney(p.price))}</td><td class="r">${esc(fmtMoney(p.qty * p.price))}</td></tr>`).join('');
    const partsSum = (order.parts || []).reduce((a, p) => a + p.qty * p.price, 0);
    const total = order.price + partsSum;
    return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>Счёт ${esc(order.number)}</title><style>${docCss()}</style></head><body>
      ${docHead(order)}
      <h1>СЧЁТ № ${esc(order.number)} от ${esc(new Date().toISOString().slice(0, 10))}</h1>
      <p><strong>Поставщик:</strong> ${esc(orgInfo().name)}${orgInfo().address ? ', ' + esc(orgInfo().address) : ''}${orgInfo().phone ? ', тел. ' + esc(orgInfo().phone) : ''}</p>
      <p><strong>Покупатель:</strong> ${esc(order.client_name)}${order.client_phone ? ', ' + esc(order.client_phone) : ''}</p>
      <p><strong>Предмет:</strong> ремонт «${esc(unit || 'изделие')}», SN ${esc(order.serial || '—')}</p>
      <table><thead><tr><th>Наименование</th><th class="r">Кол-во</th><th class="r">Цена</th><th class="r">Сумма</th></tr></thead>
      <tbody>${worksRow}${partsRows}</tbody></table>
      <p style="text-align:right;font-size:16px"><strong>Всего к оплате: ${esc(fmtMoney(total))}</strong></p>
      <p class="muted">Оплата производится после согласования стоимости с заказчиком.</p>
      <div class="sign">
        <div>Руководитель <span class="line">&nbsp;</span></div>
        <div>Бухгалтер <span class="line">&nbsp;</span></div>
      </div>
    </body></html>`;
  }

  function buildRepairReceiptHtml(order) {
    const unit = [order.unit_type, order.manufacturer, order.model].filter(Boolean).join(' ');
    const workRow = (order.diagnosis || order.complaint)
      ? `<tr><td>Работа: ${esc(order.diagnosis || order.complaint)}</td><td class="r">${esc(fmtMoney(order.price))}</td></tr>`
      : '';
    const partRows = (order.parts || []).map((p) =>
      `<tr><td>${esc(p.name)} × ${esc(String(p.qty))}</td><td class="r">${esc(fmtMoney(p.qty * p.price))}</td></tr>`).join('');
    const partsSum = (order.parts || []).reduce((a, p) => a + p.qty * p.price, 0);
    const total = order.price + partsSum;
    return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>Чек ${esc(order.number)}</title><style>${docCss()}</style></head><body>
      ${docHead(order)}
      <h1>ТОВАРНЫЙ ЧЕК № ${esc(order.number)}</h1>
      <div class="muted">${esc(new Date().toISOString().slice(0, 10))} · Изделие: ${esc(unit || '—')}${order.serial ? ', SN ' + esc(order.serial) : ''}</div>
      <p><strong>Покупатель:</strong> ${esc(order.client_name)}${order.client_phone ? ', ' + esc(order.client_phone) : ''}</p>
      <table><thead><tr><th>Наименование</th><th class="r">Сумма</th></tr></thead>
      <tbody>${workRow}${partRows}</tbody></table>
      <p style="text-align:right;font-size:16px"><strong>ИТОГО: ${esc(fmtMoney(total))}</strong></p>
      <p class="muted">Оплачено: ${esc(fmtMoney(total))} · Наличные/перевод</p>
      <div class="sign">
        <div>Продавец <span class="line">&nbsp;</span></div>
        <div>Покупатель <span class="line">&nbsp;</span></div>
      </div>
    </body></html>`;
  }

  /** Документ в модалке с iframe (без window.open — не блокируется). */
  function openDocModal(title, html) {
    openModal(title, (body) => {
      const frame = document.createElement('iframe');
      frame.className = 'doc-frame';
      frame.setAttribute('srcdoc', html);
      body.appendChild(frame);
      const row = document.createElement('div');
      row.className = 'row-actions';
      const printBtn = document.createElement('button');
      printBtn.className = 'btn btn--primary';
      printBtn.textContent = '🖨 Печать';
      printBtn.addEventListener('click', () => {
        try { frame.contentWindow.focus(); frame.contentWindow.print(); }
        catch { toast('Не удалось открыть окно печати', true); }
      });
      const dlBtn = document.createElement('button');
      dlBtn.className = 'btn btn--ghost';
      dlBtn.textContent = '⬇ Скачать HTML';
      dlBtn.addEventListener('click', () => {
        const blob = new Blob([html], { type: 'text/html' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = (title || 'document') + '.html';
        a.click();
        URL.revokeObjectURL(a.href);
      });
      row.appendChild(printBtn);
      row.appendChild(dlBtn);
      body.appendChild(row);
    });
  }

  const REPAIR_DOC_BUILDERS = {
    act: buildRepairActHtml,
    bill: buildRepairBillHtml,
    receipt: buildRepairReceiptHtml,
  };
  const REPAIR_DOC_TITLES = {
    act: (o) => 'Акт ' + o.number,
    bill: (o) => 'Счёт ' + o.number,
    receipt: (o) => 'Чек ' + o.number,
  };

  function openRepairDoc(type, order) {
    const build = REPAIR_DOC_BUILDERS[type];
    if (!build) return;
    openDocModal(REPAIR_DOC_TITLES[type](order), build(order));
  }

  /* ======================= ВЫЕЗДНЫЕ РАБОТЫ (И2) ======================= */

  let fieldStatusesCache = [];
  let fieldEngineersCache = [];
  let fieldRights = { create: false, update: false, delete: false };

  // следующие статусы для быстрых кнопок (завершённые — конечные)
  const FIELD_NEXT = {
    scheduled: ['on_way', 'cancelled'],
    on_way: ['on_site', 'cancelled'],
    on_site: ['done', 'cancelled'],
    done: [], cancelled: [],
  };

  function fieldChip(v) {
    const status = typeof v === 'string' ? v : (v && v.status);
    const st = fieldStatusesCache.find((x) => x.code === status);
    const name = (typeof v === 'object' && v && v.status_name) || (st && st.name) || status;
    const color = (typeof v === 'object' && v && v.status_color) || (st && st.color) || '#8a8a92';
    const el = document.createElement('span');
    el.className = 'pill';
    el.textContent = name;
    el.style.borderColor = color + '59';
    el.style.color = color;
    el.style.background = color + '1f';
    return el;
  }

  const fieldPlanStr = (s) => (s ? String(s).replace('T', ' ').slice(0, 16) : '');

  async function renderFieldTab(body) {
    body.innerHTML = '';
    const filt = state.fieldFilter || (state.fieldFilter = { status: '', q: '' });

    const bar = document.createElement('div');
    bar.className = 'toolbar';
    const statusSel = document.createElement('select');
    statusSel.innerHTML = '<option value="">Все статусы</option>';
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'toolbar__search';
    search.placeholder = 'Поиск: номер, объект, адрес, клиент…';
    search.value = filt.q;
    const newBtn = document.createElement('button');
    newBtn.className = 'btn btn--primary';
    newBtn.textContent = '+ Новый выезд';
    newBtn.hidden = true;
    const mobBtn = document.createElement('button');
    mobBtn.className = 'btn btn--ghost';
    mobBtn.textContent = '📱 Мобильный';
    mobBtn.title = 'Открыть мобильный PWA-клиент выездов (офлайн-режим)';
    bar.append(statusSel, search, newBtn, mobBtn);
    body.appendChild(bar);

    const cards = document.createElement('div');
    cards.className = 'stat-cards';
    const listCard = document.createElement('div');
    listCard.className = 'card';
    body.append(cards, listCard);

    statusSel.addEventListener('change', () => { filt.status = statusSel.value; draw(); });
    search.addEventListener('input', debounce(() => { filt.q = search.value.trim(); draw(); }, 300));
    newBtn.addEventListener('click', () => openFieldModal(null, () => draw()));
    mobBtn.addEventListener('click', () => window.open('/field.html', '_blank', 'noopener'));

    async function draw() {
      const qs = new URLSearchParams();
      if (filt.status) qs.set('status', filt.status);
      if (filt.q) qs.set('q', filt.q);
      let data;
      try { data = await api('/api/field/visits' + (qs.toString() ? '?' + qs : '')); }
      catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); return; }

      fieldStatusesCache = data.statuses || [];
      fieldEngineersCache = data.engineers || [];
      fieldRights = data.rights || fieldRights;
      newBtn.hidden = !fieldRights.create;

      const keep = statusSel.value;
      statusSel.innerHTML = '<option value="">Все статусы</option>'
        + fieldStatusesCache.map((x) => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join('');
      statusSel.value = keep;

      const visits = data.visits || [];
      const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const isTerminal = (v) => ['done', 'cancelled'].includes(v.status);
      const active = visits.filter((v) => !isTerminal(v));
      const onWay = visits.filter((v) => v.status === 'on_way');
      const onSite = visits.filter((v) => v.status === 'on_site');
      const overdue = active.filter((v) => v.planned_at && fieldPlanStr(v.planned_at) < now);

      cards.innerHTML = '';
      cards.append(
        statCard('Активных', String(active.length), 'в работе и по плану', 'var(--blue)'),
        statCard('В пути', String(onWay.length), 'инженер выехал', 'var(--gold)'),
        statCard('На месте', String(onSite.length), 'работы идут', '#a855f7'),
        statCard('Просрочены', String(overdue.length), 'план прошёл', overdue.length ? 'var(--red)' : 'var(--white)'),
      );

      listCard.innerHTML = '<div class="card__title">Выездные работы</div>';
      if (!visits.length) {
        listCard.appendChild(noteEl(filt.q || filt.status
          ? 'Ничего не найдено — измените фильтр.'
          : 'Выездов нет. Нажмите «+ Новый выезд», чтобы назначить выезд к клиенту, или откройте мобильный клиент.'));
        return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'table';
      tbl.innerHTML = '<thead><tr><th>№</th><th>Клиент</th><th>Объект и адрес</th><th>Статус</th><th>Инженер</th><th>План</th></tr></thead><tbody></tbody>';
      const tb = tbl.querySelector('tbody');
      visits.forEach((v) => {
        const tr = document.createElement('tr');
        tr.style.cursor = 'pointer';
        tr.title = 'Открыть выезд';
        tr.addEventListener('click', () => openFieldModal(v.id, () => draw()));

        const numTd = document.createElement('td');
        numTd.className = 'table__mono';
        numTd.textContent = v.number;
        tr.appendChild(numTd);

        const cliTd = document.createElement('td');
        cliTd.className = 'table__muted';
        cliTd.textContent = v.client_name || '—';
        tr.appendChild(cliTd);

        const objTd = document.createElement('td');
        const objMain = document.createElement('div');
        objMain.className = 'table__main';
        objMain.textContent = v.title || '—';
        objTd.appendChild(objMain);
        if (v.address) {
          const addr = document.createElement('div');
          addr.className = 'table__muted';
          addr.textContent = v.address;
          objTd.appendChild(addr);
        }
        tr.appendChild(objTd);

        const stTd = document.createElement('td');
        stTd.appendChild(fieldChip(v));
        tr.appendChild(stTd);

        const engTd = document.createElement('td');
        engTd.className = 'table__muted';
        engTd.textContent = v.engineer_name || '—';
        tr.appendChild(engTd);

        const planTd = document.createElement('td');
        planTd.textContent = fieldPlanStr(v.planned_at) || '—';
        if (!isTerminal(v) && v.planned_at && fieldPlanStr(v.planned_at) < now) planTd.style.color = 'var(--red)';
        tr.appendChild(planTd);

        tb.appendChild(tr);
      });
      wrap.appendChild(tbl);
      listCard.appendChild(wrap);
    }

    await draw();
  }

  /* ---------- карточка выезда ---------- */
  function fieldTimeToInput(s) {
    if (!s) return '';
    return String(s).replace('T', ' ').slice(0, 16).replace(' ', 'T');
  }

  async function openFieldModal(id, afterSave) {
    openModal(id ? 'Выезд к клиенту' : 'Новый выезд', async (m, close) => {
      m.innerHTML = '<p class="empty-note">Загрузка…</p>';
      let visit = null;
      if (id) {
        try { visit = await api('/api/field/visits/' + id); }
        catch (e) { m.innerHTML = `<p class="empty-note">${esc(e.message)}</p>`; return; }
      }
      m.innerHTML = '';

      // --- заголовок: номер + статус-чип ---
      const head = document.createElement('div');
      head.className = 'row-actions';
      head.style.marginBottom = '12px';
      if (visit) {
        const num = document.createElement('strong');
        num.textContent = visit.number;
        head.appendChild(num);
        head.appendChild(fieldChip(visit));
        const cli = document.createElement('span');
        cli.className = 'empty-note';
        cli.textContent = `${visit.client_name}${visit.client_phone ? ' · ' + visit.client_phone : ''}`;
        head.appendChild(cli);
      }
      m.appendChild(head);

      const grid = document.createElement('div');
      grid.className = 'grid-2';
      m.appendChild(grid);

      // клиент
      const cliSel = document.createElement('select');
      if (visit) {
        cliSel.innerHTML = `<option value="${visit.client_id}">${esc(visit.client_name)}</option>`;
        cliSel.value = String(visit.client_id);
        cliSel.disabled = true;
      } else {
        cliSel.innerHTML = '<option value="">— выберите клиента —</option>';
        try { await loadClientsForSelect(cliSel, '— выберите клиента —'); } catch { /* ignore */ }
      }
      const mkField = (label, el) => {
        const lab = document.createElement('label');
        lab.className = 'field';
        const span = document.createElement('span');
        span.textContent = label;
        lab.append(span, el);
        grid.appendChild(lab);
        return lab;
      };
      mkField('Клиент *', cliSel);

      // инженер
      const engSel = document.createElement('select');
      engSel.innerHTML = '<option value="">Не назначен</option>';
      if (!fieldEngineersCache.length) {
        try { fieldEngineersCache = (await api('/api/field/visits')).engineers || []; } catch { /* ignore */ }
      }
      fieldEngineersCache.forEach((u) => {
        const o = document.createElement('option');
        o.value = u.id;
        o.textContent = u.full_name || u.username;
        engSel.appendChild(o);
      });
      if (visit && visit.engineer_id) engSel.value = String(visit.engineer_id);
      mkField('Инженер', engSel);

      // объект и адрес
      const titleInp = document.createElement('input');
      titleInp.type = 'text';
      titleInp.maxLength = 300;
      titleInp.placeholder = 'Например: обследование офиса на 2 этаже';
      titleInp.value = visit ? visit.title : '';
      mkField('Объект / работа', titleInp);

      const addrInp = document.createElement('input');
      addrInp.type = 'text';
      addrInp.maxLength = 500;
      addrInp.placeholder = 'Город, улица, дом';
      addrInp.value = visit ? visit.address : '';
      mkField('Адрес', addrInp);

      // плановый выезд
      const planInp = document.createElement('input');
      planInp.type = 'datetime-local';
      planInp.value = visit ? fieldTimeToInput(visit.planned_at) : '';
      mkField('Плановый выезд', planInp);

      // связанный заказ ремонта
      const repairSel = document.createElement('select');
      repairSel.innerHTML = '<option value="">не связан</option>';
      try {
        const list = await api('/api/repair/orders');
        (list.orders || []).forEach((o) => {
          const opt = document.createElement('option');
          opt.value = o.id;
          opt.textContent = `${o.number} · ${o.client_name}`;
          repairSel.appendChild(opt);
        });
      } catch { /* нет прав на ремонт — поле остаётся пустым */ }
      if (visit && visit.repair_order_id) repairSel.value = String(visit.repair_order_id);
      mkField('Связанный ремонт', repairSel);

      // статус (только для существующего выезда — новый создаётся «Запланирован»)
      let stSel = null;
      if (visit) {
        stSel = document.createElement('select');
        fieldStatusesCache.forEach((x) => {
          const o = document.createElement('option');
          o.value = x.code;
          o.textContent = x.name;
          stSel.appendChild(o);
        });
        stSel.value = visit.status;
        mkField('Статус', stSel);
      }

      // результат
      const resTa = document.createElement('textarea');
      resTa.rows = 2;
      resTa.maxLength = 5000;
      resTa.placeholder = 'Что сделано по итогам выезда';
      resTa.value = visit ? visit.result : '';
      mkField('Результат', resTa);

      // маршрут по адресу
      if (visit && visit.address) {
        const mapA = document.createElement('a');
        mapA.className = 'btn btn--ghost';
        mapA.textContent = '🗺 Маршрут в картах';
        mapA.href = 'https://maps.google.com/?q=' + encodeURIComponent(visit.address);
        mapA.target = '_blank';
        mapA.rel = 'noopener noreferrer';
        m.appendChild(mapA);
      }

      // --- действия ---
      const actions = document.createElement('div');
      actions.className = 'row-actions';
      actions.style.marginTop = '12px';
      m.appendChild(actions);

      const saveBtn = document.createElement('button');
      saveBtn.className = 'btn btn--primary';
      saveBtn.textContent = 'Сохранить';
      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn--danger';
      delBtn.textContent = 'Удалить';
      delBtn.hidden = !visit || !fieldRights.delete;
      actions.append(saveBtn, delBtn);
      if (visit && !fieldRights.update) {
        saveBtn.disabled = true;
        saveBtn.title = 'Нет прав на редактирование';
      }

      saveBtn.addEventListener('click', async () => {
        const body = {
          title: titleInp.value.trim(),
          address: addrInp.value.trim(),
          planned_at: planInp.value ? planInp.value.replace('T', ' ') : '',
          engineer_id: engSel.value ? Number(engSel.value) : null,
          repair_order_id: repairSel.value ? Number(repairSel.value) : null,
          result: resTa.value,
        };
        if (stSel) body.status = stSel.value;
        if (!visit) body.client_id = cliSel.value ? Number(cliSel.value) : null;
        saveBtn.disabled = true;
        try {
          if (visit) {
            await api('/api/field/visits/' + visit.id, { method: 'PATCH', body });
            close();
            toast('Выезд сохранён');
            if (afterSave) afterSave();
          } else {
            if (!body.client_id) { toast('Выберите клиента', true); saveBtn.disabled = false; return; }
            const created = await api('/api/field/visits', { method: 'POST', body });
            close();
            toast('Выезд ' + created.number + ' создан');
            openFieldModal(created.id, afterSave);
          }
        } catch (e) {
          toast(e.message, true);
          saveBtn.disabled = false;
        }
      });

      delBtn.addEventListener('click', async () => {
        if (!visit || !window.confirm(`Удалить выезд ${visit.number}? Действие необратимо.`)) return;
        try {
          await api('/api/field/visits/' + visit.id, { method: 'DELETE' });
          close();
          toast('Выезд удалён');
          if (afterSave) afterSave();
        } catch (e) { toast(e.message, true); }
      });

      // --- быстрые статусы (следующие шаги маршрута) ---
      if (visit && fieldRights.update) {
        const nextRow = document.createElement('div');
        nextRow.className = 'row-actions';
        nextRow.style.marginTop = '10px';
        const nextLbl = document.createElement('span');
        nextLbl.className = 'empty-note';
        nextLbl.textContent = 'Сменить статус:';
        nextRow.appendChild(nextLbl);
        (FIELD_NEXT[visit.status] || []).forEach((code) => {
          const st = fieldStatusesCache.find((x) => x.code === code);
          const b = document.createElement('button');
          b.className = 'btn btn--ghost';
          b.textContent = st ? st.name : code;
          b.addEventListener('click', async () => {
            try {
              await api('/api/field/visits/' + visit.id, { method: 'PATCH', body: { status: code } });
              close();
              toast('Статус: ' + (st ? st.name : code));
              openFieldModal(visit.id, afterSave);
            } catch (e) { toast(e.message, true); }
          });
          nextRow.appendChild(b);
        });
        if ((FIELD_NEXT[visit.status] || []).length) m.appendChild(nextRow);
      }

      // --- таймлайн хода работ ---
      if (visit) {
        const tl = document.createElement('div');
        tl.style.marginTop = '14px';
        const tlTitle = document.createElement('div');
        tlTitle.className = 'card__title';
        tlTitle.textContent = 'Ход работ';
        tl.appendChild(tlTitle);

        const KIND_LABELS = { create: 'Выезд создан', status: 'Смена статуса', note: 'Заметка', work: 'Выполнено' };
        const evWrap = document.createElement('div');
        evWrap.className = 'repair-events';
        if (!visit.events.length) {
          evWrap.appendChild(noteEl('Записей пока нет.'));
        }
        visit.events.forEach((e) => {
          const item = document.createElement('div');
          item.className = 'repair-event';
          const meta = document.createElement('div');
          meta.className = 'repair-event__meta';
          let what = KIND_LABELS[e.kind] || e.kind;
          if (e.kind === 'status') {
            what = `${e.from_status_name || e.from_status} → ${e.to_status_name || e.to_status}`;
          }
          meta.textContent = `${what} · ${e.user_name || '—'} · ${fieldPlanStr(e.created_at)}`;
          if (e.lat != null && e.lng != null) {
            const geoA = document.createElement('a');
            geoA.textContent = `📍 ${Number(e.lat).toFixed(5)}, ${Number(e.lng).toFixed(5)}`;
            geoA.href = `https://maps.google.com/?q=${e.lat},${e.lng}`;
            geoA.target = '_blank';
            geoA.rel = 'noopener noreferrer';
            geoA.style.marginLeft = '8px';
            meta.appendChild(geoA);
          }
          item.appendChild(meta);
          if (e.text) item.appendChild(document.createTextNode(e.text));
          evWrap.appendChild(item);
        });
        tl.appendChild(evWrap);

        // добавление записи
        if (fieldRights.update) {
          const noteRow = document.createElement('div');
          noteRow.className = 'row-actions';
          const noteInp = document.createElement('input');
          noteInp.type = 'text';
          noteInp.className = 'toolbar__search';
          noteInp.maxLength = 500;
          noteInp.placeholder = 'Новая запись в ход работ…';
          const noteBtn = document.createElement('button');
          noteBtn.className = 'btn btn--ghost';
          noteBtn.textContent = 'Добавить';
          noteRow.append(noteInp, noteBtn);
          noteBtn.addEventListener('click', async () => {
            const text = noteInp.value.trim();
            if (text.length < 2) { toast('Введите текст записи', true); return; }
            try {
              await api('/api/field/visits/' + visit.id + '/events', { method: 'POST', body: { text } });
              close();
              openFieldModal(visit.id, afterSave);
            } catch (e) { toast(e.message, true); }
          });
          tl.appendChild(noteRow);
        }
        m.appendChild(tl);
      }
    });
  }

  /* ======================================================================
     КАРКАС: вкладки, меню, вход
     ====================================================================== */
  /* ---------- объединённый раздел «Сделки и заявки» (внутренние вкладки) ---------- */
  async function renderWorkTab(body) {
    body.innerHTML = '';
    const SUBS = [
      { id: 'deals', title: 'Сделки' },
      { id: 'tasks', title: 'Задачи' },
      { id: 'requests', title: 'Заявки' },
    ];
    if (!state.workSub) state.workSub = 'deals';

    const bar = document.createElement('div');
    bar.className = 'work-tabs';
    const host = document.createElement('div');
    host.className = 'work-host';
    body.append(bar, host);

    async function draw() {
      [...bar.children].forEach((b) => b.classList.toggle('is-active', b.dataset.sub === state.workSub));
      host.innerHTML = '';
      if (state.workSub === 'deals') await renderDeals(host);
      else if (state.workSub === 'tasks') await renderTasks(host);
      else await renderRequestsTab(host);
    }

    SUBS.forEach((sub) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'work-tabs__btn';
      b.dataset.sub = sub.id;
      b.textContent = sub.title;
      b.addEventListener('click', () => {
        if (state.workSub === sub.id) return;
        state.workSub = sub.id;
        draw().catch((e) => console.error(e));
      });
      bar.appendChild(b);
    });
    await draw();
  }

  function renderTab(tabId) {
    if (supportPoll) { clearInterval(supportPoll); supportPoll = null; }
    // «Сделки», «Задачи», «Заявки» объединены в один раздел — ссылки из
    // дашборда и внутренних действий ведут в него с нужной внутренней вкладкой
    if (tabId === 'deals' || tabId === 'tasks' || tabId === 'requests') {
      state.workSub = tabId;
      tabId = 'work';
    }
    const item = MENU.find((m) => m.id === tabId && !m.group);
    if (!item || (item.siteSection && siteHidden())) tabId = 'dashboard';
    activeTab = tabId;
    const tab = MENU.find((m) => m.id === tabId);
    $('#tabTitle').textContent = tab.title;
    $('#tabSubtitle').textContent = tab.subtitle || '';
    $$('.nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === tabId));
    $('#savebar').hidden = true;
    // опрос чата и слушатель кликов живут только на вкладке «Чат»
    if (state.chatTimer) { clearInterval(state.chatTimer); state.chatTimer = null; }
    if (state.chatOnDocClick) { document.removeEventListener('click', state.chatOnDocClick); state.chatOnDocClick = null; }

    // Если группа активной вкладки свёрнута — раскрыть (иначе пункт невидим).
    const idx = MENU.findIndex((m) => m.id === tabId);
    if (idx > 0) {
      for (let i = idx - 1; i >= 0; i--) {
        if (MENU[i].group) {
          if (!MENU[i].siteSection && isGroupCollapsed(MENU[i].group)) {
            setGroupCollapsed(MENU[i].group, false);
            buildSidebar();
          }
          break;
        }
      }
    }

    const body = $('#tabBody');
    body.innerHTML = '';

    try {
      switch (tab.special) {
        case 'dashboard': renderDashboard(body); break;
        case 'clients': renderClients(body); break;
        case 'work': renderWorkTab(body); break;
        case 'chat': renderChatTab(body); break;
        case 'support': renderSupportTab(body); break;
        case 'mail': renderMailTab(body); break;
        case 'finance': renderFinanceTab(body); break;
        case 'repair': renderRepairTab(body); break;
        case 'field': renderFieldTab(body); break;
        case 'install': renderInstallTab(body); break;
        case 'catalog': renderCatalogTab(body); break;
        case 'users': renderUsersTab(body); break;
        case 'audit': renderAuditTab(body); break;
        case 'access': renderAccessTab(body); break;
        case 'crmsettings': renderCrmSettingsTab(body); break;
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

  /* ---------- сворачиваемые группы меню (состояние в браузере) ---------- */
  const GROUPS_KEY = 'jetlab_menuGroups';
  function groupState() {
    try { return JSON.parse(localStorage.getItem(GROUPS_KEY)) || {}; } catch { return {}; }
  }
  function isGroupCollapsed(name) { return !!groupState()[name]; }
  function setGroupCollapsed(name, collapsed) {
    const st = groupState();
    if (collapsed) st[name] = 1; else delete st[name];
    try { localStorage.setItem(GROUPS_KEY, JSON.stringify(st)); } catch { /* ignore */ }
  }

  function buildSidebar() {
    const sb = $('#sidebar');
    sb.innerHTML = '';
    const collapsed = groupState();
    let currentGroup = null;
    MENU.forEach((m) => {
      if (m.siteSection && siteHidden()) { // раздел «Сайт» скрыт переключателем
        if (m.group) currentGroup = null;
        return;
      }
      if (m.group) {
        if (m.adminOnly && !isAdmin()) { currentGroup = null; return; }
        currentGroup = m.group;
        const isCol = !!collapsed[m.group];
        const g = document.createElement('button');
        g.type = 'button';
        g.className = 'sidebar__group' + (isCol ? ' is-collapsed' : '');
        g.setAttribute('aria-expanded', String(!isCol));
        g.title = (isCol ? 'Показать' : 'Скрыть') + ' раздел «' + m.group + '»';
        const caret = document.createElement('span');
        caret.className = 'sidebar__group-caret';
        caret.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.textContent = m.group;
        g.appendChild(caret);
        g.appendChild(label);
        g.addEventListener('click', () => {
          setGroupCollapsed(m.group, !isCol);
          buildSidebar();
        });
        sb.appendChild(g);
        return;
      }
      if (m.adminOnly && !isAdmin()) return;
      if (m.perm && !userHasPerm(m.perm)) return;
      if (currentGroup && collapsed[currentGroup]) return; // группа свёрнута — пункты не показываем
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nav-item';
      b.dataset.tab = m.id;
      b.innerHTML = '<span></span>';
      b.firstChild.textContent = m.title;
      if (m.id === 'work' || m.id === 'chat' || m.id === 'support') {
        const badge = document.createElement('span');
        badge.className = 'nav-item__badge';
        badge.id = m.id === 'work' ? 'badgeRequests' : m.id === 'chat' ? 'badgeChat' : 'badgeSupport';
        badge.hidden = true;
        b.appendChild(badge);
      }
      b.addEventListener('click', () => {
        if (m.id === 'install') state.installOpenId = null; // из карточки — в список
        renderTab(m.id);
      });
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

  /* ======================================================================
     БУХГАЛТЕРИЯ · МОНТАЖНЫЕ ПРОЕКТЫ · СПРАВОЧНИК СМЕТ
     ====================================================================== */
  const INSTALL_KINDS = [
    { id: 'video', name: 'Видеонаблюдение' },
    { id: 'electric', name: 'Электромонтаж' },
    { id: 'other', name: 'Прочий монтаж' },
  ];
  const INSTALL_STATUSES = [
    { id: 'plan', name: 'Планируется', color: '#3b82f6' },
    { id: 'work', name: 'В работе', color: '#ffe800' },
    { id: 'done', name: 'Сдан', color: '#3ddc84' },
    { id: 'cancelled', name: 'Отменён', color: '#8a8a92' },
  ];
  const KIND_NAME = Object.fromEntries(INSTALL_KINDS.map((k) => [k.id, k.name]));
  const STATUS_META = Object.fromEntries(INSTALL_STATUSES.map((s) => [s.id, s]));

  const fmtMoney = (n) => Math.round(Number(n) || 0).toLocaleString('ru-RU') + ' ₽';
  const isoToday = () => new Date().toISOString().slice(0, 10);

  function pillEl(text, cls) {
    const s = document.createElement('span');
    s.className = 'pill' + (cls ? ' ' + cls : '');
    s.textContent = text;
    return s;
  }

  function noteEl(text) {
    const p = document.createElement('p');
    p.className = 'empty-note';
    p.textContent = text;
    return p;
  }

  function statCard(label, value, sub, accent) {
    const el = document.createElement('div');
    el.className = 'stat-card';
    if (accent) el.style.setProperty('--accent', accent);
    el.innerHTML = '<div class="stat-card__value"></div><div class="stat-card__label"></div><div class="stat-card__sub"></div>';
    el.querySelector('.stat-card__value').textContent = value;
    el.querySelector('.stat-card__label').textContent = label;
    el.querySelector('.stat-card__sub').textContent = sub || '';
    return el;
  }

  /** Скачивание CSV с авторизацией (Bearer в заголовке). */
  function downloadCsv(url, filename) {
    fetch(url, { headers: { Authorization: 'Bearer ' + token } })
      .then((r) => { if (!r.ok) throw new Error('Не удалось выгрузить CSV'); return r.blob(); })
      .then((blob) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      })
      .catch((e) => toast(e.message, true));
  }

  /** Поле формы в модалке: label + элемент. */
  function modalField(grid, label) {
    const w = document.createElement('label');
    w.className = 'field';
    w.innerHTML = `<span>${esc(label)}</span>`;
    grid.appendChild(w);
    return w;
  }

  function makeSelect(options, value) {
    const s = document.createElement('select');
    s.innerHTML = options.map((o) => `<option value="${esc(o[0])}">${esc(o[1])}</option>`).join('');
    if (value != null) s.value = value;
    return s;
  }

  async function loadClientsForSelect(sel, placeholder) {
    if (!state.clientsCache.length) {
      try { state.clientsCache = await api('/api/crm/clients?limit=500'); } catch { /* ignore */ }
    }
    const keep = sel.value;
    sel.innerHTML = `<option value="">${esc(placeholder)}</option>`
      + state.clientsCache.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
    sel.value = keep;
  }

  /* ------------------------- БУХГАЛТЕРИЯ ------------------------- */

  function openFinanceModal(row, onSaved) {
    openModal(row ? 'Операция' : 'Новая операция', (m, close) => {
      const grid = document.createElement('div');
      grid.className = 'grid-2';

      const typeF = modalField(grid, 'Тип *');
      const typeSel = makeSelect([['income', 'Приход'], ['expense', 'Расход']], row ? row.type : 'income');
      typeF.appendChild(typeSel);

      const catF = modalField(grid, 'Категория');
      const catInp = document.createElement('input');
      catInp.placeholder = 'например, Монтаж';
      catInp.value = row ? row.category : '';
      const catList = document.createElement('datalist');
      catList.id = 'finCatList';
      catF.appendChild(catInp);
      catF.appendChild(catList);
      const fillCats = () => {
        catList.innerHTML = '';
        ((state.financeCats || {})[typeSel.value] || []).forEach((c) => {
          const o = document.createElement('option');
          o.value = c;
          catList.appendChild(o);
        });
      };
      typeSel.addEventListener('change', fillCats);
      fillCats();

      const amtF = modalField(grid, 'Сумма, ₽ *');
      const amtInp = document.createElement('input');
      amtInp.type = 'number'; amtInp.min = '1'; amtInp.step = '1';
      amtInp.value = row ? row.amount : '';
      amtF.appendChild(amtInp);

      const dateF = modalField(grid, 'Дата *');
      const dateInp = document.createElement('input');
      dateInp.type = 'date';
      dateInp.value = row ? row.date : isoToday();
      dateF.appendChild(dateInp);

      const prF = modalField(grid, 'Монтажный проект');
      const prSel = document.createElement('select');
      prSel.innerHTML = '<option value="">— без проекта —</option>';
      prF.appendChild(prSel);
      api('/api/install/projects').then((list) => {
        list.forEach((p) => {
          const o = document.createElement('option');
          o.value = p.id;
          o.textContent = p.title;
          prSel.appendChild(o);
        });
        if (row && row.project_id) prSel.value = String(row.project_id);
      }).catch(() => {});

      const dealF = modalField(grid, 'Сделка');
      const dealSel = document.createElement('select');
      dealSel.innerHTML = '<option value="">— без сделки —</option>';
      dealF.appendChild(dealSel);
      api('/api/crm/deals').then((list) => {
        list.forEach((d) => {
          const o = document.createElement('option');
          o.value = d.id;
          o.textContent = d.title + (d.client_name ? ' — ' + d.client_name : '');
          dealSel.appendChild(o);
        });
        if (row && row.deal_id) dealSel.value = String(row.deal_id);
      }).catch(() => {});

      const comF = modalField(grid, 'Комментарий');
      const comInp = document.createElement('input');
      comInp.placeholder = 'необязательно';
      comInp.value = row ? row.comment : '';
      comF.appendChild(comInp);

      m.appendChild(grid);

      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'Сохранить';
      btn.addEventListener('click', async () => {
        const amount = Number(amtInp.value);
        if (!Number.isInteger(amount) || amount <= 0) return toast('Сумма — положительное целое число', true);
        const payload = {
          type: typeSel.value,
          category: catInp.value.trim(),
          amount,
          date: dateInp.value || isoToday(),
          comment: comInp.value.trim(),
          project_id: prSel.value ? Number(prSel.value) : null,
          deal_id: dealSel.value ? Number(dealSel.value) : null,
        };
        try {
          if (row) await api('/api/finance/transactions/' + row.id, { method: 'PATCH', body: payload });
          else await api('/api/finance/transactions', { method: 'POST', body: payload });
          close();
          toast('Сохранено');
          onSaved();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      m.appendChild(btn);
    });
  }

  async function renderFinanceTab(body) {
    body.innerHTML = '';
    const f = state.finance;

    const bar = document.createElement('div');
    bar.className = 'toolbar';

    const preset = document.createElement('select');
    preset.innerHTML = `
      <option value="today">Сегодня</option>
      <option value="week">7 дней</option>
      <option value="month">Месяц</option>
      <option value="year">Год</option>
      <option value="all">Всё время</option>
      <option value="custom">Свой период</option>`;
    const iso = (d) => d.toISOString().slice(0, 10);
    const applyPreset = (v) => {
      const now = new Date();
      f.preset = v;
      if (v === 'today') { f.from = iso(now); f.to = iso(now); }
      else if (v === 'week') { f.from = iso(new Date(Date.now() - 6 * 86400000)); f.to = iso(now); }
      else if (v === 'month') { f.from = iso(new Date(Date.now() - 29 * 86400000)); f.to = iso(now); }
      else if (v === 'year') { f.from = iso(new Date(Date.now() - 364 * 86400000)); f.to = iso(now); }
      else if (v === 'all') { f.from = ''; f.to = ''; }
    };
    if (!f.from && !f.to && f.preset === 'month') applyPreset('month');
    preset.value = f.preset;

    const dateFrom = document.createElement('input');
    dateFrom.type = 'date'; dateFrom.value = f.from; dateFrom.title = 'С даты';
    const dateTo = document.createElement('input');
    dateTo.type = 'date'; dateTo.value = f.to; dateTo.title = 'По дату';

    const typeSel = makeSelect([
      ['', 'Приход и расход'], ['income', 'Только приход'], ['expense', 'Только расход'],
    ], f.type);

    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'toolbar__search';
    search.placeholder = 'Поиск: категория, комментарий, проект…';
    search.value = f.q;

    const addBtn = document.createElement('button');
    addBtn.className = 'btn btn--primary';
    addBtn.textContent = '+ Операция';
    const csvBtn = document.createElement('button');
    csvBtn.className = 'btn btn--ghost';
    csvBtn.textContent = 'CSV';

    bar.append(preset, dateFrom, dateTo, typeSel, search, addBtn, csvBtn);
    body.appendChild(bar);

    const cards = document.createElement('div');
    const tableCard = document.createElement('div');
    tableCard.className = 'card';
    const catCard = document.createElement('div');
    catCard.className = 'card';
    body.append(cards, tableCard, catCard);

    const refresh = () => draw();
    addBtn.addEventListener('click', () => openFinanceModal(null, refresh));
    csvBtn.addEventListener('click', () => {
      const qs = new URLSearchParams();
      if (f.from) qs.set('from', f.from);
      if (f.to) qs.set('to', f.to);
      if (f.type) qs.set('type', f.type);
      if (f.q) qs.set('q', f.q);
      downloadCsv('/api/finance/export.csv?' + qs, 'jetlab-finance.csv');
    });
    preset.addEventListener('change', () => {
      applyPreset(preset.value);
      dateFrom.value = f.from;
      dateTo.value = f.to;
      draw();
    });
    dateFrom.addEventListener('change', () => { f.from = dateFrom.value; f.preset = 'custom'; preset.value = 'custom'; draw(); });
    dateTo.addEventListener('change', () => { f.to = dateTo.value; f.preset = 'custom'; preset.value = 'custom'; draw(); });
    typeSel.addEventListener('change', () => { f.type = typeSel.value; draw(); });
    search.addEventListener('input', debounce(() => { f.q = search.value.trim(); draw(); }, 300));

    async function draw() {
      const qs = new URLSearchParams();
      if (f.from) qs.set('from', f.from);
      if (f.to) qs.set('to', f.to);
      if (f.type) qs.set('type', f.type);
      if (f.q) qs.set('q', f.q);
      let data;
      try { data = await api('/api/finance/transactions?' + qs); }
      catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); return; }
      state.financeCats = data.categories;

      const totals = data.totals;
      cards.className = 'stat-cards stat-cards--4';
      cards.innerHTML = '';
      cards.append(
        statCard('Приход', fmtMoney(totals.income), 'за период', 'var(--ok)'),
        statCard('Расход', fmtMoney(totals.expense), 'за период', 'var(--red)'),
        statCard('Прибыль', fmtMoney(totals.profit), 'приход − расход', totals.profit >= 0 ? 'var(--yellow)' : 'var(--red)'),
        statCard('Операций', String(totals.by_category.reduce((s, c) => s + c.cnt, 0)), 'записей за период', 'var(--blue)'),
      );

      tableCard.innerHTML = '<div class="card__title">Операции</div>';
      if (!data.rows.length) {
        tableCard.appendChild(noteEl('Операций за период нет. Нажмите «+ Операция», чтобы записать приход или расход.'));
      } else {
        const wrap = document.createElement('div');
        wrap.className = 'table-wrap';
        const tbl = document.createElement('table');
        tbl.className = 'table';
        tbl.innerHTML = '<thead><tr><th>Дата</th><th>Тип</th><th>Категория</th><th>Сумма</th><th>Комментарий</th><th>Связь</th><th>Кто</th><th></th></tr></thead><tbody></tbody>';
        const tb = tbl.querySelector('tbody');
        data.rows.forEach((r) => {
          const tr = document.createElement('tr');
          const linked = r.project_title ? 'Проект: ' + r.project_title : (r.deal_title ? 'Сделка: ' + r.deal_title : '—');
          tr.innerHTML = `
            <td class="table__mono"></td>
            <td></td>
            <td class="table__main"></td>
            <td class="table__mono"></td>
            <td class="table__muted"></td>
            <td class="table__muted"></td>
            <td class="table__muted"></td>
            <td class="row-actions"></td>`;
          tr.children[0].textContent = r.date;
          tr.children[1].appendChild(pillEl(r.type === 'income' ? 'Приход' : 'Расход', r.type === 'income' ? 'pill--in' : 'pill--out'));
          tr.children[2].textContent = r.category || '—';
          const amt = tr.children[3];
          amt.textContent = (r.type === 'income' ? '+' : '−') + fmtMoney(r.amount);
          amt.classList.add(r.type === 'income' ? 'money-in' : 'money-out');
          tr.children[4].textContent = r.comment || '—';
          tr.children[5].textContent = linked;
          tr.children[6].textContent = r.created_by_name || '—';
          const acts = tr.children[7];
          const edit = document.createElement('button');
          edit.className = 'btn btn--ghost btn--sm';
          edit.textContent = 'Изменить';
          edit.addEventListener('click', () => openFinanceModal(r, refresh));
          acts.appendChild(edit);
          if (isAdmin()) {
            const del = document.createElement('button');
            del.className = 'btn btn--danger btn--sm';
            del.textContent = 'Удалить';
            del.addEventListener('click', async () => {
              if (!confirm('Удалить операцию «' + (r.category || 'без категории') + '» на ' + fmtMoney(r.amount) + '?')) return;
              try { await api('/api/finance/transactions/' + r.id, { method: 'DELETE' }); toast('Удалено'); refresh(); }
              catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
            });
            acts.appendChild(del);
          }
          tb.appendChild(tr);
        });
        wrap.appendChild(tbl);
        tableCard.appendChild(wrap);
      }

      // разбивка по категориям
      catCard.innerHTML = '<div class="card__title">По категориям за период</div>';
      const cols = document.createElement('div');
      cols.className = 'grid-2';
      const renderCol = (type, title, cls) => {
        const col = document.createElement('div');
        const h = document.createElement('div');
        h.className = 'cat-head ' + cls;
        h.textContent = title;
        col.appendChild(h);
        const list = totals.by_category.filter((c) => c.type === type);
        if (!list.length) {
          col.appendChild(noteEl('нет записей'));
          return col;
        }
        list.forEach((c) => {
          const row = document.createElement('div');
          row.className = 'cat-row';
          row.innerHTML = '<span class="cat-row__name"></span><span class="cat-row__sum"></span>';
          row.querySelector('.cat-row__name').textContent = `${c.category || 'Без категории'} · ${c.cnt}`;
          const sum = row.querySelector('.cat-row__sum');
          sum.textContent = fmtMoney(c.total);
          sum.classList.add(type === 'income' ? 'money-in' : 'money-out');
          col.appendChild(row);
        });
        return col;
      };
      cols.append(renderCol('income', 'Приходы', 'cat-head--in'), renderCol('expense', 'Расходы', 'cat-head--out'));
      catCard.appendChild(cols);
    }

    await draw();
  }

  /* --------------------- МОНТАЖНЫЕ ПРОЕКТЫ --------------------- */

  function openProjectModal(row, onSaved) {
    openModal(row ? 'Редактирование проекта' : 'Новый монтажный проект', async (m, close) => {
      const grid = document.createElement('div');
      grid.className = 'grid-2';

      const titleF = modalField(grid, 'Название *');
      const titleInp = document.createElement('input');
      titleInp.placeholder = 'Например: Видеонаблюдение склада';
      titleInp.value = row ? row.title : '';
      titleF.appendChild(titleInp);

      const kindF = modalField(grid, 'Тип объекта');
      const kindSel = makeSelect(INSTALL_KINDS.map((k) => [k.id, k.name]), row ? row.kind : 'video');
      kindF.appendChild(kindSel);

      const clientF = modalField(grid, 'Клиент');
      const clientSel = document.createElement('select');
      clientF.appendChild(clientSel);
      await loadClientsForSelect(clientSel, '— без клиента —');
      if (row && row.client_id) clientSel.value = String(row.client_id);

      const addrF = modalField(grid, 'Адрес объекта');
      const addrInp = document.createElement('input');
      addrInp.placeholder = 'город, улица, дом';
      addrInp.value = row ? row.address : '';
      addrF.appendChild(addrInp);

      const stF = modalField(grid, 'Статус');
      const stSel = makeSelect(INSTALL_STATUSES.map((s) => [s.id, s.name]), row ? row.status : 'plan');
      stF.appendChild(stSel);

      const startF = modalField(grid, 'Начало');
      const startInp = document.createElement('input');
      startInp.type = 'date';
      startInp.value = row && row.start_date ? row.start_date : '';
      startF.appendChild(startInp);

      const endF = modalField(grid, 'Сдача (план)');
      const endInp = document.createElement('input');
      endInp.type = 'date';
      endInp.value = row && row.end_date ? row.end_date : '';
      endF.appendChild(endInp);

      const comF = modalField(grid, 'Комментарий');
      const comInp = document.createElement('input');
      comInp.placeholder = 'необязательно';
      comInp.value = row ? row.comment : '';
      comF.appendChild(comInp);

      m.appendChild(grid);

      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'Сохранить';
      btn.addEventListener('click', async () => {
        const payload = {
          title: titleInp.value.trim(),
          kind: kindSel.value,
          client_id: clientSel.value ? Number(clientSel.value) : null,
          address: addrInp.value.trim(),
          status: stSel.value,
          start_date: startInp.value || null,
          end_date: endInp.value || null,
          comment: comInp.value.trim(),
        };
        if (payload.title.length < 2) return toast('Укажите название проекта', true);
        try {
          if (row) await api('/api/install/projects/' + row.id, { method: 'PATCH', body: payload });
          else await api('/api/install/projects', { method: 'POST', body: payload });
          close();
          toast('Сохранено');
          onSaved();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      m.appendChild(btn);
    });
  }

  async function renderInstallTab(body) {
    if (state.installOpenId) { await renderInstallProject(body, state.installOpenId); return; }
    body.innerHTML = '';
    const filt = state.installFilter;

    const bar = document.createElement('div');
    bar.className = 'toolbar';
    const statusSel = makeSelect([
      ['', 'Все статусы'], ...INSTALL_STATUSES.map((s) => [s.id, s.name]),
    ], filt.status);
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'toolbar__search';
    search.placeholder = 'Поиск: название, адрес, клиент…';
    search.value = filt.q;
    const newBtn = document.createElement('button');
    newBtn.className = 'btn btn--primary';
    newBtn.textContent = '+ Новый проект';
    bar.append(statusSel, search, newBtn);
    body.appendChild(bar);

    const cards = document.createElement('div');
    cards.className = 'stat-cards';
    const listCard = document.createElement('div');
    listCard.className = 'card';
    body.append(cards, listCard);

    statusSel.addEventListener('change', () => { filt.status = statusSel.value; draw(); });
    search.addEventListener('input', debounce(() => { filt.q = search.value.trim(); draw(); }, 300));
    newBtn.addEventListener('click', () => openProjectModal(null, () => draw()));

    async function draw() {
      const qs = new URLSearchParams();
      if (filt.status) qs.set('status', filt.status);
      if (filt.q) qs.set('q', filt.q);
      let rows;
      try { rows = await api('/api/install/projects?' + qs); }
      catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); return; }

      const cnt = (s) => rows.filter((r) => r.status === s).length;
      const workRows = rows.filter((r) => r.status === 'work');
      const sum = (list, key) => list.reduce((s, r) => s + (r[key] || 0), 0);
      cards.innerHTML = '';
      cards.append(
        statCard('Планируется', String(cnt('plan')), 'объектов', 'var(--blue)'),
        statCard('В работе', String(cnt('work')), fmtMoney(sum(workRows, 'total_client')) + ' в сметах', 'var(--yellow)'),
        statCard('Сдано', String(cnt('done')), 'объектов', 'var(--ok)'),
        statCard('Смета в работе', fmtMoney(sum(workRows, 'total_client')), 'сумма для клиентов', 'var(--white)'),
        statCard('Прибыль в работе', fmtMoney(sum(workRows, 'total_profit')), 'смета − закупка', 'var(--red)'),
      );

      listCard.innerHTML = '<div class="card__title">Монтажные проекты</div>';
      if (!rows.length) {
        listCard.appendChild(noteEl('Проектов нет. Нажмите «+ Новый проект», чтобы создать объект (видеонаблюдение или электромонтаж) и собрать смету.'));
        return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'table';
      tbl.innerHTML = '<thead><tr><th>Проект</th><th>Клиент</th><th>Адрес</th><th>Статус</th><th>Смета</th><th>Расход</th><th>Прибыль</th><th>Обновлён</th></tr></thead><tbody></tbody>';
      const tb = tbl.querySelector('tbody');
      rows.forEach((r) => {
        const tr = document.createElement('tr');
        tr.title = 'Открыть проект и смету';
        const nameTd = document.createElement('td');
        const strong = document.createElement('div');
        strong.className = 'table__main';
        strong.textContent = r.title;
        nameTd.appendChild(strong);
        nameTd.appendChild(pillEl(KIND_NAME[r.kind] || r.kind, 'pill--kind-' + r.kind));
        tr.appendChild(nameTd);

        const clientTd = document.createElement('td');
        clientTd.className = 'table__muted';
        clientTd.textContent = r.client_name || '—';
        tr.appendChild(clientTd);

        const addrTd = document.createElement('td');
        addrTd.className = 'table__muted';
        addrTd.textContent = r.address || '—';
        tr.appendChild(addrTd);

        const stTd = document.createElement('td');
        const meta = STATUS_META[r.status] || { name: r.status, color: '#8a8a92' };
        stTd.appendChild(pillEl(meta.name, 'pill--status-' + r.status));
        tr.appendChild(stTd);

        const client = document.createElement('td');
        client.className = 'table__mono';
        client.textContent = fmtMoney(r.total_client);
        tr.appendChild(client);

        const cost = document.createElement('td');
        cost.className = 'table__mono table__muted';
        cost.textContent = fmtMoney(r.total_cost);
        tr.appendChild(cost);

        const profit = document.createElement('td');
        profit.className = 'table__mono ' + (r.total_profit >= 0 ? 'money-in' : 'money-out');
        profit.textContent = fmtMoney(r.total_profit);
        tr.appendChild(profit);

        const upd = document.createElement('td');
        upd.className = 'table__muted';
        upd.textContent = fmtDate(r.updated_at);
        tr.appendChild(upd);

        tr.addEventListener('click', () => { state.installOpenId = r.id; renderTab('install'); });
        tb.appendChild(tr);
      });
      wrap.appendChild(tbl);
      listCard.appendChild(wrap);
    }

    await draw();
  }

  /* ------------- карточка проекта: смета и итоги ------------- */

  async function renderInstallProject(body, id) {
    body.innerHTML = '<p class="empty-note">Загрузка…</p>';
    let p;
    try {
      p = await api('/api/install/projects/' + id);
    } catch (e) {
      state.installOpenId = null;
      if (e.message !== 'unauthorized') toast('Проект не найден', true);
      return renderInstallTab(body);
    }
    body.innerHTML = '';
    const refresh = () => renderTab('install');

    /* — шапка — */
    const head = document.createElement('div');
    head.className = 'card';
    const back = document.createElement('button');
    back.className = 'btn btn--ghost btn--sm';
    back.textContent = '← Все проекты';
    back.addEventListener('click', () => { state.installOpenId = null; renderTab('install'); });
    head.appendChild(back);

    const top = document.createElement('div');
    top.className = 'install-head__top';
    const h = document.createElement('h2');
    h.className = 'install-head__title';
    h.textContent = p.title;
    top.appendChild(h);
    top.appendChild(pillEl(KIND_NAME[p.kind] || p.kind, 'pill--kind-' + p.kind));
    const stMeta = STATUS_META[p.status] || { name: p.status };
    top.appendChild(pillEl(stMeta.name, 'pill--status-' + p.status));
    head.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'install-head__meta';
    const metaItem = (label, val) => {
      const d = document.createElement('div');
      d.innerHTML = '<span class="install-head__label"></span><span class="install-head__value"></span>';
      d.querySelector('.install-head__label').textContent = label;
      d.querySelector('.install-head__value').textContent = val || '—';
      return d;
    };
    meta.append(
      metaItem('Заказчик', p.client_name ? p.client_name + (p.client_phone ? ' · ' + p.client_phone : '') : ''),
      metaItem('Адрес', p.address),
      metaItem('Сроки', [p.start_date, p.end_date].filter(Boolean).join(' → ')),
      metaItem('Ответственный', p.created_by_name),
      metaItem('Комментарий', p.comment),
    );
    head.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const stSel = makeSelect(INSTALL_STATUSES.map((s) => [s.id, s.name]), p.status);
    stSel.title = 'Сменить статус';
    stSel.addEventListener('change', async () => {
      try { await api('/api/install/projects/' + p.id, { method: 'PATCH', body: { status: stSel.value } }); toast('Статус обновлён'); refresh(); }
      catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });
    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn--ghost btn--sm';
    editBtn.textContent = '✎ Редактировать';
    editBtn.addEventListener('click', () => openProjectModal(p, refresh));
    const csvBtn = document.createElement('button');
    csvBtn.className = 'btn btn--ghost btn--sm';
    csvBtn.textContent = 'Скачать смету CSV';
    csvBtn.addEventListener('click', () => downloadCsv(`/api/install/projects/${p.id}/export.csv`, `smeta-${p.id}.csv`));

    const incomeBtn = document.createElement('button');
    incomeBtn.className = 'btn btn--primary btn--sm';
    incomeBtn.textContent = '＋ Приход по смете (' + fmtMoney(p.totals.total_client) + ')';
    incomeBtn.addEventListener('click', async () => {
      if (!p.totals.total_client) return toast('Смета пуста — добавьте позиции', true);
      try {
        await api('/api/finance/transactions', { method: 'POST', body: {
          type: 'income', category: 'Монтаж', amount: p.totals.total_client, date: isoToday(),
          project_id: p.id, comment: 'Приход по смете: ' + p.title,
        }});
        toast('Приход записан в бухгалтерию');
        refresh();
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });
    const expenseBtn = document.createElement('button');
    expenseBtn.className = 'btn btn--ghost btn--sm';
    expenseBtn.textContent = '－ Расход по смете (' + fmtMoney(p.totals.total_cost) + ')';
    expenseBtn.addEventListener('click', async () => {
      if (!p.totals.total_cost) return toast('Закупка по смете нулевая', true);
      try {
        await api('/api/finance/transactions', { method: 'POST', body: {
          type: 'expense', category: 'Запчасти и материалы', amount: p.totals.total_cost, date: isoToday(),
          project_id: p.id, comment: 'Закупка по смете: ' + p.title,
        }});
        toast('Расход записан в бухгалтерию');
        refresh();
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });
    actions.append(stSel, editBtn, csvBtn, incomeBtn, expenseBtn);
    if (isAdmin()) {
      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn--danger btn--sm';
      delBtn.textContent = '🗑 Удалить проект';
      delBtn.addEventListener('click', async () => {
        if (!confirm('Удалить проект «' + p.title + '» со всеми позициями сметы?')) return;
        try {
          await api('/api/install/projects/' + p.id, { method: 'DELETE' });
          toast('Проект удалён');
          state.installOpenId = null;
          renderTab('install');
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      actions.appendChild(delBtn);
    }
    head.appendChild(actions);
    body.appendChild(head);

    /* — итоги — */
    const cards = document.createElement('div');
    cards.className = 'stat-cards';
    cards.append(
      statCard('Смета для клиента', fmtMoney(p.totals.total_client), 'материалы + работы', 'var(--yellow)'),
      statCard('Наш расход', fmtMoney(p.totals.total_cost), 'закупка по позициям', 'var(--red)'),
      statCard('Работы', fmtMoney(p.totals.total_work), 'стоимость монтажа', 'var(--blue)'),
      statCard('Прибыль', fmtMoney(p.totals.total_profit), 'смета − закупка', p.totals.total_profit >= 0 ? 'var(--ok)' : 'var(--red)'),
      statCard('Позиций', String(p.totals.items_count), 'в смете', 'var(--white)'),
    );
    body.appendChild(cards);

    /* — смета — */
    const estCard = document.createElement('div');
    estCard.className = 'card';
    const estTitle = document.createElement('div');
    estTitle.className = 'card__title';
    estTitle.textContent = 'Смета';
    const addPos = document.createElement('button');
    addPos.className = 'btn btn--primary btn--sm';
    addPos.textContent = '+ Позиция';
    addPos.style.float = 'right';
    addPos.addEventListener('click', () => openItemModal(p, refresh));
    estTitle.appendChild(addPos);
    estCard.appendChild(estTitle);
    drawEstimate(estCard, p, refresh);
    body.appendChild(estCard);

    /* — движения по бухгалтерии — */
    const trCard = document.createElement('div');
    trCard.className = 'card';
    trCard.innerHTML = '<div class="card__title">Движения по бухгалтерии</div>';
    if (!p.transactions.length) {
      trCard.appendChild(noteEl('Операций по проекту нет. Кнопки «Приход/Расход по смете» выше перенесут итоги сметы в бухгалтерию.'));
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'table';
      tbl.innerHTML = '<thead><tr><th>Дата</th><th>Тип</th><th>Категория</th><th>Сумма</th><th>Комментарий</th></tr></thead><tbody></tbody>';
      const tb = tbl.querySelector('tbody');
      p.transactions.forEach((t) => {
        const tr = document.createElement('tr');
        tr.innerHTML = '<td class="table__mono"></td><td></td><td class="table__main"></td><td class="table__mono"></td><td class="table__muted"></td>';
        tr.children[0].textContent = t.date;
        tr.children[1].appendChild(pillEl(t.type === 'income' ? 'Приход' : 'Расход', t.type === 'income' ? 'pill--in' : 'pill--out'));
        tr.children[2].textContent = t.category || '—';
        const amt = tr.children[3];
        amt.textContent = (t.type === 'income' ? '+' : '−') + fmtMoney(t.amount);
        amt.classList.add(t.type === 'income' ? 'money-in' : 'money-out');
        tr.children[4].textContent = t.comment || '—';
        tb.appendChild(tr);
      });
      wrap.appendChild(tbl);
      trCard.appendChild(wrap);
    }
    body.appendChild(trCard);
  }

  /** Таблица сметы: секции, редактирование цен на месте, итоги. */
  function drawEstimate(card, p, refresh) {
    const items = p.items || [];
    const secList = document.createElement('datalist');
    secList.id = 'instSections';
    const sections = [...new Set(items.map((i) => i.section).filter(Boolean))];
    sections.forEach((s) => {
      const o = document.createElement('option');
      o.value = s;
      secList.appendChild(o);
    });
    card.appendChild(secList);

    if (!items.length) {
      card.appendChild(noteEl('Смета пуста. Нажмите «+ Позиция» — можно выбрать типовую позицию из справочника или вписать свою.'));
      return;
    }

    // группировка по секциям (порядок первого появления)
    const groups = new Map();
    items.forEach((it) => {
      const key = it.section || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(it);
    });

    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const tbl = document.createElement('table');
    tbl.className = 'table est';
    tbl.innerHTML = `<thead><tr>
      <th>Раздел</th><th>Наименование</th><th>Ед.</th><th>Кол-во</th>
      <th>Закупка</th><th>Продажа</th><th>Работа</th><th>Итого клиенту</th><th></th>
    </tr></thead><tbody></tbody><tfoot></tfoot>`;
    const tb = tbl.querySelector('tbody');

    const patchItem = async (it, field, value) => {
      try {
        await api('/api/install/items/' + it.id, { method: 'PATCH', body: { [field]: value } });
        refresh();
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); refresh(); }
    };

    const mkInput = (cls, value, type) => {
      const inp = document.createElement('input');
      inp.className = 'cell-in' + (cls ? ' ' + cls : '');
      if (type) inp.type = type;
      inp.value = value;
      return inp;
    };

    groups.forEach((list, section) => {
      // строка-заголовок секции
      const secCost = list.reduce((s, it) => s + it.qty * it.price_cost, 0);
      const secClient = list.reduce((s, it) => s + it.qty * (it.price_sell + it.price_work), 0);
      const secTr = document.createElement('tr');
      secTr.className = 'est-section';
      secTr.innerHTML = '<td colspan="5"></td><td colspan="3" class="est-sec-sum"></td><td></td>';
      secTr.children[0].textContent = section || 'Без раздела';
      secTr.children[1].textContent = `закупка ${fmtMoney(secCost)} · клиент ${fmtMoney(secClient)}`;
      tb.appendChild(secTr);

      list.forEach((it) => {
        const tr = document.createElement('tr');

        const secInp = mkInput('cell-in--sect', it.section);
        secInp.setAttribute('list', 'instSections');
        secInp.title = 'Раздел (сгруппирует позиции)';
        secInp.addEventListener('change', () => patchItem(it, 'section', secInp.value.trim()));
        tr.appendChild(wrapCell(secInp));

        const nameInp = mkInput('cell-in--name', it.name);
        nameInp.addEventListener('change', () => patchItem(it, 'name', nameInp.value.trim()));
        tr.appendChild(wrapCell(nameInp));

        const unitInp = mkInput('cell-in--unit', it.unit);
        unitInp.addEventListener('change', () => patchItem(it, 'unit', unitInp.value.trim() || 'шт'));
        tr.appendChild(wrapCell(unitInp));

        const qtyInp = mkInput('cell-in--num', it.qty, 'number');
        qtyInp.min = '0'; qtyInp.step = 'any';
        qtyInp.addEventListener('change', () => patchItem(it, 'qty', Number(qtyInp.value)));
        tr.appendChild(wrapCell(qtyInp));

        const costInp = mkInput('cell-in--num', it.price_cost, 'number');
        costInp.min = '0'; costInp.step = '1';
        costInp.title = 'Закупочная цена (наш расход)';
        costInp.addEventListener('change', () => patchItem(it, 'price_cost', Math.round(Number(costInp.value))));
        tr.appendChild(wrapCell(costInp));

        const sellInp = mkInput('cell-in--num', it.price_sell, 'number');
        sellInp.min = '0'; sellInp.step = '1';
        sellInp.title = 'Продажная цена материалов';
        sellInp.addEventListener('change', () => patchItem(it, 'price_sell', Math.round(Number(sellInp.value))));
        tr.appendChild(wrapCell(sellInp));

        const workInp = mkInput('cell-in--num', it.price_work, 'number');
        workInp.min = '0'; workInp.step = '1';
        workInp.title = 'Стоимость работ за единицу';
        workInp.addEventListener('change', () => patchItem(it, 'price_work', Math.round(Number(workInp.value))));
        tr.appendChild(wrapCell(workInp));

        const totalTd = document.createElement('td');
        totalTd.className = 'est-total';
        totalTd.textContent = fmtMoney(it.qty * (it.price_sell + it.price_work));
        tr.appendChild(totalTd);

        const delTd = document.createElement('td');
        const del = document.createElement('button');
        del.className = 'icon-btn';
        del.textContent = '✕';
        del.title = 'Удалить позицию';
        del.addEventListener('click', async () => {
          if (!confirm('Удалить позицию «' + it.name + '»?')) return;
          try { await api('/api/install/items/' + it.id, { method: 'DELETE' }); refresh(); }
          catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        delTd.appendChild(del);
        tr.appendChild(delTd);

        tb.appendChild(tr);
      });
    });

    const tf = tbl.querySelector('tfoot');
    const ftr = document.createElement('tr');
    ftr.className = 'est-foot';
    ftr.innerHTML = `<td colspan="7">ИТОГО · ${p.totals.items_count} поз. · закупка ${fmtMoney(p.totals.total_cost)} · прибыль ${fmtMoney(p.totals.total_profit)}</td>
      <td class="est-total">${fmtMoney(p.totals.total_client)}</td><td></td>`;
    tf.appendChild(ftr);

    wrap.appendChild(tbl);
    card.appendChild(wrap);
  }

  function wrapCell(el) {
    const td = document.createElement('td');
    td.appendChild(el);
    return td;
  }

  function openItemModal(project, onSaved) {
    openModal('Новая позиция сметы', async (m, close) => {
      // справочник (лениво)
      if (!state.catalogCache) {
        try { state.catalogCache = await api('/api/install/catalog'); } catch { state.catalogCache = []; }
      }
      const grid = document.createElement('div');
      grid.className = 'grid-2';

      const fromF = modalField(grid, 'Из справочника');
      const fromSel = document.createElement('select');
      fromSel.innerHTML = '<option value="">— своя позиция —</option>';
      const bySection = new Map();
      state.catalogCache.forEach((c) => {
        if (!bySection.has(c.section)) bySection.set(c.section, []);
        bySection.get(c.section).push(c);
      });
      bySection.forEach((list, section) => {
        const og = document.createElement('optgroup');
        og.label = section || 'Прочее';
        list.forEach((c) => {
          const o = document.createElement('option');
          o.value = c.id;
          const price = c.kind === 'work' ? c.price_work : (c.price_sell || c.price_cost);
          o.textContent = c.name + (price ? ` (${price} ₽)` : '');
          og.appendChild(o);
        });
        fromSel.appendChild(og);
      });
      fromF.appendChild(fromSel);

      const nameF = modalField(grid, 'Наименование *');
      const nameInp = document.createElement('input');
      nameInp.placeholder = 'например, Монтаж камеры';
      nameF.appendChild(nameInp);

      const secF = modalField(grid, 'Раздел');
      const secInp = document.createElement('input');
      secInp.setAttribute('list', 'instSections');
      secInp.placeholder = 'например, Работы';
      secF.appendChild(secInp);

      const unitF = modalField(grid, 'Единица');
      const unitInp = document.createElement('input');
      unitInp.value = 'шт';
      unitF.appendChild(unitInp);

      const qtyF = modalField(grid, 'Количество');
      const qtyInp = document.createElement('input');
      qtyInp.type = 'number'; qtyInp.min = '0'; qtyInp.step = 'any'; qtyInp.value = '1';
      qtyF.appendChild(qtyInp);

      const costF = modalField(grid, 'Закупка, ₽');
      const costInp = document.createElement('input');
      costInp.type = 'number'; costInp.min = '0'; costInp.step = '1'; costInp.value = '0';
      costInp.title = 'Наш расход за единицу';
      costF.appendChild(costInp);

      const sellF = modalField(grid, 'Продажа материалов, ₽');
      const sellInp = document.createElement('input');
      sellInp.type = 'number'; sellInp.min = '0'; sellInp.step = '1'; sellInp.value = '0';
      sellInp.title = 'Цена материалов для клиента за единицу';
      sellF.appendChild(sellInp);

      const workF = modalField(grid, 'Работа, ₽');
      const workInp = document.createElement('input');
      workInp.type = 'number'; workInp.min = '0'; workInp.step = '1'; workInp.value = '0';
      workInp.title = 'Стоимость работ за единицу';
      workF.appendChild(workInp);

      fromSel.addEventListener('change', () => {
        const c = state.catalogCache.find((x) => String(x.id) === fromSel.value);
        if (!c) return;
        nameInp.value = c.name;
        secInp.value = c.section;
        unitInp.value = c.unit;
        costInp.value = c.price_cost;
        sellInp.value = c.price_sell;
        workInp.value = c.price_work;
      });

      m.appendChild(grid);

      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'Добавить в смету';
      btn.addEventListener('click', async () => {
        const payload = {
          name: nameInp.value.trim(),
          section: secInp.value.trim(),
          unit: unitInp.value.trim() || 'шт',
          qty: Number(qtyInp.value),
          price_cost: Math.round(Number(costInp.value)),
          price_sell: Math.round(Number(sellInp.value)),
          price_work: Math.round(Number(workInp.value)),
        };
        if (!payload.name) return toast('Укажите наименование', true);
        if (!(payload.qty > 0)) return toast('Количество должно быть больше нуля', true);
        try {
          await api(`/api/install/projects/${project.id}/items`, { method: 'POST', body: payload });
          close();
          toast('Позиция добавлена');
          onSaved();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      m.appendChild(btn);
    });
  }

  /* ---------------------- СПРАВОЧНИК СМЕТ ---------------------- */

  function openCatalogModal(row, onSaved) {
    openModal(row ? 'Позиция справочника' : 'Новая позиция справочника', (m, close) => {
      const grid = document.createElement('div');
      grid.className = 'grid-2';

      const kindF = modalField(grid, 'Тип');
      const kindSel = makeSelect([['material', 'Материал (закупка/продажа)'], ['work', 'Работа (цена за единицу)']], row ? row.kind : 'material');
      kindF.appendChild(kindSel);

      const secF = modalField(grid, 'Раздел');
      const secInp = document.createElement('input');
      secInp.placeholder = 'например, Электромонтаж — работы';
      secInp.value = row ? row.section : '';
      secF.appendChild(secInp);

      const nameF = modalField(grid, 'Наименование *');
      const nameInp = document.createElement('input');
      nameInp.value = row ? row.name : '';
      nameF.appendChild(nameInp);

      const unitF = modalField(grid, 'Единица');
      const unitInp = document.createElement('input');
      unitInp.value = row ? row.unit : 'шт';
      unitF.appendChild(unitInp);

      const costF = modalField(grid, 'Закупка, ₽');
      const costInp = document.createElement('input');
      costInp.type = 'number'; costInp.min = '0'; costInp.step = '1';
      costInp.value = row ? row.price_cost : 0;
      costF.appendChild(costInp);

      const sellF = modalField(grid, 'Продажа, ₽');
      const sellInp = document.createElement('input');
      sellInp.type = 'number'; sellInp.min = '0'; sellInp.step = '1';
      sellInp.value = row ? row.price_sell : 0;
      sellF.appendChild(sellInp);

      const workF = modalField(grid, 'Работа, ₽');
      const workInp = document.createElement('input');
      workInp.type = 'number'; workInp.min = '0'; workInp.step = '1';
      workInp.value = row ? row.price_work : 0;
      workF.appendChild(workInp);

      m.appendChild(grid);

      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'Сохранить';
      btn.addEventListener('click', async () => {
        const payload = {
          kind: kindSel.value,
          section: secInp.value.trim(),
          name: nameInp.value.trim(),
          unit: unitInp.value.trim() || 'шт',
          price_cost: Math.round(Number(costInp.value)),
          price_sell: Math.round(Number(sellInp.value)),
          price_work: Math.round(Number(workInp.value)),
        };
        if (!payload.name) return toast('Укажите наименование', true);
        try {
          if (row) await api('/api/install/catalog/' + row.id, { method: 'PATCH', body: payload });
          else await api('/api/install/catalog', { method: 'POST', body: payload });
          state.catalogCache = null; // сбросить кэш
          close();
          toast('Сохранено');
          onSaved();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      m.appendChild(btn);
    });
  }

  async function renderCatalogTab(body) {
    body.innerHTML = '';
    const filt = state.catalogFilter;

    const bar = document.createElement('div');
    bar.className = 'toolbar';
    const kindSel = makeSelect([
      ['', 'Все позиции'], ['material', 'Материалы'], ['work', 'Работы'],
    ], filt.kind);
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'toolbar__search';
    search.placeholder = 'Поиск по справочнику…';
    search.value = filt.q;
    const newBtn = document.createElement('button');
    newBtn.className = 'btn btn--primary';
    newBtn.textContent = '+ Позиция';
    bar.append(kindSel, search, newBtn);
    body.appendChild(bar);

    const hint = document.createElement('p');
    hint.className = 'empty-note';
    hint.textContent = 'Справочник питает конструктор смет: при добавлении позиции в проект выберите нужную строку — цены и единицы подставятся автоматически.';
    body.appendChild(hint);

    const listCard = document.createElement('div');
    listCard.className = 'card';
    body.appendChild(listCard);

    kindSel.addEventListener('change', () => { filt.kind = kindSel.value; draw(); });
    search.addEventListener('input', debounce(() => { filt.q = search.value.trim(); draw(); }, 300));
    newBtn.addEventListener('click', () => openCatalogModal(null, () => draw()));

    async function draw() {
      const qs = new URLSearchParams();
      if (filt.kind) qs.set('kind', filt.kind);
      if (filt.q) qs.set('q', filt.q);
      let rows;
      try { rows = await api('/api/install/catalog?' + qs); }
      catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); return; }

      listCard.innerHTML = '<div class="card__title">Справочник смет</div>';
      if (!rows.length) {
        listCard.appendChild(noteEl('Ничего не найдено.'));
        return;
      }
      const groups = new Map();
      rows.forEach((r) => {
        const key = r.section || '';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      });

      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'table';
      tbl.innerHTML = '<thead><tr><th>Наименование</th><th>Тип</th><th>Ед.</th><th>Закупка</th><th>Продажа</th><th>Работа</th><th></th></tr></thead><tbody></tbody>';
      const tb = tbl.querySelector('tbody');

      groups.forEach((list, section) => {
        const secTr = document.createElement('tr');
        secTr.className = 'est-section';
        secTr.innerHTML = '<td colspan="7"></td>';
        secTr.children[0].textContent = section || 'Прочее';
        tb.appendChild(secTr);

        list.forEach((r) => {
          const tr = document.createElement('tr');
          const nameTd = document.createElement('td');
          nameTd.className = 'table__main';
          nameTd.textContent = r.name;
          tr.appendChild(nameTd);

          const kindTd = document.createElement('td');
          kindTd.appendChild(pillEl(r.kind === 'work' ? 'Работа' : 'Материал', r.kind === 'work' ? 'pill--work' : 'pill--mat'));
          tr.appendChild(kindTd);

          const unitTd = document.createElement('td');
          unitTd.className = 'table__muted';
          unitTd.textContent = r.unit;
          tr.appendChild(unitTd);

          [['price_cost', 'table__muted'], ['price_sell', ''], ['price_work', '']].forEach(([key, cls]) => {
            const td = document.createElement('td');
            td.className = 'table__mono ' + cls;
            td.textContent = r[key] ? fmtMoney(r[key]) : '—';
            tr.appendChild(td);
          });

          const acts = document.createElement('td');
          acts.className = 'row-actions';
          const edit = document.createElement('button');
          edit.className = 'btn btn--ghost btn--sm';
          edit.textContent = 'Изменить';
          edit.addEventListener('click', () => openCatalogModal(r, () => draw()));
          acts.appendChild(edit);
          if (isAdmin()) {
            const del = document.createElement('button');
            del.className = 'btn btn--danger btn--sm';
            del.textContent = 'Удалить';
            del.addEventListener('click', async () => {
              if (!confirm('Удалить «' + r.name + '» из справочника?')) return;
              try {
                await api('/api/install/catalog/' + r.id, { method: 'DELETE' });
                state.catalogCache = null;
                toast('Удалено');
                draw();
              } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
            });
            acts.appendChild(del);
          }
          tr.appendChild(acts);
          tb.appendChild(tr);
        });
      });
      wrap.appendChild(tbl);
      listCard.appendChild(wrap);
    }

    await draw();
  }

  /* ======================================================================
     ЧАТ СОТРУДНИКОВ
     ====================================================================== */
  const CHAT_MIME_OK = [
    'image/png', 'image/jpeg', 'image/gif', 'image/webp',
    'application/pdf', 'text/plain', 'text/csv',
    'application/zip', 'application/x-zip-compressed',
    'application/msword', 'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ];
  const CHAT_EMOJI = [
    '😀', '😁', '😂', '🤣', '😊', '😉', '😍', '😎',
    '🤩', '🥳', '😏', '😢', '😭', '😡', '🥺', '😱',
    '🤔', '🙃', '😴', '🤝', '👍', '👎', '👌', '✌️',
    '🤞', '👏', '🙏', '💪', '🔥', '✅', '❌', '⚠️',
    '💡', '🎉', '🎯', '📌', '📎', '⏰', '☎️', '🖥️',
    '🔧', '🧹', '🧰', '📦', '✍️', '📝', '⭐', '❤️',
  ];
  const AVATAR_COLORS = ['#f78cf5', '#3b82f6', '#ffe800', '#3ddc84'];

  const fileToBase64 = (f) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] || '');
    r.onerror = () => rej(new Error('Не удалось прочитать файл'));
    r.readAsDataURL(f);
  });

  function fmtChatTime(s) {
    const d = new Date(String(s || '').replace(' ', 'T'));
    if (isNaN(d)) return '';
    const pad = (n) => String(n).padStart(2, '0');
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (d.toDateString() === new Date().toDateString()) return hm;
    return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + ' ' + hm;
  }

  function fmtFileSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' Б';
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' КБ';
    return (n / (1024 * 1024)).toFixed(1).replace('.', ',') + ' МБ';
  }

  function nameHash(n) {
    let h = 0;
    for (const c of String(n)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h;
  }

  function initials(name) {
    return String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase();
  }

  /** Лёгкая разметка: **жирный**, *курсив*, ~~зачёркнутый~~, `код`,
   *  строки «> цитата», ссылки, переносы строк. Сначала экранирование. */
  const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  function renderRich(text) {
    let s = esc(String(text || ''));
    s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<i>$2</i>');
    s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
    // соседние строки «> …» склеиваются в ОДИН блок цитаты
    s = s.replace(/(^|\n)((?:&gt;[^\n]*\n?)+)/g, (m0, sep, block) => {
      const inner = block.replace(/\n+$/, '').split('\n')
        .map((l) => l.replace(/^&gt; ?/, '')).join('<br>');
      return sep + '<blockquote>' + inner + '</blockquote>';
    });
    s = s.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    // @упоминания сотрудников — одним проходом (без вложенных span)
    const names = (state.chatMembers || []).map((m) => m.name).filter(Boolean)
      .sort((a, b) => b.length - a.length);
    if (names.length) {
      const re = new RegExp('@(' + names.map(escapeRe).join('|') + ')', 'gi');
      s = s.replace(re, (m0, name) => '<span class="mention">@' + esc(name) + '</span>');
    }
    s = s.replace(/\n/g, '<br>');
    return s;
  }

  /** Вставляет цитату сообщения в композер (текстом «> **Имя** …»). */
  function chatInsertQuote(m) {
    const ta = document.querySelector('.chat__input-row .chat__input');
    if (!ta) return;
    const time = fmtChatTime(m.created_at);
    const raw = String(m.text || '').split('\n').slice(0, 6)
      .map((l) => l.replace(/^> ?/, '')).join('\n') || '[вложение]';
    const quote = '> **' + m.user_name + '** (' + time + '):\n'
      + raw.split('\n').map((l) => '> ' + l).join('\n') + '\n';
    const pos = ta.selectionStart != null ? ta.selectionStart : ta.value.length;
    const before = ta.value.slice(0, pos);
    const prefix = before && !before.endsWith('\n') ? '\n' : '';
    ta.value = before + prefix + quote + ta.value.slice(ta.selectionEnd != null ? ta.selectionEnd : pos);
    const caret = (before + prefix + quote).length;
    ta.focus();
    ta.setSelectionRange(caret, caret);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    toast('Цитата вставлена — допишите и отправьте');
  }

  function applyFormat(ta, fmt) {
    const s = ta.selectionStart;
    const e = ta.selectionEnd;
    const sel = ta.value.slice(s, e);
    const wrap = (mark, ph) => {
      const inner = sel || ph;
      ta.value = ta.value.slice(0, s) + mark + inner + mark + ta.value.slice(e);
      ta.focus();
      ta.setSelectionRange(s + mark.length, s + mark.length + inner.length);
    };
    if (fmt === 'bold') wrap('**', 'жирный');
    else if (fmt === 'italic') wrap('*', 'курсив');
    else if (fmt === 'strike') wrap('~~', 'зачёркнутый');
    else if (fmt === 'code') wrap('`', 'код');
    else if (fmt === 'quote') {
      const inner = sel || 'текст цитаты';
      const q = inner.split('\n').map((l) => '> ' + l).join('\n');
      ta.value = ta.value.slice(0, s) + q + ta.value.slice(e);
      ta.focus();
      ta.setSelectionRange(s, s + q.length);
    }
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Вложение → objectURL (с Bearer-заголовком; кэшируется на сессию). */
  async function chatAttachmentUrl(id) {
    if (state.chatBlobUrls.has(id)) return state.chatBlobUrls.get(id);
    try {
      const r = await fetch('/api/chat/attachments/' + id, { headers: { Authorization: 'Bearer ' + token } });
      if (!r.ok) return null;
      const url = URL.createObjectURL(await r.blob());
      state.chatBlobUrls.set(id, url);
      return url;
    } catch { return null; }
  }

  function chatDownload(att) {
    chatAttachmentUrl(att.id).then((url) => {
      if (!url) return toast('Файл недоступен', true);
      const a = document.createElement('a');
      a.href = url;
      a.download = att.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
  }

  function chatMessageEl(m, listEl, prev) {
    const chat = state.chat;
    const own = state.user && m.user_id === state.user.id;
    const canDelete = own || (state.user && state.user.role === 'admin');
    const t = new Date(String(m.created_at).replace(' ', 'T'));
    const pt = prev ? new Date(String(prev.created_at).replace(' ', 'T')) : null;
    const grouped = !!(prev && prev.user_id === m.user_id && !isNaN(t) && pt && !isNaN(pt) && t - pt < 5 * 60000);

    const el = document.createElement('div');
    el.className = 'msg' + (own ? ' is-own' : '') + (grouped ? ' is-grouped' : '');
    el.dataset.id = m.id;

    const av = document.createElement('div');
    av.className = 'msg__avatar';
    if (m.avatar) {
      const avImg = document.createElement('img');
      avImg.src = '/api/users/' + m.user_id + '/avatar?v=' + encodeURIComponent(m.avatar);
      avImg.alt = '';
      av.appendChild(avImg);
    } else {
      av.textContent = initials(m.user_name);
      av.style.color = AVATAR_COLORS[nameHash(m.user_name) % AVATAR_COLORS.length];
    }
    av.title = m.user_name;

    const wrapEl = document.createElement('div');
    wrapEl.className = 'msg__wrap';

    const bodyEl = document.createElement('div');
    bodyEl.className = 'msg__body';

    if (!grouped) {
      const head = document.createElement('div');
      head.className = 'msg__head';
      const author = document.createElement('span');
      author.className = 'msg__author';
      author.textContent = m.user_name + (m.is_admin ? ' · админ' : '');
      const time = document.createElement('span');
      time.className = 'msg__time';
      time.textContent = fmtChatTime(m.created_at);
      head.append(author, time);
      if (m.edited) {
        const ed = document.createElement('span');
        ed.className = 'msg__edited';
        ed.textContent = 'изменено';
        ed.title = 'Изменено: ' + fmtChatTime(m.edited_at);
        head.appendChild(ed);
      }
      bodyEl.appendChild(head);
    }

    if (chat.editingId === m.id) {
      const edit = document.createElement('div');
      edit.className = 'msg__edit';
      const eta = document.createElement('textarea');
      eta.className = 'chat__input';
      eta.value = m.text;
      const row = document.createElement('div');
      row.className = 'msg__edit-row';
      const save = document.createElement('button');
      save.className = 'btn btn--primary btn--sm';
      save.textContent = 'Сохранить';
      save.addEventListener('click', async () => {
        try {
          const upd = await api('/api/chat/messages/' + m.id, { method: 'PATCH', body: { text: eta.value } });
          Object.assign(m, upd);
          chat.editingId = null;
          renderChatList(listEl);
          toast('Сообщение обновлено');
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      const cancel = document.createElement('button');
      cancel.className = 'btn btn--ghost btn--sm';
      cancel.textContent = 'Отмена';
      cancel.addEventListener('click', () => { chat.editingId = null; renderChatList(listEl); });
      row.append(save, cancel);
      edit.append(eta, row);
      bodyEl.appendChild(edit);
    } else {
      if (m.text) {
        const textEl = document.createElement('div');
        textEl.className = 'msg__text';
        textEl.innerHTML = renderRich(m.text);
        bodyEl.appendChild(textEl);
      }
      if (m.attachments && m.attachments.length) {
        const filesEl = document.createElement('div');
        filesEl.className = 'msg__files';
        m.attachments.forEach((a) => {
          if (String(a.mime).startsWith('image/')) {
            const holder = document.createElement('span');
            holder.className = 'msg__img-holder';
            holder.title = a.filename + ' — клик, чтобы скачать';
            const img = document.createElement('img');
            img.className = 'msg__img';
            img.alt = a.filename;
            holder.appendChild(img);
            holder.addEventListener('click', () => chatDownload(a));
            filesEl.appendChild(holder);
            chatAttachmentUrl(a.id).then((u) => { if (u && img.isConnected) img.src = u; });
          } else {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'msg__file';
            chip.title = 'Скачать: ' + a.filename;
            chip.innerHTML = '<span aria-hidden="true">📄</span><span class="msg__file-name"></span><span class="msg__file-size"></span>';
            chip.querySelector('.msg__file-name').textContent = a.filename;
            chip.querySelector('.msg__file-size').textContent = fmtFileSize(a.size);
            chip.addEventListener('click', () => chatDownload(a));
            filesEl.appendChild(chip);
          }
        });
        bodyEl.appendChild(filesEl);
      }

      const actions = document.createElement('div');
      actions.className = 'msg__actions';
      const quoteBtn = document.createElement('button');
      quoteBtn.type = 'button';
      quoteBtn.className = 'msg__action';
      quoteBtn.textContent = 'Цитировать';
      quoteBtn.addEventListener('click', () => chatInsertQuote(m));
      actions.appendChild(quoteBtn);
      if (own) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'msg__action';
        editBtn.textContent = 'Изменить';
        editBtn.addEventListener('click', () => { chat.editingId = m.id; renderChatList(listEl); });
        actions.appendChild(editBtn);
      }
      if (canDelete) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'msg__action';
        delBtn.textContent = 'Удалить';
        delBtn.addEventListener('click', async () => {
          if (!confirm('Удалить сообщение?')) return;
          try {
            await api('/api/chat/messages/' + m.id, { method: 'DELETE' });
            chat.messages = chat.messages.filter((x) => x.id !== m.id);
            renderChatList(listEl);
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        actions.appendChild(delBtn);
      }
      bodyEl.appendChild(actions);
    }

    wrapEl.appendChild(bodyEl);
    el.append(av, wrapEl);
    return el;
  }

  function renderChatList(listEl) {
    const chat = state.chat;
    listEl.innerHTML = '';
    if (chat.hasMore) {
      const older = document.createElement('button');
      older.type = 'button';
      older.className = 'btn btn--ghost btn--sm chat__older';
      older.textContent = '↑ Показать ранее';
      older.addEventListener('click', async () => {
        const first = chat.messages[0];
        if (!first) return;
        older.disabled = true;
        const h = listEl.scrollHeight;
        const top = listEl.scrollTop;
        try {
          const data = await api('/api/chat/messages?before=' + first.id + '&limit=50');
          chat.messages = [...data.messages, ...chat.messages];
          chat.hasMore = data.has_more;
          renderChatList(listEl);
          listEl.scrollTop = top + (listEl.scrollHeight - h);
        } catch (e) {
          older.disabled = false;
          if (e.message !== 'unauthorized') toast(e.message, true);
        }
      });
      listEl.appendChild(older);
    }
    if (!chat.messages.length) {
      listEl.appendChild(noteEl('Пока сообщений нет. Напишите первым — история сохраняется для всех сотрудников.'));
      return;
    }
    chat.messages.forEach((m, i) => {
      listEl.appendChild(chatMessageEl(m, listEl, i > 0 ? chat.messages[i - 1] : null));
    });
  }

  /* ================= ПОДДЕРЖКА: ЧАТ НА САЙТЕ ================= */
  let supportPoll = null;

  async function renderSupportTab(body) {
    if (supportPoll) { clearInterval(supportPoll); supportPoll = null; }
    body.innerHTML = '';

    // --- карточка настроек чата и автоответчика ---
    const setCard = document.createElement('div');
    setCard.className = 'card';
    setCard.innerHTML = '<div class="card__title">Настройки чата и автоответчика</div><p class="empty-note">Загрузка…</p>';
    body.appendChild(setCard);
    renderSupportSettings(setCard);

    // --- темы и переписка ---
    const grid = document.createElement('div');
    grid.className = 'support-grid';
    const listCard = document.createElement('div');
    listCard.className = 'card support-list';
    listCard.innerHTML = '<div class="card__title">Темы обращений</div>';
    const convCard = document.createElement('div');
    convCard.className = 'card support-conv';
    convCard.innerHTML = '<div class="card__title">Переписка</div><p class="empty-note">Выберите тему слева</p>';
    grid.appendChild(listCard);
    grid.appendChild(convCard);
    body.appendChild(grid);

    const chips = document.createElement('div');
    chips.className = 'filter-chips';
    listCard.appendChild(chips);
    const listBox = document.createElement('div');
    listBox.className = 'support-threads';
    listCard.appendChild(listBox);
    let filter = 'open';
    let currentId = null;
    let current = null;
    let threads = [];

    const FILTERS = [
      { id: 'open', label: 'Открытые' },
      { id: 'closed', label: 'Закрытые' },
      { id: 'all', label: 'Все' },
    ];
    FILTERS.forEach((f) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (filter === f.id ? ' is-active' : '');
      b.textContent = f.label;
      b.addEventListener('click', () => {
        filter = f.id;
        [...chips.children].forEach((c) => c.classList.toggle('is-active', c === b));
        loadList();
      });
      chips.appendChild(b);
    });

    async function loadList(silent) {
      try {
        const res = await api('/api/support/threads' + (filter === 'all' ? '' : '?status=' + filter));
        threads = res.threads || [];
        drawList();
        if (!silent && currentId && !threads.find((t) => t.id === currentId) && filter !== 'all') {
          currentId = null; current = null; drawConv();
        }
      } catch (e) {
        if (!silent && e.message !== 'unauthorized') listBox.innerHTML = '<p class="empty-note">Ошибка загрузки: ' + e.message + '</p>';
      }
    }

    function drawList() {
      listBox.innerHTML = '';
      if (!threads.length) { listBox.innerHTML = '<p class="empty-note">Обращений нет</p>'; return; }
      threads.forEach((t) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'support-thread' + (currentId === t.id ? ' is-active' : '');
        const unread = t.visitor_unread || 0;
        row.innerHTML =
          '<div class="support-thread__top"><span class="support-thread__who">' + esc(t.name || t.email || 'Гость #' + t.id) + '</span>' +
          (unread > 0 ? '<span class="chip chip--new">Новые ' + unread + '</span>' : '') +
          '<span class="support-thread__time">' + fmtDate(t.updated_at) + '</span></div>' +
          '<div class="support-thread__last">' + esc(t.last_text || '') + '</div>';
        row.addEventListener('click', () => { currentId = t.id; current = t; drawList(); loadThread(); });
        listBox.appendChild(row);
      });
    }

    let currentMsgs = [];
    async function loadThread() {
      if (!currentId) return;
      try {
        const res = await api('/api/support/threads/' + currentId);
        current = res.thread;
        currentMsgs = res.messages || [];
        drawConv();
      } catch (e) {
        if (e.message !== 'unauthorized') toast('Не удалось открыть тему: ' + e.message, true);
      }
    }

    function drawConv() {
      convCard.innerHTML = '';
      if (!current) { convCard.innerHTML = '<div class="card__title">Переписка</div><p class="empty-note">Выберите тему слева</p>'; return; }
      const head = document.createElement('div');
      head.className = 'support-conv__head';
      const who = (current.site_user_id ? 'Клиент: ' : 'Гость: ') + (current.name || current.email || 'Гость');
      head.innerHTML = '<div><b>' + esc(who) + '</b>' + (current.email ? ' · ' + esc(current.email) : '') +
        (current.site_user_id ? ' <span class="chip">аккаунт сайта</span>' : ' <span class="chip">без аккаунта</span>') + '</div>';
      const headActions = document.createElement('div');
      headActions.className = 'row-actions';
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'btn btn--ghost';
      refreshBtn.textContent = '⟳';
      refreshBtn.title = 'Обновить';
      refreshBtn.addEventListener('click', () => loadThread());
      const statusBtn = document.createElement('button');
      statusBtn.type = 'button';
      statusBtn.className = 'btn btn--ghost';
      statusBtn.textContent = current.status === 'closed' ? 'Открыть заново' : 'Закрыть тему';
      statusBtn.addEventListener('click', async () => {
        try {
          await api('/api/support/threads/' + currentId + '/' + (current.status === 'closed' ? 'reopen' : 'close'), { method: 'POST' });
          toast(current.status === 'closed' ? 'Тема открыта' : 'Тема закрыта');
          loadThread(); loadList();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      headActions.appendChild(refreshBtn);
      headActions.appendChild(statusBtn);
      head.appendChild(headActions);
      convCard.appendChild(head);

      const msgs = document.createElement('div');
      msgs.className = 'support-msgs';
      currentMsgs.forEach((m) => {
        const el = document.createElement('div');
        const mine = m.author === 'staff' || m.author === 'auto';
        el.className = 'support-msg' + (mine ? ' is-staff' : '');
        const who2 = m.author === 'auto' ? 'Автоответчик'
          : m.author === 'staff' ? (m.user_name || 'Поддержка')
          : (current.name || 'Гость');
        el.innerHTML = '<div class="support-msg__meta"><b>' + esc(who2) + '</b> · ' + fmtDate(m.created_at) + '</div>' +
          '<div class="support-msg__text">' + esc(m.text || '') + '</div>';
        msgs.appendChild(el);
      });
      convCard.appendChild(msgs);

      const replyRow = document.createElement('form');
      replyRow.className = 'support-reply';
      replyRow.innerHTML =
        '<textarea name="reply" rows="3" placeholder="Ответ клиенту… (если он офлайн и зарегистрирован — уйдёт письмом с support@)" required></textarea>' +
        '<div class="row-actions"><button class="btn btn--primary" type="submit">Отправить ответ</button></div>';
      replyRow.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(replyRow);
        try {
          const res = await api('/api/support/threads/' + currentId + '/messages', { method: 'POST', body: { text: fd.get('reply') } });
          toast(res.emailed ? 'Ответ отправлен (и уведомление на почту)' : 'Ответ отправлен');
          replyRow.querySelector('textarea').value = '';
          loadThread(); loadList();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      convCard.appendChild(replyRow);
    }

    await loadList();
    pollSupportUnread(); // бейдж меню — сразу вместе со списком
    supportPoll = setInterval(() => {
      loadList(true);
      if (currentId) loadThread();
      pollSupportUnread();
    }, 15000);

    // --- пользователи сайта (администрирование аккаунтов) ---
    const usersCard = document.createElement('div');
    usersCard.className = 'card';
    usersCard.innerHTML = '<div class="card__title">Пользователи сайта</div><p class="empty-note">Загрузка…</p>';
    body.appendChild(usersCard);
    renderSiteUsers(usersCard);
  }

  /** Администрирование аккаунтов клиентов сайта: список, подтверждение почты, удаление. */
  async function renderSiteUsers(card) {
    let rows = [];
    try {
      const res = await api('/api/admin/site-users');
      rows = res.users || [];
    } catch (e) {
      card.innerHTML = '<div class="card__title">Пользователи сайта</div>' +
        '<p class="empty-note">' + (e.message === 'unauthorized' ? 'Нет доступа' : 'Ошибка: ' + esc(e.message)) + '</p>';
      return;
    }
    card.innerHTML = '<div class="card__title">Пользователи сайта</div>';
    if (!rows.length) {
      card.innerHTML += '<p class="empty-note">Зарегистрированных клиентов пока нет</p>';
      return;
    }
    const canManage = userHasPerm('staff.manage');
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const table = document.createElement('table');
    table.className = 'table';
    table.innerHTML = '<thead><tr><th>Клиент</th><th>Почта</th><th>Подтверждение</th><th>Последний визит</th><th>Обращений</th><th></th></tr></thead><tbody></tbody>';
    const tb = table.querySelector('tbody');
    rows.forEach((u) => {
      const tr = document.createElement('tr');
      const confirmed = !!u.confirmed_at;
      tr.innerHTML =
        '<td class="table__main">' + esc(u.name || '—') + '</td>' +
        '<td>' + esc(u.email) + '</td>' +
        '<td>' + (confirmed ? '<span class="chip">подтверждена</span>' : '<span class="chip chip--new">не подтверждена</span>') + '</td>' +
        '<td>' + (u.last_seen_at
          ? new Date(Number(u.last_seen_at)).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
          : '—') + '</td>' +
        '<td>' + (Number(u.threads_count) || 0) + '</td>' +
        '<td class="table__actions"></td>';
      const actions = tr.querySelector('.table__actions');
      if (!confirmed) {
        const confirmBtn = document.createElement('button');
        confirmBtn.className = 'btn btn--ghost';
        confirmBtn.textContent = 'Подтвердить';
        confirmBtn.addEventListener('click', async () => {
          try {
            await api('/api/admin/site-users/' + u.id + '/confirm', { method: 'POST' });
            toast('Почта подтверждена: ' + u.email);
            renderSiteUsers(card);
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        actions.appendChild(confirmBtn);
        const mailBtn = document.createElement('button');
        mailBtn.className = 'btn btn--ghost';
        mailBtn.textContent = 'Письмо';
        mailBtn.title = 'Отправить письмо подтверждения повторно';
        mailBtn.addEventListener('click', async () => {
          try {
            const res = await api('/api/admin/site-users/' + u.id + '/resend-confirm', { method: 'POST' });
            toast(res.sent ? 'Письмо подтверждения отправлено' : 'Письмо не ушло — ссылка скопирована');
            if (!res.sent && res.confirm_url) {
              try { await navigator.clipboard.writeText(res.confirm_url); } catch { /* ignore */ }
            }
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        actions.appendChild(mailBtn);
      }
      if (canManage) {
        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn--danger';
        delBtn.textContent = 'Удалить';
        delBtn.addEventListener('click', async () => {
          if (!confirm('Удалить аккаунт ' + u.email + '? Обращения останутся, но без привязки к клиенту.')) return;
          try {
            await api('/api/admin/site-users/' + u.id, { method: 'DELETE' });
            toast('Аккаунт удалён');
            renderSiteUsers(card);
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        actions.appendChild(delBtn);
      }
      tb.appendChild(tr);
    });
    wrap.appendChild(table);
    card.appendChild(wrap);
  }

  /* --- настройки чата/автоответчика (внутри вкладки «Поддержка») --- */
  async function renderSupportSettings(card) {
    let s;
    try { s = await api('/api/support/settings'); }
    catch (e) {
      card.innerHTML = '<div class="card__title">Настройки чата и автоответчика</div>' +
        '<p class="empty-note">' + (e.message === 'unauthorized' ? 'Нет доступа' : 'Ошибка: ' + esc(e.message)) + '</p>';
      return;
    }
    card.innerHTML = '<div class="card__title">Настройки чата и автоответчика</div>';
    const form = document.createElement('form');
    const rules = Array.isArray(s.rules) && s.rules.length ? s.rules : [{ match: '', reply: '' }];
    const ruleRowsHtml = () => rules.map((r) =>
      '<div class="rule-row">' +
      '<input class="rule-match" placeholder="Если клиент написал (фрагмент, без регистра)" value="' + escAttr(r.match || '') + '">' +
      '<input class="rule-reply" placeholder="Тогда ответить…" value="' + escAttr(r.reply || '') + '">' +
      '<button type="button" class="btn btn--ghost rule-del" title="Убрать правило">✕</button></div>').join('');
    form.innerHTML =
      '<div class="grid-2">' +
      '<label class="field"><span>Приветствие (первый автоответ)</span><input name="greeting" value="' + escAttr(s.greeting || '') + '" placeholder="Здравствуйте! Мы на связи…"></label>' +
      '<label class="field"><span>Часы работы (фолбэк автоответа)</span><input name="hours" value="' + escAttr(s.hours || '') + '" placeholder="Пн–Пт 9:00–18:00"></label>' +
      '</div>' +
      '<div class="field" style="margin-top:12px"><span>Правила автоответчика</span>' +
      '<div class="rules-box">' + ruleRowsHtml() + '</div>' +
      '<button type="button" class="btn btn--ghost rule-add">＋ Правило</button></div>' +
      '<fieldset style="margin-top:14px;border:1px solid var(--line);border-radius:8px;padding:12px">' +
      '<legend style="font-size:13px;color:var(--muted)">ИИ-автоответчик (OpenAI-совместимый API, включается позже)</legend>' +
      '<label class="check"><input type="checkbox" name="llm_enabled"' + (s.llm_enabled ? ' checked' : '') + '> Включить ИИ-ответы (правила имеют приоритет)</label>' +
      '<div class="grid-2" style="margin-top:10px">' +
      '<label class="field"><span>Base URL</span><input name="llm_base_url" value="' + escAttr(s.llm_base_url || '') + '" placeholder="https://api.openai.com/v1"></label>' +
      '<label class="field"><span>Модель</span><input name="llm_model" value="' + escAttr(s.llm_model || '') + '" placeholder="gpt-4o-mini"></label>' +
      '</div>' +
      '<label class="field" style="margin-top:10px"><span>API-ключ' + (s.llm_key_set ? ' (уже сохранён — пусто = не менять)' : '') + '</span>' +
      '<input name="llm_api_key" type="password" autocomplete="off" placeholder="' + (s.llm_key_set ? '••••••••' : 'sk-…') + '"></label>' +
      '</fieldset>' +
      '<div class="row-actions" style="margin-top:14px"><button class="btn btn--primary" type="submit">Сохранить настройки</button></div>';
    card.appendChild(form);

    const rulesBox = form.querySelector('.rules-box');
    function collectRules() {
      return [...rulesBox.querySelectorAll('.rule-row')].map((row) => ({
        match: row.querySelector('.rule-match').value.trim(),
        reply: row.querySelector('.rule-reply').value.trim(),
      })).filter((r) => r.match && r.reply);
    }
    form.querySelector('.rule-add').addEventListener('click', () => {
      const row = document.createElement('div');
      row.className = 'rule-row';
      row.innerHTML = '<input class="rule-match" placeholder="Если клиент написал (фрагмент, без регистра)">' +
        '<input class="rule-reply" placeholder="Тогда ответить…">' +
        '<button type="button" class="btn btn--ghost rule-del" title="Убрать правило">✕</button>';
      rulesBox.appendChild(row);
    });
    rulesBox.addEventListener('click', (e) => {
      if (e.target.closest && e.target.closest('.rule-del')) e.target.closest('.rule-row').remove();
    });
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const body = {
        greeting: fd.get('greeting'),
        hours: fd.get('hours'),
        rules: collectRules(),
        llm_enabled: form.querySelector('[name=llm_enabled]').checked,
        llm_base_url: fd.get('llm_base_url'),
        llm_model: fd.get('llm_model'),
        llm_api_key: fd.get('llm_api_key'),
      };
      try {
        await api('/api/support/settings', { method: 'PUT', body });
        toast('Настройки чата сохранены');
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });
  }

  /* ================= ПОЧТА: ИСХОДЯЩИЕ ================= */
  async function renderMailTab(body) {
    body.innerHTML = '';
    // --- новое письмо ---
    const compose = document.createElement('div');
    compose.className = 'card';
    compose.innerHTML = '<div class="card__title">Новое письмо</div>';
    const form = document.createElement('form');
    form.innerHTML =
      '<div class="grid-2">' +
      '<label class="field"><span>От кого</span><select name="from"></select></label>' +
      '<label class="field"><span>Кому</span><input name="to" type="email" placeholder="client@example.com" required></label>' +
      '</div>' +
      '<label class="field" style="margin-top:12px"><span>Тема</span><input name="subject" required maxlength="300"></label>' +
      '<label class="field" style="margin-top:12px"><span>Текст письма</span><textarea name="body" rows="8" required></textarea></label>' +
      '<div class="row-actions"><button class="btn btn--primary" type="submit">Отправить</button></div>';
    compose.appendChild(form);
    body.appendChild(compose);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      try {
        await api('/api/mail/send', { method: 'POST', body: {
          from: fd.get('from'), to: fd.get('to'), subject: fd.get('subject'), body: fd.get('body'),
        } });
        toast('Письмо отправлено — запись в журнале');
        form.querySelector('[name=to]').value = '';
        form.querySelector('[name=subject]').value = '';
        form.querySelector('[name=body]').value = '';
        loadLog();
      } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
    });

    // --- журнал ---
    const logCard = document.createElement('div');
    logCard.className = 'card';
    logCard.innerHTML = '<div class="card__title">Журнал исходящих</div><p class="empty-note">Загрузка…</p>';
    body.appendChild(logCard);

    async function loadLog() {
      try {
        const res = await api('/api/mail/log');
        const fromSel = form.querySelector('[name=from]');
        fromSel.innerHTML = '';
        (res.from || []).forEach((f) => {
          const o = document.createElement('option');
          o.value = f; o.textContent = f;
          fromSel.appendChild(o);
        });
        const rows = res.log || [];
        if (!rows.length) { logCard.innerHTML = '<div class="card__title">Журнал исходящих</div><p class="empty-note">Писем пока нет</p>'; return; }
        logCard.innerHTML = '<div class="card__title">Журнал исходящих</div>' +
          '<div class="table-wrap"><table class="table"><thead><tr>' +
          '<th>Дата</th><th>От</th><th>Кому</th><th>Тема</th><th>Статус</th><th>Ошибка</th></tr></thead><tbody>' +
          rows.map((r) =>
            '<tr><td>' + fmtDate(r.created_at) + '</td><td>' + esc(r.from_addr) + '</td><td>' + esc(r.to_addr) + '</td>' +
            '<td>' + esc(r.subject) + '</td>' +
            '<td>' + (r.status === 'sent' ? '<span class="chip">отправлено</span>' : '<span class="chip chip--new">ошибка</span>') + '</td>' +
            '<td class="muted">' + esc(r.error || '—') + '</td></tr>').join('') +
          '</tbody></table></div>';
      } catch (e) {
        logCard.innerHTML = '<div class="card__title">Журнал исходящих</div>' +
          '<p class="empty-note">' + (e.message === 'unauthorized' ? 'Нет доступа' : 'Ошибка: ' + esc(e.message)) + '</p>';
      }
    }
    await loadLog();
  }

  async function renderChatTab(body) {
    body.innerHTML = '';
    const chat = state.chat;

    if (!chat.loaded) {
      let data;
      try { data = await api('/api/chat/messages?limit=50'); }
      catch (e) {
        if (e.message !== 'unauthorized') body.innerHTML = '<p class="empty-note">Не удалось загрузить чат.</p>';
        return;
      }
      if (activeTab !== 'chat') return; // пользователь уже ушёл
      chat.messages = data.messages;
      chat.hasMore = data.has_more;
      chat.loaded = true;
      api('/api/chat/read', { method: 'POST' }).catch(() => {});
      state.chatUnread = 0;
      updateChatBadge();
    }

    const panel = document.createElement('div');
    panel.className = 'chat';
    const listEl = document.createElement('div');
    listEl.className = 'chat__list';
    panel.appendChild(listEl);

    /* ---------- композер ---------- */
    const composer = document.createElement('div');
    composer.className = 'chat__composer';

    const toolbar = document.createElement('div');
    toolbar.className = 'chat__toolbar';

    const addFmt = (label, fmt, title, cls) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chat__fmt' + (cls ? ' ' + cls : '');
      b.dataset.fmt = fmt;
      b.textContent = label;
      b.title = title;
      toolbar.appendChild(b);
      return b;
    };
    addFmt('B', 'bold', 'Жирный', 'is-bold');
    addFmt('I', 'italic', 'Курсив', 'is-italic');
    addFmt('S', 'strike', 'Зачёркнутый', 'is-strike');
    addFmt('</>', 'code', 'Код', 'is-code');
    addFmt('❝', 'quote', 'Цитата', 'is-quote');
    toolbar.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('[data-fmt]');
      if (!b) return;
      applyFormat(ta, b.dataset.fmt);
    });

    const emojiWrap = document.createElement('span');
    emojiWrap.className = 'chat__emoji-wrap';
    const emojiBtn = document.createElement('button');
    emojiBtn.type = 'button';
    emojiBtn.className = 'chat__fmt chat__emoji-btn';
    emojiBtn.textContent = '😊';
    emojiBtn.title = 'Смайлики';
    const emojiPanel = document.createElement('div');
    emojiPanel.className = 'chat__emoji';
    emojiPanel.hidden = true;
    CHAT_EMOJI.forEach((em) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chat__emoji-item';
      b.textContent = em;
      b.addEventListener('click', () => {
        const s = ta.selectionStart;
        const e2 = ta.selectionEnd;
        ta.value = ta.value.slice(0, s) + em + ta.value.slice(e2);
        ta.focus();
        ta.setSelectionRange(s + em.length, s + em.length);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      });
      emojiPanel.appendChild(b);
    });
    emojiBtn.addEventListener('click', () => { emojiPanel.hidden = !emojiPanel.hidden; });
    emojiWrap.append(emojiBtn, emojiPanel);
    toolbar.appendChild(emojiWrap);

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.multiple = true;
    fileInput.hidden = true;
    const attachBtn = document.createElement('button');
    attachBtn.type = 'button';
    attachBtn.className = 'chat__fmt';
    attachBtn.textContent = '📎';
    attachBtn.title = 'Прикрепить файл (до 5 × 3 МБ)';
    attachBtn.addEventListener('click', () => fileInput.click());
    toolbar.appendChild(attachBtn);
    toolbar.appendChild(fileInput);

    // 🔔 уведомления о непрочитанных (переключатель хранится в браузере)
    const bell = document.createElement('button');
    bell.type = 'button';
    bell.className = 'chat__fmt chat__bell';
    bell.title = 'Уведомления о новых сообщениях (звук + всплывающее окно)';
    const renderBell = () => {
      const on = chatNotifyOn();
      bell.textContent = on ? '🔔' : '🔕';
      bell.classList.toggle('is-off', !on);
    };
    renderBell();
    bell.addEventListener('click', async () => {
      const next = chatNotifyOn() ? '0' : '1';
      try { localStorage.setItem('jetlab_chatNotify', next); } catch { /* ignore */ }
      renderBell();
      if (next === '1') {
        toast('Уведомления включены');
        if ('Notification' in window && Notification.permission === 'default') {
          try { await Notification.requestPermission(); } catch { /* ignore */ }
        }
      } else {
        toast('Уведомления выключены');
      }
    });
    toolbar.appendChild(bell);

    const hint = document.createElement('span');
    hint.className = 'chat__hint';
    hint.textContent = 'Enter — отправить · Shift+Enter — перенос';
    toolbar.appendChild(hint);

    const pendingEl = document.createElement('div');
    pendingEl.className = 'chat__pending';

    const ta = document.createElement('textarea');
    ta.className = 'chat__input';
    ta.rows = 1;
    ta.placeholder = 'Сообщение…';

    const sendBtn = document.createElement('button');
    sendBtn.className = 'btn btn--primary';
    sendBtn.textContent = 'Отправить';

    const inputRow = document.createElement('div');
    inputRow.className = 'chat__input-row';
    inputRow.append(ta, sendBtn);

    /* ---------- @упоминания сотрудников ---------- */
    const mentionBox = document.createElement('div');
    mentionBox.className = 'chat__mention';
    mentionBox.hidden = true;
    let mention = { items: [], sel: 0, at: -1 };

    function closeMention() {
      mention = { items: [], sel: 0, at: -1 };
      mentionBox.hidden = true;
      mentionBox.innerHTML = '';
    }
    function renderMention() {
      mentionBox.innerHTML = '';
      mention.items.forEach((u, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chat__mention-item' + (i === mention.sel ? ' is-sel' : '');
        b.innerHTML = '<span class="chat__mention-name"></span><span class="chat__mention-role"></span>';
        b.querySelector('.chat__mention-name').textContent = '@' + u.name;
        b.querySelector('.chat__mention-role').textContent = u.role === 'admin' ? 'админ' : '';
        b.addEventListener('mousedown', (e) => { e.preventDefault(); pickMention(u); });
        mentionBox.appendChild(b);
      });
      mentionBox.hidden = !mention.items.length;
    }
    function pickMention(u) {
      const caret = ta.selectionStart;
      ta.value = ta.value.slice(0, mention.at) + '@' + u.name + ' ' + ta.value.slice(caret);
      const pos = mention.at + u.name.length + 2;
      closeMention();
      ta.focus();
      ta.setSelectionRange(pos, pos);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    function updateMention() {
      const caret = ta.selectionStart;
      const before = ta.value.slice(0, caret);
      const m = before.match(/(^|\s)@([^\s@][^\n@]{0,40})$/);
      if (!m) { closeMention(); return; }
      const q = m[2].toLowerCase();
      mention.at = caret - m[2].length - 1;
      mention.items = (state.chatMembers || [])
        .filter((u) => u.name.toLowerCase().includes(q)).slice(0, 6);
      if (!mention.items.length) { closeMention(); return; }
      if (mention.sel >= mention.items.length) mention.sel = 0;
      renderMention();
    }

    const inputWrap = document.createElement('div');
    inputWrap.className = 'chat__input-wrap';
    inputWrap.append(inputRow, mentionBox);

    composer.append(toolbar, pendingEl, inputWrap);
    panel.appendChild(composer);
    body.appendChild(panel);

    // один раз спросить разрешение на системные уведомления
    if (chatNotifyOn() && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }

    function renderPending() {
      pendingEl.innerHTML = '';
      chat.pendingFiles.forEach((f, i) => {
        const chip = document.createElement('span');
        chip.className = 'chat__pending-chip';
        chip.innerHTML = '<span aria-hidden="true">📎</span><span class="chat__pending-name"></span><span class="chat__pending-size"></span><button type="button" class="chat__pending-x" aria-label="Убрать">✕</button>';
        chip.querySelector('.chat__pending-name').textContent = f.name;
        chip.querySelector('.chat__pending-size').textContent = fmtFileSize(f.size);
        chip.querySelector('.chat__pending-x').addEventListener('click', () => {
          chat.pendingFiles.splice(i, 1);
          renderPending();
        });
        pendingEl.appendChild(chip);
      });
    }

    fileInput.addEventListener('change', () => {
      for (const f of fileInput.files) {
        if (chat.pendingFiles.length >= 5) { toast('Не больше 5 файлов', true); break; }
        if (!CHAT_MIME_OK.includes(f.type)) { toast('Тип файла не поддерживается: ' + f.name, true); continue; }
        if (f.size > 3 * 1024 * 1024) { toast('Файл больше 3 МБ: ' + f.name, true); continue; }
        chat.pendingFiles.push(f);
      }
      fileInput.value = '';
      renderPending();
    });

    async function send() {
      const text = ta.value;
      if (!text.trim() && !chat.pendingFiles.length) return;
      sendBtn.disabled = true;
      try {
        const files = [];
        for (const f of chat.pendingFiles) files.push({ name: f.name, mime: f.type, data: await fileToBase64(f) });
        const msg = await api('/api/chat/messages', { method: 'POST', body: { text, files } });
        chat.messages.push(msg);
        ta.value = '';
        ta.style.height = 'auto';
        chat.pendingFiles = [];
        closeMention();
        renderPending();
        renderChatList(listEl);
        listEl.scrollTop = listEl.scrollHeight;
        api('/api/chat/read', { method: 'POST' }).catch(() => {});
        state.chatUnread = 0;
        updateChatBadge();
      } catch (e) {
        if (e.message !== 'unauthorized') toast(e.message, true);
      } finally {
        sendBtn.disabled = false;
      }
    }
    sendBtn.addEventListener('click', send);
    ta.addEventListener('keydown', (e) => {
      // пока открыт список @упоминаний — Enter/Tab выбирает, а не отправляет
      if (!mentionBox.hidden && mention.items.length) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          mention.sel = (mention.sel + 1) % mention.items.length;
          renderMention();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          mention.sel = (mention.sel + mention.items.length - 1) % mention.items.length;
          renderMention();
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          pickMention(mention.items[mention.sel]);
          return;
        }
        if (e.key === 'Escape') { e.preventDefault(); closeMention(); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    ta.addEventListener('input', () => {
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
      updateMention();
    });

    // закрытие панели эмодзи по клику вне её
    if (state.chatOnDocClick) document.removeEventListener('click', state.chatOnDocClick);
    state.chatOnDocClick = (e) => {
      if (emojiPanel.hidden) return;
      if (emojiPanel.contains(e.target) || e.target === emojiBtn) return;
      emojiPanel.hidden = true;
    };
    document.addEventListener('click', state.chatOnDocClick);

    renderChatList(listEl);
    listEl.scrollTop = listEl.scrollHeight;

    /* ---------- опрос новых сообщений ---------- */
    state.chatTimer = setInterval(async () => {
      if (activeTab !== 'chat' || chat.editingId) return;
      try {
        const data = await api('/api/chat/messages?limit=30');
        const maxId = chat.messages.length ? chat.messages[chat.messages.length - 1].id : 0;
        const fresh = data.messages.filter((m) => m.id > maxId);
        if (!fresh.length) return;
        const near = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 120;
        chat.messages.push(...fresh);
        renderChatList(listEl);
        if (near) listEl.scrollTop = listEl.scrollHeight;
        api('/api/chat/read', { method: 'POST' }).catch(() => {});
        state.chatUnread = 0;
        updateChatBadge();
      } catch { /* ignore */ }
    }, 8000);
  }

  /* ---------- уведомления о непрочитанных ---------- */
  function chatNotifyOn() {
    try { return localStorage.getItem('jetlab_chatNotify') !== '0'; } catch { return true; }
  }

  /** Короткий двухтонный бип через WebAudio (без внешних файлов). */
  function chatBeep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const tone = (freq, start, dur) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.connect(g);
        g.connect(ctx.destination);
        o.type = 'sine';
        o.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, ctx.currentTime + start);
        g.gain.exponentialRampToValueAtTime(0.09, ctx.currentTime + start + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + start + dur);
        o.start(ctx.currentTime + start);
        o.stop(ctx.currentTime + start + dur + 0.05);
      };
      tone(880, 0, 0.12);
      tone(1175, 0.14, 0.16);
      setTimeout(() => { ctx.close().catch(() => {}); }, 900);
    } catch { /* ignore */ }
  }

  function notifyNewMessage(m) {
    if (!m || !state.user || m.user_id === state.user.id) return;
    if (!chatNotifyOn()) return;
    const onChat = activeTab === 'chat' && document.visibilityState === 'visible';
    if (onChat) return; // сообщение и так видно
    const excerpt = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 120) || '📎 Вложение';
    toast('Чат · ' + m.user_name + ': ' + excerpt.slice(0, 70));
    chatBeep();
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const myName = state.user.full_name || state.user.username;
        const mentioned = m.text && m.text.toLowerCase().includes('@' + String(myName).toLowerCase());
        const n = new Notification(
          mentioned ? 'JetLab Чат — упоминание в чате' : 'JetLab Чат — ' + m.user_name,
          { body: excerpt, icon: '/img/favicon.svg' }
        );
        n.onclick = () => { window.focus(); n.close(); renderTab('chat'); };
      } catch { /* ignore */ }
    }
  }

  /** Глобальный опрос (15 с): держит бейдж свежим на любых вкладках
   *  и присылает уведомление о новом сообщении. */
  function startChatNotifyPoll() {
    if (state.chatNotifyTimer) clearInterval(state.chatNotifyTimer);
    state.chatNotifyTimer = setInterval(async () => {
      if (!state.user) return;
      try {
        const r = await api('/api/chat/unread');
        const count = r.count || 0;
        if (count > state.chatUnread) {
          state.chatUnread = count;
          updateChatBadge();
          const last = await api('/api/chat/messages?limit=1');
          if (last.messages && last.messages.length) notifyNewMessage(last.messages[0]);
        } else if (count !== state.chatUnread) {
          state.chatUnread = count; // прочитано в другом окне/вкладке
          updateChatBadge();
        }
      } catch { /* ignore */ }
    }, 15000);
  }

  /* ---------- вход / выход ---------- */
  /** Переключение карточек экрана входа: логин / забыли пароль / новый пароль. */
  function setLoginView(name) {
    const views = { login: '#loginForm', forgot: '#forgotView', reset: '#resetView' };
    Object.keys(views).forEach((k) => {
      const el = $(views[k]);
      if (el) el.hidden = k !== name;
    });
  }

  function closeProfileMenu() {
    const menu = $('#profileMenu');
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    const btn = $('#profileMenuBtn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  /** Есть ли у текущего пользователя право (меню, вкладки, ссылки). */
  function userHasPerm(perm) {
    const u = state.user;
    if (!u) return false;
    const perms = u.permissions;
    if (!Array.isArray(perms)) return u.role === 'admin';
    return perms.includes('*') || perms.includes(perm);
  }

  /** Аватар и имя в чипе топбара (после входа и после правок профиля). */
  function renderTopbarUser() {
    const u = state.user;
    if (!u) return;
    const nameEl = $('#userName');
    const roleEl = $('#userRole');
    const avEl = $('#userAvatar');
    if (nameEl) nameEl.textContent = u.full_name || u.username;
    if (roleEl) roleEl.textContent = u.role_name || (u.role === 'admin' ? 'администратор' : u.role);
    if (avEl) {
      avEl.innerHTML = '';
      if (u.avatar) {
        const img = document.createElement('img');
        img.src = '/api/users/' + u.id + '/avatar?v=' + encodeURIComponent(u.avatar);
        img.alt = '';
        avEl.appendChild(img);
      } else {
        avEl.textContent = initials(u.full_name || u.username);
      }
    }
    // ссылки меню — строго по правам: «Админ-панель» (dashboard.view), «CRM» (crm.view)
    const mAdmin = $('#menuAdmin');
    const mCrm = $('#menuCrm');
    if (mAdmin) mAdmin.hidden = !userHasPerm('dashboard.view');
    if (mCrm) mCrm.hidden = !userHasPerm('crm.view');
  }

  /** Привязка выпадающего меню профиля в топбаре. */
  function bindProfileMenu() {
    const btn = $('#profileMenuBtn');
    const menu = $('#profileMenu');
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (menu.hidden) {
        menu.hidden = false;
        btn.setAttribute('aria-expanded', 'true');
      } else closeProfileMenu();
    });
    document.addEventListener('click', (e) => {
      if (menu.hidden) return;
      if (menu.contains(e.target) || btn.contains(e.target)) return;
      closeProfileMenu();
    });
    $('#menuProfile').addEventListener('click', () => { closeProfileMenu(); openProfileModal(); });
    $('#menuLogout').addEventListener('click', async () => {
      closeProfileMenu();
      try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
      showLogin();
    });
  }

  function showLogin(msg) {
    if (state.supportTimer) { clearInterval(state.supportTimer); state.supportTimer = null; }
    state.supportUnread = 0;
    $('#app').hidden = true;
    $('#loginScreen').style.display = 'flex';
    setLoginView('login');
    closeProfileMenu();
    $('#savebar').hidden = true;
    $('#loginError').textContent = msg || '';
    token = '';
    state.user = null;
    localStorage.removeItem('jetlab_token');
    if (state.chatNotifyTimer) { clearInterval(state.chatNotifyTimer); state.chatNotifyTimer = null; }
    closeDrawer();
    closeModal();
  }

  async function showApp() {
    $('#loginScreen').style.display = 'none';
    $('#app').hidden = false;
    try {
      state.user = await api('/api/auth/me');
    } catch { return; }

    renderTopbarUser();
    buildSidebar();

    // уведомления в CRM: бейдж «Поддержка» (сразу + каждые 30 с)
    pollSupportUnread();
    if (state.supportTimer) clearInterval(state.supportTimer);
    state.supportTimer = setInterval(pollSupportUnread, 15000);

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
    // быстрый переход по ссылке /admin/?tab=crm (меню профиля, закладки)
    try {
      const want = new URLSearchParams(location.search).get('tab');
      if (want && /^[a-z][a-z0-9_-]*$/.test(want) && document.querySelector('.nav-item[data-tab="' + want + '"]')) {
        renderTab(want);
        history.replaceState(null, '', location.pathname);
      }
    } catch { /* ignore */ }
    api('/api/admin/requests').then((r) => { state.requestsCache = r; updateBadge(); }).catch(() => {});
    api('/api/chat/unread').then((r) => { state.chatUnread = r.count || 0; updateChatBadge(); }).catch(() => {});
    api('/api/chat/members').then((r) => { state.chatMembers = Array.isArray(r) ? r : []; }).catch(() => {});
    startChatNotifyPoll();
  }

  /** Уменьшение картинки для аватара: canvas → JPEG ≤256px (без canvas — исходник). */
  function resizeImage(file, max) {
    return new Promise((resolve, reject) => {
      if (!file.type || !/^image\//.test(file.type)) return reject(new Error('Нужен файл изображения'));
      if (file.size > 4 * 1024 * 1024) return reject(new Error('Файл больше 4 МБ'));
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Не удалось открыть изображение'));
        img.onload = () => {
          try {
            const scale = Math.min(1, max / Math.max(img.width || max, img.height || max));
            const w = Math.max(1, Math.round((img.width || max) * scale));
            const h = Math.max(1, Math.round((img.height || max) * scale));
            const c = document.createElement('canvas');
            c.width = w; c.height = h;
            const ctx = c.getContext('2d');
            if (!ctx) return resolve(reader.result);
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            resolve(c.toDataURL('image/jpeg', 0.85));
          } catch { resolve(reader.result); }
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /** Профиль текущего пользователя: аватар, ФИО, почта, смена пароля. */
  function openProfileModal() {
    const u = state.user;
    if (!u) return;
    openModal('Профиль', (body, close) => {
      // аватар
      const avBox = document.createElement('div');
      avBox.className = 'profile-av';
      const avImg = document.createElement('div');
      avImg.className = 'profile-av__img';
      const renderAv = () => {
        avImg.innerHTML = '';
        if (state.user.avatar) {
          const img = document.createElement('img');
          img.src = '/api/users/' + state.user.id + '/avatar?v=' + encodeURIComponent(state.user.avatar);
          img.alt = '';
          avImg.appendChild(img);
        } else {
          avImg.textContent = initials(state.user.full_name || state.user.username);
        }
      };
      renderAv();
      const avBtns = document.createElement('div');
      avBtns.className = 'profile-av__btns';
      const file = document.createElement('input');
      file.type = 'file';
      file.accept = 'image/png,image/jpeg,image/webp';
      file.hidden = true;
      const up = document.createElement('button');
      up.className = 'btn btn--ghost btn--sm';
      up.textContent = 'Загрузить фото';
      up.addEventListener('click', () => file.click());
      file.addEventListener('change', async () => {
        const f = file.files && file.files[0];
        if (!f) return;
        try {
          const dataUrl = await resizeImage(f, 256);
          const r = await api('/api/profile/avatar', { method: 'POST', body: { image: dataUrl } });
          state.user.avatar = r.avatar;
          renderAv();
          renderTopbarUser();
          toast('Аватар обновлён');
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        file.value = '';
      });
      avBtns.appendChild(up);
      if (u.avatar) {
        const delAv = document.createElement('button');
        delAv.className = 'btn btn--ghost btn--sm';
        delAv.textContent = 'Удалить аватар';
        delAv.addEventListener('click', async () => {
          try {
            await api('/api/profile/avatar', { method: 'DELETE' });
            state.user.avatar = '';
            renderAv();
            renderTopbarUser();
            toast('Аватар удалён');
          } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
        });
        avBtns.appendChild(delAv);
      }
      avBox.append(avImg, avBtns, file);
      body.appendChild(avBox);

      // ФИО + почта (почта нужна для восстановления пароля)
      const grid = document.createElement('div');
      grid.className = 'grid-2';
      const mk = (label, type, value) => {
        const wrap = document.createElement('label');
        wrap.className = 'field';
        wrap.innerHTML = `<span>${esc(label)}</span>`;
        const inp = document.createElement('input');
        if (type) inp.type = type;
        inp.value = value || '';
        wrap.appendChild(inp);
        grid.appendChild(wrap);
        return inp;
      };
      const fName = mk('Имя / ФИО', 'text', u.full_name);
      const fEmail = mk('Почта (для восстановления пароля)', 'email', u.email);
      const fLogin = mk('Логин', 'text', u.username);
      fLogin.readOnly = true;
      const fRole = mk('Роль', 'text', u.role_name || u.role);
      fRole.readOnly = true;
      body.appendChild(grid);

      const save = document.createElement('button');
      save.className = 'btn btn--primary';
      save.textContent = 'Сохранить';
      save.addEventListener('click', () => withBusy(save, 'Сохранение…', async () => {
        try {
          const updated = await api('/api/profile', { method: 'PUT', body: { full_name: fName.value, email: fEmail.value } });
          Object.assign(state.user, updated);
          renderTopbarUser();
          toast('Профиль сохранён');
          close();
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      }));
      body.appendChild(save);

      // смена пароля — доступна всем ролям прямо из профиля
      const pwSec = document.createElement('div');
      pwSec.className = 'profile-pw';
      const pwTitle = document.createElement('div');
      pwTitle.className = 'card__title';
      pwTitle.textContent = 'Смена пароля';
      pwSec.appendChild(pwTitle);
      const pwGrid = document.createElement('div');
      pwGrid.className = 'grid-3';
      const mkPw = (label) => {
        const wrap = document.createElement('label');
        wrap.className = 'field';
        wrap.innerHTML = `<span>${esc(label)}</span>`;
        const inp = document.createElement('input');
        inp.type = 'password';
        wrap.appendChild(inp);
        pwGrid.appendChild(wrap);
        return inp;
      };
      const pCur = mkPw('Текущий пароль');
      const pNew = mkPw('Новый пароль');
      const pRep = mkPw('Повторите новый');
      pwSec.appendChild(pwGrid);
      const pwBtn = document.createElement('button');
      pwBtn.className = 'btn btn--ghost';
      pwBtn.textContent = 'Сменить пароль';
      pwBtn.addEventListener('click', () => withBusy(pwBtn, 'Смена…', async () => {
        if (pNew.value !== pRep.value) return toast('Пароли не совпадают', true);
        try {
          await api('/api/admin/password', { method: 'PUT', body: { currentPassword: pCur.value, newPassword: pNew.value } });
          toast('Пароль изменён — войдите заново');
          setTimeout(() => showLogin('Пароль успешно изменён'), 900);
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      }));
      pwSec.appendChild(pwBtn);
      body.appendChild(pwSec);
    });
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

    bindProfileMenu();

    /* ----- восстановление пароля по почте ----- */
    const forgotLink = $('#forgotLink');
    if (forgotLink) {
      forgotLink.addEventListener('click', () => {
        const m = $('#forgotMsg');
        m.textContent = '';
        m.classList.remove('is-ok');
        setLoginView('forgot');
        $('#forgotEmail').focus();
      });
      $('#forgotBack').addEventListener('click', () => setLoginView('login'));
      $('#forgotSend').addEventListener('click', async () => {
        const msg = $('#forgotMsg');
        const btn = $('#forgotSend');
        msg.textContent = '';
        msg.classList.remove('is-ok');
        btn.disabled = true;
        try {
          const r = await fetch('/api/auth/forgot', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: $('#forgotEmail').value.trim() }),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || 'Ошибка');
          msg.textContent = d.message || 'Письмо отправлено';
          msg.classList.add('is-ok');
        } catch (e) { msg.textContent = e.message; }
        finally { btn.disabled = false; }
      });

      // ссылка из письма: /admin/?reset=<токен>
      let resetToken = '';
      try {
        const rt = new URLSearchParams(location.search).get('reset');
        if (rt) {
          resetToken = rt;
          setLoginView('reset');
          history.replaceState(null, '', location.pathname);
        }
      } catch { /* ignore */ }
      $('#resetSave').addEventListener('click', async () => {
        const msg = $('#resetMsg');
        const btn = $('#resetSave');
        msg.textContent = '';
        const p1 = $('#resetPw1').value;
        const p2 = $('#resetPw2').value;
        if (p1.length < 6) { msg.textContent = 'Пароль — минимум 6 символов'; return; }
        if (p1 !== p2) { msg.textContent = 'Пароли не совпадают'; return; }
        btn.disabled = true;
        try {
          const r = await fetch('/api/auth/reset', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: resetToken, password: p1 }),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || 'Ошибка');
          $('#resetPw1').value = '';
          $('#resetPw2').value = '';
          setLoginView('login');
          $('#loginError').textContent = 'Пароль обновлён — войдите';
        } catch (e) { msg.textContent = e.message; }
        finally { btn.disabled = false; }
      });
    }
  }

  /* ---------- тема оформления: тёмная (по умолчанию) / светлая как на сайте ---------- */
  const THEME_KEY = 'jetlab_theme';
  const getTheme = () => { try { return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark'; } catch { return 'dark'; } };
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    $$('.theme-switch__btn').forEach((b) => b.classList.toggle('is-active', b.dataset.themeSet === t));
  }
  function initTheme() {
    applyTheme(getTheme());
    const sw = $('#themeSwitch');
    if (!sw) return;
    sw.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-theme-set]');
      if (!btn) return;
      try { localStorage.setItem(THEME_KEY, btn.dataset.themeSet); } catch { /* ignore */ }
      applyTheme(btn.dataset.themeSet);
    });
  }

  /* ---------- старт ---------- */
  let inited = false;
  function init() {
    if (inited) return;
    inited = true;
    initTheme();
    initLogin();

    $('#saveBtn').addEventListener('click', saveContent);
    $('#revertBtn').addEventListener('click', revertContent);

    // ошибки скрипта не должны «молчать» — показываем их (диагностика «непонятно почему»)
    window.addEventListener('error', (e) => {
      try { toast('Ошибка скрипта: ' + (e.message || '—'), true); } catch { /* ignore */ }
    });
    // breadcrumb: если вкладку перезагрузил браузер — фиксируем в консоли
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      if (nav && nav.type === 'reload') console.info('[admin] вкладка была перезагружена браузером', new Date().toISOString());
    } catch { /* ignore */ }
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        if (!$('#savebar').hidden) saveContent();
      }
      if (e.key === 'Escape') {
        if ($('#profileMenu') && !$('#profileMenu').hidden) { closeProfileMenu(); return; }
        const t = e.target;
        const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'
          || t.tagName === 'SELECT' || t.isContentEditable);
        // Esc внутри поля ввода — не закрывает окно (иначе теряется ввод)
        if (!typing) { closeModal(); closeDrawer(); }
      }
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
