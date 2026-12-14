// Одно место проверки удостоверения: подпись системы, срок, отзыв.
//
// Было: пять копий одной и той же проверки — sign.js, firewall.js, exec.js,
// seal.js, control_server.js — и в каждой свои правила (где-то срок не обязателен,
// где-то отзыв забыт). Одинаковые данные, разное поведение — это не стиль, а дыра:
// одна проверка строже другой, и обходится самая слабая.
//
// Стало: verify() здесь, остальные зовут его. Права берутся из подписанной записи
// (rec.rights), а не из roles.json: роль — заготовка при выдаче, а решение принимается
// по тому, что подписано системой. Смена прав в roles.json на выданные удостоверения
// не влияет — их надо перевыпустить (identity.js renew), и это будет видно в записи.
//
// Срок обязателен: запись без expires недействительна, а не «действует вечно».

const fs = require('fs');
const path = require('path');
const signing = require('./signing');

const ROOT = path.join(__dirname, '..', '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');

// Имя удостоверения — часть пути к файлу: только латиница, цифры, точка, дефис,
// подчёркивание (как при выдаче). Без проверки id вида «../keys/private» уводил
// чтение из каталога identities (аудит 0.79.0, EG-12).
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function validId(id) {
  const s = String(id || '');
  return ID_RE.test(s) && !s.includes('..');
}

function fileOf(id) {
  if (!validId(id)) return '';
  return path.join(DIR, String(id) + '.json');
}

// load: читает файл. Битый или пропавший файл — это отказ с причиной, а не пустота.
function load(id) {
  const p = fileOf(id);
  if (!p) return { ok: false, why: 'недопустимый id удостоверения: ' + String(id), rec: null };
  if (!fs.existsSync(p)) return { ok: false, why: 'нет удостоверения ' + id, rec: null };
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return { ok: false, why: 'удостоверение не читается: ' + id, rec: null };
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return { ok: false, why: 'удостоверение пустое: ' + id, rec: null };
  }
  return { ok: true, why: '', rec };
}

// verify: единственная проверка записи. Возвращает { ok, why }.
function verify(rec) {
  if (!rec || typeof rec !== 'object') return { ok: false, why: 'нет удостоверения' };
  // Тег типа обязателен: подпись системы под снимком контекста или сертификатом
  // не должна приниматься как удостоверение (аудит 0.79.0, вопрос 2).
  if (rec.type !== 'identity') {
    return { ok: false, why: 'документ не является удостоверением (type=' + String(rec.type || 'нет') + ')' };
  }
  if (!rec.pubkey || typeof rec.pubkey !== 'string') {
    return { ok: false, why: 'в удостоверении нет публичного ключа' };
  }
  const copy = { ...rec };
  const sig = copy.signature;
  delete copy.signature;
  if (!signing.verify(copy, sig)) return { ok: false, why: 'подпись системы не сходится' };
  if (rec.revoked) return { ok: false, why: 'удостоверение отозвано' };
  if (!rec.expires) return { ok: false, why: 'в удостоверении нет срока — оно недействительно' };
  if (new Date(rec.expires) < new Date()) return { ok: false, why: 'срок истёк' };
  return { ok: true, why: '' };
}

// loadChecked: прочитать и проверить одной строкой. rec отдаётся и при отказе:
// вызывающему бывает нужно показать, о ком речь.
function loadChecked(id) {
  const l = load(id);
  if (!l.ok) return l;
  if (String(l.rec.id || '') !== String(id)) {
    return { ok: false, why: 'id внутри удостоверения не совпадает с именем файла', rec: l.rec };
  }
  const v = verify(l.rec);
  if (!v.ok) return { ok: false, why: v.why, rec: l.rec };
  return { ok: true, why: '', rec: l.rec };
}

// Права — только из подписанной записи. roles.json здесь не читается намеренно.
function rightsOf(rec) {
  return rec && Array.isArray(rec.rights) ? rec.rights.slice() : [];
}

function hasRight(rec, right) {
  return rightsOf(rec).includes(right);
}

module.exports = { DIR, DATA, ID_RE, validId, fileOf, load, verify, loadChecked, rightsOf, hasRight };
