// Единственный источник маршрутизации. Все, кому нужен ответ «какая это задача»,
// спрашивают здесь, а не читают файлы по-своему.
//
//   node tools/router.js "сделай смету по акту"
//   node tools/router.js --json "сделай смету по акту"
//   node tools/router.js list
//
// Решение (RouteDecision) — один объект:
//   { id, version, stream, cls, skill, address, checks, rule, matched, source }
//
// Правила детерминированные:
//   • маршрут выбирается по самому длинному совпадению шаблона (не по порядку в файле);
//   • при равной длине — по возрастанию id, чтобы два запуска дали один ответ;
//   • если маршрут не найден — stream из классификатора, skill пустой, matched: false.
//
// Источник маршрутов — data/routes.json. Legacy-таблица в firewall.js больше не используется:
// она переехала сюда как встроенные значения по умолчанию, если файла нет.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'routes.json');

const VERSION = 1;

// Значения по умолчанию: тот же набор, что раньше лежал в firewall.js.
const BUILTIN = [
  { id: 'estimate', pattern: 'смета|смету|кп|коммерческое', stream: 'tcp', skill: 'smeta-po-aktu', tag: 'estimates', checks: ['smeta_check', 'smeta_act_check'] },
  { id: 'acts', pattern: 'акт|дефектац|замер', stream: 'tcp', skill: 'raspoznavanie-skanov', tag: 'acts', checks: ['ручная сверка'] },
  { id: 'tasks', pattern: 'задач|срок|напомн', stream: 'tcp', skill: 'zhurnal-zadach', tag: 'tasks', checks: ['tasks_digest'] },
  { id: 'mail', pattern: 'почт|письм|папк', stream: 'tcp', skill: 'proverka-pochty', tag: 'mail', checks: ['mail_digest'] },
  { id: 'meters', pattern: 'счётчик|пульсар|eui|lorawan', stream: 'tcp', skill: 'zamena-schetchika', tag: 'meters', checks: ['сверка номеров владельцем'] },
  { id: 'network', pattern: 'сеть|роутер|микротик|vpn|туннел', stream: 'tcp', skill: 'set-i-routery', tag: 'network', checks: ['obhod_check'] },
  { id: 'print', pattern: 'печат|3d|stl|слайсер|напечатай', stream: 'tcp', skill: 'pechat-3d', tag: 'print', checks: ['check_stl'] },
  { id: 'prices', pattern: 'цена|поставщик|прайс', stream: 'tcp', skill: 'ceny-postavshchikov', tag: 'prices', checks: ['ссылка и дата у каждой цены'] },
];

// Классификация: один код на всех (раньше жил в firewall.js, потом разошёлся).
function classifyFull(text) {
  const t = String(text || '').toLowerCase();
  const len = t.length;
  let cls = 'udp';
  const why = [];

  const tcpWords = /(важн|срочн|сделай|посчитай|проверь|подготов|отправ|запусти|исправ|настрой|удали|добавь|напечатай|собери|закажи|поменяй|прошей|сравни|сверь|calculate|compute|send|fix|delete|build|create|deploy|check|verify|update|install|remove|write|generate)/i;
  const udpWords = /(расскажи|объясни|как думаешь|что скажешь|интересно|мнение|поболта|предложи|explain|tell me|what do you think|curious|opinion|describe|why)/i;
  const icmpWords = /^(ау|привет|ок|да|нет|спасибо|готово|hi|ok|okay|yes|no|thanks|done|\+)\W*$/i;

  const draftWords = /(черновик|набросок|драфт|draft)/i;
  if (icmpWords.test(t.trim())) {
    cls = 'icmp';
    why.push('служебная реплика');
  } else if (draftWords.test(t)) {
    cls = 'udp';
    why.push('черновик — не на выпуск');
  } else if (udpWords.test(t) && len > 200) {
    cls = 'udp';
    why.push('просьба про смысл, объём ' + len + ' симв');
  } else if (tcpWords.test(t) || len > 800) {
    cls = 'tcp';
    why.push(tcpWords.test(t) ? 'есть действие с последствиями' : 'большой объём — нужен разбор по шагам');
  } else {
    cls = 'udp';
    why.push('обычный текст без действия');
  }
  if (/деньг|₽|руб|смет|счёт|оплат|money|price|cost|invoice|payment|estimate/i.test(t)) {
    why.push('внутри деньги — подтверждение обязательно');
    if (cls !== 'tcp') { cls = 'tcp'; why.push('деньги всегда TCP'); }
  }
  if (/удал|удали|удалить|снеси|delete|remove|drop|wipe/i.test(t)) {
    why.push('внутри удаление — нужен явный ответ');
    if (cls !== 'tcp') { cls = 'tcp'; why.push('удаление всегда TCP'); }
  }
  return { cls, why };
}


