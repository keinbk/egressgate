// Отказ задания не теряется: dead-letter с причиной и возврат в очередь.
//
//   node tests/dead_letter.js
//
// Проверяем то, чего раньше не было: провал задания оставляет запись «на разбор»
// (kind, файл, попытки, причина, кто держал), её видно списком, и её можно вернуть
// в очередь — с обнулёнными попытками и без старой записи.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-dead-'));
const ENV = { ...process.env, EGRESSGATE_DATA: HUB };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args, env) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'anycast.js')].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...ENV, ...(env || {}) },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function deadFile(id) { return path.join(HUB, 'dead_letter', id + '.json'); }
function jobList() { return JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'job', 'list'], { cwd: ROOT, encoding: 'utf8', env: ENV })); }

(async () => {
  const act = path.join(HUB, 'акт.txt');
  fs.writeFileSync(act, 'Акт 1: заменить датчик', 'utf8');

  const added = run(['job', 'add', '--kind', 'act_parse', '--file', act]);
  check('задание в очереди', added.code === 0, added.out.split('\n')[0]);
  const take = run(['job', 'take', '--worker', 'w-1']);
  let job = null;
  try { job = JSON.parse(take.out); } catch (e) { job = null; }
  check('работник взял задание', Boolean(job && job.id), job ? job.id : take.out.split('\n')[0]);

  const failed = run(['job', 'fail', job.id, '--worker', 'w-1', '--why', 'таблица скана не разбирается']);
  check('задание помечено неудачным', failed.code === 0, failed.out.split('\n')[0]);
  check('отказ лёг в «на разбор»', fs.existsSync(deadFile(job.id)), 'dead_letter/' + job.id + '.json');
  const rec = fs.existsSync(deadFile(job.id)) ? JSON.parse(fs.readFileSync(deadFile(job.id), 'utf8')) : {};
  check('в записи причина, файл и попытки', rec.schema === 'egress.dead_letter/1' && /разбирается/.test(rec.why) && rec.file && rec.attempts === 1, JSON.stringify({ why: rec.why, attempts: rec.attempts }));

  const list = run(['dead', 'list']);
  check('список «на разбор» показывает отказ', /на разборе: 1/.test(list.out) && list.out.includes(job.id), list.out.split('\n')[0]);
  const show = run(['dead', 'show', job.id]);
  check('dead show отдаёт запись', show.code === 0 && /egress\.dead_letter\/1/.test(show.out), show.out.split('\n')[1] || '');

  const again = run(['job', 'take', '--worker', 'w-2']);
  check('проваленное задание больше не берут', /нет заданий/.test(again.out), again.out.split('\n')[0]);

  const retry = run(['dead', 'retry', job.id]);
  check('dead retry возвращает задание в очередь', retry.code === 0 && /вернулось в очередь/.test(retry.out), retry.out.split('\n')[0]);
  check('запись «на разбор» убрана', !fs.existsSync(deadFile(job.id)), 'dead_letter/' + job.id + '.json');
  const takeAgain = run(['job', 'take', '--worker', 'w-3']);
  let job2 = null;
  try { job2 = JSON.parse(takeAgain.out); } catch (e) { job2 = null; }
  check('после возврата задание снова выдаётся', Boolean(job2 && job2.id === job.id), job2 ? job2.id : takeAgain.out.split('\n')[0]);
  const afterRetry = JSON.parse(run(['job', 'get', job.id]).out);
  check('попытки обнулились, статус не failed', afterRetry.attempts === 1 && afterRetry.status !== 'failed', 'попыток ' + afterRetry.attempts + ', статус ' + afterRetry.status);

  const empty = run(['dead', 'list']);
  check('пустой разбор говорит прямо', /на разборе пусто/.test(empty.out), empty.out.split('\n')[0]);

  fs.rmSync(HUB, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('dead-letter: отказ с причиной, список, возврат в очередь');
})();
