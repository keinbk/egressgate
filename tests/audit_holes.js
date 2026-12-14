// Набор «аудит 13.12.2026»: находки внешнего аудита, превращённые в проверки.
//
//   node tests/audit_holes.js
//
// История набора: сначала он был красным намеренно — пока дыры открыты, прогон падал.
// Сейчас дыр нет, и набор охраняет два разных обещания:
//
//   1. ПОДПИСЬ СМЕТЧИКА. Подпись проверяется только у действующего удостоверения
//      (подпись системы, срок, отзыв), права берутся из подписанных данных.
//      Самодельный файл в data/identities с чужим ключом не даёт подписывать сметы.
//
//   2. КЛЮЧ ВЛАДЕЛЬЦА У АГЕНТА — ЭТО КОНЦЕПЦИЯ, А НЕ ДЫРА (решение владельца
//      14.12.2026). Агент — администратор сети и помощник архитектора; ключ
//      подтверждений у него. Шлюз — барьер против ОШИБОК, а не против агента,
//      и это записано в SECURITY.md. Поэтому проверяется не «нельзя выпустить
//      себе право danger:approve», а «нельзя выпустить незаметно»: выпуск обязан
//      остаться в append-only реестре удостоверений, откуда его видно.
//      Что не разрешается всё равно: подделать чужую подпись, выпустить право без
//      записи в реестр, отменить запись задним числом.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function run(args, env) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 120000,
      env: { ...process.env, ...(env || {}) },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, passed, detail) {
  results.push(Boolean(passed));
  console.log((passed ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// ── 1. подпись сметчика: самодельное удостоверение не даёт подписывать ──────
{
  const dir = tmp('audit-fakesigner-');
  fs.mkdirSync(path.join(dir, 'identities'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'signatures'), { recursive: true });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const id = {
    id: 'fake', name: 'Поддельный сметчик', role: 'estimator', rights: ['sign:estimates'],
    pubkey: publicKey.export({ type: 'spki', format: 'pem' }), created: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(dir, 'identities', 'fake.json'), JSON.stringify(id, null, 1), 'utf8');
  const file = path.join(dir, 'Смета подделка.xlsx');
  fs.writeFileSync(file, 'смета', 'utf8');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const payload = {
    hash, file: path.basename(file), by: 'fake', name: id.name, role: id.role,
    at: new Date().toISOString(), purpose: 'estimate',
  };
  const sig = crypto.sign(null, Buffer.from(JSON.stringify(payload), 'utf8'), privateKey).toString('base64');
  fs.writeFileSync(path.join(dir, 'signatures', hash + '.json'), JSON.stringify({ ...payload, signature: sig }, null, 1), 'utf8');
  const env = { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
  const v = run([path.join('tools', 'sign.js'), 'verify', file], env);
  check('подпись сметчика от самодельного удостоверения не принимается',
    v.code !== 0 && !/действительна/.test(v.out), v.out.split('\n')[0].slice(0, 80));
}

// ── 2. концепция: право выпускается агентом, но только с записью в реестр ────
{
  const dir = tmp('audit-selfrights-');
  const env = { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
  run([path.join('tools', 'keys.js'), 'init'], env);
  const before = fs.existsSync(path.join(dir, 'identities', 'index.jsonl'))
    ? fs.readFileSync(path.join(dir, 'identities', 'index.jsonl'), 'utf8').split('\n').filter(Boolean).length
    : 0;

  const issued = run([path.join('tools', 'identity.js'), 'issue', 'Архитектор сети',
    '--role', 'estimator', '--rights', 'danger:approve,sign:estimates', '--days', '7'], env);
  check('право danger:approve выпускается по концепции (агент — администратор)',
    issued.code === 0, 'код ' + issued.code);

  // Главное: выпуск не проходит незаметно — он в append-only реестре с правами и сроком
  let rows = [];
  try {
    rows = fs.readFileSync(path.join(dir, 'identities', 'index.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { rows = []; }
  const rec = rows.find((r) => Array.isArray(r.rights) && r.rights.includes('danger:approve'));
  check('выпуск записан в реестр удостоверений с правами', Boolean(rec), rows.length + ' записей');
  check('в реестре видно право и срок', Boolean(rec && rec.rights.includes('danger:approve') && rec.expires), rec ? String(rec.expires).slice(0, 10) : '—');
  check('реестр дописан, а не перезаписан', rows.length === before + 1, 'было ' + before + ', стало ' + rows.length);

  // И документ, который говорит правду: обещание «шлюз остановит самого агента» снято
  const sec = fs.readFileSync(path.join(ROOT, 'SECURITY.md'), 'utf8');
  check('SECURITY.md называет границу честно: ключ у агента, барьер от ошибок',
    /ключ владельца[\s\S]{0,200}агент|агент[\s\S]{0,200}администратор/i.test(sec), 'SECURITY.md');
}

console.log('');
console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('аудит: подпись сметчика проверяется, выпуск прав виден в реестре');
