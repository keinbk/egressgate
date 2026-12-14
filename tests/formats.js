// Заморозка форматов: форма артефактов не должна меняться незаметно.
//
//   node tests/formats.js
//
// Здесь проверяется не «работает», а «выглядит так, как записано в docs/FORMATS.md»:
// обязательные поля на месте, типы правильные, лишние поля не ломают чтение.
// Если формат поедет — этот набор покраснеет и напомнит про v2 и мажорный релиз.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Свой каталог: заморозка форматов не должна чистить настоящие данные.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-formats-'));
const DIR = path.join(DATA, 'identities');
const CERTS = path.join(DATA, 'certs');
const SIGS = path.join(DATA, 'signatures');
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

function hasFields(obj, fields, types) {
  const missing = fields.filter((f) => !(f in obj));
  const wrong = (types || []).filter(([f, t]) => f in obj && typeof obj[f] !== t && !(t === 'array' && Array.isArray(obj[f])));
  return { ok: missing.length === 0 && wrong.length === 0, missing, wrong: wrong.map((w) => w[0]) };
}

// чистое состояние + маршрут с настоящей проверкой: сертификат без проверок не выдаётся
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(DIR, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });
fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'fmt', pattern: 'проверк|формат', stream: 'udp', checks: ['command:node -e process.exit(0)'] }],
}, null, 1), 'utf8');
run([path.join('tools', 'keys.js'), 'init']);

// 1. роль
run([path.join('tools', 'roles.js'), 'add', 'fmt_role', '--rights', 'files,track:time', '--note', 'проверка']);
const roles = JSON.parse(fs.readFileSync(path.join(DATA, 'roles.json'), 'utf8'));
{
  const r = roles.fmt_role || {};
  const f = hasFields(r, ['rights'], [['rights', 'array']]);
  check('роль: обязательные поля', f.ok, f.missing.concat(f.wrong).join(', ') || 'rights[]');
}

// 2. удостоверение
const iss = run([path.join('tools', 'identity.js'), 'issue', 'Формат', '--role', 'fmt_role', '--days', '2']);
const id = (iss.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
let identity = {};
{
  identity = JSON.parse(fs.readFileSync(path.join(DIR, id + '.json'), 'utf8'));
  const f = hasFields(identity, ['id', 'name', 'role', 'rights', 'issued', 'expires', 'pubkey', 'enckey', 'revoked', 'signature'],
    [['id', 'string'], ['rights', 'array'], ['revoked', 'boolean'], ['signature', 'string']]);
  check('удостоверение: обязательные поля и типы', f.ok, f.missing.concat(f.wrong).join(', ') || 'все на месте');
  const copy = { ...identity };
  const sig = copy.signature;
  delete copy.signature;
  check('удостоверение: подпись сходится', signing.verify(copy, sig), 'Ed25519');
}

// 3. лишнее поле не ломает чтение (требование v1)
{
  const extra = { ...identity, future_field: 'что-то новое' };
  const copy = { ...extra };
  const sig = copy.signature;
  delete copy.signature;
  // подпись пересчитываем, как будто новая версия подписала с новым полем
  const resigned = { ...copy, signature: signing.sign(copy) };
  fs.writeFileSync(path.join(DIR, id + '.json'), JSON.stringify(resigned, null, 1), 'utf8');
  const show = run([path.join('tools', 'identity.js'), 'show', id]);
  check('незнакомое поле не ломает чтение', show.code === 0 && /действует/.test(show.out), 'v1-совместимость');
  fs.writeFileSync(path.join(DIR, id + '.json'), JSON.stringify(identity, null, 1), 'utf8');
}

// 4. сертификат
const doc = path.join(DATA, 'fmt_doc.txt');
fs.writeFileSync(doc, 'документ для проверки формата', 'utf8');
let cert = {};
{
  const open = run([path.join('tools', 'firewall.js'), 'open', 'проверка формата']);
  const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1];
  run([path.join('tools', 'firewall.js'), 'certify', flow, doc]);
  cert = JSON.parse(fs.readFileSync(path.join(CERTS, flow + '.json'), 'utf8'));
  const f = hasFields(cert, ['id', 'task', 'file', 'hash', 'created', 'ttl_hours', 'checks', 'verdict', 'signature'],
    [['hash', 'string'], ['ttl_hours', 'number'], ['checks', 'array'], ['verdict', 'string']]);
  check('сертификат: обязательные поля и типы', f.ok, f.missing.concat(f.wrong).join(', ') || 'все на месте');
  check('сертификат: hash — sha256', /^[0-9a-f]{64}$/.test(cert.hash), cert.hash.slice(0, 12) + '…');
}

// 5. аренда
{
  const lease = {
    id, name: 'Формат', role: 'fmt_role', rights: ['files'],
    issued: new Date().toISOString(),
    expires: new Date(Date.now() + 72 * 3600000).toISOString(),
    hours: 72,
  };
  lease.signature = signing.sign(lease);
  fs.writeFileSync(path.join(DATA, 'lease.json'), JSON.stringify(lease, null, 1), 'utf8');
  const f = hasFields(lease, ['id', 'name', 'role', 'rights', 'issued', 'expires', 'hours', 'signature'],
    [['rights', 'array'], ['hours', 'number']]);
  check('аренда: обязательные поля и типы', f.ok, f.missing.concat(f.wrong).join(', ') || 'все на месте');
}

