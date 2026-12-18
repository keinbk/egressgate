// Проверка документации: всё описано, ссылки живые, у инструментов есть шапка.
//
//   node tools/docs_check.js               проверить репозиторий (код 1 при проблемах)
//   node tools/docs_check.js --root путь    проверить другой каталог
//   node tools/docs_check.js --list         только перечислить проблемы
//
// Что проверяет:
//   1. каждый документ из docs/ упомянут в docs/README.md (индекс не отстаёт)
//   2. у каждого документа есть заголовок «# …» (пакеты плагинов в plugins/ — своя раскладка)
//   3. относительные ссылки из README.md и docs/README.md ведут на существующие файлы
//   4. у каждого инструмента tools/*.js в первых строках «// …» и пример запуска
//   5. нет файлов-бэкапов (.bak-) в репозитории
//
// Зачем: проект публичный. Документ, которого нет в индексе, не найдут; битая
// ссылка выглядит как небрежность; инструмент без шапки невозможно читать.

const fs = require('fs');
const path = require('path');

const rootIdx = process.argv.indexOf('--root');
const ROOT = rootIdx >= 0 ? path.resolve(String(process.argv[rootIdx + 1])) : path.join(__dirname, '..');
const listOnly = process.argv.includes('--list');

const problems = [];
const notes = [];

function add(kind, text) {
  problems.push(kind + ': ' + text);
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
}

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (['node_modules', '.git', 'tmp', 'data', 'certs', 'plugins'].includes(name)) continue;
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

const all = walk(ROOT, []);
const docsIndex = path.join(ROOT, 'docs', 'README.md');
const indexText = read(docsIndex);

// 1. документы docs/ есть в индексе
const docs = fs.existsSync(path.join(ROOT, 'docs'))
  ? fs.readdirSync(path.join(ROOT, 'docs')).filter((n) => n.endsWith('.md') && n !== 'README.md')
  : [];
for (const name of docs) {
  const re = new RegExp('\\((' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')\\)');
  if (!re.test(indexText)) add('индекс', 'docs/' + name + ' не упомянут в docs/README.md');
}

// 2. заголовок у каждого документа
const mdFiles = all.filter((f) => f.endsWith('.md') && path.basename(f) !== 'CHANGELOG.md');
for (const file of mdFiles) {
  const text = read(file);
  if (!/^#\s+\S/m.test(text)) add('заголовок', path.relative(ROOT, file) + ' — нет строки «# …»');
}

// 3. ссылки из README.md и docs/README.md
for (const file of [path.join(ROOT, 'README.md'), docsIndex]) {
  if (!fs.existsSync(file)) continue;
  const text = read(file);
  const base = path.dirname(file);
  for (const m of text.matchAll(/\]\(([^)#]+)\)/g)) {
    const link = m[1].trim();
    if (/^(https?:|mailto:|#)/.test(link)) continue;
    const target = path.resolve(base, decodeURIComponent(link));
    if (!fs.existsSync(target)) add('ссылка', path.relative(ROOT, file) + ' → ' + link + ' (файла нет)');
  }
}

// 4. шапки инструментов
const toolsDir = path.join(ROOT, 'tools');
if (fs.existsSync(toolsDir)) {
  for (const name of fs.readdirSync(toolsDir).filter((n) => n.endsWith('.js'))) {
    const text = read(path.join(toolsDir, name));
    const head = text.split('\n').slice(0, 6).join('\n');
    if (!/^\s*\/\/\s+\S/m.test(head)) add('шапка', 'tools/' + name + ' — нет строки «// что делает»');
    if (!/node .*\.js|node tools\//.test(head)) add('шапка', 'tools/' + name + ' — в шапке нет примера запуска');
  }
}

// 5. бэкапы
for (const file of all) {
  if (/\.bak-|\.orig$|~$/.test(path.basename(file))) add('мусор', path.relative(ROOT, file) + ' — файл-бэкап в репозитории');
}

// итог
if (listOnly) {
  for (const p of problems) console.log('  ' + p);
} else {
  console.log('документов: ' + mdFiles.length + ' · инструментов: ' +
    (fs.existsSync(toolsDir) ? fs.readdirSync(toolsDir).filter((n) => n.endsWith('.js')).length : 0) +
    ' · проблем: ' + problems.length);
  for (const p of problems.slice(0, 20)) console.log('  ✗ ' + p);
  if (problems.length > 20) console.log('  … ещё ' + (problems.length - 20));
}
if (problems.length) {
  console.log('\nдокументация не в порядке: ' + problems.length + ' замечаний');
  process.exit(1);
}
console.log('документация в порядке: всё в индексе, ссылки живые, шапки на месте');
