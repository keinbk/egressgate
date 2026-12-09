// Пломба: зашифровать файл под получателя и подписать отправителем.
//
//   node tools/seal.js seal <файл> --to <id> [--from <id>] [--out имя.sealed]
//   node tools/seal.js open <файл.sealed> [--as <id>] [--out имя]
//   node tools/seal.js info <файл.sealed>
//
// Формат: одна строка JSON (заголовок) + "\n" + двоичный шифротекст.
// Так нет накладных расходов base64: конверт почти равен исходному файлу.
// Совместимость: если файл начинается с "{", это старый JSON-конверт (v1).
//
// Коды: 0 ок · 2 аргументы/формат · 4 нет получателя · 5 не расшифровать · 6 подпись

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const signing = require('./lib/signing');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');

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

function readEnvelope(file) {
  const raw = fs.readFileSync(file);
  if (raw.length && raw[0] === 0x7b) {
    // возможно, старый формат: пробуем разобрать файл целиком как JSON
    try {
      const env = JSON.parse(raw.toString('utf8'));
      if (env && (env.ct !== undefined)) return { env, body: Buffer.from(env.ct || '', 'base64'), legacy: true };
    } catch (e) {
      // значит это новый формат: заголовок + двоичное тело
    }
  }
  const nl = raw.indexOf(0x0a);
  if (nl < 0) throw new Error('нет заголовка');
  const env = JSON.parse(raw.subarray(0, nl).toString('utf8'));
  return { env, body: raw.subarray(nl + 1), legacy: false };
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
  // сжимаем, если стало меньше — для текстов и xlsx экономия заметная
  let comp = 'none';
  let data = payload;
  try {
    const deflated = zlib.deflateRawSync(payload, { level: 6 });
    if (deflated.length < payload.length) {
      data = deflated;
      comp = 'deflate';
    }
  } catch (e) {}

  const eph = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({
    privateKey: eph.privateKey,
    publicKey: crypto.createPublicKey(to.enckey),
  });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveKey(shared, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  const body = Buffer.concat([ct, tag]);

  const header = {
    v: 2,
    to: to.id,
    to_name: to.name,
    file: path.basename(file),
    size: payload.length,
    comp,
    eph: String(eph.publicKey.export({ type: 'spki', format: 'pem' })),
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    sender,
    created: new Date().toISOString(),
  };
  const headerJson = JSON.stringify(header);

  // подпись покрывает и заголовок, и шифротекст
  const digest = crypto.createHash('sha256').update(headerJson).update(body).digest();
  if (signKey) {
    header.signature = crypto.sign(null, digest, signKey).toString('base64');
  } else {
    header.signature = signing.sign({ digest: digest.toString('hex') });
    header.system_signed = true;
  }

  // пересобираем с подписью
  const finalHeader = JSON.stringify(header);
  const out = arg('--out', file + '.sealed');
  fs.writeFileSync(out, Buffer.concat([Buffer.from(finalHeader + '\n', 'utf8'), body]));
  console.log('запечатано: ' + path.basename(out));
  console.log('  получатель:  ' + to.name + ' (' + to.id + ')');
  console.log('  отправитель: ' + sender.name + (fromId ? '' : ' (ключом системы)'));
  console.log('  размер:      ' + payload.length + ' → ' + fs.statSync(out).size + ' байт' + (comp === 'deflate' ? ' (сжато)' : ''));
  return 0;
}

function cmdOpen() {
  const sealed = process.argv[3];
  if (!sealed || !fs.existsSync(sealed)) {
    console.log('нужно: open <файл.sealed> [--as <id>]');
    return 2;
  }
  let parsed;
  try {
    parsed = readEnvelope(sealed);
  } catch (e) {
    console.log('это не пломба: ' + e.message.slice(0, 60));
    return 2;
  }
  const { env, body, legacy } = parsed;
  if (!env || !env.eph) {
    console.log('это не пломба: в файле нет конверта');
    return 2;
  }

  // подпись
  if (env.system_signed) {
    const header = { ...env };
    delete header.signature;
    delete header.system_signed;
    const headerJson = JSON.stringify(header);
    const digest = crypto.createHash('sha256').update(headerJson).update(body).digest('hex');
    if (!signing.verify({ digest }, env.signature)) {
      console.log('ОТКАЗ: подпись системы не сходится');
      return 6;
    }
  } else if (env.sender && env.sender.pubkey) {
    const header = { ...env };
    delete header.signature;
    const headerJson = JSON.stringify(header);
    const digest = crypto.createHash('sha256').update(headerJson).update(body).digest();
    const key = crypto.createPublicKey(env.sender.pubkey);
    if (!crypto.verify(null, digest, key, Buffer.from(env.signature || '', 'base64'))) {
      console.log('ОТКАЗ: подпись отправителя не сходится — конверт подделан');
      return 6;
    }
    const known = loadIdentity(env.sender.id);
    if (known && known.pubkey !== env.sender.pubkey) {
      console.log('ОТКАЗ: ключ отправителя не совпадает с выданным системой');
      return 6;
    }
  } else {
    console.log('ОТКАЗ: у конверта нет подписи отправителя');
    return 6;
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

  const encPriv = crypto.createPrivateKey(fs.readFileSync(encKeyFile, 'utf8'));
  let shared;
  try {
    shared = crypto.diffieHellman({ privateKey: encPriv, publicKey: crypto.createPublicKey(env.eph) });
  } catch (e) {
    console.log('ОТКАЗ: не тот ключ — конверт не для этого получателя');
    return 5;
  }
  const key = deriveKey(shared, Buffer.from(env.salt, 'base64'));
  const ct = body.subarray(0, body.length - 16);
  const tag = body.subarray(body.length - 16);
  let data;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
    decipher.setAuthTag(tag);
    data = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch (e) {
    console.log('ОТКАЗ: не расшифровать — файл повреждён или ключ не тот');
    return 5;
  }
  if (env.comp === 'deflate') {
    try { data = zlib.inflateRawSync(data); } catch (e) {
      console.log('ОТКАЗ: не распаковать содержимое');
      return 5;
    }
  }

  const out = arg('--out', path.join(path.dirname(sealed), env.file || 'opened.bin'));
  fs.writeFileSync(out, data);
  console.log('распечатано: ' + out);
  console.log('  от: ' + (env.sender ? env.sender.name : '?') + ' · размер ' + data.length + ' байт' + (legacy ? ' (старый формат)' : ''));
  console.log('  подпись отправителя: проверена');
  return 0;
}

function cmdInfo() {
  const sealed = process.argv[3];
  if (!sealed || !fs.existsSync(sealed)) {
    console.log('нужно: info <файл.sealed>');
    return 2;
  }
  let parsed;
  try {
    parsed = readEnvelope(sealed);
  } catch (e) {
    console.log('это не пломба');
    return 2;
  }
  const env = parsed.env;
  console.log('кому:       ' + (env.to_name || '') + ' (' + env.to + ')');
  console.log('от кого:    ' + (env.sender ? env.sender.name : '?'));
  console.log('файл:       ' + env.file + (env.size ? ' · ' + env.size + ' байт' : ''));
  console.log('запечатан:  ' + env.created);
  console.log('сжатие:     ' + (env.comp || 'нет'));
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
