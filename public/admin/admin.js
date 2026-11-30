/* JetLab — админ-панель: редактирование всего контента сайта */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const clone = (v) => JSON.parse(JSON.stringify(v));

  let token = localStorage.getItem('jetlab_token') || '';
  let content = null;   // рабочая копия
  let saved = null;     // последняя сохранённая копия
  let activeTab = 'settings';
  let requestsCache = [];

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
    el._t = setTimeout(() => el.classList.remove('is-show'), 2600);
  }

  /* ================= иконки ================= */
  const ICON_OPTIONS = [
    ['printer', 'Принтер'], ['mfp', 'МФУ'], ['laptop', 'Ноутбук'], ['desktop', 'Компьютер'],
    ['cpu', 'Железо / чип'], ['droplet', 'Картридж / краска'], ['windows', 'ПО / Windows'],
    ['database', 'Данные'], ['briefcase', 'Офис / юрлица'], ['clock', 'Время'],
    ['shield', 'Гарантия'], ['truck', 'Выезд'], ['tag', 'Цена'],
  ];

  /* ================= схемы разделов ================= */
  const TABS = [
    {
      id: 'settings', title: 'Общее', subtitle: 'Название, контакты, режим работы, SEO и подвал сайта',
      sections: [
        { type: 'object', key: 'settings', title: 'Основные данные', fields: [
          { k: 'siteName', l: 'Название сайта', t: 'text' },
          { k: 'tagline', l: 'Подпись под логотипом', t: 'text' },
          { k: 'phone', l: 'Телефон (отображение)', t: 'text' },
          { k: 'phoneHref', l: 'Телефон для ссылки', t: 'text', hint: 'Только цифры, например +78112554505' },
          { k: 'email', l: 'E-mail', t: 'text' },
          { k: 'address', l: 'Адрес мастерской', t: 'text' },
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
      ],
    },
    {
      id: 'home', title: 'Главная', subtitle: 'Первый экран в стиле постера и бегущая строка',
      sections: [
        { type: 'object', key: 'hero', title: 'Первый экран (герой)', fields: [
          { k: 'badge', l: 'Бейдж сверху', t: 'text' },
          { k: 'title', l: 'Заголовок H1', t: 'text' },
          { k: 'subtitle', l: 'Подзаголовок', t: 'textarea' },
          { k: 'ctaPrimary', l: 'Основная кнопка', t: 'text' },
          { k: 'ctaSecondary', l: 'Вторая кнопка', t: 'text' },
          { k: 'note', l: 'Подпись под кнопками', t: 'text' },
        ]},
        { type: 'strlist', key: 'marquee', title: 'Бегущая строка — пункты' },
      ],
    },
    {
      id: 'advantages', title: 'Преимущества', subtitle: 'Блок «Почему нас выбирают»',
      sections: [
        { type: 'list', key: 'advantages', title: 'Преимущества', add: 'Добавить преимущество',
          make: () => ({ icon: 'clock', title: 'Новое преимущество', text: 'Описание преимущества' }),
          itemFields: [
            { k: 'icon', l: 'Иконка', t: 'select', options: ICON_OPTIONS },
            { k: 'title', l: 'Заголовок', t: 'text' },
            { k: 'text', l: 'Описание', t: 'textarea' },
          ]},
      ],
    },
    {
      id: 'services', title: 'Услуги', subtitle: 'Карточки услуг на главной',
      sections: [
        { type: 'list', key: 'services', title: 'Услуги', add: 'Добавить услугу',
          make: () => ({ icon: 'printer', title: 'Новая услуга', description: 'Описание услуги', price: 'от 1 000 ₽', features: ['Пункт'] }),
          itemFields: [
            { k: 'icon', l: 'Иконка', t: 'select', options: ICON_OPTIONS },
            { k: 'title', l: 'Название', t: 'text' },
            { k: 'price', l: 'Цена', t: 'text' },
            { k: 'description', l: 'Описание', t: 'textarea' },
            { k: 'features', l: 'Плюсы в карточке (список)', t: 'strlist' },
          ]},
      ],
    },
    {
      id: 'prices', title: 'Цены', subtitle: 'Категории и прайс-лист',
      sections: [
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
      ],
    },
    {
      id: 'about', title: 'О компании', subtitle: 'Текст о сервисном центре и цифры',
      sections: [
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
      ],
    },
    {
      id: 'process', title: 'Этапы работы', subtitle: 'Блок «Как мы работаем»',
      sections: [
        { type: 'list', key: 'process', title: 'Этапы', add: 'Добавить этап',
          make: () => ({ step: '05', title: 'Новый этап', text: 'Описание этапа' }),
          itemFields: [
            { k: 'step', l: 'Номер', t: 'text' },
            { k: 'title', l: 'Название', t: 'text' },
            { k: 'text', l: 'Описание', t: 'textarea' },
          ]},
      ],
    },
    {
      id: 'reviews', title: 'Отзывы', subtitle: 'Отзывы клиентов',
      sections: [
        { type: 'list', key: 'reviews', title: 'Отзывы', add: 'Добавить отзыв',
          make: () => ({ name: 'Имя клиента', place: 'Псков', date: '', rating: 5, text: '' }),
          itemFields: [
            { k: 'name', l: 'Имя', t: 'text' },
            { k: 'place', l: 'Город', t: 'text' },
            { k: 'date', l: 'Дата', t: 'text' },
            { k: 'rating', l: 'Оценка (1–5)', t: 'number' },
            { k: 'text', l: 'Текст отзыва', t: 'textarea' },
          ]},
      ],
    },
    {
      id: 'faq', title: 'Вопросы', subtitle: 'Частые вопросы (FAQ)',
      sections: [
        { type: 'list', key: 'faq', title: 'Вопросы', add: 'Добавить вопрос',
          make: () => ({ q: 'Новый вопрос?', a: 'Ответ на вопрос.' }),
          itemFields: [
            { k: 'q', l: 'Вопрос', t: 'text' },
            { k: 'a', l: 'Ответ', t: 'textarea' },
          ]},
      ],
    },
    {
      id: 'contacts', title: 'Контакты и форма', subtitle: 'Контактный блок и форма заявки',
      sections: [
        { type: 'object', key: 'contacts', title: 'Контакты', fields: [
          { k: 'title', l: 'Заголовок раздела', t: 'text' },
          { k: 'text', l: 'Описание', t: 'textarea' },
          { k: 'directions', l: 'Как найти', t: 'text' },
          { k: 'mapUrl', l: 'Ссылка на карту', t: 'text' },
          { k: 'mapEmbedUrl', l: 'Карта (iframe-код, src)', t: 'text', hint: 'Пусто — показывается заглушка со ссылкой' },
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
          { k: 'services', l: 'Категории в выпадающем списке', t: 'strlist' },
        ]},
      ],
    },
    { id: 'requests', title: 'Заявки', subtitle: 'Заявки, отправленные с сайта', special: 'requests' },
    { id: 'access', title: 'Доступ', subtitle: 'Пароль администратора, экспорт и импорт контента', special: 'access' },
  ];

  /* ================= отметка изменений ================= */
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
    } catch (e) {
      if (e.message !== 'unauthorized') toast(e.message, true);
    }
  }

  function revertContent() {
    content = clone(saved);
    renderTab(activeTab);
    $('#savebar').hidden = true;
    toast('Изменения отменены');
  }

  /* ================= построение полей ================= */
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
      input.rows = f.k === 'text1' || f.k === 'text2' ? 7 : 4;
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
        del.title = 'Удалить';
        del.textContent = '✕';
        del.addEventListener('click', () => { obj[f.k].splice(i, 1); markDirty(); redraw(); });
        row.appendChild(inp); row.appendChild(del);
        list.appendChild(row);
      });
      if (!obj[f.k].length) {
        const p = document.createElement('p');
        p.className = 'empty-note';
        p.textContent = 'Пока пусто.';
        list.appendChild(p);
      }
    };
    redraw();

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'add-btn';
    add.textContent = '+ Добавить пункт';
    add.addEventListener('click', () => { obj[f.k].push(''); markDirty(); redraw(); });

    wrap.appendChild(list);
    wrap.appendChild(add);
    return wrap;
  }

  function buildList(f, obj) {
    // секции передают ключ как `key`, поля внутри — как `k`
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

      if (!obj[listKey].length) {
        const p = document.createElement('p');
        p.className = 'empty-note';
        p.textContent = 'Список пуст.';
        editor.appendChild(p);
      }
    };
    redraw();

    if (f.add) {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'add-btn';
      add.textContent = '+ ' + f.add;
      add.addEventListener('click', () => { obj[listKey].push(f.make()); markDirty(); redraw(); });
      wrap.appendChild(editor);
      wrap.appendChild(add);
    } else {
      wrap.appendChild(editor);
    }
    return wrap;
  }

  /* ================= вкладки ================= */
  function renderTab(tabId) {
    activeTab = tabId;
    const tab = TABS.find((t) => t.id === tabId);
    $('#tabTitle').textContent = tab.title;
    $('#tabSubtitle').textContent = tab.subtitle || '';

    document.querySelectorAll('.nav-item').forEach((b) =>
      b.classList.toggle('is-active', b.dataset.tab === tabId));

    const body = $('#tabBody');
    body.innerHTML = '';

    if (tab.special === 'requests') return renderRequestsTab(body);
    if (tab.special === 'access') return renderAccessTab(body);

    tab.sections.forEach((sec) => {
      const card = document.createElement('div');
      card.className = 'card';
      const title = document.createElement('div');
      title.className = 'card__title';
      title.textContent = sec.title || '';
      card.appendChild(title);

      if (sec.type === 'object') {
        const grid = document.createElement('div');
        grid.className = 'grid-2';
        const obj = content[sec.key] || (content[sec.key] = {});
        sec.fields.forEach((f) => grid.appendChild(buildField(f, obj)));
        card.appendChild(grid);
      } else if (sec.type === 'list') {
        const grid = document.createElement('div');
        grid.className = 'grid-2';
        grid.appendChild(buildList(sec, content));
        card.appendChild(grid);
      } else if (sec.type === 'strlist') {
        const grid = document.createElement('div');
        grid.className = 'grid-2';
        grid.appendChild(buildField({ k: sec.key, l: sec.title, t: 'strlist' }, content));
        card.appendChild(grid);
      }
      body.appendChild(card);
    });
  }

  /* ---------- заявки ---------- */
  async function renderRequestsTab(body) {
    const wrap = document.createElement('div');
    wrap.className = 'requests';
    wrap.innerHTML = '<p class="empty-note">Загрузка…</p>';
    body.appendChild(wrap);

    try {
      requestsCache = await api('/api/admin/requests');
    } catch (e) {
      if (e.message === 'unauthorized') return;
      wrap.innerHTML = '<p class="empty-note">Не удалось загрузить заявки.</p>';
      return;
    }
    updateBadge();
    drawRequests(wrap);
  }

  function drawRequests(wrap) {
    wrap.innerHTML = '';
    if (!requestsCache.length) {
      wrap.innerHTML = '<p class="empty-note">Заявок пока нет. Они появятся здесь после отправки формы на сайте.</p>';
      return;
    }
    requestsCache.forEach((r) => {
      const el = document.createElement('article');
      el.className = 'request' + (r.read ? '' : ' is-unread');

      const top = document.createElement('div');
      top.className = 'request__top';
      const name = document.createElement('span');
      name.className = 'request__name';
      name.textContent = r.name;
      const meta = document.createElement('span');
      meta.className = 'request__meta';
      const dt = new Date(r.createdAt);
      const dateStr = dt.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      meta.innerHTML = '';
      if (!r.read) {
        const dot = document.createElement('span');
        dot.className = 'unread-dot';
        dot.style.marginRight = '8px';
        meta.appendChild(dot);
      }
      meta.appendChild(document.createTextNode(`${dateStr} · ${r.phone}`));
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
          updateBadge();
          drawRequests(wrap);
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      const del = document.createElement('button');
      del.className = 'btn btn--danger btn--sm';
      del.textContent = 'Удалить';
      del.addEventListener('click', async () => {
        if (!confirm('Удалить заявку?')) return;
        try {
          await api('/api/admin/requests/' + r.id, { method: 'DELETE' });
          requestsCache = requestsCache.filter((x) => x.id !== r.id);
          updateBadge();
          drawRequests(wrap);
        } catch (e) { if (e.message !== 'unauthorized') toast(e.message, true); }
      });
      tools.appendChild(toggle); tools.appendChild(del);

      const msg = document.createElement('div');
      msg.className = 'request__msg';
      msg.textContent = r.message || (r.email ? 'E-mail: ' + r.email : '—');

      el.appendChild(top); el.appendChild(tools); el.appendChild(msg);
      wrap.appendChild(el);
    });
  }

  function updateBadge() {
    const badge = $('#badgeRequests');
    if (!badge) return;
    const n = requestsCache.filter((r) => !r.read).length;
    badge.textContent = n;
    badge.hidden = n === 0;
  }

  /* ---------- доступ ---------- */
  function renderAccessTab(body) {
    // смена пароля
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

    // экспорт / импорт
    const c2 = document.createElement('div');
    c2.className = 'card';
    c2.innerHTML = '<div class="card__title">Экспорт и импорт контента</div>';
    const desc = document.createElement('p');
    desc.style.cssText = 'color:var(--muted);font-size:14px;margin-bottom:14px;';
    desc.textContent = 'Экспорт сохраняет весь контент сайта в файл JSON — пригодится для резервной копии или переноса на другой сервер. Импорт полностью заменяет текущий контент.';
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
        const text = await file.files[0].text();
        const data = JSON.parse(text);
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

  /* ================= боковое меню ================= */
  function buildSidebar() {
    const sb = $('#sidebar');
    sb.innerHTML = '';
    TABS.forEach((t) => {
      if (t.id === 'requests') {
        const div = document.createElement('div');
        div.className = 'sidebar__divider';
        sb.appendChild(div);
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nav-item';
      b.dataset.tab = t.id;
      b.innerHTML = '<span></span>';
      b.firstChild.textContent = t.title;
      if (t.id === 'requests') {
        const badge = document.createElement('span');
        badge.className = 'nav-item__badge';
        badge.id = 'badgeRequests';
        badge.hidden = true;
        b.appendChild(badge);
      }
      b.addEventListener('click', () => renderTab(t.id));
      sb.appendChild(b);
    });
  }

  /* ================= вход / выход ================= */
  function showLogin(msg) {
    $('#app').hidden = true;
    $('#loginScreen').style.display = 'flex';
    $('#savebar').hidden = true;
    $('#loginError').textContent = msg || '';
    token = '';
    localStorage.removeItem('jetlab_token');
  }

  async function showApp() {
    $('#loginScreen').style.display = 'none';
    $('#app').hidden = false;
    buildSidebar();
    try {
      content = await api('/api/admin/content');
      saved = clone(content);
      renderTab(activeTab);
      api('/api/admin/requests').then((r) => { requestsCache = r; updateBadge(); }).catch(() => {});
    } catch (e) {
      if (e.message !== 'unauthorized') toast('Не удалось загрузить контент', true);
    }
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

  /* ================= старт ================= */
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
    });

    if (token) {
      api('/api/admin/check').then(showApp).catch(() => showLogin());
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
