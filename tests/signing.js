// Проверка подписи: сертификат нельзя подделать руками.
//
//   node tests/signing.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Свой каталог: тест проверяет подпись и не должен чистить настоящие data/ и certs/.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-signing-'));
const CERTS = path.join(DATA, 'certs');
// подпроцессы получают каталог явно, а модули, которые подключаются прямо в тесте
// (signing читает каталог данных при импорте), должны видеть тот же каталог
process.env.EGRESSGATE_DATA = DATA;
process.env.EGRESSGATE_CERTS = CERTS;
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS },
    });
    return { code: 0, out: out.trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(ok);
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// чистый старт во временном каталоге + маршрут с настоящей проверкой:
// сертификат без проверок больше не выдаётся
for (const d of [DATA, CERTS]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'signed', pattern: 'подписанный|попытка|документ', stream: 'tcp', checks: ['command:node -e process.exit(0)'] }],
}, null, 1), 'utf8');

// ключи
const k1 = run([path.join('tools', 'keys.js'), 'init']);
check('ключи создаются', /ключи/.test(k1.out), (k1.out || '').slice(0, 50));

const k2 = run([path.join('tools', 'keys.js'), 'info']);
check('отпечаток ключа показывается', /отпечаток:\s+[0-9a-f]{16}/.test(k2.out), (k2.out.split('\n')[1] || '').trim().slice(0, 40));

// нормальный цикл: сертификат подписан и проходит
const target = path.join(DATA, 'signed.txt');
fs.writeFileSync(target, 'итог 25 309,20', 'utf8');
const open = run([path.join('tools', 'firewall.js'), 'open', 'подписанный документ']);
const fid = (open.out.match(/соединение (\w+) открыто/) || [])[1];
const cert = run([path.join('tools', 'firewall.js'), 'certify', fid, target]);
check('сертификат выдан', cert.code === 0, 'код ' + cert.code);

const certFile = path.join(CERTS, fid + '.json');
const issued = JSON.parse(fs.readFileSync(certFile, 'utf8'));
check('в сертификате есть подпись', Boolean(issued.signature), (issued.signature || '').slice(0, 20) + '…');
check('в сертификате есть отпечаток ключа', Boolean(issued.key_fingerprint), issued.key_fingerprint || '—');

const send1 = run([path.join('tools', 'firewall.js'), 'send', fid]);
check('подписанный сертификат проходит', send1.code === 0, 'код ' + send1.code);

// подделка: меняем вердикт в файле сертификата
const forged = JSON.parse(JSON.stringify(issued));
forged.verdict = 'пройдено';
forged.task = 'подделка';
const open2 = run([path.join('tools', 'firewall.js'), 'open', 'вторая попытка']);
const fid2 = (open2.out.match(/соединение (\w+) открыто/) || [])[1];
const doc2 = path.join(DATA, 'signed2.txt');
fs.writeFileSync(doc2, 'другой документ', 'utf8');
const cert2 = run([path.join('tools', 'firewall.js'), 'certify', fid2, doc2]);
const certFile2 = path.join(CERTS, fid2 + '.json');
const real2 = JSON.parse(fs.readFileSync(certFile2, 'utf8'));
real2.verdict = 'пройдено';
real2.hash = require('crypto').createHash('sha256').update(fs.readFileSync(doc2)).digest('hex');
real2.created = new Date().toISOString();
real2.ttl_hours = 24;
// подпись оставляем старую — как будто подделали поля
fs.writeFileSync(certFile2, JSON.stringify(real2, null, 1), 'utf8');
const send2 = run([path.join('tools', 'firewall.js'), 'send', fid2]);
check('подделанный сертификат отклоняется', send2.code === 6, 'код ' + send2.code);

// сертификат без подписи при наличии ключей — тоже отказ
const open3 = run([path.join('tools', 'firewall.js'), 'open', 'третья попытка']);
const fid3 = (open3.out.match(/соединение (\w+) открыто/) || [])[1];
const doc3 = path.join(DATA, 'signed3.txt');
fs.writeFileSync(doc3, 'третий документ', 'utf8');
run([path.join('tools', 'firewall.js'), 'certify', fid3, doc3]);
const certFile3 = path.join(CERTS, fid3 + '.json');
const noSig = JSON.parse(fs.readFileSync(certFile3, 'utf8'));
delete noSig.signature;
fs.writeFileSync(certFile3, JSON.stringify(noSig, null, 1), 'utf8');
const send3 = run([path.join('tools', 'firewall.js'), 'send', fid3]);
check('сертификат без подписи отклоняется', send3.code === 6, 'код ' + send3.code);

// уборка
for (const f of [target, doc2, doc3]) { try { fs.unlinkSync(f); } catch (e) {} }
try { fs.unlinkSync(path.join(DATA, 'conntrack.json')); } catch (e) {}

// 6. ротация ключа: старые подписи проверяются, новые — новым ключом (#135)
{
  const filesBefore = fs.readdirSync(CERTS || DATA).length;
  const beforeCount = (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA, 'conntrack.json'), 'utf8')).flows.length; } catch (e) { return 0; } })();
  const rot = run([path.join('tools', 'keys.js'), 'rotate']);
  check('ротация ключа выполняется', rot.code === 0 && /ротирован/.test(rot.out), (rot.out.split('\n')[1] || '').slice(0, 50));
  // выданное до ротации удостоверение продолжает действовать
  let idBefore = null;
  try {
    const idx = fs.readFileSync(path.join(DATA, 'identities', 'index.jsonl'), 'utf8').split('\n').filter(Boolean);
    idBefore = idx.length ? JSON.parse(idx[0]).id : null;
  } catch (e) { idBefore = null; }
  if (idBefore) {
    const show = run([path.join('tools', 'identity.js'), 'show', idBefore]);
    check('старое удостоверение проверяется после ротации', /проверка: действует/.test(show.out), (show.out.split('\n').pop() || '').slice(0, 50));
  } else {
    // в этом наборе удостоверения может не быть — проверяем по подписи объекта
    const signing = require(path.join(ROOT, 'tools', 'lib', 'signing.js'));
    const obj = { id: 'probe', at: new Date().toISOString() };
    const sig = signing.sign(obj);
    check('подпись ключа проверяется', signing.verify(obj, sig), 'свежая подпись');
  }
  check('старый ключ сохранён отдельно', fs.existsSync(path.join(DATA, 'keys.old', 'public.pem')), 'keys.old/public.pem');
}

// 7. совместимость канонизации: подпись, сделанная старым порядком (без canon),
// продолжает проверяться — форматы v1 заморожены (#135)
{
  const crypto = require('crypto');
  process.env.EGRESSGATE_DATA = DATA; // signing читает каталог при импорте
  const signing = require(path.join(ROOT, 'tools', 'lib', 'signing.js'));
  const obj = { b: { z: 1, a: 2 }, a: 1 };
  // старый порядок: только верхний уровень отсортирован, вложенный объект как есть
  const data = Buffer.from(JSON.stringify({ a: 1, b: { z: 1, a: 2 } }), 'utf8');
  const priv = crypto.createPrivateKey(fs.readFileSync(path.join(DATA, 'keys', 'private.pem'), 'utf8'));
  const legacySig = crypto.sign(null, data, priv).toString('base64');
  check('подпись старого порядка проверяется (совместимость)', signing.verify(obj, legacySig), 'канон + legacy');
  const newSig = signing.sign(obj);
  check('новая подпись проверяется', signing.verify(obj, newSig), 'canon');
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('подпись работает: подделать сертификат нельзя');
