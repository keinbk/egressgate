// Ключи для подписи сертификатов (ed25519).
//
//   node tools/keys.js init     создать пару ключей в data/keys
//   node tools/keys.js info     показать отпечаток
//
// Приватный ключ не попадает в git (data/ в .gitignore) и никуда не отправляется.

const fs = require('fs');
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
  process.exit(0);
}

console.log('команды: init | info');
process.exit(2);
