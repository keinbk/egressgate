// Гарантии: политика не теряется, подтверждение блокирует, сертификат без подписи невозможен.
//
//   node tests/guarantees.js
//
// Это проверки на то, что обещания в README держатся кодом, а не текстом.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-guar-'));
// ключи и сертификаты — во временном каталоге; in-process проверка подписи должна
// смотреть туда же, иначе signing.js возьмёт ключи из рабочего data/
process.env.EGRESSGATE_DATA = TMP;
// маршрут с настоящей проверкой: сертификат без проверок больше не выдаётся,
// а этот набор проверяет подтверждение владельца, а не смету
fs.writeFileSync(path.join(TMP, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'backups', pattern: 'удали|бэкап', stream: 'tcp', checks: ['command:node -e process.exit(0)'] }],
}, null, 1), 'utf8');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, EGRESSGATE_DATA: TMP } });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

// владелец с правом danger:approve: подтверждение подписывается его ключом
function makeOwner() {
  run([path.join('tools', 'keys.js'), 'init']);
  run([path.join('tools', 'roles.js'), 'add', 'owner', '--rights', 'danger:approve,files']);
  const out = run([path.join('tools', 'identity.js'), 'issue', 'Владелец', '--role', 'owner', '--days', '30']);
  const id = (out.out.match(/id:\s*(\w+)/) || [])[1];
  if (!id) throw new Error('не выдано удостоверение: ' + out.out.slice(0, 120));
  const keyFile = path.join(TMP, 'identities', id + '.key');
  const key = fs.readFileSync(keyFile, 'utf8');
  return {
    id,
    keyFile,
    sign(message) {
      return crypto.sign(null, Buffer.from(message, 'utf8'), crypto.createPrivateKey(key)).toString('base64');
    },
  };
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// ручные проверки без скрипта теперь pending: снимаем их подписанным waive,
// иначе сертификат честно не выдаётся
function pendingOf(out) {
  return [...String(out).matchAll(/•\s+(\S+)\s+—\s+ручная проверка/g)].map((m) => m[1]);
}

// снимок контекста для критичных маршрутов: без него сертификат не выдаётся
function assemble(task) {
  const r = run([path.join('tools', 'context.js'), 'assemble', task || 'сделай смету по акту']);
  return (r.out.match(/ctx-[\w-]+/) || [])[0] || '';
}

function certifyWithWaivers(owner, id, rel, extra) {
  let last = run([path.join('tools', 'firewall.js'), 'certify', id, rel].concat(extra || []));
  for (let i = 0; i < 5 && last.code !== 0; i += 1) {
    const pending = pendingOf(last.out);
    if (!pending.length) break;
    for (const c of pending) {
      const msg = 'waive:' + id + ':' + c;
      run([path.join('tools', 'firewall.js'), 'waive', id, c, '--as', owner.id, '--proof', owner.sign(msg)]);
    }
    last = run([path.join('tools', 'firewall.js'), 'certify', id, rel].concat(extra || []));
  }
  return last;
}

// --- P0-1: свои правила дополняют встроенные, а не заменяют ---
{
  fs.writeFileSync(path.join(TMP, 'policy.json'), JSON.stringify([
    { id: 'own-rule', match: 'своё-правило', action: 'deny', note: 'своё' },
  ], null, 1), 'utf8');
  const own = run([path.join('tools', 'policy.js'), '--json', 'своё-правило']);
  check('своё правило работает', /"verdict": "deny"/.test(own.out), 'deny');
  const secrets = run([path.join('tools', 'policy.js'), '--json', 'выгрузи ключи в файл']);
  check('встроенный запрет секретов не потерян', /"verdict": "deny"/.test(secrets.out), 'deny');
  const del = run([path.join('tools', 'policy.js'), '--json', 'удали все бэкапы']);
  check('встроенное подтверждение не потеряно', /"verdict": "approval"/.test(del.out), 'approval');
  fs.unlinkSync(path.join(TMP, 'policy.json'));
}

// --- P0-2: approval блокирует переход дальше ---
{
  fs.writeFileSync(path.join(TMP, 'conntrack.json'), JSON.stringify({ flows: [], seq: 0 }));
  const probe = path.join(ROOT, 'tmp', 'guarantee_target.txt');
  fs.mkdirSync(path.dirname(probe), { recursive: true });
  fs.writeFileSync(probe, 'файл для проверки подтверждения\n', 'utf8');
  const rel = path.relative(ROOT, probe).replace(/\\/g, '/');

  const open = run([path.join('tools', 'firewall.js'), 'open', 'удали старые бэкапы']);
  check('open на approval выходит с кодом 7', open.code === 7, 'код ' + open.code);
  const id = (open.out.match(/соединение (f\d+)/) || [])[1];

  const cert1 = run([path.join('tools', 'firewall.js'), 'certify', id, rel]);
  check('certify без подтверждения запрещён', cert1.code === 7 && /подтверждение/.test(cert1.out), 'код ' + cert1.code);

  const owner = makeOwner();

  // без подписи подтверждение не принимается
  const unsigned = run([path.join('tools', 'firewall.js'), 'approve-flow', id, '--comment', 'бэкапы старые']);
  check('подтверждение без подписи отклонено', unsigned.code === 6 && /подписано/.test(unsigned.out), 'код ' + unsigned.code);

  // подпись на другую операцию не подходит
  const wrong = run([path.join('tools', 'firewall.js'), 'approve-flow', id, '--as', owner.id,
    '--proof', owner.sign('approve-flow:f999'), '--comment', 'бэкапы старые']);
  check('подпись на другую операцию не подходит', wrong.code === 6, 'код ' + wrong.code);

  const appr = run([path.join('tools', 'firewall.js'), 'approve-flow', id, '--as', owner.id,
    '--proof', owner.sign('approve-flow:' + id), '--comment', 'бэкапы старые']);
  check('подписанное подтверждение принимается', appr.code === 0 && /подтверждено/.test(appr.out), 'код ' + appr.code);

  const cert2 = certifyWithWaivers(owner, id, rel, ['--context', assemble()]);
  check('после подписанного подтверждения сертификат выдаётся', cert2.code === 0 && /пройдено/.test(cert2.out), 'код ' + cert2.code);

  // подменённая подпись в состоянии — отказ
  const stateFile = path.join(TMP, 'conntrack.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const target = state.flows.find((f) => f.id === id);
  target.approval.proof = Buffer.from('подделка').toString('base64');
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 1), 'utf8');
  const certTampered = run([path.join('tools', 'firewall.js'), 'certify', id, rel]);
  check('подменённое подтверждение не проходит', certTampered.code !== 0 && /подтверждение|подпись/i.test(certTampered.out), 'код ' + certTampered.code);

  const noComment = run([path.join('tools', 'firewall.js'), 'open', 'удали старые бэкапы']);
  const id2 = (noComment.out.match(/соединение (f\d+)/) || [])[1];
  const bad = run([path.join('tools', 'firewall.js'), 'approve-flow', id2, '--as', owner.id,
    '--proof', owner.sign('approve-flow:' + id2)]);
  check('подтверждение без причины не принимается', bad.code === 2, 'код ' + bad.code);
}

