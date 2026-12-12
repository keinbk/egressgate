// Параллельные claim: одна задача — один владелец, даже при гонке процессов.
//
//   node tests/task_lease_race.js
//
// Закрывает находку аудита (P2): task_lease писал tasks.json без блокировки,
// два процесса могли одновременно прочитать «свободно» и оба взять задачу.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-race-'));
const ENV = { ...process.env, EGRESSGATE_DATA: TMP };
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function runSync(args) {
  const { execFileSync } = require('child_process');
  try {
    return { code: 0, out: String(execFileSync(process.execPath, [path.join(ROOT, 'tools', 'task_lease.js')].concat(args), { cwd: ROOT, encoding: 'utf8', env: ENV }) || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function runAsync(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'tools', 'task_lease.js')].concat(args), { cwd: ROOT, env: ENV });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out: out.trim() }));
  });
}

(async () => {
  const add = runSync(['add', '--task-id', 'RACE-1', '--route', 'procurement', '--profile', 'buyer', '--capabilities', 'price_lookup']);
  check('задача создана', add.code === 0 && /задача добавлена/.test(add.out), add.out.slice(0, 50));

  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) => runAsync(['claim', 'RACE-1', '--owner', 'w-' + i])));
  const winners = claims.filter((c) => c.code === 0);
  check('аренду получил ровно один процесс', winners.length === 1, 'побед: ' + winners.length + ' из ' + claims.length);
  check('остальные получили отказ «занята»', claims.filter((c) => c.code !== 0).every((c) => /занята/.test(c.out)), 'отказы на месте');

  // повторный claim владельцем после done невозможен
  const win = winners[0] ? winners[0].out.match(/аренда: RACE-1 · ([\w-]+)/) : null;
  const owner = win ? win[1] : 'w-0';
  const gen = JSON.parse(fs.readFileSync(path.join(TMP, 'tasks.json'), 'utf8')).tasks[0].lease_gen;
  const close = runSync(['done', 'RACE-1', '--owner', owner, '--gen', String(gen)]);
  check('победитель закрывает задачу своим поколением', close.code === 0, close.out.slice(0, 50));
  const again = runSync(['claim', 'RACE-1', '--owner', 'w-9']);
  check('выполненную задачу заново не взять', again.code !== 0 && /выполнена/.test(again.out), again.out.slice(0, 50));

  fs.rmSync(TMP, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('аренда задач: гонка не даёт двух владельцев');
})();
