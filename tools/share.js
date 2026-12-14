// Общий шлюз обмена файлами: папки-ящики, манифест, «взял — обработал — вернул».
//
//   node tools/share.js init
//   node tools/share.js put --to est --kind act --file "<акт.pdf>" [--from owner]
//   node tools/share.js list [--box est]
//   node tools/share.js take --box asus --worker asus-1          взять старейший файл
//   node tools/share.js done <id> --to est --result "<разбор.json>"
//   node tools/share.js fail <id> --why "не разобрался"
//   node tools/share.js status
//
// Зачем: агенты и цех живут на разных машинах. Файл кладётся в общий каталог
// (шара), а anycast-очередь только говорит «появился файл, забери». Ящики:
//
//   inbox/<box>/        что ждёт получателя (est, buyer, asus, owner)
//   work/<box>/<worker>/ файл взят в работу (чужой не возьмёт дважды)
//   done/<дата>/        обработанное (архив)
//   manifest.jsonl      журнал: кто положил, кто взял, что вернул
//
// Запись атомарна (временный файл + rename): получатель никогда не увидит половину
// файла. Каталог шары можно переопределить SHARE_DIR — в песочнице это hub/share.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
// каталог шары: переменная окружения, иначе data/share.json { "dir": "S:\\" }, иначе data/share
function shareDir() {
  if (process.env.SHARE_DIR) return String(process.env.SHARE_DIR);
  try {
    const c = JSON.parse(fs.readFileSync(path.join(DATA, 'share.json'), 'utf8'));
    if (c && c.dir) return String(c.dir);
  } catch (e) { /* нет конфига — берём локальный каталог */ }
  return path.join(DATA, 'share');
}
const SHARE = shareDir();
const MANIFEST = path.join(SHARE, 'manifest.jsonl');
const BOXES = ['est', 'buyer', 'asus', 'owner'];
// Ящики и работники в шаре — части путей: только безопасный идентификатор,
// без «/», «\», «..» и ведущей точки. Выход за SHARE запрещён (аудит 0.79.0, EG-11).
const BOX_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WORKER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
function safeBox(box) {
  const s = String(box || '');
  return BOX_RE.test(s) && !s.includes('..') ? s : '';
}
function safeWorker(worker) {
  const s = String(worker || '');
  return WORKER_RE.test(s) && !s.includes('..') ? s : '';
}
function inside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function safeFileName(name) {
  const s = String(name || '');
  return s && s !== '.' && s !== '..' && path.basename(s) === s && !s.startsWith('.') && !/[\\/]/.test(s);
}

function argv(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function has(name) { return process.argv.includes(name); }
function now() { return new Date().toISOString(); }
function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

function ensure() {
  for (const b of BOXES) fs.mkdirSync(path.join(SHARE, 'inbox', b), { recursive: true });
  fs.mkdirSync(path.join(SHARE, 'work'), { recursive: true });
  fs.mkdirSync(path.join(SHARE, 'done'), { recursive: true });
}

// Манифест — журнал состояния обмена: «файла нет» — пусто, «файл повреждён» —
// отказ, а не молчаливая потеря истории (аудит 0.79.0).
function rows() {
  if (!fs.existsSync(MANIFEST)) return [];
  let raw;
  try { raw = fs.readFileSync(MANIFEST, 'utf8'); } catch (e) {
    throw new Error('манифест шары не читается: ' + String(e.message).slice(0, 80));
  }
  const out = [];
  const lines = raw.split('\n').filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    try { out.push(JSON.parse(lines[i])); } catch (e) {
      throw new Error('манифест шары повреждён в строке ' + (i + 1) + ': ' + String(e.message).slice(0, 60));
    }
  }
  return out;
}
function append(rec) {
  rows(); // повреждённый манифест не дописываем — сначала отказ
  ensure();
  fs.appendFileSync(MANIFEST, JSON.stringify(rec) + '\n', 'utf8');
}

