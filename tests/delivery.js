// Доставка: шлюз передаёт адаптеру проверенную копию, а не исходник.
//
//   node tests/delivery.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-'));
const DATA = path.join(TMP, 'data');
const CERTS = path.join(TMP, 'certs');
const ENV = { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', args[0])].concat(args.slice(1)), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: ENV,
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'delsmeta', pattern: 'смет', stream: 'tcp', checks: ['command:node -e process.exit(0)'] }],
}, null, 1), 'utf8');
const doc = path.join(TMP, 'release.xlsx');
fs.writeFileSync(doc, 'смета, итого 25 309,20', 'utf8');
const hash = sha(doc);

const signerOut = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'identity.js'), 'issue', 'Тест Сметчик', '--rights', 'sign:estimates', '--days', '1'], {
  cwd: ROOT, encoding: 'utf8', env: ENV,
});
const signer = (signerOut.match(/id:\s+(p[0-9a-f]+)/) || [])[1];

const open = run(['firewall.js', 'open', 'смета для клиента']);
const flowId = (open.out.match(/соединение (\w+) открыто/) || [])[1];
const ctx = run(['context.js', 'assemble', 'смета для клиента']);
const ctxId = (ctx.out.match(/ctx-[\w-]+/) || [])[0];
const cert = run(['firewall.js', 'certify', flowId, doc, '--context', ctxId]);
const sign = run(['sign.js', 'sign', doc, '--as', signer]);
const send = run(['firewall.js', 'send', flowId]);
const outbox = path.join(DATA, 'outbox', flowId);
const copy = path.join(outbox, 'release.xlsx');
const meta = (() => { try { return JSON.parse(fs.readFileSync(path.join(outbox, 'delivery.json'), 'utf8')); } catch (e) { return null; } })();

check('поток открыт и сертифицирован', Boolean(flowId) && cert.code === 0 && /пройдено/.test(cert.out), cert.out.split('\n')[0]);
check('send отдал проверенную копию', send.code === 0 && fs.existsSync(copy) && sha(copy) === hash, 'копия ' + copy);
check('адаптер получил получателя и хеш', meta && meta.flow === flowId && meta.hash === hash && typeof meta.recipient === 'string', meta ? JSON.stringify(meta).slice(0, 140) : 'нет delivery.json');

// Внешний адаптер share получает проверенную копию в ящик общей шары.
{
  const shareDoc = path.join(TMP, 'share-release.xlsx');
  fs.writeFileSync(shareDoc, 'смета, итого 30 000,00', 'utf8');
  const shareHash = sha(shareDoc);
  const open2 = run(['firewall.js', 'open', 'смета для клиента']);
  const flow2 = (open2.out.match(/соединение (\w+) открыто/) || [])[1];
  const ctx2 = run(['context.js', 'assemble', 'смета для клиента']);
  const cert2 = run(['firewall.js', 'certify', flow2, shareDoc, '--context', (ctx2.out.match(/ctx-[\w-]+/) || [])[0]]);
  const sign2 = run(['sign.js', 'sign', shareDoc, '--as', signer]);
  const send2 = run(['firewall.js', 'send', flow2, '--adapter', 'tools/adapters/share.js']);
  const shared = path.join(DATA, 'share', 'inbox', 'owner', 'share-release.xlsx');
  check('share-адаптер кладёт проверенную копию в ящик',
    send2.code === 0 && cert2.code === 0 && sign2.code === 0 && fs.existsSync(shared) && sha(shared) === shareHash,
    'send ' + send2.code + ', файл ' + fs.existsSync(shared));
}

// После отправки исходник меняем — копия в outbox остаётся той, что была проверена.
fs.writeFileSync(doc, 'исходник изменили после отправки\n', 'utf8');
check('копия не зависит от последующей правки исходника', fs.existsSync(copy) && sha(copy) === hash, 'sha ' + (fs.existsSync(copy) ? sha(copy).slice(0, 12) : '—'));

const second = run(['firewall.js', 'send', flowId]);
check('повторный send не проходит', second.code === 5, 'код ' + second.code);

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('шлюз передаёт адаптеру проверенную копию и получателя');
