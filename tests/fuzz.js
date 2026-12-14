// Фаззинг парсеров: случайный и испорченный ввод не должен ломать систему.
//
//   node tests/fuzz.js
//
// Идея: любой внешний артефакт (конверт, сертификат, аренда, запись реестра) может быть
// испорчен или подделан. Правильное поведение — отказ с кодом, а не падение и не «прошло».
// Генератор детерминированный: одинаковый seed даёт одинаковые проверки.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const signing = require(path.join(__dirname, '..', 'tools', 'lib', 'signing'));

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const SIGS = path.join(DATA, 'signatures');
const CERTS = path.join(ROOT, 'certs');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// детерминированный псевдослучайный генератор
let seed = 20261209;
function rnd() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
function bytes(n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = Math.floor(rnd() * 256);
  return b;
}
function pick(arr) {
  return arr[Math.floor(rnd() * arr.length)];
}

function crashed(r) {
  return /Error|Exception|TypeError|ReferenceError|at .*\.js:\d+/.test(r.out) && r.code !== 0 && !/ОТКАЗ|не является|не читается|нет сертификата|нет удостоверения/i.test(r.out);
}

fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(DIR, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });
for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
for (const f of fs.readdirSync(CERTS)) { try { fs.unlinkSync(path.join(CERTS, f)); } catch (e) {} }
try { fs.rmSync(SIGS, { recursive: true, force: true }); } catch (e) {}
run([path.join('tools', 'keys.js'), 'init']);

// 1. мусор вместо конверта: разные размеры и формы
{
  let bad = 0;
  let crashes = 0;
  const shapes = [0, 1, 7, 64, 1024, 65536];
  for (const size of shapes) {
    const f = path.join(DATA, '_fuzz_env.bin');
    fs.writeFileSync(f, bytes(size));
    const r = run([path.join('tools', 'seal.js'), 'open', f, '--as', 'p000000']);
    if (r.code !== 0) bad++;
    if (crashed(r)) crashes++;
    fs.unlinkSync(f);
  }
  check('мусор вместо конверта отклоняется', bad === shapes.length, bad + ' из ' + shapes.length);
  check('на мусоре нет падений', crashes === 0, crashes + ' падений');
}

// 2. испорченный валидный конверт: по одному байту в заголовке и в теле
{
  const issued = run([path.join('tools', 'identity.js'), 'issue', 'Фаззинг', '--rights', 'files', '--days', '3']);
  const pid = (issued.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const doc = path.join(DATA, '_fuzz_doc.txt');
  fs.writeFileSync(doc, 'секрет для фаззинга', 'utf8');
  run([path.join('tools', 'seal.js'), 'seal', doc, '--to', pid]);
  const envelope = doc + '.sealed';
  const original = fs.readFileSync(envelope);
  const headerEnd = original.indexOf(0x0a);

  // позиции фиксированы и покрывают оба региона: заголовок и шифротекст
  const positions = [];
  for (let i = 1; i < headerEnd; i += 37) positions.push(i);
  for (let i = headerEnd + 1; i < original.length; i += 11) positions.push(i);

  let openedBytes = [];
  let crashes = 0;
  for (const pos of positions) {
    const copy = Buffer.from(original);
    copy[pos] = copy[pos] ^ 0xff;
    fs.writeFileSync(envelope, copy);
    const r = run([path.join('tools', 'seal.js'), 'open', envelope, '--as', pid]);
    if (r.code === 0) openedBytes.push(pos < headerEnd ? 'header:' + pos : 'body:' + pos);
    if (crashed(r)) crashes++;
  }
  check('испорченный конверт не открывается', openedBytes.length === 0,
    openedBytes.length ? 'открылись: ' + openedBytes.slice(0, 5).join(', ') : positions.length + ' мутаций отклонены');
  check('на испорченных конвертах нет падений', crashes === 0, crashes + ' падений');

  fs.writeFileSync(envelope, original);
  for (const f of [doc, envelope]) { try { fs.unlinkSync(f); } catch (e) {} }
  for (const f of fs.readdirSync(DIR)) { if (f.startsWith(pid)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} } }
}

