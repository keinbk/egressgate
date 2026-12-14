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
const lockLib = require('./lib/lock');
const atomic = require('./lib/atomic');
const identities = require('./lib/identities');
const signing = require('./lib/signing');
const nodeRegistry = require('./lib/node_registry');
const scheduler = require('./scheduler');
const crypto = require('crypto');
// Замок диспетчера — общий с арендой задач (tools/lib/lock.js, tasks.lock.d):
// отдельных собственных замков больше нет (аудит 0.79.0, EG-01). Два диспетчера
// и CLI аренды сериализуются одним механизмом с PID и токеном владельца.
const LOCK_DIR = path.join(DATA, 'tasks.lock.d');

function loadWorkersChecked() {
  if (!fs.existsSync(WORKERS)) return { ok: true, workers: [] };
  let d;
  try { d = JSON.parse(fs.readFileSync(WORKERS, 'utf8')); } catch (e) {
    return { ok: false, broken: 'реестр работников не читается: ' + String(e.message).slice(0, 80), workers: [] };
  }
  const rows = Array.isArray(d) ? d : (d && Array.isArray(d.workers) ? d.workers : null);
  if (!rows) return { ok: false, broken: 'реестр работников испорчен: нет списка работников', workers: [] };
  return { ok: true, workers: rows };
}
function loadWorkers() {
  const r = loadWorkersChecked();
  return r.ok ? r.workers : [];
}
function saveWorkers(rows) {
  fs.mkdirSync(path.dirname(WORKERS), { recursive: true });
  atomic.writeJsonAtomic(WORKERS, { workers: rows });
}
function withWorkersLock(fn) {
  const h = lockLib.acquire(DATA, 'workers', { waitMs: 10000, staleMs: 20000 });
  if (!h.ok) return { ok: false, why: 'реестр работников занят другим процессом' };
  try { return fn(); } finally { h.release(); }
}
function now() { return Date.now(); }
function signedBy(rec, message, proof) {
  try {
    if (!proof) return false;
    return crypto.verify(null, Buffer.from(String(message), 'utf8'),
      crypto.createPublicKey(rec.pubkey), Buffer.from(String(proof), 'base64'));
  } catch (e) { return false; }
}

// Работник может быть привязан к удостоверению (аудит 0.79.0, EG-07):
// регистрация capabilities/profile и heartbeat подписываются ключом участника,
// а dispatch не выбирает работника с отозванным/истёкшим удостоверением.
// Без --identity остаётся прежний локальный режим стенда.
function workerAdd(id, profile, capabilities, opts) {
  const o = opts || {};
  return withWorkersLock(() => {
    const loaded = loadWorkersChecked();
    if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — реестр не трогаю' };
    const rows = loaded.workers;
    if (!id) return { ok: false, why: 'нужен --id' };
    if (!profile) return { ok: false, why: 'нужен --profile' };
    const caps = String(capabilities || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!caps.length) return { ok: false, why: 'нужны --capabilities' };
    let identityId = String(o.identity || '');
    if (identityId) {
      const a = identities.loadChecked(identityId);
      if (!a.ok) return { ok: false, why: 'удостоверение ' + identityId + ' не действует: ' + a.why };
      const at = String(o.at || '');
      const atMs = Date.parse(at);
      if (!at || !(Math.abs(Date.now() - atMs) <= 5 * 60000)) {
        return { ok: false, why: 'для привязки к удостоверению нужны --at и --proof (окно 5 минут)' };
      }
      const message = 'worker:' + id + ':' + profile + ':' + caps.join(',') + ':' + at;
      if (!signedBy(a.rec, message, o.proof)) return { ok: false, why: 'подпись регистрации работника не сходится' };
    }
    const cur = rows.find((w) => w.id === id);
    const next = {
      id, profile_id: String(profile), capabilities: caps,
      heartbeat: new Date().toISOString(), added: cur ? cur.added : new Date().toISOString(),
    };
    if (identityId) next.identity = identityId;
    else if (cur && cur.identity) next.identity = cur.identity;
    if (cur) rows[rows.indexOf(cur)] = next; else rows.push(next);
    saveWorkers(rows);
    return { ok: true, worker: rows.find((w) => w.id === id) };
  });
}
function heartbeat(id, opts) {
  const o = opts || {};
  return withWorkersLock(() => {
    const loaded = loadWorkersChecked();
    if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — реестр не трогаю' };
    const rows = loaded.workers;
    const w = rows.find((x) => x.id === id);
    if (!w) return { ok: false, why: 'нет работника ' + id };
    if (w.identity) {
      const a = identities.loadChecked(w.identity);
      if (!a.ok) return { ok: false, why: 'удостоверение работника не действует: ' + a.why };
      const at = String(o.at || '');
      const atMs = Date.parse(at);
      if (!at || !o.proof || !(Math.abs(Date.now() - atMs) <= 5 * 60000)) {
        return { ok: false, why: 'нужна подпись heartbeat: --at и --proof (окно 5 минут)' };
      }
      if (!signedBy(a.rec, 'heartbeat:' + id + ':' + at, o.proof)) {
        return { ok: false, why: 'подпись heartbeat не сходится' };
      }
      w.heartbeat_at = at;
    }
    w.heartbeat = new Date().toISOString();
    saveWorkers(rows);
    return { ok: true, worker: w };
  });
}
function alive(w) {
  return now() - new Date(w.heartbeat).getTime() <= ALIVE_MS;
}
function workersReady() {
  const loaded = loadWorkersChecked();
  if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — работника не выбираю', workers: [], rejected: [] };
  const list = [];
  const rejected = [];
  for (const w of loaded.workers) {
    const chk = nodeRegistry.checkWorker(w);
    if (chk.ok) list.push(w);
    else rejected.push({ id: w.id, why: chk.why });
  }
  return { ok: true, workers: list, rejected };
}
function candidates(task) {
  const r = workersReady();
  if (!r.ok) return [];
  return r.workers.filter((w) => alive(w)
    && (!task.profile_id || w.profile_id === task.profile_id)
    && (task.required_capabilities || []).every((c) => (w.capabilities || []).includes(c)));
}
function lockAge() {
  try { return Date.now() - fs.statSync(path.join(LOCK_DIR, 'owner.json')).mtimeMs; } catch (e) { return null; }
}
function lockHolder() {
  try { return JSON.parse(fs.readFileSync(path.join(LOCK_DIR, 'owner.json'), 'utf8')); } catch (e) { return null; }
}
// Совместимость CLI/экспорта: замок берётся общим lib/lock и живёт только в процессе владельца.
function lockAcquire() {
  if (lockAcquire._held) return true;
  const h = lockLib.acquire(DATA, 'tasks', { waitMs: 0, staleMs: 20000 });
  if (!h.ok) return false;
  lockAcquire._held = h;
  return true;
}
function lockRelease() {
  if (!lockAcquire._held) return false;
  lockAcquire._held.release();
  lockAcquire._held = null;
  return true;
}

