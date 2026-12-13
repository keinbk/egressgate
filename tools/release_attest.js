// Манифест релиза: что именно выпущено, с какими хешами и чем подписано.
//
//   node tools/release_attest.js make [--version 0.78.0] [--tag v0.78.0] [--out release.json]
//   node tools/release_attest.js verify release.json [--dir <каталог>]
//   node tools/release_attest.js show release.json
//   node tools/release_attest.js attest release.json      GitHub-аттестация, если gh есть
//
// Зачем. Тег в git говорит «вот коммит». Манифест релиза говорит «вот собранный пакет,
// его хеш, версия, коммит и ключ, которым это подписано» — и проверяется офлайн нашим
// порядком подписи (lib/canon), без сети и без gh.
//
// Формат наш: schema «egress.release/1». Чужим спецификациям не соответствуем.
// GitHub-аттестация (gh attestation) — отдельный шаг: он не обязателен для проверки,
// но полезен, когда gh установлен и есть доступ к репозиторию.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const canon = require('./lib/canon');
const signing = require('./lib/signing');

const ROOT = path.join(__dirname, '..');
const SCHEMA = 'egress.release/1';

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
function tryRun(cmd, args, opts) {
  try {
    return { code: 0, out: String(execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000, ...(opts || {}) }) || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function describe(file) {
  const h = sha(file);
  if (!h) return null;
  const st = fs.statSync(file);
  return { file: path.basename(file), sha256: h, size: Number(st.size) };
}

// архив собираем из коммита git — без сети и без npm
function archive() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-arch-'));
  const file = path.join(tmp, 'source.zip');
  const r = tryRun('git', ['archive', '--format=zip', '-o', file, 'HEAD'], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.code !== 0 || !fs.existsSync(file)) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* уже нет */ }
    return { why: 'git archive недоступен: ' + String(r.out || '').slice(0, 120) };
  }
  return { file, why: '' };
}

