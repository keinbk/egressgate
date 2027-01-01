// Смешанная сеть: два независимых агента, Python-сервис цен, компаньон и человек.
//
//   node examples/mixed/run_mixed.js
//
// Компаньон (этот сценарий) ведёт работу: агент A разбирает акт, Python-сервис
// считает цены, агент B проверяет результат, человек подтверждает ручную проверку,
// шлюз выпускает проверенную копию. Всё во временном каталоге, LLM не вызывается:
// агенты — отдельные процессы с удостоверениями, а не «умные» ответы модели.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Office, ROOT } = require('../office/office_lib');

const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'mixed-'));
const RESULTS = [];
function check(name, ok, detail) {
  RESULTS.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function runAgent(out, script, args) {
  const r = execFileSync(process.execPath, [path.join(__dirname, script)].concat(args), {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, env: office.env,
  });
  out.log(script.replace(/\.js$/, ''), String(r || '').trim().split('\n')[0]);
}

const office = new Office(HUB);
office.setup();

// Единый маршрут цен: проверка цены + ручное подтверждение человеком.
fs.writeFileSync(path.join(HUB, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'mixedprice', pattern: 'собери', stream: 'tcp', checks: ['price_check', 'человек подтвердил цены'] }],
}, null, 1), 'utf8');

office.identity('owner', 'Владелец', 'danger:approve,sign:estimates,files,message');
office.identity('agent-a', 'Агент A — разбор акта', 'files');
office.identity('agent-b', 'Агент B — проверка цен', 'files');
office.identity('py-price', 'Python-сервис цен', 'files');
office.worker('agent-a', 'estimator', ['intake']);
office.worker('agent-b', 'buyer', ['review']);
office.worker('py-price', 'buyer', ['price_lookup']);

const actFile = office.file('act.txt', [
  'Акт дефектации № 301-Н',
  '1. Кабель КСПВ 2х0,5 — 50',
  '2. Гофра ПВХ 16 — 20',
  '3. Датчик протечки — 3',
  '4. Шкаф уличный — 1',
].join('\n'));
const pricesFile = office.file('prices.json', {
  discount: 0.1,
  matches: [
    { match: 'кабель', mat: 65, work: 30 },
    { match: 'гофра', mat: 20, work: 10 },
    { match: 'датчик', mat: 1800, work: 500 },
    { match: 'шкаф', mat: 7000, work: 1500 },
  ],
});
office.log('компаньон', 'принял задачу: собрать цены по акту 301-Н');

// 1. Агент A — отдельный процесс: акт → запрос цен.
const requestFile = path.join(HUB, 'files', 'request.json');
const t0 = office.task('agent-a', 'estimator', ['intake'], 'разобрать акт и подготовить запрос');
runAgent(office, 'agent_intake.js', [actFile, requestFile]);
office.put('buyer', 'price_request', requestFile, 'request.json', 'agent-a');
office.must('task_lease.js', ['done', t0.id, '--owner', t0.owner, '--gen', t0.gen]);
check('агент A разобрал акт', fs.existsSync(requestFile) && JSON.parse(fs.readFileSync(requestFile, 'utf8')).items.length === 4, 'позиций 4');

// 2. Python-сервис — настоящий процесс-не-агент, задача через аренду.
const t1 = office.task('py-price', 'buyer', ['price_lookup'], 'найди цены у поставщика по запросу');
const resultFile = path.join(HUB, 'result.json');
const py = process.env.PYTHON || 'python';
const pyOut = execFileSync(py, [
  path.join(ROOT, 'examples', 'node-python', 'price_node.py'),
  '--root', ROOT, '--worker', 'py-price', '--box', 'buyer', '--reply', 'est',
  '--prices', pricesFile, '--task', t1.id, '--gen', t1.gen, '--out', resultFile,
  '--node', process.execPath,
], { cwd: ROOT, encoding: 'utf8', timeout: 180000, env: { ...office.env, PYTHONIOENCODING: 'utf-8' } });
office.log('py-price', String(pyOut || '').trim().split('\n')[0]);
check('Python-сервис вернул цены', fs.existsSync(resultFile), 'result.json');

const receipts = fs.readdirSync(HUB).filter((f) => /^receipt-.*\.json$/.test(f));
const receiptCheck = receipts.length
  ? office.run('receipt.js', ['verify', path.join(HUB, receipts[0]), '--input', requestFile, '--output', resultFile])
  : { code: 1, out: 'квитанция не найдена' };
check('квитанция Python-сервиса проверена', receiptCheck.code === 0, receipts[0] || 'нет');

// 3. Агент B — отдельный процесс: review цен и источник/дата у каждой.
const reviewFile = path.join(HUB, 'files', 'review.json');
const t2 = office.task('agent-b', 'buyer', ['review'], 'найди цены и проверь review');
runAgent(office, 'agent_review.js', [resultFile, reviewFile]);
office.put('owner', 'review', reviewFile, 'review.json', 'agent-b');
check('агент B сделал review', fs.existsSync(reviewFile) && JSON.parse(fs.readFileSync(reviewFile, 'utf8')).prices.length === 4, 'цен 4');

// 4. Компаньон открывает выпуск; цена проходит программную проверку.
const opened = office.must('firewall.js', ['open', 'собери цены по акту 301-Н']);
const flow = (opened.match(/соединение (f\d+)/) || [])[1];
check('компаньон открыл поток', Boolean(flow), flow || 'нет');

const cert1 = office.run('firewall.js', ['certify', flow, reviewFile, '--producer', 'agent-b', '--lease', t2.id, '--gen', t2.gen]);
const pending = [...cert1.out.matchAll(/•\s+(.+?)\s+—\s+ручная проверка/g)].map((m) => m[1]);
check('без человека выпуск не готов', cert1.code === 3 && pending.length === 1, pending.join(', ') || 'ожидалась ручная проверка');

// 5. Человек подтверждает ручную проверку подписью владельца.
const ownerKey = crypto.createPrivateKey(fs.readFileSync(path.join(HUB, 'identities', 'owner.key'), 'utf8'));
const checkName = pending[0] || 'человек подтвердил цены';
const proof = crypto.sign(null, Buffer.from('waive:' + flow + ':' + checkName, 'utf8'), ownerKey).toString('base64');
const waived = office.run('firewall.js', ['waive', flow, checkName, '--as', 'owner', '--proof', proof]);
check('человек снял ручную проверку подписью', waived.code === 0, waived.out.split('\n')[0]);

const cert2 = office.run('firewall.js', ['certify', flow, reviewFile, '--producer', 'agent-b', '--lease', t2.id, '--gen', t2.gen]);
check('сертификат пройден после человека', cert2.code === 0 && /пройдено/.test(cert2.out), cert2.out.split('\n')[0]);
const sent = office.run('firewall.js', ['send', flow]);
check('выпуск прошёл', sent.code === 0, sent.out.split('\n')[0]);
check('проверенная копия в outbox', fs.existsSync(path.join(HUB, 'outbox', flow, 'review.json')), 'outbox/' + flow);

office.must('task_lease.js', ['done', t1.id, '--owner', t1.owner, '--gen', t1.gen]);
office.must('task_lease.js', ['done', t2.id, '--owner', t2.owner, '--gen', t2.gen]);

const okAll = RESULTS.every(Boolean);
console.log('\nпрошло: ' + RESULTS.filter(Boolean).length + ' из ' + RESULTS.length);
if (!okAll) { console.log('каталог прогона: ' + HUB); process.exit(1); }
fs.rmSync(HUB, { recursive: true, force: true });
console.log('смешанная сеть: 2 агента + Python-сервис + компаньон + человек → выпуск');
