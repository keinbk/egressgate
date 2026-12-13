// Сравнение двух поставщиков: Поставщик A по названию, поставщик B по артикулу.
//
//   node examples/node-python/run_compare.js
//
// Один и тот же запрос идёт двум узлам; каждый — по своему контракту, со своей
// квитанцией, своим сертификатом и выпуском. В конце — таблица: где дешевле.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-'));
const CERTS = path.join(HUB, 'certs');
const SHARE = path.join(HUB, 'share');
const PY = process.env.PYTHON || 'python';
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function env() {
  return { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: CERTS, SHARE_DIR: SHARE, PYTHONIOENCODING: 'utf-8' };
}
function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 240000, env: env() });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function py(script, args) {
  try {
    const out = execFileSync(PY, [path.join(__dirname, script)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 240000, env: env() });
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

for (const id of ['supplier_a-1', 'rs-1']) {
  const iss = run('identity.js', ['issue', 'Узел ' + id, '--rights', 'files', '--days', '3']);
  const iid = (iss.out.match(/id:\s+(\w+)/) || [])[1];
  const rec = JSON.parse(fs.readFileSync(path.join(HUB, 'identities', iid + '.json'), 'utf8'));
  fs.copyFileSync(path.join(HUB, 'identities', iid + '.key'), path.join(HUB, 'identities', id + '.key'));
  fs.writeFileSync(path.join(HUB, 'identities', id + '.json'), JSON.stringify({ ...rec, id }, null, 1), 'utf8');
  // у каждого узла своя операция: диспетчер отдаёт задачу тому, кто её умеет
  run('dispatch.js', ['worker', 'add', '--id', id, '--profile', 'buyer', '--capabilities', 'price_lookup,' + (id === 'supplier_a-1' ? 'supplier_a' : 'supplier_b')]);
}
run('share.js', ['init']);

const items = [
  { name: 'КСПВ 2х0,5', qty: 200, article: '01-4710' },
  { name: 'гофра ПВХ 16', qty: 100, article: 'CTG20-16-K41-025I' },
  { name: 'датчик протечки воды', qty: 4 },
  { name: 'гравицапа ГВ-3', qty: 1 },
];

// ── два прогона ────────────────────────────────────────────────────────────
function runNode(kind) {
  const request = path.join(HUB, 'request-' + kind + '.json');
  fs.writeFileSync(request, JSON.stringify({ note: 'сравнение поставщиков', items }, null, 1), 'utf8');
  run('share.js', ['put', '--to', 'buyer', '--kind', 'price_request', '--file', request, '--from', 'owner']);
  const taskId = kind === 'supplier_a' ? 'T1' : 'T2';
  run('task_lease.js', ['add', '--task-id', taskId, '--profile', 'buyer', '--capabilities', 'price_lookup,' + (kind === 'supplier_a' ? 'supplier_a' : 'supplier_b'),
    '--text', 'найди цены у поставщиков', '--idem', 'cmp-' + kind]);
  const disp = run('dispatch.js', ['dispatch', taskId, '--lease-ms', '900000']);
  const worker = (disp.out.match(/→\s*([\w-]+)/) || [])[1];
  const gen = String(tasks().find((t) => t.task_id === taskId).lease_gen);
  const outFile = path.join(HUB, 'result-' + kind + '.json');
  const script = kind === 'supplier_a' ? 'supplier_a_node.py' : 'supplier_b_node.py';
  const workerId = kind === 'supplier_a' ? 'supplier_a-1' : 'rs-1';
  const worked = py(script, ['--root', ROOT, '--worker', workerId, '--box', 'buyer', '--reply', 'est',
    '--task', taskId, '--gen', gen, '--out', outFile, '--node', process.execPath]);
  const data = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : {};
  const recFile = kind === 'supplier_a'
    ? path.join(HUB, 'receipt-request-' + kind + '.json')
    : path.join(HUB, 'receipt-rs-request-' + kind + '.json');
  const recOk = fs.existsSync(recFile) ? run('receipt.js', ['verify', recFile, '--input', request, '--output', outFile]) : { code: 5, out: 'квитанции нет: ' + recFile };
  if (!(data.positions || []).length) {
    console.log('   [' + kind + '] dispatch: ' + disp.out.split('\\n')[0]);
    worked.out.split('\\n').slice(0, 10).forEach((l) => console.log('   [' + kind + '] ' + l));
  }
  return { kind, request, taskId, gen, worker, workerId, outFile, data, worked, recFile, recOk };
}

const supplier_a = runNode('supplier_a');
const rs = runNode('rs');

check('узел Поставщик A отработал', supplier_a.worked.code === 0 && supplier_a.data.positions.length >= 2, 'позиций ' + (supplier_a.data.positions || []).length);
check('узел Руссвета отработал', rs.worked.code === 0 && (rs.data.positions || []).length >= 1, 'позиций ' + (rs.data.positions || []).length);
check('квитанции обоих узлов подписаны и проверяются', supplier_a.recOk.code === 0 && rs.recOk.code === 0 && supplier_a.data.positions.length && rs.data.positions.length, 'Поставщик A и поставщик B');

const missingT = (supplier_a.data.missing || []).map((m) => m.name);
const missingR = (rs.data.missing || []).map((m) => m.name);
check('у каждого поставщика отказы объяснены', (supplier_a.data.missing || []).concat(rs.data.missing || []).every((m) => m.why), 'Поставщик A: ' + (missingT.join(',') || '—') + ' · поставщик B: ' + (missingR.join(',') || '—'));
check('поставщик B без артикула цену не подставляет', (rs.data.missing || []).some((m) => /датчик/i.test(m.name) && /артикул/.test(m.why)), (rs.data.missing || []).map((m) => m.name + ': ' + m.why.slice(0, 40)).join('; '));
check('у Руссвета есть реальная закупочная цена (Personal)', (rs.data.positions || []).some((p) => /Personal/.test(p.our_source)), (rs.data.positions || []).map((p) => p.name + ': ' + p.our_source).join('; '));
// правило владельца: есть цена клиента — берём её, формула только запасной вариант
const personalRows = (rs.data.positions || []).filter((p) => /Personal/.test(p.our_source) && Number(p.pack_personal) > 0);
check('наша цена = цена клиента поставщика (не формула)', personalRows.length > 0 && personalRows.every((p) => Math.abs(p.our * p.pack_qty - Number(p.pack_personal)) <= 0.1), personalRows.map((p) => p.name + ': ' + p.our + ' × ' + p.pack_qty + ' ≈ ' + p.pack_personal).join('; '));

// в смету заказчика идёт розница × 1,1 — не наша закупка
const withClient = (supplier_a.data.positions || []).concat(rs.data.positions || []).filter((p) => p.client && p.client.coef === 1.1);
check('в смету заказчика идёт розница × 1,1', withClient.length >= 2 && withClient.every((p) => Math.abs(p.client.unit - p.retail * 1.1) <= 0.02), withClient.map((p) => p.name + ': ' + p.retail + ' × 1,1 = ' + p.client.unit).join('; '));
// ── сравнение по общим позициям ────────────────────────────────────────────
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
function findIn(data, name) {
  return (data.positions || []).find((p) => norm(p.name) === norm(name));
}
const common = items.map((it) => it.name).filter((n) => findIn(supplier_a.data, n) && findIn(rs.data, n));
check('есть позиции, где можно сравнить двух поставщиков', common.length >= 1, common.join(', ') || 'нет общих');

const rows = common.map((name) => {
  const a = findIn(supplier_a.data, name);
  const b = findIn(rs.data, name);
  const unit = a.unit === b.unit ? a.unit : a.unit + '/' + b.unit;
  const cheaper = a.retail < b.retail ? 'Поставщик A' : (b.retail < a.retail ? 'поставщик B' : 'поровну');
  return { name, supplier_a: a.retail, supplier_b: b.retail, unit, cheaper, our_t: a.our, our_r: b.our, our_source_r: b.our_source };
});
check('по каждой общей позиции назван дешевле', rows.every((r) => r.cheaper), rows.map((r) => r.name + ': ' + r.cheaper).join(' · '));

// ── выпуск по каждому узлу ─────────────────────────────────────────────────
function release(pass) {
  const opened = run('firewall.js', ['open', 'найди цены у поставщиков']);
  const flow = (opened.out.match(/соединение (f\d+)/) || [])[1];
  const cert1 = run('firewall.js', ['certify', flow, pass.outFile, '--producer', pass.workerId, '--lease', pass.taskId, '--gen', pass.gen, '--input', pass.request]);
  const pending = (cert1.out.match(/•\s+(.+?)\s+—\s+ручная проверка/g) || []).map((l) => l.replace(/^•\s+/, '').replace(/\s+—\s+ручная проверка$/, ''));
  const name = pending[0] || 'ссылка и дата у каждой цены';
  const waived = run('firewall.js', ['waive', flow, name, '--as', ownerId, '--proof', sign('waive:' + flow + ':' + name)]);
  const cert2 = run('firewall.js', ['certify', flow, pass.outFile, '--producer', pass.workerId, '--lease', pass.taskId, '--gen', pass.gen, '--input', pass.request]);
  const sent = run('firewall.js', ['send', flow]);
  return { flow, pending: pending.length, waived: waived.code, cert: cert2.code, sent: sent.code };
}
const relT = release(supplier_a);
const relR = release(rs);
check('Поставщик A: проверка снята владельцем, сертификат, выпуск', relT.cert === 0 && relT.sent === 0, 'waive ' + relT.waived + ', сертификат ' + relT.cert + ', выпуск ' + relT.sent);
check('поставщик B: проверка снята владельцем, сертификат, выпуск', relR.cert === 0 && relR.sent === 0, 'waive ' + relR.waived + ', сертификат ' + relR.cert + ', выпуск ' + relR.sent);

// ── итог ───────────────────────────────────────────────────────────────────
console.log('\nсравнение (розница за единицу сметы, снято ' + (supplier_a.data.prices || {}).date + '):');
for (const r of rows) {
  console.log('  ' + r.name.padEnd(22) + ' Поставщик A ' + r.supplier_a.toFixed(2) + ' ₽/' + r.unit
    + '  ·  поставщик B ' + r.supplier_b.toFixed(2) + '  →  дешевле ' + r.cheaper
    + (r.our_source_r ? '  ·  наша у Руссвета ' + Number(r.our_r).toFixed(2) + (r.our_r < r.supplier_a ? ' (дешевле розницы Поставщик A)' : '') : ''));
}
if (missingT.length) console.log('  Поставщик A не дал: ' + missingT.join(', '));
if (missingR.length) console.log('  поставщик B не дал: ' + missingR.join(', '));

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) { console.log('каталог прогона: ' + HUB); process.exit(1); }
fs.rmSync(HUB, { recursive: true, force: true });
console.log('сравнение поставщиков: два узла, две квитанции, два выпуска');
