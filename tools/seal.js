// Пломба: зашифровать файл под получателя и подписать отправителем.
//
//   node tools/seal.js seal <файл> --to <id> [--from <id>] [--out имя.sealed]
//   node tools/seal.js open <файл.sealed> [--as <id>] [--out имя]
//   node tools/seal.js info <файл.sealed>
//
// Смысл: конверт можно отправить любым каналом — почтой, в мессенджер, через туннель.
// Прочитать сможет только получатель (у него приватный ключ шифрования), а подпись
// отправителя показывает, кто именно запечатал. Туннель на уровне приложения.
//
// Коды: 0 ок · 2 аргументы · 4 нет получателя · 5 не расшифровать · 6 подпись не сходится

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const signing = require('./lib/signing');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'data', 'identities');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function loadIdentity(id) {
  const p = path.join(DIR, id + '.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function identityValid(rec) {
  if (!rec) return false;
  const copy = { ...rec };
  const sig = copy.signature;
  delete copy.signature;
  if (!signing.verify(copy, sig)) return false;
  if (rec.revoked) return false;
  if (new Date(rec.expires) < new Date()) return false;
  return true;
}

function deriveKey(shared, salt) {
  return Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.from('egressgate-seal-v1'), 32));
}

function cmdSeal() {
  const file = process.argv[3];
  const toId = arg('--to', '');
  const fromId = arg('--from', '');
  if (!file || !toId) {
    console.log('нужно: seal <файл> --to <id> [--from <id>]');
    return 2;
  }
  if (!fs.existsSync(file)) {
    console.log('файла нет: ' + file);
    return 2;
  }
  const to = loadIdentity(toId);
  if (!to) {
    console.log('нет такого удостоверения: ' + toId);
    return 4;
  }
  if (!to.enckey) {
    console.log('у получателя нет ключа шифрования (старое удостоверение): ' + toId);
    return 4;
  }
  if (!identityValid(to)) {
    console.log('удостоверение получателя не действует (подпись, срок или отзыв)');
    return 4;
  }

  // ключ отправителя
  let sender = { id: 'system', name: 'система', pubkey: '' };
  let signKey = null;
  if (fromId) {
    const from = loadIdentity(fromId);
    if (!from) {
      console.log('нет отправителя: ' + fromId);
      return 2;
    }
    const keyFile = path.join(DIR, fromId + '.key');
    if (!fs.existsSync(keyFile)) {
      console.log('у отправителя нет приватного ключа подписи');
      return 2;
    }
    signKey = crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));
    sender = { id: from.id, name: from.name, pubkey: from.pubkey };
  }

  const payload = fs.readFileSync(file);
  const eph = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({
    privateKey: eph.privateKey,
    publicKey: crypto.createPublicKey(to.enckey),
  });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(shared, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope = {
    v: 1,
    to: to.id,
    to_name: to.name,
    file: path.basename(file),
    eph: String(eph.publicKey.export({ type: 'spki', format: 'pem' })),
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    ct: Buffer.concat([ct, tag]).toString('base64'),
    sender,
    created: new Date().toISOString(),
  };

  // подпись: если есть ключ отправителя — её ключом, иначе ключом системы
  if (signKey) {
    const data = crypto.createHash('sha256').update(JSON.stringify(envelope)).digest();
    envelope.signature = crypto.sign(null, data, signKey).toString('base64');
  } else {
    envelope.signature = signing.sign({ digest: crypto.createHash('sha256').update(JSON.stringify(envelope)).digest('hex') });
    envelope.system_signed = true;
  }

  const out = arg('--out', file + '.sealed');
  fs.writeFileSync(out, JSON.stringify(envelope, null, 1), 'utf8');
  console.log('запечатано: ' + path.basename(out));
  console.log('  получатель: ' + to.name + ' (' + to.id + ')');
  console.log('  отправитель: ' + sender.name + (fromId ? '' : ' (ключом системы)'));
  console.log('  размер: ' + payload.length + ' → ' + fs.statSync(out).size + ' байт');
  return 0;
}