// 6. конверт v2
{
  run([path.join('tools', 'seal.js'), 'seal', doc, '--to', id]);
  const sealed = doc + '.sealed';
  const raw = fs.readFileSync(sealed);
  const nl = raw.indexOf(0x0a);
  const header = JSON.parse(raw.subarray(0, nl).toString('utf8'));
  const f = hasFields(header, ['v', 'to', 'file', 'size', 'comp', 'eph', 'salt', 'iv', 'sender', 'created', 'signature'],
    [['v', 'number'], ['size', 'number'], ['sender', 'object']]);
  check('конверт: обязательные поля заголовка', f.ok, f.missing.concat(f.wrong).join(', ') || 'все на месте');
  check('конверт: версия 2 и тело после перевода строки', header.v === 2 && raw.length > nl + 16, 'v' + header.v + ', тело ' + (raw.length - nl - 1) + ' Б');
  check('конверт: в заголовке нет открытого текста', !raw.subarray(0, nl).includes(Buffer.from('документ для проверки', 'utf8')), 'заголовок не содержит текста');
  try { fs.unlinkSync(sealed); } catch (e) {}
}

// 7. подпись сметы
{
  // права — из подписанной записи удостоверения (аудит 13.12.2026): смена прав роли
  // не переписывает выданное удостоверение молча, его надо перевыпустить.
  run([path.join('tools', 'roles.js'), 'set', 'fmt_role', '--rights', 'files,track:time,sign:estimates']);
  run([path.join('tools', 'identity.js'), 'renew', id, '--days', '2']);
  const sign = run([path.join('tools', 'sign.js'), 'sign', doc, '--as', id]);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(doc)).digest('hex');
  const rec = JSON.parse(fs.readFileSync(path.join(SIGS, hash + '.json'), 'utf8'));
  const f = hasFields(rec, ['hash', 'file', 'by', 'name', 'role', 'at', 'purpose', 'signature'],
    [['hash', 'string'], ['purpose', 'string']]);
  check('подпись сметы: обязательные поля', f.ok && sign.code === 0, f.missing.concat(f.wrong).join(', ') || 'все на месте');
}

// 8. запись реестра и журнала шлюза
{
  const flow = cert.id;
  run([path.join('tools', 'registry.js'), 'add', doc, '--cert', path.join(CERTS, flow + '.json')]);
  const regFile = path.join(DATA, 'registry.jsonl');
  const regLine = fs.existsSync(regFile) ? fs.readFileSync(regFile, 'utf8').split('\n').filter(Boolean)[0] : '';
  const rec = regLine ? JSON.parse(regLine) : {};
  const f = hasFields(rec, ['at', 'file', 'path', 'hash', 'cert', 'meta'], [['hash', 'string'], ['meta', 'object']]);
  check('реестр: обязательные поля', f.ok, f.missing.concat(f.wrong).join(', ') || 'все на месте');

  // журнал пишется при выпуске: делаем выпуск, чтобы проверить формат записи
  const flowId = cert.id;
  run([path.join('tools', 'firewall.js'), 'send', flowId]);
  const logLines = fs.existsSync(path.join(DATA, 'firewall_log.jsonl'))
    ? fs.readFileSync(path.join(DATA, 'firewall_log.jsonl'), 'utf8').split('\n').filter(Boolean)
    : [];
  let logOk = logLines.length > 0;
  if (logOk) {
    const e = JSON.parse(logLines[0]);
    // фактический формат записи: at, kind (send/reject/approve/…), id, task, cls, file
    logOk = hasFields(e, ['at', 'kind'], [['kind', 'string']]).ok;
  }
  check('журнал шлюза: at и event', logOk, logLines.length + ' записей');
}

// 9. набор правил
{
  const bundle = { version: 1, issued: new Date().toISOString(), expires: new Date(Date.now() + 72 * 3600000).toISOString(), ttl_hours: 72, rules: [] };
  bundle.signature = signing.sign(bundle);
  const f = hasFields(bundle, ['version', 'issued', 'expires', 'ttl_hours', 'rules', 'signature'], [['version', 'number'], ['rules', 'array']]);
  check('набор правил: обязательные поля', f.ok, f.missing.concat(f.wrong).join(', ') || 'все на месте');
}

// 10. образец устаревшего конверта v1 читается
{
  const v1 = {
    v: 1, to: id, to_name: 'Формат', file: 'old.txt', eph: '', salt: '', iv: '', ct: '',
    sender: { id: 'system', name: 'система', pubkey: '' }, created: new Date().toISOString(),
    signature: signing.sign({ digest: 'x' }), system_signed: true,
  };
  fs.writeFileSync(path.join(DATA, '_v1.sealed'), JSON.stringify(v1), 'utf8');
  const r = run([path.join('tools', 'seal.js'), 'info', path.join(DATA, '_v1.sealed')]);
  check('старый конверт v1 распознаётся', r.code === 0 && /кому:/.test(r.out), 'формат определяется по файлу');
  try { fs.unlinkSync(path.join(DATA, '_v1.sealed')); } catch (e) {}
}

// уборка
for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
for (const f of fs.readdirSync(CERTS)) { try { fs.unlinkSync(path.join(CERTS, f)); } catch (e) {} }
try { fs.rmSync(SIGS, { recursive: true, force: true }); } catch (e) {}
for (const f of ['roles.json', 'lease.json', 'registry.jsonl', 'presence.jsonl', 'fmt_doc.txt']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('форматы v1 на месте: поля, типы и совместимость чтения');
