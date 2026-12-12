// Режим B: маршрут выбирает профиль до диспетчера, подмена специализации запрещена.
// Запуск: node tests/mode_b.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DISPATCH = path.join(ROOT, 'tools', 'dispatch.js');
const LEASE = path.join(ROOT, 'tools', 'task_lease.js');
const ROUTE = path.join(ROOT, 'tools', 'profile_route.js');
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(tool, args, dir) {
  try {
    const out = execFileSync(process.execPath, [tool].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 30000, env: { ...process.env, EGRESSGATE_DATA: dir },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
const newDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'modeb-'));

(async () => {
  const r1 = run(ROUTE, ['сделай смету по акту'], newDir());
  check('маршрут «смета» → estimator', r1.code === 0 && /estimator/.test(r1.out), r1.out);
  const r2 = run(ROUTE, ['найди цены у поставщиков'], newDir());
  check('маршрут «цены» → buyer', r2.code === 0 && /buyer/.test(r2.out), r2.out);

  // сметная задача не уходит закупщику, даже если он умеет price_lookup
  const d1 = newDir();
  run(LEASE, ['add', '--task-id', 'T1', '--route', 'estimates', '--profile', 'estimator', '--text', 'сделай смету по акту', '--snapshot', 'ctx-1', '--capabilities', 'price_lookup,estimates'], d1);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup,estimates'], d1);
  const x1 = run(DISPATCH, ['dispatch', 'T1'], d1);
  check('сметную задачу закупщик не получает', x1.code === 1 && /нет подходящего работника/.test(x1.out), x1.out);
  run(DISPATCH, ['worker', 'add', '--id', 'est-a', '--profile', 'estimator', '--capabilities', 'price_lookup,estimates'], d1);
  const x2 = run(DISPATCH, ['dispatch', 'T1'], d1);
  check('сметную задачу получает сметчик', x2.code === 0 && /est-a/.test(x2.out), x2.out);
  fs.rmSync(d1, { recursive: true, force: true });

  // закупочная задача не уходит сметчику
  const d2 = newDir();
  run(LEASE, ['add', '--task-id', 'T2', '--route', 'prices', '--profile', 'buyer', '--text', 'найди цены у поставщиков', '--snapshot', 'ctx-2', '--capabilities', 'price_lookup'], d2);
  run(DISPATCH, ['worker', 'add', '--id', 'est-a', '--profile', 'estimator', '--capabilities', 'price_lookup'], d2);
  const y1 = run(DISPATCH, ['dispatch', 'T2'], d2);
  check('закупочную задачу сметчик не получает', y1.code === 1 && /нет подходящего работника/.test(y1.out), y1.out);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup'], d2);
  const y2 = run(DISPATCH, ['dispatch', 'T2'], d2);
  check('закупочную задачу получает закупщик', y2.code === 0 && /buyer-a/.test(y2.out), y2.out);
  fs.rmSync(d2, { recursive: true, force: true });

  // подмена: задача помечена закупщиком, а маршрут сметный
  const d3 = newDir();
  run(LEASE, ['add', '--task-id', 'T3', '--profile', 'buyer', '--text', 'сделай смету по акту', '--capabilities', 'price_lookup'], d3);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup'], d3);
  const z1 = run(DISPATCH, ['dispatch', 'T3'], d3);
  check('подмена специализации отклонена', z1.code === 1 && /не совпадает с маршрутом/.test(z1.out), z1.out);
  fs.rmSync(d3, { recursive: true, force: true });

  // маршрут не определён — не выдаём
  const d4 = newDir();
  run(LEASE, ['add', '--task-id', 'T4', '--profile', 'buyer', '--text', 'посчитай что-нибудь интересное', '--capabilities', 'price_lookup'], d4);
  run(DISPATCH, ['worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup'], d4);
  const w1 = run(DISPATCH, ['dispatch', 'T4'], d4);
  check('без маршрута задача не выдаётся', w1.code === 1 && /маршрут не определён/.test(w1.out), w1.out);
  fs.rmSync(d4, { recursive: true, force: true });

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('режим B: маршрут выбирает профиль, подмена специализации запрещена');
})();
