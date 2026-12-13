// Паспорт узла: что узел умеет, кому он это заявляет и чем подписано.
//
//   node tools/passport.js make --node py-prices-1                собрать из профиля узла
//   node tools/passport.js make --node py-prices-1 --out p.json   в файл
//   node tools/passport.js publish p.json                         положить в data/passports
//   node tools/passport.js verify p.json                          проверить подпись
//   node tools/passport.js show p.json                            прочитать
//   node tools/passport.js list                                   что опубликовано
//
// Зачем: сейчас возможности узла лежат только в data/workers.json хаба, и узнать их
// можно лишь заглянув на хаб руками. Паспорт — это подписанное описание, которое
// узел предъявляет сети: имя, профиль, что умеет, какие файлы берёт и отдаёт,
// отпечаток своего ключа. Раскладывается по адресу /noda/<id>.json (см. passport_server.js).
//
// Формат наш: schema «egress.passport/1», подпись считается нашим порядком (lib/canon).
// Чужие схемы описания агентов мы не копируем и соответствия им не заявляем.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const canon = require('./lib/canon');
const signing = require('./lib/signing');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'passports');
const SCHEMA = 'egress.passport/1';
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function list(value) {
  return String(value || '').split(',').map((x) => x.trim()).filter(Boolean);
}
function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}

function fingerprint(pem) {
  try {
    const der = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
    return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
  } catch (e) { return ''; }
}

function worker(node) {
  const d = readJson(path.join(DATA, 'workers.json'), { workers: [] });
  const rows = Array.isArray(d) ? d : (d.workers || []);
  return rows.find((w) => w.id === node) || null;
}

function identity(node) {
  return readJson(path.join(DATA, 'identities', node + '.json'), null);
}

function signer(node) {
  const own = path.join(DATA, 'identities', node + '.key');
  if (fs.existsSync(own)) return { key: fs.readFileSync(own, 'utf8'), by: 'узел' };
  signing.ensureKeys();
  return { key: fs.readFileSync(signing.PRIV, 'utf8'), by: 'система' };
}

function build(opts) {
  const o = opts || {};
  const node = String(o.node || '');
  if (!ID.test(node)) throw new Error('нужен --node: латиница, цифры, точка, дефис (до 64)');
  const w = worker(node);
  const ident = identity(node);
  const can = list(o.can).length ? list(o.can) : (w ? (w.capabilities || []) : []);
  if (!can.length) throw new Error('узлу нечего заявлять: нет --can и нет записи работника в workers.json');

  const { key, by } = signer(node);
  const pub = by === 'узел'
    ? (ident && ident.pubkey ? ident.pubkey : '')
    : fs.readFileSync(signing.PUB, 'utf8');

  const body = {
    schema: SCHEMA,
    node,
    name: String(o.name || (ident && ident.name) || node),
    profile: String(o.profile || (w && w.profile_id) || ''),
    can,
    input: list(o.input).length ? list(o.input) : ['json'],
    output: list(o.output).length ? list(o.output) : ['json'],
    key: fingerprint(pub),
    hub: String(o.hub || ''),
    published_at: String(o.at || new Date().toISOString()),
  };
  const signature = crypto.sign(null, canon.bytes(body), crypto.createPrivateKey(key)).toString('base64');
  return { ...body, signature, signed_by: by };
}

function verify(pass) {
  if (!pass || pass.schema !== SCHEMA) return { ok: false, why: 'это не паспорт нашего формата' };
  if (!pass.signature) return { ok: false, why: 'нет подписи' };
  const body = { ...pass };
  delete body.signature;
  delete body.signed_by;

  let pub = null;
  if (pass.signed_by === 'узел') {
    const ident = identity(pass.node);
    if (!ident || !ident.pubkey) return { ok: false, why: 'нет удостоверения узла ' + pass.node };
    pub = ident.pubkey;
  } else if (fs.existsSync(signing.PUB)) {
    pub = fs.readFileSync(signing.PUB, 'utf8');
  }
  if (!pub) return { ok: false, why: 'нечем проверять: нет публичного ключа' };

  let ok = false;
  try {
    ok = crypto.verify(null, canon.bytes(body), crypto.createPublicKey(pub), Buffer.from(String(pass.signature), 'base64'));
  } catch (e) { ok = false; }
  if (!ok) return { ok: false, why: 'подпись не сходится' };
  const fp = fingerprint(pub);
  if (pass.key && pass.key !== fp) return { ok: false, why: 'отпечаток ключа не совпадает с удостоверением' };
  return { ok: true, why: '' };
}

