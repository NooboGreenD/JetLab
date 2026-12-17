# JetLab — brief (ветка arena/8c5e3f8a-jetlab)

## Задача 5 (активная, реализация завершена, тесты 448 ✓)
1. SMTP no-reply@ijetlab.ru / 6103365Qwerty! сид в настройках (smtp.beget.tech:465 SSL; сид только при пустом smtp_host).
2. support@ — ответы поддержки письмом ТОЛЬКО зарегистрированным офлайн-клиентам (X-Site-Token, last_seen > 5 мин), гостям — никогда; всегда запись в mail_log.
3. service@ — ответы инженеров (from-список в почтовом клиенте).
4. info@ — входящие IMAP: «Пока без входящих» (только исходящий SMTP).
5. Чат на сайте: виджет public/js/support.js + support-api.js (лимиты, приветствие/правила/LLM-задел llm_*).
6. Настройки чата: вкладка «Поддержка» (правила автоответчика, часы, LLM-поля, ключ маскируется llm_key_set).
7. Почтовый клиент: вкладка «Почта», from-list 4 адреса, журнал mail_log, права mail.view/send.
8. Роли: POST /api/crm/roles + DELETE (не system, без сотрудников); UI «Новая роль» + ✕.
9. Документы: Акт/Счёт/Чек в модалке iframe srcdoc + Печать (фикс window.open-попап-бага).

## Ключевые контракты
- support-api: start {text,name,email} → {visitor_token, thread, messages[]}; messages {text} → {messages[]}; staff /threads/:id/messages {text} → {ok, emailed}; unread = visitor после staff.
- site: POST register/confirm/resend/login/logout, GET me; register всегда возвращает confirm_url; resend — никогда.
- Меню: Поддержка (CRM, perm support.view), Почта (Система, perm mail.view); userHasPerm-фильтр buildSidebar.
- Матрица 15 модулей; МGR-мок +support → менеджер 13 пунктов (почта скрыта).

## Итерации после З5 (слиты в main): свёртка чата в значок; [hidden] reset (чат скрыт при открытии); фикс X-Visitor-Token (F5/ответы), бейдж «Поддержка» в CRM, «Мои обращения» в профиле, карточка «Пользователи сайта».
## Тесты: npm test (smoke + api) = 448 ✓ (npm install --ignore-scripts + npm_config_nodedir=/usr/local npm rebuild better-sqlite3 после флипа).
## Процедура: аудит → план → согласование → реализация; тесты после этапа; не переписывать без необходимости; PR через --body-file, .pr-body.md удалить до add.
