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

function rows() {
  try {
    return fs.readFileSync(MANIFEST, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}
function append(rec) {
  ensure();
  fs.appendFileSync(MANIFEST, JSON.stringify(rec) + '\n', 'utf8');
}

// атомарная укладка: сначала tmp рядом, потом rename — получатель не увидит половину
function putInto(box, src, meta) {
  const dir = path.join(SHARE, 'inbox', box);
  fs.mkdirSync(dir, { recursive: true });
  const name = String(meta.name || path.basename(src)).replace(/[\\/:*?"<>|]+/g, '_');
  const tmp = path.join(dir, '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8));
  fs.copyFileSync(src, tmp);
  // хеш и размер считаем у tmp до rename: иначе получатель успевает забрать файл,
  // и statSync на месте падает (гонка укладки и забора)
  const digest = sha(tmp);
  const size = fs.statSync(tmp).size;
  const dest = path.join(dir, name);
  fs.renameSync(tmp, dest);
  const rec = {
    id: meta.id || ('f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)),
    at: now(), box, name,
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
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(abs)) { console.log('файла нет: ' + file); return 2; }
  const rec = putInto(box, abs, { kind: argv('--kind', 'file'), from: argv('--from', 'owner'), name: path.basename(abs), reply_to: argv('--reply-to', null) });
  console.log('положено: ' + rec.id + ' · inbox/' + rec.box + '/' + rec.name + ' · sha ' + rec.sha256.slice(0, 12));
  return 0;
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
  const dir = path.join(SHARE, 'inbox', box);
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => !f.startsWith('.')); } catch (e) { files = []; }
  if (!files.length) { console.log('нет файлов в ящике ' + box); return 0; }
  // старейший по времени изменения
  files.sort((a, b) => fs.statSync(path.join(dir, a)).mtimeMs - fs.statSync(path.join(dir, b)).mtimeMs);
  const name = files[0];
  const src = path.join(dir, name);
  const destDir = path.join(SHARE, 'work', box, worker);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, name);
  try { fs.renameSync(src, dest); } catch (e) { console.log('не удалось взять файл: ' + e.message); return 1; }
  const rec = rows().slice().reverse().find((r) => r.box === box && r.name === name && r.status === 'waiting');
  if (rec) {
    append({ ...rec, status: 'taken', worker, taken_at: now() });
  }
  console.log(JSON.stringify({
    id: rec ? rec.id : null, box, name,
    path: path.relative(ROOT, dest).replace(/\\/g, '/'),
    sha256: rec ? rec.sha256 : sha(dest),
    kind: rec ? rec.kind : 'file', from: rec ? rec.from : '',
  }));
  return 0;
}

function cmdDone() {
  const id = process.argv[3] || '';
  const to = argv('--to', '');
  const result = argv('--result', '');
  if (!id || !to || !result) { console.log('нужно: done <id> --to <ящик> --result <файл>'); return 2; }
  const abs = path.isAbsolute(result) ? result : path.join(ROOT, result);
  if (!fs.existsSync(abs)) { console.log('результата нет: ' + result); return 2; }
  const rec = rows().slice().reverse().find((r) => r.id === id);
  if (!rec) { console.log('нет записи ' + id); return 1; }
  const out = putInto(to, abs, { kind: rec.kind + '_result', from: rec.worker || 'worker', name: argv('--name', '') || path.basename(abs), reply_to: rec.from });
  append({ ...rec, status: 'done', done_at: now(), result: out.id });
  // оригинал в архив
  const day = new Date().toISOString().slice(0, 10);
  const arch = path.join(SHARE, 'done', day);
  fs.mkdirSync(arch, { recursive: true });
  for (const sub of [path.join(SHARE, 'work', rec.box)]) {
    const p = path.join(sub, rec.worker || '', rec.name);
    if (fs.existsSync(p)) { try { fs.renameSync(p, path.join(arch, rec.name)); } catch (e) {} }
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
  const src = path.join(SHARE, 'work', rec.box, rec.worker || '', rec.name);
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(SHARE, 'done', day, 'failed');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(src)) {
    try { fs.renameSync(src, path.join(dir, rec.name)); console.log('файл убран в done/' + day + '/failed'); }
    catch (e) { console.log('файл не убрался: ' + String(e.message).slice(0, 80)); }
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

module.exports = { putInto, rows, SHARE, BOXES };

if (require.main === module) {
  const cmd = (process.argv[2] || '').toLowerCase();
  const map = { init: cmdInit, put: cmdPut, list: cmdList, take: cmdTake, done: cmdDone, status: cmdStatus, fail: cmdFail };
  if (!map[cmd]) { console.log('команды: init | put | list | take | done | fail | status'); process.exit(2); }
  process.exit(map[cmd]());
}
