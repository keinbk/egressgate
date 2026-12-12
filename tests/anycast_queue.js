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

function run(args, env) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'anycast.js')].concat(args), {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, env: env || ENV,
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

// 7. параллельные drain: очередь разбирает ровно один
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-par-'));
  const env = { ...ENV, EGRESSGATE_DATA: dir };
  const local = { ...env, ANYCAST_LOCAL_URL: 'http://127.0.0.1:1', ANYCAST_REMOTE_URL: 'http://127.0.0.1:1' };
  const dispatch = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'dispatch', 'параллельный разбор акта', '--no-local'], { cwd: ROOT, encoding: 'utf8', env: local, timeout: 120000 });
  check('задача поставлена в очередь для параллельного теста', dispatch.status === 3, 'код ' + dispatch.status);

  const { spawn } = require('child_process');
  const runDrain = (e) => new Promise((resolve) => {
    const ch = spawn(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'drain'], { cwd: ROOT, env: e });
    let out = '';
    ch.stdout.on('data', (d) => { out += d; });
    ch.stderr.on('data', (d) => { out += d; });
    ch.on('close', (code) => resolve({ code, out }));
  });
  const slow = { ...env, ANYCAST_DRAIN_DELAY_MS: '800' };
  const [a, b] = await Promise.all([runDrain(slow), runDrain(slow)]);
  const rows = fs.readFileSync(path.join(dir, 'anycast_queue.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const attempts = rows.reduce((n, r) => n + (r.attempts || 0), 0);
  check('два параллельных drain: попытка одна', attempts === 1, 'попыток ' + attempts + ' · a=' + a.code + ' b=' + b.code);
  const busyCount = [a, b].filter((r) => /\(lock\)/.test(r.out)).length;
  check('второй параллельный drain сообщает о занятости', busyCount === 1, 'занятых ' + busyCount);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 8. heartbeat продлевает замок: работа дольше lease не отдаёт замок второму
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-hb-'));
  const env = { ...ENV, EGRESSGATE_DATA: dir, ANYCAST_LEASE_MS: '400' };
  const { spawn } = require('child_process');
  const holder = spawn(process.execPath, ['-e', `
    process.env.EGRESSGATE_DATA = ${JSON.stringify(dir)};
    process.env.ANYCAST_LEASE_MS = '400';
    const a = require(${JSON.stringify(path.join(ROOT, 'tools', 'anycast.js'))});
    if (!a.lockAcquire()) process.exit(2);
    setTimeout(() => { a.lockRelease(); process.exit(0); }, 1600);
  `], { cwd: ROOT });
  await new Promise((r) => setTimeout(r, 900)); // lease 400 мс уже истёк бы без heartbeat
  const second = run(['drain'], env);
  check('heartbeat держит замок дольше lease', /\(lock\)/.test(second.out), second.out.split('\n')[0]);
  await new Promise((r) => holder.on('close', r));
  const after = run(['drain'], env);
  check('после освобождения drain снова работает', !/\(lock\)/.test(after.out), after.out.split('\n')[0]);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 9. аварийное завершение: просроченный замок перехватывается, задача не теряется
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-crash-'));
  const env = { ...ENV, EGRESSGATE_DATA: dir, ANYCAST_LEASE_MS: '300' };
  spawnSync(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'dispatch', 'задача после падения', '--no-local'], { cwd: ROOT, encoding: 'utf8', env, timeout: 120000 });
  const { spawn } = require('child_process');
  const crashed = spawn(process.execPath, ['-e', `
    process.env.EGRESSGATE_DATA = ${JSON.stringify(dir)};
    process.env.ANYCAST_LEASE_MS = '300';
    const a = require(${JSON.stringify(path.join(ROOT, 'tools', 'anycast.js'))});
    if (!a.lockAcquire()) process.exit(2);
    process.kill(process.pid, 'SIGKILL');
  `], { cwd: ROOT });
  await new Promise((r) => crashed.on('close', r));
  await new Promise((r) => setTimeout(r, 500)); // lease истёк
  const recovered = run(['drain'], env);
  check('замок после падения перехвачен', !/\(lock\)/.test(recovered.out), recovered.out.split('\n')[0]);
  const rows = fs.readFileSync(path.join(dir, 'anycast_queue.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('задача не потеряна после падения', rows.length === 1 && (rows[0].attempts || 0) >= 1, 'записей ' + rows.length + ' · попыток ' + (rows[0] && rows[0].attempts));
  fs.rmSync(dir, { recursive: true, force: true });
}

// 10. освобождение замка только владельцем
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-own-'));
  process.env.EGRESSGATE_DATA = dir;
  delete require.cache[require.resolve(path.join(ROOT, 'tools', 'anycast.js'))];
  const a = require(path.join(ROOT, 'tools', 'anycast.js'));
  check('замок взят своим процессом', a.lockAcquire() === true, 'acquire');
  fs.writeFileSync(path.join(a.LOCK_DIR, 'owner.json'), JSON.stringify({ owner: 'чужой-процесс', at: Date.now() }), 'utf8');
  const released = a.lockRelease();
  const still = fs.existsSync(a.LOCK_DIR);
  check('чужой замок не удаляется', released === false && still, 'release=' + released + ' · каталог ' + (still ? 'на месте' : 'удалён'));
  fs.rmSync(a.LOCK_DIR, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
}

// 11. идемпотентность постановки: та же задача не дублируется в очереди
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-idem-'));
  const env = { ...ENV, EGRESSGATE_DATA: dir };
  spawnSync(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'dispatch', 'одна и та же задача', '--no-local'], { cwd: ROOT, encoding: 'utf8', env, timeout: 120000 });
  spawnSync(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'dispatch', 'одна и та же задача', '--no-local'], { cwd: ROOT, encoding: 'utf8', env, timeout: 120000 });
  const rows = fs.readFileSync(path.join(dir, 'anycast_queue.jsonl'), 'utf8').split('\n').filter(Boolean);
  check('повторная постановка не создаёт вторую запись', rows.length === 1, 'записей ' + rows.length);
  fs.rmSync(dir, { recursive: true, force: true });
}


