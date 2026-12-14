// Отказы: работник умер, перезапустился, профиль сменился во время задачи.
// Запуск: node tests/failures.js  (A4, A6, A7)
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failures-'));
const env = { ...process.env, EGRESSGATE_DATA: dir };
function run(tool, args, extraEnv) {
  try {
    const out = execFileSync(process.execPath, [tool].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 30000, env: { ...env, ...(extraEnv || {}) },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function runIn(tool, args, dir) { return run(tool, args, { EGRESSGATE_DATA: dir }); }
const tasks = () => JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  run(LEASE, ['add', '--task-id', 'T1', '--route', 'procurement', '--profile', 'buyer', '--snapshot', 'ctx-1', '--capabilities', 'price_lookup', '--idem', 'i1']);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup']);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-b', '--profile', 'buyer', '--capabilities', 'price_lookup']);

  const d1 = run(DISPATCH, ['dispatch', 'T1', '--lease-ms', '300']);
  check('A4 подготовка: задача у buyer-a', d1.code === 0 && tasks()[0].lease_owner === 'buyer-a', d1.out);

  // A4: работник умер во время задачи
  run(DISPATCH, ['worker', 'remove', '--id', 'buyer-a']);
  const d2 = run(DISPATCH, ['dispatch', 'T1']);
  check('A4: живая аренда не отдаётся второму', d2.code === 1 && /занята/.test(d2.out), d2.out);
  await wait(350);
  const r1 = run(DISPATCH, ['reap']);
  const d3 = run(DISPATCH, ['dispatch', 'T1']);
  check('A4: после смерти и просрочки задачу берёт buyer-b', r1.code === 0 && /освобождено: 1/.test(r1.out) && d3.code === 0 && /buyer-b/.test(d3.out) && tasks()[0].attempts === 2, d3.out);

  // A6: работник перезапустился — старую выполненную задачу не получает
  run(LEASE, ['done', 'T1', '--owner', 'buyer-b', '--gen', String(tasks().find((t) => t.task_id === 'T1').lease_gen)]);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup']);
  const d4 = run(DISPATCH, ['dispatch', 'T1']);
  check('A6: после перезапуска старая задача не выдаётся', d4.code === 1 && /выполнена/.test(d4.out), d4.out);
  run(LEASE, ['add', '--task-id', 'T2', '--route', 'procurement', '--profile', 'buyer', '--snapshot', 'ctx-2', '--capabilities', 'price_lookup', '--idem', 'i2']);
  const d5 = run(DISPATCH, ['dispatch', 'T2']);
  check('A6: новый работник берёт только новые задачи', d5.code === 0 && /buyer-a/.test(d5.out), d5.out);

  // A7: профиль работника сменился — задача остаётся на своём снимке
  run(LEASE, ['done', 'T2', '--owner', 'buyer-a', '--gen', String(tasks().find((t) => t.task_id === 'T2').lease_gen)]);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'estimator', '--capabilities', 'price_lookup']);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-b', '--profile', 'estimator', '--capabilities', 'price_lookup']);
  run(LEASE, ['add', '--task-id', 'T3', '--route', 'procurement', '--profile', 'buyer', '--snapshot', 'ctx-3', '--capabilities', 'price_lookup', '--idem', 'i3']);
  const d6 = run(DISPATCH, ['dispatch', 'T3']);
  const t3 = tasks().find((t) => t.task_id === 'T3');
  check('A7: смена профиля не даёт взять чужую задачу', d6.code === 1 && /нет подходящего работника/.test(d6.out), d6.out);
  check('A7: снимок и профиль задачи не подменились', t3.context_snapshot === 'ctx-3' && t3.profile_id === 'buyer' && t3.status === 'pending', t3.context_snapshot + ' · ' + t3.profile_id);

  // heartbeat: молчащий работник не получает задач
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-c', '--profile', 'buyer', '--capabilities', 'price_lookup']);
  const d7 = run(DISPATCH, ['dispatch', 'T3'], { WORKER_ALIVE_MS: '1' });
  check('молчащий работник не получает задач', d7.code === 1 && /нет подходящего работника/.test(d7.out), d7.out);

  // отказ узла: диспетчер занят другим узлом — задача ждёт, не теряется
  const ndir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodefail-'));
  runIn(LEASE, ['add', '--task-id', 'T5', '--route', 'procurement', '--profile', 'buyer', '--snapshot', 'ctx-5', '--capabilities', 'price_lookup'], ndir);
  runIn(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup'], ndir);
  const lockDir = path.join(ndir, 'tasks.lock.d');
  fs.mkdirSync(lockDir, { recursive: true });
  // живой владелец (pid тестового процесса) держит общий замок задач
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'busy-node', at: new Date().toISOString() }), 'utf8');
  const busy = runIn(DISPATCH, ['dispatch', 'T5'], ndir);
  const t5 = JSON.parse(fs.readFileSync(path.join(ndir, 'tasks.json'), 'utf8')).tasks.find((t) => t.task_id === 'T5');
  check('A9: занятый узел не раздаёт задачи', busy.code === 1 && /диспетчер занят/.test(busy.out) && t5.status === 'pending', busy.out);
  // владелец замка умер (pid не существует) — замок перехватывается сразу
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 2147483646, token: 'dead-node', at: new Date().toISOString() }), 'utf8');
  const took = runIn(DISPATCH, ['dispatch', 'T5'], ndir);
  const t5b = JSON.parse(fs.readFileSync(path.join(ndir, 'tasks.json'), 'utf8')).tasks.find((t) => t.task_id === 'T5');
  check('A9: после гибели узла замок перехвачен', took.code === 0 && /buyer-a/.test(took.out) && t5b.status === 'claimed', took.out);
  fs.rmSync(ndir, { recursive: true, force: true });

  fs.rmSync(dir, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('отказы: смерть работника, перезапуск, смена профиля');
})();
