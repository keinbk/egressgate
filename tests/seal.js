// Проверка пломбы: конверт открывает только получатель, подделка видна.
//
//   node tests/seal.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'data', 'identities');
const DATA = path.join(ROOT, 'data');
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
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// чистое состояние
fs.mkdirSync(DIR, { recursive: true });
for (const f of fs.readdirSync(DIR)) {
  try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {}
}
for (const f of ['doc.txt', 'doc.txt.sealed', 'opened.txt']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}

run([path.join('tools', 'keys.js'), 'init']);

const a = run([path.join('tools', 'identity.js'), 'issue', 'Алиса', '--role', 'estimator', '--rights', 'estimates:write', '--days', '30']);
const idA = (a.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
const b = run([path.join('tools', 'identity.js'), 'issue', 'Борис', '--role', 'engineer', '--rights', 'acts:read', '--days', '30']);
const idB = (b.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
check('два удостоверения выданы', Boolean(idA && idB), idA + ' и ' + idB);

const doc = path.join(DATA, 'doc.txt');
fs.writeFileSync(doc, 'Смета: объект А, итого 25 309,20', 'utf8');

// 1. печать
const seal = run([path.join('tools', 'seal.js'), 'seal', doc, '--to', idA, '--from', idB]);
check('файл запечатан', seal.code === 0 && /запечатано/.test(seal.out), (seal.out.split('\n')[0] || '').slice(0, 40));

const sealedFile = doc + '.sealed';
const rawBytes = fs.readFileSync(sealedFile);
check('в конверте нет открытого текста', !rawBytes.includes(Buffer.from('25 309', 'utf8')), 'размер ' + fs.statSync(sealedFile).size + ' байт');

// 2. правильный получатель распечатывает
const openOk = run([path.join('tools', 'seal.js'), 'open', sealedFile, '--as', idA, '--out', path.join(DATA, 'opened.txt')]);
const text = fs.existsSync(path.join(DATA, 'opened.txt')) ? fs.readFileSync(path.join(DATA, 'opened.txt'), 'utf8') : '';
check('получатель распечатывает', openOk.code === 0 && text.includes('25 309'), (openOk.out.split('\n')[0] || '').slice(0, 40));

// 3. чужой ключ не подходит
const openWrong = run([path.join('tools', 'seal.js'), 'open', sealedFile, '--as', idB]);
check('чужой ключ не открывает', openWrong.code === 5 || openWrong.code === 4, 'код ' + openWrong.code);

// 4. подмена содержимого ломает расшифровку
const raw2 = fs.readFileSync(sealedFile);
const nl = raw2.indexOf(0x0a);
const tamperBuf = Buffer.from(raw2);
tamperBuf[nl + 5] = tamperBuf[nl + 5] ^ 0xff;
const tamperFile = path.join(DATA, 'tampered.sealed');
fs.writeFileSync(tamperFile, tamperBuf);
const openTamper = run([path.join('tools', 'seal.js'), 'open', tamperFile, '--as', idA, '--out', path.join(DATA, 'x.txt')]);
check('подмена содержимого не проходит', openTamper.code === 6 || openTamper.code === 5, 'код ' + openTamper.code);

// 5. подмена отправителя ломает подпись
const raw3 = fs.readFileSync(sealedFile);
const nl3 = raw3.indexOf(0x0a);
const head3 = JSON.parse(raw3.subarray(0, nl3).toString('utf8'));
head3.sender = { ...head3.sender, name: 'Поддельный' };
const forgedFile = path.join(DATA, 'forged.sealed');
fs.writeFileSync(forgedFile, Buffer.concat([Buffer.from(JSON.stringify(head3) + '\n', 'utf8'), raw3.subarray(nl3 + 1)]));
const openForged = run([path.join('tools', 'seal.js'), 'open', forgedFile, '--as', idA, '--out', path.join(DATA, 'y.txt')]);
check('подмена отправителя не проходит', openForged.code === 6, 'код ' + openForged.code);

// 6. служебная информация читается без ключа
const info = run([path.join('tools', 'seal.js'), 'info', sealedFile]);
check('info показывает получателя и отправителя', /кому:/.test(info.out) && /от кого:/.test(info.out), (info.out.split('\n')[1] || '').trim().slice(0, 40));

// уборка
for (const f of ['doc.txt', 'doc.txt.sealed', 'opened.txt', 'tampered.sealed', 'forged.sealed', 'x.txt', 'y.txt']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('пломба работает: читает только получатель, подделка видна');
