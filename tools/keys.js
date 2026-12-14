// Ключи для подписи сертификатов (ed25519).
//
//   node tools/keys.js init     создать пару ключей в data/keys
//   node tools/keys.js info     показать отпечаток
//   node tools/keys.js rotate   ротация: старые ключи в data/keys.old, новый ключ в data/keys
//
// Приватный ключ не попадает в git (data/ в .gitignore) и никуда не отправляется.
//
// Ротация (аудит 13.12.2026): раньше приходилось руками делать `mv keys keys.old` и
// надеяться, что старые подписи ещё проверятся. Теперь verify смотрит и текущий public.pem,
// и data/keys.old/public.pem, а rotate делает всё одной командой: старые ключи отдельно,
// новый ключ на месте, отпечатки напечатаны.

const fs = require('fs');
const path = require('path');
const signing = require('./lib/signing');

const cmd = (process.argv[2] || 'info').toLowerCase();

if (cmd === 'init') {
  if (fs.existsSync(signing.PRIV)) {
    console.log('ключи уже есть · отпечаток ' + signing.fingerprint());
  } else {
    signing.ensureKeys();
    console.log('ключи созданы · отпечаток ' + signing.fingerprint());
  }
  process.exit(0);
}

if (cmd === 'info') {
  if (!fs.existsSync(signing.PRIV)) {
    console.log('ключей нет — создай: node tools/keys.js init');
    process.exit(3);
  }
  console.log('публичный ключ: ' + signing.PUB);
  console.log('отпечаток:      ' + signing.fingerprint());
  console.log('приватный:      ' + signing.PRIV + ' (в git не попадает)');
  const oldPub = path.join(path.dirname(signing.DIR), 'keys.old', 'public.pem');
  if (fs.existsSync(oldPub)) {
    let fp = '';
    try {
      const crypto = require('crypto');
      const der = crypto.createPublicKey(fs.readFileSync(oldPub, 'utf8')).export({ type: 'spki', format: 'der' });
      fp = crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
    } catch (e) { fp = '?'; }
    console.log('старый ключ:    ' + oldPub + ' · отпечаток ' + fp + ' (проверяет старые подписи)');
  }
  process.exit(0);
}

if (cmd === 'rotate') {
  if (!fs.existsSync(signing.PRIV)) {
    console.log('нет текущего ключа — создай: node tools/keys.js init');
    process.exit(3);
  }
  const dataDir = path.dirname(signing.DIR);
  const oldDir = path.join(dataDir, 'keys.old');
  const prevDir = path.join(dataDir, 'keys.old.prev');
  const beforeFp = signing.fingerprint();
  // если старый архив уже есть — отодвинем его в prev (один прошлый ключ держим для проверки)
  if (fs.existsSync(oldDir)) {
    try { fs.rmSync(prevDir, { recursive: true, force: true }); } catch (e) { /* нечего удалять */ }
    fs.renameSync(oldDir, prevDir);
  }
  fs.renameSync(signing.DIR, oldDir);
  signing.ensureKeys();
  const afterFp = signing.fingerprint();
  console.log('ключ системы ротирован');
  console.log('  старый отпечаток: ' + beforeFp + ' → ' + oldDir);
  console.log('  новый отпечаток:  ' + afterFp);
  console.log('  старые подписи проверяются, новые подписываются новым ключом');
  console.log('  скажи команде новый отпечаток; перевыпусти сертификаты, которые ещё в работе');
  process.exit(0);
}

console.log('команды: init | info | rotate');
process.exit(2);
