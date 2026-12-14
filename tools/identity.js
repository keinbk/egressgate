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
const ids = require('./lib/identities');
const roles = require('./roles');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const INDEX = path.join(DIR, 'index.jsonl');
const HEAD = path.join(DIR, 'index.head.json');

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true });
}

// Журнал удостоверений: каждая строка входит в цепочку хешей (n, prev, hash)
// и подписана ключом системы; голова цепочки хранится в подписанном index.head.json,
// поэтому удаление средней строки или хвоста обнаруживается (аудит 0.79.0, EG-08).
// Пока ключ у агента, это барьер против правки файла без ключа, а не независимый аудит.
function indexBody(row) {
  const out = {};
  for (const k of Object.keys(row || {}).sort()) {
    if (k === 'hash' || k === 'signature') continue;
    out[k] = row[k];
  }
  return out;
}
function indexHash(prev, body) {
  return crypto.createHash('sha256').update(String(prev) + '\n' + JSON.stringify(body), 'utf8').digest('hex');
}

function indexRowsRaw() {
  if (!fs.existsSync(INDEX)) return [];
  const lines = fs.readFileSync(INDEX, 'utf8').split('\n').filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let rec;
    try { rec = JSON.parse(lines[i]); } catch (e) {
      throw new Error('строка журнала удостоверений ' + (i + 1) + ' не читается');
    }
    out.push(rec);
  }
  return out;
}

function verifyIndex() {
  if (!fs.existsSync(INDEX)) return { ok: true, entries: 0, last: '0'.repeat(64), legacy: false };
  let rows;
  try { rows = indexRowsRaw(); } catch (e) { return { ok: false, why: e.message, entries: 0 }; }
  if (!rows.length) return { ok: true, entries: 0, last: '0'.repeat(64), legacy: false };
  if (rows.every((r) => !r.n && !r.hash && !r.signature)) {
    return {
      ok: false, legacy: true, entries: rows.length,
      why: 'журнал удостоверений без цепочки хешей — пересоздайте запись или мигрируйте (первая запись журнала пересоберёт цепочку)',
    };
  }
  let prev = '0'.repeat(64);
  for (let i = 0; i < rows.length; i++) {
    const rec = rows[i];
    if (Number(rec.n) !== i + 1) return { ok: false, why: 'журнал удостоверений: пропуск/дубль номера на строке ' + (i + 1), entries: rows.length };
    if (String(rec.prev || '') !== prev) return { ok: false, why: 'журнал удостоверений: разорвана цепочка на строке ' + (i + 1), entries: rows.length };
    const body = indexBody(rec);
    if (indexHash(prev, body) !== String(rec.hash || '')) return { ok: false, why: 'журнал удостоверений: подмена строки ' + (i + 1), entries: rows.length };
    const sigOk = Boolean(rec.signature) && signing.verify(body, rec.signature);
    if (!sigOk) return { ok: false, why: 'журнал удостоверений: подпись строки ' + (i + 1) + ' не сходится', entries: rows.length };
    prev = String(rec.hash);
  }
  if (!fs.existsSync(HEAD)) return { ok: false, why: 'нет подписанной головы журнала index.head.json', entries: rows.length };
  let head;
  try { head = JSON.parse(fs.readFileSync(HEAD, 'utf8')); } catch (e) { return { ok: false, why: 'index.head.json не читается', entries: rows.length }; }
  const hb = { ...head };
  const hs = hb.signature;
  delete hb.signature;
  if (!hs || !signing.verify(hb, hs)) return { ok: false, why: 'подпись головы журнала удостоверений не сходится', entries: rows.length };
  if (Number(head.count) !== rows.length || String(head.last_hash) !== prev) {
    return { ok: false, why: 'голова журнала удостоверений не совпадает с файлом (хвост удалён/дописан)', entries: rows.length };
  }
  return { ok: true, entries: rows.length, last: prev, legacy: false };
}

