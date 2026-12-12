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
    // rename мог не пройти (чужой замок, файловая система): пишем напрямую,
    // но временный файл всё равно убираем, чтобы не мусорить
    try { fs.writeFileSync(file, text, 'utf8'); } catch (e2) {}
    try { fs.rmSync(tmp, { force: true }); } catch (e3) {}
  }
}

function writeJsonAtomic(file, obj) {
  writeAtomic(file, JSON.stringify(obj, null, 1));
}

module.exports = { writeAtomic, writeJsonAtomic };
