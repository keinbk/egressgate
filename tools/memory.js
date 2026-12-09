// Память: индекс по документам и поиск по словам.
//
//   node tools/memory.js build                 пересобрать индекс
//   node tools/memory.js search "аренда правило"
//   node tools/memory.js stats                 что в индексе
//
// Зачем: когда файлов больше десяти, «где у нас про аренду» — уже проблема. Индекс
// хранит строки с путём и номером, поиск идёт по всем словам запроса (AND), плюс
// простые синонимы, чтобы «пропуск» находил «сертификат».

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const INDEX = path.join(DATA, 'memory_index.json');

const INCLUDE = [
  'README.md', 'README.ru.md',
  'docs', 'integrations', 'tools', 'tests',
];
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'certs']);
const EXT = /\.(md|js|py|json|yml|yaml)$/;

// простые синонимы: расширяют запрос, но не размывают его
const SYNONYMS = {
  'пропуск': ['сертификат', 'certificate'],
  'сертификат': ['пропуск', 'certificate'],
  'аренда': ['lease', 'срок'],
  'lease': ['аренда'],
  'правило': ['rule', 'policy'],
  'пломба': ['конверт', 'envelope', 'seal'],
  'конверт': ['пломба', 'envelope'],
  'маршрут': ['route', 'поток'],
  'поток': ['stream', 'маршрут'],
  'адрес': ['address', '10.1'],
  'очередь': ['queue', 'qos'],
};

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function walk(rel, out) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return;
  const st = fs.statSync(abs);
  if (st.isFile()) {
    if (EXT.test(rel)) out.push(rel);
    return;
  }
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    if (e.name.startsWith('.')) continue;
    walk(path.join(rel, e.name), out);
  }
}

function cmdBuild() {
  const files = [];
  for (const inc of INCLUDE) walk(inc, files);
  const index = [];
  for (const rel of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { continue; }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      index.push({ file: rel, line: i + 1, text: line.slice(0, 300) });
    }
  }
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(INDEX, JSON.stringify({ at: new Date().toISOString(), files: files.length, lines: index }, null, 0), 'utf8');
  console.log('индекс собран: файлов ' + files.length + ' · строк ' + index.length);
  return 0;
}

function loadIndex() {
  try {
    const d = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
    return Array.isArray(d.lines) ? d : { files: 0, lines: [] };
  } catch (e) {
    return null;
  }
}

// группы: каждое слово запроса — группа своих вариантов.
// Совпадением считается строка, где по каждому слову найден хотя бы один вариант.
function tokens(q) {
  const base = String(q || '').toLowerCase().split(/[^a-zа-яё0-9]+/).filter((w) => w.length > 2);
  return base.map((w) => [w, ...(SYNONYMS[w] || [])]);
}

function cmdSearch() {
  // аргументы после команды: process.argv[2] — это 'search', его в запрос не берём
  const q = process.argv.slice(3).filter((a) => !a.startsWith('--')).join(' ').trim();
  if (!q) {
    console.log('нужно: memory.js search "слова"');
    return 2;
  }
  let idx = loadIndex();
  if (!idx) {
    console.log('индекса нет — собираю');
    cmdBuild();
    idx = loadIndex();
    if (!idx) { console.log('не удалось собрать индекс'); return 3; }
  }
  const groups = tokens(q);
  if (!groups.length) {
    console.log('слишком короткий запрос: нужно слово длиннее двух букв');
    return 2;
  }
  const scored = [];
  for (const rec of idx.lines) {
    const text = rec.text.toLowerCase();
    let hits = 0;
    for (const g of groups) if (g.some((w) => text.includes(w))) hits++;
    if (hits === groups.length) scored.push({ ...rec, hits });
  }
  if (!scored.length) {
    console.log('не найдено: ' + q);
    console.log('попробуй одно слово или пересобери индекс: memory.js build');
    return 0;
  }
  const limit = Number(arg('--limit', 15));
  console.log('найдено: ' + scored.length + ' (показаны первые ' + Math.min(limit, scored.length) + ')');
  for (const r of scored.slice(0, limit)) {
    console.log('  ' + r.file + ':' + r.line + '  ' + r.text.slice(0, 100));
  }
  return 0;
}

function cmdStats() {
  const idx = loadIndex();
  if (!idx) { console.log('индекса нет — memory.js build'); return 2; }
  const byFile = {};
  for (const r of idx.lines) byFile[r.file] = (byFile[r.file] || 0) + 1;
  const top = Object.entries(byFile).sort((a, b) => b[1] - a[1]).slice(0, 10);
  console.log('файлов: ' + idx.files + ' · строк: ' + idx.lines.length + ' · собран: ' + String(idx.at || '').slice(0, 16).replace('T', ' '));
  console.log('больше всего строк:');
  for (const [f, n] of top) console.log('  ' + String(n).padStart(5) + '  ' + f);
  return 0;
}

const cmd = (process.argv[2] || 'search').toLowerCase();
let code = 2;
if (cmd === 'build') code = cmdBuild();
else if (cmd === 'search') code = cmdSearch();
else if (cmd === 'stats') code = cmdStats();
else console.log('команды: build | search "слова" | stats');
process.exit(code);