function classify(text) {
  return classifyFull(text);
}

function loadRoutes() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.routes) ? parsed.routes : null);
    if (list && list.length) {
      const own = list.map((r, i) => ({
        id: r.id || ('r' + (i + 1)),
        pattern: String(r.pattern || ''),
        stream: String(r.stream || 'tcp').toLowerCase(),
        skill: String(r.skill || ''),
        address: String(r.address || ''),
        tag: String(r.tag || ''),
        checks: Array.isArray(r.checks) ? r.checks : [],
        version: Number(r.version || VERSION),
        fromFile: true,
      })).filter((r) => r.pattern);
      // файл дополняет встроенные: если в файле нет подходящего, работает встроенный
      return own.concat(BUILTIN.map((r) => ({ ...r, address: r.address || '', tag: r.tag || '', version: VERSION, fromFile: false })));
    }
  } catch (e) {}
  return BUILTIN.map((r) => ({ ...r, address: r.address || '', tag: r.tag || '', version: VERSION, fromFile: false }));
}

// длиннее шаблон — точнее ответ; при равенстве id решает, чтобы не зависеть от порядка
function decide(text) {
  const t = String(text || '').toLowerCase();
  const cls = classifyFull(t);
  const all = loadRoutes();
  const own = all.filter((r) => r.fromFile);
  for (const pool of [own, all.filter((r) => !r.fromFile)]) {
    const found = pick(t, pool);
    if (found) return build(t, cls, found, own.length > 0);
  }
  return build(t, cls, null, own.length > 0);
}

// самый длинный шаблон; при равенстве решает id — ответ не зависит от порядка в файле
function pick(t, pool) {
  let best = null;
  for (const r of pool) {
    let m;
    try { m = new RegExp(r.pattern, 'i').exec(t); } catch (e) { continue; }
    if (!m) continue;
    // специфичность — сколько текста захватил шаблон: «пробная задача» точнее, чем «задач»
    const hit = { route: r, score: m[0].length };
    if (!best || hit.score > best.score || (hit.score === best.score && r.id < best.route.id)) {
      best = hit;
    }
  }
  return best ? best.route : null;
}

function build(t, cls, best, hasOwnFile) {
  const decision = {
    id: best ? best.id : '',
    version: best ? best.version : VERSION,
    stream: best ? best.stream : cls.cls,
    cls: cls.cls,
    why: cls.why,
    skill: best ? best.skill : '',
    address: best ? best.address : '',
    tag: best ? (best.tag || '') : '',
    checks: best ? best.checks : [],
    matched: Boolean(best),
    source: hasOwnFile ? 'data/routes.json' : 'builtin',
  };
  // опасное всегда TCP, даже если маршрут почему-то прописан как udp
  if (cls.cls === 'tcp' && decision.stream !== 'tcp') decision.stream = 'tcp';
  // черновик не на выпуск: сертификат ему не нужен
  if (cls.cls === 'udp' && /черновик|набросок|драфт|draft/i.test(t)) decision.stream = 'udp';
  return decision;
}

function printHuman(d) {
  console.log('задача:  ' + (d.task || ''));
  console.log('поток:   ' + d.stream.toUpperCase() + '  (' + d.why + ')');
  console.log('маршрут: ' + (d.matched ? d.id + ' v' + d.version : 'не найден'));
  console.log('навык:   ' + (d.skill || '—') + (d.address ? '  (' + d.address + ')' : ''));
  console.log('проверки: ' + (d.checks.join(', ') || '—'));
}

module.exports = { decide, classify, loadRoutes, VERSION };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--json')) {
    const task = args.filter((a) => a !== '--json').join(' ').trim();
    if (!task) { console.log(JSON.stringify({ error: 'нужен текст задачи' })); process.exit(2); }
    console.log(JSON.stringify({ task, ...decide(task) }, null, 1));
    process.exit(0);
  }
  if (args[0] === 'list') {
    const rows = loadRoutes();
    console.log('маршрутов: ' + rows.length + ' · источник: ' + (fs.existsSync(FILE) ? 'data/routes.json' : 'встроенные'));
    for (const r of rows) console.log('  ' + String(r.pattern).padEnd(28) + String(r.stream).toUpperCase().padEnd(5) + String(r.skill).padEnd(24) + (r.checks || []).join(','));
    process.exit(0);
  }
  const task = args.join(' ').trim();
  if (!task) { console.log('нужно: router.js "<текст задачи>" | --json | list'); process.exit(2); }
  const d = decide(task);
  d.task = task;
  printHuman(d);
  process.exit(0);
}
