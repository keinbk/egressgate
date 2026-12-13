// Набор «дыры аудита»: воспроизводит то, что нашёл внешний аудит 13.12.2026.
//
//   node tests/audit_holes.js
//
// Это НЕ обычный набор: пока дыры открыты — он красный (код 1), и в npm test его до
// исправлений не включаем. Смысл: каждая находка аудита превращается в проверку,
// которая сначала падает, а после починки становится зелёной и охраняет.
//
// Что проверяем (по отчёту Клода, воспроизведено на его стенде):
//   1. агент выпускает удостоверение с правом danger:approve без всякой авторизации;
//   2. подпись сметчика принимается от удостоверения, которое система не подписывала
//      (свой ключ, свой файл identities) — checkSignature не проверяет удостоверение.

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

function check(name, holeOpen, detail) {
  results.push(holeOpen);
  console.log((holeOpen ? '🔴 ОТКРЫТО  ' : '🟢 ЗАКРЫТО  ') + name + (detail ? ' — ' + detail : ''));
}

// ── дыра 1: сам себе права владельца ────────────────────────────────────────
{
  const dir = tmp('audit-selfrights-');
  const env = { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
  run([path.join('tools', 'keys.js'), 'init'], env);
  const issued = run([path.join('tools', 'identity.js'), 'issue', 'Атакующий',
    '--role', 'estimator', '--rights', 'danger:approve,sign:estimates', '--days', '7'], env);
  const hasApprove = /danger:approve|права:.*approve/i.test(issued.out) || issued.code === 0;
  check('агент сам выпускает удостоверение с danger:approve',
    issued.code === 0 && hasApprove, issued.code === 0 ? 'выпущено без авторизации' : 'отказ код ' + issued.code);
}

// ── дыра 2: подпись сметчика от неподписанного удостоверения ────────────────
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
  check('подпись сметчика принимается от самодельного удостоверения',
    v.code === 0 && /действительна/.test(v.out), v.code === 0 ? 'принята' : 'отказ: ' + v.out.split('\n')[0]);
}

const open = results.filter(Boolean).length;
console.log('');
console.log('дыр открыто: ' + open + ' из ' + results.length);
console.log('этот набор красный намеренно: после исправлений он станет зелёным и войдёт в npm test');
process.exit(open ? 1 : 0);
