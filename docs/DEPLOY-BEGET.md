# Размещение на хостинге Beget (виртуальный хостинг)

Пошаговая инструкция для развёртывания JetLab на **виртуальном хостинге Beget**.
Официальная статья Beget по Node.js: <https://beget.com/ru/kb/how-to/web-apps/node-js>.

## Как это работает (важно понять сразу)

На виртуальном хостинге Beget приложения на Node.js запускаются модулем
**Apache + Phusion Passenger**:

- **Порт назначает не вы** — Passenger подменяет `app.listen()`, приложению
  передаётся собственный сокет. Наш `PORT`/`0.0.0.0` в `server.js` совместимы
  с этим механизмом, менять код не нужно.
- **Процесс стартует по запросу** и останавливается после простоя (~5 мин).
  PM2/системные сервисы здесь не нужны и не работают.
- **Единственный «контроллер»** — файл-маркер `tmp/restart.txt` в каталоге
  приложения: после `touch` Passenger поднимает свежий код.
- **Apache отдаёт DocumentRoot напрямую.** Поэтому `public_html` — это
  **настоящая папка с копией статики** проекта (команда `cp -a public/. public_html/`,
  её автоматически делает `scripts/beget-setup.sh`). Симлинки наружу не
  используются — так надёжнее, и по прямым ссылкам недоступны `server.js`,
  `package.json` и файл базы `data/*.db`.
- **Файлы хранятся постоянно** (в отличие от бесплатного Render): контент и
  SQLite-БД переживают перезапуски и обновления — пока вы сами не удалите файлы.

Итоговая структура (каталог сайта создаётся в панели Beget → «Сайты»):

```
~/mysite/                  ← папка сайта = корень проекта JetLab
├── server.js, package.json, db.js, crm-api.js, …
├── public/                ← статика проекта (исходник для синхронизации)
├── public_html/           ← НАСТОЯЩАЯ папка панели: копия статики, её отдаёт Apache
├── data/                  ← content.json + БД jetlab.db (не в вебе)
├── node_modules/
├── tmp/restart.txt        ← маркер перезапуска Passenger
└── .htaccess              ← директивы Passenger
```

Все файлы должны принадлежать **вашему пользователю** (загружайте/распаковывайте
через SSH, а не только файловым менеджером — иначе права root, и ни веб-сервер,
ни вы не сможете их поправить).

## Требования

- Тариф виртуального хостинга Beget с включённым **SSH** (включается в панели:
  «Настройки аккаунта» → SSH).
- Созданный сайт в разделе «Сайты» и (желательно) привязанный домен.

---

## 1. Подключение по SSH и docker-окружение

```bash
ssh login@login.beget.tech      # login — из панели слева на главной
ssh localhost -p 222            # переход в docker-окружение (нужен для Node/npm)
```

Приглашение станет `(docker) login@server: [0]~`. **Все команды ниже —
только внутри docker-окружения.**

## 2. Установка Node.js (один раз)

Beget не даёт системного Node — ставим свой в `~/.local`. Только **64-битные**
сборки (32-битные запрещены правилами хостинга).

Проверьте ОС:

```bash
cat /etc/os-release     # ищем VERSION_ID
```

### Ubuntu 22.04 — Node 22 (рекомендуется)

```bash
mkdir -p ~/.local && cd ~/.local
wget https://nodejs.org/download/release/v22.14.0/node-v22.14.0-linux-x64.tar.xz
tar xfv node-v22.14.0-linux-x64.tar.xz --strip 1
cd ~
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
export PATH="$HOME/.local/bin:$PATH"
node -v && npm -v       # должно показать v22.14.0
```

### Ubuntu 18.04 — сборка Beget (Node 18)

Официальные бинарники Node 18+ на bionic-серверах не запускаются — используйте
сборку от Beget:

```bash
mkdir -p ~/.local && cd ~/.local
wget https://cp.beget.com/shared/nZ-Grt-wdN-TpDRnWM0Fg3XkTf_NScI2/node-v18.17.0-bionic.tar.xz
tar xfv node-v18.17.0-bionic.tar.xz --strip 1
cd ~
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
export PATH="$HOME/.local/bin:$PATH"
node -v && npm -v       # v18.17.0
```

> **Зачем именно 18/20/22:** проект использует нативный модуль
> `better-sqlite3@11.10.0`, под эти версии Node существуют готовые
> бинарники — `npm install` скачает их с GitHub и ничего компилировать не
> нужно. На Node 24+ готового бинарника нет, потребуются g++/python3.

### Права доступа (если включена изоляция сайтов)

Веб-сервер должен видеть ваш Node:

```bash
chmod 755 ~ ~/.local ~/.local/bin
```

(Либо в панели: «открыть общий доступ к каталогу ~/.local».)

## 3. Загрузка проекта

**Вариант А — архивом через файловый менеджер Beget:**

```bash
# на вашей машине, из корня репозитория:
tar --exclude=node_modules --exclude=.git --exclude=data \
    --exclude=tmp -czf ~/jetlab.tar.gz .
```

Загрузите `jetlab.tar.gz` в папку сайта через панель («Файлы») и распакуйте
там же (в панели есть кнопка «Распаковать»).

**Вариант Б — git (если репозиторий доступен с сервера):**

```bash
cd ~ && git clone https://github.com/NooboGreenD/JetLab.git jetlab
```

Каталог `data/` загружать не нужно: при первом запуске создадутся
`data/jetlab.db` (с демо-данными) и `data/content.json`.

## 4. Настройка одной командой

