// Аудит опасных мест в инструментах: кто удаляет файлы и не спрашивает ли разрешения.
//
//   node tools/audit_danger.js            показать все места, где код удаляет или меняет данные
//   node tools/audit_danger.js --strict   код выхода 1, если есть места без замка
//
// Ищем: fs.unlink / fs.rm / rmSync / unlinkSync / rmdirSync / exec / spawn / execSync.
// «Замок» — рядом в файле есть require('./lib/guard') или tools/exec.js.
// Это статическая проверка: она не мешает выполнению, но показывает, где дыры.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'tools');
const STRICT = process.argv.includes('--strict');

const HIGH = /fs\.(unlink|rm|rmdir)\w*|unlinkSync|rmSync|rmdirSync/;
const MED = /execSync|execFileSync|child_process/;
const GUARDED = /lib\/guard|require\(['"]\.\/exec|tools\/exec/;

// Явные исключения для технических удалений (свой временный файл, каталог замка,
// ротация ключей, временные файлы тестовых/служебных прогонов). Новый файл с
// удалением пользовательских данных в список не попадает и роняет --strict.
const SAFE_FILES = new Map([
  ['tools/act_parse.js', 'временные файлы разбора PDF/DOCX'],
  ['tools/anycast.js', 'очередь и dead-letter: только свои служебные записи'],
  ['tools/demo.js', 'временные файлы демонстрации'],
  ['tools/firewall.js', 'своя временная копия для проверки (.certify-*)'],
  ['tools/keys.js', 'ротация: удаление старого приватного ключа и prev-архива'],
  ['tools/lib/atomic.js', 'удаление своего временного файла при сбое rename'],
  ['tools/lib/danger.js', 'regex-правила опасных команд, а не удаление'],
  ['tools/lib/lock.js', 'каталог замка: снимает только владелец по токену'],
  ['tools/release_attest.js', 'временный каталог release-аттестации'],
  ['tools/sandbox_two_agents.js', 'временный каталог песочницы'],
  ['tools/share.js', 'удаление только своего временного файла при отказе укладки'],
]);

function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules') continue;
      walk(p, acc);
    } else if (e.name.endsWith('.js')) {
      acc.push(p);
    }
  }
  return acc;
}

let riskyFiles = 0;
let unguarded = 0;
const report = [];

for (const file of walk(TOOLS)) {
  const src = fs.readFileSync(file, 'utf8');
  const lines = src.split('\n');
  const hits = [];
  let level = '';
  lines.forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return;
    if (HIGH.test(line)) { level = 'high'; hits.push({ line: i + 1, text: line.trim().slice(0, 90) }); }
    else if (MED.test(line) && level !== 'high') { level = 'med'; hits.push({ line: i + 1, text: line.trim().slice(0, 90) }); }
  });
  if (!hits.length) continue;
  riskyFiles++;
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const safeReason = SAFE_FILES.get(rel) || '';
  const guarded = GUARDED.test(src) || Boolean(safeReason);
  if (level === 'high' && !guarded) unguarded++;
  report.push({ file: rel, guarded, safeReason, level, hits });
}

for (const r of report) {
  const mark = r.level === 'high' ? (r.guarded ? '✓ ' : '⚠ ') : '· ';
  const how = r.safeReason ? ' (техническое удаление: ' + r.safeReason + ')' : (r.guarded ? ' (удаление через замок)' : '');
  console.log(mark + r.file + (r.level === 'high' ? (r.guarded ? how : ' — УДАЛЕНИЕ БЕЗ ЗАМКА') : ' (запуск процессов)'));
  for (const h of r.hits.slice(0, 3)) console.log('    ' + h.line + ': ' + h.text);
}

console.log('\nфайлов с опасными операциями: ' + riskyFiles + ' · удаление без замка: ' + unguarded);
console.log('замок: node tools/firewall.js approve "<действие>" --as <id> --proof <base64> --ts <мс или ISO> --comment "что сказал владелец"');
console.log('выполнение опасных команд — только через node tools/exec.js');

if (STRICT && unguarded > 0) process.exit(1);
