/* JetLab — виджет чата техподдержки на публичном сайте.
   Тема создаётся анонимно (visitor_token в localStorage), затем привязывается
   к аккаунту клиента при регистрации/входе. Офлайн-письма от поддержки уходят
   только зарегистрированным клиентам (см. support-api). */
(function () {
  'use strict';

  const LS_TOKEN = 'jetlab_support_token';
  const $ = (s, r) => (r || document).querySelector(s);

  let token = null;
  try { token = localStorage.getItem(LS_TOKEN); } catch { /* ignore */ }
  let threadId = null;
  let pollTimer = null;
  let currentName = '';

  function toast(msg, isErr) {
    const el = $('#siteToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('is-err', !!isErr);
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtTime(s) {
    if (!s) return '';
    const d = new Date(String(s).replace(' ', 'T') + (String(s).length === 16 ? ':00' : ''));
    if (isNaN(d)) return '';
    return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    // сервер читает токен посетителя из X-Visitor-Token (не из Authorization)
    if (token) headers['X-Visitor-Token'] = token;
    // токен аккаунта клиента — тема привязывается к аккаунту (для офлайн-писем)
    try {
      const sess = JSON.parse(localStorage.getItem('jetlab_site_session') || 'null');
      if (sess && sess.token) headers['X-Site-Token'] = sess.token;
    } catch { /* ignore */ }
    if (opts.body && typeof opts.body !== 'string') {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, Object.assign({}, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || 'Ошибка запроса');
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /* ---------- разметка ---------- */
  const fab = document.createElement('button');
  fab.type = 'button';
  fab.className = 'chat-fab';
  fab.setAttribute('aria-label', 'Чат с поддержкой');
  fab.innerHTML = '<span class="chat-fab__icon" aria-hidden="true">💬</span>';
  const badgeEl = document.createElement('span');
  badgeEl.className = 'chat-fab__badge';
  badgeEl.hidden = true;
  fab.appendChild(badgeEl);
  document.body.appendChild(fab);

  const panel = document.createElement('div');
  panel.className = 'chat-panel';
  panel.hidden = true;
  panel.innerHTML =
    '<div class="chat-panel__head">' +
    '  <div><b>Поддержка JetLab</b><div class="chat-panel__sub">Отвечаем в рабочее время</div></div>' +
    '  <button type="button" class="chat-panel__close" aria-label="Свернуть чат" title="Свернуть в значок">✕</button>' +
    '</div>' +
    '<form class="chat-meta" hidden>' +
    '  <p class="chat-meta__hint">Опишите вопрос — ответим здесь же; зарегистрированным клиентам дублируем на почту.</p>' +
    '  <label>Вопрос<textarea name="text" rows="3" minlength="2" placeholder="Что случилось с устройством?" required></textarea></label>' +
    '  <label>Как к вам обращаться?<input name="name" maxlength="100" placeholder="Имя" required></label>' +
    '  <label>Email (для уведомлений, необязательно)<input name="email" type="email" placeholder="you@example.com"></label>' +
    '  <button class="btn btn--primary" type="submit">Начать чат</button>' +
    '</form>' +
    '<div class="chat-msgs" hidden></div>' +
    '<form class="chat-reply" hidden>' +
    '  <textarea name="body" rows="2" placeholder="Сообщение…" required></textarea>' +
    '  <button class="btn btn--primary" type="submit">Отправить</button>' +
    '</form>' +
    '<div class="chat-panel__foot">Чат работает и без регистрации — но письма-уведомления уходят только клиентам с аккаунтом.</div>';
  document.body.appendChild(panel);

  // живое уведомление для онлайн-клиента: ответ поддержки приходит, пока
  // страница открыта (панель может быть свёрнута) — карточка слева внизу
  const notice = document.createElement('div');
  notice.className = 'site-notice';
  notice.hidden = true;
  notice.innerHTML =
    '<button type="button" class="site-notice__close" aria-label="Скрыть уведомление">✕</button>' +
    '<b class="site-notice__title">Поддержка ответила</b>' +
    '<p class="site-notice__text"></p>';
  document.body.appendChild(notice);

  const metaForm = $('.chat-meta', panel);
  const msgsBox = $('.chat-msgs', panel);
  const replyForm = $('.chat-reply', panel);
  const closeBtn = $('.chat-panel__close', panel);

  /* ---------- состояние/открытие ---------- */
  /* ---------- уведомления: бейдж непрочитанных на значке ---------- */
  const LS_SEEN = 'jetlab_support_seen'; // { [threadId]: id последнего просмотренного }
  let badgeTimer = null;

  function readSeen(tid) {
    try { return Number(JSON.parse(localStorage.getItem(LS_SEEN) || '{}')[tid] || 0); } catch { return 0; }
  }
  function writeSeen(tid, id) {
    try {
      const m = JSON.parse(localStorage.getItem(LS_SEEN) || '{}');
      m[tid] = id;
      localStorage.setItem(LS_SEEN, JSON.stringify(m));
    } catch { /* ignore */ }
  }
  /** Счётчик ответов поддержки, которые клиент ещё не открыл. */
  function updateFabBadge(msgs) {
    if (!badgeEl) return;
    if (!threadId) { badgeEl.hidden = true; return; }
    const seen = readSeen(threadId);
    const n = (msgs || []).filter((m) => Number(m.id) > seen && m.author !== 'visitor').length;
    badgeEl.hidden = n === 0;
    badgeEl.textContent = n > 9 ? '9+' : String(n);
  }
  function markSeen(msgs) {
    if (!threadId || !msgs || !msgs.length) return;
    writeSeen(threadId, Math.max(...msgs.map((m) => Number(m.id) || 0)));
    updateFabBadge(msgs);
  }
  /** Один опрос, когда панель свёрнута: панель не трогаем, бейдж обновляем. */
  async function checkBadge() {
    if (!token || !panel.hidden) return;
    try {
      const res = await api('/api/support/thread');
      threadId = res.thread.id;
      updateFabBadge(res.messages || []);
      notifyIfNew(res.messages || []);
    } catch { /* тихо: сеть/401 — следующий тик */ }
  }
  /** Таймер фонового опроса: нужен только когда есть тема и панель свёрнута. */
  function syncBadgeTimer() {
    const need = !!token && panel.hidden;
    if (need && !badgeTimer) {
      badgeTimer = setInterval(checkBadge, 45000);
      checkBadge(); // сразу: ответ мог прийти, пока страница была закрыта
    } else if (!need && badgeTimer) {
      clearInterval(badgeTimer);
      badgeTimer = null;
    }
  }

  const LS_NOTIFIED = 'jetlab_support_notified'; // уже показанные уведомления { [threadId]: id }
  let noticeTimer = null;

  function readNotified(tid) {
    try { return Number(JSON.parse(localStorage.getItem(LS_NOTIFIED) || '{}')[tid] || 0); } catch { return 0; }
  }
  function writeNotified(tid, id) {
    try {
      const m = JSON.parse(localStorage.getItem(LS_NOTIFIED) || '{}');
      m[tid] = id;
      localStorage.setItem(LS_NOTIFIED, JSON.stringify(m));
    } catch { /* ignore */ }
  }
  function hideNotice() {
    notice.hidden = true;
    if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
  }
  /** Показать уведомление о новом ответе (только при свёрнутой панели, один раз). */
  function notifyIfNew(msgs) {
    if (!panel.hidden || !threadId) return;
    const seen = readSeen(threadId);
    const notified = readNotified(threadId);
    const fresh = (msgs || []).filter((m) => {
      const id = Number(m.id) || 0;
      return id > seen && id > notified && m.author !== 'visitor';
    });
    if (!fresh.length) return;
    const ids = fresh.map((m) => Number(m.id) || 0);
    writeNotified(threadId, Math.max(...ids));
    const last = fresh[fresh.length - 1];
    notice.querySelector('.site-notice__text').textContent =
      (last.author === 'auto' ? 'Автоответчик: ' : '') + String(last.text || '').slice(0, 160);
    notice.hidden = false;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(hideNotice, 10000); // сама скрывается через 10 с
  }
  notice.addEventListener('click', (e) => {
    if (e.target.closest('.site-notice__close')) { hideNotice(); return; }
    hideNotice();
    setOpen(true); // открыть чат (просмотр сбрасывает счётчики)
  });

  let hideTimer = null;
  function setOpen(v) {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (v) {
      panel.classList.remove('is-collapsing');
      panel.hidden = false;
      fab.classList.add('is-open');
      ensureThread().catch(() => { /* показано внутри */ });
      if (!pollTimer) pollTimer = setInterval(refresh, 15000);
      syncBadgeTimer();
      return;
    }
    // Свёртка в значок: панель скрывается (с анимацией), но НЕ закрывается —
    // тема, токен и переписка сохраняются, повторное открытие продолжает чат.
    fab.classList.remove('is-open');
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (panel.hidden) return;
    panel.classList.add('is-collapsing');
    hideTimer = setTimeout(() => {
      panel.classList.remove('is-collapsing');
      panel.hidden = true;
      hideTimer = null;
      syncBadgeTimer();
    }, 160);
  }
  fab.addEventListener('click', () => setOpen(panel.hidden));
  closeBtn.addEventListener('click', () => setOpen(false));

  /** Открыть конкретное обращение (из «Мои обращения» в профиле): токен темы
      выдаётся серверу только владельцу по аккаунту (X-Site-Token). */
  async function openThread(id) {
    try {
      let stok = '';
      try {
        const sess = JSON.parse(localStorage.getItem('jetlab_site_session') || 'null');
        stok = (sess && sess.token) || '';
      } catch { /* ignore */ }
      const res = await fetch('/api/site/threads/' + id, {
        headers: stok ? { 'X-Site-Token': stok } : {},
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Не удалось открыть обращение');
      token = data.visitor_token;
      threadId = data.thread.id;
      currentName = data.thread.name || '';
      try { localStorage.setItem(LS_TOKEN, token); } catch { /* ignore */ }
      setOpen(true);
    } catch (e) {
      toast(e.message, true);
    }
  }

  window.jetlabSupport = { open: () => setOpen(true), close: () => setOpen(false), openThread };
  syncBadgeTimer(); // страница открыта, панель свёрнута — проверить бейдж сразу

  // ссылка из письма-ответа поддержки (/?thread=N) — открываем чат
  try {
    if (new URLSearchParams(location.search).get('thread')) setOpen(true);
  } catch { /* ignore */ }

  /* ---------- тема ---------- */
  async function ensureThread() {
    if (threadId) { await refresh(); return; }
    if (token) {
      try {
        const res = await api('/api/support/thread');
        threadId = res.thread.id;
        currentName = res.thread.name || '';
        render(res.messages || []);
        return;
      } catch (e) {
        // валидность токена решают только 400/404 — сбой сети не должен обнулять чат
        if (e.status !== 400 && e.status !== 404) {
          toast('Не удалось загрузить переписку — попробуйте позже', true);
          if (threadId) { refresh().catch(() => {}); return; }
        } else {
          token = null;
          threadId = null;
          try { localStorage.removeItem(LS_TOKEN); } catch { /* ignore */ }
          syncBadgeTimer();
        }
      }
    }
    metaForm.hidden = false;
    msgsBox.hidden = true;
    replyForm.hidden = true;
  }

  metaForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(metaForm);
    const btn = metaForm.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const res = await api('/api/support/start', {
        method: 'POST',
        body: { text: fd.get('text'), name: fd.get('name'), email: fd.get('email') },
      });
      token = res.visitor_token;
      threadId = res.thread.id;
      currentName = fd.get('name') || '';
      try { localStorage.setItem(LS_TOKEN, token); } catch { /* ignore */ }
      metaForm.hidden = true;
      render(res.messages || []);
      toast('Чат открыт — пишите!');
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  replyForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(replyForm);
    const btn = replyForm.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const res = await api('/api/support/messages', { method: 'POST', body: { text: fd.get('body') } });
      replyForm.querySelector('textarea').value = '';
      render(res.messages || []);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  async function refresh() {
    if (!threadId) return;
    try {
      const res = await api('/api/support/thread');
      render(res.messages || []);
    } catch { /* тихо: сеть/401 — при следующем открытии восстановится */ }
  }

  function render(msgs) {
    msgsBox.hidden = false;
    replyForm.hidden = false;
    if (!msgs.length) {
      msgsBox.innerHTML = '<div class="chat-msg chat-msg--auto"><div class="chat-msg__text">Здравствуйте! Опишите проблему — мы ответим здесь.</div></div>';
      return;
    }
    if (!panel.hidden) markSeen(msgs); else updateFabBadge(msgs);
    msgsBox.innerHTML = msgs.map((m) => {
      const mine = m.author === 'visitor';
      const who = m.author === 'auto' ? 'Автоответчик'
        : m.author === 'staff' ? (m.user_name || 'Поддержка')
        : (currentName || 'Вы');
      return '<div class="chat-msg' + (mine ? ' is-own' : '') + (m.author === 'auto' ? ' chat-msg--auto' : '') + '">' +
        '<div class="chat-msg__meta">' + esc(who) + ' · ' + esc(fmtTime(m.created_at)) + '</div>' +
        '<div class="chat-msg__text">' + esc(m.text || '') + '</div></div>';
    }).join('');
    msgsBox.scrollTop = msgsBox.scrollHeight;
  }
})();
