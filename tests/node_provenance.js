// Происхождение артефакта: в подписанный сертификат попадает производитель —
// узел, его аренда (задача + поколение) и хеш входа. Ключ узла доказывает
// личность, но не правильность: проверки остаются отдельным доказательством.
//
// Проверяем и обратную сторону: фальшивое происхождение не выдаётся.
// Запуск: node tests/node_provenance.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-'));
const certs = path.join(dir, 'certs');
fs.mkdirSync(certs, { recursive: true });
// каталоги задаются до загрузки signing: он читает DATA при импорте
process.env.EGRESSGATE_DATA = dir;
process.env.EGRESSGATE_CERTS = certs;
const signing = require(path.join(ROOT, 'tools', 'lib', 'signing'));

const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function firstLine(s) { return String(s || '').split('\n')[0].slice(0, 90); }
function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env } });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

(async () => {
  // маршрут с настоящей проверкой: сертификат без проверок больше не выдаётся,
  // поэтому проверяем происхождение на маршруте, где проверка есть и проходит
  fs.writeFileSync(path.join(dir, 'routes.json'), JSON.stringify({
    version: 1,
    routes: [{ id: 'prov', pattern: 'происхождени', stream: 'udp', checks: ['command:node -e process.exit(0)'] }],
  }, null, 1), 'utf8');

  const input = path.join(dir, 'акт 1.txt');
  fs.writeFileSync(input, 'акт 1: кабель 10 м', 'utf8');
  const outFile = path.join(dir, 'result.json');
  fs.writeFileSync(outFile, JSON.stringify({ ok: true, acts: 1 }), 'utf8');

  run('dispatch.js', ['worker', 'add', '--id', 'gen-1', '--profile', 'buyer', '--capabilities', 'generate']);
  run('task_lease.js', ['add', '--task-id', 'T1', '--profile', 'buyer', '--capabilities', 'generate', '--idem', 'p1']);
  const claim = run('task_lease.js', ['claim', 'T1', '--owner', 'gen-1']);
  check('узел взял задачу в аренду (поколение 1)', claim.code === 0 && /поколение 1/.test(claim.out), firstLine(claim.out));

  // поток на маршруте с настоящей проверкой: проверяем происхождение, а не смету
  const open = () => (run('firewall.js', ['open', 'проверка происхождения файла']).out.match(/соединение (f\d+)/) || [])[1];
  const f1 = open();

  const unknown = run('firewall.js', ['certify', f1, outFile, '--producer', 'ghost', '--lease', 'T1', '--gen', '1']);
  check('неизвестный производитель отклонён', unknown.code === 3 && /неизвестен/.test(unknown.out), firstLine(unknown.out));

  const staleGen = run('firewall.js', ['certify', f1, outFile, '--producer', 'gen-1', '--lease', 'T1', '--gen', '7']);
  check('чужое поколение аренды отклонено', staleGen.code === 3 && /поколение аренды не совпадает/.test(staleGen.out), firstLine(staleGen.out));

  const noGen = run('firewall.js', ['certify', f1, outFile, '--producer', 'gen-1', '--lease', 'T1']);
  check('аренда без поколения отклонена', noGen.code === 2 && /с --lease нужен --gen/.test(noGen.out), firstLine(noGen.out));

  const noLease = run('firewall.js', ['certify', f1, outFile, '--producer', 'gen-1', '--gen', '1']);
  check('поколение без аренды отклонено', noLease.code === 3 && /без --lease/.test(noLease.out), firstLine(noLease.out));

  const missing = run('firewall.js', ['certify', f1, outFile, '--producer', 'gen-1', '--lease', 'T1', '--gen', '1', '--input', path.join(dir, 'нет-такого.pdf')]);
  check('нечитаемый вход отклонён', missing.code === 3 && /входной файл не читается/.test(missing.out), firstLine(missing.out));

  run('task_lease.js', ['add', '--task-id', 'T2', '--profile', 'buyer', '--capabilities', 'generate', '--idem', 'p2']);
  run('task_lease.js', ['claim', 'T2', '--owner', 'other-1']);
  const foreign = run('firewall.js', ['certify', f1, outFile, '--producer', 'gen-1', '--lease', 'T2', '--gen', '1']);
  check('чужая аренда не приписывается производителю', foreign.code === 3 && /а не у «gen-1»/.test(foreign.out), firstLine(foreign.out));

  run('task_lease.js', ['add', '--task-id', 'T3', '--profile', 'buyer', '--capabilities', 'generate', '--idem', 'p3']);
  run('task_lease.js', ['claim', 'T3', '--owner', 'gen-1', '--lease-ms', '120']);
  await new Promise((r) => setTimeout(r, 220));
  const expired = run('firewall.js', ['certify', f1, outFile, '--producer', 'gen-1', '--lease', 'T3', '--gen', '1']);
  check('просроченная аренда не подтверждает происхождение', expired.code === 3 && /истекла/.test(expired.out), firstLine(expired.out));

  check('отказы не оставили сертификата', !fs.existsSync(path.join(certs, f1 + '.json')), 'certs/' + f1 + '.json');

  // успех: узел, аренда и вход входят в подписанный сертификат
  const f2 = open();
  const ok = run('firewall.js', ['certify', f2, outFile, '--producer', 'gen-1', '--lease', 'T1', '--gen', '1', '--input', input]);
  check('сертификат с производителем выдан', ok.code === 0 && /производитель: gen-1/.test(ok.out), firstLine(ok.out));
  const cert = JSON.parse(fs.readFileSync(path.join(certs, f2 + '.json'), 'utf8'));
  const p = cert.producer || {};
  check('в сертификате узел, вид и профиль', p.node === 'gen-1' && p.kind === 'worker' && p.profile === 'buyer', JSON.stringify(p).slice(0, 80));
  check('в сертификате аренда и поколение', Boolean(p.lease) && p.lease.task_id === 'T1' && p.lease.gen === 1 && p.lease.owner === 'gen-1', JSON.stringify(p.lease || null));
  check('в сертификате хеш входа', Boolean(p.input) && p.input.sha256 === sha(input), String((p.input || {}).sha256 || '').slice(0, 12));
  const copy = { ...cert };
  const sig = copy.signature;
  delete copy.signature;
  check('подпись сертификата сходится вместе с производителем', signing.verify(copy, sig), 'ed25519');

  // узел может быть и удостоверением: не всякий производитель — работник цеха
  const issued = run('identity.js', ['issue', 'Генератор XLSX', '--rights', 'files', '--days', '7']);
  const identId = (issued.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const f3 = open();
  const byIdent = run('firewall.js', ['certify', f3, outFile, '--producer', String(identId)]);
  const cert3 = byIdent.code === 0 ? JSON.parse(fs.readFileSync(path.join(certs, f3 + '.json'), 'utf8')) : {};
  check('узел по удостоверению назван производителем', byIdent.code === 0 && (cert3.producer || {}).kind === 'identity' && (cert3.producer || {}).identity === identId, firstLine(byIdent.out));

  // совместимость: без --producer сертификат выдаётся как раньше
  const f4 = open();
  const plain = run('firewall.js', ['certify', f4, outFile]);
  const cert4 = plain.code === 0 ? JSON.parse(fs.readFileSync(path.join(certs, f4 + '.json'), 'utf8')) : {};
  check('без производителя сертификат прежний', plain.code === 0 && cert4.producer === undefined && Boolean(cert4.hash), firstLine(plain.out));

  fs.rmSync(dir, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('происхождение: узел и аренда в сертификате, фальшивое происхождение отклонено');
})();
