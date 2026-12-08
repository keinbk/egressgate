// Проверка удостоверений: выдача, подтверждение ключа, отзыв, срок.
//
//   node tests/identity.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'data', 'identities');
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

// чистое состояние
if (fs.existsSync(DIR)) {
  for (const f of fs.readdirSync(DIR)) {
    try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {}
  }
}
fs.mkdirSync(DIR, { recursive: true });

// ключи системы
run([path.join('tools', 'keys.js'), 'init']);

// 1. выдача
const issue = run([path.join('tools', 'identity.js'), 'issue', 'Тестовый Инженер', '--role', 'engineer', '--rights', 'acts:read,acts:parse', '--days', '30']);
const id = (issue.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
check('удостоверение выдаётся', Boolean(id), 'id ' + id);

// 2. показ и проверка подписи системы
const show = run([path.join('tools', 'identity.js'), 'show', id]);
check('удостоверение действует', /проверка: действует/.test(show.out), (show.out.split('\n').pop() || '').slice(0, 50));

// 3. подтверждение владения ключом
const ch = run([path.join('tools', 'identity.js'), 'challenge', id]);
const nonce = ch.out.trim();
const keyFile = path.join(DIR, id + '.key');
const priv = crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));
const proof = crypto.sign(null, Buffer.from(nonce, 'utf8'), priv).toString('base64');
const okCheck = run([path.join('tools', 'identity.js'), 'check', id, '--proof', proof]);
check('владение ключом подтверждается', okCheck.code === 0 && /ключ подтверждён/.test(okCheck.out), (okCheck.out || '').slice(0, 60));

// 4. чужая подпись не принимается
const other = crypto.generateKeyPairSync('ed25519');
const badProof = crypto.sign(null, Buffer.from(nonce, 'utf8'), other.privateKey).toString('base64');
const badCheck = run([path.join('tools', 'identity.js'), 'check', id, '--proof', badProof]);
check('чужая подпись отклоняется', badCheck.code === 6, 'код ' + badCheck.code);

// 5. подмена прав в файле ломает подпись системы
const recFile = path.join(DIR, id + '.json');
const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
const tampered = { ...rec, rights: [...(rec.rights || []), 'smeta:approve'] };
fs.writeFileSync(recFile, JSON.stringify(tampered, null, 1), 'utf8');
const tamperCheck = run([path.join('tools', 'identity.js'), 'show', id]);
check('подмена прав обнаруживается', /НЕ действует/.test(tamperCheck.out), (tamperCheck.out.split('\n').pop() || '').slice(0, 50));
fs.writeFileSync(recFile, JSON.stringify(rec, null, 1), 'utf8');

// 6. продление
const renew = run([path.join('tools', 'identity.js'), 'renew', id, '--days', '60']);
check('продление работает', renew.code === 0 && /продлено/.test(renew.out), (renew.out || '').slice(0, 50));

// 7. отзыв закрывает доступ
const revoke = run([path.join('tools', 'identity.js'), 'revoke', id]);
check('отзыв выполняется', /отозвано/.test(revoke.out), (revoke.out || '').slice(0, 40));
const afterRevoke = run([path.join('tools', 'identity.js'), 'check', id, '--proof', proof]);
check('после отзыва доступ закрыт', afterRevoke.code === 5, 'код ' + afterRevoke.code);

// 8. истёкшее удостоверение не проходит
const issue2 = run([path.join('tools', 'identity.js'), 'issue', 'Просроченный', '--role', 'staff', '--rights', 'acts:read', '--days', '1']);
const id2 = (issue2.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
const rec2File = path.join(DIR, id2 + '.json');
const rec2 = JSON.parse(fs.readFileSync(rec2File, 'utf8'));
rec2.expires = new Date(Date.now() - 86400000).toISOString();
delete rec2.signature;
const signing = require(path.join(ROOT, 'tools', 'lib', 'signing.js'));
rec2.signature = signing.sign(rec2);
fs.writeFileSync(rec2File, JSON.stringify(rec2, null, 1), 'utf8');
const expired = run([path.join('tools', 'identity.js'), 'show', id2]);
check('истёкшее удостоверение не действует', /НЕ действует/.test(expired.out), (expired.out.split('\n').pop() || '').slice(0, 40));


// 9. права проверяются при опасном действии
const issue3 = run([path.join('tools', 'identity.js'), 'issue', 'Сметчик', '--role', 'estimator', '--rights', 'acts:read,estimates:write', '--days', '30']);
const id3 = (issue3.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
const denyAcl = run([path.join('tools', 'firewall.js'), 'acl', 'rm -rf ' + path.join(ROOT, 'data', 'x'), '--as', id3]);
check('без права danger:approve опасное запрещено', denyAcl.code === 9, 'код ' + denyAcl.code);

const issue4 = run([path.join('tools', 'identity.js'), 'issue', 'Инженер', '--role', 'engineer', '--rights', 'acts:read,danger:approve', '--days', '30']);
const id4 = (issue4.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
const allowAcl = run([path.join('tools', 'firewall.js'), 'acl', 'rm -rf ' + path.join(ROOT, 'data', 'x'), '--as', id4]);
check('с правом danger:approve нужен подтверждающий, но не отказ по личности', allowAcl.code === 7, 'код ' + allowAcl.code);

// уборка
for (const f of fs.readdirSync(DIR)) {
  try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {}
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('удостоверения работают: ключ, права, срок, отзыв');
