// Негативные проверки безопасности: то, что должно ЛОМАТЬСЯ.
//
//   node tests/security.js
//
// Проверяем не «работает», а «не обманешь»:
//   подмена публичного ключа, правка удостоверения, отзыв, истёкший срок,
//   просроченный сертификат, подмена записи в реестре, повтор конверта.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Свой каталог: негативные проверки не должны чистить настоящие data/ и certs/.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-security-'));
const CERTS = path.join(DATA, 'certs');
const KEYS = path.join(DATA, 'keys');
process.env.EGRESSGATE_DATA = DATA;
process.env.EGRESSGATE_CERTS = CERTS;
// signing читает каталог данных при импорте: подключаем после подмены
const signing = require(path.join(ROOT, 'tools', 'lib', 'signing'));
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// чистое состояние + маршрут с настоящей проверкой: сертификат без проверок не выдаётся
for (const d of [DATA, CERTS]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'sec', pattern: 'проверк|документ|сертификат|реестр', stream: 'udp', checks: ['command:node -e process.exit(0)'] }],
}, null, 1), 'utf8');
run([path.join('tools', 'keys.js'), 'init']);
const realPub = fs.readFileSync(path.join(KEYS, 'public.pem'), 'utf8');

function newFile(name, text) {
  const p = path.join(DATA, name);
  fs.writeFileSync(p, text, 'utf8');
  return p;
}

function certified(task, file) {
  const open = run([path.join('tools', 'firewall.js'), 'open', task]);
  const id = (open.out.match(/соединение (\w+) открыто/) || [])[1];
  run([path.join('tools', 'firewall.js'), 'certify', id, file]);
  return id;
}

// 1. подмена публичного ключа: сертификат подписан настоящим ключом, проверяем другим
{
  const doc = newFile('sec_doc1.txt', 'важный документ 1');
  const id = certified('проверка подмены ключа', doc);
  const other = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(KEYS, 'public.pem'), other.publicKey.export({ type: 'spki', format: 'pem' }));
  const r = run([path.join('tools', 'firewall.js'), 'send', id]);
  fs.writeFileSync(path.join(KEYS, 'public.pem'), realPub);
  check('подменённый публичный ключ ломает проверку', r.code === 6, 'код ' + r.code);
}

