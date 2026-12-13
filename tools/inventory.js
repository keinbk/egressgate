// Опись результата: один подписанный документ на пакет — файлы, проверки, производитель.
//
//   node tools/inventory.js make --flow f1 [--file "КП.pdf" …] [--out opis.json]
//   node tools/inventory.js verify opis.json [--dir <каталог>]
//   node tools/inventory.js show opis.json
//
// Зачем. Сертификат говорит «этот файл проверен и его можно выпускать». Опись — это
// документ «что уходит заказчику целиком»: каждый файл с хешем и размером, какие
// проверки пройдены, кто произвёл (узел, аренда, поколение), на какой сертификат
// опирается. Проверяющий сверяет хеши и подпись нашим порядком (lib/canon) и не
// запускает наш код.
//
// Формат наш: schema «egress.inventory/1», имена и порядок подписи свои. Чужим
// спецификациям не соответствуем и не заявляем об этом; если понадобится обмен,
// для этого будет отдельный адаптер, а не переделка описи.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const canon = require('./lib/canon');
const signing = require('./lib/signing');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const CERTS = process.env.EGRESSGATE_CERTS ? String(process.env.EGRESSGATE_CERTS) : path.join(ROOT, 'certs');
const SCHEMA = 'egress.inventory/1';

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flags(name) {
  const out = [];
  process.argv.forEach((a, i) => { if (a === name && process.argv[i + 1]) out.push(process.argv[i + 1]); });
  return out;
}
function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}
function sha(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (e) { return ''; }
}
function rel(file) {
  const abs = path.resolve(file);
  const inside = path.relative(ROOT, abs);
  return inside.startsWith('..') ? path.basename(abs) : inside.replace(/\\/g, '/');
}

function describe(file) {
  const h = sha(file);
  if (!h) return null;
  const st = fs.statSync(file);
  return { file: path.basename(file), path: rel(file), sha256: h, size: Number(st.size) };
}

function flows() {
  const st = readJson(path.join(DATA, 'conntrack.json'), { flows: [] });
  return st.flows || [];
}

function build(opts) {
  const o = opts || {};
  const flow = flows().find((f) => String(f.id) === String(o.flow));
  if (!flow) return { refused: 'нет соединения ' + o.flow };
  const certFile = path.join(CERTS, o.flow + '.json');
  if (!fs.existsSync(certFile)) return { refused: 'у потока нет сертификата: сначала certify' };
  const cert = readJson(certFile, null);
  if (!cert) return { refused: 'сертификат не читается' };

  const main = flow.file || '';
  if (!main || !fs.existsSync(main)) return { refused: 'файла сертификата нет на месте: ' + (main || '—') };
  const files = [];
  const mainRow = describe(main);
  if (!mainRow) return { refused: 'главный файл не читается' };
  files.push(mainRow);
  for (const extra of o.extra || []) {
    if (!fs.existsSync(extra)) return { refused: 'вложения нет: ' + extra };
    const row = describe(extra);
    if (!row) return { refused: 'вложение не читается: ' + extra };
    if (files.some((f) => f.sha256 === row.sha256)) continue;
    files.push(row);
  }

  const producer = cert.producer || null;
  const body = {
    schema: SCHEMA,
    created_at: new Date().toISOString(),
    task: String(flow.task || cert.task || ''),
    files,
    checks: (cert.checks || []).map((c) => ({ name: String(c.check || ''), pass: c.pass === true ? 'да' : (c.pass === 'waived' ? 'снята' : 'нет'), note: String(c.note || '').slice(0, 200) })),
    certificate: {
      id: String(cert.id || o.flow),
      hash: String(cert.hash || ''),
      verdict: String(cert.verdict || ''),
      ttl_hours: Number(cert.ttl_hours || 0),
    },
    gate: { key: signing.fingerprint() },
  };
  // порядок подписи не принимает null: нечего указывать — ключа просто нет
  if (producer) {
    const p = { node: String(producer.node || '') };
    if (producer.lease) p.lease = { task: String(producer.lease.task_id || ''), gen: Number(producer.lease.gen || 0) };
    const inputSha = String((producer.input || {}).sha256 || '');
    if (inputSha) p.input_sha256 = inputSha;
    body.producer = p;
  }
  signing.ensureKeys();
  const key = crypto.createPrivateKey(fs.readFileSync(signing.PRIV, 'utf8'));
  const signature = crypto.sign(null, canon.bytes(body), key).toString('base64');
  return { inventory: { ...body, signature, signed_by: 'система' } };
}