// атомарная укладка: сначала tmp рядом, потом rename — получатель не увидит половину
function putInto(box, src, meta) {
  const b = safeBox(box);
  if (!b) throw new Error('недопустимый ящик: ' + box);
  const dir = path.resolve(SHARE, 'inbox', b);
  if (!inside(SHARE, dir)) throw new Error('ящик выходит за пределы шары');
  fs.mkdirSync(dir, { recursive: true });
  let name = String(meta.name || path.basename(src)).replace(/[\\/:*?"<>|]+/g, '_');
  if (!name || name === '.' || name === '..' || name.startsWith('.')) name = 'file';
  const tmp = path.join(dir, '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8));
  fs.copyFileSync(src, tmp);
  // хеш и размер считаем у tmp до rename: иначе получатель успевает забрать файл,
  // и statSync на месте падает (гонка укладки и забора)
  const digest = sha(tmp);
  const size = fs.statSync(tmp).size;
  const dest = path.resolve(dir, name);
  if (!inside(dir, dest)) { try { fs.unlinkSync(tmp); } catch (e) {} throw new Error('имя файла выходит за пределы ящика'); }
  try {
    const st = fs.lstatSync(dest);
    if (st.isSymbolicLink()) { try { fs.unlinkSync(tmp); } catch (e) {} throw new Error('цель — символическая ссылка'); }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  fs.renameSync(tmp, dest);
  const rec = {
    id: meta.id || ('f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)),
    at: now(), box: b, name,
    sha256: digest, size,
    kind: String(meta.kind || 'file'),
    from: String(meta.from || 'owner'),
    status: 'waiting', worker: null, result: null, reply_to: meta.reply_to || null,
  };
  append(rec);
  return rec;
}

function cmdInit() {
  ensure();
  console.log('шлюз обмена: ' + SHARE);
  for (const b of BOXES) console.log('  inbox/' + b);
  return 0;
}

function cmdPut() {
  const box = argv('--to', '');
  const file = argv('--file', '');
  if (!box || !file) { console.log('нужно: put --to <ящик> --file <файл> [--kind act] [--from кто]'); return 2; }
  if (!safeBox(box)) { console.log('ОТКАЗ: недопустимый ящик «' + box + '» (латиница, цифры, . _ -, до 64)'); return 2; }
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(abs)) { console.log('файла нет: ' + file); return 2; }
  try {
    const rec = putInto(box, abs, { kind: argv('--kind', 'file'), from: argv('--from', 'owner'), name: argv('--name', '') || path.basename(abs), reply_to: argv('--reply-to', null) });
    console.log('положено: ' + rec.id + ' · inbox/' + rec.box + '/' + rec.name + ' · sha ' + rec.sha256.slice(0, 12));
    return 0;
  } catch (e) {
    console.log('ОТКАЗ: ' + String(e.message).slice(0, 160));
    return 2;
  }
}

function cmdList() {
  const box = argv('--box', '');
  const all = rows().filter((r) => !box || r.box === box);
  console.log('файлов: ' + all.length);
  for (const r of all.slice(-20)) {
    console.log('  ' + r.id.padEnd(12) + String(r.status).padEnd(10) + (r.box || '').padEnd(6)
      + String(r.name).slice(0, 40).padEnd(42) + (r.worker ? 'взял ' + r.worker : ''));
  }
  return 0;
}

function cmdTake() {
  const box = argv('--box', '');
  const worker = argv('--worker', '');
  if (!box || !worker) { console.log('нужно: take --box <ящик> --worker <кто>'); return 2; }
  const b = safeBox(box);
  const w = safeWorker(worker);
  if (!b) { console.log('ОТКАЗ: недопустимый ящик «' + box + '»'); return 2; }
  if (!w) { console.log('ОТКАЗ: недопустимый работник «' + worker + '»'); return 2; }
  const dir = path.resolve(SHARE, 'inbox', b);
  if (!inside(SHARE, dir)) { console.log('ОТКАЗ: ящик вне шары'); return 2; }
  let files = [];
  try {
    files = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch (e) { files = []; }
  if (!files.length) { console.log('нет файлов в ящике ' + b); return 0; }
  // старейший по времени изменения; символические ссылки пропускаем
  files.sort((a, c) => fs.lstatSync(path.join(dir, a)).mtimeMs - fs.lstatSync(path.join(dir, c)).mtimeMs);
  const name = files[0];
  const src = path.resolve(dir, name);
  if (!inside(dir, src)) { console.log('ОТКАЗ: путь файла вне ящика'); return 2; }
  const destDir = path.resolve(SHARE, 'work', b, w);
  if (!inside(SHARE, destDir)) { console.log('ОТКАЗ: путь работы вне шары'); return 2; }
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.resolve(destDir, name);
  if (!inside(destDir, dest)) { console.log('ОТКАЗ: имя файла вне каталога работы'); return 2; }
  try { fs.renameSync(src, dest); } catch (e) { console.log('не удалось взять файл: ' + e.message); return 1; }
  const rec = rows().slice().reverse().find((r) => r.box === b && r.name === name && r.status === 'waiting');
  if (rec) {
    append({ ...rec, status: 'taken', worker: w, taken_at: now() });
  }
  console.log(JSON.stringify({
    id: rec ? rec.id : null, box: b, name,
    path: path.relative(ROOT, dest).replace(/\\/g, '/'),
    sha256: rec ? rec.sha256 : sha(dest),
    kind: rec ? rec.kind : 'file', from: rec ? rec.from : '',
  }));
  return 0;
}

function workFilePath(rec) {
  const b = safeBox(rec && rec.box);
  const w = safeWorker(rec && rec.worker);
  const n = rec && safeFileName(rec.name) ? rec.name : '';
  if (!b || !w || !n) return null;
  const base = path.resolve(SHARE, 'work');
  const p = path.resolve(base, b, w, n);
  return inside(base, p) ? p : null;
}

function cmdDone() {
  const id = process.argv[3] || '';
  const to = argv('--to', '');
  const result = argv('--result', '');
  if (!id || !to || !result) { console.log('нужно: done <id> --to <ящик> --result <файл>'); return 2; }
  if (!safeBox(to)) { console.log('ОТКАЗ: недопустимый ящик «' + to + '»'); return 2; }
  const abs = path.isAbsolute(result) ? result : path.join(ROOT, result);
  if (!fs.existsSync(abs)) { console.log('результата нет: ' + result); return 2; }
  const rec = rows().slice().reverse().find((r) => r.id === id);
  if (!rec) { console.log('нет записи ' + id); return 1; }
  let out;
  try {
    out = putInto(to, abs, { kind: rec.kind + '_result', from: rec.worker || 'worker', name: argv('--name', '') || path.basename(abs), reply_to: rec.from });
  } catch (e) { console.log('ОТКАЗ: ' + String(e.message).slice(0, 140)); return 2; }
  append({ ...rec, status: 'done', done_at: now(), result: out.id });
  // оригинал в архив (только безопасные rec.box/worker/name — без выхода за шару)
  const day = new Date().toISOString().slice(0, 10);
  const archDir = path.resolve(SHARE, 'done', day);
  if (inside(SHARE, archDir)) {
    fs.mkdirSync(archDir, { recursive: true });
    const p = workFilePath(rec);
    const arch = path.resolve(archDir, rec.name);
    if (p && inside(archDir, arch) && fs.existsSync(p)) {
      try { fs.renameSync(p, arch); } catch (e) {}
    }
  }
  console.log('готово: ' + id + ' · результат в inbox/' + to + '/' + out.name);
  return 0;
}

function cmdFail() {
  const id = process.argv[3] || '';
  const why = argv('--why', 'не разобрался');
  const rec = rows().slice().reverse().find((r) => r.id === id);
  if (!rec) { console.log('нет записи ' + id); return 1; }
  append({ ...rec, status: 'failed', error: String(why).slice(0, 200), failed_at: now() });
  // файл из работы убираем в архив неудач: в work/ он висел бы навсегда
  const src = workFilePath(rec);
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.resolve(SHARE, 'done', day, 'failed');
  if (inside(SHARE, dir)) {
    fs.mkdirSync(dir, { recursive: true });
    if (src && fs.existsSync(src)) {
      const dst = path.resolve(dir, rec.name);
      if (inside(dir, dst)) {
        try { fs.renameSync(src, dst); console.log('файл убран в done/' + day + '/failed'); }
        catch (e) { console.log('файл не убрался: ' + String(e.message).slice(0, 80)); }
      }
    }
  }
  console.log('помечено: ' + id + ' · ' + why);
  return 0;
}

function cmdStatus() {
  const all = rows();
  const by = {};
  for (const r of all) by[r.status] = (by[r.status] || 0) + 1;
  console.log('шлюз: ' + SHARE);
  console.log('файлов в журнале: ' + all.length + ' · ' + JSON.stringify(by));
  for (const b of BOXES) {
    let n = 0;
    try { n = fs.readdirSync(path.join(SHARE, 'inbox', b)).filter((f) => !f.startsWith('.')).length; } catch (e) { n = 0; }
    console.log('  inbox/' + b.padEnd(6) + ' ждёт ' + n);
  }
  return 0;
}

module.exports = { putInto, rows, SHARE, BOXES, safeBox, safeWorker, inside };

if (require.main === module) {
  const cmd = (process.argv[2] || '').toLowerCase();
  const map = { init: cmdInit, put: cmdPut, list: cmdList, take: cmdTake, done: cmdDone, status: cmdStatus, fail: cmdFail };
  if (!map[cmd]) { console.log('команды: init | put | list | take | done | fail | status'); process.exit(2); }
  try {
    process.exit(map[cmd]());
  } catch (e) {
    console.log('ОТКАЗ: ' + String(e.message || e).slice(0, 160));
    process.exit(1);
  }
}
