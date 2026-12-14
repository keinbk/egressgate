// Подпись артефакта участником: кто именно проверил и подписал.
//
//   node tools/sign.js sign <файл> --as <id>        подписать и передать на шлюз (если адрес задан)
//   node tools/sign.js sign <файл> --as <id> --no-submit   только локально
//   node tools/sign.js verify <файл>                проверить подпись
//   node tools/sign.js list                         что подписано
//
// Смысл: сертификат говорит «файл проверен», но не говорит «кем». Для смет важно,
// чтобы подписал именно сметчик с правом sign:estimates, а не кто угодно.
//
// Подпись кладётся в data/signatures/<sha256>.json и покрывает хеш файла, автора и время.
// Шлюз при выпуске сметы проверяет: есть подпись, она валидна, у подписавшего есть право.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ids = require('./lib/identities');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const SIGS = path.join(DATA, 'signatures');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function sha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (e) {
    return '';
  }
}

// Права берутся из подписанной записи удостоверения, а не из roles.json.
// Роль — заготовка при выдаче: сменили права роли — выданное удостоверение
// остаётся с теми, что подписаны; чтобы получить новые, его надо перевыпустить
// (identity.js renew), и это будет видно в подписанных данных.
function rightsOf(rec) {
  return ids.rightsOf(rec);
}

function sigFile(hash) {
  return path.join(SIGS, hash + '.json');
}

async function cmdSign() {
  const file = process.argv[3];
  const id = arg('--as', '');
  if (!file || !id) {
    console.log('нужно: sign.js sign <файл> --as <id>');
    return 2;
  }
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(abs)) {
    console.log('файла нет: ' + file);
    return 2;
  }
  const found = ids.load(id);
  if (!found.ok) {
    console.log('ОТКАЗ: ' + found.why);
    return 4;
  }
  const rec = found.rec;
  // одна проверка удостоверения на весь проект: подпись системы, срок, отзыв
  const chk = ids.verify(rec);
  if (!chk.ok) { console.log('ОТКАЗ: ' + chk.why); return 5; }

  const keyFile = path.join(DIR, id + '.key');
  if (!fs.existsSync(keyFile)) {
    console.log('ОТКАЗ: нет приватного ключа ' + id + ' на этой машине');
    return 5;
  }
  const rights = rightsOf(rec);
  if (!rights.includes('sign:estimates')) {
    console.log('ОТКАЗ: у ' + rec.name + ' нет права sign:estimates (права: ' + (rights.join(', ') || '—') + ')');
    return 6;
  }

  const hash = sha256(abs);
  const at = new Date().toISOString();
  const payload = { hash, file: path.basename(abs), by: id, name: rec.name, role: rec.role, at, purpose: 'estimates' };
  const priv = crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));
  const sig = crypto.sign(null, Buffer.from(JSON.stringify(payload), 'utf8'), priv).toString('base64');

  fs.mkdirSync(SIGS, { recursive: true });
  fs.writeFileSync(sigFile(hash), JSON.stringify({ ...payload, signature: sig }, null, 1), 'utf8');
  console.log('подписано: ' + path.basename(abs));
  console.log('  кем:    ' + rec.name + ' (' + rec.role + ')');
  console.log('  хеш:    ' + hash.slice(0, 16) + '…');
  console.log('  когда:  ' + at.slice(0, 16).replace('T', ' '));

  // подпись сразу уходит на шлюз, если адрес сервиса известен: без этого файл
  // приходилось бы передавать руками, и «подписал» не значило бы «шлюз знает»
  const baseUrl = controlBase();
  if (!baseUrl) return 0;
  if (process.argv.includes('--no-submit')) {
    console.log('  на шлюз не передаю (--no-submit)');
    return 0;
  }
  try {
    const r = await fetch(baseUrl + '/api/signature', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload, signature: sig }),
    });
    const d = await r.json();
    if (d.ok) console.log('  передано на шлюз: ' + baseUrl + ' · принято ' + (d.by || ''));
    else console.log('  шлюз подпись не принял: ' + (d.error || '?') + ' (локальная подпись осталась)');
  } catch (e) {
    console.log('  шлюз недоступен: ' + String(e.message).slice(0, 60) + ' (локальная подпись осталась)');
  }
  return 0;
}

