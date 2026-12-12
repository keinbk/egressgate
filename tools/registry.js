// Реестр артефактов: в него попадает только то, что прошло сертификацию.
//
//   node tools/registry.js add <файл> --cert certs/<id>.json [--meta '{"kind":"estimate"}']
//   node tools/registry.js list [--kind estimate]
//   node tools/registry.js verify            перепроверить хеши всех записей
//
// Правила:
//   • без сертификата запись не принимается (код 4);
//   • хеш файла должен совпадать с сертификатом, срок сертификата не истёк (код 5);
//   • при verify файл пересчитывается заново: подмена видна, запись помечается битой.
//
// Реестр — append-only: старые записи не переписываются, только помечаются.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
// каталоги можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const CERTS_DIR = process.env.EGRESSGATE_CERTS ? String(process.env.EGRESSGATE_CERTS) : path.join(ROOT, 'certs');
const REG = path.join(DATA, 'registry.jsonl');

function sha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (e) {
    return '';
  }
}

function rows() {
  if (!fs.existsSync(REG)) return [];
  return fs.readFileSync(REG, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch (e) { return null; }
  }).filter(Boolean);
}

function append(rec) {
  fs.mkdirSync(path.dirname(REG), { recursive: true });
  fs.appendFileSync(REG, JSON.stringify(rec) + '\n', 'utf8');
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function cmdAdd() {
  const file = process.argv[3];
  const certFile = arg('--cert', '');
  if (!file) {
    console.log('нужно: registry.js add <файл> --cert certs/<id>.json');
    return 2;
  }
  if (!certFile) {
    console.log('без сертификата в реестр не принимаем — сначала certify');
    return 4;
  }
  if (!fs.existsSync(file)) {
    console.log('файла нет: ' + file);
    return 2;
  }
  if (!fs.existsSync(certFile)) {
    console.log('сертификата нет: ' + certFile);
    return 4;
  }
  let cert;
  try {
    cert = JSON.parse(fs.readFileSync(certFile, 'utf8'));
  } catch (e) {
    console.log('сертификат не читается: ' + e.message);
    return 4;
  }
  if (cert.verdict !== 'пройдено' && cert.verdict !== 'passed') {
    console.log('сертификат не пройден: ' + cert.verdict);
    return 4;
  }
  const created = new Date(cert.created || cert.date || 0).getTime();
  const ttlH = Number(cert.ttl_hours || 24);
  if (created && Date.now() - created > ttlH * 3600000) {
    console.log('сертификат просрочен (живёт ' + ttlH + ' ч)');
    return 5;
  }
  const actual = sha256(file);
  if (cert.hash && actual !== cert.hash) {
    console.log('хеш не совпадает с сертификатом — файл менялся после проверки');
    return 5;
  }
  let meta = {};
  const m = arg('--meta', '');
  if (m) {
    try { meta = JSON.parse(m); } catch (e) { console.log('--meta не JSON'); return 2; }
  }
  const rec = {
    at: new Date().toISOString(),
    file: path.basename(file),
    path: path.relative(ROOT, path.resolve(file)),
    hash: actual,
    cert: path.basename(certFile),
    meta,
  };
  append(rec);
  console.log('в реестре: ' + rec.file + ' · хеш ' + actual.slice(0, 12) + ' · сертификат ' + rec.cert);
  return 0;
}

function cmdList() {
  const kind = arg('--kind', '');
  const all = rows();
  const list = kind ? all.filter((r) => (r.meta || {}).kind === kind) : all;
  if (!list.length) {
    console.log('реестр пуст');
    return 0;
  }
  console.log('записей: ' + list.length);
  for (const r of list.slice(-20)) {
    console.log('  ' + String(r.at).slice(0, 16).replace('T', ' ') + '  ' + String(r.file).slice(0, 40).padEnd(40) + ' ' + String((r.meta || {}).kind || ''));
  }
  return 0;
}

function cmdVerify() {
  const all = rows();
  if (!all.length) {
    console.log('реестр пуст');
    return 0;
  }
  let ok = 0;
  let broken = 0;
  const signing = require('./lib/signing');
  const CERTS = CERTS_DIR;
  for (const r of all) {
    const p = path.join(ROOT, r.path || '');
    const now = sha256(p);
    if (!now) {
      broken++;
      console.log('  ✗ нет файла: ' + r.file);
      continue;
    }
    if (now !== r.hash) {
      broken++;
      console.log('  ✗ подменён: ' + r.file);
      continue;
    }
    // сертификат, на который ссылается запись, должен быть подписан и совпадать по хешу
    const certFile = path.join(CERTS, r.cert || '');
    if (!r.cert || !fs.existsSync(certFile)) {
      broken++;
      console.log('  ✗ нет сертификата: ' + r.file);
      continue;
    }
    let cert;
    try {
      cert = JSON.parse(fs.readFileSync(certFile, 'utf8'));
    } catch (e) {
      broken++;
      console.log('  ✗ сертификат не читается: ' + r.file);
      continue;
    }
    const sig = cert.signature;
    const copy = { ...cert };
    delete copy.signature;
    if (!signing.verify(copy, sig)) {
      broken++;
      console.log('  ✗ подпись сертификата не сходится: ' + r.file);
      continue;
    }
    if (cert.hash && cert.hash !== now) {
      broken++;
      console.log('  ✗ хеш сертификата не совпадает с файлом: ' + r.file);
      continue;
    }
    ok++;
  }
  console.log('проверено: ' + all.length + ' · целых: ' + ok + ' · битых: ' + broken);
  return broken ? 5 : 0;
}

const cmd = (process.argv[2] || 'list').toLowerCase();
let code = 2;
if (cmd === 'add') code = cmdAdd();
else if (cmd === 'list') code = cmdList();
else if (cmd === 'verify') code = cmdVerify();
else console.log('команды: add | list | verify');
process.exit(code);
