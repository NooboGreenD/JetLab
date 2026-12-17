/**
 * JetLab — централизованная модель прав: матрица «модуль × действие».
 *
 * Источник истины — таблица roles (код → список разрешений вида
 * «module.action» или «*»). Роли и права редактируются администратором
 * во вкладке «Доступ» админки, хранятся в БД и применяются на серверной
 * стороне через requirePerm()/can() — фронтенд никогда не является
 * единственной проверкой.
 *
 * Матрица PERM_MATRIX описывает модули и действия, доступные для
 * назначения (для интерфейса редактора прав и документации). Модули,
 * чьи действия ещё не отдельно ограждены (см. комментарии ниже),
 * ужесточаются вместе с развитием соответствующих итераций (И1+).
 */
const { getRole } = require('./db');

/** Доступные модули и действия — для редактора прав и самодокументации API. */
const PERM_MATRIX = [
  { module: 'dashboard', title: 'Дашборд', actions: ['view'] },
  { module: 'crm', title: 'Клиенты и сделки', actions: ['view', 'create', 'update', 'delete', 'export'] },
  { module: 'requests', title: 'Заявки', actions: ['view', 'update', 'delete'] },
  { module: 'repair', title: 'Сервисный центр (ремонт)', actions: ['view', 'create', 'update', 'delete'] },
  { module: 'field', title: 'Выездные работы', actions: ['view', 'create', 'update', 'delete'] },
  { module: 'tasks', title: 'Задачи', actions: ['view', 'create', 'update'] },
  { module: 'chat', title: 'Чат', actions: ['view', 'create', 'update'] },
  { module: 'install', title: 'Монтажные проекты', actions: ['view', 'create', 'update', 'delete', 'export'] },
  { module: 'catalog', title: 'Справочник смет', actions: ['view', 'create', 'update', 'delete'] },
  { module: 'finance', title: 'Бухгалтерия', actions: ['view', 'create', 'update', 'delete', 'export'] },
  { module: 'site', title: 'Сайт и контент', actions: ['view', 'manage'] },
  { module: 'staff', title: 'Сотрудники и роли', actions: ['view', 'manage'] },
  { module: 'audit', title: 'Журнал действий', actions: ['view'] },
  { module: 'mail', title: 'Почта (исходящие письма)', actions: ['view', 'send'] },
  { module: 'support', title: 'Поддержка (чат сайта)', actions: ['view', 'reply'] },
];

/** Разбор JSON-списка прав роли. */
function parsePerms(role) {
  try {
    const p = JSON.parse(role && role.permissions);
    return Array.isArray(p) ? p : [];
  } catch { return []; }
}

/** Совпадение права: '*' даёт всё, иначе — точное «module.action». */
function permAllows(perms, perm) {
  return Array.isArray(perms) && (perms.includes('*') || perms.includes(perm));
}

/** Есть ли у пользователя право module.action (асинхронно: читает роль из кэша). */
async function can(user, module, action) {
  if (!user) return false;
  const role = await getRole(user.role);
  if (!role) return false;
  return permAllows(parsePerms(role), `${module}.${action}`);
}

/** Express-мидлварь: пропускает только при наличии права, иначе 403. */
function requirePerm(module, action) {
  return async (req, res, next) => {
    try {
      if (await can(req.user, module, action)) return next();
      res.status(403).json({ error: 'Недостаточно прав' });
    } catch (e) { next(e); }
  };
}

module.exports = { PERM_MATRIX, parsePerms, permAllows, can, requirePerm };
