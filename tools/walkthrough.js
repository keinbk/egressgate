// Сквозной пример из жизни: смета проходит через шлюз и уходит клиенту.
//
//   node tools/walkthrough.js                                  на заглушке (проверка механизма)
//   node tools/walkthrough.js --smeta "Смета ....xlsx" [--act "Акт ....docx"]
//                                                              на настоящих документах
//
// Что показывает:
//   1. канал: письмо пришло в порт mail:сметы, маршрут взят у router.js
//   2. сырьё: prefilter отсеивает мусор до работы
//   3. без сертификата не выпускается             (код 4)
//   4. сертификат: проверки, хеш, срок, подпись
//   5. смета без подписи сметчика не выпускается  (код 10), потом подпись и выпуск
//   6. подмена файла после проверки               (код 5)
//   7. пломба: конверт открывает только получатель
//   8. письмо клиенту: тот же путь, рассылка через шину (без внешней почты)
//
// Всё происходит во временном каталоге: настоящие документы копируются и не меняются,
// наружу ничего не уходит — «отправка» здесь это проверка и запись в журнал.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// временный каталог примеров: рабочие data/ и certs/ не трогаем
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-walk-'));
const DATA = path.join(TMP, 'data');
const CERTS = path.join(TMP, 'certs');
const OUT = path.join(TMP, 'work');
process.env.EGRESSGATE_DATA = DATA;
process.env.EGRESSGATE_CERTS = CERTS;

const args = process.argv.slice(2);
function arg(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : '';
}
const REAL_SMETA = arg('--smeta');
const REAL_ACT = arg('--act');

