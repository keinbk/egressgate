// Проверка аренды задач: один владелец, чужой release запрещён, просрочка восстановима.
// Запуск: node tests/task_lease.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'task_lease.js');
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-lease-'));
const env = { ...process.env, EGRESSGATE_DATA: dir };
function run(args) {
  try {
    const out = execFileSync(process.execPath, [TOOL].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 30000, env });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function tasks() { return JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks; }
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  const a = run(['add', '--task-id', 'T1', '--route', 'procurement', '--profile', 'buyer', '--snapshot', 'ctx-1', '--capabilities', 'price_lookup,stock_lookup', '--idem', 'idem-1']);
  check('задача добавлена с контрактом', a.code === 0 && tasks()[0].task_id === 'T1' && tasks()[0].required_capabilities.length === 2 && tasks()[0].status === 'pending', tasks()[0].status);

  const a2 = run(['add', '--task-id', 'T1-dup', '--route', 'procurement', '--profile', 'buyer', '--idem', 'idem-1']);
  check('повтор по idem не создаёт дубль', a2.code === 0 && tasks().length === 1 && /уже есть/.test(a2.out), a2.out);

  const c1 = run(['claim', 'T1', '--owner', 'buyer-a', '--lease-ms', '200']);
  check('первый захват выдаёт аренду', c1.code === 0 && tasks()[0].status === 'claimed' && tasks()[0].lease_owner === 'buyer-a', tasks()[0].lease_owner);

  const c2 = run(['claim', 'T1', '--owner', 'buyer-b']);
  check('второй захват отклонён', c2.code === 1 && /занята/.test(c2.out), c2.out);

  const r1 = run(['release', 'T1', '--owner', 'buyer-b']);
  check('чужой release запрещён', r1.code === 1 && /принадлежит buyer-a/.test(r1.out), r1.out);

  await wait(300);
  const reaped = run(['reap']);
  check('просроченная аренда восстанавливается', reaped.code === 0 && /освобождено просроченных: 1/.test(reaped.out), reaped.out);

  const c4 = run(['claim', 'T1', '--owner', 'buyer-b']);
  check('после истечения задачу берёт другой', c4.code === 0 && tasks()[0].lease_owner === 'buyer-b', tasks()[0].lease_owner);

  const d1 = run(['done', 'T1', '--owner', 'buyer-b']);
  check('done фиксирует результат владельцем', d1.code === 0 && tasks()[0].status === 'done', tasks()[0].status);
  const c5 = run(['claim', 'T1', '--owner', 'buyer-a']);
  check('выполненную задачу не захватить', c5.code === 1 && /выполнена/.test(c5.out), c5.out);
  check('попытки посчитаны', tasks()[0].attempts === 2, String(tasks()[0].attempts));

  fs.rmSync(dir, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('аренда задач: владелец, отказ чужому, восстановление после просрочки');
})();
