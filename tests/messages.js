// Проверка канала сообщений центр → сотрудник: подписанный inbox.
//   node tests/messages.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-messages-'));
const DIR = path.join(DATA, 'identities');
fs.mkdirSync(DIR, { recursive: true });
process.env.EGRESSGATE_DATA = DATA;
const signing = require(path.join(ROOT, 'tools', 'lib', 'signing'));
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    return { code: 0, out: String(execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, EGRESSGATE_DATA: DATA },
    }) || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
async function waitHealth(url) {
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(url + '/api/health')).ok) return true; } catch (e) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}
(async () => {
  run([path.join('tools', 'keys.js'), 'init']);
  run([path.join('tools', 'roles.js'), 'add', 'tester', '--rights', 'message']);
  const issue = run([path.join('tools', 'identity.js'), 'issue', 'Тест', '--role', 'tester', '--days', '1']);
  const id = (issue.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  check('удостоверение выдано', Boolean(id), id);
  const port = 19000 + (process.pid % 1000);
  const url = 'http://127.0.0.1:' + port;
  const srv = spawn(process.execPath, [path.join(ROOT, 'tools', 'control_server.js'), '--port', String(port)], {
    cwd: ROOT, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, EGRESSGATE_DATA: DATA },
  });
  if (!(await waitHealth(url))) { srv.kill(); process.exit(1); }
  try {
    const sent = run([path.join('tools', 'message.js'), 'send', id, 'Проверка входящих']);
    check('сообщение записано', sent.code === 0, sent.out);
    const at = new Date().toISOString();
    const key = crypto.createPrivateKey(fs.readFileSync(path.join(DIR, id + '.key'), 'utf8'));
    const proof = crypto.sign(null, Buffer.from('inbox:' + id + ':' + at, 'utf8'), key).toString('base64');
    const q = new URLSearchParams({ id, at, proof });
    const r = await fetch(url + '/api/inbox?' + q.toString());
    const body = await r.json();
    check('inbox отдаёт пакет', r.status === 200 && body.ok === true, String(r.status));
    const pub = fs.readFileSync(path.join(DATA, 'keys', 'public.pem'), 'utf8');
    check('подпись пакета сходится', Boolean(body.bundle) && signing.verifyWithPem(pub, body.bundle, body.bundle.signature));
    check('сообщение в пакете', Boolean(body.bundle) && (body.bundle.messages || []).some((m) => m.text === 'Проверка входящих'));
    const replay = await fetch(url + '/api/inbox?' + q.toString());
    check('повтор подписанного запроса отклонён', replay.status === 409, String(replay.status));
  } finally {
    srv.kill();
  }
  const bad = results.filter((x) => !x).length;
  console.log(bad ? 'провалено: ' + bad : 'все проверки пройдены');
  process.exit(bad ? 1 : 0);
})();
