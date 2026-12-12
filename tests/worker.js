// Работник цеха: берёт задание, забирает файл, разбирает, возвращает результат.
//
//   node tests/worker.js
//
// Проверяем контракт, а не OCR: задание берётся в аренду, файл уходит из ящика
// в работу, sha сверяется, результат возвращается в ящик заказчика, задание
// закрывается. Если на машине есть python/PyMuPDF — проверяется и успешный разбор,
// иначе — честная ветка «разбор не удался» (задание и файл помечены, ничего не висит).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-test-'));
const DATA = path.join(TMP, 'data');
const ENV = { ...process.env, EGRESSGATE_DATA: DATA, SHARE_DIR: path.join(DATA, 'share') };
const results = [];

function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 180000, env: ENV });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// есть ли чем разбирать PDF
let canPdf = true;
try {
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import fitz'], { stdio: 'ignore', timeout: 60000 });
} catch (e) { canPdf = false; }

const act = path.join(TMP, canPdf ? 'акт.pdf' : 'акт.txt');
if (canPdf) {
  try { execFileSync(process.platform === 'win32' ? 'python' : 'python3', [path.join(ROOT, 'tools', 'pdf_act.py'), 'make', act], { stdio: 'ignore', timeout: 60000 }); } catch (e) { canPdf = false; }
}
if (!canPdf) fs.writeFileSync(act, 'Акт: вентилятор — 2 шт.', 'utf8');

run('share.js', ['init']);
const put = run('share.js', ['put', '--to', 'asus', '--kind', 'act', '--file', act, '--from', 'est']);
check('файл лёг в ящик цеха', put.code === 0 && /положено/.test(put.out), put.out.slice(0, 50));

const queued = run('anycast.js', ['job', 'add', '--kind', 'act_parse', '--file', act, '--idem', 'w-1']);
check('задание в очереди', queued.code === 0 && /задание в очереди/.test(queued.out), queued.out.slice(0, 50));

const worker = run('worker.js', ['--id', 'asus-1', '--box', 'asus', '--once']);
check('работник взял задание', /взял задание:/.test(worker.out), (worker.out.split('\n').find((l) => /взял задание/.test(l)) || '').slice(0, 50));
check('работник забрал файл из ящика', /забрал файл:/.test(worker.out), (worker.out.split('\n').find((l) => /забрал файл/.test(l)) || '').slice(0, 50));

if (canPdf) {
  check('работник вернул разбор', /вернул результат: в ящик est/.test(worker.out), (worker.out.split('\n').find((l) => /вернул результат/.test(l)) || '').slice(0, 60));
  const back = run('share.js', ['take', '--box', 'est', '--worker', 'est-1']);
  let backFile = null;
  try { backFile = JSON.parse(back.out.split('\n').filter(Boolean).pop()); } catch (e) { backFile = null; }
  check('результат лежит в ящике заказчика', Boolean(backFile && backFile.kind === 'act_result'), backFile ? backFile.kind : 'нет');
  const jobs = fs.readFileSync(path.join(DATA, 'anycast_queue.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('задание закрыто в очереди', jobs.some((j) => j.kind === 'act_parse' && j.done === true), 'заданий ' + jobs.length);
} else {
  check('без PyMuPDF работник честно помечает неудачу', /разбор не удался/.test(worker.out), (worker.out.split('\n').find((l) => /разбор не удался/.test(l)) || '').slice(0, 60));
  const jobs = fs.readFileSync(path.join(DATA, 'anycast_queue.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('задание не висит в очереди', jobs.some((j) => j.kind === 'act_parse' && j.failed === true), 'заданий ' + jobs.length);
}

// режим --share-only: ящик сам служит очередью (так работает ASUS с шары)
run('share.js', ['put', '--to', 'asus', '--kind', 'act', '--file', act, '--from', 'est']);
const solo = run('worker.js', ['--share-only', '--id', 'asus-2', '--box', 'asus', '--once']);
check('share-only: файл взят из ящика', /взял файл из ящика:/.test(solo.out), (solo.out.split('\n').find((l) => /взял файл/.test(l)) || '').slice(0, 60));
if (canPdf) check('share-only: результат в ящике заказчика', /вернул результат: в ящик est/.test(solo.out), (solo.out.split('\n').find((l) => /вернул результат/.test(l)) || '').slice(0, 60));
else check('share-only: честная неудача', /разбор не удался/.test(solo.out), (solo.out.split('\n').find((l) => /разбор не удался/.test(l)) || '').slice(0, 60));

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('работник цеха: задание, файл, разбор, результат — без висящих задач');
