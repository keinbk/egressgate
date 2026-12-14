// Замок для удаления внутри наших инструментов: без подтверждения владельца файл не удаляется.
//
//   const guard = require('./lib/guard');
//   guard.assertDelete('dmz drop: ' + name);   // бросит ошибку, если подтверждения нет
//
// Подтверждение — то же, что у шлюза: запись в data/approvals.json, подписанная ключом
// владельца (tools/lib/approvals.js). Замок больше не верит файлу на слово: раньше
// здесь искали подстроку с обеих сторон и не проверяли подпись, поэтому «rm -rf /tmp/x»
// покрывало «rm -rf /tmp/x /etc», а правка approvals.json руками проходила.
//
// Точное совпадение: только полная команда. Маска «*» — только если она явно в конце
// подтверждённой записи. Срок 15 минут, одноразово, подпись перепроверяется в момент
// применения. Ошибка записи не глотается: если подтверждение не удалось погасить,
// действие не выполняется (иначе одно «да» работало бы дважды).

const fs = require('fs');
const path = require('path');
const approvalsLib = require('./approvals');
const identities = require('./identities');

const ROOT = path.join(__dirname, '..', '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const APPROVALS = path.join(DATA, 'approvals.json');
const LOG = path.join(DATA, 'firewall_log.jsonl');
const TTL_MIN = approvalsLib.TTL_MIN;

function log(kind, what, extra) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      kind, cmd: String(what).slice(0, 160), ...(extra || {}),
    }) + '\n', 'utf8');
  } catch (e) {}
}

// Подтверждать опасное может только действующее удостоверение с правом danger:approve.
function resolveApprover(actor) {
  const a = identities.loadChecked(actor);
  if (!a.ok) return { ok: false, why: a.why };
  if (!identities.hasRight(a.rec, 'danger:approve')) {
    return { ok: false, why: 'у ' + a.rec.name + ' нет права danger:approve' };
  }
  return { ok: true, rec: a.rec };
}

// Проверка: есть ли живое подписанное подтверждение ровно под это действие.
function hasApproval(action) {
  const cmd = String(action || '');
  const r = approvalsLib.match(APPROVALS, cmd, resolveApprover);
  if (!r.ok) {
    if (r.why) log('blocked', cmd, { reason: 'подтверждение недействительно: ' + r.why });
    return null;
  }
  return r.rec;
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

module.exports = { assertDelete, assertDeletePath, canDeletePath, hasApproval, resolveApprover, TTL_MIN };