function verify(inv, opts) {
  const o = opts || {};
  if (!inv || inv.schema !== SCHEMA) return { ok: false, why: 'это не опись нашего формата' };
  const body = { ...inv };
  const signature = body.signature;
  delete body.signature;
  delete body.signed_by;
  if (!signature) return { ok: false, why: 'нет подписи' };
  if (!fs.existsSync(signing.PUB)) return { ok: false, why: 'нечем проверять: нет публичного ключа системы' };
  let sigOk = false;
  try {
    sigOk = crypto.verify(null, canon.bytes(body), crypto.createPublicKey(fs.readFileSync(signing.PUB, 'utf8')), Buffer.from(String(signature), 'base64'));
  } catch (e) { sigOk = false; }
  if (!sigOk) return { ok: false, why: 'подпись не сходится — опись правили' };

  const base = o.dir || ROOT;
  for (const f of inv.files || []) {
    const p = path.resolve(base, f.path || f.file || '');
    const h = sha(p);
    if (!h) return { ok: false, why: 'файла нет: ' + (f.file || f.path) };
    if (h !== f.sha256) return { ok: false, why: 'файл подменён: ' + (f.file || f.path) };
    if (f.size && Number(f.size) !== Number(fs.statSync(p).size)) return { ok: false, why: 'размер не тот: ' + (f.file || f.path) };
  }
  return { ok: true, why: '' };
}

function show(inv) {
  console.log('опись:      ' + inv.schema + ' · ' + inv.created_at);
  console.log('задача:     ' + (inv.task || '—'));
  console.log('сертификат: ' + inv.certificate.id + ' · ' + inv.certificate.verdict + ' · ключ ' + inv.gate.key);
  if (inv.producer) {
    console.log('производитель: ' + inv.producer.node
      + (inv.producer.lease ? ' · аренда ' + inv.producer.lease.task + ' поколение ' + inv.producer.lease.gen : ''));
  }
  console.log('файлов: ' + (inv.files || []).length);
  for (const f of inv.files || []) console.log('  ' + f.file.padEnd(40) + String(f.size).padStart(9) + ' Б  ' + f.sha256.slice(0, 16) + '…');
  console.log('проверок: ' + (inv.checks || []).length);
  for (const c of inv.checks || []) console.log('  ' + String(c.pass).padEnd(6) + c.name);
  console.log('подпись:    ' + (inv.signature || 'нет').slice(0, 24) + '… (' + (inv.signed_by || '?') + ')');
}

function main() {
  const [cmd, file] = process.argv.slice(2);
  if (cmd === 'make') {
    const r = build({ flow: arg('--flow'), extra: flags('--file') });
    if (r.refused) { console.log('ОТКАЗ: ' + r.refused); return 2; }
    const out = arg('--out', '');
    if (!out) { process.stdout.write(JSON.stringify(r.inventory, null, 1) + '\n'); return 0; }
    fs.writeFileSync(out, JSON.stringify(r.inventory, null, 1), 'utf8');
    console.log('опись: ' + out + ' · файлов ' + r.inventory.files.length + ' · ' + r.inventory.schema);
    return 0;
  }
  if (cmd === 'verify') {
    if (!file) { console.log('нужно: inventory.js verify <опись.json> [--dir каталог]'); return 2; }
    const inv = readJson(file, null);
    const r = verify(inv, { dir: arg('--dir', '') });
    console.log(r.ok ? 'опись в порядке: файлов ' + (inv.files || []).length + ', проверок ' + (inv.checks || []).length : 'ОТКАЗ: ' + r.why);
    return r.ok ? 0 : 5;
  }
  if (cmd === 'show') {
    if (!file) { console.log('нужно: inventory.js show <опись.json>'); return 2; }
    show(readJson(file, null));
    return 0;
  }
  console.log('команды: make --flow <id> [--file …] [--out f] | verify <f> | show <f>');
  return 2;
}

if (require.main === module) process.exit(main());

module.exports = { build, verify, SCHEMA };
