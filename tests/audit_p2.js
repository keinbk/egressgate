// Регрессия P2 из полного аудита 0.79.0: работник, привязанный к удостоверению
// (подписанные регистрация и heartbeat, отзыв исключает из dispatch), и
// fail-closed манифест шлюза обмена.
//
//   node tests/audit_p2.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function run(args, env) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 120000,
      env: { ...process.env, ...(env || {}) },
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
function tool(name) { return path.join(ROOT, 'tools', name); }
function envFor(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
}

{
  const dir = tmp('audit-p2-worker-');
  const env = envFor(dir);
  run([tool('keys.js'), 'init'], env);
  run([tool('identity.js'), 'issue', 'Узел A', '--id', 'node-a', '--rights', 'files', '--days', '3'], env);
  const key = crypto.createPrivateKey(fs.readFileSync(path.join(dir, 'identities', 'node-a.key'), 'utf8'));
  const sign = (m) => crypto.sign(null, Buffer.from(m, 'utf8'), key).toString('base64');

  const at = new Date().toISOString();
  const add = run([tool('dispatch.js'), 'worker', 'add', '--id', 'node-a', '--profile', 'buyer',
    '--capabilities', 'price_lookup', '--identity', 'node-a', '--at', at,
    '--proof', sign('worker:node-a:buyer:price_lookup:' + at)], env);
  check('работник привязывается к удостоверению с подписью', add.code === 0 && /удостоверение node-a/.test(add.out), add.out);

  const badAt = new Date().toISOString();
  const badAdd = run([tool('dispatch.js'), 'worker', 'add', '--id', 'node-b', '--profile', 'buyer',
    '--capabilities', 'price_lookup', '--identity', 'node-a', '--at', badAt, '--proof', 'неверно'], env);
  check('регистрация с неверной подписью отклоняется', badAdd.code !== 0, badAdd.out);

  // без подписанного паспорта привязанный работник не выбирается
  run([tool('task_lease.js'), 'add', '--task-id', 'T0', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
  const d0 = run([tool('dispatch.js'), 'dispatch', 'T0'], env);
  check('привязанный работник без паспорта не выбирается', d0.code !== 0 && /паспорт/i.test(d0.out), d0.out);
  const passFile = path.join(dir, 'node-a-passport.json');
  const made = run([tool('passport.js'), 'make', '--node', 'node-a', '--out', passFile], env);
  const published = run([tool('passport.js'), 'publish', passFile], env);
  check('паспорт узла собирается и публикуется', made.code === 0 && published.code === 0, published.out.split('\n')[0]);

  const hbNo = run([tool('dispatch.js'), 'worker', 'heartbeat', '--id', 'node-a'], env);
  check('heartbeat привязанного работника без подписи отклоняется', hbNo.code !== 0, hbNo.out);
  const hbAt = new Date().toISOString();
  const hb = run([tool('dispatch.js'), 'worker', 'heartbeat', '--id', 'node-a', '--at', hbAt,
    '--proof', sign('heartbeat:node-a:' + hbAt)], env);
  check('подписанный heartbeat принимается', hb.code === 0, hb.out);

  run([tool('task_lease.js'), 'add', '--task-id', 'T1', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
  const d1 = run([tool('dispatch.js'), 'dispatch', 'T1'], env);
  check('привязанный работник получает задачу', d1.code === 0 && /node-a/.test(d1.out), d1.out);

  run([tool('task_lease.js'), 'add', '--task-id', 'T2', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
  run([tool('identity.js'), 'revoke', 'node-a'], env);
  const d2 = run([tool('dispatch.js'), 'dispatch', 'T2'], env);
  check('отозванное удостоверение исключает работника из dispatch', d2.code !== 0 && /нет подходящего работника/.test(d2.out), d2.out);
}

{
  const dir = tmp('audit-p2-share-');
  const env = envFor(dir);
  run([tool('share.js'), 'init'], env);
  const f = path.join(dir, 'акт.pdf');
  fs.writeFileSync(f, 'акт', 'utf8');
  run([tool('share.js'), 'put', '--to', 'est', '--file', f, '--from', 'owner'], env);
  const manifest = path.join(dir, 'share', 'manifest.jsonl');
  const bad = '{ это не json';
  fs.writeFileSync(manifest, bad, 'utf8');
  const st = run([tool('share.js'), 'status'], env);
  const put = run([tool('share.js'), 'put', '--to', 'est', '--file', f, '--from', 'owner'], env);
  check('повреждённый манифест шары не читается как пустой', st.code !== 0 && /повреждён/i.test(st.out), st.out.split('\n')[0].slice(0, 80));
  check('повреждённый манифест шары не дописывается', put.code !== 0 && fs.readFileSync(manifest, 'utf8') === bad, 'файл на месте');
}

console.log('');
console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('аудит P2: привязка работника к удостоверению и целостность манифеста держатся');
