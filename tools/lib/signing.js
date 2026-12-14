// Подпись артефактов: ed25519. Ключи лежат в data/keys (вне git).
//
//   node tools/keys.js init      создать пару ключей
//   node tools/keys.js info      показать отпечаток публичного ключа
//
// Смысл: сертификат — это JSON-файл, его можно подделать руками. Подпись привязывает
// документ к ключу и не проверяется без приватного ключа; проверка при отправке обязательна.
// Пока ключ владельца лежит у агента, это барьер против ошибок, а не против самого
// агента — граница доверия описана в SECURITY.md.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'keys');
const PRIV = path.join(DIR, 'private.pem');
const PUB = path.join(DIR, 'public.pem');
// Доверие к старым публичным ключам после ротации: подписанный текущим ключом
// список старых ключей и хешей уже существовавших документов. Старый ключ не может
// выпустить новый документ — его подпись принимается только для того, что было
// на диске в момент ротации.
const TRUST = path.join(DATA, 'key-trust.json');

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

// Варианты канонического вида: новый канон и старый порядок (форматы v1 заморожены).
function canonicalVariants(obj) {
  const out = [];
  try {
    const a = canonical(obj);
    out.push(a);
    const b = legacyCanonical(obj);
    if (!a.equals(b)) out.push(b);
  } catch (e) {
    out.push(legacyCanonical(obj));
  }
  return out;
}

function signedHashes(obj) {
  const m = new Map();
  for (const data of canonicalVariants(obj)) {
    const h = crypto.createHash('sha256').update(data).digest('hex');
    if (!m.has(h)) m.set(h, data);
  }
  return m;
}

function fingerprintOfPem(pem) {
  try {
    const der = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
    return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
  } catch (e) {
    return '';
  }
}

function verifyWithPem(pem, obj, signature) {
  try {
    if (!signature) return false;
    const key = crypto.createPublicKey(String(pem));
    const buf = Buffer.from(String(signature), 'base64');
    return canonicalVariants(obj).some((data) => crypto.verify(null, data, key, buf));
  } catch (e) {
    return false;
  }
}

// Доверие к старым ключам: файл подписан ТЕКУЩИМ ключом. Если он битый/чужой —
// старые ключи не принимаются вовсе (fail-closed), а не «проверяем как получится».
function readTrust() {
  if (!fs.existsSync(TRUST)) return { ok: false, missing: true, keys: [] };
  let t;
  try {
    t = JSON.parse(fs.readFileSync(TRUST, 'utf8'));
  } catch (e) {
    return { ok: false, why: 'key-trust.json не читается', keys: [] };
  }
  if (!t || typeof t !== 'object' || Array.isArray(t) || !Array.isArray(t.keys)) {
    return { ok: false, why: 'key-trust.json испорчен', keys: [] };
  }
  if (!fs.existsSync(PUB)) return { ok: false, why: 'нет текущего публичного ключа', keys: [] };
  const body = { ...t };
  const sig = body.signature;
  delete body.signature;
  if (!verifyWithPem(fs.readFileSync(PUB, 'utf8'), body, sig)) {
    return { ok: false, why: 'подпись key-trust.json не сходится', keys: [] };
  }
  return { ok: true, keys: body.keys };
}

function verify(obj, signature) {
  try {
    if (!signature) return false;
    // Новый документ всегда проверяется текущим ключом.
    if (fs.existsSync(PUB)) {
      const cur = fs.readFileSync(PUB, 'utf8');
      if (verifyWithPem(cur, obj, signature)) return true;
    }
    // Старый ключ — только для документа, который существовал в момент ротации:
    // его хеш есть в подписанном списке доверия. Подписать этим ключом НОВЫЙ
    // документ нельзя (аудит 0.79.0: ротация не отзывала старый ключ).
    const trust = readTrust();
    if (!trust.ok) return false;
    const hashes = signedHashes(obj);
    for (const entry of trust.keys) {
      if (!entry || !entry.pem || !Array.isArray(entry.allowed)) continue;
      if (!entry.allowed.some((h) => hashes.has(String(h)))) continue;
      if (verifyWithPem(entry.pem, obj, signature)) return true;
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

module.exports = {
  ensureKeys, sign, verify, canonical, fingerprint, PRIV, PUB, DIR,
  TRUST, readTrust, signedHashes, fingerprintOfPem, verifyWithPem,
};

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
