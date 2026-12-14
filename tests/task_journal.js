// Журнал переходов задач (WAL): цепочка хешей, догон незавершённого перехода,
// восстановление tasks.json из журнала после повреждения (аудит 0.79.0, EG-14).
//
//   node tests/task_journal.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'task_lease.js');
const results = [];

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function run(args, env) {
  try {
    const out = execFileSync(process.execPath, [TOOL].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000,
      env: { ...process.env, ...(env || {}) },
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
function tasksOf(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks;
}
function envFor(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
}
function add(dir, env, id) {
  return run(['add', '--task-id', id, '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
}

// 1. журнал пишется на каждое изменение и цепочка цела
{
  const dir = tmp('task-journal-');
  const env = envFor(dir);
  add(dir, env, 'T1');
  const jf = path.join(dir, 'task_journal.jsonl');
  const lines = fs.readFileSync(jf, 'utf8').split('\n').filter(Boolean);
  check('добавление задачи пишет запись в журнал', lines.length === 1 && /"op":"add"/.test(lines[0]), lines.length + ' записей');
  const claim = run(['claim', 'T1', '--owner', 'w1'], env);
  const gen = tasksOf(dir)[0].lease_gen;
  const done = run(['done', 'T1', '--owner', 'w1', '--gen', String(gen)], env);
  const v = run(['journal', 'verify'], env);
  check('claim/done пишут переходы, цепочка журнала цела',
    claim.code === 0 && done.code === 0 && v.code === 0 && /3 записей/.test(v.out), v.out);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8'));
  check('tasks.json знает номер последней записи журнала', state.journal_seq === 3, 'journal_seq ' + state.journal_seq);
}

// 2. незавершённый переход догоняется при следующем запуске
{
  const dir = tmp('task-journal-pending-');
  const env = envFor(dir);
  add(dir, env, 'T1');
  run(['claim', 'T1', '--owner', 'w1'], env);
  // имитация падения: журнал уже содержит claim, а tasks.json отстал на один шаг
  const sf = path.join(dir, 'tasks.json');
  const st = JSON.parse(fs.readFileSync(sf, 'utf8'));
  const t = st.tasks[0];
  t.status = 'pending';
  t.lease_owner = null;
  t.lease_expires_at = null;
  t.lease_gen = 0;
  st.journal_seq = 1;
  fs.writeFileSync(sf, JSON.stringify(st, null, 1), 'utf8');
  const r = run(['recover'], env);
  const after = tasksOf(dir)[0];
  check('незавершённый claim догоняется по журналу', r.code === 0 && after.status === 'claimed' && after.lease_owner === 'w1' && after.lease_gen === 1,
    r.out + ' · ' + after.status + '/' + after.lease_owner);
}

// 3. повреждённый tasks.json: запись закрыта, явный recover пересобирает из журнала
{
  const dir = tmp('task-journal-recover-');
  const env = envFor(dir);
  add(dir, env, 'T1');
  run(['claim', 'T1', '--owner', 'w1'], env);
  const sf = path.join(dir, 'tasks.json');
  fs.writeFileSync(sf, '{ битое состояние', 'utf8');
  const addFail = add(dir, env, 'T2');
  check('на повреждённом tasks.json запись по-прежнему отказывает', addFail.code !== 0, addFail.out.split('\n')[0].slice(0, 70));
  const rec = run(['recover'], env);
  const restored = tasksOf(dir).find((x) => x.task_id === 'T1');
  check('recover восстанавливает задачу из журнала', rec.code === 0 && Boolean(restored) && restored.status === 'claimed' && restored.lease_owner === 'w1',
    rec.out + ' · ' + (restored ? restored.status : 'нет'));
  const show = run(['show', '--json'], env);
  check('после recover show снова работает', show.code === 0 && /T1/.test(show.out), 'код ' + show.code);
}

// 4. подмена журнала обнаруживается и recover отказывает
{
  const dir = tmp('task-journal-tamper-');
  const env = envFor(dir);
  add(dir, env, 'T1');
  const jf = path.join(dir, 'task_journal.jsonl');
  const lines = fs.readFileSync(jf, 'utf8').split('\n').filter(Boolean);
  const rec = JSON.parse(lines[0]);
  rec.task.lease_owner = 'подменён';
  lines[0] = JSON.stringify(rec);
  fs.writeFileSync(jf, lines.join('\n') + '\n', 'utf8');
  const v = run(['journal', 'verify'], env);
  check('подмена записи журнала обнаруживается', v.code !== 0 && /подмена/.test(v.out), v.out.split('\n')[0].slice(0, 80));
  const sf = path.join(dir, 'tasks.json');
  fs.writeFileSync(sf, '{ битое', 'utf8');
  const recFail = run(['recover'], env);
  check('recover на подменённом журнале отказывает', recFail.code !== 0 && fs.readFileSync(sf, 'utf8') === '{ битое', recFail.out.split('\n')[0].slice(0, 80));
}

console.log('');
console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('журнал переходов: WAL, догон, восстановление и защита от подмены работают');
