// Единое решение маршрутизации (RouteDecision) в задаче: подписывается при
// создании, проверяется диспетчером; подмена задачи/решения видна (аудит 0.79.0, EG-13).
//
//   node tests/route_decision.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'tools');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-decision-'));
const env = { ...process.env, EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
const results = [];

function run(name, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(TOOLS, name)].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env,
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function readTasks() {
  return JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks;
}
function writeTasks(tasks) {
  const file = path.join(dir, 'tasks.json');
  let seq = 0;
  try { seq = Number(JSON.parse(fs.readFileSync(file, 'utf8')).journal_seq || 0); } catch (e) {}
  // намеренная правка файла сохраняет номер журнала, иначе WAL честно восстановит состояние
  fs.writeFileSync(file, JSON.stringify({ tasks, journal_seq: seq }, null, 1), 'utf8');
}
function task(id) { return readTasks().find((t) => t.task_id === id); }
function addTask(id, profile, caps, text) {
  return run('task_lease.js', ['add', '--task-id', id, '--route', 'estimates', '--profile', profile,
    '--text', text, '--snapshot', 'ctx-' + id, '--capabilities', caps]);
}
function dispatch(id) { return run('dispatch.js', ['dispatch', id]); }

// 1. решение создаётся и подписано вместе с задачей
{
  const a = addTask('T1', 'estimator', 'estimates,price_lookup', 'сделай смету по акту');
  const t = task('T1');
  const rd = t && t.route_decision;
  check('задача создаётся с RouteDecision', a.code === 0 && rd && rd.type === 'route-decision', rd ? rd.type : 'нет');
  check('решение подписано и содержит маршрут/профиль/capabilities/снимок',
    Boolean(rd && rd.signature) && rd.route_id === 'estimate' && rd.requested_route_id === 'estimates' &&
    rd.profile === 'estimator' && rd.route_profile === 'estimator' &&
    rd.required_capabilities.join(',') === 'estimates,price_lookup' && rd.context_snapshot === 'ctx-T1' &&
    /^[0-9a-f]{64}$/.test(rd.task_sha256 || ''),
    rd ? rd.route_id + ' · ' + rd.profile : '—');

  run('dispatch.js', ['worker', 'add', '--id', 'est-a', '--profile', 'estimator', '--capabilities', 'estimates,price_lookup']);
  const d = dispatch('T1');
  check('задача с подписанным решением выдаётся исполнителю', d.code === 0 && /est-a/.test(d.out), d.out);
}

// 2. подмена текста задачи после решения
{
  addTask('T2', 'estimator', 'estimates,price_lookup', 'сделай смету по акту');
  const tasks = readTasks();
  tasks.find((x) => x.task_id === 'T2').task_text = 'найди цены у поставщиков';
  writeTasks(tasks);
  const d = dispatch('T2');
  check('подмена текста задачи ловится решением маршрутизации', d.code !== 0 && /текст задачи изменён/.test(d.out), d.out.split('\n')[0].slice(0, 80));
  check('подменённая задача остаётся pending', task('T2').status === 'pending', task('T2').status);
}

// 3. подмена профиля задачи
{
  addTask('T3', 'estimator', 'estimates,price_lookup', 'сделай смету по акту');
  const tasks = readTasks();
  tasks.find((x) => x.task_id === 'T3').profile_id = 'buyer';
  writeTasks(tasks);
  const d = dispatch('T3');
  check('подмена профиля задачи ловится', d.code !== 0 && /профиль задачи не совпадает с решением/.test(d.out), d.out.split('\n')[0].slice(0, 80));
}

// 4. подмена самого решения маршрутизации
{
  addTask('T4', 'estimator', 'estimates,price_lookup', 'сделай смету по акту');
  const tasks = readTasks();
  tasks.find((x) => x.task_id === 'T4').route_decision.profile = 'buyer';
  writeTasks(tasks);
  const d = dispatch('T4');
  check('подмена подписанного решения ломает подпись', d.code !== 0 && /подпись решения маршрутизации/.test(d.out), d.out.split('\n')[0].slice(0, 80));
}

// 5. старая задача без решения маршрутизации не выдаётся
{
  addTask('T5', 'estimator', 'estimates,price_lookup', 'сделай смету по акту');
  const tasks = readTasks();
  delete tasks.find((x) => x.task_id === 'T5').route_decision;
  writeTasks(tasks);
  const d = dispatch('T5');
  check('задача без RouteDecision не выдаётся', d.code !== 0 && /без решения маршрутизации/.test(d.out), d.out.split('\n')[0].slice(0, 80));
}

// 6. после ротации ключей старое подписанное решение продолжает проверяться
{
  addTask('T6', 'estimator', 'estimates,price_lookup', 'сделай смету по акту');
  const rot = run('keys.js', ['rotate']);
  check('ротация ключа выполняется', rot.code === 0 && /ротирован/.test(rot.out), 'код ' + rot.code);
  const d = dispatch('T6');
  check('решение задачи, подписанное до ротации, остаётся действительным', d.code === 0 && /est-a/.test(d.out), d.out);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('');
console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('RouteDecision: решение подписано, проверяется диспетчером, подмена видна');