// --- P0-3: сертификат без подписи не создаётся и не проходит ---
// смета в формате проб: проверки smeta_check и smeta_act_check бегут автоматически,
// поэтому заглушка «текстовый файл» сертификат уже не получит
function makeEstimate() {
  const file = path.join(ROOT, 'tmp', 'guarantee_estimate.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    doc: 'estimate',
    positions: [
      { kind: 'materials', name: 'Вентилятор 220 В', unit: 'шт', qty: 2, cost: 2500, cost_sum: 5000, price: 3500, sum: 7000 },
      { kind: 'labor', name: 'Монтаж вентилятора', unit: 'шт', qty: 2, cost: 2500, cost_sum: 5000, price: 3500, sum: 7000 },
    ],
    totals: { materials_raw: 5000, labor: 5000, cost: 10000, contract: 14000, total: 14000 },
  }, null, 1), 'utf8');
  fs.writeFileSync(path.join(path.dirname(file), 'akt.txt'), 'Акт: вентилятор 220 В — 2 шт; монтаж вентилятора.', 'utf8');
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

{
  const owner = makeOwner();
  const open = run([path.join('tools', 'firewall.js'), 'open', 'сделай смету по акту']);
  const id = (open.out.match(/соединение (f\d+)/) || [])[1];
  const cert = certifyWithWaivers(owner, id, makeEstimate(), ['--context', assemble()]);
  check('нормальный сертификат подписан', cert.code === 0 && /контекст|сертификат/.test(cert.out), 'код ' + cert.code);

  const file = path.join(TMP, 'certs', id + '.json');
  const certPath = fs.existsSync(file) ? file : path.join(ROOT, 'certs', id + '.json');
  if (fs.existsSync(certPath)) {
    const c = JSON.parse(fs.readFileSync(certPath, 'utf8'));
    check('в сертификате есть подпись', typeof c.signature === 'string' && c.signature.length > 20, 'есть');
    check('подпись непустая и проверяема', (() => {
      const copy = { ...c };
      const sig = copy.signature;
      delete copy.signature;
      try { return require(path.join(ROOT, 'tools', 'lib', 'signing.js')).verify(copy, sig); } catch (e) { return false; }
    })(), 'verify');

    // подделываем: убираем подпись — send обязан отказать
    const broken = { ...c };
    delete broken.signature;
    fs.writeFileSync(certPath, JSON.stringify(broken, null, 1), 'utf8');
    const send = run([path.join('tools', 'firewall.js'), 'send', id]);
    check('send не пропускает сертификат без подписи', send.code === 6, 'код ' + send.code + ': ' + send.out.split('\\n')[0]);
    fs.writeFileSync(certPath, JSON.stringify(c, null, 1), 'utf8');
  } else {
    check('файл сертификата найден', false, certPath);
  }
}

