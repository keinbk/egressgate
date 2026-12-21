// Босс ↔ Компаньон: один разговор, в котором важное становится памятью,
// память — контекстом, а результат — выпущенным документом.
//
//   node tools/companion.js
//
// Всё на временных файлах: реальные data/ и certs/ не трогаются, наружу ничего
// не уходит. Сценарий показывает: remember → контекст → шлюз → подпись → выпуск.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-comp-'));
const DATA = path.join(TMP, 'data');
const CERTS = path.join(TMP, 'certs');
const OUT = path.join(TMP, 'work');
process.env.EGRESSGATE_DATA = DATA;
process.env.EGRESSGATE_CERTS = CERTS;

function run(args) {
  try {
    return { code: 0, out: String(execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: process.env,
    }) || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function first(out) { return (String(out).split('\n')[0] || '').trim(); }
function line(out, re) { return (String(out).split('\n').find((l) => re.test(l)) || '').trim(); }
function boss(text) { console.log('\nБосс:      ' + text); }
function companion(text) { console.log('Компаньон: ' + text); }
function gate(text) { console.log('  шлюз:    ' + text); }
let failures = 0;
function need(name, ok, detail) {
  if (!ok) failures += 1;
  console.log('  ' + (ok ? '✓' : '✗') + ' ' + name + (detail ? ' — ' + detail : ''));
}

fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
run([path.join('tools', 'keys.js'), 'init']);

console.log('Сцена «Босс ↔ Компаньон»: один разговор о важном');
console.log('Временный каталог: ' + TMP);

// 1. Босс отмечает важное — это уже не догадка, а verified-знание.
boss('Запомни: по клиенту «А» смета уходит только после подписанного акта; наценка 1.4.');
const rem = run([
  path.join('tools', 'remember.js'), 'add',
  '--title', 'Клиент А: смета только после акта',
  '--text', 'Смету для клиента А выпускаем только после подписанного акта; наценка 1.4.',
  '--source', 'разговор с Боссом', '--by', 'owner', '--json',
]);
let rec = null;
try { rec = JSON.parse(rem.out); } catch (e) {}
const remembered = rem.code === 0 && rec && rec.ok && rec.trust === 'verified';
companion(remembered
  ? 'Помню. Адрес ' + rec.address + ', теги ' + rec.tags.join(', ') + ' → маршруты ' +
    rec.routes.join(', ') + ', MAC ' + rec.mac + '. Запись verified до ' + rec.valid_until + '.'
  : 'Не смог запомнить: ' + first(rem.out));
need('важное сохранено с адресом, тегами и ARP', remembered, remembered ? rec.id : first(rem.out));

// 2. Следующая задача приходит через день — в контексте уже есть это правило.
boss('Собери смету для клиента А по акту и отправь.');
const ctxOut = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету для клиента А по акту']);
const ctxLine = line(ctxOut.out, /^Маршрут:/);
const ctxId = (ctxOut.out.match(/ctx-[0-9a-z-]+/i) || [])[0] || '';
const inContext = rem.code === 0 && ctxOut.out.includes('Клиент А: смета только после акта');
companion('Маршрут ' + (ctxLine.replace(/^Маршрут:\s*/, '') || '—') +
  '. В контексте — твоё правило и проверки smeta_check, smeta_act_check. Снимок ' + (ctxId || '—') + '.');
need('правило Босса попало в контекст задачи', inContext && Boolean(ctxId), ctxId || first(ctxOut.out));

// 3. Демо-смета: настоящие данные не нужны, проверки работают на JSON-формате.
const smeta = {
  positions: [
    { kind: 'materials', name: 'Вентилятор канальный', unit: 'шт', qty: 2, cost: 10000, cost_sum: 20000, price: 14000, sum: 28000 },
    { kind: 'labor', name: 'Монтаж вентилятора', unit: 'шт', qty: 2, cost: 2500, cost_sum: 5000, price: 3500, sum: 7000 },
  ],
  totals: { materials_raw: 20000, labor: 5000, cost: 25000, contract: 35000, total: 35000 },
};
const smetaPath = path.join(OUT, 'Смета для клиента А.json');
fs.writeFileSync(smetaPath, JSON.stringify(smeta, null, 1), 'utf8');
fs.writeFileSync(path.join(OUT, 'akt.txt'), 'Акт дефектации: вентилятор канальный — 2 шт; монтаж вентилятора.', 'utf8');

const open = run([path.join('tools', 'firewall.js'), 'open', 'смета для клиента А']);
const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1] || '';
need('смета открыта как поток', open.code === 0 && Boolean(flow), flow || first(open.out));

const early = run([path.join('tools', 'firewall.js'), 'send', flow]);
gate(first(early.out));
companion('Без сертификата наружу нельзя — шлюз ответил кодом ' + early.code + '. Сначала проверки.');
need('без сертификата выпуск закрыт', early.code === 4, 'код ' + early.code);

const cert = run([path.join('tools', 'firewall.js'), 'certify', flow, smetaPath, '--context', ctxId]);
const checks = cert.out.split('\n').filter((l) => /✅/.test(l)).map((l) => l.trim());
companion('Проверяю: ' + (checks.length ? checks.join(' · ') : first(cert.out)) +
  '. ' + (cert.code === 0 ? 'Сертификат выдан' : 'Сертификат не выдан') + '.');
need('сертификат выдан после проверок', cert.code === 0 && /пройдено/.test(cert.out), first(cert.out));

const noSign = run([path.join('tools', 'firewall.js'), 'send', flow]);
gate(first(noSign.out));
companion('Всё ещё нельзя: смете нужна подпись сметчика — код ' + noSign.code + '.');
need('без подписи сметчика выпуск закрыт', noSign.code === 10, 'код ' + noSign.code);

const issue = run([path.join('tools', 'identity.js'), 'issue', 'Сметчик (демо)', '--role', 'estimator', '--rights', 'sign:estimates,files', '--days', '7']);
const signer = (issue.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1] || '';
const signed = run([path.join('tools', 'sign.js'), 'sign', smetaPath, '--as', signer]);
companion('Сметчик подписал (демо-удостоверение ' + (signer || '—') + ').');
need('смета подписана сметчиком', signed.code === 0 && Boolean(signer), first(signed.out));

const sent = run([path.join('tools', 'firewall.js'), 'send', flow]);
gate(first(sent.out));
companion(sent.code === 0
  ? 'Документ выпущен: шлюз пропустил его по сертификату, снимку и подписи.'
  : 'Выпуск не прошёл: ' + first(sent.out));
need('подписанная смета выпущена', sent.code === 0, 'код ' + sent.code);

// 4. На вопрос «почему?» отвечает не модель, а доказательства.
let certData = {};
try { certData = JSON.parse(fs.readFileSync(path.join(CERTS, flow + '.json'), 'utf8')); } catch (e) {}
boss('Почему ты уверен, что можно было отправлять?');
companion('Вот доказательства: снимок ' + (ctxId || '—') + ', сертификат ' + flow +
  ', хеш ' + String(certData.hash || '').slice(0, 16) + '…, подпись сметчика ' + (signer || '—') + '.');
need('есть снимок и сертификат для ответа', Boolean(ctxId) && Boolean(certData.hash));

console.log('\n' + (failures ? 'Сцена не прошла: ' + failures + ' проверок упало.' : 'Сцена прошла: Босс говорил смыслом, Компаньон держал память, маршрут, контекст и шлюз.'));
console.log('Наружу ничего не отправлено: всё происходило во временном каталоге ' + TMP + '.');
process.exit(failures ? 1 : 0);