```bash
cd ~/jetlab
bash scripts/beget-setup.sh
```

Скрипт сам:

1. проверяет Node (нужен 18/20/22);
2. делает `public_html` **настоящей папкой** (убирает симлинк, если был);
3. синхронизирует статику `public/` → `public_html/`;
4. создаёт `.htaccess` с директивами Passenger (в корне проекта и в `public_html/`);
5. создаёт `tmp/restart.txt`;
6. выставляет читаемые права и права на запись для `data/`;
7. ставит зависимости (`npm install`) и проверяет `better-sqlite3`.

## 4.1. Миграция: сайт уже был развёрнут «старым» способом (симлинк)

Признаки: `ls -la` показывает `public_html -> ...`, ошибка **403 Forbidden**
или «Web application could not be started».

```bash
cd ~/mysite                       # папка сайта
rm -rf public_html && mkdir public_html
cp -a public/. public_html/       # статика → настоящая папка
bash scripts/beget-setup.sh       # .htaccess, права, синхронизация, restart
```

**Если старые файлы принадлежат root** (`ls -l` показывает `root root`, а
`chmod` даёт «Operation not permitted») — прав их не изменить. Удалите их и
распакуйте проект заново **под своим пользователем через SSH**:

```bash
cd ~/mysite
rm -rf public_html public tmp .htaccess node_modules data \
       admin css img js docs scripts *.js *.json *.svg README.md 2>/dev/null || true
tar -xzf ~/jetlab.tar.gz          # распаковка от вашего имени → файлы ваши
bash scripts/beget-setup.sh
```

## 5. Проверка

Откройте сайт в браузере — приложение стартует с первого запроса
(первый старт ~1–2 секунды, дальше страницы открываются мгновенно).

- Главная страница сайта.
- Админка: `https://ваш-домен/admin` — логин `admin`, пароль `jetlab2026`
  → **сразу смените пароль** (раздел «Доступ»).
- CRM: вход `manager` / `manager2026` (менеджерские права).

## 6. Обновления

После замены любых файлов (загрузка архива, `git pull`) — одна команда:

```bash
cd ~/jetlab && bash scripts/beget-setup.sh
```

Она синхронизирует статику в `public_html`, обновит `.htaccess` и
`touch tmp/restart.txt`. Если менялись зависимости (`package.json`) —
сначала `npm install --no-audit --no-fund`, затем снова скрипт.

> Подробная пошаговая инструкция по обновлению (бэкап, git и архив,
> проверка, откат, таблица проблем) — в [`UPDATE-BEGET.md`](UPDATE-BEGET.md).

## 7. Данные, бэкапы, сохранность

- `data/content.json` — весь контент сайта; `data/jetlab.db` — пользователи,
  CRM, журнал аудита. Файлы лежат на диске аккаунта и **сохраняются
  постоянно**: перезапуски Passenger и обновления кода их не трогают.
- Бэкап — просто скопировать каталог `data/` (файловый менеджер или
  `tar -czf backup-data.tar.gz data/`), восстановить — распаковать обратно
  и `touch tmp/restart.txt`.
- Полное демо-состояние «с нуля»: удалить `data/jetlab.db*` и
  `data/content.json`, `touch tmp/restart.txt` — всё засеется заново.

## 8. Логи и отладка

- Ошибки запуска → логи Apache/Passenger в панели Beget («Логи»).
- Самая быстрая проверка — запустить приложение вручную из docker-окружения:

```bash
cd ~/jetlab && node server.js
# Ctrl+C — остановить. Если здесь работает, но сайт даёт 500 —
# смотрите .htaccess (пути PassengerNodejs/PassengerAppRoot) и логи.
```

## 9. Частые проблемы

| Симптом | Причина и решение |
|---|---|
| `500` на всех страницах | Ошибка в `.htaccess`: проверьте абсолютные пути `PassengerNodejs` (`which node`) и `PassengerAppRoot` (`pwd`). Если в логе «Invalid command 'PassengerAppEnv'» — удалите эту строку. |
| Сайт отдаёт пустую страницу/404, но API жив | `public_html` не обновлён/не та структура: `mkdir -p public_html && cp -a public/. public_html/`, затем `bash scripts/beget-setup.sh`. |
| Старая версия кода | Забыли `touch tmp/restart.txt`. |
| `Cannot find module 'better-sqlite3'` или ошибка gyp | `npm install` не дошёл или Node не 18/20/22: проверьте `node -v`, выполните `npm install` заново в docker-окружении. |
| Приложение не стартует, в логе про права | `chmod 755 ~ ~/.local ~/.local/bin` (изоляция сайтов) или откройте общий доступ к `~/.local` в панели. |
| Первый запрос после простоя ждёт ~1–2 с | Норма: Passenger гасит процесс на простое. При желании — «планировщик заданий» в панели с `curl -s -o /dev/null https://домен/` раз в 5 минут. |
| Нужен «вечный» перезапуск при разработке | Временно создайте `always_restart.txt` в `tmp/` (перезапуск на каждом запросе). После отладки удалите. |

## 10. Безопасность

- `public_html` — обычная папка с **копией** статики (не симлинк наружу):
  исходники, `data/` и `node_modules/` по прямым ссылкам недоступны
  (проверяется запросом `https://домен/server.js` → 404).
- Смените пароли `admin` и `manager` сразу после первого входа.
- SSL: в панели Beget → «SSL» → выпустить бесплатный Let's Encrypt для домена.
- Права на запись нужны только каталогам `data/` и `tmp/`.