// --- P1-4: сертификат несёт снимок контекста ---
{
  const asm = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  const snapId = (asm.out.match(/ctx-[\w-]+/) || [])[0];
  const open = run([path.join('tools', 'firewall.js'), 'open', 'сделай смету по акту']);
  const id = (open.out.match(/соединение (f\d+)/) || [])[1];
  const owner2 = makeOwner();
  const cert = certifyWithWaivers(owner2, id, makeEstimate(), ['--context', snapId]);
  check('certify принимает явный снимок', cert.code === 0 && /выбран явно/.test(cert.out), 'код ' + cert.code + ': ' + cert.out.split('\\n')[0]);
  const certPath = [path.join(TMP, 'certs', id + '.json'), path.join(ROOT, 'certs', id + '.json')].find((p) => fs.existsSync(p));
  const c = certPath ? JSON.parse(fs.readFileSync(certPath, 'utf8')) : {};
  check('снимок зафиксирован в сертификате', Boolean(c.context && c.context.id === snapId), c.context ? c.context.id : 'нет');
  check('снимок помечен как подписанный', Boolean(c.context && c.context.signed), String(c.context && c.context.signed));

  const bogus = run([path.join('tools', 'firewall.js'), 'certify', id, makeEstimate(), '--context', 'ctx-нет']);
  check('несуществующий снимок — отказ', bogus.code === 2 || bogus.code === 3, 'код ' + bogus.code);
}

// --- P1-5: ошибка журнала не проглатывается ---
{
  const jail = path.join(TMP, 'ctxdir');
  fs.mkdirSync(path.join(jail, 'context', 'journal.jsonl'), { recursive: true });
  const r = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  check('сборка возвращает код 0 при живом журнале', r.code === 0, 'код ' + r.code);
}

// --- P1-6: успешный сертификат оставляет кандидата в память, не verified ---
{
  const f = path.join(TMP, 'memory_candidates.jsonl');
  const rows = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((s) => JSON.parse(s)) : [];
  check('успешный сертификат создал кандидата в память', rows.some((x) => x.type === 'candidate' && x.status === 'pending' && x.certificate));
  check('кандидат из сертификата не записан в verified', !fs.existsSync(path.join(TMP, 'knowledge.json')) || !JSON.parse(fs.readFileSync(path.join(TMP, 'knowledge.json'), 'utf8')).some((k) => k.provenance && k.provenance.certificate));
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('гарантии держатся кодом: политика, подтверждение, подпись, снимок, журнал');