function textHash(s) {
  return crypto.createHash('sha256').update(String(s == null ? '' : s), 'utf8').digest('hex');
}

// Проверка RouteDecision: объект подписан системой при создании задачи; сверяем
// подпись и все поля, по которым выбирается исполнитель (аудит 0.79.0, EG-13).
function checkRouteDecision(task) {
  const rd = task && task.route_decision;
  if (!rd || typeof rd !== 'object' || Array.isArray(rd)) {
    return 'задача без решения маршрутизации — пересоздайте её через task_lease.js add';
  }
  if (rd.type !== 'route-decision') return 'решение маршрутизации неверного типа';
  const body = { ...rd };
  const sig = body.signature;
  delete body.signature;
  if (!signing.verify(body, sig)) return 'подпись решения маршрутизации не сходится — задачу правили';
  if (String(rd.task_id || '') !== String(task.task_id || '')) return 'решение маршрутизации относится к другой задаче';
  if (String(rd.task_sha256 || '') !== textHash(task.task_text || '')) return 'текст задачи изменён после решения маршрутизации';
  if (String(rd.profile || '') !== String(task.profile_id || '')) return 'профиль задачи не совпадает с решением маршрутизации';
  if (String(rd.requested_route_id || '') !== String(task.route_id || '')) return 'route_id задачи не совпадает с решением маршрутизации';
  if (String(rd.context_snapshot || '') !== String(task.context_snapshot || '')) return 'снимок контекста не совпадает с решением маршрутизации';
  if ((rd.required_capabilities || []).join(',') !== (task.required_capabilities || []).join(',')) {
    return 'capabilities задачи не совпадают с решением маршрутизации';
  }
  return '';
}

