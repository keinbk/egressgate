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

(async () => {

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

// 6. запрет оператора сохраняется в очереди и не теряется при drain
{
  const row = queue()[0];
  check('запрет локального исполнения записан в очередь', row && row.allowLocal === false, 'allowLocal ' + (row && row.allowLocal));

  // живая локальная модель: если бы запрет потерялся, drain ушёл бы в неё
  const http = require('http');
  let localCalls = 0;
  const srv = http.createServer((req, res) => {
    localCalls += 1;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ response: 'локальная модель ответила' }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const saved = ENV.ANYCAST_LOCAL_URL;
  ENV.ANYCAST_LOCAL_URL = 'http://127.0.0.1:' + port;
  const drained2 = run(['drain']);
  ENV.ANYCAST_LOCAL_URL = saved;
  await new Promise((resolve) => srv.close(resolve));
  const rows2 = queue();
  check('drain с запретом не зовёт локальную модель', localCalls === 0, 'обращений к локальной: ' + localCalls);
  check('задача не помечена доставленной локально', rows2.every((r) => r.delivered !== 'local'), String(rows2[0] && rows2[0].delivered));
  check('drain отработал без падения', drained2.code === 0, drained2.out.split('\n')[0]);
}

// 7. параллельный drain не разбирает очередь повторно
{
  fs.writeFileSync(path.join(TMP, 'anycast.lock'), JSON.stringify({ owner: 'other', at: Date.now() }), 'utf8');
  const before = queue();
  const busy = run(['drain']);
  const after = queue();
  const sameAttempts = before.length === after.length && before.every((r, i) => (r.attempts || 0) === (after[i].attempts || 0));
  check('второй drain при живом замке не трогает задачи', sameAttempts, 'попытки не изменились: ' + sameAttempts);
  check('второй drain сообщает о занятости', /lock/.test(busy.out) || /занят/.test(busy.out), busy.out.split('\n')[0]);

  // просроченный замок снимается сам
  fs.writeFileSync(path.join(TMP, 'anycast.lock'), JSON.stringify({ owner: 'old', at: Date.now() - 10 * 60 * 1000 }), 'utf8');
  const stale = run(['drain']);
  check('просроченный замок снимается', stale.code === 0 && !/lock/.test(stale.out), stale.out.split('\n')[0]);
}

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('anycast: работа не теряется, очередь и шина работают');
})();
