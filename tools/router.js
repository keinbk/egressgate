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
// `decide()` остаётся чистой функцией: только чтение таблицы и выбор. Побочный эффект —
// запись пробела в журнал (tools/route_gaps.js) — делает командная строка router.js и
// route.js: там, где задача действительно пришла и не нашла маршрут. Иначе любой тест,
// вызвавший decide(), писал бы в рабочий журнал.
//
// Источник маршрутов — data/routes.json. Legacy-таблица в firewall.js больше не используется:
// она переехала сюда как встроенные значения по умолчанию, если файла нет.

const fs = require('fs');
const path = require('path');
const route_gaps = require('./route_gaps');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'routes.json');

const VERSION = 1;

// Значения по умолчанию: тот же набор, что раньше лежал в firewall.js.
const BUILTIN = [
  { id: 'estimate', pattern: 'смет', stream: 'tcp', skill: 'smeta-po-aktu', tag: 'estimates', checks: ['smeta_check', 'smeta_act_check'], snapshot: true, doc_type: 'estimate' },
  { id: 'kp', pattern: 'кп|коммерческое предложение', stream: 'tcp', skill: 'smeta-po-aktu', tag: 'estimates', checks: ['kp_check'], snapshot: true, doc_type: 'kp' },
  { id: 'montage', pattern: 'монтаж|проклад|гофр|кабел|шкаф', stream: 'tcp', skill: 'smeta-po-aktu', tag: 'estimates', checks: ['smeta_check', 'smeta_act_check'], snapshot: true, doc_type: 'estimate' },
  { id: 'acts', pattern: 'акт|скан|распозна', stream: 'tcp', skill: 'raspoznavanie-skanov', tag: 'acts', checks: ['ручная сверка'], snapshot: true },
  { id: 'tasks', pattern: 'задач|срок|напомн', stream: 'tcp', skill: 'zhurnal-zadach', tag: 'tasks', checks: ['tasks_digest'] },
  { id: 'mail', pattern: 'почт|письм|папк', stream: 'tcp', skill: 'proverka-pochty', tag: 'mail', checks: ['mail_digest'] },
  { id: 'meters', pattern: 'счётчик|пульсар|eui|lorawan', stream: 'tcp', skill: 'zamena-schetchika', tag: 'meters', checks: ['сверка номеров владельцем'], snapshot: true },
  { id: 'network', pattern: 'сеть|роутер|микротик|vpn|туннел', stream: 'tcp', skill: 'set-i-routery', tag: 'network', checks: ['obhod_check'] },
  { id: 'home', pattern: 'домашний роутер|домашн|кинетик|pihole|pi-hole|медиасервер|диск дома|nas', stream: 'tcp', skill: 'domashnyaya-infrastruktura', tag: 'home', checks: ['monitor.js'] },
  { id: 'memory', pattern: 'памятк|память|реестр правил|какое правило|адрес правила|где что лежит', stream: 'udp', skill: 'pamyatka', tag: 'memory', checks: ['rules_audit'] },
  { id: 'unblock', pattern: 'обход|блокировк|заблокирован|unblock|blocked', stream: 'tcp', skill: 'obhod-blokirovok', tag: 'network', checks: ['obhod_check'] },
  { id: 'print', pattern: 'печат|3d|stl|слайсер|напечатай', stream: 'tcp', skill: 'pechat-3d', tag: 'print', checks: ['check_stl'] },
  { id: 'prices', pattern: 'цен[аыуеой]|поставщик|прайс', stream: 'tcp', skill: 'ceny-postavshchikov', tag: 'prices', checks: ['price_check'] },
  { id: 'selfcheck', pattern: 'маршрутизац|аникаст|мультикаст|шина событий|аудит (маршрут|шины|аникаст|систем)', stream: 'udp', skill: 'otladka', tag: 'selfcheck', checks: ['router check --strict', 'test_router', 'test_anycast', 'bus status'] },
];

