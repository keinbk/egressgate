// Очередь задач: что делать первым, когда всё «срочно».
//
//   node tools/qos.js add "сделать смету" --priority 1 --due 2026-12-10
//   node tools/qos.js next              что брать сейчас
//   node tools/qos.js list              вся очередь
//   node tools/qos.js done 3            закрыть
//   node tools/qos.js drop 4            убрать без выполнения (с причиной)
//
// Порядок: сначала просроченные, потом по приоритету (1 — срочно, 3 — потом),
// при равном приоритете — по сроку. Так «важное» не проигрывает «громкому».

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FILE = path.join(DATA, 'qos.json');

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch (e) {
    return [];
  }
}

function save(list) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 1), 'utf8');
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function parseDue(s) {
  if (!s) return '';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function daysLeft(due) {
  if (!due) return null;
  const d = new Date(due + 'T23:59:59');
  return Math.floor((d - Date.now()) / 86400000);
}

function sortQueue(items) {
  return items.slice().sort((a, b) => {
    const oa = a.overdue ? 0 : 1;
    const ob = b.overdue ? 0 : 1;
    if (oa !== ob) return oa - ob;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return String(a.due || '9999').localeCompare(String(b.due || '9999'));
  });
}

function decorate(items) {
  return items.map((it) => {
    const left = daysLeft(it.due);
    return { ...it, overdue: left !== null && left < 0, daysLeft: left };
  });
}

function showItem(it, index) {
  const left = it.daysLeft;
  let when = '';
  if (left === null) when = 'без срока';
  else if (left < 0) when = 'просрочено на ' + Math.abs(left) + ' дн.';
  else if (left === 0) when = 'сегодня';
  else when = 'через ' + left + ' дн.';
  console.log('  ' + String(index).padStart(2) + '. [P' + it.priority + '] ' + String(it.task).slice(0, 48).padEnd(50) + when);
}

function cmdAdd() {
  const task = process.argv[3];
  if (!task) { console.log('нужно: qos.js add "<задача>" [--priority 1..3] [--due YYYY-MM-DD]'); return 2; }
  const priority = Number(arg('--priority', 3));
  if (![1, 2, 3].includes(priority)) { console.log('приоритет: 1 (срочно) | 2 | 3 (потом)'); return 2; }
  const items = load();
  items.push({ id: (items.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1), task, priority, due: parseDue(arg('--due', '')), at: new Date().toISOString(), done: false });
  save(items);
  console.log('добавлено: ' + task + ' (P' + priority + (arg('--due', '') ? ', до ' + parseDue(arg('--due', '')) : '') + ')');
  return 0;
}

function cmdList() {
  const open = load().filter((x) => !x.done);
  if (!open.length) { console.log('очередь пуста'); return 0; }
  const q = sortQueue(decorate(open));
  console.log('в очереди: ' + q.length);
  q.forEach((it, i) => showItem(it, it.id));
  return 0;
}

function cmdNext() {
  const open = load().filter((x) => !x.done);
  if (!open.length) { console.log('очередь пуста'); return 0; }
  const q = sortQueue(decorate(open));
  const it = q[0];
  console.log('брать сейчас: [P' + it.priority + '] ' + it.task);
  if (it.daysLeft !== null) {
    console.log(it.overdue ? '  просрочено на ' + Math.abs(it.daysLeft) + ' дн.' : '  срок: ' + it.due);
  }
  if (q[1]) console.log('дальше: ' + q[1].task);
  return 0;
}

function cmdDone() {
  const id = Number(process.argv[3]);
  const items = load();
  const it = items.find((x) => x.id === id);
  if (!it) { console.log('нет задачи ' + (process.argv[3] || '')); return 2; }
  it.done = true;
  it.done_at = new Date().toISOString();
  save(items);
  console.log('закрыто: ' + it.task);
  return 0;
}

function cmdDrop() {
  const id = Number(process.argv[3]);
  const reason = arg('--reason', '');
  const items = load();
  const idx = items.findIndex((x) => x.id === id);
  if (idx < 0) { console.log('нет задачи ' + (process.argv[3] || '')); return 2; }
  const it = items[idx];
  it.done = true;
  it.dropped = true;
  it.reason = reason || 'без причины';
  it.done_at = new Date().toISOString();
  save(items);
  console.log('снято: ' + it.task + ' · причина: ' + it.reason);
  return 0;
}

const cmd = (process.argv[2] || 'list').toLowerCase();
const map = { add: cmdAdd, list: cmdList, next: cmdNext, done: cmdDone, drop: cmdDrop };
if (!map[cmd]) {
  console.log('команды: add | list | next | done <id> | drop <id> [--reason "…"]');
  process.exit(2);
}
process.exit(map[cmd]());