// адрес сервиса: переменная окружения или data/control.json (тот же, что у control.js)
function controlBase() {
  if (process.env.EGRESSGATE_CONTROL_URL) return String(process.env.EGRESSGATE_CONTROL_URL).replace(/\/$/, '');
  try {
    const c = JSON.parse(fs.readFileSync(path.join(DATA, 'control.json'), 'utf8'));
    return String(c.url || '').replace(/\/$/, '');
  } catch (e) {
    return '';
  }
}

function checkSignature(hash) {
  const f = sigFile(hash);
  if (!fs.existsSync(f)) return { ok: false, why: 'нет подписи' };
  let rec;
  try { rec = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return { ok: false, why: 'подпись не читается' }; }
  if (!rec || !rec.by) return { ok: false, why: 'в подписи не указан автор' };
  // удостоверение проверяем тем же кодом, что и весь проект: подпись системы,
  // обязательный срок, отзыв. Самодельный файл в data/identities без подписи
  // системы не действует — ключ в нём чужой, и подпись ничего не доказывает.
  const ident = ids.loadChecked(rec.by);
  if (!ident.ok) return { ok: false, why: 'удостоверение подписавшего: ' + ident.why };
  const payload = { hash: rec.hash, file: rec.file, by: rec.by, name: rec.name, role: rec.role, at: rec.at, purpose: rec.purpose };
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(JSON.stringify(payload), 'utf8'), crypto.createPublicKey(ident.rec.pubkey), Buffer.from(rec.signature || '', 'base64'));
  } catch (e) {
    ok = false;
  }
  if (!ok) return { ok: false, why: 'подпись не сходится' };
  // права — из подписанной записи удостоверения, а не из roles.json
  if (!ids.hasRight(ident.rec, 'sign:estimates')) return { ok: false, why: 'у подписавшего нет права sign:estimates' };
  return { ok: true, by: ident.rec.name, role: ident.rec.role, at: rec.at };
}

function cmdVerify() {
  const file = process.argv[3];
  if (!file) { console.log('нужно: sign.js verify <файл>'); return 2; }
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  const hash = sha256(abs);
  if (!hash) { console.log('файла нет: ' + file); return 2; }
  const r = checkSignature(hash);
  if (!r.ok) {
    console.log('ОТКАЗ: ' + r.why);
    return 5;
  }
  console.log('подпись действительна: ' + r.by + ' (' + r.role + '), ' + String(r.at).slice(0, 16).replace('T', ' '));
  return 0;
}

function cmdList() {
  if (!fs.existsSync(SIGS)) { console.log('подписей нет'); return 0; }
  const files = fs.readdirSync(SIGS).filter((f) => f.endsWith('.json'));
  if (!files.length) { console.log('подписей нет'); return 0; }
  console.log('подписей: ' + files.length);
  for (const f of files.slice(-20)) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(SIGS, f), 'utf8'));
      console.log('  ' + String(r.at).slice(0, 16).replace('T', ' ') + '  ' + String(r.file).slice(0, 30).padEnd(30) + r.name);
    } catch (e) {}
  }
  return 0;
}

module.exports = { checkSignature, sha256 };

if (require.main === module) {
  const cmd = (process.argv[2] || '').toLowerCase();
  (async () => {
    let code = 2;
    if (cmd === 'sign') code = await cmdSign();
    else if (cmd === 'verify') code = cmdVerify();
    else if (cmd === 'list') code = cmdList();
    else console.log('команды: sign <файл> --as <id> [--no-submit] | verify <файл> | list');
    process.exit(code);
  })();
}
