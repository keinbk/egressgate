// Подпись артефактов: ed25519. Ключи лежат в data/keys (вне git).
//
//   node tools/keys.js init      создать пару ключей
//   node tools/keys.js info      показать отпечаток публичного ключа
//
// Смысл: сертификат — это JSON-файл, его можно подделать руками. Подпись делает
// подделку невозможной без приватного ключа, а проверка при отправке — обязательной.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'keys');
const PRIV = path.join(DIR, 'private.pem');
const PUB = path.join(DIR, 'public.pem');

function ensureKeys() {
  if (fs.existsSync(PRIV) && fs.existsSync(PUB)) return true;
  fs.mkdirSync(DIR, { recursive: true });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(PRIV, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(PUB, publicKey.export({ type: 'spki', format: 'pem' }));
  return true;
}

// Канонический вид документа — один на проект: tools/lib/canon.js.
// Если объект по правилам canon (без null, дробных чисел и ключей не по латинице) —
// подписываем его байтами canon. Иначе остаётся прежний порядок «ключи по алфавиту,
// JSON.stringify»: так проверяются документы, подписанные до перехода (в них бывает null).
// Новые документы НЕ должны содержать null — тогда правило одно, и его держит canon.
let canonLib = null;
try { canonLib = require('./canon'); } catch (e) { canonLib = null; }

function bodyOf(obj) {
  const body = {};
  for (const k of Object.keys(obj).sort()) {
    if (k === 'signature') continue;
    body[k] = obj[k];
  }
  return body;
}

function legacyCanonical(obj) {
  return Buffer.from(JSON.stringify(bodyOf(obj)), 'utf8');
}

function canonical(obj) {
  if (canonLib && canonLib.text) {
    try {
      return canonLib.bytes(bodyOf(obj));
    } catch (e) {
      // не по правилам canon (null / дробное / ключ) — старый формат, не ломаем проверку
    }
  }
  return legacyCanonical(obj);
}

function sign(obj) {
  ensureKeys();
  const key = crypto.createPrivateKey(fs.readFileSync(PRIV, 'utf8'));
  return crypto.sign(null, canonical(obj), key).toString('base64');
}

// Публичные ключи для проверки: текущий и отложенные после ротации (data/keys.old).
// Раньше verify читал ровно один public.pem, поэтому после `mv keys keys.old` все ранее
// выданные сертификаты и удостоверения переставали проверяться (аудит 13.12.2026, #135).
// Старые ключи проверяют только то, что подписано до ротации; подписывает всегда текущий.
function publicKeys() {
  const out = [];
  const add = (p) => {
    try {
      if (fs.existsSync(p)) out.push(crypto.createPublicKey(fs.readFileSync(p, 'utf8')));
    } catch (e) { /* битый ключ не принимаем, но и не падаем */ }
  };
  add(PUB);
  add(path.join(DATA, 'keys.old', 'public.pem'));
  add(path.join(DATA, 'keys.old.prev', 'public.pem'));
  return out;
}

function verify(obj, signature) {
  try {
    if (!signature) return false;
    const buf = Buffer.from(String(signature), 'base64');
    // Сначала новый канон (canon), потом старый порядок — документы, подписанные
    // до перехода на canon, обязаны проверяться (форматы v1 заморожены).
    const variants = [];
    try {
      const a = canonical(obj);
      variants.push(a);
      const b = legacyCanonical(obj);
      if (!a.equals(b)) variants.push(b);
    } catch (e) {
      variants.push(legacyCanonical(obj));
    }
    for (const key of publicKeys()) {
      for (const data of variants) {
        if (crypto.verify(null, data, key, buf)) return true;
      }
    }
    return false;
  } catch (e) {
    return false;
  }
}

function fingerprint() {
  if (!fs.existsSync(PUB)) return '';
  const der = crypto.createPublicKey(fs.readFileSync(PUB, 'utf8')).export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
}

module.exports = { ensureKeys, sign, verify, canonical, fingerprint, PRIV, PUB, DIR };

if (require.main === module) {
  const cmd = (process.argv[2] || 'info').toLowerCase();
  if (cmd === 'init') {
    if (fs.existsSync(PRIV)) {
      console.log('ключи уже есть · отпечаток ' + fingerprint());
    } else {
      ensureKeys();
      console.log('ключи созданы · отпечаток ' + fingerprint());
    }
    process.exit(0);
  }
  if (cmd === 'info') {
    if (!fs.existsSync(PRIV)) {
      console.log('ключей нет — создай: node tools/keys.js init');
      process.exit(3);
    }
    console.log('публичный ключ: ' + PUB);
    console.log('отпечаток:      ' + fingerprint());
    console.log('приватный:      ' + PRIV + ' (в git не попадает)');
    process.exit(0);
  }
  console.log('команды: init | info');
  process.exit(2);
}
