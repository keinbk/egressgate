// Живой прогон узла на JavaScript: цена из прайса → квитанция → сертификат → выпуск.
//
//   node examples/node-js/run_example.js
//
// Тот же путь, что у питоновского узла, но процесс на Node: доказывает, что нода —
// это протокол, а не язык. Всё во временном каталоге, настоящие data/ и certs/ не трогаем.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'js-node-'));
const CERTS = path.join(HUB, 'certs');
const SHARE = path.join(HUB, 'share');
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function env() {
  return { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: CERTS, SHARE_DIR: SHARE };
}
function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: env() });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function tasks() { return JSON.parse(fs.readFileSync(path.join(HUB, 'tasks.json'), 'utf8')).tasks; }

// ── хаб ────────────────────────────────────────────────────────────────────
run('keys.js', ['init']);
run('roles.js', ['add', 'owner', '--rights', 'danger:approve,files,message']);
const own = run('identity.js', ['issue', 'Владелец', '--role', 'owner', '--days', '30']);
const ownerId = (own.out.match(/id:\s+(\w+)/) || [])[1];
const ownerKey = crypto.createPrivateKey(fs.readFileSync(path.join(HUB, 'identities', ownerId + '.key'), 'utf8'));
const sign = (msg) => crypto.sign(null, Buffer.from(msg, 'utf8'), ownerKey).toString('base64');

const ni = run('identity.js', ['issue', 'Узел JS', '--rights', 'files', '--days', '3']);
const niId = (ni.out.match(/id:\s+(\w+)/) || [])[1];
const niRec = JSON.parse(fs.readFileSync(path.join(HUB, 'identities', niId + '.json'), 'utf8'));
fs.copyFileSync(path.join(HUB, 'identities', niId + '.key'), path.join(HUB, 'identities', 'js-1.key'));
fs.writeFileSync(path.join(HUB, 'identities', 'js-1.json'), JSON.stringify({ ...niRec, id: 'js-1' }, null, 1), 'utf8');

run('share.js', ['init']);
const request = path.join(HUB, 'js_request.json');
fs.writeFileSync(request, JSON.stringify({
  note: 'проверка узла на JS',
  items: [{ name: 'Кабель КСПВ 2х0,5', qty: 50 }, { name: 'Гофра ПВХ 16', qty: 60 }, { name: 'Гравицапа ГВ-3', qty: 1 }],
}, null, 1), 'utf8');
run('share.js', ['put', '--to', 'buyer', '--kind', 'price_request', '--file', request, '--from', 'owner']);

run('dispatch.js', ['worker', 'add', '--id', 'js-1', '--profile', 'buyer', '--capabilities', 'price_lookup,js']);
run('task_lease.js', ['add', '--task-id', 'T1', '--profile', 'buyer', '--capabilities', 'price_lookup,js',
  '--text', 'найди цены у поставщиков', '--idem', 'js-example']);
const disp = run('dispatch.js', ['dispatch', 'T1', '--lease-ms', '600000']);
const gen = String(tasks().find((t) => t.task_id === 'T1').lease_gen);
check('диспетчер отдал задачу узлу на JS', disp.code === 0 && /js-1/.test(disp.out), disp.out.split('\n')[0]);

