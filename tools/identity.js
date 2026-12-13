// Удостоверения и аренды: кто это, какие права, до какого срока.
//
//   node tools/identity.js issue <имя> --role engineer --rights "acts:read,estimates:read" --days 30
//   node tools/identity.js list
//   node tools/identity.js show <id>
//   node tools/identity.js challenge <id>              nonce для подтверждения владения ключом
//   node tools/identity.js check <id> --proof <base64>  проверить удостоверение и подпись человека
//   node tools/identity.js renew <id> --days 30         продлить (только если проверки прошли)
//   node tools/identity.js revoke <id>
//
// Удостоверение подписывается ключом системы. У человека — своя пара ключей:
// приватный остаётся у него, публичный лежит в удостоверении. Владение ключом
// доказывается подписью на случайную строку (challenge), а не паролем.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const signing = require('./lib/signing');
const roles = require('./roles');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const INDEX = path.join(DIR, 'index.jsonl');

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true });
}

function loadIndex() {
  if (!fs.existsSync(INDEX)) return [];
  return fs.readFileSync(INDEX, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch (e) { return null; }
  }).filter(Boolean);
}

function saveIdentity(rec) {
  ensureDir();
  fs.writeFileSync(path.join(DIR, rec.id + '.json'), JSON.stringify(rec, null, 1), 'utf8');
}

