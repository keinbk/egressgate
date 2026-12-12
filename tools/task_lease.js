// Аренда задачи: один исполнитель на задачу, owner-aware release, восстановление.
//
//   node tools/task_lease.js add --task-id T1 --route procurement --profile buyer \
//        --snapshot ctx-123 --capabilities "price_lookup,stock_lookup" [--idem key]
//   node tools/task_lease.js claim T1 --owner buyer-a [--lease-ms 30000]
//   node tools/task_lease.js release T1 --owner buyer-a --gen 2
//   node tools/task_lease.js done T1 --owner buyer-a --gen 2
//   node tools/task_lease.js reap                 просроченные аренды → снова свободны
//   node tools/task_lease.js show [--json]
//
// Lease не равно exactly-once: результат может быть потерян после внешнего вызова.
// Поэтому у задачи есть idem, а необратимые действия — только после подтверждения.
//
// Поколение аренды (lease_gen). Каждый claim увеличивает поколение. Закрыть аренду
// (done/release) может только её текущее поколение: узел, который завис, перезапустился
// и взял ту же задачу заново, получает новое поколение, и старый процесс узла уже не
// может записать устаревший результат поверх нового. Без --gen закрытие отклоняется:
// «кто именно держит аренду» и «какого она поколения» — одно доказательство, не два.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'tasks.json');
const DEFAULT_LEASE_MS = Number(process.env.TASK_LEASE_MS || 60000);

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(d) ? d : (d && Array.isArray(d.tasks) ? d.tasks : []);
  } catch (e) { return []; }
}
const { writeJsonAtomic } = require('./lib/atomic');
const LOCK_DIR = path.join(DATA, 'tasks.lock.d');

// запись атомарная (tmp + rename), иначе параллельный claim может прочитать
// файл, который другой процесс ещё пишет
function save(rows) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  writeJsonAtomic(FILE, { tasks: rows });
}

function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) {} }

// одна критическая секция на всех: без неё два claim подряд читают одно
// состояние и оба считают задачу свободной
function locked(fn, waitMs) {
  fs.mkdirSync(path.dirname(LOCK_DIR), { recursive: true });
  const deadline = Date.now() + Number(waitMs || 10000);
  let taken = false;
  while (!taken) {
    try { fs.mkdirSync(LOCK_DIR); taken = true; }
    catch (e) {
      if (Date.now() > deadline) return { ok: false, why: 'задача занята другим процессом' };
      sleepSync(15);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(LOCK_DIR); } catch (e) {} }
}
function now() { return Date.now(); }
function iso(ms) { return new Date(ms).toISOString(); }
function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flag(name) { return process.argv.includes(name); }

function add(o) {
  const rows = load();
  const idem = String(o.idem || '');
  if (idem) {
    const same = rows.find((r) => r.idem === idem);
    if (same) return { ok: true, existing: true, task: same };
  }
  if (rows.some((r) => r.task_id === o.task_id)) return { ok: false, why: 'задача уже есть' };
  const task = {
    task_id: String(o.task_id),
    route_id: String(o.route_id || ''),
    profile_id: String(o.profile_id || ''),
    task_text: String(o.text || ''),
    context_snapshot: String(o.snapshot || ''),
    required_capabilities: String(o.capabilities || '').split(',').map((x) => x.trim()).filter(Boolean),
    status: 'pending',
    lease_owner: null,
    lease_expires_at: null,
    // поколение аренды: ноль — задача ещё ни разу не бралась
    lease_gen: 0,
    attempts: 0,
    idem: idem || null,
    created_at: iso(now()),
    updated_at: iso(now()),
  };
  rows.push(task);
  save(rows);
  return { ok: true, task };
}

function claim(id, owner, leaseMs) {
  const rows = load();
  const t = rows.find((r) => r.task_id === id);
  if (!t) return { ok: false, why: 'нет задачи ' + id };
  if (!owner) return { ok: false, why: 'нужен --owner' };
  if (t.status === 'done') return { ok: false, why: 'задача уже выполнена' };
  const expired = t.status === 'claimed' && t.lease_expires_at && new Date(t.lease_expires_at).getTime() <= now();
  if (t.status === 'claimed' && !expired) return { ok: false, why: 'задача занята: ' + t.lease_owner, lease_owner: t.lease_owner };
  t.status = 'claimed';
  t.lease_owner = owner;
  t.lease_gen = Number(t.lease_gen || 0) + 1;
  t.lease_expires_at = iso(now() + Number(leaseMs || DEFAULT_LEASE_MS));
  t.attempts = Number(t.attempts || 0) + 1;
  t.updated_at = iso(now());
  save(rows);
  return { ok: true, task: t };
}

