// Проверка подтверждений: точное совпадение, маска, одноразовость.
//
//   node tests/approvals.js
//
// Это негативные проверки: они должны ЛОМАТЬ попытки расширить разрешение.
//   подтвердили X            → X проходит
//   X + другие файлы         → отказ (совпадение по вхождению не работает)
//   второй раз тот же X      → отказ (одноразово)
//   подтвердили X*           → X и X-что-угодно проходят (явная маска)

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const APPROVALS = path.join(DATA, 'approvals.json');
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

fs.mkdirSync(DATA, { recursive: true });
try { fs.unlinkSync(APPROVALS); } catch (e) {}

const acl = (cmd) => run([path.join('tools', 'firewall.js'), 'acl', cmd]);
const approve = (cmd, comment) => run([path.join('tools', 'firewall.js'), 'approve', cmd, '--comment', comment || 'test']);

// 1. опасное без подтверждения — отказ
{
  const cmd = 'rm -rf ' + path.join(ROOT, 'data', '_approve_test_a');
  const r = acl(cmd);
  check('опасное действие без подтверждения отклонено', r.code === 7, 'код ' + r.code);
}

// 2. подтвердили — проходит
{
  const cmd = 'rm -rf ' + path.join(ROOT, 'data', '_approve_test_b');
  approve(cmd, 'разрешаю удалить тестовую папку');
  const r = acl(cmd);
  check('подтверждённое действие проходит', r.code === 0, 'код ' + r.code);
}

// 3. второй раз то же — снова нужен ответ владельца (одноразовость)
{
  const cmd = 'rm -rf ' + path.join(ROOT, 'data', '_approve_test_c');
  approve(cmd);
  const first = acl(cmd);
  const second = acl(cmd);
  check('подтверждение одноразовое', first.code === 0 && second.code === 7,
    'первый ' + first.code + ', второй ' + second.code);
}

// 4. похожая команда не наследует подтверждение
{
  const base = 'rm -rf ' + path.join(ROOT, 'data', '_approve_test_d');
  approve(base);
  const wider = acl(base + ' ' + path.join(ROOT, 'data', 'важное'));
  check('подтверждение не расширяется на другие файлы', wider.code === 7, 'код ' + wider.code);
}

// 5. явная маска разрешает вариант
{
  const mask = 'rm -rf ' + path.join(ROOT, 'data', '_approve_mask_') + '*';
  approve(mask, 'маска на тестовые папки');
  const r = acl('rm -rf ' + path.join(ROOT, 'data', '_approve_mask_1'));
  check('явная маска * разрешает вариант', r.code === 0, 'код ' + r.code);
}

// 6. маска тоже одноразовая
{
  const mask = 'rm -rf ' + path.join(ROOT, 'data', '_approve_mask2_') + '*';
  approve(mask);
  const first = acl('rm -rf ' + path.join(ROOT, 'data', '_approve_mask2_1'));
  const second = acl('rm -rf ' + path.join(ROOT, 'data', '_approve_mask2_2'));
  check('маска одноразовая', first.code === 0 && second.code === 7,
    'первый ' + first.code + ', второй ' + second.code);
}

// 7. подтверждение не вечное: старую запись не принимаем
{
  const cmd = 'rm -rf ' + path.join(ROOT, 'data', '_approve_test_old');
  fs.writeFileSync(APPROVALS, JSON.stringify([{
    cmd,
    comment: 'старое подтверждение',
    at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    ts: Date.now() - 60 * 60 * 1000,
    used: false,
  }], null, 1), 'utf8');
  const r = acl(cmd);
  check('просроченное подтверждение не принимается', r.code === 7, 'код ' + r.code);
}

// 8. через exec.js подтверждение реально гасится и помечается на диске
{
  try { fs.unlinkSync(APPROVALS); } catch (e) {}
  const cmd = 'rm -rf ' + path.join(ROOT, 'data', '_exec_once');
  approve(cmd, 'разрешаю один раз');
  const before = JSON.parse(fs.readFileSync(APPROVALS, 'utf8'));
  const first = run([path.join('tools', 'exec.js'), cmd, '--dry']);
  const after = JSON.parse(fs.readFileSync(APPROVALS, 'utf8'));
  const usedMarked = after.some((a) => a.used === true);
  check('exec.js выполняет подтверждённое и помечает used', first.code === 0 && usedMarked,
    'код ' + first.code + ', used на диске: ' + usedMarked + ', было записей ' + before.length);
}

// 9. второе выполнение той же команды через exec.js — снова код 7
{
  const cmd = 'rm -rf ' + path.join(ROOT, 'data', '_exec_twice');
  approve(cmd);
  const first = run([path.join('tools', 'exec.js'), cmd, '--dry']);
  const second = run([path.join('tools', 'exec.js'), cmd, '--dry']);
  check('exec.js не переиспользует подтверждение', first.code === 0 && second.code === 7,
    'первый ' + first.code + ', второй ' + second.code);
}

// 10. exec.js: подтверждение по вхождению не срабатывает
{
  const approved = 'rm -rf ' + path.join(ROOT, 'data', '_exec_substring');
  approve(approved);
  const wider = run([path.join('tools', 'exec.js'), approved + ' ' + path.join(ROOT, 'data', 'важное'), '--dry']);
  check('exec.js не принимает подстроку вместо команды', wider.code === 7, 'код ' + wider.code);
}

// уборка
try { fs.unlinkSync(APPROVALS); } catch (e) {}
for (const f of fs.readdirSync(DATA)) {
  if (f.startsWith('_approve_')) { try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {} }
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('подтверждения работают: точные, одноразовые, с явной маской');