function run(argv) {
  try {
    const out = execFileSync(process.execPath, argv, { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: process.env });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function step(n, title) {
  console.log('\n' + n + '. ' + title);
}

function say(text) {
  console.log('   ' + text);
}

function firstLine(out) {
  return (String(out).split('\n')[0] || '').trim();
}

let failures = 0;
function expect(name, ok, detail) {
  if (!ok) failures += 1;
  console.log('   ' + (ok ? '✓' : '✗') + ' ' + name + (detail ? ' — ' + detail : ''));
}

fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

console.log('Сквозной пример: смета проходит через шлюз');
console.log('рабочий каталог примера: ' + TMP);

run([path.join('tools', 'keys.js'), 'init']);

// 0. документ: настоящий (копия) или заглушка
// Проверки проекта (smeta_check, smeta_act_check) работают с JSON-сметой — тем форматом,
// что собирают агенты в песочнице. Настоящие xlsx-сметы проверяет рабочая система.
if (REAL_SMETA && !/\.json$/i.test(REAL_SMETA)) {
  console.log('Файл ' + path.basename(REAL_SMETA) + ' — не JSON-смета.');
  console.log('Проверки проекта рассчитаны на JSON-смету (формат песочницы);');
  console.log('настоящие xlsx-сметы проверяет smeta_check рабочей системы.');
  process.exit(2);
}
const smetaPath = path.join(OUT, REAL_SMETA ? path.basename(REAL_SMETA) : 'Смета 269Ч вентилятор.json');
if (REAL_SMETA) {
  fs.copyFileSync(REAL_SMETA, smetaPath);
  console.log('\nдокумент: настоящая смета (копия) — ' + path.basename(REAL_SMETA) + ' · ' + fs.statSync(smetaPath).size + ' Б');
} else {
  fs.writeFileSync(smetaPath, JSON.stringify({
    positions: [
      { kind: 'materials', name: 'Вентилятор канальный', unit: 'шт', qty: 2, cost: 10000, cost_sum: 20000, price: 14000, sum: 28000 },
      { kind: 'labor', name: 'Монтаж вентилятора', unit: 'шт', qty: 2, cost: 2500, cost_sum: 5000, price: 3500, sum: 7000 },
    ],
    totals: { materials_raw: 20000, labor: 5000, cost: 25000, contract: 35000, total: 35000 },
  }, null, 1), 'utf8');
  console.log('\nдокумент: заглушка — ' + path.basename(smetaPath) + ' (JSON-смета)');
}
// акт рядом со сметой: smeta_act_check сверяет позиции сметы с актом
const actPath = REAL_ACT ? path.join(OUT, path.basename(REAL_ACT)) : path.join(OUT, 'akt.txt');
if (REAL_ACT) {
  fs.copyFileSync(REAL_ACT, actPath);
  console.log('акт (копия): ' + path.basename(REAL_ACT) + ' · ' + fs.statSync(actPath).size + ' Б');
} else {
  fs.writeFileSync(actPath, 'Акт дефектации: вентилятор канальный — 2 шт; монтаж вентилятора.', 'utf8');
}

// 1. канал: письмо с вложением пришло в порт и получило маршрут
step(1, 'письмо пришло в канал mail:сметы');
const channel = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:estimates', '--text', 'нужна смета по акту 213-Н', '--file', smetaPath]);
say(firstLine(channel.out));
const routeLine = (channel.out.split('\n').find((l) => l.startsWith('маршрут:')) || '').trim();
if (routeLine) say(routeLine);
expect('порт принял письмо и знает маршрут', channel.code === 0 && /estimate/.test(channel.out), 'код ' + channel.code);

// 2. сырьё проверяется до работы
step(2, 'проверка сырья — prefilter');
const pre = run([path.join('tools', 'prefilter.js'), REAL_ACT || smetaPath]);
say('код ' + pre.code + ': ' + firstLine(pre.out));
expect('сырьё проходит фильтр', pre.code === 0, 'код ' + pre.code);

// 3. работа сделана, но наружу нельзя
step(3, 'результат готов, но без сертификата наружу нельзя');
const open = run([path.join('tools', 'firewall.js'), 'open', 'смета для клиента по акту 213-Н']);
const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1];
say(firstLine(open.out));
const early = run([path.join('tools', 'firewall.js'), 'send', flow]);
say('попытка отправить сразу: код ' + early.code + ' — ' + firstLine(early.out));
expect('без сертификата не выпущено', early.code === 4, 'код ' + early.code);

// владелец: ручные проверки (smeta_check и подобные) снимаются подписанным waive,
// иначе сертификат честно остаётся «не пройдено»
function ownerForDemo() {
  run([path.join('tools', 'roles.js'), 'add', 'owner', '--rights', 'danger:approve,files']);
  const o = run([path.join('tools', 'identity.js'), 'issue', 'Владелец демо', '--role', 'owner', '--days', '1']);
  const id = (o.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const crypto = require('crypto');
  const key = fs.readFileSync(path.join(DATA, 'identities', id + '.key'), 'utf8');
  return {
    id,
    sign: (m) => crypto.sign(null, Buffer.from(m, 'utf8'), crypto.createPrivateKey(key)).toString('base64'),
  };
}

function certifyWaived(flowId, target, owner, extra) {
  let c = run([path.join('tools', 'firewall.js'), 'certify', flowId, target].concat(extra || []));
  for (let i = 0; i < 5 && c.code !== 0; i += 1) {
    const pend = [...c.out.matchAll(/•\s+(\S+)\s+—\s+ручная проверка/g)].map((m) => m[1]);
    if (!pend.length) break;
    for (const ch of pend) {
      run([path.join('tools', 'firewall.js'), 'waive', flowId, ch, '--as', owner.id, '--proof', owner.sign('waive:' + flowId + ':' + ch)]);
    }
    c = run([path.join('tools', 'firewall.js'), 'certify', flowId, target].concat(extra || []));
  }
  return c;
}

// 4. проверка и сертификат
step(4, 'проверка и сертификат');
const demoOwner = ownerForDemo();
const asmCtx = run([path.join('tools', 'context.js'), 'assemble', 'смета для клиента по акту 213-Н']);
const ctxSnap = (asmCtx.out.match(/ctx-[\w-]+/) || [])[0];
const cert = certifyWaived(flow, smetaPath, demoOwner, ctxSnap ? ['--context', ctxSnap] : []);
say(firstLine(cert.out));
const certFile = path.join(CERTS, flow + '.json');
let certData = {};
try { certData = JSON.parse(fs.readFileSync(certFile, 'utf8')); } catch (e) {}
say('хеш ' + String(certData.hash).slice(0, 16) + '… · срок ' + certData.ttl_hours + ' ч · подпись ' + (certData.signature ? 'есть' : 'НЕТ'));
expect('сертификат выдан и подписан', cert.code === 0 && Boolean(certData.signature), 'код ' + cert.code);

// приватность: наружу уходит имя файла, а не путь по нашей машине
const certText = JSON.stringify(certData);
const privateRoots = [TMP, REAL_SMETA ? path.dirname(REAL_SMETA) : '', REAL_ACT ? path.dirname(REAL_ACT) : ''].filter(Boolean);
const leaks = privateRoots.some((p) => certText.includes(p));
expect('в сертификате нет локальных путей', !leaks, leaks ? 'путь попал' : 'только имя файла');

// 5. смету без подписи сметчика не выпускаем
step(5, 'смета без подписи сметчика не выпускается, потом подпись и выпуск');
const noSign = run([path.join('tools', 'firewall.js'), 'send', flow]);
say('до подписи: код ' + noSign.code + ' — ' + firstLine(noSign.out));
expect('смета без подписи не выпущена', noSign.code === 10, 'код ' + noSign.code);

const issue = run([path.join('tools', 'identity.js'), 'issue', 'Сметчик', '--role', 'estimator', '--rights', 'sign:estimates,files', '--days', '7']);
const signer = (issue.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
say('удостоверение сметчика: ' + (signer || '—'));
const signed = run([path.join('tools', 'sign.js'), 'sign', smetaPath, '--as', signer]);
say(firstLine(signed.out));
expect('файл подписан сметчиком', signed.code === 0, 'код ' + signed.code);

const sent = run([path.join('tools', 'firewall.js'), 'send', flow]);
say('после подписи: код ' + sent.code + ' — ' + firstLine(sent.out));
expect('подписанная смета выпущена', sent.code === 0, 'код ' + sent.code);

// 6. подмена после проверки
step(6, 'а если файл подменили после проверки');
const again = run([path.join('tools', 'firewall.js'), 'open', 'повторная отправка сметы']);
const flow2 = (again.out.match(/соединение (\w+) открыто/) || [])[1];
certifyWaived(flow2, smetaPath, demoOwner);
fs.appendFileSync(smetaPath, 'подмена после проверки', 'utf8');
const tampered = run([path.join('tools', 'firewall.js'), 'send', flow2]);
say('после подмены: код ' + tampered.code + ' — ' + firstLine(tampered.out));
expect('подмена поймана', tampered.code === 5, 'код ' + tampered.code);
if (REAL_SMETA) fs.copyFileSync(REAL_SMETA, smetaPath); else fs.writeFileSync(smetaPath, 'xlsx-заглушка: смета на 25 309,20', 'utf8');

// 7. пломба: конверт открывает только получатель
step(7, 'передача клиенту напрямую — пломба');
const client = run([path.join('tools', 'identity.js'), 'issue', 'Клиент', '--rights', 'files', '--days', '7']);
const clientId = (client.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
say('удостоверение клиента: ' + (clientId || '—'));
const sealed = run([path.join('tools', 'seal.js'), 'seal', smetaPath, '--to', clientId]);
say(firstLine(sealed.out));
const opened = run([path.join('tools', 'seal.js'), 'open', smetaPath + '.sealed', '--as', clientId, '--out', path.join(OUT, 'открыто.xlsx')]);
say(firstLine(opened.out));
expect('конверт открылся клиентским ключом', opened.code === 0, 'код ' + opened.code);

// 8. письмо клиенту: тот же путь, но без сметных требований; рассылка через шину
step(8, 'письмо клиенту: сертификат, выпуск и рассылка по подписке');
const letter = path.join(OUT, 'Письмо клиенту.txt');
fs.writeFileSync(letter, 'Добрый день. Направляем документы по объекту. С уважением, инженер.', 'utf8');
const openLetter = run([path.join('tools', 'firewall.js'), 'open', 'письмо клиенту с документами']);
const flowLetter = (openLetter.out.match(/соединение (\w+) открыто/) || [])[1];
certifyWaived(flowLetter, letter, demoOwner);
const sentLetter = run([path.join('tools', 'firewall.js'), 'send', flowLetter]);
say('письмо: код ' + sentLetter.code + ' — ' + firstLine(sentLetter.out));
expect('письмо выпущено', sentLetter.code === 0, 'код ' + sentLetter.code);

run([path.join('tools', 'bus.js'), 'subscribe', 'mail.отправлено', 'реестр', 'node tools/bus_echo.js реестр']);
const payload = path.join(OUT, 'событие.json');
fs.writeFileSync(payload, JSON.stringify({ letter: path.basename(letter), flow: flowLetter }), 'utf8');
const published = run([path.join('tools', 'bus.js'), 'publish', 'mail.отправлено', '--file', payload]);
say(firstLine(published.out));
expect('событие ушло подписчикам по подписке', published.code === 0, 'код ' + published.code);

console.log('\nИтог: ' + (failures ? failures + ' шагов не прошли' : 'все шаги прошли') + '.');
console.log('Ничего не отправлено наружу: проверка, подпись и журнал — локальные.');
console.log('Файлы примера: ' + OUT);
process.exit(failures ? 1 : 0);