function publish(file) {
  const pass = readJson(file, null);
  if (!pass) return { ok: false, why: 'файл не читается: ' + file };
  const v = verify(pass);
  if (!v.ok) return { ok: false, why: 'не публикую: ' + v.why };
  if (!ID.test(String(pass.node))) return { ok: false, why: 'плохое имя узла в паспорте' };
  fs.mkdirSync(DIR, { recursive: true });
  const out = path.join(DIR, pass.node + '.json');
  fs.writeFileSync(out, JSON.stringify(pass, null, 1), 'utf8');
  return { ok: true, path: out, passport: pass };
}

function show(pass) {
  console.log('паспорт:   ' + pass.schema);
  console.log('узел:      ' + pass.node + ' — ' + pass.name);
  console.log('профиль:   ' + (pass.profile || '—'));
  console.log('умеет:     ' + (pass.can || []).join(', '));
  console.log('вход:      ' + (pass.input || []).join(', '));
  console.log('выход:     ' + (pass.output || []).join(', '));
  console.log('ключ:      ' + (pass.key || '—') + ' (' + (pass.signed_by || '?') + ')');
  console.log('адрес:     ' + (pass.hub || '—'));
  console.log('опубликован: ' + pass.published_at);
}

function main() {
  const [cmd, file] = process.argv.slice(2);
  if (cmd === 'make') {
    const pass = build({
      node: arg('--node'), name: arg('--name'), profile: arg('--profile'), can: arg('--can'),
      input: arg('--input'), output: arg('--output'), hub: arg('--hub'), at: arg('--at'),
    });
    const out = arg('--out', '');
    if (out) {
      fs.writeFileSync(out, JSON.stringify(pass, null, 1), 'utf8');
      console.log('паспорт: ' + out + ' · ' + pass.node + ' · умеет: ' + pass.can.join(', '));
    } else {
      process.stdout.write(JSON.stringify(pass, null, 1) + '\n');
    }
    return 0;
  }
  if (cmd === 'publish') {
    if (!file) { console.log('нужно: passport.js publish <паспорт.json>'); return 2; }
    const r = publish(file);
    if (!r.ok) { console.log('ОТКАЗ: ' + r.why); return 5; }
    console.log('опубликован: ' + r.path);
    console.log('адрес: /noda/' + r.passport.node + '.json');
    return 0;
  }
  if (cmd === 'verify') {
    if (!file) { console.log('нужно: passport.js verify <паспорт.json>'); return 2; }
    const pass = readJson(file, null);
    const r = verify(pass);
    console.log(r.ok ? 'паспорт в порядке: ' + pass.node + ' · ключ ' + pass.key : 'ОТКАЗ: ' + r.why);
    return r.ok ? 0 : 5;
  }
  if (cmd === 'show') {
    if (!file) { console.log('нужно: passport.js show <паспорт.json>'); return 2; }
    show(readJson(file, null));
    return 0;
  }
  if (cmd === 'list') {
    const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json')) : [];
    if (!files.length) { console.log('паспортов нет — passport.js publish'); return 0; }
    console.log('паспортов: ' + files.length + ' · каталог ' + DIR);
    for (const f of files.sort()) {
      const p = readJson(path.join(DIR, f), {});
      console.log('  ' + String(p.node || f).padEnd(18) + String(p.profile || '—').padEnd(12) + (p.can || []).join(','));
    }
    return 0;
  }
  console.log('команды: make | publish <файл> | verify <файл> | show <файл> | list');
  return 2;
}

if (require.main === module) process.exit(main());

module.exports = { build, verify, publish, SCHEMA, DIR, ID };
