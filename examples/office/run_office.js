// Виртуальный офис: 10 узлов, цепочка от запроса Битрикса до письма заказчику.
//
//   node examples/office/run_office.js
//
// Всё во временном каталоге. Ядро не трогаем: узлы — процессы, общение — ящиками и
// арендой, выпуск — через шлюз (сертификат + опись).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Office } = require('./office_lib');

// локальный прогон не должен зависеть от сети: живой режим — только с --live
if (!process.argv.includes('--live')) delete process.env.OFFICE_LIVE;
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'office-'));
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

const ACT = [
  'Акт дефектации № 214-Н от 05.12.2026',
  'Объект: объект А, УК «Пример»',
  '',
  '1. Кабель КСПВ 2х0,5 — 200 м',
  '2. Гофра ПВХ 16 — 100 м',
  '3. Датчик протечки воды — 4 шт',
  '4. Шкаф уличный — 1 шт',
].join('\n');

const NODES = [
  { id: 'bitrix', name: 'Битрикс (источник задач)', profile: 'parser', caps: ['task_intake'], rights: 'files' },
  { id: 'manager', name: 'Главный менеджер', profile: 'estimator', caps: ['manage'], rights: 'files,message' },
  { id: 'estimator', name: 'Сметчик', profile: 'estimator', caps: ['estimate', 'parse_act'], rights: 'sign:estimates,files' },
  { id: 'buyer', name: 'Закупщик', profile: 'buyer', caps: ['price_lookup'], rights: 'files' },
  { id: 'sup-a', name: 'Поставщик ТД Поставщик A', profile: 'buyer', caps: ['price_a'], rights: 'files' },
  { id: 'sup-b', name: 'Поставщик Поставщик B', profile: 'buyer', caps: ['price_b'], rights: 'files' },
  { id: 'print', name: 'Принтер', profile: 'parser', caps: ['print'], rights: 'files' },
  { id: 'director', name: 'Директор', profile: 'estimator', caps: ['sign_approve'], rights: 'sign:estimates,files' },
  { id: 'scan', name: 'Сканер', profile: 'parser', caps: ['scan'], rights: 'files' },
  { id: 'mail', name: 'Почта (ненастоящая)', profile: 'estimator', caps: ['send_mail'], rights: 'message,files' },
];

const office = new Office(HUB);
office.setup();

for (const n of NODES) {
  office.identity(n.id, n.name, n.rights);
  office.worker(n.id, n.profile, n.caps);
}
const workers = JSON.parse(fs.readFileSync(path.join(HUB, 'workers.json'), 'utf8')).workers || [];
check('в сети 10 узлов, у каждого удостоверение и профиль', workers.length === NODES.length, 'узлов: ' + workers.length);

// паспорта: узел объявляет, что умеет
let passports = 0;
fs.mkdirSync(path.join(HUB, 'passports'), { recursive: true });
const sdk = require(path.join(__dirname, '..', '..', 'sdk', 'js', 'egressgate_node.js'));
for (const n of NODES) {
  const node = new sdk.Node(n.id, { root: path.join(__dirname, '..', '..') });
  const out = path.join(HUB, 'passports', n.id + '.json');
  try {
    node.passport({ out, can: n.caps, profile: n.profile, name: n.name, publish: true });
    if (fs.existsSync(out)) passports += 1;
  } catch (e) { console.log('   паспорт ' + n.id + ': ' + e.message); }
}
check('паспорта опубликованы', passports === NODES.length, 'паспортов: ' + passports);

// ── акт и запрос из Битрикса ───────────────────────────────────────────────
const actFile = office.file('act_214.json', { text: ACT });
const actTxt = office.file('Акт 214-Н.txt', ACT);
fs.writeFileSync(path.join(HUB, 'files', 'act.txt'), ACT, 'utf8');
office.put('bitrix', 'bitrix_task', office.file('bitrix_request.json', {
  request_id: '214-Н', client: 'УК «Пример»', act: actFile, note: 'нужно КП и смета',
}), 'bitrix_request.json', 'owner');
check('запрос из Битрикса лежит в ящике', fs.existsSync(path.join(HUB, 'files', 'bitrix_request.json')), 'request_id 214-Н');

// ── цепочка ────────────────────────────────────────────────────────────────
console.log('\nцепочка:');
let t = office.task('bitrix', 'parser', ['task_intake'], 'сканировать запрос из Битрикса');
office.node('bitrix', '', t);

t = office.task('manager', 'estimator', ['manage'], 'акт: выдать задание сметчику');
office.node('manager', '', t);

t = office.task('estimator', 'estimator', ['estimate', 'parse_act'], 'разобрать акт дефектации');
office.node('estimator', 'parse', t);

t = office.task('buyer', 'buyer', ['price_lookup'], 'собрать цены у поставщиков');
office.node('buyer', 'request', t);

t = office.task('sup-a', 'buyer', ['price_a'], 'цены поставщика Поставщик A');
office.node('sup-a', '', t);
t = office.task('sup-b', 'buyer', ['price_b'], 'цены поставщика Поставщик B');
office.node('sup-b', '', t);

t = office.task('buyer', 'buyer', ['price_lookup'], 'свести цены поставщиков');
office.node('buyer', 'aggregate', t);

t = office.task('estimator', 'estimator', ['estimate'], 'собрать смету и КП по акту');
office.node('estimator', 'compose', t);

t = office.task('manager', 'estimator', ['manage'], 'проверить смету и акт');
office.node('manager', 'review', t);

