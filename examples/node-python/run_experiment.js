// Живой прогон узла-не-агента: Python считает цены, шлюз решает, можно ли выпускать.
//
//   node examples/node-python/run_experiment.js
//
// Что доказывает прогон:
//   1. нода может быть обычным процессом: dispatch раздал задачу, Python её взял;
//   2. узел не агент: никакой модели, только прайс и арифметика;
//   3. без сертификата результат не уходит (код 4);
//   4. ручная проверка не закрыта — сертификат не пройден, узел не «сам себе разрешил»;
//   5. владелец снимает проверку подписью, и только тогда выпуск проходит;
//   6. в сертификате остаётся происхождение: узел, аренда, поколение, хеш входа.
//
// Всё во временном каталоге: настоящие data/ и certs/ не трогаются.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'live-node-'));
const CERTS = path.join(HUB, 'certs');
const SHARE = path.join(HUB, 'share');
const PY = process.env.PYTHON || 'python';
const PRICES = path.join(ROOT, 'data', 'prices.json');

const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function firstLine(s) { return String(s || '').split('\n')[0].slice(0, 100); }
function env() { return { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: CERTS, SHARE_DIR: SHARE, PYTHONIOENCODING: 'utf-8' }; }
function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: env() });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function py(args) {
  try {
    const out = execFileSync(PY, [path.join(__dirname, 'price_node.py')].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: env() });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function tasks() { return JSON.parse(fs.readFileSync(path.join(HUB, 'tasks.json'), 'utf8')).tasks; }

// ── 1. хаб: ключи, владелец, ящики ───────────────────────────────────────────
run('keys.js', ['init']);
run('roles.js', ['add', 'owner', '--rights', 'danger:approve,files,message']);
const issued = run('identity.js', ['issue', 'Владелец', '--role', 'owner', '--days', '30']);
const ownerId = (issued.out.match(/id:\s+(\w+)/) || [])[1];
const ownerKey = crypto.createPrivateKey(fs.readFileSync(path.join(HUB, 'identities', ownerId + '.key'), 'utf8'));
const sign = (msg) => crypto.sign(null, Buffer.from(msg, 'utf8'), ownerKey).toString('base64');

// у узла своё удостоверение: квитанцию подписывает он сам, а не система за него
const nodeIssued = run('identity.js', ['issue', 'Узел цен', '--rights', 'files', '--days', '3']);
const nodeIdentId = (nodeIssued.out.match(/id:\s+(\w+)/) || [])[1];
const nodeIdent = JSON.parse(fs.readFileSync(path.join(HUB, 'identities', nodeIdentId + '.json'), 'utf8'));
fs.copyFileSync(path.join(HUB, 'identities', nodeIdentId + '.key'), path.join(HUB, 'identities', 'py-prices-1.key'));
fs.writeFileSync(path.join(HUB, 'identities', 'py-prices-1.json'), JSON.stringify({ ...nodeIdent, id: 'py-prices-1' }, null, 1), 'utf8');

run('share.js', ['init']);
const request = path.join(HUB, 'price_request.json');
fs.writeFileSync(request, JSON.stringify({
  note: 'запрос закупщику: цены по позициям акта',
  items: [
    { name: 'Кабель ОТР 4*2', qty: 50 },
    { name: 'Гофра 16 мм', qty: 60 },
    { name: 'Датчик протечки', qty: 4 },
    { name: 'Уголок 20х20', qty: 10 },
    { name: 'Шкаф уличный', qty: 1 },
  ],
}, null, 1), 'utf8');
const put = run('share.js', ['put', '--to', 'buyer', '--kind', 'price_request', '--file', request, '--from', 'owner']);
check('запрос закупщику лёг в ящик', put.code === 0 && /положен|put/i.test(put.out), firstLine(put.out));

// ── 2. диспетчер: задача уходит не-агенту ───────────────────────────────────
run('dispatch.js', ['worker', 'add', '--id', 'py-prices-1', '--profile', 'buyer', '--capabilities', 'price_lookup']);
run('task_lease.js', ['add', '--task-id', 'T1', '--profile', 'buyer', '--capabilities', 'price_lookup',
  '--text', 'найди цены у поставщиков', '--idem', 'live-price-1']);
const dispatched = run('dispatch.js', ['dispatch', 'T1', '--lease-ms', '300000']);
const worker = (dispatched.out.match(/→\s*([\w-]+)/) || [])[1];
const gen = String(tasks().find((t) => t.task_id === 'T1').lease_gen);
check('диспетчер отдал задачу Python-узлу', dispatched.code === 0 && worker === 'py-prices-1', firstLine(dispatched.out));

// ── 3. работа узла ──────────────────────────────────────────────────────────
const resultFile = path.join(HUB, 'result.json');
const worked = py(['--root', ROOT, '--worker', 'py-prices-1', '--box', 'buyer', '--reply', 'est',
  '--prices', PRICES, '--task', 'T1', '--gen', gen, '--out', resultFile, '--node', process.execPath]);
worked.out.split('\n').forEach((l) => { if (l.trim()) console.log('   узел: ' + l.trim()); });
const result = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : {};
check('узел отработал и вернул результат', worked.code === 0 && result.ok === true, firstLine(worked.out));
check('цены посчитаны по прайсу (наша = розница − скидка)', (result.positions || []).every((p) => Math.abs(p.our - p.retail * 0.9) < 0.011), 'позиций: ' + (result.positions || []).length);
check('чего нет в прайсе — не выдумано', (result.missing || []).length === 1 && /не выдумываю/.test(result.missing[0].why), (result.missing || []).map((m) => m.name).join(', '));

// квитанция: узел оставил подписанную запись, её можно проверить и сверить файлы
const receiptFile = path.join(HUB, 'receipt-price_request.json');
const recData = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, 'utf8')) : {};
const recCheck = run('receipt.js', ['verify', receiptFile, '--input', request, '--output', resultFile]);
check('квитанция узла подписана и проверяется', recCheck.code === 0 && recData.schema === 'egress.receipt/1' && recData.lease.gen === Number(gen), (recCheck.out.split('\n')[0] || '').slice(0, 50));
check('аренда жива до выпуска (не закрыта узлом)', tasks().find((t) => t.task_id === 'T1').status === 'claimed', 'поколение ' + gen);
check('результат лежит в ящике заказчика', fs.existsSync(path.join(SHARE, 'inbox', 'est')), 'inbox/est');

