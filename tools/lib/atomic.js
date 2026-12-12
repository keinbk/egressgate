// Атомарная запись файлов состояния: сначала во временный файл, потом rename.
//
// Зачем: writeFileSync поверх файла оставляет его битым, если процесс умер посередине.
// Для системы, которая держится на доказательствах (conntrack, approvals, журнал
// доставок), половина JSON — это потерянный поток или подтверждение.
//
// rename в пределах одного каталога атомарен, поэтому читатель видит либо старую
// версию целиком, либо новую целиком, но не обрезок.

const fs = require('fs');
const path = require('path');

function writeAtomic(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(file) + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8));
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Раньше здесь был откат к прямой записи — то есть «атомарно, если получится».
    // Половина JSON — это потерянный поток или подтверждение, поэтому теперь
    // честный отказ: лучше упасть громко, чем молча испортить состояние.
    try { fs.rmSync(tmp, { force: true }); } catch (e2) { /* временный файл не убрался */ }
    throw new Error('не удалось атомарно записать ' + file + ': ' + e.message);
  }
}

function writeJsonAtomic(file, obj) {
  writeAtomic(file, JSON.stringify(obj, null, 1));
}

module.exports = { writeAtomic, writeJsonAtomic };
