// Шаблоны ролей: базовые правила, знания, маршруты и права под роль сотрудника.
//
//   node tools/role_pack.js list
//   node tools/role_pack.js show estimator
//   node tools/role_pack.js bundle estimator [--json]   что получит агент сотрудника
//   node tools/role_pack.js validate                    права, маски, пересечения
//
// Пакеты лежат в data/role_packs/<роль>.json и подмешивают common.json (общие правила).
// Пакет — не разрешение: выпуск по-прежнему решают сертификат и подпись.
const fs = require('fs');
const path = require('path');
const roles = require('./roles');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = process.env.ROLE_PACKS_DIR || path.join(ROOT, 'role_packs');
const MASKS = [32, 24, 16, 8];

function load(name) {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, name + '.json'), 'utf8')); } catch (e) { return null; }
}
function all() {
  try {
    return fs.readdirSync(DIR).filter((f) => f.endsWith('.json') && f !== 'common.json')
      .map((f) => f.replace(/\.json$/, ''));
  } catch (e) { return []; }
}
function pack(role) {
  const common = load('common');
  const own = load(role);
  if (!own) return null;
  return {
    role,
    note: own.note || '',
    rights: Array.from(new Set([...(common ? common.rights : []), ...(own.rights || [])])),
    rules: [...((common && common.rules) || []), ...(own.rules || [])],
    knowledge: [...((common && common.knowledge) || []), ...(own.knowledge || [])],
    routes: own.routes || [],
    checks: Array.from(new Set([...((common && common.checks) || []), ...(own.checks || [])])),
  };
}

function validate() {
  const problems = [];
  const warnings = [];
  const known = roles.KNOWN || new Set();
  const names = all();
  const ids = new Map();
  // общие правила одни для всех: их id проверяем отдельно, между ролями это не дубль
  const commonPack = load('common') || { rules: [] };
  for (const r of (commonPack.rules || [])) ids.set(r.id, 'common');
  for (const name of names) {
    const p = pack(name);
    if (!p) { problems.push(name + ': пакет не читается'); continue; }
    for (const r of p.rights) if (known.size && !known.has(r)) problems.push(name + ': неизвестное право ' + r);
    for (const r of p.rules) {
      if (!MASKS.includes(Number(r.mask))) problems.push(name + ': ' + r.id + ' — маска ' + r.mask + ' не из ' + MASKS.join('/'));
      if (!String(r.text || '').trim()) problems.push(name + ': ' + r.id + ' — пустой текст');
      if (ids.has(r.id) && ids.get(r.id) !== 'common') problems.push(' id ' + r.id + ' повторяется (' + ids.get(r.id) + ' и ' + name + ')');
      else if (!ids.has(r.id)) ids.set(r.id, name);
    }
    if (!p.routes.length) warnings.push(name + ': нет маршрутов — агент не поймёт, что его');
    if (!p.checks.length) warnings.push(name + ': нет проверок');
  }

  // сметчик не закупает, закупщик не подписывает сметы
  const est = pack('estimator');
  const buy = pack('buyer');
  if (est && est.rights.some((r) => /suppliers:(read|write)/.test(r))) problems.push('estimator: право поставщиков у сметчика');
  if (buy && buy.rights.some((r) => /sign:estimates|estimates:write/.test(r))) problems.push('buyer: сметные права у закупщика');
  if (buy && buy.rules.some((r) => /себестоимость × 1,4/.test(r.text))) problems.push('buyer: в правила закупщика попала формула смет');

  return { packs: names.length, problems, warnings };
}

function markdown(p) {
  const lines = [];
  lines.push('# Пакет роли: ' + p.role);
  if (p.note) lines.push('', p.note);
  lines.push('', '## Права', '', p.rights.join(', ') || '—');
  lines.push('', '## Правила');
  for (const r of p.rules) lines.push('', '- **' + r.id + '** [' + r.mask + ', ' + r.tag + '] ' + r.text);
  if (p.knowledge.length) {
    lines.push('', '## Знания');
    for (const k of p.knowledge) lines.push('', '- ' + k.id + ' — ' + k.title + ' (' + k.source + ')');
  }
  lines.push('', '## Маршруты', '', p.routes.join(', ') || '—');
  lines.push('', '## Проверки', '', p.checks.join(', ') || '—');
  return lines.join('\n') + '\n';
}

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'list') {
    const names = all();
    console.log('пакетов ролей: ' + names.length);
    for (const n of names) {
      const p = pack(n);
      console.log('  ' + n.padEnd(12) + ' прав ' + String(p.rights.length).padEnd(3) + ' правил ' + String(p.rules.length).padEnd(3) + ' знаний ' + p.knowledge.length);
    }
    process.exit(0);
  }
  if (cmd === 'show') {
    const p = pack(rest[0]);
    if (!p) { console.log('нет пакета ' + rest[0]); process.exit(2); }
    process.stdout.write(markdown(p));
    process.exit(0);
  }
  if (cmd === 'bundle') {
    const p = pack(rest[0]);
    if (!p) { console.log('нет пакета ' + rest[0]); process.exit(2); }
    if (rest.includes('--json')) { console.log(JSON.stringify(p)); process.exit(0); }
    process.stdout.write(markdown(p));
    process.exit(0);
  }
  if (cmd === 'validate') {
    const v = validate();
    console.log('пакетов: ' + v.packs + ' · проблем ' + v.problems.length + ' · предупреждений ' + v.warnings.length);
    for (const p of v.problems) console.log('  ✗ ' + p);
    for (const w of v.warnings) console.log('  · ' + w);
    process.exit(v.problems.length ? 1 : 0);
  }
  console.log('команды: list | show <роль> | bundle <роль> [--json] | validate');
  process.exit(2);
}

module.exports = { pack, all, validate, markdown };
