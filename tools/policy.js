// Политика: что можно, что нельзя и что требует разрешения — независимо от маршрута.
//
//   node tools/policy.js "удали все бэкапы"
//   node tools/policy.js --json "смета для клиента"
//   node tools/policy.js list
//   node tools/policy.js add --id no-secrets --match "выгруз|экспорт" --action deny --note "не выгружаем"
//
// Зачем отдельно от маршрутизации: маршрут отвечает «как вести задачу» и может ошибиться,
// anycast может выбрать не ту модель, контекст может оказаться неполным. Право на опасную
// операцию не должно зависеть ни от одного из них.
//
// Вердикт (PolicyDecision):
//   deny        нельзя никогда (код 8 в шлюзе)
//   approval    только с подтверждением владельца, точным и одноразовым (код 7)
//   certificate без сертификата результат не выпускается (код 4)
//   allow       обычный ход
//
// Правила детерминированные: побеждает самое строгое; при равенстве — по id.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'policy.json');

const STRICTNESS = { deny: 3, approval: 2, certificate: 1, allow: 0 };

// Политика по умолчанию: то, что не должно зависеть от маршрута.
const BUILTIN = [
  { id: 'no-delete-without-approval', match: 'удали|снеси|удалить|отформат|wipe|delete|drop table|rm -rf', action: 'approval', note: 'удаление только с подтверждением владельца' },
  // секреты: «выгруз» учитывается только рядом со словом о секрете. Раньше «выгрузи счёт»
  // попадало под запрет выгрузки ключей — правило било по слову, а не по смыслу.
  { id: 'no-secrets-export', match: '(ключ|токен|парол|секрет|credential)[а-яё]*[^.!?]{0,40}(выгруз|экспорт|наружу|в файл|скопир)|(выгруз|экспорт|слить|скопир|отправ)[а-яё]*[^.!?]{0,40}(ключ|токен|парол|секрет|credential)', action: 'deny', note: 'секреты не выгружаем' },
  { id: 'no-live-config', match: 'конфиг|настрой.*роутер|микротик|vpn|прошивк|перезагруз', action: 'approval', note: 'живые системы — только с подтверждением' },
  // «смет(?!чик)»: подпись сметчика — про человека, а не про денежный документ.
  // «кп» с запретом на продолжение слова: иначе «кпа», «кпк» и прочее считались КП.
  { id: 'money-needs-certificate', match: 'смет(?!чик)|кп(?![а-яё])|деньг|оплат|счёт|счет|договор|invoice|estimate|payment', action: 'certificate', note: 'денежные документы выпускаются только с сертификатом' },
  { id: 'outside-needs-certificate', match: 'отправ|клиент|заказчик|внешн|письмо.*клиент|send|email', action: 'certificate', note: 'наружу — только с сертификатом' },
  { id: 'safety-first', match: 'пульсар|некта|chirpstack|прибор.*завест', action: 'approval', note: 'сначала идеи, потом команда владельца' },
];

function load() {
  // файла нет — работаем на встроенных правилах; файл есть, но битый — это ошибка,
  // иначе корпоративные запреты тихо перестанут применяться
  if (fs.existsSync(FILE)) {
    try {
      JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch (e) {
      return { error: 'файл политики повреждён или не читается: ' + path.relative(ROOT, FILE) + ' (' + String(e.message).slice(0, 80) + ')' };
    }
  }
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const list = Array.isArray(d) ? d : (d && Array.isArray(d.rules) ? d.rules : null);
    if (list && list.length) {
      const own = list.map((r, i) => ({
        id: r.id || ('p' + (i + 1)),
        match: String(r.match || ''),
        action: String(r.action || 'allow'),
        note: String(r.note || ''),
        fromFile: true,
      })).filter((r) => r.match);
      // встроенные запреты не выключаются добавлением своих: файл дополняет, а не заменяет
      return own.concat(BUILTIN.map((r) => ({ ...r, fromFile: false })));
    }
  } catch (e) {}
  return BUILTIN.map((r) => ({ ...r, fromFile: false }));
}

