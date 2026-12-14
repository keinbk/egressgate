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
const { writeJsonAtomic } = require('./lib/atomic');
const lockLib = require('./lib/lock');
const signing = require('./lib/signing');
const router = require('./router');
const profileRoute = require('./profile_route');
const crypto = require('crypto');
const LOCK_DIR = path.join(DATA, 'tasks.lock.d');

function sha256Text(s) {
  return crypto.createHash('sha256').update(String(s == null ? '' : s), 'utf8').digest('hex');
}

// Журнал переходов (WAL) для tasks.json: каждая смена состояния пишется в
// append-only журнал с цепочкой хешей ДО атомарной записи tasks.json. Если
// процесс упал между журналом и записью, следующий запуск под замком догоняет
// незавершённый переход; если tasks.json повреждён — recover восстанавливает
// задачи из журнала (аудит 0.79.0, EG-14). Запись в журнале содержит полный
// снимок задачи после перехода, поэтому порядок применения однозначен.
const JOURNAL = path.join(DATA, 'task_journal.jsonl');

function journalBody(rec) {
  return { n: Number(rec.n), at: String(rec.at), op: String(rec.op), task_id: String(rec.task_id), task: rec.task };
}
function journalHash(prev, body) {
  return crypto.createHash('sha256').update(String(prev) + '\n' + JSON.stringify(body), 'utf8').digest('hex');
}
function readJournalEntries() {
  if (!fs.existsSync(JOURNAL)) return { ok: true, entries: [] };
  let raw;
  try { raw = fs.readFileSync(JOURNAL, 'utf8'); } catch (e) {
    return { ok: false, why: 'журнал переходов не читается: ' + String(e.message).slice(0, 80), entries: [] };
  }
  const entries = [];
  const lines = raw.split('\n').filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    let rec;
    try { rec = JSON.parse(lines[i]); } catch (e) {
      return { ok: false, why: 'журнал переходов повреждён в строке ' + (i + 1), entries: [] };
    }
    if (!rec || typeof rec !== 'object' || !rec.task) {
      return { ok: false, why: 'журнал переходов повреждён в строке ' + (i + 1) + ': нет снимка задачи', entries: [] };
    }
    entries.push(rec);
  }
  return { ok: true, entries };
}
function verifyJournal() {
  const r = readJournalEntries();
  if (!r.ok) return r;
  const entries = r.entries;
  let prev = '0'.repeat(64);
  for (let i = 0; i < entries.length; i++) {
    const rec = entries[i];
    const n = i + 1;
    if (Number(rec.n) !== n) return { ok: false, why: 'журнал переходов: пропуск/дубль номера на записи ' + n, entries: entries.length };
    if (String(rec.prev || '') !== prev) return { ok: false, why: 'журнал переходов: разорвана цепочка хешей на записи ' + n, entries: entries.length };
    const body = journalBody(rec);
    if (journalHash(prev, body) !== String(rec.hash || '')) return { ok: false, why: 'журнал переходов: подмена записи ' + n, entries: entries.length };
    prev = String(rec.hash);
  }
  return { ok: true, entries: entries.length, last: prev };
}
function appendJournal(op, task) {
  const v = verifyJournal();
  if (!v.ok) return { ok: false, why: v.why };
  const n = (v.entries || 0) + 1;
  const prev = v.last && v.last !== '0'.repeat(64) ? v.last : '0'.repeat(64);
  const body = journalBody({ n, at: new Date().toISOString(), op, task_id: task.task_id, task: JSON.parse(JSON.stringify(task)) });
  const rec = { ...body, prev, hash: journalHash(prev, body) };
  fs.mkdirSync(DATA, { recursive: true });
  fs.appendFileSync(JOURNAL, JSON.stringify(rec) + '\n', 'utf8');
  return { ok: true, rec };
}

// Догоняет незавершённые переходы по журналу. При force=true может пересобрать
// задачи из журнала, даже если tasks.json повреждён/отсутствует.
function recoverState(force) {
  const v = verifyJournal();
  if (!v.ok) return { ok: false, why: v.why };
  const j = readJournalEntries();
  if (!j.ok) return { ok: false, why: j.why };
  const state = loadChecked();
  let rows;
  let seq = 0;
  let rebuilt = false;
  if (!state.ok) {
    if (!force) return { ok: false, why: state.broken };
    rows = [];
    rebuilt = true;
  } else {
    rows = state.tasks;
    seq = Number(state.seq || 0);
  }
  let applied = 0;
  for (const rec of j.entries) {
    const n = Number(rec.n);
    if (!Number.isFinite(n) || n <= seq) continue;
    const task = rec.task;
    if (!task || !task.task_id) continue;
    const idx = rows.findIndex((r) => r.task_id === task.task_id);
    if (idx >= 0) rows[idx] = task; else rows.push(task);
    seq = n;
    applied += 1;
  }
  if (applied > 0 || rebuilt) save(rows, seq);
  return { ok: true, applied, rebuilt, seq };
}