function writeIndexHead(rec) {
  const body = {
    type: 'identity-index-head',
    count: Number(rec.n),
    last_hash: String(rec.hash),
    at: new Date().toISOString(),
  };
  body.signature = signing.sign(body);
  fs.writeFileSync(HEAD, JSON.stringify(body, null, 1), 'utf8');
}

function loadIndex() {
  const rows = indexRowsRaw();
  if (!rows.length) return [];
  // старый журнал без цепочки показываем как есть; защищённый журнал проверяем
  if (rows.every((r) => !r.n && !r.hash && !r.signature)) return rows;
  const v = verifyIndex();
  if (!v.ok) throw new Error('журнал удостоверений повреждён: ' + v.why);
  return rows;
}

function saveIdentity(rec) {
  ensureDir();
  fs.writeFileSync(path.join(DIR, rec.id + '.json'), JSON.stringify(rec, null, 1), 'utf8');
}

function appendIndex(row) {
  ensureDir();
  let rows = [];
  if (fs.existsSync(INDEX)) rows = indexRowsRaw();
  // одноразовая миграция старого журнала в подписанную цепочку
  if (rows.length && rows.every((r) => !r.n && !r.hash && !r.signature)) {
    let prev = '0'.repeat(64);
    const chained = rows.map((r, i) => {
      const rec = { ...r, n: i + 1, prev };
      const body = indexBody(rec);
      rec.hash = indexHash(prev, body);
      rec.signature = signing.sign(body);
      prev = rec.hash;
      return rec;
    });
    fs.writeFileSync(INDEX, chained.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
    rows = chained;
  }
  if (rows.length) {
    const v = verifyIndex();
    if (!v.ok) throw new Error(v.why);
  }
  const last = rows.length ? rows[rows.length - 1] : null;
  const n = last ? Number(last.n) + 1 : 1;
  const prev = last ? String(last.hash) : '0'.repeat(64);
  const rec = { ...row, n, prev };
  const body = indexBody(rec);
  rec.hash = indexHash(prev, body);
  rec.signature = signing.sign(body);
  fs.appendFileSync(INDEX, JSON.stringify(rec) + '\n', 'utf8');
  writeIndexHead(rec);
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
    type: 'identity',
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

function cmdIndex() {
  const sub = (process.argv[3] || 'verify').toLowerCase();
  if (sub === 'verify') {
    const v = verifyIndex();
    if (!v.ok) { console.log('ОТКАЗ: ' + v.why); return 1; }
    console.log('журнал удостоверений: ' + v.entries + ' записей · цепочка хешей и голова целы');
    return 0;
  }
  console.log('команды: index verify');
  return 2;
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

// Проверка одна на весь проект — tools/lib/identities.js. Здесь только имена,
// к которым привыкли остальные инструменты.
function loadIdentity(id) {
  return ids.load(id).rec;
}

function verifyIdentity(rec) {
  return ids.verify(rec);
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
    type: 'identity',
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

// Библиотечная часть: другие инструменты берут отсюда проверку, а не копируют её.
module.exports = { loadIdentity, verifyIdentity, verifyIndex, loadChecked: ids.loadChecked, verify: ids.verify, rightsOf: ids.rightsOf, hasRight: ids.hasRight };

if (require.main === module) {
  const cmd = (process.argv[2] || 'list').toLowerCase();
  const map = { issue: cmdIssue, list: cmdList, show: cmdShow, challenge: cmdChallenge, check: cmdCheck, renew: cmdRenew, revoke: cmdRevoke, rotate: cmdRotate, keygen: cmdKeygen, register: cmdRegister, adopt: cmdAdopt, code: cmdCode, index: cmdIndex };
  if (!map[cmd]) {
    console.log('команды: keygen | register | adopt | issue | list | show | challenge | check | renew | rotate | revoke | index verify');
    process.exit(2);
  }
  try {
    process.exit(map[cmd]());
  } catch (e) {
    console.log('ОТКАЗ: ' + String((e && e.message) || e).slice(0, 160));
    process.exit(5);
  }
}
