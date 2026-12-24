/* JetLab — вход/регистрация клиентов на публичном сайте.
   Аккаунт подтверждается письмом с no-reply@ (/?confirm=<token>).
   Чат поддержки привязывается к аккаунту автоматически — письма-уведомления
   уходят только зарегистрированным клиентам (см. support-api). */
(function () {
  'use strict';

  const LS = 'jetlab_site_session';
  const $ = (s, r) => (r || document).querySelector(s);

  let session = null;
  try { session = JSON.parse(localStorage.getItem(LS) || 'null'); } catch { session = null; }

  function toast(msg, isErr) {
    const el = $('#siteToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('is-err', !!isErr);
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 4000);
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    if (session && session.token) headers.Authorization = 'Bearer ' + session.token;
    if (opts.body && typeof opts.body !== 'string') {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, Object.assign({}, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Ошибка запроса');
    return data;
  }

  const accountBtn = $('#accountBtn');

  function setAccountBtn() {
    if (!accountBtn) return;
    accountBtn.textContent = session && session.user ? 'Кабинет' : 'Вход';
    accountBtn.classList.toggle('is-auth', !!(session && session.user));
  }

  function saveSession(token, user) {
    session = { token, user };
    try { localStorage.setItem(LS, JSON.stringify(session)); } catch { /* ignore */ }
    setAccountBtn();
  }

  function clearSession() {
    session = null;
    try { localStorage.removeItem(LS); } catch { /* ignore */ }
    setAccountBtn();
  }

  /* ---------- модалка ---------- */
  let root = null;

  function closeModal() {
    if (root) { root.hidden = true; root.innerHTML = ''; }
  }

  function openModal(view) {
    if (!root) {
      root = document.createElement('div');
      root.id = 'siteModalRoot';
      root.hidden = true;
      document.body.appendChild(root);
    }
    root.hidden = false;
    root.innerHTML =
      '<div class="site-modal-overlay"><div class="site-modal" role="dialog" aria-modal="true">' +
      '<div class="site-modal__head"><h3 id="siteModalTitle">Вход</h3><button type="button" class="site-modal__close" aria-label="Закрыть">✕</button></div>' +
      '<div class="site-modal__body"></div></div></div>';
    root.querySelector('.site-modal__close').addEventListener('click', closeModal);
    root.querySelector('.site-modal-overlay').addEventListener('mousedown', (e) => {
      if (e.target.classList.contains('site-modal-overlay')) closeModal();
    });
    root.querySelector('.site-modal').classList.toggle('site-modal--wide', view === 'account');
    const body = root.querySelector('.site-modal__body');
    if (view === 'account') renderAccount(body);
    else renderAuth(body, view || 'login');
  }

  function renderAuth(body, view) {
    $('#siteModalTitle', root).textContent = view === 'register' ? 'Регистрация' : 'Вход';
    const tabs = document.createElement('div');
    tabs.className = 'site-tabs';
    tabs.innerHTML =
      '<button type="button" class="site-tab' + (view === 'login' ? ' is-active' : '') + '" data-v="login">Вход</button>' +
      '<button type="button" class="site-tab' + (view === 'register' ? ' is-active' : '') + '" data-v="register">Регистрация</button>';
    tabs.addEventListener('click', (e) => {
      const b = e.target.closest('.site-tab');
      if (b) openModal(b.dataset.v);
    });
    body.appendChild(tabs);

    const f = document.createElement('form');
    if (view === 'login') {
      f.innerHTML =
        '<label>Email<input name="email" type="email" autocomplete="email" required></label>' +
        '<label>Пароль<input name="password" type="password" autocomplete="current-password" required></label>' +
        '<p class="site-form__msg" data-msg></p>' +
        '<button class="btn btn--primary" type="submit">Войти</button>';
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(f);
        const msg = f.querySelector('[data-msg]');
        msg.textContent = '';
        try {
          const res = await api('/api/site/login', { method: 'POST', body: { email: fd.get('email'), password: fd.get('password') } });
          saveSession(res.token, res.user);
          closeModal();
          toast('Вы вошли: ' + (res.user.name || res.user.email));
        } catch (err) {
          if (err.message.includes('подтверждён')) {
            msg.innerHTML = err.message + ' <button type="button" class="link-btn" data-resend>Отправить снова</button>';
            const rb = msg.querySelector('[data-resend]');
            if (rb) rb.addEventListener('click', async () => {
              try {
                const r2 = await api('/api/site/resend-confirm', { method: 'POST', body: { email: fd.get('email') } });
                toast(r2.message || 'Письмо отправлено');
              } catch (e2) { toast(e2.message, true); }
            });
          } else {
            msg.textContent = err.message;
          }
        }
      });
    } else {
      f.innerHTML =
        '<label>Имя<input name="name" maxlength="100" placeholder="Как к вам обращаться" required></label>' +
        '<div class="site-form__row">' +
        '<label>Email<input name="email" type="email" autocomplete="email" required></label>' +
        '<label>Телефон<input name="phone" type="tel" maxlength="30" placeholder="+7 …"></label>' +
        '</div>' +
        '<label>Пароль<input name="password" type="password" autocomplete="new-password" minlength="6" required></label>' +
        '<label class="site-agree"><input type="checkbox" name="agreed" required>' +
        '<span>Я принимаю <a href="/offer" target="_blank" rel="noopener">публичную оферту и пользовательское соглашение</a>, ' +
        'согласен на обработку персональных данных</span></label>' +
        '<p class="site-form__hint">Подтверждение аккаунта придёт письмом с no-reply@ — после него откроются уведомления чата на почту.</p>' +
        '<p class="site-form__msg" data-msg></p>' +
        '<button class="btn btn--primary" type="submit">Зарегистрироваться</button>';
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(f);
        const msg = f.querySelector('[data-msg]');
        msg.textContent = '';
        try {
          const res = await api('/api/site/register', {
            method: 'POST',
            body: {
              name: fd.get('name'), email: fd.get('email'), phone: fd.get('phone'),
              password: fd.get('password'), agreed: fd.get('agreed') === 'on',
            },
          });
          if (res.confirm_url) {
            msg.classList.add('is-ok');
            msg.innerHTML = 'Аккаунт создан. Подтвердите: <a href="' + res.confirm_url + '">открыть ссылку подтверждения</a>';
          } else {
            msg.classList.add('is-ok');
            msg.textContent = res.message || 'Письмо подтверждения отправлено — проверьте почту';
          }
        } catch (err) {
          msg.textContent = err.message;
        }
      });
    }
    body.appendChild(f);
  }

  function renderAccount(body) {
    const user = (session && session.user) || {};
    $('#siteModalTitle', root).textContent = 'Личный кабинет';
    body.innerHTML =
      '<div class="site-account">' +
      '<div class="site-account__name">' + escapeHtml(user.name || 'Клиент') + '</div>' +
      '<div class="site-account__email">' + escapeHtml(user.email || '') + '</div>' +
      (user.confirmed ? '<span class="site-account__badge">Почта подтверждена</span>'
        : '<span class="site-account__badge is-warn">Почта не подтверждена</span>') +
      '</div>' +

      '<div class="site-account__grid">' +

      '<div class="site-account__block">' +
      '<div class="site-account__threads-title">Мои данные</div>' +
      '<form class="site-account__form" data-profile>' +
      '<label>Имя<input name="name" maxlength="120" value="' + escapeHtml(user.name || '') +
      '" placeholder="Как к вам обращаться"></label>' +
      '<label>Телефон<input name="phone" maxlength="32" value="' + escapeHtml(user.phone || '') +
      '" placeholder="+7 (___) ___-__-__" inputmode="tel"></label>' +
      '<button class="btn btn--primary" type="submit">Сохранить</button>' +
      '<p class="site-form__msg" data-msg></p>' +
      '</form>' +
      '</div>' +

      '<div class="site-account__block">' +
      '<div class="site-account__threads-title">Смена пароля</div>' +
      '<form class="site-account__form" data-pass>' +
      '<label>Текущий пароль<input type="password" name="current" autocomplete="current-password" required></label>' +
      '<label>Новый пароль<input type="password" name="next" autocomplete="new-password" minlength="8" required></label>' +
      '<button class="btn" type="submit">Сменить пароль</button>' +
      '<p class="site-form__msg" data-msg></p>' +
      '</form>' +
      '</div>' +

      '<div class="site-account__block">' +
      '<div class="site-account__threads-title">Уведомления</div>' +
      '<label class="site-account__toggle">' +
      '<input type="checkbox" data-notify' + (user.email_notify === false ? '' : ' checked') + '>' +
      ' Присылать письма на почту о ответах поддержки</label>' +
      '<p class="site-form__hint">Если вкладка чата закрыта, ответы приходят письмом.</p>' +
      '</div>' +

      '<div class="site-account__block site-account__block--threads">' +
      '<div class="site-account__threads-title">Мои обращения</div>' +
      '<div class="site-account__threads-list" data-threads><p class="site-form__hint">Загрузка…</p></div>' +
      '</div>' +

      '</div>' +

      '<div class="site-account__actions">' +
      '<button type="button" class="btn" data-logout>Выйти</button>' +
      '</div>';

    // мои данные: имя и телефон
    body.querySelector('[data-profile]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.currentTarget;
      const msg = f.querySelector('[data-msg]');
      msg.textContent = '';
      const fd = new FormData(f);
      try {
        const updated = await api('/api/site/me', {
          method: 'PATCH',
          body: { name: String(fd.get('name') || ''), phone: String(fd.get('phone') || '') },
        });
        saveSession(session.token, updated);
        renderAccount(body);
        toast('Данные сохранены');
      } catch (err) {
        msg.textContent = err.message || 'Не удалось сохранить';
      }
    });

    // почтовые уведомления о ответах поддержки
    body.querySelector('[data-notify]').addEventListener('change', async (e) => {
      const on = e.currentTarget.checked;
      try {
        const updated = await api('/api/site/me', { method: 'PATCH', body: { email_notify: on } });
        saveSession(session.token, updated);
        toast(on ? 'Письма включены' : 'Письма отключены');
      } catch (err) {
        e.currentTarget.checked = !on;
        toast(err.message || 'Не удалось изменить настройку', true);
      }
    });

    // смена пароля
    body.querySelector('[data-pass]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.currentTarget;
      const msg = f.querySelector('[data-msg]');
      msg.textContent = '';
      const fd = new FormData(f);
      const next = String(fd.get('next') || '');
      if (next.length < 8) { msg.textContent = 'Новый пароль — минимум 8 символов'; return; }
      try {
        await api('/api/site/password', {
          method: 'POST',
          body: { current: String(fd.get('current') || ''), next },
        });
        f.reset();
        msg.classList.add('is-ok');
        msg.textContent = 'Пароль обновлён';
        toast('Пароль обновлён');
      } catch (err) {
        msg.classList.remove('is-ok');
        msg.textContent = err.message || 'Не удалось сменить пароль';
      }
    });

    body.querySelector('[data-logout]').addEventListener('click', async () => {
      try { await api('/api/site/logout', { method: 'POST' }); } catch { /* ignore */ }
      clearSession();
      closeModal();
      toast('Вы вышли из аккаунта');
    });
    loadMyThreads(body.querySelector('[data-threads]'));
  }

  /** Список обращений клиента; клик — открыть переписку в виджете чата. */
  async function loadMyThreads(box) {
    if (!box) return;
    let rows = [];
    try {
      const res = await api('/api/site/threads');
      rows = res.threads || [];
    } catch (e) {
      box.innerHTML = '<p class="site-form__hint">Не удалось загрузить обращения: ' + escapeHtml(e.message) + '</p>';
      return;
    }
    if (!rows.length) {
      box.innerHTML = '<p class="site-form__hint">Обращений пока нет — напишите в чат, и они появятся здесь.</p>';
      return;
    }
    box.innerHTML = '';
    rows.forEach((t) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'site-thread-row';
      const when = t.updated_at ? String(t.updated_at).slice(0, 16).replace('T', ' ') : '';
      row.innerHTML =
        '<span class="site-thread-row__top">' +
        '<b>№' + escapeHtml(String(t.id)) + '</b>' +
        (t.status === 'closed'
          ? '<span class="site-thread-row__status is-closed">Закрыто</span>'
          : '<span class="site-thread-row__status">Открыто</span>') +
        '<span class="site-thread-row__date">' + escapeHtml(when) + '</span></span>' +
        '<span class="site-thread-row__last">' + escapeHtml(t.last_text || '…') + '</span>';
      row.addEventListener('click', () => {
        closeModal();
        if (window.jetlabSupport && window.jetlabSupport.openThread) {
          window.jetlabSupport.openThread(t.id);
        } else if (window.jetlabSupport) {
          window.jetlabSupport.open();
        }
      });
      box.appendChild(row);
    });
  }

  function escapeHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  if (accountBtn) {
    accountBtn.addEventListener('click', () => {
      if (session && session.user) openModal('account');
      else openModal('login');
    });
  }

  /* ---------- ?confirm=<token> — подтверждение аккаунта ---------- */
  (async function handleConfirm() {
    let tok = '';
    try { tok = new URLSearchParams(location.search).get('confirm') || ''; } catch { /* ignore */ }
    if (!tok) return;
    try {
      const res = await api('/api/site/confirm', { method: 'POST', body: { token: tok } });
      toast(res.message || 'Аккаунт подтверждён — войдите');
      try {
        const url = new URL(location.href);
        url.searchParams.delete('confirm');
        history.replaceState(null, '', url.pathname + url.search + url.hash);
      } catch { /* ignore */ }
    } catch (err) {
      toast(err.message, true);
    }
  })();

  /* ---------- восстановление сессии ---------- */
  (async function restore() {
    if (!session || !session.token) { setAccountBtn(); return; }
    try {
      const user = await api('/api/site/me');
      session.user = user;
      try { localStorage.setItem(LS, JSON.stringify(session)); } catch { /* ignore */ }
    } catch {
      clearSession();
    }
    setAccountBtn();
  })();

  setAccountBtn();
})();
