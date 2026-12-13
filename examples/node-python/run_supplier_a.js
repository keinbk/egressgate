// Живой прогон ноды цен у ТД Поставщик A: настоящий API → квитанция → сертификат → выпуск.
//
//   node examples/node-python/run_supplier_a.js [--api https://www.example.invalid]
//
// Проверяем на настоящем поставщике:
//   1. узел спрашивает API Поставщик A и пересчитывает цену к единице сметы (км → метр);
//   2. наша цена = розница − скидка, суммы сходятся;
//   3. у каждой цены есть ссылка на товар и время снятия; чего нет — в missing;
//   4. узел оставляет подписанную квитанцию, аренда остаётся живой до выпуска;
//   5. ручная проверка «ссылка и дата у каждой цены» снимается только владельцем;
//   6. сертификат пройден, производитель записан, выпуск проходит.
//
// Всё во временном каталоге: настоящие data/ и certs/ не трогаются.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'supplier_a-'));
const CERTS = path.join(HUB, 'certs');
const SHARE = path.join(HUB, 'share');
const PY = process.env.PYTHON || 'python';
const API = (() => {
  const i = process.argv.indexOf('--api');
  return i >= 0 ? process.argv[i + 1] : 'https://www.example.invalid';
})();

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
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 180000, env: env() });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function py(args) {
  try {
    const out = execFileSync(PY, [path.join(__dirname, 'supplier_a_node.py')].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 180000, env: env() });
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

// у узла своё удостоверение — квитанцию подписывает он
const ni = run('identity.js', ['issue', 'Узел Поставщик A', '--rights', 'files', '--days', '3']);
const niId = (ni.out.match(/id:\s+(\w+)/) || [])[1];
const niRec = JSON.parse(fs.readFileSync(path.join(HUB, 'identities', niId + '.json'), 'utf8'));
fs.copyFileSync(path.join(HUB, 'identities', niId + '.key'), path.join(HUB, 'identities', 'supplier_a-1.key'));
fs.writeFileSync(path.join(HUB, 'identities', 'supplier_a-1.json'), JSON.stringify({ ...niRec, id: 'supplier_a-1' }, null, 1), 'utf8');

run('share.js', ['init']);
const request = path.join(HUB, 'supplier_a_request.json');
fs.writeFileSync(request, JSON.stringify({
  note: 'живой запрос цен к ТД Поставщик A',
  items: [
    { name: 'КСПВ 2х0,5', qty: 200 },
    { name: 'гофра ПВХ 16', qty: 100 },
    { name: 'датчик протечки воды', qty: 4 },
    { name: 'светильник НПО 2х36', qty: 6 },
    { name: 'гравицапа ГВ-3', qty: 1 },
  ],
}, null, 1), 'utf8');
const put = run('share.js', ['put', '--to', 'buyer', '--kind', 'price_request', '--file', request, '--from', 'owner']);
check('запрос цен лёг в ящик', put.code === 0, put.out.split('\n')[0]);

// ── задача узлу ────────────────────────────────────────────────────────────
run('dispatch.js', ['worker', 'add', '--id', 'supplier_a-1', '--profile', 'buyer', '--capabilities', 'price_lookup']);
run('task_lease.js', ['add', '--task-id', 'T1', '--profile', 'buyer', '--capabilities', 'price_lookup',
  '--text', 'найди цены у поставщиков', '--idem', 'supplier_a-1']);
const disp = run('dispatch.js', ['dispatch', 'T1', '--lease-ms', '600000']);
const gen = String(tasks().find((t) => t.task_id === 'T1').lease_gen);
check('диспетчер отдал задачу узлу Поставщик A', disp.code === 0 && /supplier_a-1/.test(disp.out), disp.out.split('\n')[0]);

// ── работа узла на настоящем API ───────────────────────────────────────────
const resultFile = path.join(HUB, 'result.json');
const started = Date.now();
const worked = py(['--root', ROOT, '--worker', 'supplier_a-1', '--box', 'buyer', '--reply', 'est',
  '--task', 'T1', '--gen', gen, '--out', resultFile, '--api', API, '--node', process.execPath]);
const tookMs = Date.now() - started;
worked.out.split('\n').forEach((l) => { if (l.trim()) console.log('   узел: ' + l.trim()); });
check('узел отработал', worked.code === 0, worked.out.split('\n')[0].slice(0, 80));

const result = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : {};
const positions = result.positions || [];
check('цены получены от поставщика', positions.length >= 2, 'позиций: ' + positions.length + ' · ' + Math.round(tookMs / 1000) + ' с');
check('у каждой цены есть ссылка и время снятия', positions.every((p) => /^https:\/\/www\.supplier_a\.ru\/catalog\//.test(p.link) && /^\d{4}-\d{2}-\d{2}T/.test(p.fetched_at)), 'ссылки и fetched_at');
check('цена пересчитана к единице сметы', positions.every((p) => p.unit && p.retail > 0), positions.map((p) => p.unit).join(','));
check('наша = розница − скидка 10 %', positions.every((p) => Math.abs(p.our - p.retail * 0.9) < 0.02), positions.map((p) => p.retail + '→' + p.our).join(' · '));
check('непохожий запрос уходит в missing, а не в чужую цену', (result.missing || []).some((m) => /гравицапа/i.test(m.name) && /не то|не выдумываю/.test(m.why)), (result.missing || []).map((m) => m.name + ': ' + m.why).join('; ') || 'ничего не пропущено');
check('у каждой позиции есть совпадение по словам', positions.every((p) => Number(p.match_score) >= 1), positions.map((p) => p.match_score).join(','));
check('суммы сходятся с позициями', Math.abs((result.totals || {}).our - positions.reduce((s, p) => s + p.sum_our, 0)) < 0.05, 'итого наша ' + (result.totals || {}).our);

// квитанция узла
const receiptFile = path.join(HUB, 'receipt-supplier_a_request.json');
const recCheck = run('receipt.js', ['verify', receiptFile, '--input', request, '--output', resultFile]);
const rec = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, 'utf8')) : {};
check('квитанция подписана узлом и проверяется', recCheck.code === 0 && rec.signed_by === 'узел' && rec.lease.gen === Number(gen), recCheck.out.split('\n')[0].slice(0, 60));
check('аренда жива до выпуска', tasks().find((t) => t.task_id === 'T1').status === 'claimed', 'поколение ' + gen);

// ── выпуск: без проверок не выпускаем, проверку снимает владелец ────────────
const opened = run('firewall.js', ['open', 'найди цены у поставщиков']);
const flow = (opened.out.match(/соединение (f\d+)/) || [])[1];
check('поток открыт по маршруту цен', Boolean(flow) && /цены|ceny|prices/i.test(opened.out), opened.out.split('\n')[0]);

const cert1 = run('firewall.js', ['certify', flow, resultFile, '--producer', 'supplier_a-1', '--lease', 'T1', '--gen', gen, '--input', request]);
check('ручная проверка не закрыта — сертификат не пройден', cert1.code === 3 && /ручная проверка/.test(cert1.out), cert1.out.split('\n').filter((l) => /•/.test(l))[0] || cert1.out.split('\n')[0]);
const pending = (cert1.out.match(/•\s+(.+?)\s+—\s+ручная проверка/g) || []).map((l) => l.replace(/^•\s+/, '').replace(/\s+—\s+ручная проверка$/, ''));
const waived = run('firewall.js', ['waive', flow, pending[0] || 'ссылка и дата у каждой цены', '--as', ownerId,
  '--proof', sign('waive:' + flow + ':' + (pending[0] || 'ссылка и дата у каждой цены'))]);
check('владелец снял проверку подписью', waived.code === 0, waived.out.split('\n')[0]);

const cert2 = run('firewall.js', ['certify', flow, resultFile, '--producer', 'supplier_a-1', '--lease', 'T1', '--gen', gen, '--input', request]);
const certFile = path.join(CERTS, flow + '.json');
const cert = fs.existsSync(certFile) ? JSON.parse(fs.readFileSync(certFile, 'utf8')) : {};
check('сертификат пройден, производитель записан', cert2.code === 0 && cert.verdict === 'пройдено' && cert.producer && cert.producer.node === 'supplier_a-1', 'вердикт ' + (cert.verdict || cert2.out.split('\n')[0]));
check('в сертификате хеш входа и поколение', Boolean(cert.producer && cert.producer.lease) && cert.producer.lease.gen === Number(gen) && cert.producer.input.sha256.length === 64, 'поколение ' + (cert.producer || {}).lease && cert.producer.lease.gen);

const sent = run('firewall.js', ['send', flow]);
check('выпуск прошёл после сертификата', sent.code === 0, sent.out.split('\n')[0].slice(0, 60));

// ── итог ───────────────────────────────────────────────────────────────────
if (positions.length) {
  console.log('\nцены с Поставщик A (настоящие, сняты ' + result.prices.date + '):');
  for (const p of positions) console.log('  ' + p.name.padEnd(24) + p.retail.toFixed(2) + ' ₽/' + p.unit + '  (наша ' + p.our.toFixed(2) + ')  ' + p.link);
  if ((result.missing || []).length) console.log('  без цены: ' + result.missing.map((m) => m.name + ' — ' + m.why).join('; '));
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) { console.log('каталог прогона: ' + HUB); process.exit(1); }
fs.rmSync(HUB, { recursive: true, force: true });
console.log('нода Поставщик A: настоящий API → квитанция → сертификат → выпуск');