// Решение маршрутизации — единый объект задачи (аудит 0.79.0, EG-13).
// Записывается при создании и подписывается ключом системы: диспетчер сверяет
// подпись, профиль, capabilities, снимок контекста и хеш текста задачи, поэтому
// задачу нельзя незаметно переписать под другого исполнителя.
function routeDecisionFor(task) {
  const text = String(task.task_text || '');
  const route = router.decide(text);
  const prof = text ? profileRoute.resolve(text) : null;
  const decision = {
    type: 'route-decision',
    task_id: String(task.task_id),
    route_id: String(route.id || ''),
    route_version: Number(route.version || 1),
    route_source: String(route.source || ''),
    stream: String(route.stream || ''),
    skill: String(route.skill || ''),
    address: String(route.address || ''),
    checks: Array.isArray(route.checks) ? route.checks.slice() : [],
    snapshot_required: Boolean(route.snapshot),
    requested_route_id: String(task.route_id || ''),
    profile: String(task.profile_id || ''),
    route_profile: prof ? String(prof.role) : '',
    route_profile_pattern: prof ? String(prof.pattern) : '',
    required_capabilities: (task.required_capabilities || []).slice(),
    context_snapshot: String(task.context_snapshot || ''),
    task_sha256: sha256Text(text),
    decided_at: new Date().toISOString(),
  };
  decision.signature = signing.sign(decision);
  return decision;
}

// Загрузка с различением «файла нет» и «файл повреждён»: повреждённый tasks.json
// нельзя молча превращать в пустой список — следующая запись затёрла бы историю
// (аудит 0.79.0, EG-02).
function loadChecked() {
  if (!fs.existsSync(FILE)) return { ok: true, tasks: [] };
  let raw;
  try { raw = fs.readFileSync(FILE, 'utf8'); } catch (e) {
    return { ok: false, broken: 'файл задач не читается: ' + String(e.message).slice(0, 80), tasks: [] };
  }
  let d;
  try { d = JSON.parse(raw); } catch (e) {
    return { ok: false, broken: 'состояние задач не читается: ' + String(e.message).slice(0, 80), tasks: [] };
  }
  const rows = Array.isArray(d) ? d : (d && Array.isArray(d.tasks) ? d.tasks : null);
  if (!rows) return { ok: false, broken: 'состояние задач испорчено: нет списка задач', tasks: [] };
  return { ok: true, tasks: rows, seq: Number(d && !Array.isArray(d) && Number.isFinite(Number(d.journal_seq)) ? d.journal_seq : 0) };
}

// только для чтения/совместимости: при повреждении возвращает пустой список,
// но изменяющие операции обязаны звать loadChecked()
function load() {
  const r = loadChecked();
  return r.ok ? r.tasks : [];
}

// запись атомарная (tmp + rename), иначе параллельный claim может прочитать
// файл, который другой процесс ещё пишет
function save(rows, seq) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  writeJsonAtomic(FILE, { tasks: rows, journal_seq: Number(seq || 0) });
}

// один общий замок lib/lock.js для CLI аренды и диспетчера: PID, токен владельца,
// восстановление после падения, а не собственный mkdir/rmdir без владельца
function withLock(fn, waitMs) {
  const held = lockLib.acquire(DATA, 'tasks', { waitMs: waitMs == null ? 10000 : waitMs, staleMs: 20000 });
  if (!held.ok) return { ok: false, lockBusy: true, why: 'задача занята другим процессом (' + (held.why || 'замок') + ')' };
  try {
    // догоняем незавершённый переход по журналу (если tasks.json читается);
    // повреждённый tasks.json здесь не чиним — это делает явная команда recover
    try { recoverState(false); } catch (e) { /* операция ниже сама проверит состояние */ }
    return fn();
  } finally { held.release(); }
}
function locked(fn, waitMs) { return withLock(fn, waitMs); }
function now() { return Date.now(); }
function iso(ms) { return new Date(ms).toISOString(); }
function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flag(name) { return process.argv.includes(name); }