// 2. просроченный сертификат
{
  const doc = newFile('sec_doc2.txt', 'важный документ 2');
  const id = certified('проверка срока', doc);
  const f = path.join(CERTS, id + '.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  rec.created = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  delete rec.signature;
  rec.signature = signing.sign(rec);   // подписываем заново: проверяем срок, а не подпись
  fs.writeFileSync(f, JSON.stringify(rec, null, 1), 'utf8');
  const r = run([path.join('tools', 'firewall.js'), 'send', id]);
  check('просроченный сертификат не проходит', r.code === 5, 'код ' + r.code);
}

// 3. подмена файла после проверки
{
  const doc = newFile('sec_doc3.txt', 'важный документ 3');
  const id = certified('проверка подмены файла', doc);
  fs.writeFileSync(doc, 'подменённый документ 3', 'utf8');
  const r = run([path.join('tools', 'firewall.js'), 'send', id]);
  check('подмена файла после проверки ловится', r.code === 5, 'код ' + r.code);
}

// 4. подделка правки сертификата
{
  const doc = newFile('sec_doc4.txt', 'важный документ 4');
  const id = certified('проверка подделки', doc);
  const f = path.join(CERTS, id + '.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  rec.verdict = 'пройдено';
  rec.task = 'другая задача';
  fs.writeFileSync(f, JSON.stringify(rec, null, 1), 'utf8');
  const r = run([path.join('tools', 'firewall.js'), 'send', id]);
  check('правка сертификата ломает подпись', r.code === 6, 'код ' + r.code);
}

// 5. отзыв удостоверения: пломба больше не выдаётся
{
  const a = run([path.join('tools', 'identity.js'), 'issue', 'Отозванный', '--rights', 'files', '--days', '5']);
  const id = (a.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  run([path.join('tools', 'identity.js'), 'revoke', id]);
  const doc = newFile('sec_doc5.txt', 'документ для отозванного');
  const r = run([path.join('tools', 'seal.js'), 'seal', doc, '--to', id]);
  check('отозванному нельзя запечатать', r.code === 4, 'код ' + r.code);
  const show = run([path.join('tools', 'identity.js'), 'show', id]);
  check('отозванное удостоверение не действует', show.code === 5, 'код ' + show.code);
}

// 6. подмена прав в удостоверении
{
  const a = run([path.join('tools', 'identity.js'), 'issue', 'Хитрюга', '--rights', 'files', '--days', '5']);
  const id = (a.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const f = path.join(DATA, 'identities', id + '.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  rec.rights = [...rec.rights, 'danger:approve'];
  fs.writeFileSync(f, JSON.stringify(rec, null, 1), 'utf8');
  const show = run([path.join('tools', 'identity.js'), 'show', id]);
  check('дописанные права ломают подпись', show.code === 5, 'код ' + show.code);
}

// 7. подмена записи в реестре
{
  const doc = newFile('sec_doc7.txt', 'документ для реестра');
  const id = certified('реестровая проверка', doc);
  run([path.join('tools', 'registry.js'), 'add', doc, '--cert', path.join(CERTS, id + '.json')]);
  const before = run([path.join('tools', 'registry.js'), 'verify']);
  const regFile = path.join(DATA, 'registry.jsonl');
  if (fs.existsSync(regFile)) {
    const lines = fs.readFileSync(regFile, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean);
    if (lines.length) {
      lines[0].hash = 'deadbeef'.repeat(8);
      fs.writeFileSync(regFile, lines.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
    }
  }
  const after = run([path.join('tools', 'registry.js'), 'verify']);
  check('правка реестра обнаруживается', after.code !== before.code || /❌|ошибк|не сход/i.test(after.out),
    'код ' + after.code);
}

// 8. повтор конверта чужому ключу
{
  const a = run([path.join('tools', 'identity.js'), 'issue', 'Получатель', '--rights', 'files', '--days', '5']);
  const idA = (a.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const b = run([path.join('tools', 'identity.js'), 'issue', 'Чужой', '--rights', 'files', '--days', '5']);
  const idB = (b.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const doc = newFile('sec_doc8.txt', 'секрет для получателя');
  run([path.join('tools', 'seal.js'), 'seal', doc, '--to', idA, '--from', idB]);
  const r = run([path.join('tools', 'seal.js'), 'open', doc + '.sealed', '--as', idB]);
  check('чужой не открывает конверт', [4, 5, 6].includes(r.code), 'код ' + r.code);
}

// уборка
for (const f of fs.readdirSync(DATA)) {
  if (f.startsWith('sec_doc')) { try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {} }
}
try {
  for (const f of fs.readdirSync(path.join(DATA, 'identities'))) {
    try { fs.unlinkSync(path.join(DATA, 'identities', f)); } catch (e) {}
  }
} catch (e) {}
try { fs.unlinkSync(path.join(DATA, 'registry.jsonl')); } catch (e) {}

// 8. битое состояние не превращается в пустое (аудит 13.12.2026, #134):
// пишущие команды обязаны отказать, иначе первая же запись затрёт историю соединений
{
  const st = path.join(DATA, 'conntrack.json');
  const before = fs.existsSync(st) ? fs.readFileSync(st, 'utf8') : '';
  fs.writeFileSync(st, '{ состояние испорчено', 'utf8');
  const open = run([path.join('tools', 'firewall.js'), 'open', 'проверка битого состояния']);
  check('на битом состоянии пишущая команда отказывает (код 14)', open.code === 14, 'код ' + open.code);
  check('отказ объясняет, что состояние повреждено', /состояние .*повреждено|не читается/i.test(open.out), (open.out.split('\n')[0] || '').slice(0, 60));
  check('битый файл не перезаписан', fs.readFileSync(st, 'utf8') === '{ состояние испорчено', 'файл на месте');
  if (before) fs.writeFileSync(st, before, 'utf8'); else fs.unlinkSync(st);
}

// 9. получатель фиксируется в сертификате и проверяется при выпуске (#137)
{
  const doc = newFile('sec_doc9.txt', 'документ для получателя');
  const open = run([path.join('tools', 'firewall.js'), 'open', 'проверка получателя']);
  const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1];
  const c = run([path.join('tools', 'firewall.js'), 'certify', flow, doc, '--to', 'Клиент А']);
  const cert = JSON.parse(fs.readFileSync(path.join(CERTS, flow + '.json'), 'utf8'));
  check('получатель входит в подписанный сертификат', c.code === 0 && cert.recipient === 'Клиент А', String(cert.recipient || '—'));
  const wrong = run([path.join('tools', 'firewall.js'), 'send', flow, '--to', 'Клиент Б']);
  check('чужому получателю выпуск запрещён (код 15)', wrong.code === 15, 'код ' + wrong.code);
  const noTo = run([path.join('tools', 'firewall.js'), 'send', flow]);
  check('без получателя выпуск запрещён (код 15)', noTo.code === 15, 'код ' + noTo.code);
  const right = run([path.join('tools', 'firewall.js'), 'send', flow, '--to', 'Клиент А']);
  check('получателю по сертификату выпуск проходит', right.code === 0, 'код ' + right.code);

  // получатель, названный только в send, сертификат не получает
  const doc2 = newFile('sec_doc9b.txt', 'документ без получателя');
  const flow2 = certified('проверка получателя без него', doc2);
  const guess = run([path.join('tools', 'firewall.js'), 'send', flow2, '--to', 'Клиент Б']);
  check('получатель, названный в send, а не в certify — отказ (код 15)', guess.code === 15, 'код ' + guess.code);
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('негативные проверки проходят: обмануть систему не выходит');
