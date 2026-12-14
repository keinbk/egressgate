// Профили агентов: правила, коэффициенты, знания, поставщики, интеграции и права под роль.
//
//   node tools/role_pack.js list
//   node tools/role_pack.js show estimator
//   node tools/role_pack.js bundle estimator [--json]   что получит агент сотрудника
//   node tools/role_pack.js validate                    права, маски, коэффициенты, секреты
//
// Профили лежат в profiles/<роль>/profile.json; файлы правил/коэффициентов/поставщиков
// подключаются относительными путями. Хеш профиля считается по всему содержимому —
// он попадает в пакет и должен попадать в снимок контекста.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const roles = require('./roles');

const ROOT = path.join(__dirname, '..');
const DIR = process.env.ROLE_PACKS_DIR || path.join(ROOT, 'profiles');
const MASKS = [32, 24, 16, 8];
const OPS = new Set(['search', 'price', 'compare', 'request', 'order']);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}
function readList(base, rel) {
  const v = readJson(path.join(base, rel));
  return Array.isArray(v) ? v : [];
}
function all() {
  try {
    return fs.readdirSync(DIR).filter((name) => {
      const p = path.join(DIR, name, 'profile.json');
      return fs.existsSync(p) && name !== 'common';
    });
  } catch (e) { return []; }
}
function sha(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

// Собирает профиль: профиль + общая база. Хеш — от содержимого без прав/путей.
//
// Разница между «роли нет» и «профиль есть, но битый»: первое — законный случай
// (сотруднику достанется общий набор), второе — поломка, и её нельзя выдавать за
// «профиля нет»: иначе агент тихо останется без правил (аудит 13.12.2026, #134).
let lastError = '';

function pack(role) {
  lastError = '';
  const base = path.join(DIR, role);
  const profileFile = path.join(base, 'profile.json');
  let own = null;
  if (fs.existsSync(profileFile)) {
    try {
      own = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    } catch (e) {
      lastError = 'профиль роли «' + role + '» не читается: ' + String(e.message).slice(0, 60);
      return null;
    }
    if (!own || typeof own !== 'object' || Array.isArray(own)) {
      lastError = 'профиль роли «' + role + '» испорчен: ожидался объект';
      return null;
    }
  }
  if (!own) return null;
  const commonBase = path.join(DIR, 'common');
  const common = readJson(path.join(commonBase, 'profile.json')) || { rights: [], rules: [], knowledge: [] };

  const rules = [
    ...readList(commonBase, (common.rules || ['rules/common.json'])[0]),
    ...(own.rules || []).flatMap((rel) => readList(base, rel)),
  ];
  const coefficients = (own.coefficients || []).flatMap((rel) => readList(base, rel));
  const suppliers = (own.suppliers || []).flatMap((rel) => readList(base, rel));
  const integrations = (own.integrations || []).flatMap((rel) => readList(base, rel));
  const knowledge = [...(common.knowledge || []), ...(own.knowledge || [])];

  const effectiveRights = Array.from(new Set([...(common.rights || []), ...(own.rights || [])]));
  // права входят в хеш: смена полномочий обязана менять profile_hash, иначе
  // сертификат ссылается на «тот же профиль» с другими правами
  const content = { rights: effectiveRights, rules, coefficients, suppliers, integrations, knowledge, routes: own.routes || [], checks: own.checks || [] };
  return {
    role,
    version: Number(own.version || 1),
    profile_hash: sha(content),
    note: own.note || '',
    rights: effectiveRights,
    rules,
    coefficients,
    suppliers,
    integrations,
    knowledge,
    routes: own.routes || [],
    checks: own.checks || [],
  };
}

function validate() {
  const problems = [];
  const warnings = [];
  const known = roles.KNOWN || new Set();
  const names = all();
  const ids = new Map();
  // общие правила одни для всех: их id не считаются дублем между ролями
  for (const r of readList(path.join(DIR, 'common'), 'rules/common.json')) ids.set(r.id, 'common');
  for (const name of names) {
    const p = pack(name);
    if (!p) { problems.push(name + ': profile.json не читается'); continue; }
    // обязательные файлы профиля должны быть на месте: иначе пакет соберётся
    // «успешно», но без правил, коэффициентов или поставщиков
    let own = {};
    try { own = JSON.parse(fs.readFileSync(path.join(DIR, name, 'profile.json'), 'utf8')); } catch (e) { own = {}; }
    const required = [].concat(own.rules || [], own.coefficients || [], own.suppliers || [], own.integrations || []);
    for (const rel of required) {
      if (!fs.existsSync(path.join(DIR, name, rel))) problems.push(name + ': нет обязательного файла ' + rel);
    }
    for (const r of p.rights) if (known.size && !known.has(r)) problems.push(name + ': неизвестное право ' + r);
    for (const r of p.rules) {
      if (!MASKS.includes(Number(r.mask))) problems.push(name + ': ' + r.id + ' — маска ' + r.mask);
      if (!String(r.text || '').trim()) problems.push(name + ': ' + r.id + ' — пустой текст');
      if (ids.has(r.id) && ids.get(r.id) !== 'common') problems.push(' id ' + r.id + ' повторяется (' + ids.get(r.id) + ' и ' + name + ')');
      else if (!ids.has(r.id)) ids.set(r.id, name);
    }
    for (const c of p.coefficients) {
      if (!c.id) problems.push(name + ': коэффициент без id');
      if (typeof c.value !== 'number') problems.push(name + ': ' + c.id + ' — value не число');
      if (!Array.isArray(c.applies_to) || !c.applies_to.length) problems.push(name + ': ' + c.id + ' — нет applies_to');
      if (!c.conditions || typeof c.conditions !== 'object') problems.push(name + ': ' + c.id + ' — нет условий применения');
      if (!Number(c.version)) problems.push(name + ': ' + c.id + ' — нет версии');
      if (!c.source) problems.push(name + ': ' + c.id + ' — нет источника');
      if (typeof c.requires_confirmation !== 'boolean') problems.push(name + ': ' + c.id + ' — requires_confirmation не задан');
    }
    for (const s of p.suppliers) {
      for (const f of ['id', 'name', 'region', 'checked_at']) if (!s[f]) problems.push(name + ': поставщик без ' + f);
      if (s.contacts && /secret|token|password|api[_-]?key/i.test(JSON.stringify(s.contacts))) problems.push(name + ': ' + s.id + ' — контакты похожи на секрет');
    }
    for (const i of p.integrations) {
      if (!i.id) problems.push(name + ': интеграция без id');
      if (!Array.isArray(i.capabilities) || !i.capabilities.length) problems.push(name + ': ' + i.id + ' — нет capabilities');
      for (const op of (i.allowed_ops || [])) if (!OPS.has(op)) problems.push(name + ': ' + i.id + ' — операция ' + op + ' неизвестна');
      if (i.secret_ref && !/^(vault|env):/.test(String(i.secret_ref))) problems.push(name + ': ' + i.id + ' — secret_ref должен быть ссылкой vault:/env:, не значением');
      if (i.allowed_ops && i.allowed_ops.includes('order')) warnings.push(name + ': ' + i.id + ' — разрешено размещение заказа, нужно подтверждение владельца');
    }
    if (!p.routes.length) warnings.push(name + ': нет маршрутов');
    if (!p.checks.length) warnings.push(name + ': нет проверок');
  }

  const est = pack('estimator');
  const buy = pack('buyer');
  if (est && est.rights.some((r) => /suppliers:(read|write)/.test(r))) problems.push('estimator: право поставщиков у сметчика');
  if (buy && buy.rights.some((r) => /sign:estimates|estimates:write/.test(r))) problems.push('buyer: сметные права у закупщика');
  if (buy && buy.rules.some((r) => /себестоимость × 1,4/.test(r.text))) problems.push('buyer: в правила закупщика попала формула смет');

  return { packs: names.length, problems, warnings };
}

function markdown(p) {
  const lines = ['# Профиль: ' + p.role, '', 'версия ' + p.version + ' · хеш ' + p.profile_hash];
  if (p.note) lines.push('', p.note);
  lines.push('', '## Права', '', p.rights.join(', ') || '—');
  lines.push('', '## Правила');
  for (const r of p.rules) lines.push('', '- **' + r.id + '** [' + r.mask + ', ' + r.tag + '] ' + r.text);
  if (p.coefficients.length) {
    lines.push('', '## Коэффициенты');
    for (const c of p.coefficients) lines.push('', '- ' + c.id + ' = ' + c.value + ' · ' + c.applies_to.join(', ') + ' · версия ' + c.version + (c.requires_confirmation ? ' · нужно подтверждение' : ''));
  }
  if (p.suppliers.length) {
    lines.push('', '## Поставщики');
    for (const s of p.suppliers) lines.push('', '- ' + s.id + ' — ' + s.name + ' · ' + s.region + ' · проверен ' + s.checked_at);
  }
  if (p.integrations.length) {
    lines.push('', '## Интеграции');
    for (const i of p.integrations) lines.push('', '- ' + i.id + ' (' + i.type + ') · ' + i.capabilities.join(', ') + ' · операции: ' + i.allowed_ops.join(', '));
  }
  if (p.knowledge.length) {
    lines.push('', '## Знания');
    for (const k of p.knowledge) lines.push('', '- ' + k.id + ' — ' + k.title);
  }
  lines.push('', '## Маршруты', '', p.routes.join(', ') || '—');
  lines.push('', '## Проверки', '', p.checks.join(', ') || '—');
  return lines.join('\n') + '\n';
}

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'list') {
    const names = all();
    console.log('профилей: ' + names.length);
    for (const n of names) {
      const p = pack(n);
      console.log('  ' + n.padEnd(12) + ' v' + p.version + ' хеш ' + p.profile_hash + ' · прав ' + p.rights.length + ' · правил ' + p.rules.length + ' · коэф ' + p.coefficients.length + ' · поставщиков ' + p.suppliers.length);
    }
    process.exit(0);
  }
  if (cmd === 'show' || cmd === 'bundle') {
    const p = pack(rest[0]);
    if (!p) { console.log('нет профиля ' + rest[0]); process.exit(2); }
    if (cmd === 'bundle' && rest.includes('--json')) { console.log(JSON.stringify(p)); process.exit(0); }
    process.stdout.write(markdown(p));
    process.exit(0);
  }
  if (cmd === 'validate') {
    const v = validate();
    console.log('профилей: ' + v.packs + ' · проблем ' + v.problems.length + ' · предупреждений ' + v.warnings.length);
    for (const p of v.problems) console.log('  ✗ ' + p);
    for (const w of v.warnings) console.log('  · ' + w);
    process.exit(v.problems.length ? 1 : 0);
  }
  console.log('команды: list | show <роль> | bundle <роль> [--json] | validate');
  process.exit(2);
}

module.exports = { pack, all, validate, markdown, lastError: () => lastError };
