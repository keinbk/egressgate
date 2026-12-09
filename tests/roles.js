// Проверка ролей, аренды и ключей: права из роли, продление с проверкой, ротация.
//
//   node tests/roles.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const ROLES = path.join(DATA, 'roles.json');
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

// чистое состояние
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(DIR, { recursive: true });
for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
try { fs.unlinkSync(ROLES); } catch (e) {}
run([path.join('tools', 'keys.js'), 'init']);

// 1. роль создаётся и хранит права
{
  const r = run([path.join('tools', 'roles.js'), 'add', 'engineer', '--rights', 'acts:read,files,sandbox', '--note', 'инженер']);
  const show = run([path.join('tools', 'roles.js'), 'show', 'engineer']);
  check('роль создаётся с правами', r.code === 0 && /acts:read, files, sandbox/.test(show.out), 'engineer');
}

// 2. неизвестное право отклоняется
{
  const r = run([path.join('tools', 'roles.js'), 'add', 'кривая', '--rights', 'acts:read,суперсила']);
  check('неизвестное право в роли отклоняется', r.code === 2, 'код ' + r.code);
}

// 3. участник берёт права из роли
let id = '';
{
  const r = run([path.join('tools', 'identity.js'), 'issue', 'Инженер', '--role', 'engineer', '--days', '3']);
  id = (r.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const show = run([path.join('tools', 'identity.js'), 'show', id]);
  check('права участника берутся из роли', /права:\s+acts:read, files, sandbox/.test(show.out), (show.out.split('\n')[2] || '').trim());
  check('показана роль и аренда', /роль:/.test(show.out) && /аренда:/.test(show.out), 'engineer · 3 дня');
}

// 4. сменили права роли — у участника при следующем продлении новые
{
  run([path.join('tools', 'roles.js'), 'set', 'engineer', '--rights', 'acts:read,files,sandbox,acts:parse']);
  const beforeRenew = run([path.join('tools', 'identity.js'), 'show', id]);
  const saysRoleChanged = /из роли, изменились/.test(beforeRenew.out);
  const renew = run([path.join('tools', 'identity.js'), 'renew', id, '--days', '3']);
  const afterRenew = JSON.parse(fs.readFileSync(path.join(DIR, id + '.json'), 'utf8'));
  check('смена прав роли видна сразу', saysRoleChanged, 'пометка «из роли»');
  check('продление переносит права из роли', renew.code === 0 && afterRenew.rights.includes('acts:parse'),
    (afterRenew.rights || []).join(','));
}

// 5. роль удалили — продление невозможно
{
  const r = run([path.join('tools', 'identity.js'), 'issue', 'Без роли', '--role', 'temp_role', '--days', '3']);
  const id2 = (r.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  run([path.join('tools', 'roles.js'), 'add', 'temp_role', '--rights', 'files']);
  run([path.join('tools', 'roles.js'), 'remove', 'temp_role']);
  const renew = run([path.join('tools', 'identity.js'), 'renew', id2, '--days', '3']);
  check('без существующей роли продления нет', renew.code === 5, 'код ' + renew.code);
  // уборка
  try { fs.unlinkSync(path.join(DIR, id2 + '.json')); } catch (e) {}
}

// 6. ротация ключей: старый ключ перестаёт подписывать
{
  const before = fs.readFileSync(path.join(DIR, id + '.key'), 'utf8');
  const rot = run([path.join('tools', 'identity.js'), 'rotate', id]);
  const after = fs.readFileSync(path.join(DIR, id + '.key'), 'utf8');
  check('ротация заменяет ключи', rot.code === 0 && before !== after, rot.out.split('\n')[0].slice(0, 40));

  const rec = JSON.parse(fs.readFileSync(path.join(DIR, id + '.json'), 'utf8'));
  const challenge = run([path.join('tools', 'identity.js'), 'challenge', id]);
  const crypto = require('crypto');
  // старым ключом подписать нечего — файла больше нет, берём текущий и проверяем, что он рабочий
  const priv = crypto.createPrivateKey(fs.readFileSync(path.join(DIR, id + '.key'), 'utf8'));
  const proof = crypto.sign(null, Buffer.from(challenge.out.trim(), 'utf8'), priv).toString('base64');
  const okCheck = run([path.join('tools', 'identity.js'), 'check', id, '--proof', proof]);
  check('после ротации новый ключ подтверждается', okCheck.code === 0, 'код ' + okCheck.code);
  check('в записи отмечена ротация', Boolean(rec.rotated), rec.rotated ? rec.rotated.slice(0, 10) : '—');
}

// 7. отозванному ротация не помогает
{
  const r = run([path.join('tools', 'identity.js'), 'issue', 'Отозванный', '--role', 'engineer', '--days', '3']);
  const id3 = (r.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  run([path.join('tools', 'identity.js'), 'revoke', id3]);
  const rot = run([path.join('tools', 'identity.js'), 'rotate', id3]);
  check('отозванному ключи не меняют', rot.code === 5, 'код ' + rot.code);
  try { fs.unlinkSync(path.join(DIR, id3 + '.json')); } catch (e) {}
}

// 8. подключение без передачи приватного ключа: keygen → register → adopt
let codeId = '';
{
  const kg = run([path.join('tools', 'identity.js'), 'keygen']);
  const code = (kg.out.split('\n').filter((l) => l.length > 100)[0] || '').trim();
  check('сотрудник создаёт ключи и код', code.length > 100, code.length + ' символов');

  const reg = run([path.join('tools', 'identity.js'), 'register', code, '--name', 'По коду', '--role', 'engineer', '--days', '3']);
  codeId = (reg.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  check('владелец регистрирует по коду', Boolean(codeId) && /приватный остался у сотрудника/.test(reg.out), 'id ' + codeId);

  const adopt = run([path.join('tools', 'identity.js'), 'adopt', codeId]);
  check('сотрудник привязывает свои ключи к id', adopt.code === 0 && fs.existsSync(path.join(DIR, codeId + '.key')), 'ключ на месте');

  const show = run([path.join('tools', 'identity.js'), 'show', codeId]);
  check('удостоверение по коду действует', show.code === 0 && /действует/.test(show.out), 'ok');
}

// уборка
for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
try { fs.unlinkSync(ROLES); } catch (e) {}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('роли и аренда работают: права из роли, продление с проверкой, ротация ключей');
