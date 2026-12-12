// Пакет профиля: права обязаны входить в хеш, обязательные файлы — проверяться.
//
//   node tests/profile_pack.js
//
// Закрывает находку аудита: смена права не меняла profile_hash, а удалённый
// suppliers.json не мешал пакету собраться «без замечаний». Проверка правит
// настоящие файлы профиля и всегда возвращает их назад (try/finally).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(ROOT, 'profiles', 'buyer', 'profile.json');
const SUPPLIERS = path.join(ROOT, 'profiles', 'buyer', 'suppliers', 'suppliers.json');
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    return { code: 0, out: String(execFileSync(process.execPath, [path.join(ROOT, 'tools', 'role_pack.js')].concat(args), { cwd: ROOT, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }) || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function hash() {
  try { return JSON.parse(run(['bundle', 'buyer', '--json']).out).profile_hash; } catch (e) { return null; }
}

const originalProfile = fs.readFileSync(PROFILE, 'utf8');
let suppliersBackup = null;
try {
  const before = hash();
  check('пакет закупщика собирается', Boolean(before), before || 'нет хеша');

  const own = JSON.parse(originalProfile);
  own.rights = (own.rights || []).map((r) => (r === 'suppliers:read' ? 'suppliers:write' : r));
  fs.writeFileSync(PROFILE, JSON.stringify(own, null, 1), 'utf8');
  const after = hash();
  check('смена прав меняет хеш профиля', Boolean(after) && before !== after, (before || '?') + ' → ' + (after || '?'));

  suppliersBackup = fs.readFileSync(SUPPLIERS, 'utf8');
  fs.rmSync(SUPPLIERS, { force: true });
  const v = run(['validate']);
  check('нет обязательного файла — валидатор ругается', /нет обязательного файла suppliers/.test(v.out), v.out.split('\n').filter((l) => l.includes('✗')).slice(0, 1).join(' ').slice(0, 70));
} finally {
  fs.writeFileSync(PROFILE, originalProfile, 'utf8');
  if (suppliersBackup !== null) fs.writeFileSync(SUPPLIERS, suppliersBackup, 'utf8');
}

const clean = run(['validate']);
check('после возврата файлов замечаний нет', /проблем 0/.test(clean.out), clean.out.split('\n').pop().slice(0, 60));

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('пакет профиля: права в хеше, обязательные файлы проверяются');