function build(opts) {
  const o = opts || {};
  const pkg = readJson(path.join(ROOT, 'package.json'), {});
  const version = String(o.version || pkg.version || '');
  const head = tryRun('git', ['rev-parse', 'HEAD']);
  if (head.code !== 0) return { refused: 'это не git-репозиторий: ' + head.out.slice(0, 80) };
  const exact = tryRun('git', ['describe', '--tags', '--exact-match', 'HEAD'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = String(o.tag || (exact.code === 0 ? exact.out : ''));
  const dirty = tryRun('git', ['status', '--porcelain'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const files = [];
  // по умолчанию — то, чем проект себя объявляет; остальное добавляют флагом --file
  for (const f of (o.files && o.files.length ? o.files : ['package.json', 'CHANGELOG.md', 'README.md'])) {
    if (!fs.existsSync(f)) continue;
    const row = describe(f);
    if (!row) return { refused: 'файл не читается: ' + f };
    files.push(row);
  }
  let note = '';
  if (o.archive) {
    const a = archive();
    if (!a.file) return { refused: a.why };
    const row = describe(a.file);
    fs.copyFileSync(a.file, path.resolve(o.archive));
    try { fs.rmSync(path.dirname(a.file), { recursive: true, force: true }); } catch (e) { /* уже нет */ }
    const saved = describe(path.resolve(o.archive));
    if (row && saved) files.push(saved);
  }
  if (!files.length) return { refused: 'нечего класть в манифест: нет ни package.json, ни указанных файлов' };

  const body = {
    schema: SCHEMA,
    version,
    commit: head.out,
    tag,
    clean: dirty.code === 0 && !dirty.out,
    created_at: new Date().toISOString(),
    files,
    gate: { key: signing.fingerprint() },
  };
  signing.ensureKeys();
  const key = crypto.createPrivateKey(fs.readFileSync(signing.PRIV, 'utf8'));
  const signature = crypto.sign(null, canon.bytes(body), key).toString('base64');
  return { manifest: { ...body, signature, signed_by: 'система' } };
}

function verify(man, opts) {
  const o = opts || {};
  if (!man || man.schema !== SCHEMA) return { ok: false, why: 'это не манифест нашего формата' };
  const body = { ...man };
  const signature = body.signature;
  delete body.signature;
  delete body.signed_by;
  if (!signature) return { ok: false, why: 'нет подписи' };
  if (!fs.existsSync(signing.PUB)) return { ok: false, why: 'нечем проверять: нет ключа системы' };
  let sigOk = false;
  try {
    sigOk = crypto.verify(null, canon.bytes(body), crypto.createPublicKey(fs.readFileSync(signing.PUB, 'utf8')), Buffer.from(String(signature), 'base64'));
  } catch (e) { sigOk = false; }
  if (!sigOk) return { ok: false, why: 'подпись не сходится — манифест правили' };
  const base = o.dir || ROOT;
  for (const f of man.files || []) {
    const p = path.resolve(base, f.file);
    const h = sha(p);
    if (!h) return { ok: false, why: 'файла нет: ' + f.file };
    if (h !== f.sha256) return { ok: false, why: 'файл подменён: ' + f.file };
  }
  return { ok: true, why: '' };
}

function show(man) {
  console.log('манифест:  ' + man.schema);
  console.log('версия:    ' + man.version + (man.tag ? ' · тег ' + man.tag : ' · тега нет'));
  console.log('коммит:    ' + String(man.commit).slice(0, 12) + (man.clean ? ' · чисто' : ' · были правки'));
  console.log('создан:    ' + man.created_at);
  console.log('файлов:    ' + (man.files || []).length);
  for (const f of man.files || []) console.log('  ' + f.file.padEnd(38) + String(f.size).padStart(9) + ' Б  ' + f.sha256.slice(0, 16) + '…');
  console.log('ключ:      ' + man.gate.key);
  console.log('подпись:   ' + (man.signature || 'нет').slice(0, 24) + '… (' + (man.signed_by || '?') + ')');
}

function attest(manFile) {
  const gh = tryRun('gh', ['--version']);
  if (gh.code !== 0) {
    console.log('gh не установлен: GitHub-аттестация не сделана.');
    console.log('манифест подписан локально и проверяется офлайн: node tools/release_attest.js verify ' + manFile);
    return 3;
  }
  const auth = tryRun('gh', ['auth', 'status']);
  if (auth.code !== 0) {
    console.log('gh есть, но не авторизован: сделай gh auth login и повтори.');
    return 4;
  }
  const r = tryRun('gh', ['attestation', 'create', '--repo', 'keinbk/egressgate', '--subject-path', manFile], { timeout: 180000 });
  if (r.code !== 0) { console.log('gh attestation не прошла: ' + r.out.slice(0, 200)); return 5; }
  console.log('GitHub-аттестация создана: ' + r.out.split('\n').slice(-1)[0]);
  return 0;
}

function main() {
  const [cmd, file] = process.argv.slice(2);
  if (cmd === 'make') {
    const r = build({ version: arg('--version'), tag: arg('--tag'), files: flags('--file'), archive: arg('--archive', '') });
    if (r.refused) { console.log('ОТКАЗ: ' + r.refused); return 2; }
    const out = arg('--out', '');
    if (!out) { process.stdout.write(JSON.stringify(r.manifest, null, 1) + '\n'); return 0; }
    fs.writeFileSync(out, JSON.stringify(r.manifest, null, 1), 'utf8');
    console.log('манифест: ' + out + ' · ' + r.manifest.version + ' · файлов ' + r.manifest.files.length);
    return 0;
  }
  if (cmd === 'verify') {
    if (!file) { console.log('нужно: release_attest.js verify <манифест.json> [--dir каталог]'); return 2; }
    const man = readJson(file, null);
    const r = verify(man, { dir: arg('--dir', '') });
    console.log(r.ok ? 'манифест в порядке: версия ' + man.version + ', файлов ' + (man.files || []).length : 'ОТКАЗ: ' + r.why);
    return r.ok ? 0 : 5;
  }
  if (cmd === 'show') {
    if (!file) { console.log('нужно: release_attest.js show <манифест.json>'); return 2; }
    show(readJson(file, null));
    return 0;
  }
  if (cmd === 'attest') {
    if (!file) { console.log('нужно: release_attest.js attest <манифест.json>'); return 2; }
    return attest(file);
  }
  console.log('команды: make | verify <файл> | show <файл> | attest <файл>');
  return 2;
}

if (require.main === module) process.exit(main());

module.exports = { build, verify, SCHEMA };