// ── работа узла ────────────────────────────────────────────────────────────
const resultFile = path.join(HUB, 'result.json');
let worked;
try {
  worked = { code: 0, out: String(execFileSync(process.execPath, [path.join(__dirname, 'price_node.js'),
    '--root', ROOT, '--worker', 'js-1', '--box', 'buyer', '--reply', 'est',
    '--task', 'T1', '--gen', gen, '--out', resultFile], { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: env() }) || '').trim() };
} catch (e) {
  worked = { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
}
worked.out.split('\n').forEach((l) => { if (l.trim()) console.log('   узел: ' + l.trim()); });
check('узел на JS отработал', worked.code === 0, worked.out.split('\n')[0].slice(0, 80));

const data = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : {};
const positions = data.positions || [];
check('цены посчитаны по прайсу', positions.length === 2, 'позиций: ' + positions.length);
check('заказчику — розница × 1,1', positions.every((p) => Math.abs(p.client.unit - p.retail * 1.1) <= 0.02), positions.map((p) => p.retail + '→' + p.client.unit).join(' · '));
check('наша закупка отдельно (розница − 10 %)', positions.every((p) => Math.abs(p.our - p.retail * 0.9) <= 0.02), positions.map((p) => p.our).join(', '));
check('итог заказчику = розница × 1,1', Math.abs(data.totals.client - data.totals.retail * 1.1) <= 0.05, data.totals.client);
check('чего нет в прайсе — в missing с причиной', (data.missing || []).some((m) => /гравицапа/i.test(m.name) && /не выдумываю/.test(m.why)), (data.missing || []).map((m) => m.name).join(', ') || 'ничего');

// квитанция и аренда
const receiptFile = path.join(HUB, 'receipt-js-js_request.json');
const recCheck = run('receipt.js', ['verify', receiptFile, '--input', request, '--output', resultFile]);
check('квитанция узла подписана и проверяется', recCheck.code === 0, recCheck.out.split('\n')[0].slice(0, 60));
check('аренда жива до выпуска', tasks().find((t) => t.task_id === 'T1').status === 'claimed', 'поколение ' + gen);

// ── выпуск ─────────────────────────────────────────────────────────────────
const opened = run('firewall.js', ['open', 'найди цены у поставщиков']);
const flow = (opened.out.match(/соединение (f\d+)/) || [])[1];
check('поток открыт по маршруту цен', Boolean(flow) && /цены|ceny|prices/i.test(opened.out), opened.out.split('\n')[0]);

const cert1 = run('firewall.js', ['certify', flow, resultFile, '--producer', 'js-1', '--lease', 'T1', '--gen', gen, '--input', request]);
check('ручная проверка не закрыта — сертификат не пройден', cert1.code === 3 && /ручная проверка/.test(cert1.out), cert1.out.split('\n').filter((l) => /•/.test(l))[0] || cert1.out.split('\n')[0]);
const pending = (cert1.out.match(/•\s+(.+?)\s+—\s+ручная проверка/g) || []).map((l) => l.replace(/^•\s+/, '').replace(/\s+—\s+ручная проверка$/, ''));
const name = pending[0] || 'ссылка и дата у каждой цены';
const waived = run('firewall.js', ['waive', flow, name, '--as', ownerId, '--proof', sign('waive:' + flow + ':' + name)]);
check('владелец снял проверку подписью', waived.code === 0, waived.out.split('\n')[0]);

const cert2 = run('firewall.js', ['certify', flow, resultFile, '--producer', 'js-1', '--lease', 'T1', '--gen', gen, '--input', request]);
const cert = fs.existsSync(path.join(CERTS, flow + '.json')) ? JSON.parse(fs.readFileSync(path.join(CERTS, flow + '.json'), 'utf8')) : {};
check('сертификат пройден, производитель js-1', cert2.code === 0 && cert.verdict === 'пройдено' && cert.producer && cert.producer.node === 'js-1', 'вердикт ' + (cert.verdict || cert2.out.split('\n')[0]));
const sent = run('firewall.js', ['send', flow]);
check('выпуск прошёл после сертификата', sent.code === 0, sent.out.split('\n')[0].slice(0, 60));

if (positions.length) {
  console.log('\nцены из прайса (заказчику = розница × 1,1):');
  for (const p of positions) console.log('  ' + p.name.padEnd(22) + 'розница ' + p.retail.toFixed(2) + ' → заказчику ' + p.client.unit.toFixed(2) + ' · наша ' + p.our.toFixed(2));
  if ((data.missing || []).length) console.log('  без цены: ' + data.missing.map((m) => m.name + ' — ' + m.why).join('; '));
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) { console.log('каталог прогона: ' + HUB); process.exit(1); }
fs.rmSync(HUB, { recursive: true, force: true });
console.log('узел на JS: прайс → квитанция → сертификат → выпуск, без питона и без модели');