// ── 4. шлюз: без сертификата не выпускаем ───────────────────────────────────
const opened = run('firewall.js', ['open', 'найди цены у поставщиков']);
const flow = (opened.out.match(/соединение (f\d+)/) || [])[1];
check('поток открыт по маршруту цен', Boolean(flow) && /ceny|prices/.test(opened.out), firstLine(opened.out));

const premature = run('firewall.js', ['send', flow]);
check('без сертификата выпуск закрыт (код 4)', premature.code === 4, 'код ' + premature.code);

// ── 5. сертификация: узел не разрешает себе сам ─────────────────────────────
const cert1 = run('firewall.js', ['certify', flow, resultFile, '--producer', 'py-prices-1', '--lease', 'T1', '--gen', gen, '--input', request]);
check('ручная проверка не закрыта — сертификат не пройден', cert1.code === 3 && /ручная проверка не выполнена/.test(cert1.out), firstLine(cert1.out.split('\n').filter((l) => /•/.test(l)).join(' · ') || cert1.out));

const pending = (cert1.out.match(/•\s+(.+?)\s+—\s+ручная проверка/g) || [])
  .map((l) => l.replace(/^•\s+/, '').replace(/\s+—\s+ручная проверка$/, ''));
check('проверка названа по имени', pending.length > 0, pending.join(', '));
const waived = run('firewall.js', ['waive', flow, pending[0], '--as', ownerId, '--proof', sign('waive:' + flow + ':' + pending[0])]);
check('владелец снял проверку подписью', waived.code === 0, firstLine(waived.out));

const cert2 = run('firewall.js', ['certify', flow, resultFile, '--producer', 'py-prices-1', '--lease', 'T1', '--gen', gen, '--input', request]);
const certFile = path.join(CERTS, flow + '.json');
const cert = fs.existsSync(certFile) ? JSON.parse(fs.readFileSync(certFile, 'utf8')) : {};
check('сертификат пройден, производитель записан', cert2.code === 0 && cert.verdict === 'пройдено' && cert.producer && cert.producer.node === 'py-prices-1', 'вердикт: ' + (cert.verdict || cert2.out.split('\n')[0]));
check('в сертификате аренда и поколение', Boolean(cert.producer && cert.producer.lease) && cert.producer.lease.gen === Number(gen), JSON.stringify((cert.producer || {}).lease || null));
check('в сертификате хеш входа', Boolean(cert.producer && cert.producer.input) && cert.producer.input.sha256 === crypto.createHash('sha256').update(fs.readFileSync(request)).digest('hex'), 'sha ' + String((cert.producer || {}).input && cert.producer.input.sha256 || '').slice(0, 12));

const sent = run('firewall.js', ['send', flow]);
check('выпуск прошёл только после сертификата', sent.code === 0, firstLine(sent.out));
const log = fs.existsSync(path.join(HUB, 'firewall_log.jsonl')) ? fs.readFileSync(path.join(HUB, 'firewall_log.jsonl'), 'utf8') : '';
check('отметка об отправке осталась в журнале шлюза', /"kind":"send"/.test(log), 'firewall_log.jsonl: ' + log.split('\n').filter(Boolean).length + ' записей');
check('отказ без сертификата тоже в журнале (код 4)', /"kind":"reject"[^\n]*"code":4/.test(log), 'reject → 4');

// аренду закрывает релиз — своим поколением, уже после выпуска
const closed = run('task_lease.js', ['done', 'T1', '--owner', 'py-prices-1', '--gen', gen]);
check('аренда закрыта после выпуска, своим поколением', closed.code === 0 && tasks().find((t) => t.task_id === 'T1').status === 'done', firstLine(closed.out));

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
console.log('живой узел: python без LLM прошёл путь задача → ящик → сертификат → выпуск');
if (!okAll) { console.log('каталог прогона: ' + HUB); process.exit(1); }
fs.rmSync(HUB, { recursive: true, force: true });
