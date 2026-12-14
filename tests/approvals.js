// Проверка подтверждений: точное совпадение, маска, одноразовость, подпись владельца.
//
//   node tests/approvals.js
//
// Это негативные проверки: они должны ЛОМАТЬ попытки расширить разрешение.
//   подтверждение без подписи               → отказ (агент не выдаёт себе согласие)
//   подтвердили X                            → X проходит
//   X + другие файлы                         → отказ (совпадение по вхождению не работает)
//   второй раз тот же X                      → отказ (одноразово)
//   подтвердили X*                           → X и X-что-угодно проходят (явная маска)
//   подделка записи в approvals.json         → отказ (подпись перепроверяется)
//   опасный аналог (unlink, shred, find -delete) → тоже требует подтверждения
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Свой каталог данных: тест не должен трогать настоящие подтверждения владельца.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-approvals-'));
const APPROVALS = path.join(DATA, 'approvals.json');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, EGRESSGATE_DATA: DATA },
    });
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

// владелец с правом danger:approve: подпись его ключом, как в жизни
run([path.join('tools', 'keys.js'), 'init']);
run([path.join('tools', 'roles.js'), 'add', 'approver', '--rights', 'danger:approve,files']);
const issued = run([path.join('tools', 'identity.js'), 'issue', 'Владелец', '--role', 'approver', '--days', '30']);
const ownerId = (issued.out.match(/id:\s+(\w+)/) || [])[1];
const ownerKey = crypto.createPrivateKey(fs.readFileSync(path.join(DATA, 'identities', ownerId + '.key'), 'utf8'));
const sign = (msg) => crypto.sign(null, Buffer.from(msg, 'utf8'), ownerKey).toString('base64');

const acl = (cmd) => run([path.join('tools', 'firewall.js'), 'acl', cmd]);
const approve = (cmd, comment, opts) => {
  const o = opts || {};
  const ts = o.ts || Date.now();
  const args = [path.join('tools', 'firewall.js'), 'approve', cmd,
    '--as', o.actor || ownerId, '--ts', String(ts),
    '--proof', o.proof || sign('approve:' + cmd + ':' + ts),
    '--comment', comment == null ? 'подтверждаю' : comment];
  return run(args);
};
const execDry = (cmd) => run([path.join('tools', 'exec.js'), cmd, '--dry']);

// 1. подтверждение без подписи не принимается
{
  const cmd = 'rm -rf ' + path.join(DATA, '_unsigned');
  const r = run([path.join('tools', 'firewall.js'), 'approve', cmd, '--comment', 'агент сам решил']);
  check('подтверждение без личности и подписи отклонено', r.code === 6 && /подписывает владелец/.test(r.out), r.out.split('\n')[0]);
}

// 2. опасное без подтверждения — отказ
{
  const cmd = 'rm -rf ' + path.join(DATA, '_approve_test_a');
  check('опасное действие без подтверждения отклонено', acl(cmd).code === 7, 'код ' + acl(cmd).code);
}

// 3. подтвердили — проходит
{
  const cmd = 'rm -rf ' + path.join(DATA, '_approve_test_b');
  const ap = approve(cmd, 'разрешаю удалить тестовую папку');
  check('подтверждённое действие проходит', ap.code === 0 && acl(cmd).code === 0, 'approve ' + ap.code);
}

// 4. второй раз то же — снова нужен ответ владельца (одноразовость)
{
  const cmd = 'rm -rf ' + path.join(DATA, '_approve_test_c');
  approve(cmd);
  const first = acl(cmd);
  const second = acl(cmd);
  check('подтверждение одноразовое', first.code === 0 && second.code === 7, 'первый ' + first.code + ', второй ' + second.code);
}

// 5. похожая команда не наследует подтверждение
{
  const base = 'rm -rf ' + path.join(DATA, '_approve_test_d');
  approve(base);
  const wider = acl(base + ' ' + path.join(DATA, 'важное'));
  check('подтверждение не расширяется на другие файлы', wider.code === 7, 'код ' + wider.code);
}

// 6. явная маска разрешает вариант
{
  const mask = 'rm -rf ' + path.join(DATA, '_approve_mask_') + '*';
  approve(mask, 'маска на тестовые папки');
  check('явная маска * разрешает вариант', acl('rm -rf ' + path.join(DATA, '_approve_mask_1')).code === 0, 'код');
}

// 7. маска тоже одноразовая
{
  const mask = 'rm -rf ' + path.join(DATA, '_approve_mask2_') + '*';
  approve(mask);
  const first = acl('rm -rf ' + path.join(DATA, '_approve_mask2_1'));
  const second = acl('rm -rf ' + path.join(DATA, '_approve_mask2_2'));
  check('маска одноразовая', first.code === 0 && second.code === 7, 'первый ' + first.code + ', второй ' + second.code);
}