function appendIndex(row) {
  ensureDir();
  fs.appendFileSync(INDEX, JSON.stringify(row) + '\n', 'utf8');
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function daysFromNow(d) {
  return new Date(Date.now() + Number(d) * 86400000).toISOString();
}

function parseRights(s) {
  return String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
}

function cmdIssue() {
  const name = process.argv[3];
  if (!name) {
    console.log('нужно: identity.js issue <имя> --role X --rights "a,b" --days 30');
    return 2;
  }
  const role = arg('--role', 'staff');
  // права: явные --rights важнее; иначе берём из роли
  const explicit = parseRights(arg('--rights', ''));
  const fromRole = roles.rightsOf(role);
  const rights = explicit.length ? explicit : (fromRole || []);
  const days = Number(arg('--days', 30));
  // --id нужен узлам и офису: имя узла задаётся заранее (bitrix, estimator, …),
  // иначе приходится переименовывать файл, а подпись удостоверения на это не рассчитана
  const asked = String(arg('--id', '')).trim();
  if (asked && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(asked)) {
    console.log('ОТКАЗ: id латиницей, цифры, точка, дефис (до 64): ' + asked);
    return 2;
  }
  if (asked && fs.existsSync(path.join(DIR, asked + '.json'))) {
    console.log('ОТКАЗ: id уже выдан: ' + asked);
    return 2;
  }
  const id = asked || ('p' + crypto.randomBytes(3).toString('hex'));

  // пара ключей подписи (ed25519) и пара ключей шифрования (x25519)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const enc = crypto.generateKeyPairSync('x25519');
  const encPub = enc.publicKey.export({ type: 'spki', format: 'pem' });
  const encPriv = enc.privateKey.export({ type: 'pkcs8', format: 'pem' });

  const rec = {
    id,
    name,
    role,
    rights,
    issued: new Date().toISOString(),
    expires: daysFromNow(days),
    pubkey: String(pub),
    enckey: String(encPub),
    revoked: false,
  };
  rec.signature = signing.sign(rec);

  saveIdentity(rec);

  // файл для человека: приватный ключ + id
  const keyFile = path.join(DIR, id + '.key');
  fs.writeFileSync(keyFile, priv, { mode: 0o600 });
  fs.writeFileSync(path.join(DIR, id + '.enc.key'), encPriv, { mode: 0o600 });
  appendIndex({ id, name, role, rights, issued: rec.issued, expires: rec.expires, revoked: false });

  console.log('удостоверение выдано');
  console.log('  id:       ' + id);
  console.log('  имя:      ' + name + ' (' + role + ')');
  console.log('  права:    ' + (rights.join(', ') || '—'));
  console.log('  действует до: ' + rec.expires.slice(0, 10));
  console.log('  файл ключа: ' + path.relative(ROOT, keyFile) + ' — передать человеку, в git не класть');
  console.log('  отпечаток ключа системы: ' + signing.fingerprint());
  return 0;
}

function cmdList() {
  const rows = loadIndex();
  if (!rows.length) {
    console.log('удостоверений нет');
    return 0;
  }
  console.log('удостоверений: ' + rows.length);
  for (const r of rows) {
    const state = r.revoked ? 'отозвано' : (new Date(r.expires) < new Date() ? 'истекло' : 'действует');
    console.log('  ' + r.id + '  ' + String(r.name).padEnd(14) + String(r.role).padEnd(12) + state.padEnd(11) + 'до ' + String(r.expires).slice(0, 10));
  }
  return 0;
}

function loadIdentity(id) {
  const p = path.join(DIR, id + '.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function verifyIdentity(rec) {
  if (!rec) return { ok: false, why: 'нет удостоверения' };
  const copy = { ...rec };
  const sig = copy.signature;
  delete copy.signature;
  if (!signing.verify(copy, sig)) return { ok: false, why: 'подпись системы не сходится' };
  if (rec.revoked) return { ok: false, why: 'отозвано' };
  if (!rec.expires) return { ok: false, why: 'в записи нет срока' };
  if (new Date(rec.expires) < new Date()) return { ok: false, why: 'срок истёк' };
  return { ok: true, why: '' };
}

function cmdShow() {
  const id = process.argv[3];
  const rec = loadIdentity(id);
  if (!rec) {
    console.log('нет такого удостоверения: ' + (id || ''));
    return 2;
  }
  const v = verifyIdentity(rec);
  console.log('id:      ' + rec.id);
  console.log('имя:     ' + rec.name + ' (' + rec.role + ')');
  const nowRights = (roles.rightsOf(rec.role) || rec.rights || []);
  console.log('роль:    ' + (rec.role || '—'));
  console.log('права:   ' + ((nowRights || []).join(', ') || '—') +
    (nowRights.join(',') !== (rec.rights || []).join(',') ? '  (из роли, изменились после выдачи)' : ''));
  // запись может быть испорчена: показываем что есть, но не падаем
  const issued = rec.issued ? String(rec.issued).slice(0, 10) : '—';
  const expires = rec.expires ? String(rec.expires).slice(0, 10) : '—';
  console.log('выдано:  ' + issued + ' · до ' + expires);
  const t0 = rec.issued ? new Date(rec.issued).getTime() : NaN;
  const t1 = rec.expires ? new Date(rec.expires).getTime() : NaN;
  if (Number.isFinite(t0) && Number.isFinite(t1)) {
    const ageH = Math.round((Date.now() - t0) / 36e5);
    console.log('аренда:  ' + ageH + ' ч из ' + Math.round((t1 - t0) / 36e5) + ' ч');
  } else {
    console.log('аренда:  в записи нет сроков — удостоверение недействительно');
  }
  console.log('проверка: ' + (v.ok ? 'действует' : 'НЕ действует — ' + v.why));
  return v.ok ? 0 : 5;
}

function cmdChallenge() {
  const id = process.argv[3];
  const rec = loadIdentity(id);
  if (!rec) {
    console.log('нет такого удостоверения: ' + (id || ''));
    return 2;
  }
  const nonce = Buffer.from(crypto.randomBytes(16).toString('hex') + '|' + Date.now(), 'utf8').toString('base64');
  fs.writeFileSync(path.join(DIR, id + '.challenge'), nonce, 'utf8');
  console.log(nonce);
  return 0;
}

function cmdCheck() {
  const id = process.argv[3];
  const proof = arg('--proof', '');
  const rec = loadIdentity(id);
  const v = verifyIdentity(rec);
  if (!v.ok) {
    console.log('ОТКАЗ: ' + v.why);
    return 5;
  }
  if (!proof) {
    console.log('удостоверение действует, но владение ключом не подтверждено');
    return 6;
  }
  const chFile = path.join(DIR, id + '.challenge');
  if (!fs.existsSync(chFile)) {
    console.log('ОТКАЗ: сначала challenge');
    return 6;
  }
  const nonce = fs.readFileSync(chFile, 'utf8');
  try {
    const key = crypto.createPublicKey(rec.pubkey);
    const okProof = crypto.verify(null, Buffer.from(nonce, 'utf8'), key, Buffer.from(proof, 'base64'));
    if (!okProof) {
      console.log('ОТКАЗ: подпись человека не сходится');
      return 6;
    }
  } catch (e) {
    console.log('ОТКАЗ: ключ не читается — ' + e.message.slice(0, 60));
    return 6;
  }
  console.log('OK: ' + rec.name + ' (' + rec.role + ') — ключ подтверждён, права: ' + ((rec.rights || []).join(', ') || '—'));
  return 0;
}

function cmdRenew() {
  const id = process.argv[3];
  const days = Number(arg('--days', 30));
  const rec = loadIdentity(id);
  if (!rec) {
    console.log('нет такого удостоверения: ' + (id || ''));
    return 2;
  }
  if (rec.revoked) {
    console.log('ОТКАЗ: удостоверение отозвано, продлению не подлежит');
    return 5;
  }
  // проверка актуальности: у роли должны остаться права, а человек — не истечь давно
  const roleNow = roles.rightsOf(rec.role);
  if (!(rec.rights || []).length && !roleNow) {
    console.log('ОТКАЗ: у удостоверения нет прав — продлевать нечего, пересмотри роль');
    return 5;
  }
  // роль исчезла и своих прав нет — продлевать нечего; если права выданы явно, они остаются
  if (rec.role && !roleNow && !(rec.rights || []).length) {
    console.log('ОТКАЗ: роль «' + rec.role + '» больше не существует — выдай новую роль, продление невозможно');
    return 5;
  }
  // права при продлении берутся из роли: сменилась роль — сменились права
  const updatedRights = roleNow || rec.rights || [];
  const updated = { ...rec, rights: updatedRights, expires: daysFromNow(days), renewed: new Date().toISOString() };
  delete updated.signature;
  updated.signature = signing.sign(updated);
  saveIdentity(updated);
  appendIndex({ id, name: rec.name, role: rec.role, rights: rec.rights, issued: rec.issued, expires: updated.expires, revoked: false, renewed: updated.renewed });
  console.log('продлено до ' + updated.expires.slice(0, 10) + ' · ' + rec.name);
  return 0;
}

function cmdRevoke() {
  const id = process.argv[3];
  const rec = loadIdentity(id);
  if (!rec) {
    console.log('нет такого удостоверения: ' + (id || ''));
    return 2;
  }
  rec.revoked = true;
  rec.revoked_at = new Date().toISOString();
  delete rec.signature;
  rec.signature = signing.sign(rec);
  saveIdentity(rec);
  appendIndex({ id, name: rec.name, role: rec.role, rights: rec.rights, issued: rec.issued, expires: rec.expires, revoked: true });
  console.log('отозвано: ' + id + ' · ' + rec.name);
  return 0;
}


function cmdRotate() {
  const id = process.argv[3];
  const rec = loadIdentity(id);
  if (!rec) {
    console.log('нет такого удостоверения: ' + (id || ''));
    return 2;
  }
  const v = verifyIdentity(rec);
  if (!v.ok) {
    console.log('ОТКАЗ: ' + v.why);
    return 5;
  }
  // новая пара ключей; старый приватный ключ перестаёт действовать
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const enc = crypto.generateKeyPairSync('x25519');
  const next = { ...rec };
  next.pubkey = String(publicKey.export({ type: 'spki', format: 'pem' }));
  next.enckey = String(enc.publicKey.export({ type: 'spki', format: 'pem' }));
  next.rotated = new Date().toISOString();
  delete next.signature;
  next.signature = signing.sign(next);
  saveIdentity(next);

  // старые файлы ключей перезаписываем: ими больше нельзя подписать
  fs.writeFileSync(path.join(DIR, id + '.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(path.join(DIR, id + '.enc.key'), enc.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  appendIndex({ id, name: rec.name, role: rec.role, rights: rec.rights, issued: rec.issued, expires: rec.expires, revoked: false, rotated: next.rotated });

  console.log('ключи заменены: ' + rec.name + ' (' + id + ')');
  console.log('  старые ключи больше не действуют, новые лежат в ' + path.relative(ROOT, path.join(DIR, id + '.key')));
  console.log('  передай участнику новые файлы лично');
  return 0;
}


// --- подключение нового сотрудника без передачи приватного ключа ---------
// Сотрудник делает ключи у себя и присылает только публичные (код).
// Владелец регистрирует код и выдаёт id. Приватный ключ не покидает машину сотрудника.

function cmdKeygen() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const enc = crypto.generateKeyPairSync('x25519');
  const req = {
    v: 1,
    pubkey: String(publicKey.export({ type: 'spki', format: 'pem' })),
    enckey: String(enc.publicKey.export({ type: 'spki', format: 'pem' })),
    at: new Date().toISOString(),
  };
  const code = Buffer.from(JSON.stringify(req), 'utf8').toString('base64');
  ensureDir();
  fs.writeFileSync(path.join(DIR, 'pending.key'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(path.join(DIR, 'pending.enc.key'), enc.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log('ключи созданы у вас, приватные никуда не уходят');
  console.log('передайте владельцу этот код одним сообщением:');
  console.log('');
  console.log(code);
  console.log('');
  console.log('после того как владелец выдаст id: node tools/identity.js adopt <id>');
  return 0;
}

function cmdRegister() {
  const code = process.argv[3] || '';
  const name = arg('--name', '');
  const role = arg('--role', 'staff');
  const days = Number(arg('--days', 3));
  if (!code || !name) {
    console.log('нужно: identity.js register <код> --name "Анна" --role engineer --days 3');
    return 2;
  }
  let req;
  try {
    req = JSON.parse(Buffer.from(code, 'base64').toString('utf8'));
  } catch (e) {
    console.log('код не читается: ' + String(e.message).slice(0, 60));
    return 2;
  }
  if (!req.pubkey || !req.enckey) {
    console.log('в коде нет публичных ключей');
    return 2;
  }
  const roleRights = roles.rightsOf(role);
  if (role && !roleRights) {
    console.log('роли «' + role + '» нет — сначала создай её: node tools/roles.js add ' + role + ' --rights "..."');
    return 2;
  }
  const id = 'p' + crypto.randomBytes(3).toString('hex');
  const rec = {
    id, name, role,
    rights: roleRights || [],
    issued: new Date().toISOString(),
    expires: daysFromNow(days),
    pubkey: req.pubkey,
    enckey: req.enckey,
    via: 'code',
    revoked: false,
  };
  rec.signature = signing.sign(rec);
  saveIdentity(rec);
  appendIndex({ id, name, role, rights: rec.rights, issued: rec.issued, expires: rec.expires, revoked: false });
  console.log('участник зарегистрирован из кода: ' + name);
  console.log('  id:    ' + id);
  console.log('  роль:  ' + role + ' · права: ' + (rec.rights.join(', ') || '—'));
  console.log('  до:    ' + rec.expires.slice(0, 10));
  console.log('  ключей на этой машине нет — приватный остался у сотрудника');
  console.log('  передайте сотруднику только id: ' + id);
  return 0;
}

function cmdAdopt() {
  const id = process.argv[3];
  if (!id) {
    console.log('нужно: identity.js adopt <id>');
    return 2;
  }
  const pk = path.join(DIR, 'pending.key');
  const ek = path.join(DIR, 'pending.enc.key');
  if (!fs.existsSync(pk)) {
    console.log('нет созданных ключей — сначала node tools/identity.js keygen');
    return 2;
  }
  fs.renameSync(pk, path.join(DIR, id + '.key'));
  if (fs.existsSync(ek)) fs.renameSync(ek, path.join(DIR, id + '.enc.key'));
  console.log('ключи привязаны к id ' + id);
  console.log('дальше: node tools/control.js url <адрес сервиса> && node tools/control.js lease ' + id);
  return 0;
}


// Показать код по уже созданным ключам (без перевыпуска)
function cmdCode() {
  const pk = path.join(DIR, 'pending.key');
  if (!fs.existsSync(pk)) {
    console.log('нет ключей: сначала node tools/identity.js keygen');
    return 2;
  }
  const pub = crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(pk, 'utf8')));
  const ek = path.join(DIR, 'pending.enc.key');
  const encPub = ek ? crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(ek, 'utf8'))) : null;
  const req = {
    v: 1,
    pubkey: String(pub.export({ type: 'spki', format: 'pem' })),
    enckey: encPub ? String(encPub.export({ type: 'spki', format: 'pem' })) : '',
    at: new Date().toISOString(),
  };
  console.log(Buffer.from(JSON.stringify(req), 'utf8').toString('base64'));
  return 0;
}

const cmd = (process.argv[2] || 'list').toLowerCase();
const map = { issue: cmdIssue, list: cmdList, show: cmdShow, challenge: cmdChallenge, check: cmdCheck, renew: cmdRenew, revoke: cmdRevoke, rotate: cmdRotate, keygen: cmdKeygen, register: cmdRegister, adopt: cmdAdopt, code: cmdCode };
if (!map[cmd]) {
  console.log('команды: keygen | register | adopt | issue | list | show | challenge | check | renew | rotate | revoke');
  process.exit(2);
}
process.exit(map[cmd]());
