// Smoke test for EgressGate: certificates, approvals, guard, bus, limits.
//
//   node tests/smoke.js
//
// Каждая проверка печатает ✓ или ✗. Код выхода 0 — всё прошло.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];

// Чистый старт — во временном каталоге. Раньше smoke стирал настоящие data/ и certs/,
// и прогон тестов уничтожал журнал снимков и выданные сертификаты на этой машине.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-smoke-'));
const CERTS = path.join(TMP, 'certs');
process.env.EGRESSGATE_DATA = TMP;
process.env.EGRESSGATE_CERTS = CERTS;
fs.mkdirSync(CERTS, { recursive: true });

// Маршрут с настоящей проверкой: сертификат без проверок больше не выдаётся,
// поэтому smoke проверяет выпуск на маршруте, где проверка есть и проходит.
fs.writeFileSync(path.join(TMP, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'smoke', pattern: 'smoke', stream: 'tcp', checks: ['command:node -e process.exit(0)'] }],
}, null, 1), 'utf8');


function run(args, input) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000, input, env: process.env });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

function check(name, ok, detail) {
  results.push(ok);
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function clean(file) {
  try { fs.unlinkSync(file); } catch (e) {}
}

// 1. классификация
const c1 = run([path.join('tools', 'firewall.js'), 'classify', 'calculate the estimate and send it']);
check('TCP for money/actions', /TCP/.test(c1.out), c1.out.split('\n')[0]);

const c2 = run([path.join('tools', 'firewall.js'), 'classify', 'explain how a valve works, just curious']);
check('UDP for explanation', /UDP/.test(c2.out), c2.out.split('\n')[0]);

const c3 = run([path.join('tools', 'firewall.js'), 'classify', 'ok']);
check('ICMP for service reply', /ICMP/.test(c3.out), c3.out.split('\n')[0]);

// 2. без сертификата не отдаём
const open = run([path.join('tools', 'firewall.js'), 'open', 'smoke test: calculate and send result']);
const fid = (open.out.match(/(f\d+) opened|(f\d+)/) || [])[1] || (open.out.match(/f\d+/) || [])[0];
check('connection opened', Boolean(fid), (open.out.split('\n')[0] || '').slice(0, 50));

if (fid) {
  const s1 = run([path.join('tools', 'firewall.js'), 'send', fid]);
  check('send without certificate refused', s1.code === 4, 'code ' + s1.code);

  run([path.join('tools', 'firewall.js'), 'ask', fid, 'which client?']);
  const s2 = run([path.join('tools', 'firewall.js'), 'certify', fid, 'missing.xlsx']);
  check('certify blocked while question open', s2.code === 2, 'code ' + s2.code);

  run([path.join('tools', 'firewall.js'), 'answer', fid, 'client A']);
  const target = path.join(TMP, '_smoke_target.txt');
  fs.writeFileSync(target, 'version 1', 'utf8');
  const s3 = run([path.join('tools', 'firewall.js'), 'certify', fid, target]);
  check('certificate issued', s3.code === 0 || /issued|certificate/.test(s3.out), 'code ' + s3.code);

  fs.writeFileSync(target, 'version 2 — tampered', 'utf8');
  const s4 = run([path.join('tools', 'firewall.js'), 'send', fid]);
  check('tampered file refused', s4.code === 5, 'code ' + s4.code);
  clean(target);
}

// 3. подтверждение владельца: подписанное, иначе агент выдаёт согласие сам
const danger = 'rm -rf ' + path.join(TMP, '_smoke_dir');
const a1 = run([path.join('tools', 'firewall.js'), 'acl', danger]);
check('dangerous action needs approval', a1.code === 7, 'code ' + a1.code);

run([path.join('tools', 'keys.js'), 'init']);
run([path.join('tools', 'roles.js'), 'add', 'approver', '--rights', 'danger:approve']);
const issuer = run([path.join('tools', 'identity.js'), 'issue', 'Smoke owner', '--role', 'approver', '--days', '3']);
const ownerId = (issuer.out.match(/id:\s+(\w+)/) || [])[1];
const ownerKey = crypto.createPrivateKey(fs.readFileSync(path.join(TMP, 'identities', ownerId + '.key'), 'utf8'));
const approveTs = Date.now();
const proof = crypto.sign(null, Buffer.from('approve:' + danger + ':' + approveTs, 'utf8'), ownerKey).toString('base64');
const unsigned = run([path.join('tools', 'firewall.js'), 'approve', danger, '--comment', 'агент сам разрешил']);
check('unsigned approval refused', unsigned.code === 6, 'code ' + unsigned.code);

run([path.join('tools', 'firewall.js'), 'approve', danger, '--as', ownerId, '--proof', proof, '--ts', String(approveTs), '--comment', 'smoke test']);
const a2 = run([path.join('tools', 'firewall.js'), 'acl', danger]);
check('after approval allowed', a2.code === 0, (a2.out.split('\n')[0] || '').slice(0, 40));

// 3б. неопознанная задача: сертификат без проверок не выдаётся (fail-closed)
{
  const openUnknown = run([path.join('tools', 'firewall.js'), 'open', 'qwerty zxcv']);
  const unknownFlow = (openUnknown.out.match(/соединение (f\d+)/) || [])[1];
  const anyFile = path.join(TMP, '_unknown.txt');
  fs.writeFileSync(anyFile, 'что угодно', 'utf8');
  const c = run([path.join('tools', 'firewall.js'), 'certify', unknownFlow, anyFile]);
  const certFile = path.join(CERTS, unknownFlow + '.json');
  const cert = fs.existsSync(certFile) ? JSON.parse(fs.readFileSync(certFile, 'utf8')) : {};
  check('certificate without checks refused', c.code === 3 && cert.verdict === 'без проверок', 'code ' + c.code + ', verdict ' + cert.verdict);
  const sendUnknown = run([path.join('tools', 'firewall.js'), 'send', unknownFlow]);
  check('certificate without checks cannot be sent', sendUnknown.code === 4, 'code ' + sendUnknown.code);
}

// 4. lock on deletion
// Замок: мусор в tmp — свободно, данные владельца — только с подписанным подтверждением.
// Раньше здесь стояла проверка «=== false || true», то есть она проходила всегда;
// замок при этом искал подстроку и не проверял подпись (аудит 13.12, #140).
const guard = require(path.join(ROOT, 'tools', 'lib', 'guard.js'));
check('tmp deletion is free', guard.canDeletePath(path.join(ROOT, 'tmp', '_tmp_x')) === true, 'tmp path');
check('data deletion is locked', guard.canDeletePath(path.join(ROOT, 'README.md')) === false, 'README');
check('без подписи владельца замок закрыт', guard.hasApproval('удаление данных: ' + path.join(ROOT, 'README.md')) === null, 'нет подтверждения');

// 5. exec
const e1 = run([path.join('tools', 'exec.js'), 'rm -rf ' + path.join(TMP, '_smoke_exec')]);
check('exec refuses deletion without approval', e1.code === 7, 'code ' + e1.code);
const e2 = run([path.join('tools', 'exec.js'), 'format d:']);
check('exec hard deny list', e2.code === 8, 'code ' + e2.code);

// 6. шина
const subsFile = path.join(TMP, '_smoke_subs.json');
run([path.join('tools', 'bus.js'), 'subscribe', 'smoke.topic', 'sink', 'node tools/bus_echo.js sink']);
const payload = path.join(TMP, '_smoke_payload.json');
fs.writeFileSync(payload, JSON.stringify({ n: 1 }), 'utf8');
const b1 = run([path.join('tools', 'bus.js'), 'publish', 'smoke.topic', '--file', payload]);
check('bus publish', /published|опубликовано/.test(b1.out), (b1.out.split('\n')[0] || '').slice(0, 40));
const b2 = run([path.join('tools', 'bus.js'), 'publish', 'smoke.topic', '--file', payload]);
check('bus deduplicates', /already|дедупликация|уже/.test(b2.out), (b2.out.split('\n')[0] || '').slice(0, 40));

// 7. лимит
run([path.join('tools', 'rate.js'), 'take', 'smoke', '--limit', '2', '--per', '60']);
run([path.join('tools', 'rate.js'), 'take', 'smoke', '--limit', '2', '--per', '60']);
const r3 = run([path.join('tools', 'rate.js'), 'take', 'smoke', '--limit', '2', '--per', '60']);
check('rate limit blocks third call', r3.code === 1, 'code ' + r3.code);

clean(payload);
clean(subsFile);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

const okAll = results.every(Boolean);
console.log('\npassed: ' + results.filter(Boolean).length + ' / ' + results.length);
if (!okAll) process.exit(1);
console.log('EgressGate looks healthy');
