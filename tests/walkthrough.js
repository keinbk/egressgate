// Сквозной пример на настоящих документах: шлюз проходит по шагам и не пропускает лишнего.
//
//   node tests/walkthrough.js
//
// Проверяем сам пример (tools/walkthrough.js): он должен проходить целиком, показывать
// каждый отказ (коды 4, 10, 5) и не оставлять следов в настоящем data/.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

const walk = run([path.join('tools', 'walkthrough.js')]);

if (walk.code !== 0) console.log('ДЕМО ВЫВОД:\n' + walk.out);
const tail = String(walk.out).split('\n').filter((l) => /✗|ошибка|Error|код/.test(l)).slice(-3).join(' | ');
check('пример проходит целиком', walk.code === 0 && /все шаги прошли/.test(walk.out), 'код ' + walk.code + (tail ? ' · ' + tail : ''));

// каждый отказ на месте: без сертификата, без подписи, после подмены
const gates = [
  ['без сертификата', /код 4/],
  ['без подписи сметчика', /код 10/],
  ['подмена после проверки', /код 5/],
];
for (const [name, re] of gates) check('показан отказ: ' + name, re.test(walk.out), 'в выводе есть');

check('служебный каталог примера — вне репозитория', /eg-walk-/.test(walk.out), 'временный каталог');

// настоящие данные не тронуты: пример живёт целиком во временном каталоге
{
  const dataDir = path.join(ROOT, 'data');
  const before = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).sort().join(',') : '';
  const walkAgain = run([path.join('tools', 'walkthrough.js')]);
  const after = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).sort().join(',') : '';
  check('пример не создаёт ничего в настоящем data/', before === after && walkAgain.code === 0, before === after ? 'состав не изменился' : 'появились файлы');
  check('каталог data/walkthrough не создаётся', !fs.existsSync(path.join(dataDir, 'walkthrough')), 'чисто');
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('сквозной пример проходит: отказы на месте, следов в настоящих данных нет');