// без подтверждения человека пакет не уходит на печать — проверяем, что вернулся
const remarksFile = path.join(HUB, 'files', 'remarks_214-Н.json');
check('без человека пакет вернулся сметчику', fs.existsSync(remarksFile), fs.existsSync(remarksFile) ? (JSON.parse(fs.readFileSync(remarksFile, 'utf8')).remarks || []).join('; ') : 'замечаний нет');
const printBefore = path.join(HUB, 'files', 'print_record_214-Н.json');
check('на печать без человека не ушло', !fs.existsSync(printBefore), 'принтер молчит');

t = office.task('estimator', 'estimator', ['estimate'], 'исправить смету по замечаниям');
office.node('estimator', 'fix', t);

// человек подтверждает выпуск (в тесте — файл; в жизни — подпись владельца)
// подтверждение — на конкретный запрос, как его пишет approve.js --id
fs.writeFileSync(path.join(HUB, 'human_ok_214-Н.json'), JSON.stringify({ by: 'человек (эмуляция)', at: new Date().toISOString(), request: '214-Н' }, null, 1), 'utf8');
console.log('  человек    подтвердил выпуск пакета (эмуляция)');

t = office.task('manager', 'estimator', ['manage'], 'проверить смету и отправить на печать');
office.node('manager', 'review', t);

t = office.task('print', 'parser', ['print'], 'распознать пакет для печати');
office.node('print', '', t);
t = office.task('director', 'estimator', ['sign_approve'], 'подписать смету и КП');
office.node('director', '', t);
t = office.task('scan', 'parser', ['scan'], 'сканировать подписанный пакет');
office.node('scan', '', t);
t = office.task('mail', 'estimator', ['send_mail'], 'отправить смету заказчику');
office.node('mail', '', t);

// ── что получилось ─────────────────────────────────────────────────────────
const smeta = JSON.parse(fs.readFileSync(path.join(HUB, 'files', 'smeta_214-Н.json'), 'utf8'));
const internal = JSON.parse(fs.readFileSync(path.join(HUB, 'files', 'internal_214-Н.json'), 'utf8'));
const kp = JSON.parse(fs.readFileSync(path.join(HUB, 'files', 'kp_214-Н.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(HUB, 'files', 'package2_214-Н.json'), 'utf8'));

check('в смете 4 позиции, как в акте', smeta.positions.length === 4, 'позиций: ' + smeta.positions.length);
check('цена заказчику = розница × 1,1', smeta.positions.every((p) => Math.abs(p.client - p.retail * 1.1) <= 0.02), smeta.positions.map((p) => p.retail + '→' + p.client).join(' · '));
check('КП совпадает со сметой', Math.abs(kp.totals.client - smeta.totals.client) <= 0.05, 'КП ' + kp.totals.client + ' ₽');
check('внутренняя считает нашу закупку', internal.totals.our < internal.totals.retail && internal.totals.our > 0, 'наша ' + internal.totals.our + ' против розницы ' + internal.totals.retail);
check('заказная позиция отмечена сроком', kp.positions.some((p) => p.name === 'Шкаф уличный' && p.lead_time === 5), 'шкаф: 5 дней');
check('закупщик дал комментарий по заказной позиции', (JSON.parse(fs.readFileSync(path.join(HUB, 'files', 'prices_214-Н.json'), 'utf8')).comments || []).some((c) => /шкаф/i.test(c)), 'комментарий есть');
check('в пакете есть опись', (pkg.docs || []).some((d) => d.role === 'inventory'), 'egress.inventory/1');
check('опись проверяется офлайн', office.run('inventory.js', ['verify', path.join(HUB, 'files', 'inventory_214-Н.json'), '--dir', path.join(HUB, 'files')]).code === 0, 'хеши и подпись');
check('пакет напечатан', fs.existsSync(path.join(HUB, 'files', 'print_record_214-Н.json')), 'print_record');
check('директор подписал', fs.existsSync(path.join(HUB, 'files', 'director_sign_214-Н.json')), 'director_sign');
check('скан подписанного готов', fs.existsSync(path.join(HUB, 'files', 'scan_214-Н.json')), 'scan');
const mail = JSON.parse(fs.readFileSync(path.join(HUB, 'files', 'mail_214-Н.json'), 'utf8'));
check('письмо «отправлено» заказчику', mail.sent === true && mail.to === 'client@example.invalid', mail.message_id);
const scanFile = path.join(HUB, 'files', 'scan_214-Н.json');
check('смета подписана сметчиком', office.run('sign.js', ['verify', path.join(HUB, 'files', 'smeta_214-Н.json')]).code === 0, 'подпись sign:estimates');
const gateLog = fs.existsSync(path.join(HUB, 'firewall_log.jsonl')) ? fs.readFileSync(path.join(HUB, 'firewall_log.jsonl'), 'utf8') : '';
check('шлюз выпустил пакет (send 0)', /"kind":"send"/.test(gateLog), 'запись в журнале шлюза');
check('у письма тот же хеш, что у скана', mail.attachment_sha256 === office.sha(scanFile), 'хеш сходится');
check('все узлы оставили свой след', Object.keys(JSON.parse(fs.readFileSync(path.join(HUB, 'workers.json'), 'utf8')).workers || {}).length === 10, '10 узлов');

console.log('\nитог: заказчику ' + smeta.totals.client + ' ₽ · наша закупка ' + internal.totals.our + ' ₽ · скидка ' + internal.totals.discount + ' ₽');
console.log('заказные: ' + kp.positions.filter((p) => p.lead_time > 0).map((p) => p.name + ' (' + p.lead_time + ' дн.)').join(', '));

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) { console.log('каталог прогона: ' + HUB); process.exit(1); }
fs.rmSync(HUB, { recursive: true, force: true });
console.log('виртуальный офис: 10 узлов, цепочка от Битрикса до письма, выпуск через шлюз');
