// Разбор командной строки на аргументы без шелла.
//
// Зачем: команда проверки или подписчика раньше уходила в execFileSync/spawn
// с shell: true, а значит любой текст, попавший в неё (имя файла, путь), мог
// выполниться как команда. JSON.stringify для этого не годится: это quoting
// для JSON, а не для bash/cmd.
//
// Здесь команда делится на слова с учётом кавычек, и запускается напрямую
// (shell: false). Пайпы и перенаправления сознательно не поддерживаются:
// если нужен конвейер — пусть будет скрипт, а не строка.

function splitCommand(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of String(cmd || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

module.exports = { splitCommand };
