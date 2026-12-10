// Проверка памяти (индекс и поиск) и аудита правил.
//
//   node tests/memory.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const INDEX = path.join(DATA, 'memory_index.json');
const RULES = path.join(DATA, 'rules.json');
const LEASES = path.join(DATA, 'rule_leases.json');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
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
for (const f of [INDEX, RULES, LEASES]) { try { fs.unlinkSync(f); } catch (e) {} }

// 1. индекс
{
  const b = run([path.join('tools', 'memory.js'), 'build']);
  check('индекс собирается', b.code === 0 && /файлов \d+/.test(b.out), b.out.split('\n')[0]);

  const idx = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
  check('в индексе есть строки с путём и номером', Array.isArray(idx.lines) && idx.lines.every((r) => r.file && r.line > 0), idx.lines.length + ' строк');
}

// 2. поиск по слову
{
  const r = run([path.join('tools', 'memory.js'), 'search', 'сертификат']);
  check('поиск находит по слову', r.code === 0 && /найдено: [1-9]/.test(r.out), (r.out.split('\n')[0] || '').slice(0, 40));
  check('в результате есть файл и строка', /\.(md|js|py|json):\d+/.test(r.out), 'file:line');
}

// 3. синонимы: «пропуск» находит «сертификат»
{
  const r = run([path.join('tools', 'memory.js'), 'search', 'пропуск']);
  const mentionsCert = /сертификат|certificate/i.test(r.out);
  check('синоним расширяет поиск', mentionsCert, mentionsCert ? 'нашёл про сертификат' : 'не нашёл');
}

// 4. два слова — строже одного
{
  const one = run([path.join('tools', 'memory.js'), 'search', 'аренда']);
  const two = run([path.join('tools', 'memory.js'), 'search', 'аренда несуществующееслово']);
  const n1 = Number((one.out.match(/найдено: (\d+)/) || [])[1] || 0);
  const n2 = Number((two.out.match(/найдено: (\d+)/) || [])[1] || 0);
  check('второе слово сужает выдачу', n2 < n1 || /не найдено/.test(two.out), n1 + ' → ' + n2);
}

// 5. мусор в запросе не ломает
{
  const r = run([path.join('tools', 'memory.js'), 'search', '!!!', '@@@']);
  check('мусорный запрос не ломает поиск', r.code === 0 || r.code === 2, 'код ' + r.code);
}

// 6. аудит правил: короткие, дубликаты, без аренды
{
  run([path.join('tools', 'rule_leases.js'), 'add', 'Смета без подписи не выпускается', '--mask', '16', '--tag', 'estimates']);
  run([path.join('tools', 'rule_leases.js'), 'add', 'Смета без подписи не выпускается', '--mask', '16', '--tag', 'estimates']);
  run([path.join('tools', 'rule_leases.js'), 'add', 'Коротко', '--mask', '8']);

  const a = run([path.join('tools', 'rules_audit.js')]);
  check('аудит считает правила и темы', /правил: 3 · действующих: 3/.test(a.out), (a.out.split('\n')[0] || '').slice(0, 50));
  check('аудит видит слишком короткое правило', /слишком короткие/.test(a.out), 'короткое');
  check('аудит видит дубликат', /дубликаты по тексту/.test(a.out), 'дубликат');
  // аренда теперь выдаётся сразу при add, поэтому «правило без аренды» создаём явно:
  // стираем аренды и проверяем, что аудит это видит
  run([path.join('tools', 'rule_leases.js'), 'init']);
  const leasesNow = JSON.parse(fs.readFileSync(LEASES, 'utf8'));
  delete leasesNow['R-001'];
  fs.writeFileSync(LEASES, JSON.stringify(leasesNow, null, 1), 'utf8');
  const aNoLease = run([path.join('tools', 'rules_audit.js')]);
  check('аудит видит правила без аренды', /без аренды/.test(aNoLease.out), 'нет аренды');

  // после init замечание про аренду уходит
  run([path.join('tools', 'rule_leases.js'), 'init']);
  const a2 = run([path.join('tools', 'rules_audit.js')]);
  check('после init аренды на месте', !/без аренды/.test(a2.out), 'ок');
}

// уборка
for (const f of [INDEX, RULES, LEASES]) { try { fs.unlinkSync(f); } catch (e) {} }

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('память и аудит правил работают');