function dispatchLocked(taskId, leaseMs) {
  const loaded = lease.loadChecked();
  if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — задачу не выдаю' };
  const tasks = loaded.tasks;
  const task = tasks.find((t) => t.task_id === taskId);
  if (!task) return { ok: false, why: 'нет задачи ' + taskId };
  if (task.status === 'done') return { ok: false, why: 'задача уже выполнена' };
  const rdErr = checkRouteDecision(task);
  if (rdErr) return { ok: false, why: rdErr };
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
  const wl = workersReady();
  if (!wl.ok) return { ok: false, why: wl.why };
  const list = wl.workers.filter((w) => alive(w)
    && (!task.profile_id || w.profile_id === task.profile_id)
    && (task.required_capabilities || []).every((c) => (w.capabilities || []).includes(c)));
  if (!list.length) {
    const whyRejected = (wl.rejected || []).length ? ' · отклонены реестром: ' + wl.rejected.map((x) => x.id + ' (' + x.why + ')').join('; ') : '';
    return { ok: false, why: 'нет подходящего работника (профиль ' + (task.profile_id || '—') + ', операции ' + (task.required_capabilities || []).join(',') + ')' + whyRejected };
  }
  const active = tasks.filter((t) => t.status === 'claimed');
  // выбор исполнителя — отдельный слой (scheduler.js): активные аренды, свежесть
  // heartbeat и заявленные узлом метрики загрузки/стоимости; без метрик порядок
  // прежний — меньше активных аренд, затем id
  const ranked = scheduler.rank(list, active, task);
  const w = ranked[0].worker;
  const r = lease.claim(taskId, w.id, leaseMs);
  if (!r.ok) return r;
  return { ok: true, worker: w.id, task: r.task };
}

function dispatch(taskId, leaseMs) {
  const r = lease.withLock(() => dispatchLocked(taskId, leaseMs), 250);
  if (r && r.lockBusy) return { ok: false, busy: true, why: 'диспетчер занят другим узлом — задача ждёт' };
  return r;
}

if (require.main === module) {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  const arg = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : ''; };
  if (cmd === 'worker') {
    if (sub === 'add') {
      const r = workerAdd(arg('--id'), arg('--profile'), arg('--capabilities'), {
        identity: arg('--identity'), at: arg('--at'), proof: arg('--proof'),
      });
      console.log(r.ok ? 'работник: ' + r.worker.id + ' · ' + r.worker.profile_id + (r.worker.identity ? ' · удостоверение ' + r.worker.identity : '') : r.why);
      process.exit(r.ok ? 0 : 2);
    }
    if (sub === 'heartbeat') {
      const r = heartbeat(arg('--id'), { at: arg('--at'), proof: arg('--proof') });
      console.log(r.ok ? 'жив: ' + r.worker.id : r.why);
      process.exit(r.ok ? 0 : 1);
    }
    if (sub === 'remove') {
      const id = arg('--id');
      const r = withWorkersLock(() => {
        const loaded = loadWorkersChecked();
        if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — реестр не трогаю' };
        const left = loaded.workers.filter((w) => w.id !== id);
        if (left.length === loaded.workers.length) return { ok: false, why: 'нет работника ' + id };
        saveWorkers(left);
        return { ok: true };
      });
      console.log(r.ok ? 'работник снят: ' + id : r.why);
      process.exit(r.ok ? 0 : 1);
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
  if (cmd === 'lock') {
    if (sub === 'status') {
      const age = lockAge();
      const h = lockHolder();
      console.log(age === null ? 'замок свободен' : 'замок: ' + (h ? (h.owner || ('pid ' + h.pid)) : '?') + ' · ' + Math.round(age / 1000) + ' с назад · замок общий с арендой задач');
      process.exit(0);
    }
    if (sub === 'release') {
      const ok = lockRelease();
      console.log(ok ? 'замок снят' : 'замок чужой — не снимаю');
      process.exit(ok ? 0 : 1);
    }
  }
  if (cmd === 'reap') {
    const r = lease.withLock(() => lease.reap(), 10000);
    if (!r || r.ok === false) { console.log((r && r.why) || 'не удалось взять замок задач'); process.exit(1); }
    console.log('освобождено: ' + r.freed);
    process.exit(0);
  }
  if (cmd === 'status') {
    const tl = lease.loadChecked();
    if (!tl.ok) { console.log('ОТКАЗ: ' + tl.broken); process.exit(14); }
    const wl = loadWorkersChecked();
    if (!wl.ok) { console.log('ОТКАЗ: ' + wl.broken); process.exit(14); }
    const tasks = tl.tasks;
    const rows = wl.workers;
    console.log('работников: ' + rows.length + ' · задач: ' + tasks.length);
    for (const t of tasks) console.log('  ' + t.task_id.padEnd(12) + t.status.padEnd(9) + (t.profile_id || '—').padEnd(12) + 'владелец: ' + (t.lease_owner || '—'));
    process.exit(0);
  }
  console.log('команды: worker add|heartbeat|list · dispatch <id> | reap | status');
  process.exit(2);
}

module.exports = { dispatch, workerAdd, heartbeat, loadWorkers, loadWorkersChecked, saveWorkers, candidates, workersReady, lockAge, lockHolder, lockAcquire, lockRelease, LOCK_DIR };
