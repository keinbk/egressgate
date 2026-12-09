// Замок для удаления внутри наших инструментов: без подтверждения владельца файл не удаляется.
//
//   const guard = require('./lib/guard');
//   guard.assertDelete('dmz drop: ' + name);   // бросит ошибку, если подтверждения нет
//
// Подтверждение ищется в данные\approvals.json (его пишет tools/firewall.js approve),
// живёт 15 минут и на один раз. Каждая попытка пишется в журнал фаервола.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const APPROVALS = path.join(DATA, 'approvals.json');
const LOG = path.join(DATA, 'firewall_log.jsonl');
const TTL_MIN = 15;

function log(kind, what, extra) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      kind, cmd: String(what).slice(0, 160), ...(extra || {}),
    }) + '\n', 'utf8');
  } catch (e) {}
}

function load() {
  try {
    return JSON.parse(fs.readFileSync(APPROVALS, 'utf8'));
  } catch (e) {
    return [];
  }
}

function save(list) {
  try {
    fs.writeFileSync(APPROVALS, JSON.stringify(list, null, 1), 'utf8');
  } catch (e) {}
}

// Проверка: есть ли живое подтверждение под это действие
function hasApproval(action) {
  const now = Date.now();
  const list = load();
  const idx = list.findIndex((a) => !a.used && now - (a.ts || 0) < TTL_MIN * 60000 &&
    (a.cmd === action || action.includes(a.cmd) || a.cmd.includes(action)));
  if (idx < 0) return null;
  const ap = list[idx];
  ap.used = true;              // одноразовое
  save(list);
  return ap;
}

function assertDelete(action) {
  const ap = hasApproval(action);
  if (!ap) {
    log('blocked', action, { reason: 'удаление без подтверждения' });
    const err = new Error('удаление без подтверждения владельца: ' + action);
    err.code = 'NEED_APPROVAL';
    throw err;
  }
  log('delete-approved', action, { comment: String(ap.comment || '').slice(0, 80) });
  return true;
}

// Удаление по пути: мусор в tmp удаляем свободно, данные владельца — только с подтверждением
const SAFE_PREFIXES = [
  path.join(ROOT, 'tmp') + path.sep,
  path.join(ROOT, 'карантин', 'временное') + path.sep,
];

function assertDeletePath(target) {
  const abs = path.resolve(String(target));
  if (SAFE_PREFIXES.some((p) => abs.startsWith(p))) return true;
  return assertDelete('удаление данных: ' + abs);
}

// Мягкая проверка для условий: true — можно удалять
function canDeletePath(target) {
  const abs = path.resolve(String(target));
  if (SAFE_PREFIXES.some((p) => abs.startsWith(p))) return true;
  try {
    assertDelete('удаление данных: ' + abs);
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { assertDelete, assertDeletePath, canDeletePath, hasApproval };