// Классификация: один код на всех (раньше жил в firewall.js, потом разошёлся).
function classifyFull(text) {
  const t = String(text || '').toLowerCase();
  const len = t.length;
  let cls = 'udp';
  const why = [];

  // Действие с последствиями: глаголы и именные формы одного смысла.
  // «Проверь» и «проверка», «настрой» и «настройка», «примени» и «применение»
  // должны давать один поток — иначе тип зависит от того, как сформулирована
  // задача, а не от того, что она меняет.
  const tcpWords = /(важн|срочн|сделай|посчитай|проверь|проверк|проверя|провери|подготов|отправ|запусти|запуск|исправ|настрой|настрои|настраив|удали|удален|удаля|добавь|добав|напечатай|собери|сбор|закажи|поменяй|прошей|сравни|сверь|примен|измен|обнов|установ|созда|выпуск|выпуст|публикац|опублик|вылож|выклад|деплой|почин|ремонт|замен|перезапу|calculate|compute|send|fix|delete|build|create|deploy|check|verify|update|install|remove|write|generate|updat|configur|remov|creat|writ|generat)/i;
  const udpWords = /(расскажи|объясни|как думаешь|что скажешь|интересно|мнение|поболта|предложи|explain|tell me|what do you think|curious|opinion|describe|why)/i;
  const icmpWords = /^(ау|привет|ок|да|нет|спасибо|готово|hi|ok|okay|yes|no|thanks|done|\+)\W*$/i;

  const draftWords = /(черновик|набросок|драфт|draft)/i;
  if (icmpWords.test(t.trim())) {
    cls = 'icmp';
    why.push('служебная реплика');
  } else if (draftWords.test(t)) {
    cls = 'udp';
    why.push('черновик — не на выпуск');
  } else if (udpWords.test(t)) {
    // Явная просьба объяснить/обсудить остаётся UDP, даже если в тексте есть
    // «проверка», «настройка» и т.п. Деньги и удаление всё равно переведут в TCP ниже.
    cls = 'udp';
    why.push('просьба про смысл');
  } else if (tcpWords.test(t) || len > 800) {
    cls = 'tcp';
    why.push(tcpWords.test(t) ? 'есть действие с последствиями' : 'большой объём — нужен разбор по шагам');
  } else {
    cls = 'udp';
    why.push('обычный текст без действия');
  }
  if (/деньг|₽|руб|смет|кп|коммерческ|счёт|оплат|money|price|cost|invoice|payment|estimate/i.test(t)) {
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

// Файл маршрутов есть, но не читается — это не «нет своих маршрутов», а поломка:
// раньше битый data/routes.json молча заменялся встроенной таблицей, и задачи
// ехали не туда без единой строчки в отчёте (аудит 13.12.2026, #134).
// Теперь решение с такой поломкой — «маршрута нет», и это видно в причине.
let LOAD_ERROR = '';

function loadRoutes() {
  if (!fs.existsSync(FILE)) {
    LOAD_ERROR = '';
    return BUILTIN.map((r) => ({ ...r, address: r.address || '', tag: r.tag || '', version: VERSION, fromFile: false }));
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    LOAD_ERROR = 'файл маршрутов не читается: ' + String(e.message).slice(0, 60);
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.routes) ? parsed.routes : null);
  if (list === null) {
    LOAD_ERROR = 'файл маршрутов испорчен: ожидался массив или {"routes": [...]}';
    return [];
  }
  LOAD_ERROR = '';
  const own = list.map((r, i) => ({
    id: r.id || ('r' + (i + 1)),
    pattern: String(r.pattern || ''),
    stream: String(r.stream || 'tcp').toLowerCase(),
    skill: String(r.skill || ''),
    address: String(r.address || ''),
    tag: String(r.tag || ''),
    checks: Array.isArray(r.checks) ? r.checks : [],
    snapshot: Boolean(r.snapshot), // критичный маршрут требует подписанный снимок
    doc_type: String(r.doc_type || ''),
    version: Number(r.version || VERSION),
    fromFile: true,
  })).filter((r) => r.pattern);
  // файл дополняет встроенные: если в файле нет подходящего, работает встроенный
  return own.concat(BUILTIN.map((r) => ({ ...r, address: r.address || '', tag: r.tag || '', version: VERSION, fromFile: false })));
}

// длиннее шаблон — точнее ответ; при равенстве id решает, чтобы не зависеть от порядка
function decide(text) {
  const t = String(text || '').toLowerCase();
  const cls = classifyFull(t);
  const all = loadRoutes();
  if (LOAD_ERROR) {
    const d = build(t, cls, null, false);
    d.why = [LOAD_ERROR].concat(d.why || []);
    d.broken = true;
    return d;
  }
  const own = all.filter((r) => r.fromFile);
  for (const pool of [own, all.filter((r) => !r.fromFile)]) {
    const found = pick(t, pool);
    if (found) return build(t, cls, found, own.length > 0);
  }
  return build(t, cls, null, own.length > 0);
}

// самый длинный шаблон; при равенстве решает порядок в таблице — как в рабочей системе
// Длина самого длинного захвата шаблона. Важно: обычный .exec() отдаёт ПЕРВЫЙ
// найденный вариант альтернативы («цены» из «цен…|поставщик»), из-за чего
// «проверь цены на кабель» уезжало в монтаж. Ищем все совпадения и берём лучшее.
function longestMatch(pattern, t) {
  let best = { text: '', len: 0 };
  let re;
  try { re = new RegExp(pattern, 'gi'); } catch (e) { return best; }
  let m;
  while ((m = re.exec(t)) !== null) {
    if (m[0].length > best.len) best = { text: m[0], len: m[0].length };
    if (m.index === re.lastIndex) re.lastIndex += 1; // пустое совпадение — не зацикливаемся
  }
  return best;
}

function pick(t, pool) {
  let best = null;
  let bestIdx = -1;
  pool.forEach((r, idx) => {
    // специфичность — сколько текста захватил шаблон: «пробная задача» точнее, чем «задач»
    const m = longestMatch(r.pattern, t);
    if (!m.len) return;
    const hit = { route: r, score: m.len };
    if (!best || hit.score > best.score || (hit.score === best.score && idx < bestIdx)) {
      best = hit;
      bestIdx = idx;
    }
  });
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
    doc_type: best ? (best.doc_type || '') : '',
    snapshot: Boolean(best && best.snapshot), // критичный маршрут: нужен подписанный снимок
    matched: Boolean(best),
    source: hasOwnFile ? 'data/routes.json' : 'builtin',
  };
  // опасное всегда TCP, даже если маршрут почему-то прописан как udp
  if (cls.cls === 'tcp' && decision.stream !== 'tcp') decision.stream = 'tcp';
  // черновик не на выпуск: сертификат ему не нужен
  if (cls.cls === 'udp' && /черновик|набросок|драфт|draft/i.test(t)) decision.stream = 'udp';
  return decision;
}

