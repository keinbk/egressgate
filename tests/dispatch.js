// Диспетчер: A-тесты anycast для профилей (реплики одного профиля).
// Запуск: node tests/dispatch.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DISPATCH = path.join(ROOT, 'tools', 'dispatch.js');
const LEASE = path.join(ROOT, 'tools', 'task_lease.js');
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-'));
const env = { ...process.env, EGRESSGATE_DATA: dir };
function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [tool].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 30000, env });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
const tasks = () => JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  run(LEASE, ['add', '--task-id', 'T1', '--route', 'procurement', '--profile', 'buyer', '--snapshot', 'ctx-1', '--capabilities', 'price_lookup,stock_lookup', '--idem', 'i1']);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup,stock_lookup']);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-b', '--profile', 'buyer', '--capabilities', 'price_lookup,stock_lookup']);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-c', '--profile', 'buyer', '--capabilities', 'price_lookup']);

  const d1 = run(DISPATCH, ['dispatch', 'T1', '--lease-ms', '300']);
  check('A1: задача уходит подходящему работнику', d1.code === 0 && /buyer-a/.test(d1.out) && tasks()[0].status === 'claimed', d1.out);

  const d2 = run(DISPATCH, ['dispatch', 'T1']);
  check('A5: второй диспетчер видит занятую задачу', d2.code === 1 && /занята/.test(d2.out), d2.out);

  const d3 = run(DISPATCH, ['dispatch', 'T2']);
  check('нет задачи — отказ', d3.code === 1 && /нет задачи/.test(d3.out), d3.out);

  run(LEASE, ['add', '--task-id', 'T2', '--route', 'procurement', '--profile', 'estimator', '--capabilities', 'price_lookup']);
  const d4 = run(DISPATCH, ['dispatch', 'T2']);
  check('A8: чужой профиль не получает задачу', d4.code === 1 && /нет подходящего работника/.test(d4.out), d4.out);

  await wait(400);
  const reaped = run(DISPATCH, ['reap']);
  const d5 = run(DISPATCH, ['dispatch', 'T1']);
  check('A3: после просрочки задачу можно взять снова', reaped.code === 0 && /освобождено: 1/.test(reaped.out) && d5.code === 0 && /отдано: T1 → buyer-/.test(d5.out) && tasks()[0].status === 'claimed' && tasks()[0].attempts === 2, d5.out);

  const miss = run(DISPATCH, ['worker', 'add', '--id', 'buyer-d', '--profile', 'buyer', '--capabilities', 'price_lookup']);
  const d6 = run(DISPATCH, ['dispatch', 'T1']);
  check('A2: узкий работник не подменяет умелого', d6.code === 1 && /занята/.test(d6.out), d6.out);

  fs.rmSync(dir, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('диспетчер: профиль + операции, один владелец, восстановление после просрочки');
})();
