/* JetLab — главная страница: рендер контента из API */
(function () {
  'use strict';

  /* ---------- иконки (inline SVG) ---------- */
  const ICONS = {
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.5-3 8.4-7 10-4-1.6-7-5.5-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>',
    droplet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3s6 6.4 6 11a6 6 0 0 1-12 0c0-4.6 6-11 6-11z"/></svg>',
    truck: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 16V6h11v10"/><path d="M14 9h4l3 3v4h-7"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/></svg>',
    tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12V4h8l10 10-8 8L3 12z"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/></svg>',
    briefcase: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/><path d="M3 12h18"/></svg>',
    printer: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 9V3h10v6"/><rect x="4" y="9" width="16" height="8" rx="2"/><path d="M7 14h10v7H7z"/><circle cx="17" cy="12" r="1" fill="currentColor"/></svg>',
    mfp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="7" rx="1.5"/><rect x="3" y="10" width="18" height="7" rx="2"/><path d="M7 14h10v7H7z"/><path d="M7 6h5"/></svg>',
    laptop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="11" rx="1.5"/><path d="M2 19h20l-2 2H4l-2-2z"/></svg>',
    desktop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/></svg>',
    cpu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/></svg>',
    windows: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5.5l8-1.2v7.2H3V5.5zM13 4l8-1.2v7.4H13V4zM3 12.5h8v7.2L3 18.5v-6zM13 12.5h8v7.4L13 18.7v-6.2z"/></svg>',
    database: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></svg>',
  };
  const ACCENTS = ['var(--red)', 'var(--yellow)', 'var(--white)', 'var(--blue)'];

  const $ = (sel, root) => (root || document).querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const getPath = (obj, p) => p.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);

  /* ---------- простой рендер текстовых полей по data-bind ---------- */
  function applyBindings(content) {
    document.querySelectorAll('[data-bind]').forEach((el) => {
      const v = getPath(content, el.dataset.bind);
      if (v != null) el.textContent = v;
    });
    document.querySelectorAll('[data-bind-href]').forEach((el) => {
      const spec = el.dataset.bindHref; // напр. "tel:settings.phoneHref"
      const idx = spec.indexOf(':');
      const scheme = spec.slice(0, idx);
      const v = getPath(content, spec.slice(idx + 1));
      if (v) el.setAttribute('href', scheme + v);
    });
    document.querySelectorAll('[data-bind-html]').forEach((el) => {
      const v = getPath(content, el.dataset.bindHtml);
      if (v != null) el.innerHTML = String(v)
        .split(/\n{2,}/)
        .map((p) => '<p>' + esc(p).replace(/\n/g, '<br>') + '</p>')
        .join('');
    });

    if (content.seo) {
      if (content.seo.title) document.title = content.seo.title;
      const setMeta = (name, val) => {
        let m = document.querySelector(`meta[name="${name}"]`);
        if (!m) { m = document.createElement('meta'); m.name = name; document.head.appendChild(m); }
        if (val) m.content = val;
      };
      setMeta('description', content.seo.description);
      setMeta('keywords', content.seo.keywords);
    }
  }

  /* ---------- секции ---------- */
  function renderMarquee(items) {
    const track = $('#marqueeTrack');
    if (!track || !items?.length) return;
    const make = () => items.map((t) => `<span class="marquee__item">${esc(t)}</span>`).join('');
    track.innerHTML = make() + make();
  }

  function renderAdvantages(list) {
    const grid = $('#advantagesGrid');
    if (!grid) return;
    grid.innerHTML = (list || []).map((a, i) => `
      <article class="advantage reveal" style="--accent:${ACCENTS[i % 4]}">
        <div class="advantage__icon">${ICONS[a.icon] || ICONS.clock}</div>
        <h3>${esc(a.title)}</h3>
        <p>${esc(a.text)}</p>
      </article>`).join('');
  }

  function renderServices(list) {
    const grid = $('#servicesGrid');
    if (!grid) return;
    grid.innerHTML = (list || []).map((s, i) => `
      <article class="service reveal" style="--accent:${ACCENTS[i % 4]}">
        <div class="service__icon">${ICONS[s.icon] || ICONS.printer}</div>
        <h3>${esc(s.title)}</h3>
        <p>${esc(s.description)}</p>
        ${s.features?.length ? `<ul class="service__features">${s.features.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
        <div class="service__price">
          <span>${esc(s.price)}</span>
          <a href="#contacts">Заказать →</a>
        </div>
      </article>`).join('');
  }

  function renderPrices(cats) {
    const block = $('#pricesBlock');
    if (!block || !cats?.length) return;
    const tabs = cats.map((c, i) =>
      `<button class="prices__tab${i === 0 ? ' is-active' : ''}" data-tab="${i}" type="button">${esc(c.category)}</button>`
    ).join('');
    const panels = cats.map((c, i) => `
      <div class="price-panel${i === 0 ? ' is-active' : ''}" data-panel="${i}">
        <div class="price-list">
          ${(c.items || []).map((it) => `
            <div class="price-row">
              <span class="price-row__name">${esc(it.name)}${it.note ? `<span class="price-row__note">${esc(it.note)}</span>` : ''}</span>
              <span class="price-row__dots"></span>
              <span class="price-row__value">${esc(it.price)}</span>
            </div>`).join('')}
        </div>
      </div>`).join('');
    block.innerHTML = `<div class="prices__tabs">${tabs}</div>${panels}`;
    block.querySelectorAll('.prices__tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        block.querySelectorAll('.prices__tab').forEach((b) => b.classList.toggle('is-active', b === btn));
        block.querySelectorAll('.price-panel').forEach((p) => p.classList.toggle('is-active', p.dataset.panel === btn.dataset.tab));
      });
    });
  }

  function renderProcess(list) {
    const grid = $('#processGrid');
    if (!grid) return;
    grid.innerHTML = (list || []).map((p) => `
      <article class="step reveal">
        <div class="step__num">${esc(p.step)}</div>
        <h3>${esc(p.title)}</h3>
        <p>${esc(p.text)}</p>
      </article>`).join('');
  }

  function renderStats(list) {
    const grid = $('#statsGrid');
    if (!grid) return;
    grid.innerHTML = (list || []).map((s) => `
      <div class="stat reveal">
        <div class="stat__value">${esc(s.value)}</div>
        <div class="stat__label">${esc(s.label)}</div>
      </div>`).join('');
  }

  function renderReviews(list) {
    const grid = $('#reviewsGrid');
    if (!grid) return;
    grid.innerHTML = (list || []).map((r) => {
      const initial = (r.name || '?').trim().charAt(0).toUpperCase();
      const stars = '★'.repeat(Math.min(5, Math.max(1, Number(r.rating) || 5)));
      return `
      <article class="review reveal">
        <div class="review__quote" aria-hidden="true">”</div>
        <div class="review__stars" title="${esc(r.rating)} из 5">${stars}</div>
        <p class="review__text">${esc(r.text)}</p>
        <div class="review__author">
          <div class="review__avatar">${esc(initial)}</div>
          <div>
            <div class="review__name">${esc(r.name)}</div>
            <div class="review__meta">${esc(r.place || '')}${r.date ? ' · ' + esc(r.date) : ''}</div>
          </div>
        </div>
      </article>`;
    }).join('');
  }

  function renderFaq(list) {
    const el = $('#faqList');
    if (!el) return;
    el.innerHTML = (list || []).map((f, i) => `
      <details class="faq__item reveal"${i === 0 ? ' open' : ''}>
        <summary>${esc(f.q)}</summary>
        <div class="faq__answer">${esc(f.a)}</div>
      </details>`).join('');
  }

  function renderMessengers(settings) {
    const el = $('#messengers');
    if (!el) return;
    const links = [];
    if (settings.telegram) links.push({ cls: 'messenger--tg', label: 'Telegram', href: settings.telegram });
    if (settings.whatsapp) links.push({ cls: 'messenger--wa', label: 'WhatsApp', href: settings.whatsapp });
    if (settings.vk) links.push({ cls: 'messenger--vk', label: 'ВКонтакте', href: settings.vk });
    el.innerHTML = links.map((l) => `<a class="messenger ${l.cls}" href="${esc(l.href)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('');
  }

  function renderMap(contacts, settings) {
    const block = $('#mapBlock');
    if (!block) return;
    // кнопка всегда открывает ТЕКУЩИЙ адрес из настроек (Яндекс.Карты, поиск)
    const address = ((settings && settings.address) || (contacts && contacts.address) || '').trim();
    const link = $('#mapLink');
    if (link) {
      const fallback = (contacts && contacts.mapUrl || '').trim();
      link.href = address
        ? 'https://yandex.ru/maps/?text=' + encodeURIComponent(address)
        : (fallback || 'https://yandex.ru/maps/');
    }
    if (contacts.mapEmbedUrl) {
      block.innerHTML = `<iframe src="${esc(contacts.mapEmbedUrl)}" loading="lazy" title="Карта" allowfullscreen></iframe>`;
    }
  }

  function renderFormSelect(services) {
    const sel = $('#formService');
    if (!sel) return;
    sel.innerHTML = (services || []).map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  }

  /* ---------- форма заявки ---------- */
  function initForm() {
    const form = $('#requestForm');
    if (!form) return;
    const status = $('#formStatus');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      status.className = 'form__status';
      status.textContent = '';
      const data = Object.fromEntries(new FormData(form).entries());
      form.querySelectorAll('.is-error').forEach((el) => el.classList.remove('is-error'));
      try {
        const res = await fetch('/api/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          status.className = 'form__status is-err';
          status.textContent = json.error || 'Ошибка отправки. Попробуйте ещё раз.';
          if (/имя/i.test(json.error || '')) form.elements.name.classList.add('is-error');
          if (/телефон/i.test(json.error || '')) form.elements.phone.classList.add('is-error');
          return;
        }
        status.className = 'form__status is-ok';
        status.textContent = window.__formSuccess || 'Заявка отправлена!';
        form.reset();
      } catch {
        status.className = 'form__status is-err';
        status.textContent = 'Ошибка сети. Позвоните нам по телефону.';
      }
    });
  }

  /* ---------- UI: шапка, меню, анимации ---------- */
  function initUi() {
    const header = $('#header');
    const burger = $('#burger');
    const nav = $('#nav');
    const onScroll = () => header.classList.toggle('is-solid', window.scrollY > 30);
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();

    burger.addEventListener('click', () => {
      burger.classList.toggle('is-open');
      nav.classList.toggle('is-open');
    });
    nav.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => {
      burger.classList.remove('is-open');
      nav.classList.remove('is-open');
    }));

    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (en.isIntersecting) { en.target.classList.add('is-visible'); io.unobserve(en.target); }
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -40px' });
    document.querySelectorAll('.reveal').forEach((el) => io.observe(el));
  }

  function observeReveals() {
    // для элементов, созданных после initUi
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (en.isIntersecting) { en.target.classList.add('is-visible'); io.unobserve(en.target); }
      });
    }, { threshold: 0.1 });
    document.querySelectorAll('.reveal:not(.is-visible)').forEach((el) => io.observe(el));
  }

  /* ---------- загрузка ---------- */
  async function boot() {
    initUi();
    initForm();
    let content = null;
    try {
      const res = await fetch('/api/content');
      content = await res.json();
    } catch { /* оставим дефолтную вёрстку */ }

    if (content) {
      window.__formSuccess = content.requestForm?.successMessage;
      applyBindings(content);
      renderMarquee(content.marquee);
      renderAdvantages(content.advantages);
      renderServices(content.services);
      renderPrices(content.prices);
      renderProcess(content.process);
      renderStats(content.about?.stats);
      renderReviews(content.reviews);
      renderFaq(content.faq);
      renderMessengers(content.settings || {});
      renderMap(content.contacts || {}, content.settings || {});
      renderFormSelect(content.requestForm?.services);
    }
    observeReveals();
  }

  let booted = false;
  function bootOnce() {
    if (booted) return;
    booted = true;
    boot();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootOnce);
  } else {
    bootOnce();
  }
})();