// 8. просроченное подтверждение не принимается (запись подписана, но старая)
{
  const cmd = 'rm -rf ' + path.join(DATA, '_approve_test_old');
  const old = Date.now() - 60 * 60 * 1000;
  fs.writeFileSync(APPROVALS, JSON.stringify([{
    cmd, comment: 'старое подтверждение', at: new Date(old).toISOString(), ts: old, used: false,
    actor: ownerId, message: 'approve:' + cmd, proof: sign('approve:' + cmd),
  }], null, 1), 'utf8');
  check('просроченное подтверждение не принимается', acl(cmd).code === 7, 'код');
}

// 9. подделка записи в approvals.json без ключа владельца — отказ
{
  const cmd = 'rm -rf ' + path.join(DATA, '_forged');
  const at = new Date().toISOString();
  fs.writeFileSync(APPROVALS, JSON.stringify([{
    cmd, comment: 'подделал сам', at, ts: Date.now(), used: false,
    actor: ownerId, message: 'approve:' + cmd, proof: Buffer.from('подделка').toString('base64'),
  }], null, 1), 'utf8');
  const a = acl(cmd);
  check('подделанное подтверждение не принимается', a.code === 7 && /не сходится|недействительно/.test(a.out), a.out.split('\n')[0]);
}

// 10. аналог опасной команды ловится тем же списком (находка аудита: unlink, shred, find -delete)
{
  const probes = ['unlink ' + path.join(DATA, 'x'), 'shred -u ' + path.join(DATA, 'x'),
    'find ' + DATA + ' -name x -delete', 'python3 -c shutil.rmtree("x")',
    'node -e fs.rmSync("x")', 'git -C . push', 'curl -X DELETE http://example.invalid/x'];
  const missed = probes.filter((p) => execDry(p).code !== 7);
  check('опасные аналоги требуют подтверждения', missed.length === 0, missed.length ? 'прошли: ' + missed.join(' | ') : 'все 7 пойманы');
}

// 11. через exec.js подтверждение реально гасится и помечается на диске
{
  try { fs.unlinkSync(APPROVALS); } catch (e) {}
  const cmd = 'rm -rf ' + path.join(DATA, '_exec_once');
  approve(cmd, 'разрешаю один раз');
  const before = JSON.parse(fs.readFileSync(APPROVALS, 'utf8'));
  const first = execDry(cmd);
  const after = JSON.parse(fs.readFileSync(APPROVALS, 'utf8'));
  const usedMarked = after.some((a) => a.used === true);
  check('exec.js выполняет подтверждённое и помечает used', first.code === 0 && usedMarked,
    'код ' + first.code + ', used на диске: ' + usedMarked + ', было записей ' + before.length);
}

// 12. второе выполнение той же команды через exec.js — снова код 7
{
  const cmd = 'rm -rf ' + path.join(DATA, '_exec_twice');
  approve(cmd);
  const first = execDry(cmd);
  const second = execDry(cmd);
  check('exec.js не переиспользует подтверждение', first.code === 0 && second.code === 7, 'первый ' + first.code + ', второй ' + second.code);
}

// 13. exec.js: подтверждение по вхождению не срабатывает
{
  const approved = 'rm -rf ' + path.join(DATA, '_exec_substring');
  approve(approved);
  const wider = execDry(approved + ' ' + path.join(DATA, 'важное'));
  check('exec.js не принимает подстроку вместо команды', wider.code === 7, 'код ' + wider.code);
}

// 14. подписанное «да» нельзя повторить правкой used/ts в файле (аудит 0.79.0)
{
  const cmd = 'rm -rf ' + path.join(DATA, '_approve_replay');
  approve(cmd);
  const first = acl(cmd);
  const raw = JSON.parse(fs.readFileSync(APPROVALS, 'utf8'));
  for (const r of raw) if (r.cmd === cmd) { r.used = false; r.ts = Date.now(); }
  fs.writeFileSync(APPROVALS, JSON.stringify(raw, null, 1), 'utf8');
  const second = acl(cmd);
  check('повтор подтверждения правкой used/ts не проходит', first.code === 0 && second.code === 7,
    'первый ' + first.code + ', второй ' + second.code);
}

// 15. маска «*» не покрывает «..» и вложенный путь (аудит 0.79.0)
{
  // после намеренной порчи файла в тесте 14 новый файл должен создаваться с чистого листа
  try { fs.unlinkSync(APPROVALS); } catch (e) {}
  try { fs.unlinkSync(APPROVALS + '.sig'); } catch (e) {}
  const base = path.join(DATA, '_mask_trav');
  approve('rm -rf ' + base + '*');
  const evil = acl('rm -rf ' + base + '/../важное');
  check('маска * не покрывает .. и вложенный путь', evil.code === 7, 'код ' + evil.code);
  const direct = acl('rm -rf ' + base + '_1');
  check('маска * по-прежнему разрешает прямой вариант', direct.code === 0, 'код ' + direct.code);
}

// уборка: удаляем только свой временный каталог
fs.rmSync(DATA, { recursive: true, force: true });

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('подтверждения: подписаны владельцем, точные, одноразовые, с явной маской');