function release(id, owner, status, gen) {
  const rows = load();
  const t = rows.find((r) => r.task_id === id);
  if (!t) return { ok: false, why: 'нет задачи ' + id };
  if (t.lease_owner !== owner) return { ok: false, why: 'аренда принадлежит ' + (t.lease_owner || 'никому') + ', не ' + owner };
  // закрытие называется поколением: иначе узел после перезапуска закроет задачу
  // устаревшим результатом, а перехваченную аренду не отличить от своей
  if (gen === undefined || gen === null || String(gen) === '') {
    return { ok: false, why: 'нужен --gen: текущее поколение аренды ' + Number(t.lease_gen || 0) };
  }
  const g = Number(gen);
  if (!Number.isFinite(g)) return { ok: false, why: 'поколение аренды должно быть числом, передано «' + gen + '»' };
  if (Number(t.lease_gen || 0) !== g) {
    return { ok: false, why: 'аренда перехвачена: у задачи поколение ' + Number(t.lease_gen || 0) + ', у исполнителя ' + g + ' — результат устарел' };
  }
  t.status = status || 'pending';
  t.lease_owner = null;
  t.lease_expires_at = null;
  t.updated_at = iso(now());
  save(rows);
  return { ok: true, task: t };
}

function reap() {
  const rows = load();
  let freed = 0;
  for (const t of rows) {
    if (t.status === 'claimed' && t.lease_expires_at && new Date(t.lease_expires_at).getTime() <= now()) {
      t.status = 'pending';
      t.lease_owner = null;
      t.lease_expires_at = null;
      t.updated_at = iso(now());
      freed += 1;
    }
  }
  save(rows);
  return freed;
}

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'add') {
    const r = locked(() => add({ task_id: arg('--task-id'), route_id: arg('--route'), profile_id: arg('--profile'), text: arg('--text'), snapshot: arg('--snapshot'), capabilities: arg('--capabilities'), idem: arg('--idem') }));
    if (!r) { console.log('не удалось взять замок задач'); process.exit(1); }
    console.log(r.ok ? (r.existing ? 'уже есть: ' + r.task.task_id + ' (' + r.task.status + ')' : 'задача добавлена: ' + r.task.task_id) : r.why);
    process.exit(r.ok ? 0 : 2);
  }
  if (cmd === 'claim') {
    const r = locked(() => claim(process.argv[3], arg('--owner'), arg('--lease-ms')));
    if (!r) { console.log('не удалось взять замок задач'); process.exit(1); }
    console.log(r.ok ? 'аренда: ' + r.task.task_id + ' · ' + r.task.lease_owner + ' до ' + r.task.lease_expires_at + ' · поколение ' + r.task.lease_gen : r.why);
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'release' || cmd === 'done') {
    const r = locked(() => release(process.argv[3], arg('--owner'), cmd === 'done' ? 'done' : 'pending', arg('--gen', '')));
    if (!r) { console.log('не удалось взять замок задач'); process.exit(1); }
    console.log(r.ok ? 'задача ' + r.task.task_id + ' → ' + r.task.status : r.why);
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'reap') {
    const n = locked(() => reap());
    if (n === null || n === undefined) { console.log('не удалось взять замок задач'); process.exit(1); }
    console.log('освобождено просроченных: ' + n);
    process.exit(0);
  }
  if (cmd === 'show') {
    const rows = load();
    if (flag('--json')) { console.log(JSON.stringify(rows)); process.exit(0); }
    console.log('задач: ' + rows.length);
    for (const t of rows) console.log('  ' + t.task_id.padEnd(16) + String(t.status).padEnd(9) + (t.profile_id || '—').padEnd(12) + 'аренда: ' + (t.lease_owner || '—') + (t.lease_expires_at ? ' до ' + t.lease_expires_at : '') + (t.lease_gen ? ' · поколение ' + t.lease_gen : ''));
    process.exit(0);
  }
  console.log('команды: add | claim <id> --owner | release <id> --owner --gen | done <id> --owner --gen | reap | show');
  process.exit(2);
}

module.exports = { load, save, add, claim, release, reap, DEFAULT_LEASE_MS };