// ---------------------------------------------------------------- проверка маршрутов
//
// Специфичность считается по длине совпавшего текста. Шаблон вида «.*» совпадает
// со всем, значит забирает всё сообщение и выигрывает у любого точного маршрута.
// Такой маршрут виден только по последствиям: задача ушла не туда, а причина
// не в тексте, а в шаблоне. Поэтому маршруты проверяются заранее.

// Пробы: короткие типичные тексты задач. Нужны, чтобы увидеть перекрытие,
// когда два маршрута одинаково точно претендуют на один и тот же текст.
const PROBES = [
  'сделай смету по акту',
  'проверь почту',
  'объясни, как устроен шлюз',
  'напечатай деталь на 3D',
  'посчитай цену материала',
  'заведи счётчик в пульсаре',
  'проверь сеть и vpn',
  'как устроен домашний роутер',
  'какое правило про кодировку',
  'обход блокировки ютуб',
  'поставь задачу на срок',
];

function compile(route) {
  try { return new RegExp(String((route && route.pattern) || ''), 'i'); } catch (e) { return null; }
}

// сколько символов в тексте захватил шаблон; -1 — не совпал
function span(re, text) {
  const m = re.exec(text);
  return m ? m[0].length : -1;
}

// problems — так работать нельзя (выход 1), warnings — повод посмотреть глазами
function validate(list) {
  const problems = [];
  const warnings = [];
  const rows = Array.isArray(list) ? list : loadRoutes();
  const ids = new Map();
  const patterns = new Map();
  const compiled = [];

  for (const r of rows) {
    const id = String(r.id || '(без id)');
    const pattern = String(r.pattern || '');
    if (!pattern) {
      problems.push({ code: 'empty-pattern', id, message: 'пустой шаблон: маршрут никогда не сработает' });
      continue;
    }
    const re = compile(r);
    if (!re) {
      problems.push({ code: 'bad-regex', id, message: 'не регулярное выражение: ' + pattern });
      continue;
    }
    if (ids.has(id)) problems.push({ code: 'dup-id', id, message: 'id уже занят другим маршрутом' });
    ids.set(id, id);
    if (patterns.has(pattern)) problems.push({ code: 'dup-pattern', id, message: 'такой шаблон уже есть у ' + patterns.get(pattern) });
    patterns.set(pattern, id);
    if (!String(r.skill || '')) warnings.push({ code: 'no-skill', id, message: 'нет навыка: маршрут сработает, а вести задачу нечем' });
    if (!Array.isArray(r.checks) || !r.checks.length) warnings.push({ code: 'no-checks', id, message: 'нет обязательных проверок: результат нечем подтвердить' });
    if (re.test('')) problems.push({ code: 'matches-empty', id, message: 'шаблон совпадает с пустой строкой: подойдёт к любому тексту и по длине совпадения перебьёт точные' });
    if (PROBES.every((p) => re.test(p))) problems.push({ code: 'matches-all', id, message: 'шаблон подходит ко всем пробам: он не различает задачи, а забирает их все' });
    if (pattern.startsWith('.*') || pattern.endsWith('.*')) {
      warnings.push({ code: 'greedy-edge', id, message: 'шаблон начинается или кончается на .*: он захватывает весь текст и выигрывает у точных' });
    }
    compiled.push({ id, re });
  }

  // одинаково точные претенденты на один текст: выбор решит порядок в таблице
  for (const probe of PROBES) {
    const hits = compiled.map((c) => ({ id: c.id, score: span(c.re, probe) })).filter((h) => h.score >= 0);
    if (!hits.length) continue;
    const top = Math.max(...hits.map((h) => h.score));
    const winners = hits.filter((h) => h.score === top);
    if (winners.length > 1) {
      warnings.push({ code: 'tie', id: winners.map((w) => w.id).join(' / '), message: 'на «' + probe + '» одинаковая специфичность (' + top + ' симв) — решит порядок в таблице' });
    }
  }

  // маршрут, который на всех пробах проигрывает одному и тому же другому.
  // Одной пробы мало: совпадение на одном примере — это ещё не смерть маршрута.
  for (const a of compiled) {
    const mine = PROBES.filter((p) => span(a.re, p) >= 0);
    if (mine.length < 2) continue;
    const killer = compiled.find((b) => b.id !== a.id && mine.every((p) => span(b.re, p) > span(a.re, p)));
    if (killer) warnings.push({ code: 'dominated', id: a.id, message: 'на всех пробах его перебивает ' + killer.id + ': для этих текстов маршрут мёртв' });
  }

  return { problems, warnings, checked: compiled.length };
}

