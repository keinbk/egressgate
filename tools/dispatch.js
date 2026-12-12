// Диспетчер исполнителей: задача → подходящий работник с арендой.
//
//   node tools/dispatch.js worker add --id buyer-a --profile buyer --capabilities "price_lookup,stock_lookup"
//   node tools/dispatch.js worker heartbeat --id buyer-a
//   node tools/dispatch.js worker list
//   node tools/dispatch.js dispatch T1 [--lease-ms 60000]   выбрать работника и взять аренду
//   node tools/dispatch.js reap                              освободить просроченные
//   node tools/dispatch.js status
//
// Диспетчер не обходит маршрут и политику: задача приходит с route_id/profile_id
// и required_capabilities, работник должен совпасть по профилю и уметь все операции.
// Аренда задачи — в task_lease.js (один владелец, чужой release запрещён).
const fs = require('fs');
const path = require('path');
const lease = require('./task_lease');
const profileRoute = require('./profile_route');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const WORKERS = path.join(DATA, 'workers.json');
const ALIVE_MS = Number(process.env.WORKER_ALIVE_MS || 5 * 60 * 1000);

function loadWorkers() {
  try {
    const d = JSON.parse(fs.readFileSync(WORKERS, 'utf8'));
    return Array.isArray(d) ? d : (Array.isArray(d.workers) ? d.workers : []);
  } catch (e) { return []; }
}
function saveWorkers(rows) {
  fs.mkdirSync(path.dirname(WORKERS), { recursive: true });
  fs.writeFileSync(WORKERS, JSON.stringify({ workers: rows }, null, 1), 'utf8');
}
function now() { return Date.now(); }
function workerAdd(id, profile, capabilities) {
  const rows = loadWorkers();
  if (!id) return { ok: false, why: 'нужен --id' };
  if (!profile) return { ok: false, why: 'нужен --profile' };
  const caps = String(capabilities || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!caps.length) return { ok: false, why: 'нужны --capabilities' };
  const cur = rows.find((w) => w.id === id);
  if (cur) {
    cur.profile_id = profile;
    cur.capabilities = caps;
    cur.heartbeat = new Date().toISOString();
  } else {
    rows.push({ id, profile_id: profile, capabilities: caps, heartbeat: new Date().toISOString(), added: new Date().toISOString() });
  }
  saveWorkers(rows);
  return { ok: true, worker: rows.find((w) => w.id === id) };
}
function heartbeat(id) {
  const rows = loadWorkers();
  const w = rows.find((x) => x.id === id);
  if (!w) return { ok: false, why: 'нет работника ' + id };
  w.heartbeat = new Date().toISOString();
  saveWorkers(rows);
  return { ok: true, worker: w };
}
function alive(w) {
  return now() - new Date(w.heartbeat).getTime() <= ALIVE_MS;
}
function candidates(task) {
  return loadWorkers().filter((w) => alive(w)
    && (!task.profile_id || w.profile_id === task.profile_id)
    && (task.required_capabilities || []).every((c) => (w.capabilities || []).includes(c)));
}
function dispatch(taskId, leaseMs) {
  const tasks = lease.load();
  const task = tasks.find((t) => t.task_id === taskId);
  if (!task) return { ok: false, why: 'нет задачи ' + taskId };
  if (task.status === 'done') return { ok: false, why: 'задача уже выполнена' };
  // режим B: маршрут выбирает профиль до диспетчера; подмена специализации запрещена
  if (task.task_text) {
    const r = profileRoute.resolve(task.task_text);
    if (!r) return { ok: false, why: 'маршрут не определён — задачу не выдаю' };
    if (r.role !== task.profile_id) {
      return { ok: false, why: 'профиль задачи (' + task.profile_id + ') не совпадает с маршрутом «' + r.pattern + '» → ' + r.role };
    }
  }
  // занята живой арендой — не трогаем; просроченную освободит reap
  if (task.status === 'claimed' && task.lease_expires_at && new Date(task.lease_expires_at).getTime() > now()) {
    return { ok: false, why: 'задача занята: ' + task.lease_owner, lease_owner: task.lease_owner };
  }
  const list = candidates(task);
  if (!list.length) return { ok: false, why: 'нет подходящего работника (профиль ' + (task.profile_id || '—') + ', операции ' + (task.required_capabilities || []).join(',') + ')' };
  // меньше всего активных аренд — туда и отдаём
  const active = lease.load().filter((t) => t.status === 'claimed');
  list.sort((a, b) => {
    const la = active.filter((t) => t.lease_owner === a.id).length;
    const lb = active.filter((t) => t.lease_owner === b.id).length;
    return la - lb || String(a.id).localeCompare(String(b.id));
  });
  const w = list[0];
  const r = lease.claim(taskId, w.id, leaseMs);
  if (!r.ok) return r;
  return { ok: true, worker: w.id, task: r.task };
}

if (require.main === module) {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : ''; };
  if (cmd === 'worker') {
    if (sub === 'add') { const r = workerAdd(arg('--id'), arg('--profile'), arg('--capabilities')); console.log(r.ok ? 'работник: ' + r.worker.id + ' · ' + r.worker.profile_id : r.why); process.exit(r.ok ? 0 : 2); }
    if (sub === 'heartbeat') { const r = heartbeat(arg('--id')); console.log(r.ok ? 'жив: ' + r.worker.id : r.why); process.exit(r.ok ? 0 : 1); }
    if (sub === 'remove') {
      const id = arg('--id');
      const rows = loadWorkers();
      const left = rows.filter((w) => w.id !== id);
      if (left.length === rows.length) { console.log('нет работника ' + id); process.exit(1); }
      saveWorkers(left);
      console.log('работник снят: ' + id);
      process.exit(0);
    }
    if (sub === 'list' || !sub) {
      const rows = loadWorkers();
      console.log('работников: ' + rows.length);
      for (const w of rows) console.log('  ' + w.id.padEnd(12) + w.profile_id.padEnd(12) + (w.capabilities || []).join(',') + (alive(w) ? '' : ' (молчит)'));
      process.exit(0);
    }
  }
  if (cmd === 'dispatch') {
    const r = dispatch(process.argv[3], arg('--lease-ms'));
    console.log(r.ok ? 'отдано: ' + r.task.task_id + ' → ' + r.worker + ' до ' + r.task.lease_expires_at : r.why);
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'reap') { const n = lease.reap(); console.log('освобождено: ' + n); process.exit(0); }
  if (cmd === 'status') {
    const tasks = lease.load();
    const rows = loadWorkers();
    console.log('работников: ' + rows.length + ' · задач: ' + tasks.length);
    for (const t of tasks) console.log('  ' + t.task_id.padEnd(12) + t.status.padEnd(9) + (t.profile_id || '—').padEnd(12) + 'владелец: ' + (t.lease_owner || '—'));
    process.exit(0);
  }
  console.log('команды: worker add|heartbeat|list · dispatch <id> | reap | status');
  process.exit(2);
}

module.exports = { dispatch, workerAdd, heartbeat, loadWorkers, saveWorkers, candidates };
