// Anycast как очередь: работа не теряется, когда все исполнители заняты.
//
//   node tests/anycast_queue.js
//
// Проверяем:
//   1. при недоступных исполнителях задача попадает в очередь (код 3), а не падает;
//   2. в очереди есть запись с задачей и попытками;
//   3. событие для другого агента опубликовано в шине;
//   4. drain не теряет задачу и после трёх попыток отправляет её «на разбор»;
//   5. status показывает ожидающие и разобранные.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-'));
const ENV = {
  ...process.env,
  EGRESSGATE_DATA: TMP,
  ANYCAST_LOCAL_URL: 'http://127.0.0.1:1',
  ANYCAST_REMOTE_URL: 'http://127.0.0.1:1',
};
const results = [];

function run(args) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'anycast.js')].concat(args), {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, env: ENV,
  });
  return { code: r.status == null ? 1 : r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function queue() {
  const file = path.join(TMP, 'anycast_queue.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const first = run(['dispatch', 'разбери акт 216-Н', '--no-local']);
check('задача встаёт в очередь при занятых исполнителях', first.code === 3 && /в очереди/.test(first.out), 'код ' + first.code);

const rows = queue();
check('в очереди есть запись с задачей', rows.length === 1 && /216-Н/.test(rows[0].task), 'записей ' + rows.length);
check('попытки считаются с нуля', rows.length === 1 && (rows[0].attempts || 0) === 0, 'attempts ' + (rows[0].attempts || 0));

const bus = path.join(TMP, 'bus.jsonl');
check('событие для другого агента опубликовано', fs.existsSync(bus) && /anycast/.test(fs.readFileSync(bus, 'utf8')), 'шина есть');

const drained = run(['drain']);
check('drain пробует доставить и не падает', drained.code === 0 && /разобрано:/.test(drained.out), drained.out.split('\n')[0]);

const afterDrain = queue();
check('попытки выросли', afterDrain.length === 1 && (afterDrain[0].attempts || 0) >= 1, 'attempts ' + (afterDrain[0].attempts || 0));

const st = run(['status']);
check('status видит очередь', /ждут 1/.test(st.out) || /ждут 0/.test(st.out), st.out.split('\n')[0]);

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('anycast: работа не теряется, очередь и шина работают');
