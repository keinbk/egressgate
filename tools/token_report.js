// Отчёт по токенам: сколько стоит вся память и сколько реально уходит модели по теме.
//
//   node tools/token_report.js "сделай смету по акту"
//   node tools/token_report.js "проверь сеть и vpn" --out TOKEN_REPORT.md
//
// Метод (честно и проверяемо):
//   full      все правила + все знания + таблица маршрутов + имена навыков
//   selected  правила темы маршрута (после отмены и аренды) + знания темы +
//             строка маршрута и проверки
//   токены    оценка: 3 символа на токен (русский текст; для английского ближе 4,
//             поэтому цифра консервативная)
//
// Отчёт пишется в data/token-report.json; --out дополнительно рисует markdown.
const fs = require('fs');
const path = require('path');
const router = require('./router');
const context = require('./context');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const RULES = path.join(DATA, 'rules.json');
const KNOWLEDGE = path.join(DATA, 'knowledge.json');
const REPORTS = path.join(DATA, 'token-report.json');

function read(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}
function estimate(chars) { return Math.round(Number(chars || 0) / 3); }
function len(x) { return String(x == null ? '' : x).length; }

function knowledgeText(k) {
  return [k.title, k.source, (k.tags || []).join(','), k.version].filter(Boolean).join(' ');
}

function matchRulesByRoute(rules, route) {
  const tag = route && route.tag ? String(route.tag).toLowerCase() : '';
  const skill = route && route.skill ? String(route.skill).toLowerCase() : '';
  return rules.filter((r) => {
    const text = String(r.text || '');
    return (!tag && !skill)
      || (tag && String(r.tag || '').toLowerCase() === tag)
      || (skill && text.toLowerCase().includes(skill))
      || /глобальн|безопасн|safety/i.test(String(r.tag || ''));
  });
}

function report(text) {
  const d = router.decide(text);
  const route = d.matched
    ? { pattern: d.id, skill: d.skill, address: d.address || '', tag: d.tag || '', checks: d.checks || [] }
    : null;

  const rules = read(RULES, []);
  const knowledge = read(KNOWLEDGE, []);
  const routes = router.loadRoutes();

  const fullChars = rules.reduce((n, r) => n + len(r.text), 0)
    + knowledge.reduce((n, k) => n + len(knowledgeText(k)), 0)
    + routes.reduce((n, r) => n + len(r.pattern) + len(r.skill) + len((r.checks || []).join(',')), 0)
    + new Set(routes.map((r) => r.skill)).size * 12;

  const matched = route ? matchRulesByRoute(rules, route) : [];
  const collected = route ? context.collectRules({ tag: route.tag, skill: route.skill }) : { rules: [], dropped: [] };
  const selectedRules = collected.rules || [];
  const dropped = collected.dropped || [];
  const selectedKnowledge = route ? (context.collectKnowledge({ tag: route.tag }).knowledge || []) : [];

  const selectedChars = selectedRules.reduce((n, r) => n + len(r.text), 0)
    + selectedKnowledge.reduce((n, k) => n + len(knowledgeText(k)), 0)
    + (route ? len(route.pattern) + len(route.skill) + len(route.checks.join(',')) + 40 : 0);

  return {
    at: new Date().toISOString(),
    task: String(text).slice(0, 200),
    method: '3 chars per token (conservative for Russian; English ~4)',
    route,
    full: {
      chars: fullChars,
      tokens: estimate(fullChars),
      rules: rules.length,
      knowledge: knowledge.length,
      routes: routes.length,
    },
    selected: {
      chars: selectedChars,
      tokens: estimate(selectedChars),
      rules: selectedRules.length,
      knowledge: selectedKnowledge.length,
      candidates: matched.length,
      quarantine: dropped.length,
    },
    ratio: selectedChars > 0 ? Math.round((fullChars / selectedChars) * 10) / 10 : null,
    saving_percent: fullChars > 0 ? Math.round((1 - selectedChars / fullChars) * 1000) / 10 : null,
  };
}

function markdown(r) {
  const lines = [];
  lines.push('# Отчёт по токенам');
  lines.push('');
  lines.push('Задача: ' + r.task);
  lines.push('Маршрут: ' + (r.route ? r.route.skill + ' (' + r.route.pattern + ')' : 'не найден'));
  lines.push('');
  lines.push('| | символов | токенов (оценка) |');
  lines.push('|---|---:|---:|');
  lines.push('| вся память | ' + r.full.chars + ' | ' + r.full.tokens + ' |');
  lines.push('| контекст темы | ' + r.selected.chars + ' | ' + r.selected.tokens + ' |');
  lines.push('');
  lines.push('Экономия: ' + (r.ratio ? '×' + r.ratio : '—') + (r.saving_percent !== null ? ' (' + r.saving_percent + '%)' : ''));
  lines.push('');
  lines.push('Метод: ' + r.method + '.');
  lines.push('В память входит: правил ' + r.full.rules + ', знаний ' + r.full.knowledge + ', маршрутов ' + r.full.routes + '.');
  lines.push('В выбранном контексте: правил ' + r.selected.rules + ', знаний ' + r.selected.knowledge
    + ', кандидатов ' + r.selected.candidates + ', в карантине ' + r.selected.quarantine + '.');
  lines.push('');
  return lines.join('\n') + '\n';
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outFile = outIdx >= 0 ? args[outIdx + 1] : '';
  const text = args.filter((a, i) => outIdx < 0 || (i !== outIdx && i !== outIdx + 1)).join(' ').trim();
  if (!text) {
    console.log('нужно: node tools/token_report.js "текст задачи" [--out TOKEN_REPORT.md]');
    process.exit(2);
  }
  const r = report(text);
  fs.mkdirSync(path.dirname(REPORTS), { recursive: true });
  fs.writeFileSync(REPORTS, JSON.stringify(r, null, 1) + '\n', 'utf8');
  if (outFile) fs.writeFileSync(path.resolve(ROOT, outFile), markdown(r), 'utf8');

  console.log('задача:   ' + r.task);
  console.log('маршрут:  ' + (r.route ? r.route.skill + ' · ' + r.route.pattern : 'не найден — работаю по общим правилам'));
  console.log('вся память:     ' + String(r.full.chars).padStart(7) + ' симв · ' + String(r.full.tokens).padStart(6) + ' токенов (правил ' + r.full.rules + ', знаний ' + r.full.knowledge + ', маршрутов ' + r.full.routes + ')');
  console.log('контекст темы:  ' + String(r.selected.chars).padStart(7) + ' симв · ' + String(r.selected.tokens).padStart(6) + ' токенов (правил ' + r.selected.rules + ', знаний ' + r.selected.knowledge + ')');
  console.log('экономия: ' + (r.ratio ? '×' + r.ratio : '—') + (r.saving_percent !== null ? ' · ' + r.saving_percent + '%' : '') + ' · метод: ' + r.method);
  console.log('отчёт: ' + REPORTS + (outFile ? ' · ' + outFile : ''));
  process.exit(0);
}

module.exports = { report, markdown, estimate };
