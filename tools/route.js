// Маршрут задачи. Логика живёт в tools/router.js — здесь только вывод и правка таблицы.
//
//   node tools/route.js "сделай смету по акту"
//   node tools/route.js list
//   node tools/route.js check                     проверить маршруты: широкие шаблоны, перекрытия
//   node tools/route.js explain "текст задачи"    кто претендовал и почему выбран этот маршрут
//   node tools/route.js add --pattern "смет" --stream tcp --skill estimate-flow \
//        --address 10.2.0.1/16 --checks "check-estimate"
//   node tools/route.js remove <id>
//
// Один источник маршрутов: data/routes.json. Если файла нет — встроенные значения
// из router.js (BUILTIN). Своей копии логики здесь нет, чтобы не было двух ответов.
//
// Маршрут не нашёлся — задача всё равно идёт «как обычно», но теперь этот факт
// записывается в журнал пробелов (tools/route_gaps.js → data/route_gaps.jsonl):
// тема без маршрута видна, а не теряется между разговорами.

const fs = require('fs');
const path = require('path');
const router = require('./router');
const gaps = require('./route_gaps');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить — так же, как в router.js: тесты работают
// во временном каталоге и не трогают настоящий data/routes.json
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'routes.json');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Array.isArray(d)) return d;
    if (d && Array.isArray(d.routes)) return d.routes;
  } catch (e) {}
  return null;
}

function save(list) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 1), 'utf8');
}

function cmdRoute() {
  const task = process.argv.slice(2).join(' ').trim();
  if (!task) { console.log('нужно: route.js "<текст задачи>"'); return 2; }
  const d = router.decide(task);
  console.log('задача: ' + task.slice(0, 70));
  console.log('поток:  ' + d.stream.toUpperCase() + '  (' + d.why + ')');
  if (!d.matched) {
    console.log('навык:  — (маршрут не найден)');
    console.log('проверки: —');
    console.log('');
    console.log('веду как обычно, без обязательных проверок.');
    if (d.cls === 'tcp') console.log('но поток важный: без сертификата результат наружу не выпускаю.');
    // отказ маршрута остаётся отказом; журнал лишь фиксирует, что тема не покрыта.
    // ICMP — служебная реплика («ау», «ок»), это не задача и не пробел.
    if (d.cls !== 'icmp') {
      const g = gaps.record(task, 'route.js');
      if (g) console.log('пробел маршрута: ' + g.id + (g.reopened ? ' · открыт заново' : '') + ' · открытых: ' + g.open);
    }
    return 0;
  }
  console.log('навык:  ' + d.skill + (d.address ? '  (' + d.address + ')' : ''));
  console.log('проверки: ' + (d.checks.join(', ') || '—'));
  console.log('');
  if (d.stream === 'tcp') console.log('порядок: сделать → certify → send (без сертификата наружу не выйдет)');
  else if (d.stream === 'udp') console.log('порядок: сделать → отдать как есть (сертификат не нужен)');
  else console.log('порядок: коротко ответить, без церемоний');
  return 0;
}

function cmdList() {
  const rows = router.loadRoutes();
  console.log('маршрутов: ' + rows.length + ' · источник: ' + (fs.existsSync(FILE) ? 'data/routes.json' : 'встроенные'));
  for (const r of rows) console.log('  ' + String(r.id).padEnd(10) + String(r.pattern).padEnd(28) + String(r.stream).toUpperCase().padEnd(5) + String(r.skill).padEnd(22) + (r.checks || []).join(','));
  return 0;
}

function cmdCheck() {
  const v = router.validate(router.loadRoutes());
  router.printValidate(v);
  return v.problems.length ? 1 : 0;
}

function cmdExplain() {
  const task = process.argv.slice(3).join(' ').trim();
  if (!task) { console.log('нужно: route.js explain "<текст задачи>"'); return 2; }
  router.printExplain(router.explain(task));
  return 0;
}

function cmdAdd() {
  const pattern = arg('--pattern', '');
  const skill = arg('--skill', '');
  const stream = String(arg('--stream', '')).toLowerCase();
  const address = arg('--address', '');
  const id = arg('--id', '');
  const checks = String(arg('--checks', '')).split(',').map((x) => x.trim()).filter(Boolean);
  if (!pattern || !skill) {
    console.log('нужно: add --pattern "<регулярка>" --skill <навык> [--stream tcp|udp|icmp] [--address 10.2.0.1/16] [--checks "a,b"] [--id имя]');
    return 2;
  }
  if (stream && !['tcp', 'udp', 'icmp'].includes(stream)) { console.log('поток: tcp | udp | icmp'); return 2; }
  try { new RegExp(pattern, 'i'); } catch (e) { console.log('pattern — не регулярка: ' + e.message.slice(0, 60)); return 2; }
  // широкий шаблон не добавляем: он совпадёт со всем и будет выигрывать у точных
  const single = router.validate([{ id: id || skill, pattern, skill, stream: stream || 'udp', checks }]);
  if (single.problems.length) {
    for (const p of single.problems) console.log('шаблон отклонён: ' + p.message);
    return 2;
  }
  for (const w of single.warnings) console.log('осторожно: ' + w.message);
  // в файл пишем только свои маршруты: встроенные остаются в router.js
  const list = load() || [];
  const routeId = id || (skill + '-' + (list.length + 1));
  if (list.some((r) => r.id === routeId)) { console.log('маршрут с id ' + routeId + ' уже есть'); return 2; }
  list.push({ id: routeId, pattern, stream: stream || 'udp', skill, address, checks, version: 1, at: new Date().toISOString() });
  save(list);
  console.log('маршрут добавлен: ' + routeId + ' · ' + pattern + ' → ' + skill + ' (' + (stream || 'udp') + ')');
  return 0;
}

function cmdRemove() {
  const id = process.argv[3] || '';
  const list = load();
  if (!list) { console.log('своего файла маршрутов нет — правь встроенные в router.js'); return 2; }
  const next = list.filter((r) => r.id !== id && r.pattern !== id);
  if (next.length === list.length) { console.log('нет такого маршрута: ' + id); return 2; }
  save(next);
  console.log('маршрут удалён: ' + id);
  return 0;
}

const cmd = (process.argv[2] || '').toLowerCase();
let code = 2;
if (cmd === 'list') code = cmdList();
else if (cmd === 'check') code = cmdCheck();
else if (cmd === 'explain') code = cmdExplain();
else if (cmd === 'add') code = cmdAdd();
else if (cmd === 'remove') code = cmdRemove();
else code = cmdRoute();
process.exit(code);