// объяснение выбора: кто претендовал, кто победил и почему
function explain(text) {
  const task = String(text || '');
  const t = task.toLowerCase();
  const rows = [];
  for (const r of loadRoutes()) {
    const m = longestMatch(r.pattern, t);
    if (!m.len) continue;
    rows.push({
      id: String(r.id || ''),
      pattern: String(r.pattern || ''),
      skill: String(r.skill || ''),
      matched: m.text,
      score: m.len,
      source: r.fromFile ? 'data/routes.json' : 'builtin',
    });
  }
  const byScore = (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const own = rows.filter((r) => r.source === 'data/routes.json').sort(byScore);
  const builtin = rows.filter((r) => r.source === 'builtin').sort(byScore);
  const winner = own[0] || builtin[0] || null;

  let reason = 'ни один шаблон не подошёл: поток берётся из классификатора';
  if (winner) {
    const same = (winner.source === 'data/routes.json' ? own : builtin).filter((r) => r.id !== winner.id && r.score === winner.score);
    if (same.length) reason = 'равная специфичность (' + winner.score + ' симв) — решает id маршрута';
    else reason = 'самое длинное совпадение: «' + winner.matched + '» (' + winner.score + ' симв)';
    if (own.length && builtin.length && builtin[0].score > own[0].score) {
      reason += '; встроенный ' + builtin[0].id + ' захватил больше, но свой маршрут приоритетнее';
    }
  }

  return { task, chosen: winner ? winner.id : '', reason, candidates: rows.sort(byScore) };
}

function printValidate(v) {
  console.log('проверено маршрутов: ' + v.checked);
  if (!v.problems.length && !v.warnings.length) console.log('  чисто: широких шаблонов и перекрытий нет');
  for (const p of v.problems) console.log('  ✗ [' + p.code + '] ' + p.id + ' — ' + p.message);
  for (const w of v.warnings) console.log('  · [' + w.code + '] ' + w.id + ' — ' + w.message);
  if (v.problems.length) console.log('\nнельзя работать: проблем ' + v.problems.length + ', предупреждений ' + v.warnings.length);
  else if (v.warnings.length) console.log('\nработать можно: предупреждений ' + v.warnings.length + ' — это повод посмотреть глазами');
}

function printExplain(e) {
  console.log('задача: ' + e.task);
  console.log('выбран: ' + (e.chosen || '— (ни один шаблон не подошёл)'));
  if (e.chosen) console.log('почему: ' + e.reason);
  if (e.candidates.length > 1) {
    console.log('претендовали:');
    for (const c of e.candidates) console.log('  ' + (c.id === e.chosen ? '→ ' : '  ') + c.id + ' · «' + c.matched + '» ' + c.score + ' симв · ' + c.source);
  }
}

function printHuman(d) {
  console.log('задача:  ' + (d.task || ''));
  console.log('поток:   ' + d.stream.toUpperCase() + '  (' + d.why + ')');
  console.log('маршрут: ' + (d.matched ? d.id + ' v' + d.version : 'не найден'));
  console.log('навык:   ' + (d.skill || '—') + (d.address ? '  (' + d.address + ')' : ''));
  console.log('проверки: ' + (d.checks.join(', ') || '—'));
}

module.exports = { decide, classify, loadRoutes, validate, explain, PROBES, printValidate, printExplain, VERSION };

// пробел маршрута: задача пришла, маршрута нет. Решение об отказе не меняется —
// журнал только не даёт теме потеряться. ICMP — служебная реплика, не задача.
function noteGap(d, task, quiet) {
  if (!d || d.matched || d.cls === 'icmp') return;
  const g = route_gaps.record(task, 'router.js');
  if (g && !quiet) console.log('пробел маршрута: ' + g.id + (g.reopened ? ' · открыт заново' : '') + ' · открытых: ' + g.open);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const rest = args.filter((a) => a !== '--json');
  if (rest[0] === 'check') {
    const v = validate(loadRoutes());
    const strict = rest.includes('--strict');
    if (json) console.log(JSON.stringify({ ...v, strict }, null, 1));
    else printValidate(v);
    if (strict && v.warnings.length) {
      console.log('строгий режим: предупреждения считаются ошибкой');
      process.exit(1);
    }
    process.exit(v.problems.length ? 1 : 0);
  }
  if (rest[0] === 'explain') {
    const task = rest.slice(1).join(' ').trim();
    if (!task) { console.log('нужно: router.js explain "<текст задачи>"'); process.exit(2); }
    const e = explain(task);
    if (json) console.log(JSON.stringify(e, null, 1));
    else printExplain(e);
    process.exit(0);
  }
  if (args.includes('--json')) {
    const task = args.filter((a) => a !== '--json').join(' ').trim();
    if (!task) { console.log(JSON.stringify({ error: 'нужен текст задачи' })); process.exit(2); }
    const d = decide(task);
    // stdout — только JSON: пробел записывается молча, иначе ответ не разобрать
    console.log(JSON.stringify({ task, ...d }, null, 1));
    noteGap(d, task, true);
    process.exit(0);
  }
  if (args[0] === 'list') {
    const rows = loadRoutes();
    console.log('маршрутов: ' + rows.length + ' · источник: ' + (fs.existsSync(FILE) ? 'data/routes.json' : 'встроенные'));
    const w1 = Math.max(8, ...rows.map((r) => String(r.pattern).length));
    const w3 = Math.max(6, ...rows.map((r) => String(r.skill).length));
    for (const r of rows) console.log('  ' + String(r.pattern).padEnd(w1 + 2) + String(r.stream).toUpperCase().padEnd(5) + String(r.skill).padEnd(w3 + 2) + (r.checks || []).join(','));
    process.exit(0);
  }
  const task = args.join(' ').trim();
  if (!task) { console.log('нужно: router.js "<текст задачи>" | --json | list | check | explain "<текст>"'); process.exit(2); }
  const d = decide(task);
  d.task = task;
  printHuman(d);
  noteGap(d, task);
  process.exit(0);
}
