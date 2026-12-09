// Проверка адресации, маршрутов, очереди и аренды правил.
//
//   node tests/addressing.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const MAP = path.join(ROOT, 'ADDRESS_MAP.md');
const REPORT = path.join(ROOT, 'RULES_TTL.md');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// чистое состояние
fs.mkdirSync(DATA, { recursive: true });
for (const f of ['addresses.json', 'routes.json', 'qos.json', 'rules.json', 'rule_leases.json']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}
for (const f of [MAP, REPORT]) { try { fs.unlinkSync(f); } catch (e) {} }

// 1. адресация
{
  const a = run([path.join('tools', 'addresses.js'), 'assign', '--group', 'rules', '--id', 'R-001', '--mask', '32', '--tag', 'safety']);
  check('правило получает адрес', a.code === 0 && /10\.1\.1\.1\/32/.test(a.out), (a.out.match(/10\.\S+/) || [])[0]);

  const b = run([path.join('tools', 'addresses.js'), 'assign', '--group', 'skills', '--id', 'estimate-flow', '--mask', '16']);
  check('навык получает адрес 10.2.0.x', b.code === 0 && /10\.2\.0\.1\/16/.test(b.out), (b.out.match(/10\.\S+/) || [])[0]);

  const dup = run([path.join('tools', 'addresses.js'), 'assign', '--group', 'rules', '--id', 'R-001', '--mask', '16']);
  check('повторный адрес не выдаётся', dup.code === 2, 'код ' + dup.code);

  const look = run([path.join('tools', 'addresses.js'), 'lookup', 'R-001']);
  check('lookup находит по id', look.code === 0 && /\/32/.test(look.out), 'важность /32');

  const map = run([path.join('tools', 'addresses.js'), 'map']);
  check('карта адресов собирается', map.code === 0 && fs.existsSync(MAP), 'ADDRESS_MAP.md');
}

// 2. маршруты
{
  run([path.join('tools', 'route.js'), 'add', '--pattern', 'смет', '--stream', 'tcp', '--skill', 'estimate-flow', '--address', '10.2.0.1/16', '--checks', 'check-estimate']);
  const r = run([path.join('tools', 'route.js'), 'сделай смету по акту']);
  check('важная задача идёт как TCP', /поток:\s+TCP/.test(r.out), 'смет');
  check('маршрут указывает навык и адрес', /estimate-flow\s+\(10\.2\.0\.1\/16\)/.test(r.out), 'навык и адрес');
  check('маршрут перечисляет проверки', /check-estimate/.test(r.out), 'проверки');

  const chat = run([path.join('tools', 'route.js'), 'привет']);
  check('короткая реплика — ICMP', /поток:\s+ICMP/.test(chat.out), 'привет');

  const draft = run([path.join('tools', 'route.js'), 'напиши черновик письма']);
  check('черновик — UDP', /поток:\s+UDP/.test(draft.out), 'черновик');
}

// 3. очередь
{
  run([path.join('tools', 'qos.js'), 'add', 'срочная задача', '--priority', '1', '--due', '2026-01-01']);
  run([path.join('tools', 'qos.js'), 'add', 'обычная задача', '--priority', '3']);
  const next = run([path.join('tools', 'qos.js'), 'next']);
  check('очередь сначала берёт важное', /срочная задача/.test(next.out), 'P1');
  const list = run([path.join('tools', 'qos.js'), 'list']);
  check('очередь показывает обе задачи', /срочная задача/.test(list.out) && /обычная задача/.test(list.out), '2 задачи');
  const done = run([path.join('tools', 'qos.js'), 'done', '1']);
  check('задача закрывается', done.code === 0 && /закрыто/.test(done.out), 'done');
}

// 4. аренда правил
{
  run([path.join('tools', 'rule_leases.js'), 'add', 'Нельзя удалять данные без подтверждения', '--mask', '32', '--tag', 'safety']);
  run([path.join('tools', 'rule_leases.js'), 'add', 'Перед выпуском прогонять tools/firewall.js', '--mask', '16', '--tag', 'release']);
  const init = run([path.join('tools', 'rule_leases.js'), 'init']);
  check('аренды создаются', init.code === 0 && /бессрочных \(\/32\): 1/.test(init.out), init.out.split('\n')[0]);

  const auto = run([path.join('tools', 'rule_leases.js'), 'auto']);
  check('живые правила продлеваются', auto.code === 0 && (/продлено правил/.test(auto.out) || /требуют пересмотра/.test(auto.out)), auto.out.split('\n')[0].slice(0, 50));

  const report = run([path.join('tools', 'rule_leases.js'), 'report']);
  check('отчёт по срокам собирается', report.code === 0 && fs.existsSync(REPORT), 'RULES_TTL.md');
  check('бессрочное правило не попадает в сроки', /бессрочных \(\/32\): 1/.test(report.out), '/32 вне сроков');

  const check32 = run([path.join('tools', 'rule_leases.js'), 'check', 'R-001']);
  check('бессрочное не требует продления', check32.code === 0 && /бессрочное/.test(check32.out), 'R-001');

  // правило с битой ссылкой не продлевается
  run([path.join('tools', 'rule_leases.js'), 'add', 'Ссылка на tools/missing_file.js в тексте', '--mask', '16']);
  run([path.join('tools', 'rule_leases.js'), 'init']);
  const bad = run([path.join('tools', 'rule_leases.js'), 'check', 'R-003']);
  check('битая ссылка мешает продлению', bad.code === 5 && /не найден/.test(bad.out), 'R-003');
}

// уборка
for (const f of ['addresses.json', 'routes.json', 'qos.json', 'rules.json', 'rule_leases.json']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}
for (const f of [MAP, REPORT]) { try { fs.unlinkSync(f); } catch (e) {} }

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('адресация, маршруты, очередь и аренда правил работают');
