// Аудит памяти без изменения данных и поведения.
//
//   node tools/memory_audit.js
//   node tools/memory_audit.js --json
//
// Смотрит то же, что видит маршрут памяти: действующие правила и знания,
// причины, по которым запись не попадает в контекст, и конфликты.
// Запуск ничего не пишет; код 1 — есть неразрешённый конфликт (BLOCKING).
const fs = require('fs');
const path = require('path');
const context = require('./context');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const RULES = path.join(DATA, 'rules.json');
const KNOWLEDGE = path.join(DATA, 'knowledge.json');
const json = process.argv.includes('--json');

function load(file, def) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d == null ? def : d;
  } catch (e) {
    return def;
  }
}

function duplicateIds(items) {
  const seen = new Set(), dup = new Set();
  for (const x of items || []) {
    const id = String(x && x.id || '');
    if (!id) continue;
    if (seen.has(id)) dup.add(id);
    else seen.add(id);
  }
  return [...dup];
}

function audit() {
  const rawRules = load(RULES, []);
  const rawKnowledge = load(KNOWLEDGE, []);
  const { rules: activeRules, dropped: droppedRules } = context.collectRules({});
  const { knowledge: activeKnowledge, dropped: droppedKnowledge } = context.collectKnowledge({});
  const conflicts = [
    ...context.resolveConflicts(activeRules),
    ...context.resolveKnowledgeConflicts(activeKnowledge),
  ];
  const blocking = conflicts.some((c) => c.blocking);
  return {
    type: 'memory-audit',
    at: new Date().toISOString(),
    rules: {
      total: rawRules.length,
      active: activeRules.length,
      duplicateIds: duplicateIds(rawRules),
      dropped: droppedRules,
    },
    knowledge: {
      total: rawKnowledge.length,
      active: activeKnowledge.length,
      duplicateIds: duplicateIds(rawKnowledge),
      dropped: droppedKnowledge,
    },
    conflicts,
    blocking,
  };
}

const report = audit();
if (json) {
  console.log(JSON.stringify(report, null, 1));
} else {
  console.log('Аудит памяти — ' + report.at);
  console.log('правила:   всего ' + report.rules.total + ' · действующих ' + report.rules.active
    + (report.rules.duplicateIds.length ? ' · дублей id ' + report.rules.duplicateIds.join(', ') : ''));
  console.log('знания:    всего ' + report.knowledge.total + ' · проверенных ' + report.knowledge.active
    + (report.knowledge.duplicateIds.length ? ' · дублей id ' + report.knowledge.duplicateIds.join(', ') : ''));
  console.log('конфликты: ' + (report.conflicts.length
    ? report.conflicts.map((c) => c.winner ? c.winner + '>' + c.loser : (c.ids || []).join(' ↔ ') + ' (нужен владелец)').join(', ')
    : 'нет'));
  if (report.blocking) console.log('BLOCKING: есть конфликт одного уровня — выпуск с контекстом, где он попал, будет запрещён');
  for (const [label, list] of [
    ['не включено в правила', report.rules.dropped],
    ['не включено в знания', report.knowledge.dropped],
  ]) {
    if (!list.length) continue;
    console.log('');
    console.log(label + ':');
    for (const d of list) console.log('  ' + d.id + ' — ' + d.why);
  }
}
process.exit(report.blocking ? 1 : 0);
