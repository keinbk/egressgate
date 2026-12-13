// Порядок подписи: наш канонический вид JSON.
//
//   const canon = require('./lib/canon');
//   canon.text({ b: 2, a: 1 })   → '{"a":1,"b":2}'
//
// Зачем свой порядок. Обычный JSON.stringify зависит от порядка ключей, а подпись
// должна считаться от стабильных байтов. У нас правило проще и жёстче, чем в чужих
// спецификациях: в подписываемых данных нет дробных чисел и нет null.
//
// Правила (версия 1):
//   • объект; ключи — латиница в нижнем регистре, цифры, точка и подчёркивание;
//   • ключи сортируются по коду символа;
//   • значения: строка (UTF-8, без нормализации), целое число, true/false,
//     вложенный объект, массив этих значений;
//   • дробных чисел нет: они по-разному печатаются в JavaScript и Python;
//   • null не используется: отсутствие значения — пустая строка;
//   • без пробелов, разделители «:» и «,».
//
// Почему дробных нет: 0.1 + 0.2 в разных языках даёт разные строки, и подпись
// перестаёт сходиться между узлом на Python и проверкой на Node. Целые и строки
// печатаются одинаково везде. Суммы в квитанцию не идут — суммы живут в смете.

const KEY = /^[a-z0-9_.]+$/;

class CanonError extends Error {}

function checkValue(value, pathName) {
  if (typeof value === 'string') return;
  if (typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new CanonError('дробное число в подписи: ' + pathName + '=' + value);
    if (!Number.isSafeInteger(value)) throw new CanonError('слишком большое целое: ' + pathName);
    return;
  }
  if (value === null || value === undefined) throw new CanonError('null в подписи: ' + pathName);
  if (Array.isArray(value)) {
    value.forEach((v, i) => checkValue(v, pathName + '[' + i + ']'));
    return;
  }
  if (typeof value === 'object') {
    for (const k of Object.keys(value)) {
      if (!KEY.test(k)) throw new CanonError('ключ не по нашим правилам: ' + k);
      checkValue(value[k], pathName ? pathName + '.' + k : k);
    }
    return;
  }
  throw new CanonError('нечего подписывать: ' + pathName + ' (' + typeof value + ')');
}

function text(value) {
  checkValue(value, '');
  return JSON.stringify(sort(value));
}

function sort(value) {
  if (Array.isArray(value)) return value.map(sort);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = sort(value[k]);
    return out;
  }
  return value;
}

function bytes(value) {
  return Buffer.from(text(value), 'utf8');
}

module.exports = { text, bytes, CanonError, KEY };
