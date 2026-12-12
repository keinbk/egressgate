// Запуск проверок и атомарная запись: команда не идёт в шелл, файла нет — нет сертификата.
//
//   node tests/execute.js
//
// Что проверяем:
//   1. команда проверки делится на аргументы, кавычки сохраняются;
//   2. шлюз не исполняет проверку через шелл: «;» и «>» остаются аргументами,
//      а не командами (имя файла из письма не может стать командой);
//   3. certify на нечитаемом файле — отказ с кодом, а не сертификат с пустым хешем;
//   4. атомарная запись оставляет либо старую, либо новую версию, но не обрезок.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-exec-'));
const DATA = path.join(TMP, 'data');
const CERTS = path.join(TMP, 'certs');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });
const ENV = { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(argv) {
  try {
    const out = execFileSync(process.execPath, argv, { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: ENV });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

// 1. разбор команды на аргументы
{
  const { splitCommand } = require(path.join(ROOT, 'tools', 'lib', 'argv.js'));
  const a = splitCommand('node tools/bus_echo.js "реестр"');
  check('разбор команды на аргументы и кавычки', a.length === 3 && a[0] === 'node' && a[2] === 'реестр', a.join(' | '));
  const b = splitCommand('node -e "require(\'fs\').writeFileSync(process.env.MARK, 1)"');
  check('внутренние кавычки не рвут аргумент', b.length === 3 && b[2].includes("require('fs')"), b.join(' | '));
  const c = splitCommand("cmd 'a b' c");
  check('пробел внутри кавычек — один аргумент', c.length === 3 && c[1] === 'a b', c.join(' | '));
}

// 2. проверка не выполняется через шелл: «;» и «>» — аргументы, а не команды
{
  const canary = path.join(TMP, 'canary.txt');
  fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify([{
    id: 'test-route', pattern: 'смет', stream: 'tcp', skill: 'estimate-flow', tag: 'estimates',
    checks: ['command:node -e "process.exit(0)" ; echo > "canary.txt"'],
  }], null, 1), 'utf8');
  const doc = path.join(TMP, 'Смета проверка.json');
  fs.writeFileSync(doc, '{"ok":true}', 'utf8');

  const open = run([path.join('tools', 'firewall.js'), 'open', 'сделай смету по акту']);
  const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1] || '';
  const cert = run([path.join('tools', 'firewall.js'), 'certify', flow, doc]);
  check('проверка выполнена', cert.code === 0 && /пройдено/.test(cert.out), (cert.out.split('\n')[0] || '') + ' · ' + flow);
  check('шелл не исполнял «;» и «>»', !fs.existsSync(canary), 'canary: ' + (fs.existsSync(canary) ? 'ЕСТЬ' : 'нет'));
}

// 3. нет файла — нет сертификата
{
  const open = run([path.join('tools', 'firewall.js'), 'open', 'вторая смета по акту']);
  const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1] || '';
  const missing = path.join(TMP, 'нет-такого-файла.json');
  const r = run([path.join('tools', 'firewall.js'), 'certify', flow, missing]);
  check('certify на нечитаемом файле — отказ с кодом', r.code === 3 && /файл не читается/.test(r.out), 'код ' + r.code);
  check('сертификат не записан', !fs.existsSync(path.join(CERTS, flow + '.json')), 'certs: ' + fs.readdirSync(CERTS).join(',') || 'пусто');
}

// 4. атомарная запись: файл либо старый, либо новый, но валидный
{
  const { writeJsonAtomic } = require(path.join(ROOT, 'tools', 'lib', 'atomic.js'));
  const file = path.join(TMP, 'state.json');
  writeJsonAtomic(file, { n: 1 });
  writeJsonAtomic(file, { n: 2, text: 'вторая версия' });
  const got = JSON.parse(fs.readFileSync(file, 'utf8'));
  const leftovers = fs.readdirSync(TMP).filter((f) => f.startsWith('.state.json.tmp-'));
  check('атомарная запись даёт валидный JSON', got.n === 2 && got.text === 'вторая версия', JSON.stringify(got));
  check('временных файлов не осталось', leftovers.length === 0, leftovers.join(',') || 'чисто');
}

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('исполнение без шелла и атомарная запись: проверки не становятся командами');