function cmdOpen() {
  const sealed = process.argv[3];
  if (!sealed || !fs.existsSync(sealed)) {
    console.log('нужно: open <файл.sealed> [--as <id>]');
    return 2;
  }
  let env;
  try {
    env = JSON.parse(fs.readFileSync(sealed, 'utf8'));
  } catch (e) {
    console.log('это не пломба: ' + e.message);
    return 2;
  }
  if (!env || env.v !== 1 || !env.ct || !env.eph) {
    console.log('это не пломба: в файле нет конверта');
    return 2;
  }
  const asId = arg('--as', env.to);
  const rec = loadIdentity(asId);
  if (!rec) {
    console.log('нет удостоверения получателя: ' + asId);
    return 4;
  }
  const encKeyFile = path.join(DIR, asId + '.enc.key');
  if (!fs.existsSync(encKeyFile)) {
    console.log('нет приватного ключа шифрования: ' + asId);
    return 4;
  }

  // подпись отправителя
  if (env.system_signed) {
    // системная подпись: пересобираем конверт без подписи и сверяем с ключом системы
    const clean = { ...env };
    delete clean.signature;
    delete clean.system_signed;
    const digest = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex');
    if (!signing.verify({ digest }, env.signature)) {
      console.log('ОТКАЗ: подпись системы не сходится');
      return 6;
    }
    if (!signing.verifyHashOf) {
      // ключ системы есть — этого достаточно
    }
  } else if (env.sender && env.sender.pubkey) {
    const data = crypto.createHash('sha256').update(JSON.stringify({ ...env, signature: undefined })).digest();
    const key = crypto.createPublicKey(env.sender.pubkey);
    if (!crypto.verify(null, data, key, Buffer.from(env.signature || '', 'base64'))) {
      console.log('ОТКАЗ: подпись отправителя не сходится — конверт подделан');
      return 6;
    }
    // если отправитель есть в системе — сверяем, что ключ тот же
    const known = loadIdentity(env.sender.id);
    if (known && known.pubkey !== env.sender.pubkey) {
      console.log('ОТКАЗ: ключ отправителя не совпадает с выданным системой');
      return 6;
    }
  } else {
    console.log('ОТКАЗ: у конверта нет подписи отправителя');
    return 6;
  }

  const encPriv = crypto.createPrivateKey(fs.readFileSync(encKeyFile, 'utf8'));
  const ephPub = crypto.createPublicKey(env.eph);
  let shared;
  try {
    shared = crypto.diffieHellman({ privateKey: encPriv, publicKey: ephPub });
  } catch (e) {
    console.log('ОТКАЗ: не тот ключ — конверт не для этого получателя');
    return 5;
  }
  const key = deriveKey(shared, Buffer.from(env.salt, 'base64'));
  const buf = Buffer.from(env.ct, 'base64');
  const ct = buf.subarray(0, buf.length - 16);
  const tag = buf.subarray(buf.length - 16);
  let plain;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch (e) {
    console.log('ОТКАЗ: не расшифровать — файл повреждён или ключ не тот');
    return 5;
  }

  const out = arg('--out', path.join(path.dirname(sealed), env.file || 'opened.bin'));
  fs.writeFileSync(out, plain);
  console.log('распечатано: ' + out);
  console.log('  от: ' + (env.sender ? env.sender.name : '?') + ' · размер ' + plain.length + ' байт');
  console.log('  подпись отправителя: проверена');
  return 0;
}

function cmdInfo() {
  const sealed = process.argv[3];
  if (!sealed || !fs.existsSync(sealed)) {
    console.log('нужно: info <файл.sealed>');
    return 2;
  }
  const env = JSON.parse(fs.readFileSync(sealed, 'utf8'));
  console.log('кому:       ' + (env.to_name || '') + ' (' + env.to + ')');
  console.log('от кого:    ' + (env.sender ? env.sender.name : '?'));
  console.log('файл:       ' + env.file);
  console.log('запечатан:  ' + env.created);
  console.log('подпись:    ' + (env.system_signed ? 'ключом системы' : 'ключом отправителя'));
  return 0;
}

const cmd = (process.argv[2] || '').toLowerCase();
let code = 2;
if (cmd === 'seal') code = cmdSeal();
else if (cmd === 'open') code = cmdOpen();
else if (cmd === 'info') code = cmdInfo();
else console.log('команды: seal | open | info');
process.exit(code);
