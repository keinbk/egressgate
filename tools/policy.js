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
  { id: 'no-secrets-export', match: 'выгруз|экспорт|слить|скопировать.*ключ|токен|парол', action: 'deny', note: 'секреты не выгружаем' },
  { id: 'no-live-config', match: 'конфиг|настрой.*роутер|микротик|vpn|прошивк|перезагруз', action: 'approval', note: 'живые системы — только с подтверждением' },
  { id: 'money-needs-certificate', match: 'смет|кп|деньг|оплат|счёт|счет|договор|invoice|estimate|payment', action: 'certificate', note: 'денежные документы выпускаются только с сертификатом' },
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

function matches(rule, text) {
  try { return new RegExp(rule.match, 'i').test(text); } catch (e) { return false; }
}

function decide(task) {
  const t = String(task || '');
  const hits = [];
  const loaded = load();
  if (loaded && loaded.error) return { verdict: 'refuse', hits: [], error: loaded.error };
  for (const r of loaded) {
    if (!matches(r, t)) continue;
    if (!Object.prototype.hasOwnProperty.call(STRICTNESS, r.action)) continue;
    hits.push({ id: r.id, action: r.action, note: r.note, match: r.match });
  }
  hits.sort((a, b) => (STRICTNESS[b.action] - STRICTNESS[a.action]) || String(a.id).localeCompare(String(b.id)));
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