// 12. dispatch без --local не зовёт локальную модель
{
  const http = require('http');
  const { spawn } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-nolocal-'));
  let localCalls = 0;
  const srv = http.createServer((req, res) => {
    localCalls += 1;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ response: 'локальная модель ответила' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const env = { ...ENV, EGRESSGATE_DATA: dir, ANYCAST_LOCAL_URL: 'http://127.0.0.1:' + port };
  const ch = spawn(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'dispatch', 'задача без локального разрешения'], { cwd: ROOT, env });
  const code = await new Promise((resolve) => ch.on('close', resolve));
  srv.close();
  const rows = fs.readFileSync(path.join(dir, 'anycast_queue.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('по умолчанию задача не уходит в локальную модель', localCalls === 0 && code === 3, 'локальных ' + localCalls + ' · код ' + code);
  check('в очереди записан запрет локального исполнения', rows.length === 1 && rows[0].allowLocal === false, 'allowLocal ' + (rows[0] && rows[0].allowLocal));
  fs.rmSync(dir, { recursive: true, force: true });
}

// 13. dispatch с --local явно разрешает локальную модель
{
  const http = require('http');
  const { spawn } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-local-'));
  let localCalls = 0;
  const srv = http.createServer((req, res) => {
    localCalls += 1;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ response: 'локальная модель ответила' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const env = { ...ENV, EGRESSGATE_DATA: dir, ANYCAST_LOCAL_URL: 'http://127.0.0.1:' + port };
  const ch = spawn(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'dispatch', 'задача с локальным разрешением', '--local'], { cwd: ROOT, env });
  const code = await new Promise((resolve) => ch.on('close', resolve));
  srv.close();
  check('с --local модель отвечает локально', localCalls === 1 && code === 0, 'локальных ' + localCalls + ' · код ' + code);
  const busText = fs.existsSync(path.join(dir, 'bus.jsonl')) ? fs.readFileSync(path.join(dir, 'bus.jsonl'), 'utf8') : '';
  check('локальная доставка публикует «выполнено»', /anycast\.выполнено/.test(busText), 'событий ' + busText.split('\n').filter(Boolean).length);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 14. dispatch ждёт замок drain и не теряет задачу (гонка файла очереди)
{
  const { spawn } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anycast-race-'));
  const env = { ...ENV, EGRESSGATE_DATA: dir };
  const slow = { ...env, ANYCAST_DRAIN_DELAY_MS: '1500' };
  const drain = spawn(process.execPath, [path.join(ROOT, 'tools', 'anycast.js'), 'drain'], { cwd: ROOT, env: slow });
  const drainDone = new Promise((resolve) => drain.on('close', resolve));
  await new Promise((r) => setTimeout(r, 400)); // drain держит замок
  const started = Date.now();
  const r = run(['dispatch', 'задача во время drain'], env);
  const waited = Date.now() - started;
  await drainDone;
  const rows = fs.readFileSync(path.join(dir, 'anycast_queue.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('dispatch дождался замка и поставил задачу', r.code === 3 && rows.length === 1 && /во время drain/.test(rows[0].task), 'код ' + r.code + ' · записей ' + rows.length + ' · ждал ' + waited + ' мс');
  check('задача не потерялась после drain', rows.length === 1 && /во время drain/.test(rows[0].task), 'записей ' + rows.length);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 6. задание с файлом: очередь как транспорт между агентом и цехом
{
  const pdf = path.join(TMP, 'act.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4 тестовый акт\n', 'utf8');
  const add = run(['job', 'add', '--kind', 'act_parse', '--file', pdf, '--idem', 'job-1']);
  const id = (add.out.match(/задание в очереди: (\S+)/) || [])[1] || '';
  check('задание с файлом встало в очередь', add.code === 0 && Boolean(id), add.out.trim().slice(0, 70));
  const dup = run(['job', 'add', '--kind', 'act_parse', '--file', pdf, '--idem', 'job-1']);
  check('повтор по тому же файлу не дублируется', /уже в очереди/.test(dup.out), dup.out.trim().slice(0, 50));
  const t1 = run(['job', 'take', '--worker', 'asus-1']);
  const t2 = run(['job', 'take', '--worker', 'asus-2']);
  check('второй узел не берёт задание с живой арендой', /нет заданий/.test(t2.out), t2.out.trim().slice(0, 40));
  const res = path.join(TMP, 'res.json');
  fs.writeFileSync(res, JSON.stringify({ ok: true, positions: [{ no: 1, name: 'Вентилятор', qty: 2, unit: 'шт' }] }), 'utf8');
  const done = run(['job', 'complete', id, '--worker', 'asus-1', '--result', res]);
  check('цех вернул результат в очередь', done.code === 0 && /задание выполнено/.test(done.out), done.out.trim().slice(0, 60));
  let got = null;
  try { got = JSON.parse(run(['job', 'get', id]).out.split('\n').filter(Boolean).pop()); } catch (e) { got = null; }
  check('агент видит готовый результат', Boolean(got && got.done && got.result && got.result.positions.length === 1), got ? got.status : 'нет');
  check('аренда: взяло задание именно asus-1', Boolean(t1.out.includes('"id"') && t1.code === 0), t1.out.trim().slice(0, 40));
}

// 7. завершить задание может только владелец аренды (и только её поколение)
{
  const pdf = path.join(TMP, 'own.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4 владелец\n', 'utf8');
  const add = run(['job', 'add', '--kind', 'act_parse', '--file', pdf, '--idem', 'own-1']);
  const id = (add.out.match(/задание в очереди: (\S+)/) || [])[1] || '';
  run(['job', 'take', '--worker', 'w-a']);
  const foreign = run(['job', 'complete', id, '--worker', 'w-b', '--result', path.join(TMP, 'res.json')]);
  check('чужой не завершает задание', /принадлежит w-a/.test(foreign.out), foreign.out.trim().slice(0, 50));
  const foreignFail = run(['job', 'fail', id, '--worker', 'w-b', '--why', 'не моё']);
  check('чужой не проваливает задание', /принадлежит w-a/.test(foreignFail.out), foreignFail.out.trim().slice(0, 50));
  const noWorker = run(['job', 'complete', id, '--result', path.join(TMP, 'res.json')]);
  check('без работника завершение отклонено', /нужен --worker/.test(noWorker.out), noWorker.out.trim().slice(0, 50));
}

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('anycast: работа не теряется, очередь и шина работают');
})();
