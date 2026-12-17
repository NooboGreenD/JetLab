/**
 * JetLab — мобильный клиент выездных работ (PWA, итерация И2).
 *
 * Возможности:
 *  — вход по общему токену админки (jetlab_token);
 *  — список выездов и карточка: статусы маршрута, результат, ход работ;
 *  — гео-отметка при смене статуса (navigator.geolocation, опционально);
 *  — офлайн: GET кэшируются в IndexedDB, мутации (POST/PATCH/DELETE)
 *    попадают в очередь IndexedDB и проигрываются автоматически при
 *    появлении сети; без IndexedDB — запасной режим в памяти;
 *  — Service Worker (/sw.js) кэширует оболочку и GET /api/*;
 *  — установка на домашний экран (beforeinstallprompt).
 */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);

  // следующие статусы маршрута (как в админке; done/cancelled — конечные)
  const FIELD_NEXT = {
    scheduled: ['on_way', 'cancelled'],
    on_way: ['on_site', 'cancelled'],
    on_site: ['done', 'cancelled'],
    done: [], cancelled: [],
  };
  const FALLBACK_STATUS = {
    scheduled: { name: 'Запланирован', color: '#3b82f6' },
    on_way: { name: 'В пути', color: '#f59e0b' },
    on_site: { name: 'На месте', color: '#a855f7' },
    done: { name: 'Выполнен', color: '#3ddc84' },
    cancelled: { name: 'Отменён', color: '#8a8a92' },
  };

  let token = '';
  let me = null;
  let statuses = [];
  let engineers = [];
  let rights = { create: false, update: false, delete: false };
  let visits = [];
  let filter = { status: '', mine: true };
  let current = null; // открытая карточка (объект сервера)
  let offline = false;

  /* ============ хранилище: IndexedDB, запасной режим — память ============ */

  const hasIDB = typeof indexedDB !== 'undefined';
  let idbPromise = null;
  const memKv = new Map();
  const memQueue = [];
  let memQueueId = 0;

  function openIDB() {
    if (!hasIDB) return Promise.resolve(null);
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve) => {
      let req;
      try { req = indexedDB.open('jetlab-field', 1); } catch { resolve(null); return; }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv', { keyPath: 'k' });
        if (!d.objectStoreNames.contains('queue')) {
          d.createObjectStore('queue', { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    return idbPromise;
  }

  async function kvPut(k, data) {
    const d = await openIDB();
    if (!d) { memKv.set(k, { data, ts: Date.now() }); return; }
    await new Promise((resolve) => {
      try {
        const t = d.transaction('kv', 'readwrite');
        t.objectStore('kv').put({ k, data, ts: Date.now() });
        t.oncomplete = () => resolve();
        t.onerror = t.onabort = () => resolve();
      } catch { resolve(); }
    });
  }

  async function kvGet(k) {
    const d = await openIDB();
    if (!d) return memKv.get(k) || null;
    return new Promise((resolve) => {
      try {
        const t = d.transaction('kv', 'readonly');
        const rq = t.objectStore('kv').get(k);
        rq.onsuccess = () => resolve(rq.result || null);
        rq.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }

  async function queueAdd(item) {
    const d = await openIDB();
    if (!d) { memQueue.push(Object.assign({ id: ++memQueueId }, item)); return; }
    await new Promise((resolve) => {
      try {
        const t = d.transaction('queue', 'readwrite');
        t.objectStore('queue').add(item);
        t.oncomplete = () => resolve();
        t.onerror = t.onabort = () => resolve();
      } catch { resolve(); }
    });
  }

  async function queueAll() {
    const d = await openIDB();
    if (!d) return memQueue.slice();
    return new Promise((resolve) => {
      try {
        const t = d.transaction('queue', 'readonly');
        const rq = t.objectStore('queue').getAll();
        rq.onsuccess = () => resolve(rq.result || []);
        rq.onerror = () => resolve([]);
      } catch { resolve([]); }
    });
  }

  async function queueDel(id) {
    const d = await openIDB();
    if (!d) {
      const i = memQueue.findIndex((x) => x.id === id);
      if (i >= 0) memQueue.splice(i, 1);
      return;
    }
    await new Promise((resolve) => {
      try {
        const t = d.transaction('queue', 'readwrite');
        t.objectStore('queue').delete(id);
        t.oncomplete = () => resolve();
        t.onerror = t.onabort = () => resolve();
      } catch { resolve(); }
    });
  }

  /* ============ сеть: запросы с кэшем и офлайн-очередью ============ */

  async function api(path, opts = {}) {
    const method = opts.method || 'GET';
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    let body;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }

    let res = null;
    try {
      res = await fetch(path, { method, headers, body });
    } catch { res = null; }

    if (!res) {
      if (method === 'GET') {
        const cached = await kvGet(path);
        if (cached) { setOffline(true); return cached.data; }
        throw new Error('Нет сети и нет сохранённых данных');
      }
      await queueAdd({ url: path, method, body: opts.body || null, label: opts.label || '', ts: Date.now() });
      setOffline(true);
      updateBadges();
      return { __queued: true };
    }

    if (res.status === 401) { logout(); throw new Error('unauthorized'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Ошибка запроса (' + res.status + ')');
    setOffline(false);
    if (method === 'GET') await kvPut(path, data);
    return data;
  }

  /** Проигрывание офлайн-очереди при появлении сети. */
  async function flushQueue() {
    const items = await queueAll();
    if (!items.length) { updateBadges(); return; }
    for (const it of items) {
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = 'Bearer ' + token;
        const res = await fetch(it.url, {
          method: it.method, headers, body: JSON.stringify(it.body),
        });
        if (res.status === 401) { logout(); return; }
        if (!res.ok) break; // сервер отклонил — оставляем в очереди
        await queueDel(it.id);
      } catch { setOffline(true); break; } // снова без сети
    }
    const left = (await queueAll()).length;
    updateBadges();
    if (!left) {
      toast('Офлайн-записи отправлены');
      await refresh();
      if (current) await reloadDetail(false);
    } else {
      toast('Часть записей ещё не отправлена', true);
    }
  }

  /* ============ статусы бейджей ============ */

  function setOffline(v) {
    if (offline === v) return;
    offline = v;
    updateBadges();
  }

  async function updateBadges() {
    const net = $('#netBadge');
    if (net) {
      net.textContent = offline ? 'Офлайн' : 'Онлайн';
      net.classList.toggle('is-offline', offline);
    }
    const qb = $('#queueBadge');
    if (qb) {
      const n = (await queueAll()).length;
      qb.hidden = n === 0;
      qb.textContent = n > 99 ? '99+' : String(n);
      qb.title = n ? n + ' записей ждут сети' : '';
    }
  }

  /* ============ утилиты ============ */

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  let toastTimer = null;
  function toast(msg, isErr) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.toggle('is-err', !!isErr);
    t.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('is-show'), 2600);
  }

  const statusMeta = (code) => statuses.find((x) => x.code === code) || FALLBACK_STATUS[code] || { name: code, color: '#8a8a92' };

  function statusPill(code) {
    const st = statusMeta(code);
    const p = el('span', 'pill', st.name);
    p.style.borderColor = st.color + '59';
    p.style.color = st.color;
    p.style.background = st.color + '1f';
    return p;
  }

  function fmtPlan(s) {
    if (!s) return '';
    const str = String(s).replace('T', ' ');
    const md = str.slice(5, 10).split('-'); // ММ-ДД → показываем ДД.ММ
    const hm = str.slice(11, 16);
    return md[1] + '.' + md[0] + (hm ? ' ' + hm : '');
  }

  const isTerminal = (v) => ['done', 'cancelled'].includes(v.status);
  function isOverdue(v) {
    if (isTerminal(v) || !v.planned_at) return false;
    const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
    return String(v.planned_at).replace('T', ' ').slice(0, 16) < now;
  }

  /** Геопозиция: {lat,lng} или null (нет прав / недоступна). */
  function getGeo() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) { resolve(null); return; }
      try {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({
            lat: Math.round(pos.coords.latitude * 1e6) / 1e6,
            lng: Math.round(pos.coords.longitude * 1e6) / 1e6,
          }),
          () => resolve(null),
          { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
        );
      } catch { resolve(null); }
    });
  }

  /* ============ вход / выход ============ */

  function showLogin(msg) {
    $('#app').hidden = true;
    $('#loginScreen').hidden = false;
    $('#loginForm').hidden = false;
    const fv = $('#forgotView');
    if (fv) fv.hidden = true;
    const err = $('#loginErr');
    if (msg) { err.textContent = msg; err.hidden = false; } else { err.hidden = true; }
  }

  function showApp() {
    $('#loginScreen').hidden = true;
    $('#app').hidden = false;
    renderProfileUi();
  }

  function logout(silent) {
    token = '';
    me = null;
    try {
      localStorage.removeItem('jetlab_token');
      localStorage.removeItem('jetlab_me');
    } catch { /* ignore */ }
    current = null;
    showLogin();
    if (!silent) toast('Вы вышли из системы');
  }

  async function login(username, password) {
    let res;
    try {
      res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
    } catch {
      throw new Error('Нет сети — вход возможен только при подключении');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Ошибка входа');
    token = data.token;
    me = data.user || null;
    try {
      localStorage.setItem('jetlab_token', token);
      localStorage.setItem('jetlab_me', JSON.stringify(me));
    } catch { /* ignore */ }
  }

  /* ============ список ============ */

  async function refresh() {
    const qs = new URLSearchParams();
    if (filter.mine) qs.set('mine', '1');
    if (filter.status) qs.set('status', filter.status);
    try {
      const data = await api('/api/field/visits' + (qs.toString() ? '?' + qs : ''));
      visits = data.visits || [];
      if (data.statuses && data.statuses.length) statuses = data.statuses;
      if (data.engineers) engineers = data.engineers;
      if (data.rights) rights = data.rights;
      renderChips();
      renderList();
      const nb = $('#newBtn');
      if (nb) nb.hidden = !rights.create;
    } catch (e) {
      if (e.message !== 'unauthorized') toast(e.message, true);
    }
  }

  function renderChips() {
    const box = $('#statusChips');
    if (!box) return;
    box.innerHTML = '';
    const all = el('button', 'chip' + (filter.status ? '' : ' is-active'), 'Все');
    all.type = 'button';
    all.addEventListener('click', () => { filter.status = ''; refresh(); });
    box.appendChild(all);
    statuses.forEach((s) => {
      const c = el('button', 'chip' + (filter.status === s.code ? ' is-active' : ''), s.name);
      c.type = 'button';
      c.addEventListener('click', () => { filter.status = s.code; refresh(); });
      box.appendChild(c);
    });
  }

  function renderList() {
    const ul = $('#visitList');
    const empty = $('#listEmpty');
    if (!ul) return;
    ul.innerHTML = '';
    if (!visits.length) {
      empty.hidden = false;
      empty.textContent = filter.status || filter.mine
        ? 'Под фильтр ничего не попало — снимите фильтр или обновите.'
        : 'Выездов пока нет.';
      return;
    }
    empty.hidden = true;
    visits.forEach((v) => {
      const li = el('li', 'visit-card');
      const top = el('div', 'visit-card__top');
      top.appendChild(el('span', 'visit-card__num', v.number));
      top.appendChild(statusPill(v.status));
      li.appendChild(top);
      li.appendChild(el('div', 'visit-card__title', v.title || v.client_name || 'Выезд'));
      li.appendChild(el('div', 'visit-card__meta', [v.client_name, v.address].filter(Boolean).join(' · ')));
      const plan = el('div', 'visit-card__plan' + (isOverdue(v) ? ' is-overdue' : ''));
      plan.textContent = [
        v.planned_at ? 'План: ' + fmtPlan(v.planned_at) : '',
        v.engineer_name ? 'Инженер: ' + v.engineer_name : '',
      ].filter(Boolean).join(' · ') || 'Без плана';
      li.appendChild(plan);
      li.addEventListener('click', () => openDetail(v.id));
      ul.appendChild(li);
    });
  }

  /* ============ карточка выезда ============ */

  async function openDetail(id) {
    $('#listScreen').hidden = true;
    $('#newScreen').hidden = true;
    $('#detailScreen').hidden = false;
    $('#detailBody').innerHTML = '';
    $('#detailBody').appendChild(el('p', 'empty', 'Загрузка…'));
    try {
      current = await api('/api/field/visits/' + id);
      renderDetail();
    } catch (e) {
      $('#detailBody').innerHTML = '';
      $('#detailBody').appendChild(el('p', 'empty', e.message === 'unauthorized' ? 'Сессия истекла' : e.message));
    }
  }

  async function reloadDetail(rerenderList) {
    if (!current) return;
    try {
      current = await api('/api/field/visits/' + current.id);
      renderDetail();
    } catch { /* ignore */ }
    if (rerenderList !== false) refresh();
  }

  function showList() {
    current = null;
    $('#detailScreen').hidden = true;
    $('#newScreen').hidden = true;
    $('#listScreen').hidden = false;
    refresh();
  }

  function renderDetail() {
    const v = current;
    const box = $('#detailBody');
    if (!v) return;
    box.innerHTML = '';

    const head = el('div', 'detail-head');
    head.appendChild(el('span', 'detail-head__num', v.number));
    head.appendChild(statusPill(v.status));
    box.appendChild(head);

    const client = el('div', 'detail-client');
    if (v.client_phone) {
      const a = el('a', null, v.client_name + (v.client_phone ? ' · ' + v.client_phone : ''));
      a.href = 'tel:' + v.client_phone.replace(/[^\d+]/g, '');
      client.appendChild(a);
    } else {
      client.textContent = v.client_name || '';
    }
    box.appendChild(client);

    // инфо-строки
    const rows = el('div', 'info-rows');
    const row = (label, valueNode) => {
      const r = el('div', 'info-row');
      r.appendChild(el('span', 'info-row__label', label));
      const val = el('span', 'info-row__value');
      if (typeof valueNode === 'string' || valueNode == null) val.textContent = valueNode || '—';
      else val.appendChild(valueNode);
      r.appendChild(val);
      rows.appendChild(r);
    };
    row('Объект', v.title || '');
    if (v.address) {
      const a = el('a', null, '🗺 ' + v.address);
      a.href = 'https://maps.google.com/?q=' + encodeURIComponent(v.address);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      row('Адрес', a);
    } else row('Адрес', '');
    row('План', v.planned_at ? fmtPlan(v.planned_at) + (isOverdue(v) ? ' (просрочен)' : '') : '');
    row('Инженер', v.engineer_name || '');
    if (v.repair_number) row('Ремонт', v.repair_number);
    box.appendChild(rows);

    // маршрутная кнопка
    if (v.address) {
      const map = el('button', 'btn btn--ghost btn--block');
      map.type = 'button';
      map.textContent = '🗺 Открыть маршрут';
      map.addEventListener('click', () => {
        window.open('https://maps.google.com/?q=' + encodeURIComponent(v.address), '_blank', 'noopener');
      });
      box.appendChild(map);
    }

    // быстрые статусы
    const next = FIELD_NEXT[v.status] || [];
    if (rights.update && next.length) {
      box.appendChild(el('div', 'section-title', 'Статус'));
      const act = el('div', 'status-actions');
      next.forEach((code) => {
        const st = statusMeta(code);
        const b = el('button', 'btn' + (code === 'cancelled' ? ' btn--danger' : ' btn--primary'), st.name);
        b.type = 'button';
        b.dataset.status = code;
        b.addEventListener('click', () => doStatus(code, b));
        act.appendChild(b);
      });
      box.appendChild(act);
    }

    // результат
    if (rights.update) {
      box.appendChild(el('div', 'section-title', 'Результат'));
      const rb = el('div', 'result-box');
      const ta = document.createElement('textarea');
      ta.value = v.result || '';
      ta.placeholder = 'Что сделано по итогам выезда';
      rb.appendChild(ta);
      const rr = el('div', 'result-row');
      const save = el('button', 'btn btn--ghost btn--sm', 'Сохранить результат');
      save.type = 'button';
      save.addEventListener('click', async () => {
        try {
          const r = await api('/api/field/visits/' + v.id, {
            method: 'PATCH', body: { result: ta.value }, label: 'результат',
          });
          if (r.__queued) toast('Сохранится при появлении сети');
          else { current = r; toast('Результат сохранён'); renderDetail(); }
        } catch (e) { toast(e.message, true); }
      });
      rr.appendChild(save);
      rb.appendChild(rr);
      box.appendChild(rb);
    }

    // ход работ
    box.appendChild(el('div', 'section-title', 'Ход работ'));
    const tl = el('div', 'repair-events');
    const KIND = { create: 'Выезд создан', status: 'Смена статуса', note: 'Заметка', work: 'Выполнено' };
    if (!v.events.length) tl.appendChild(el('p', 'empty', 'Записей пока нет.'));
    v.events.forEach((e) => {
      const item = el('div', 'repair-event');
      const meta = el('div', 'repair-event__meta');
      let what = KIND[e.kind] || e.kind;
      if (e.kind === 'status') what = (e.from_status_name || e.from_status) + ' → ' + (e.to_status_name || e.to_status);
      meta.textContent = what + ' · ' + (e.user_name || '—') + ' · ' + fmtPlan(e.created_at);
      if (e.lat != null && e.lng != null) {
        const g = el('a', null, '📍 ' + Number(e.lat).toFixed(5) + ', ' + Number(e.lng).toFixed(5));
        g.href = 'https://maps.google.com/?q=' + e.lat + ',' + e.lng;
        g.target = '_blank';
        g.rel = 'noopener noreferrer';
        meta.appendChild(g);
      }
      item.appendChild(meta);
      if (e.text) item.appendChild(document.createTextNode(e.text));
      tl.appendChild(item);
    });
    box.appendChild(tl);

    if (rights.update) {
      const noteRow = el('div', 'note-row');
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.maxLength = 500;
      inp.placeholder = 'Новая заметка…';
      const add = el('button', 'btn btn--ghost', 'Добавить');
      add.type = 'button';
      add.addEventListener('click', async () => {
        const text = inp.value.trim();
        if (text.length < 2) { toast('Введите текст заметки', true); return; }
        try {
          const r = await api('/api/field/visits/' + v.id + '/events', {
            method: 'POST', body: { text }, label: 'заметка',
          });
          if (r.__queued) {
            v.events.push({
              id: 'local-' + Date.now(), kind: 'note', text,
              user_name: me && me.full_name, created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
            });
            toast('Заметка сохранится при появлении сети');
          } else {
            v.events.push(r);
            toast('Заметка добавлена');
          }
          inp.value = '';
          renderDetail();
        } catch (e) { toast(e.message, true); }
      });
      noteRow.append(inp, add);
      box.appendChild(noteRow);
    }

    // удаление (только право delete)
    if (rights.delete) {
      const del = el('button', 'btn btn--danger btn--block');
      del.type = 'button';
      del.textContent = 'Удалить выезд';
      del.style.marginTop = '18px';
      del.addEventListener('click', async () => {
        if (!window.confirm('Удалить выезд ' + v.number + '? Действие необратимо.')) return;
        try {
          await api('/api/field/visits/' + v.id, { method: 'DELETE' });
          toast('Выезд удалён');
          showList();
        } catch (e) { toast(e.message, true); }
      });
      box.appendChild(del);
    }
  }

  /** Смена статуса с гео-меткой (гео опционально: нет — статус без координат). */
  async function doStatus(code, btn) {
    if (!current) return;
    const labels = Array.from(document.querySelectorAll('.status-actions .btn'));
    labels.forEach((b) => { b.disabled = true; });
    if (btn) btn.textContent = 'Геопозиция…';
    const geo = await getGeo();
    const body = { status: code };
    if (geo) { body.lat = geo.lat; body.lng = geo.lng; }
    try {
      const r = await api('/api/field/visits/' + current.id, {
        method: 'PATCH', body, label: 'статус: ' + code,
      });
      if (r.__queued) {
        // оптимистично: очередь дошлёт при появлении сети
        current.status = code;
        const st = statusMeta(code);
        current.status_name = st.name;
        current.status_color = st.color;
        current.events.push({
          id: 'local-' + Date.now(), kind: 'status', text: '',
          from_status_name: null, to_status_name: st.name,
          user_name: me && me.full_name, created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
          lat: geo ? geo.lat : null, lng: geo ? geo.lng : null,
        });
        toast('Статус сохранится при появлении сети');
        renderDetail();
      } else {
        current = r;
        renderDetail();
        toast('Статус: ' + statusMeta(code).name);
      }
      refresh();
    } catch (e) {
      toast(e.message, true);
      renderDetail();
    }
  }

  /* ============ новый выезд ============ */

  async function openNew() {
    $('#listScreen').hidden = true;
    $('#detailScreen').hidden = true;
    $('#newScreen').hidden = false;
    const form = $('#newForm');
    form.reset();
    const cs = $('#clientSel');
    if (cs.options.length <= 1) {
      try {
        const list = await api('/api/crm/clients?limit=500');
        const clients = Array.isArray(list) ? list : (list.clients || []);
        clients.forEach((c) => {
          const o = document.createElement('option');
          o.value = c.id;
          o.textContent = c.name + (c.phone ? ' · ' + c.phone : '');
          cs.appendChild(o);
        });
      } catch (e) { toast(e.message, true); }
    }
    const es = $('#engSel');
    if (es.options.length <= 1) {
      engineers.forEach((u) => {
        const o = document.createElement('option');
        o.value = u.id;
        o.textContent = u.full_name || u.username;
        es.appendChild(o);
      });
      if (me) es.value = String(me.id);
    }
  }

  async function submitNew(e) {
    e.preventDefault();
    const form = e.target;
    const body = {
      client_id: form.elements.client_id.value ? Number(form.elements.client_id.value) : null,
      title: form.elements.title.value.trim(),
      address: form.elements.address.value.trim(),
      planned_at: form.elements.planned_at.value ? form.elements.planned_at.value.replace('T', ' ') : '',
      engineer_id: form.elements.engineer_id.value ? Number(form.elements.engineer_id.value) : null,
    };
    if (!body.client_id) { toast('Выберите клиента', true); return; }
    try {
      const created = await api('/api/field/visits', {
        method: 'POST', body, label: 'новый выезд',
      });
      if (created.__queued) {
        toast('Выезд создастся при появлении сети');
        showList();
      } else {
        toast('Выезд ' + created.number + ' создан');
        await refresh();
        await openDetail(created.id);
      }
    } catch (err) { toast(err.message, true); }
  }

  /* ============ запуск ============ */

  /* ============ профиль: меню, аватар, почта, пароль ============ */

  function initialsOf(name) {
    const parts = String(name || '').trim().split(/\s+/);
    return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }

  /** Есть ли право (меню ссылок по правам; без списка прав — только admin). */
  function hasPerm(p) {
    if (!me) return false;
    const perms = me.permissions;
    if (!Array.isArray(perms)) return me.role === 'admin';
    return perms.includes('*') || perms.includes(p);
  }

  /** Аватар в кнопке топбара + видимость ссылок меню. */
  function renderProfileUi() {
    const av = $('#profileAv');
    if (av) {
      av.innerHTML = '';
      if (me && me.avatar) {
        const img = document.createElement('img');
        img.src = '/api/users/' + me.id + '/avatar?v=' + encodeURIComponent(me.avatar);
        img.alt = '';
        av.appendChild(img);
      } else {
        av.textContent = initialsOf(me ? (me.full_name || me.username) : '?');
      }
    }
    const btn = $('#profileBtn');
    if (btn && me) btn.title = 'Профиль: ' + (me.full_name || me.username);
    const mAdmin = $('#menuAdmin');
    const mCrm = $('#menuCrm');
    if (mAdmin) mAdmin.hidden = !hasPerm('dashboard.view');
    if (mCrm) mCrm.hidden = !hasPerm('crm.view');
  }

  /** Уменьшение картинки для аватара: canvas → JPEG ≤256px. */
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

  async function busy(btn, label, fn) {
    if (btn.disabled) return;
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = label || 'Сохранение…';
    try { await fn(); } finally { btn.disabled = false; btn.textContent = old; }
  }

  function closeProfile() {
    const m = $('#profileModal');
    if (m) m.hidden = true;
  }

  /** Модалка профиля: аватар, ФИО, почта, смена пароля. */
  function openProfile() {
    if (!me) return;
    const bodyEl = $('#profileBody');
    bodyEl.innerHTML = '';

    // аватар
    const avBox = el('div', 'profile-av');
    const avImg = el('div', 'profile-av__img');
    const renderAv = () => {
      avImg.innerHTML = '';
      if (me.avatar) {
        const img = document.createElement('img');
        img.src = '/api/users/' + me.id + '/avatar?v=' + encodeURIComponent(me.avatar);
        img.alt = '';
        avImg.appendChild(img);
      } else {
        avImg.textContent = initialsOf(me.full_name || me.username);
      }
    };
    renderAv();
    const avBtns = el('div', 'profile-av__btns');
    const file = document.createElement('input');
    file.type = 'file';
    file.accept = 'image/png,image/jpeg,image/webp';
    file.hidden = true;
    const up = el('button', 'btn btn--ghost btn--sm', 'Загрузить фото');
    up.type = 'button';
    up.addEventListener('click', () => file.click());
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      await busy(up, 'Загрузка…', async () => {
        try {
          const dataUrl = await resizeImage(f, 256);
          const r = await (await fetch('/api/profile/avatar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ image: dataUrl }),
          })).json();
          if (r.error) throw new Error(r.error);
          me.avatar = r.avatar;
          try { localStorage.setItem('jetlab_me', JSON.stringify(me)); } catch { /* ignore */ }
          renderAv();
          renderProfileUi();
          toast('Аватар обновлён');
        } catch (e) { toast(e.message || 'Ошибка загрузки', true); }
        file.value = '';
      });
    });
    avBtns.appendChild(up);
    if (me.avatar) {
      const delAv = el('button', 'btn btn--ghost btn--sm', 'Удалить аватар');
      delAv.type = 'button';
      delAv.addEventListener('click', async () => {
        await busy(delAv, 'Удаление…', async () => {
          try {
            const r = await (await fetch('/api/profile/avatar', {
              method: 'DELETE',
              headers: { Authorization: 'Bearer ' + token },
            })).json();
            if (r.error) throw new Error(r.error);
            me.avatar = '';
            try { localStorage.setItem('jetlab_me', JSON.stringify(me)); } catch { /* ignore */ }
            renderAv();
            renderProfileUi();
            toast('Аватар удалён');
          } catch (e) { toast(e.message || 'Ошибка', true); }
        });
      });
      avBtns.appendChild(delAv);
    }
    avBox.append(avImg, avBtns, file);
    bodyEl.appendChild(avBox);

    // поля
    const mk = (label, type, value, ro) => {
      const wrap = el('label', 'field');
      const span = document.createElement('span');
      span.textContent = label;
      const inp = document.createElement('input');
      if (type) inp.type = type;
      inp.value = value || '';
      if (ro) inp.readOnly = true;
      wrap.append(span, inp);
      bodyEl.appendChild(wrap);
      return inp;
    };
    const fName = mk('Имя / ФИО', 'text', me.full_name);
    const fEmail = mk('Почта (для восстановления пароля)', 'email', me.email);
    mk('Логин', 'text', me.username, true);
    mk('Роль', 'text', me.role_name || me.role, true);

    const save = el('button', 'btn btn--primary', 'Сохранить');
    save.type = 'button';
    save.addEventListener('click', () => busy(save, 'Сохранение…', async () => {
      try {
        const res = await fetch('/api/profile', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ full_name: fName.value, email: fEmail.value }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Ошибка');
        Object.assign(me, data);
        try { localStorage.setItem('jetlab_me', JSON.stringify(me)); } catch { /* ignore */ }
        renderProfileUi();
        toast('Профиль сохранён');
        closeProfile();
      } catch (e) { toast(e.message, true); }
    }));
    bodyEl.appendChild(save);

    // смена пароля
    const pwSec = el('div', 'profile-pw');
    const pwTitle = el('div', 'profile-pw__title', 'Смена пароля');
    pwSec.appendChild(pwTitle);
    const mkPw = (label) => {
      const wrap = el('label', 'field');
      const span = document.createElement('span');
      span.textContent = label;
      const inp = document.createElement('input');
      inp.type = 'password';
      wrap.append(span, inp);
      pwSec.appendChild(wrap);
      return inp;
    };
    const pCur = mkPw('Текущий пароль');
    const pNew = mkPw('Новый пароль');
    const pRep = mkPw('Повторите новый');
    const pwBtn = el('button', 'btn btn--ghost', 'Сменить пароль');
    pwBtn.type = 'button';
    pwBtn.addEventListener('click', () => busy(pwBtn, 'Смена…', async () => {
      if (pNew.value !== pRep.value) return toast('Пароли не совпадают', true);
      try {
        const res = await fetch('/api/admin/password', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ currentPassword: pCur.value, newPassword: pNew.value }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Ошибка');
        toast('Пароль изменён — войдите заново');
        setTimeout(() => { closeProfile(); logout(true); showLogin('Пароль обновлён — войдите заново'); }, 900);
      } catch (e) { toast(e.message, true); }
    }));
    pwSec.appendChild(pwBtn);
    bodyEl.appendChild(pwSec);

    $('#profileModal').hidden = false;
  }

  async function boot() {
    try {
      const fresh = await api('/api/auth/me');
      me = fresh;
      try { localStorage.setItem('jetlab_me', JSON.stringify(me)); } catch { /* ignore */ }
    } catch (e) {
      if (e.message === 'unauthorized') return; // logout уже показал вход
      // офлайн — берём сохранённого пользователя
      try { me = JSON.parse(localStorage.getItem('jetlab_me') || 'null'); } catch { me = null; }
    }
    showApp();
    await updateBadges();
    await refresh();
    if ((await queueAll()).length) flushQueue();
  }

  function bind() {
    // вход
    $('#loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        await login(e.target.elements.username.value.trim(), e.target.elements.password.value);
        e.target.reset();
        await boot();
      } catch (err) {
        showLogin(err.message);
      } finally {
        btn.disabled = false;
      }
    });

    // меню профиля (топбар)
    $('#profileBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = $('#profileMenu');
      menu.hidden = !menu.hidden;
      $('#profileBtn').setAttribute('aria-expanded', String(!menu.hidden));
    });
    document.addEventListener('click', (e) => {
      const menu = $('#profileMenu');
      if (!menu || menu.hidden) return;
      if (menu.contains(e.target) || $('#profileBtn').contains(e.target)) return;
      menu.hidden = true;
      $('#profileBtn').setAttribute('aria-expanded', 'false');
    });
    $('#menuProfile').addEventListener('click', () => {
      $('#profileMenu').hidden = true;
      openProfile();
    });
    $('#menuLogout').addEventListener('click', () => {
      $('#profileMenu').hidden = true;
      logout();
    });
    $('#profileClose').addEventListener('click', closeProfile);
    $('#profileOverlay').addEventListener('click', closeProfile);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('#profileModal').hidden) { closeProfile(); return; }
      const menu = $('#profileMenu');
      if (menu && !menu.hidden) {
        menu.hidden = true;
        $('#profileBtn').setAttribute('aria-expanded', 'false');
      }
    });

    // восстановление пароля по почте (ссылка из письма открывается в /admin/)
    $('#forgotLink').addEventListener('click', () => {
      const msg = $('#forgotMsg');
      msg.hidden = true;
      msg.textContent = '';
      $('#loginForm').hidden = true;
      $('#forgotView').hidden = false;
      $('#forgotEmail').focus();
    });
    $('#forgotBack').addEventListener('click', () => {
      $('#forgotView').hidden = true;
      $('#loginForm').hidden = false;
    });
    $('#forgotSend').addEventListener('click', () => busy($('#forgotSend'), 'Отправка…', async () => {
      const msg = $('#forgotMsg');
      msg.hidden = true;
      try {
        const res = await fetch('/api/auth/forgot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: $('#forgotEmail').value.trim() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Ошибка');
        msg.textContent = data.message || 'Письмо отправлено';
        msg.classList.add('is-ok');
        msg.hidden = false;
      } catch (e) {
        msg.textContent = e.message;
        msg.classList.remove('is-ok');
        msg.hidden = false;
      }
    }));

    // топбар
    $('#refreshBtn').addEventListener('click', async () => {
      if ((await queueAll()).length) flushQueue();
      else await refresh();
      toast('Обновлено');
    });
    $('#logoutBtn').addEventListener('click', () => logout());

    // список
    $('#mineOnly').addEventListener('change', (e) => {
      filter.mine = e.target.checked;
      refresh();
    });
    $('#newBtn').addEventListener('click', openNew);
    $('#backBtn').addEventListener('click', showList);
    $('#newBackBtn').addEventListener('click', showList);
    $('#newForm').addEventListener('submit', submitNew);

    // сеть
    window.addEventListener('online', () => { setOffline(false); flushQueue(); });
    window.addEventListener('offline', () => setOffline(true));

    // установка PWA
    let deferredPrompt = null;
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      $('#installBtn').hidden = false;
    });
    $('#installBtn').addEventListener('click', async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch { /* ignore */ }
      deferredPrompt = null;
      $('#installBtn').hidden = true;
    });

    // Service Worker (офлайн-оболочка + кэш GET)
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => { /* не критично */ });
    }
  }

  function start() {
    bind();
    try { token = localStorage.getItem('jetlab_token') || ''; } catch { token = ''; }
    try { me = JSON.parse(localStorage.getItem('jetlab_me') || 'null'); } catch { me = null; }
    if (token) boot();
    else showLogin();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
