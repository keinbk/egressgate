// Проверка реестра артефактов: без сертификата не принимаем, подмену видим.
//
//   node tests/registry.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const CERTS = path.join(ROOT, 'certs');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out: out.trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(ok);
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// чистый старт
for (const d of [DATA, CERTS]) {
  fs.mkdirSync(d, { recursive: true });
}
for (const f of ['registry.jsonl']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}

const doc = path.join(DATA, 'artifact.txt');
fs.writeFileSync(doc, 'estimate, version 1', 'utf8');

// 1. без сертификата — отказ
const r1 = run([path.join('tools', 'registry.js'), 'add', doc]);
check('без сертификата в реестр не пускает', r1.code === 4, 'код ' + r1.code);

// 2. сертификат «не пройдено» — отказ
const badCert = path.join(CERTS, 'test_bad.json');
fs.writeFileSync(badCert, JSON.stringify({ file: doc, hash: sha(doc), verdict: 'не пройдено', created: new Date().toISOString(), ttl_hours: 24 }), 'utf8');
const r2 = run([path.join('tools', 'registry.js'), 'add', doc, '--cert', badCert]);
check('сертификат «не пройдено» не принимается', r2.code === 4, 'код ' + r2.code);

// 3. просроченный сертификат — отказ
const oldCert = path.join(CERTS, 'test_old.json');
fs.writeFileSync(oldCert, JSON.stringify({
  file: doc, hash: sha(doc), verdict: 'пройдено',
  created: new Date(Date.now() - 48 * 3600000).toISOString(), ttl_hours: 24,
}), 'utf8');
const r3 = run([path.join('tools', 'registry.js'), 'add', doc, '--cert', oldCert]);
check('просроченный сертификат не принимается', r3.code === 5, 'код ' + r3.code);

// 4. нормальный сертификат — принимается
const goodCert = path.join(CERTS, 'test_good.json');
fs.writeFileSync(goodCert, JSON.stringify({
  file: doc, hash: sha(doc), verdict: 'пройдено',
  created: new Date().toISOString(), ttl_hours: 24,
}), 'utf8');
const r4 = run([path.join('tools', 'registry.js'), 'add', doc, '--cert', goodCert, '--meta', '{"kind":"estimate"}']);
check('с валидным сертификатом запись принимается', r4.code === 0, (r4.out || '').slice(0, 60));

// 5. запись видна в списке
const r5 = run([path.join('tools', 'registry.js'), 'list', '--kind', 'estimate']);
check('запись видна в списке', /записей: 1/.test(r5.out), (r5.out.split('\n')[0] || '').trim());

// 6. verify после подмены файла ловит изменение
fs.writeFileSync(doc, 'estimate, version 2 — подменили', 'utf8');
const r6 = run([path.join('tools', 'registry.js'), 'verify']);
check('verify замечает подмену файла', r6.code === 5 && /подменён/.test(r6.out), (r6.out.split('\n').slice(-2).join(' ') || '').slice(0, 70));

// 7. хеш не совпадает при добавлении — отказ
const r7 = run([path.join('tools', 'registry.js'), 'add', doc, '--cert', goodCert]);
check('добавление изменившегося файла отклоняется', r7.code === 5, 'код ' + r7.code);

// уборка
try { fs.unlinkSync(doc); } catch (e) {}
for (const f of ['test_bad.json', 'test_old.json', 'test_good.json']) {
  try { fs.unlinkSync(path.join(CERTS, f)); } catch (e) {}
}
try { fs.unlinkSync(path.join(DATA, 'registry.jsonl')); } catch (e) {}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('реестр работает: только сертифицированное, подмена видна');
