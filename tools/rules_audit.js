// Аудит правил: сколько их, какие темы, что отменено, что дублируется.
//
//   node tools/rules_audit.js
//   node tools/rules_audit.js --json
//
// Проверяет реестр data/rules.json и аренды data/rule_leases.json:
//   • сколько действующих и отменённых;
//   • раскладка по темам (тег правила);
//   • слишком короткие тексты (правило без смысла);
//   • дубликаты по смыслу (одинаковый текст);
//   • правила, у которых аренды нет;
//   • правила с битыми ссылками на файлы.
//
// Ничего не меняет: только показывает. Решение принимает человек.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const RULES = path.join(DATA, 'rules.json');
const LEASES = path.join(DATA, 'rule_leases.json');

function load(file, def) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d == null ? def : d;
  } catch (e) {
    return def;
  }
}

function isCancelled(rule) {
  const t = String(rule.text || '').replace(/^\*+/, '').trim().toUpperCase();
  return t.startsWith('ОТМЕНЕНО') || t.startsWith('CANCELLED');
}

function missingFiles(rule) {
  const out = [];
  const text = String(rule.text || '');
  const re = /([\w\-./\\а-яёА-ЯЁ]+\.(?:jsonl|json|xlsx|docx|md|py|js|txt))/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].replace(/\\/g, '/');
    if (!raw.includes('/')) continue;
    if (raw.startsWith('~') || raw.includes('.dsh')) continue;
    const name = raw.split('/').pop();
    const dirs = ['tools', 'docs', 'data', 'integrations', 'tests', '.'];
    if (!dirs.some((d) => fs.existsSync(path.join(ROOT, d, name)))) out.push(name);
  }
  return out;
}

function main() {
  const asJson = process.argv.includes('--json');
  const rules = load(RULES, []);
  const leases = load(LEASES, {});

  if (!rules.length) {
    console.log('правил нет — добавь: node tools/rule_leases.js add "<текст>" --mask 16 --tag тема');
    return 2;
  }

  const cancelled = rules.filter(isCancelled);
  const active = rules.filter((r) => !isCancelled(r));
  const byTag = {};
  for (const r of active) {
    const t = r.tag || 'без темы';
    byTag[t] = (byTag[t] || 0) + 1;
  }

  const short = active.filter((r) => String(r.text || '').trim().length < 15);
  const seen = new Map();
  const dups = [];
  for (const r of active) {
    const key = String(r.text || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) dups.push([seen.get(key), r.id]);
    else seen.set(key, r.id);
  }
  const noLease = active.filter((r) => !leases[r.id]);
  const broken = active.map((r) => ({ id: r.id, files: missingFiles(r) })).filter((x) => x.files.length);

  if (asJson) {
    console.log(JSON.stringify({
      total: rules.length, active: active.length, cancelled: cancelled.length,
      byTag, short: short.map((r) => r.id), duplicates: dups,
      noLease: noLease.map((r) => r.id), broken,
    }, null, 1));
    return broken.length ? 1 : 0;
  }

  console.log('правил: ' + rules.length + ' · действующих: ' + active.length + ' · отменённых: ' + cancelled.length);
  console.log('по темам: ' + Object.entries(byTag).sort((a, b) => b[1] - a[1]).map(([t, n]) => t + ' — ' + n).join(', '));

  if (short.length) {
    console.log('');
    console.log('слишком короткие (' + short.length + '), правило без смысла:');
    for (const r of short.slice(0, 5)) console.log('  ' + r.id + '  ' + String(r.text).slice(0, 40));
  }
  if (dups.length) {
    console.log('');
    console.log('дубликаты по тексту (' + dups.length + '):');
    for (const [a, b] of dups.slice(0, 5)) console.log('  ' + a + ' = ' + b);
  }
  if (noLease.length) {
    console.log('');
    console.log('без аренды (' + noLease.length + '): ' + noLease.slice(0, 8).map((r) => r.id).join(', '));
    console.log('  → node tools/rule_leases.js init');
  }
  if (broken.length) {
    console.log('');
    console.log('битые ссылки на файлы (' + broken.length + '):');
    for (const b of broken.slice(0, 8)) console.log('  ' + b.id + ' → ' + b.files.join(', '));
    console.log('  → правило ссылается на то, чего нет: поправь текст или убери правило');
  }
  if (!short.length && !dups.length && !noLease.length && !broken.length) {
    console.log('');
    console.log('замечаний нет');
  }
  return broken.length ? 1 : 0;
}

process.exit(main());
