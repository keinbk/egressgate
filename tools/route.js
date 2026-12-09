// Маршрут задачи: поток, навык, адрес навыка и обязательные проверки.
//
//   node tools/route.js "сделай смету по акту"
//   node tools/route.js list
//   node tools/route.js add --pattern "смет" --stream tcp --skill smeta-po-aktu \
//        --address 10.2.0.1/16 --checks "smeta_check,smeta_act_check"
//
// Отвечает на вопрос «как эту задачу вести», а не «какой моделью»:
//   tcp   важное: сметы, деньги, удаление. Без сертификата результат не выпускается
//   udp   рассуждения, черновики. Сертификат не нужен
//   icmp  «ау», «ок» — короткая реакция без проверок
//
// Маршруты лежат в data/routes.json — их можно править под себя, это данные, а не код.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FILE = path.join(DATA, 'routes.json');

// поток по словам: важное — money/danger, служебное — короткие реплики
const TCP_WORDS = [
  'смет', 'акт', 'деньг', 'цен', 'оплат', 'счёт', 'счет', 'договор', 'клиент', 'отправ',
  'удал', 'снес', 'формат', 'обнов', 'настро', 'конфиг', 'пароль', 'доступ', 'ключ',
  'сервер', 'роутер', 'сеть', 'впн', 'vpn', 'баз', 'бэкап', 'резервн',
  'invoice', 'estimate', 'payment', 'delete', 'deploy', 'password', 'config',
];
const ICMP_WORDS = ['ау', 'ок', 'ok', 'готово', 'привет', 'спасибо', 'понял', 'принял', 'да', 'нет', 'давай'];

function classify(text) {
  const t = String(text || '').toLowerCase();
  const words = t.split(/[^a-zа-яё0-9]+/).filter(Boolean);
  const why = [];
  for (const w of TCP_WORDS) {
    if (t.includes(w)) { why.push(w); }
  }
  if (why.length) return { stream: 'tcp', why };
  if (t.length <= 20 && words.some((w) => ICMP_WORDS.includes(w))) return { stream: 'icmp', why: ['короткая реплика'] };
  return { stream: 'udp', why: ['нет признаков важного'] };
}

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

function findRoute(text) {
  const t = String(text || '').toLowerCase();
  let best = null;
  for (const r of load()) {
    try {
      if (new RegExp(r.pattern, 'i').test(t)) {
        if (!best || String(r.pattern).length > String(best.pattern).length) best = r;
      }
    } catch (e) {}
  }
  return best;
}

function cmdRoute() {
  const text = process.argv.slice(2).join(' ').trim();
  if (!text) {
    console.log('нужно: route.js "<текст задачи>"');
    return 2;
  }
  const cls = classify(text);
  const route = findRoute(text);
  console.log('задача: ' + text.slice(0, 70));
  console.log('поток:  ' + cls.stream.toUpperCase() + '  (' + cls.why.slice(0, 3).join(', ') + ')');
  if (!route) {
    console.log('навык:  — (маршрут не найден)');
    console.log('проверки: —');
    console.log('');
    console.log('что это значит: веду как обычно, без обязательных проверок.');
    if (cls.stream === 'tcp') console.log('но поток важный: без сертификата результат наружу не выпускаю.');
    return 0;
  }
  console.log('навык:  ' + route.skill + (route.address ? '  (' + route.address + ')' : ''));
  console.log('проверки: ' + ((route.checks || []).join(', ') || '—'));
  console.log('');
  if (cls.stream === 'tcp') {
    console.log('порядок: сделать → certify → send (без сертификата наружу не выйдет)');
  } else if (cls.stream === 'udp') {
    console.log('порядок: сделать → отдать как есть (сертификат не нужен)');
  } else {
    console.log('порядок: коротко ответить, без церемоний');
  }
  return 0;
}

function cmdList() {
  const routes = load();
  if (!routes.length) {
    console.log('маршрутов нет — добавь: route.js add --pattern "смет" --stream tcp --skill smeta-po-aktu');
    return 0;
  }
  console.log('маршрутов: ' + routes.length);
  for (const r of routes) {
    console.log('  ' + String(r.pattern).padEnd(20) + String(r.stream || '').toUpperCase().padEnd(6) + String(r.skill || '').padEnd(24) + ((r.checks || []).join(',')));
  }
  return 0;
}

function cmdAdd() {
  const pattern = arg('--pattern', '');
  const stream = String(arg('--stream', '')).toLowerCase();
  const skill = arg('--skill', '');
  const address = arg('--address', '');
  const checks = String(arg('--checks', '')).split(',').map((x) => x.trim()).filter(Boolean);
  if (!pattern || !skill) {
    console.log('нужно: add --pattern "<регулярка>" --stream tcp --skill <навык> [--address 10.2.0.1/16] [--checks "a,b"]');
    return 2;
  }
  if (stream && !['tcp', 'udp', 'icmp'].includes(stream)) {
    console.log('поток: tcp | udp | icmp');
    return 2;
  }
  try { new RegExp(pattern, 'i'); } catch (e) {
    console.log('pattern — не регулярка: ' + e.message.slice(0, 60));
    return 2;
  }
  const routes = load();
  routes.push({ pattern, stream: stream || 'udp', skill, address, checks, at: new Date().toISOString() });
  save(routes);
  console.log('маршрут добавлен: ' + pattern + ' → ' + skill + ' (' + (stream || 'udp') + ')');
  return 0;
}

function cmdRemove() {
  const pattern = process.argv[3] || '';
  const routes = load();
  const next = routes.filter((r) => r.pattern !== pattern);
  if (next.length === routes.length) { console.log('нет такого маршрута: ' + pattern); return 2; }
  save(next);
  console.log('маршрут удалён: ' + pattern);
  return 0;
}

module.exports = { classify, findRoute };

if (require.main === module) {
  const cmd = (process.argv[2] || '').toLowerCase();
  let code = 2;
  if (cmd === 'list') code = cmdList();
  else if (cmd === 'add') code = cmdAdd();
  else if (cmd === 'remove') code = cmdRemove();
  else code = cmdRoute();
  process.exit(code);
}
