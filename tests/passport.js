// Паспорт узла и адрес /noda: свой формат, своя подпись, безопасный разбор путей.
//
//   node tests/passport.js
//
// Проверяем:
//   1. паспорт собирается из записи работника и подписывается ключом узла;
//   2. подмена «умеет» ломает подпись; чужой ключ не подходит;
//   3. publish кладёт только проверенный паспорт и только в свой каталог;
//   4. сервер отдаёт паспорт и список, но не пускает ../ и несуществующие имена;
//   5. узел без удостоверения подписывает паспорт ключом системы — и это видно.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-noda-'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function env() { return { ...process.env, EGRESSGATE_DATA: HUB }; }
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'passport.js')].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: env() });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
async function waitHealth(port, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch('http://127.0.0.1:' + port + '/health')).ok) return true; } catch (e) { /* ждём */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

(async () => {
  fs.mkdirSync(path.join(HUB, 'identities'), { recursive: true });

  // узел с удостоверением и записью работника
  const issued = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'identity.js'), 'issue', 'Узел цен', '--rights', 'files', '--days', '3'], { cwd: ROOT, encoding: 'utf8', env: env() });
  const identId = (issued.match(/id:\s+(\w+)/) || [])[1];
  fs.copyFileSync(path.join(HUB, 'identities', identId + '.key'), path.join(HUB, 'identities', 'prices-1.key'));
  const ident = read(path.join(HUB, 'identities', identId + '.json'));
  fs.writeFileSync(path.join(HUB, 'identities', 'prices-1.json'), JSON.stringify({ ...ident, id: 'prices-1' }, null, 1), 'utf8');

  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'dispatch.js'), 'worker', 'add', '--id', 'prices-1', '--profile', 'buyer', '--capabilities', 'price_lookup,stock_lookup'], { cwd: ROOT, encoding: 'utf8', env: env() });

  const file = path.join(HUB, 'passport.json');
  const made = run(['make', '--node', 'prices-1', '--hub', 'http://127.0.0.1:8097', '--out', file]);
  const pass = fs.existsSync(file) ? read(file) : {};
  check('паспорт собран из записи работника', made.code === 0 && pass.schema === 'egress.passport/1' && pass.profile === 'buyer', pass.schema || made.out);
  check('«умеет» взято из capabilities', JSON.stringify(pass.can) === JSON.stringify(['price_lookup', 'stock_lookup']), (pass.can || []).join(','));
  check('подписан ключом узла', pass.signed_by === 'узел' && Boolean(pass.key) && pass.key.length === 16, pass.signed_by || '—');

  const ok = run(['verify', file]);
  check('подпись паспорта сходится', ok.code === 0, ok.out.split('\n')[0]);

  // подмена возможностей
  const forged = path.join(HUB, 'forged.json');
  fs.writeFileSync(forged, JSON.stringify({ ...pass, can: ['price_lookup', 'sign:estimates'] }, null, 1), 'utf8');
  const bad = run(['verify', forged]);
  check('подмена «умеет» ломает подпись', bad.code === 5 && /подпись/.test(bad.out), bad.out.split('\n')[0]);

  // чужой ключ: подпись другим узлом не годится для этого паспорта
  const other = crypto.generateKeyPairSync('ed25519');
  const body = { ...pass };
  delete body.signature;
  delete body.signed_by;
  const canon = require(path.join(ROOT, 'tools', 'lib', 'canon'));
  const alien = path.join(HUB, 'alien.json');
  fs.writeFileSync(alien, JSON.stringify({ ...body, signature: crypto.sign(null, canon.bytes(body), other.privateKey).toString('base64'), signed_by: 'узел' }, null, 1), 'utf8');
  const alienCheck = run(['verify', alien]);
  check('чужая подпись не принимается', alienCheck.code === 5 && /не сходится/.test(alienCheck.out), alienCheck.out.split('\n')[0]);

  // publish: только проверенный и только в свой каталог
  const pub = run(['publish', file]);
  check('publish кладёт проверенный паспорт', pub.code === 0 && fs.existsSync(path.join(HUB, 'passports', 'prices-1.json')), pub.out.split('\n')[0]);
  const pubBad = run(['publish', forged]);
  check('подделку publish не берёт', pubBad.code === 5 && /не публикую/.test(pubBad.out), pubBad.out.split('\n')[0]);

  // узел без удостоверения — подпись системы, и это видно в паспорте
  const plain = path.join(HUB, 'plain.json');
  const made2 = run(['make', '--node', 'plain-1', '--can', 'echo', '--out', plain]);
  const pass2 = fs.existsSync(plain) ? read(plain) : {};
  check('узел без удостоверения подписан системой', made2.code === 0 && pass2.signed_by === 'система', pass2.signed_by || made2.out);
  check('паспорт без возможностей не собирается', run(['make', '--node', 'empty-1', '--out', path.join(HUB, 'e.json')]).code !== 0, 'нужен --can');

  // сервер /noda
  const port = 19500 + (process.pid % 400);
  const srv = spawn(process.execPath, [path.join(ROOT, 'tools', 'passport_server.js'), '--port', String(port)], { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: env() });
  const alive = await waitHealth(port);
  check('адрес /noda поднимается', alive, 'порт ' + port);
  if (alive) {
    const single = await fetch('http://127.0.0.1:' + port + '/noda/prices-1.json');
    const one = await single.json();
    check('паспорт отдаётся по адресу', single.status === 200 && one.node === 'prices-1', 'код ' + single.status);
    const index = await (await fetch('http://127.0.0.1:' + port + '/noda')).json();
    check('список паспортов отдаётся', index.ok === true && index.count >= 1 && index.nodes.some((n) => n.node === 'prices-1'), 'паспортов ' + index.count);
    const trav = await fetch('http://127.0.0.1:' + port + '/noda/..%2Fconntrack.json');
    check('обход пути не проходит', trav.status === 400 || trav.status === 404, 'код ' + trav.status);
    const gone = await fetch('http://127.0.0.1:' + port + '/noda/nobody.json');
    check('несуществующий узел — 404', gone.status === 404, 'код ' + gone.status);
    srv.kill();
  }

  try { fs.rmSync(HUB, { recursive: true, force: true }); } catch (e) { /* занят */ }
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('паспорт: свой формат, подпись узла, адрес /noda без обхода путей');
})();