function add(o) {
  const loaded = loadChecked();
  if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — новую задачу не пишу, файл не трогаю' };
  const rows = loaded.tasks;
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
  try {
    task.route_decision = routeDecisionFor(task);
  } catch (e) {
    return { ok: false, why: 'не удалось подписать решение маршрутизации: ' + String(e.message).slice(0, 100) + ' — задача не создана' };
  }
  const jr = appendJournal('add', task);
  if (!jr.ok) return { ok: false, why: 'ОТКАЗ: журнал переходов недоступен — ' + jr.why };
  rows.push(task);
  save(rows, jr.rec.n);
  return { ok: true, task };
}

function claim(id, owner, leaseMs) {
  const loaded = loadChecked();
  if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — аренду не выдаю, файл не трогаю' };
  const rows = loaded.tasks;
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
  const jr = appendJournal('claim', t);
  if (!jr.ok) return { ok: false, why: 'ОТКАЗ: журнал переходов недоступен — ' + jr.why };
  save(rows, jr.rec.n);
  return { ok: true, task: t };
}

function release(id, owner, status, gen) {
  const loaded = loadChecked();
  if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — состояние не трогаю' };
  const rows = loaded.tasks;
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
  const jr = appendJournal(status === 'done' ? 'done' : 'release', t);
  if (!jr.ok) return { ok: false, why: 'ОТКАЗ: журнал переходов недоступен — ' + jr.why };
  save(rows, jr.rec.n);
  return { ok: true, task: t };
}

function reap() {
  const loaded = loadChecked();
  if (!loaded.ok) return { ok: false, why: 'ОТКАЗ: ' + loaded.broken + ' — состояние не трогаю' };
  const rows = loaded.tasks;
  let freed = 0;
  let lastN = 0;
  for (const t of rows) {
    if (t.status === 'claimed' && t.lease_expires_at && new Date(t.lease_expires_at).getTime() <= now()) {
      t.status = 'pending';
      t.lease_owner = null;
      t.lease_expires_at = null;
      t.updated_at = iso(now());
      const jr = appendJournal('reap', t);
      if (!jr.ok) return { ok: false, why: 'ОТКАЗ: журнал переходов недоступен — ' + jr.why };
      lastN = jr.rec.n;
      freed += 1;
    }
  }
  if (freed > 0) save(rows, lastN);
  return { ok: true, freed };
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
    const r = locked(() => reap());
    if (!r || r.ok === false) { console.log((r && r.why) || 'не удалось взять замок задач'); process.exit(1); }
    console.log('освобождено просроченных: ' + r.freed);
    process.exit(0);
  }
  if (cmd === 'recover') {
    const r = locked(() => recoverState(true));
    if (!r || !r.ok) { console.log('ОТКАЗ: ' + ((r && r.why) || 'не удалось восстановить задачи')); process.exit(1); }
    console.log('восстановлено: применено переходов ' + r.applied + (r.rebuilt ? ' · tasks.json пересобран из журнала' : '') + ' · записей журнала ' + r.seq);
    process.exit(0);
  }
  if (cmd === 'journal') {
    const sub = process.argv[3] || 'verify';
    if (sub === 'verify') {
      const v = verifyJournal();
      if (!v.ok) { console.log('ОТКАЗ: ' + v.why); process.exit(1); }
      console.log('журнал переходов: ' + v.entries + ' записей · цепочка хешей цела');
      process.exit(0);
    }
    console.log('команды: journal verify');
    process.exit(2);
  }
  if (cmd === 'show') {
    const loaded = loadChecked();
    if (!loaded.ok) { console.log('ОТКАЗ: ' + loaded.broken); process.exit(14); }
    const rows = loaded.tasks;
    if (flag('--json')) { console.log(JSON.stringify(rows)); process.exit(0); }
    console.log('задач: ' + rows.length);
    for (const t of rows) console.log('  ' + t.task_id.padEnd(16) + String(t.status).padEnd(9) + (t.profile_id || '—').padEnd(12) + 'аренда: ' + (t.lease_owner || '—') + (t.lease_expires_at ? ' до ' + t.lease_expires_at : '') + (t.lease_gen ? ' · поколение ' + t.lease_gen : ''));
    process.exit(0);
  }
  console.log('команды: add | claim <id> --owner | release <id> --owner --gen | done <id> --owner --gen | reap | recover | journal verify | show');
  process.exit(2);
}

module.exports = { load, loadChecked, save, add, claim, release, reap, recoverState, verifyJournal, withLock, locked, DEFAULT_LEASE_MS, FILE, JOURNAL };
