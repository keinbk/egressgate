// Сцена «Босс ↔ Компаньон»: разговор должен проходить целиком и не трогать
// настоящие data/ и certs/.   node tests/companion.js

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
    return { code: 0, out: String(execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 300000 }) || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}
function listing(dir) {
  try { return fs.readdirSync(dir).sort().join(','); } catch (e) { return ''; }
}

const dataBefore = listing(path.join(ROOT, 'data'));
const certsBefore = listing(path.join(ROOT, 'certs'));
const demo = run([path.join('tools', 'companion.js')]);
const dataAfter = listing(path.join(ROOT, 'data'));
const certsAfter = listing(path.join(ROOT, 'certs'));

if (demo.code !== 0) console.log('ВЫВОД СЦЕНЫ:\n' + demo.out);
check('сцена проходит целиком', demo.code === 0 && /Сцена прошла/.test(demo.out), 'код ' + demo.code);
check('в диалоге есть Босс и Компаньон', /Босс:/.test(demo.out) && /Компаньон:/.test(demo.out), 'две роли');
check('remember показан с адресом, тегами и MAC', /10\.3\.0\.1\/16/.test(demo.out) && /estimates/.test(demo.out) && /MAC 02:01:03:00:01/.test(demo.out), 'квитанция');
check('отмеченное Боссом правило попало в контекст', /В контексте — твоё правило/.test(demo.out) && /ctx-[\w-]+/.test(demo.out), 'снимок');
check('без сертификата шлюз отказал (код 4)', /кодом 4|код 4/.test(demo.out), 'отказ');
check('без подписи сметчика шлюз отказал (код 10)', /код 10/.test(demo.out), 'подпись');
check('после подписи документ выпущен', /Документ выпущен/.test(demo.out), 'выпуск');
check('сцена работала во временном каталоге', /eg-comp-/.test(demo.out), 'вне репозитория');
check('настоящие data/ и certs/ не изменились', dataBefore === dataAfter && certsBefore === certsAfter,
  dataBefore === dataAfter && certsBefore === certsAfter ? 'состав не изменился' : 'появились файлы');

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('сцена «Босс ↔ Компаньон» проходит: память, контекст и шлюз в одном разговоре');
