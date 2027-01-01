// Аудит опасных мест в инструментах: кто удаляет файлы и не спрашивает ли разрешения.
//
//   node tools/audit_danger.js            показать все места, где код удаляет или меняет данные
//   node tools/audit_danger.js --strict   код выхода 1, если есть места без замка
//   node tools/audit_danger.js --root <каталог>  проверить другой каталог инструментов
//
// Ищем: fs.unlink / fs.rm / rmSync / unlinkSync / rmdirSync / exec / spawn / execSync.
// Опасным считается КАЖДОЕ удаление (по строке), а не файл целиком: строка проходит,
// только если она совпала с явным шаблоном технического удаления своего файла
// (временный файл, каталог замка, ротация ключей). Наличие require('./lib/guard')
// где угодно в файле больше не засчитывает весь файл как защищённый (аудит 0.79.0, EG-04).
// Это статическая проверка: она не мешает выполнению, но показывает, где дыры.

const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
}
const ROOT = path.resolve(arg('--root', path.join(__dirname, '..')));
const TOOLS = path.join(ROOT, 'tools');
const STRICT = argv.includes('--strict');

const HIGH = /fs\.(unlink|rm|rmdir)\w*|unlinkSync|rmSync|rmdirSync/;
const MED = /execSync|execFileSync|child_process/;

// Разрешённые ИМЕННО вызовы технического удаления — по регулярному шаблону строки.
// Всё, что не совпало (новый вызов в том же файле), снова считается непроверенным.
const SAFE_PATTERNS = new Map([
  ['tools/act_parse.js', { reason: 'временный файл разбора PDF/DOCX и каталог конвертации .doc', patterns: [/fs\.unlinkSync\(out\)/, /fs\.rmSync\(dir,/] }],
  ['tools/anycast.js', { reason: 'очередь, dead-letter и собственный замок', patterns: [
    /fs\.rmSync\(path\.join\(DEAD, id \+ '\.json'\)/,
    /fs\.rmSync\(tomb/,
    /fs\.rmSync\(LOCK_DIR/,
    /fs\.unlinkSync\(tmp\)/,
  ] }],
  ['tools/delivery.js', { reason: 'удаление своего временного файла, если копия не сошлась с хешем', patterns: [/fs\.unlinkSync\(tmp\)/] }],
  ['tools/demo.js', { reason: 'временные файлы демонстрации', patterns: [
    /fs\.unlinkSync\(path\.join\(DATA, f\)\)/,
    /fs\.unlinkSync\(DOC\)/,
    /fs\.unlinkSync\(f\)/,
  ] }],
  ['tools/firewall.js', { reason: 'своя временная копия для проверки (.certify-*)', patterns: [/fs\.rmSync\(tmpPath/] }],
  ['tools/keys.js', { reason: 'ротация: удаление старого приватного ключа и prev-архива', patterns: [
    /fs\.rmSync\(prevDir/,
    /fs\.rmSync\(oldDir/,
    /fs\.rmSync\(path\.join\(oldDir, 'private\.pem'\)/,
  ] }],
  ['tools/lib/atomic.js', { reason: 'удаление своего временного файла при сбое rename', patterns: [/fs\.rmSync\(tmp/] }],
  ['tools/lib/danger.js', { reason: 'regex-правила опасных команд, а не удаление', patterns: [/remove-item/] }],
  ['tools/lib/lock.js', { reason: 'каталог замка: снимает только владелец по токену', patterns: [/fs\.rmSync\(lockDir/] }],
  ['tools/release_attest.js', { reason: 'временный каталог release-аттестации', patterns: [
    /fs\.rmSync\(tmp/,
    /fs\.rmSync\(path\.dirname\(a\.file\)/,
  ] }],
  ['tools/sandbox_two_agents.js', { reason: 'временный каталог песочницы', patterns: [/fs\.rmSync\(SB/] }],
  ['tools/share.js', { reason: 'удаление только своего временного файла при отказе укладки', patterns: [/fs\.unlinkSync\(tmp\)/] }],
  ['tools/audit_danger.js', { reason: 'сам сканер: определение HIGH и его таблица шаблонов', patterns: [
    /const HIGH =/,
    /^\s*\['tools\//,
    /^\s*\/\^/,
    /^\s*\/fs\\/,
    /^\s*\/rmSync\\/,
  ] }],
]);

function walk(dir, acc = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of entries) {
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
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const safeDef = SAFE_PATTERNS.get(rel) || null;
  const hits = [];
  const highUnsafe = [];
  let hasHigh = false;
  let hasMed = false;
  lines.forEach((line, i) => {
    if (/^\s*\/\//.test(line)) return;
    const text = line.trim().slice(0, 100);
    if (HIGH.test(line)) {
      hasHigh = true;
      const ok = Boolean(safeDef && safeDef.patterns.some((re) => re.test(line)));
      hits.push({ line: i + 1, text, safe: ok });
      if (!ok) highUnsafe.push({ line: i + 1, text });
    } else if (MED.test(line)) {
      hasMed = true;
      hits.push({ line: i + 1, text, safe: true, med: true });
    }
  });
  if (!hits.length) continue;
  riskyFiles++;
  if (highUnsafe.length) unguarded++;
  report.push({ file: rel, rows: hits, highUnsafe, hasHigh, hasMed, safeDef });
}

for (const r of report) {
  const mark = r.hasHigh ? (r.highUnsafe.length ? '⚠ ' : '✓ ') : '· ';
  const how = r.hasHigh
    ? (r.highUnsafe.length ? ' — УДАЛЕНИЕ БЕЗ ЯВНОГО РАЗРЕШЕНИЯ' : (r.safeDef ? ' (техническое удаление: ' + r.safeDef.reason + ')' : ' (все удаления в разрешённых шаблонах)'))
    : ' (запуск процессов)';
  console.log(mark + r.file + how);
  const shown = r.highUnsafe.length ? r.highUnsafe : r.rows.filter((x) => x.safe).slice(0, 3);
  for (const h of shown.slice(0, 5)) console.log('    ' + h.line + ': ' + h.text);
}

console.log('\nфайлов с опасными операциями: ' + riskyFiles + ' · удалений без явного разрешения: ' + unguarded);
console.log('разрешённые технические удаления перечислены в SAFE_PATTERNS (по строке, а не по файлу целиком)');
console.log('замок: node tools/firewall.js approve "<действие>" --as <id> --proof <base64> --ts <мс или ISO> --comment "что сказал владелец"');
console.log('выполнение опасных команд — только через node tools/exec.js');

if (STRICT && unguarded > 0) process.exit(1);