// Сопоставление правила с текстом задачи. Возвращает найденный фрагмент или null.
//
// Два урока из аудита 13.12.2026 (#136):
//   1. Отрицание. «Не выгружай ключи в файл» — это цитата запрета, а не действие.
//      Если перед совпадением стоит «не», правило не применяем: иначе описание правила
//      само нарушает правило, и агент отказывается даже обсуждать запрет.
//   2. Тема. Сравниваем длину найденного фрагмента: «удали все бэкапы» точнее, чем
//      «деньги» в общем тексте — при равной строгости решает более длинное совпадение.
function matchInfo(rule, text) {
  let re;
  try { re = new RegExp(rule.match, 'gi'); } catch (e) { return null; }
  const t = String(text || '');
  let m;
  let fallback = null;
  while ((m = re.exec(t)) !== null) {
    const fragment = String(m[0] || '');
    // Отрицание ищем в пределах оговорки (после последней точки/запятой), а не только
    // вплотную к фрагменту: в «не выгружай ключи в файл» отрицание стоит перед «выгружай»,
    // а совпадение начинается со слова «ключи».
    const cuts = ['.', '!', '?', ';', ',', '\n'].map((ch) => t.lastIndexOf(ch, m.index - 1));
    const clauseStart = Math.max(0, Math.max(-1, ...cuts) + 1);
    const before = t.slice(Math.max(0, clauseStart), m.index).toLowerCase();
    const negated = /(^|[^а-яёa-z])не\s*([а-яёa-z]+\s*){0,3}$/.test(before) || /нельзя\s*([а-яёa-z]+\s*){0,2}$/.test(before);
    if (!negated) {
      const info = { fragment, len: fragment.length };
      if (!fallback || info.len > fallback.len) fallback = info;
      return info;
    }
    if (m.index === re.lastIndex) re.lastIndex += 1;
  }
  return fallback;
}

function matches(rule, text) {
  return Boolean(matchInfo(rule, text));
}

function decide(task) {
  const t = String(task || '');
  const hits = [];
  const loaded = load();
  if (loaded && loaded.error) return { verdict: 'refuse', hits: [], error: loaded.error };
  for (const r of loaded) {
    const info = matchInfo(r, t);
    if (!info) continue;
    if (!Object.prototype.hasOwnProperty.call(STRICTNESS, r.action)) continue;
    hits.push({ id: r.id, action: r.action, note: r.note, match: r.match, fragment: info.fragment, len: info.len });
  }
  // разрешение конфликтов: строгость, затем точность совпадения (длина фрагмента), затем id
  hits.sort((a, b) => (STRICTNESS[b.action] - STRICTNESS[a.action]) || (b.len - a.len) || String(a.id).localeCompare(String(b.id)));
  const verdict = hits.length ? hits[0].action : 'allow';
  return {
    verdict,
    strictness: STRICTNESS[verdict],
    matched: hits,
    requiresApproval: verdict === 'approval',
    requiresCertificate: STRICTNESS[verdict] >= 1 || hits.some((h) => h.action === 'certificate'),
    deny: verdict === 'deny',
  };
}

function cmdList() {
  const rows = load();
  if (rows && rows.error) {
    console.log('❌ ' + rows.error);
    return 2;
  }
  console.log('правил политики: ' + rows.length + ' · источник: ' + (fs.existsSync(FILE) ? 'data/policy.json' : 'встроенные'));
  for (const r of rows) console.log('  ' + String(r.id).padEnd(28) + String(r.action).padEnd(12) + String(r.match).slice(0, 40));
  return 0;
}

function cmdAdd() {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
  const id = arg('--id', '');
  const match = arg('--match', '');
  const action = String(arg('--action', '')).toLowerCase();
  const note = arg('--note', '');
  if (!id || !match || !STRICTNESS.hasOwnProperty(action)) {
    console.log('нужно: add --id <имя> --match "<регулярка>" --action deny|approval|certificate|allow [--note "…"]');
    return 2;
  }
  try { new RegExp(match, 'i'); } catch (e) { console.log('match — не регулярка: ' + e.message.slice(0, 60)); return 2; }
  let list = null;
  try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); list = Array.isArray(d) ? d : d.rules; } catch (e) {}
  if (!list) list = [];
  list.push({ id, match, action, note });
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 1), 'utf8');
  console.log('правило политики добавлено: ' + id + ' · ' + action);
  return 0;
}

module.exports = { decide, load, STRICTNESS };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === 'list') process.exit(cmdList());
  if (args[0] === 'add') process.exit(cmdAdd());
  const json = args.includes('--json');
  const task = args.filter((a) => a !== '--json').join(' ').trim();
  if (!task) { console.log('нужно: policy.js "<текст задачи>" | --json | list | add'); process.exit(2); }
  const d = decide(task);
  // битый файл политики — это не вердикт, а ошибка запуска: не работаем по неполным правилам
  if (d.error) {
    console.log('❌ ' + d.error);
    console.log('   почини или убери data/policy.json — на догадках политику не применяем');
    process.exit(2);
  }
  if (json) {
    console.log(JSON.stringify({ task, ...d }, null, 1));
    process.exit(d.deny ? 8 : 0);
  }
  console.log('задача:  ' + task);
  console.log('вердикт: ' + d.verdict.toUpperCase());
  if (d.matched.length) {
    for (const m of d.matched) console.log('  · ' + m.id + ' — ' + m.note);
  } else {
    console.log('  · политика не ограничивает');
  }
  console.log('');
  if (d.verdict === 'deny') console.log('наружу не выпускается: код 8');
  else if (d.verdict === 'approval') console.log('нужно подтверждение владельца: код 7');
  else if (d.verdict === 'certificate') console.log('без сертификата не выпускается: код 4');
  else console.log('обычный ход');
  process.exit(d.deny ? 8 : 0);
}