// 3. испорченный сертификат: подпись должна не сойтись
{
  // роль создаём до выдачи: права попадают в подписанную запись удостоверения
  // (проверка при подписи берёт права оттуда, а не из roles.json — аудит 13.12.2026)
  run([path.join('tools', 'roles.js'), 'add', 'smetchik', '--rights', 'sign:estimates,files,estimates:write']);
  const a = run([path.join('tools', 'identity.js'), 'issue', 'Подписант', '--role', 'smetchik', '--days', '3']);
  const signerId = (a.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];

  const doc = path.join(DATA, '_fuzz_estimate.xlsx');
  fs.writeFileSync(doc, 'смета, итого 1,00', 'utf8');
  run([path.join('tools', 'sign.js'), 'sign', doc, '--as', signerId]);

  const hash = crypto.createHash('sha256').update(fs.readFileSync(doc)).digest('hex');
  const sigPath = path.join(SIGS, hash + '.json');
  const good = JSON.parse(fs.readFileSync(sigPath, 'utf8'));

  const mutations = ['by', 'role', 'at', 'hash', 'purpose', 'signature'];
  let accepted = 0;
  for (const field of mutations) {
    const bad = { ...good };
    if (field === 'signature') bad.signature = Buffer.from(bytes(64)).toString('base64');
    else bad[field] = String(bad[field]) + 'X';
    fs.writeFileSync(sigPath, JSON.stringify(bad), 'utf8');
    const r = run([path.join('tools', 'sign.js'), 'verify', doc]);
    if (r.code === 0) accepted++;
  }
  fs.writeFileSync(sigPath, JSON.stringify(good, null, 1), 'utf8');

  check('испорченная подпись сметы не проходит', accepted === 0, accepted + ' из ' + mutations.length + ' приняты');
  try { fs.rmSync(SIGS, { recursive: true, force: true }); } catch (e) {}
  try { fs.unlinkSync(doc); } catch (e) {}
}

// 4. испорченная аренда: подпись сервиса должна не сойтись
{
  const lease = {
    id: 'pffffff', name: 'Фаззинг', role: 'engineer',
    rights: ['files'], issued: new Date().toISOString(),
    expires: new Date(Date.now() + 3600000).toISOString(), hours: 72,
  };
  lease.signature = signing.sign(lease);

  let accepted = 0;
  for (const field of ['rights', 'role', 'expires', 'id', 'hours']) {
    const bad = JSON.parse(JSON.stringify(lease));
    if (field === 'rights') bad.rights = ['admin'];
    else bad[field] = String(bad[field]) + 'X';
    const copy = { ...bad };
    const sig = copy.signature;
    delete copy.signature;
    if (signing.verify(copy, sig)) accepted++;
  }
  check('испорченная аренда не проходит проверку', accepted === 0, accepted + ' из 5 приняты');
}

// 5. битые записи реестра: verify не должен падать
{
  const reg = path.join(DATA, 'registry.jsonl');
  const rows = [
    '{"file":"a.txt","path":"data/a.txt","hash":"x","cert":"none.json"}',
    '{ это не json',
    '{"file":null,"path":null,"hash":null,"cert":null}',
    '{"file":"b.txt","path":"../../etc/passwd","hash":"x","cert":"../../x"}',
  ];
  fs.writeFileSync(reg, rows.join('\n') + '\n', 'utf8');
  const r = run([path.join('tools', 'registry.js'), 'verify']);
  check('битый реестр обрабатывается без падения', !crashed(r), 'код ' + r.code);
  check('подозрительная запись помечается', /✗|битых: [1-9]/.test(r.out), (r.out.split('\n').pop() || '').slice(0, 60));
  try { fs.unlinkSync(reg); } catch (e) {}
}

// 6. мусор в удостоверении
{
  const f = path.join(DIR, 'pdead01.json');
  fs.writeFileSync(f, JSON.stringify({ id: 'pdead01' }), 'utf8');
  const r = run([path.join('tools', 'identity.js'), 'show', 'pdead01']);
  check('удостоверение без подписи не действует', r.code === 5 && /НЕ действует/.test(r.out), 'код ' + r.code);
  try { fs.unlinkSync(f); } catch (e) {}
}

// уборка
for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
for (const f of fs.readdirSync(CERTS)) { try { fs.unlinkSync(path.join(CERTS, f)); } catch (e) {} }
for (const f of ['roles.json', '_fuzz_env.bin', '_fuzz_doc.txt']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('фаззинг парсеров: испорченный ввод даёт отказ, а не падение');
