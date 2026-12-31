// Аренда правил: срок вместо «мы это помним».
//
//   node tools/rule_leases.js init                 завести аренды по реестру правил
//   node tools/rule_leases.js report               что истекает и что на разбор
//   node tools/rule_leases.js auto                 продлить живые; истёкшие/отозванные — в архив
//   node tools/rule_leases.js check <id>           почему правило не продлевается
//   node tools/rule_leases.js renew <id>
//   node tools/rule_leases.js add "<текст>" --mask 16 --tag estimates
//
// Логика:
//   /32        бессрочное — не истекает никогда
//   важное     длинная аренда: 720 / 336 / 168 ч по приоритету (P1 / P2 / P3)
//   простой 1000+ часов — короткая аренда 72 ч и строка «на разбор»: нужно ли правило
//   использование правило отмечает само: context.js при сборке снимка зовёт touchUsed
//
// Истечение НИЧЕГО не удаляет: правило попадает в отчёт, решение принимает человек.

const fs = require('fs');
const path = require('path');
const atomic = require('./lib/atomic');

const ROOT = path.join(__dirname, '..');
// каталог данных переопределяется EGRESSGATE_DATA: тесты не трогают рабочий data/
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const RULES = path.join(DATA, 'rules.json');
const LEASES = path.join(DATA, 'rule_leases.json');
// отчёт тоже уходит в каталог данных при переопределении: тесты не пачкают корень
const REPORT = process.env.EGRESSGATE_DATA ? path.join(String(process.env.EGRESSGATE_DATA), 'RULES_TTL.md') : path.join(ROOT, 'RULES_TTL.md');

const LEASE_MIN_H = 72;
const IDLE_REVIEW_H = 1000;

// Приоритет по меткам (labels.js): 1 — срочно, 2 — деньги/гарантия, 3 — обычное.
// Чем важнее правило, тем длиннее аренда: важное не должно просить продления
// каждые три дня. Простой 1000+ часов по-прежнему отправляет в разбор.
const TTL_BY_PRIORITY = { 1: 720, 2: 336, 3: 168 };
const labelsLib = require('./labels');

function priorityOf(rule) {
  try { return labelsLib.priority(labelsLib.extract(String(rule.text || '')).labels); } catch (e) { return 3; }
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function loadRules() {
  try {
    const d = JSON.parse(fs.readFileSync(RULES, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch (e) {
    return [];
  }
}

function saveRules(list) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(RULES, JSON.stringify(list, null, 1), 'utf8');
}

function loadLeases() {
  try {
    const d = JSON.parse(fs.readFileSync(LEASES, 'utf8'));
    return d && typeof d === 'object' ? d : {};
  } catch (e) {
    return {};
  }
}

function saveLeases(obj) {
  atomic.writeJsonAtomic(LEASES, obj);
}

// Отметка «правило реально использовалось»: context.js зовёт её, когда правило
// попало в снимок контекста. Без этого «простой» означал бы «никто не продлевал
// руками», а не «правило не понадобилось».
function touchUsed(ids) {
  const leases = loadLeases();
  const at = new Date().toISOString();
  let n = 0;
  for (const id of ids || []) {
    if (leases[id]) { leases[id].last_used = at; n += 1; }
  }
  if (n) saveLeases(leases);
  return n;
}

function hours(n, unit) {
  return n * (unit === 'd' ? 24 : 1) * 3600000;
}

function isCancelled(rule) {
  const text = String(rule.text || '').replace(/^\*+/, '').trim().toUpperCase();
  return text.startsWith('ОТМЕНЕНО') || text.startsWith('CANCELLED');
}

function idleHours(lease) {
  const last = new Date(lease.last_used || lease.issued || 0).getTime();
  return Math.max(0, (Date.now() - last) / 3600000);
}

function leaseHours(lease, rule) {
  if (lease.permanent) return 0;
  const prio = rule ? priorityOf(rule) : (lease.priority || 3);
  if (idleHours(lease) >= IDLE_REVIEW_H) return LEASE_MIN_H;
  return TTL_BY_PRIORITY[prio] || TTL_BY_PRIORITY[3];
}

function health(rule) {
  const problems = [];
  const text = String(rule.text || '');
  if (text.trim().length < 15) problems.push('текст правила слишком короткий');
  // проверяем только настоящие пути (со слэшем): голое имя файла — обычно пример
  const re = /([\w\-./\\а-яёА-ЯЁ]+\.(?:jsonl|json|xlsx|docx|md|py|js|txt))/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].replace(/\\/g, '/');
    if (!raw.includes('/')) continue;
    if (raw.startsWith('~') || raw.includes('.dsh')) continue;
    const name = raw.split('/').pop();
    const dirs = ['tools', 'docs', 'data', 'integrations', 'tests', '.'];
    const found = dirs.some((d) => fs.existsSync(path.join(ROOT, d, name)));
    if (!found) problems.push('файл не найден: ' + name);
  }
  return problems;
}

function fmtDate(ms) {
  const d = new Date(ms);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

// Приоритет нового правила (Р-207 в рабочей системе, схема А+Б):
//   владелец, «срочно/деньги/безопасность», маска 32 → P2; всё остальное → P3.
// Без этого новое правило жило бы с одинаковым сроком, а важное так и оставалось
// на коротком поводке до первого разбора.
function claimPriority(text, mask, source) {
  const t = String(text || '').toLowerCase();
  const owner = String(source || '').toLowerCase() === 'owner';
  const hard = /срочно|деньги|безопасн|нельзя|запрещ|никогда|не удаля/.test(t);
  if (owner || hard || Number(mask) === 32) return 2;
  return 3;
}

function cmdAdd() {
  const text = process.argv[3];
  const mask = Number(arg('--mask', 16));
  const tag = arg('--tag', '');
  const source = arg('--source', 'owner');
  if (!text) {
    console.log('нужно: rule_leases.js add "<текст>" --mask 32|24|16|8 [--tag тема] [--source owner|auto]');
    return 2;
  }
  const rules = loadRules();
  const id = 'R-' + String(rules.length + 1).padStart(3, '0');
  rules.push({ id, text, mask, tag, at: new Date().toISOString() });
  saveRules(rules);

  // сразу выдаём аренду: адрес уже есть в реестре правил, а срок зависит от приоритета
  const leases = loadLeases();
  const permanent = Number(mask) === 32;
  if (!permanent) {
    const prio = claimPriority(text, mask, source);
    leases[id] = {
      mask, tag, permanent: false, priority: prio, assigned_by: 'auto',
      issued: new Date().toISOString(), last_used: new Date().toISOString(),
      lease_hours: TTL_BY_PRIORITY[prio],
      expires: new Date(Date.now() + TTL_BY_PRIORITY[prio] * 3600000).toISOString(),
    };
    saveLeases(leases);
    console.log('правило добавлено: ' + id + ' — приоритет P' + prio + ', аренда ' + (TTL_BY_PRIORITY[prio] / 24) + ' дней');
  } else {
    leases[id] = { mask, tag, permanent: true, priority: claimPriority(text, mask, source), issued: new Date().toISOString(), expires: null };
    saveLeases(leases);
    console.log('правило добавлено: ' + id + ' — бессрочное (/32)');
  }
  return 0;
}

function cmdInit() {
  const rules = loadRules();
  if (!rules.length) {
    console.log('правил нет — добавь: rule_leases.js add "<текст>" --mask 16');
    return 2;
  }
  const leases = loadLeases();
  const now = Date.now();
  let added = 0;
  for (const r of rules) {
    if (leases[r.id]) continue;
    const permanent = Number(r.mask) === 32;
    const prio = priorityOf(r);
    const hours0 = TTL_BY_PRIORITY[prio] || TTL_BY_PRIORITY[3];
    leases[r.id] = {
      mask: r.mask, tag: r.tag || '', permanent,
      priority: prio,
      issued: new Date(now).toISOString(),
      last_used: new Date(now).toISOString(),
      lease_hours: permanent ? 0 : hours0,
      expires: permanent ? null : new Date(now + hours(hours0, 'h')).toISOString(),
    };
    added++;
  }
  saveLeases(leases);
  const perm = Object.values(leases).filter((l) => l.permanent).length;
  console.log('правил: ' + rules.length + ' · добавлено аренд: ' + added + ' · бессрочных (/32): ' + perm);
  return 0;
}

function cmdReport() {
  const rules = loadRules();
  const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
  const leases = loadLeases();
  if (!Object.keys(leases).length) {
    console.log('аренд нет — сначала init');
    return 2;
  }
  const rows = [];
  for (const [id, l] of Object.entries(leases)) {
    if (l.permanent) continue;
    if (!l.expires) continue;
    rows.push({ id, l, left: (new Date(l.expires).getTime() - Date.now()) / 3600000 });
  }
  rows.sort((a, b) => a.left - b.left);
  const expired = rows.filter((r) => r.left < 0);
  const soon = rows.filter((r) => r.left >= 0 && r.left <= 24);
  const perms = Object.values(leases).filter((l) => l.permanent).length;
  const review = Object.entries(leases).filter(([, l]) => !l.permanent && idleHours(l) >= IDLE_REVIEW_H);

  console.log('бессрочных (/32): ' + perms);
  console.log('истекло: ' + expired.length + ' · истекает за сутки: ' + soon.length + ' · на разбор (простой 1000+ ч): ' + review.length);

  const lines = ['# Сроки правил', '', 'Правила с маской /32 бессрочны и здесь не показываются.', '',
    'Аренда: живое правило — 72 часа, редкое — дольше (до 720 ч). Простой 1000+ часов — на разбор.', ''];
  if (review.length) {
    lines.push('## На разбор: нужно ли правило', '', '| правило | тема | простой |', '|---|---|---|');
    for (const [id, l] of review.slice(0, 40)) lines.push('| ' + id + ' | ' + (l.tag || '') + ' | ' + Math.round(idleHours(l)) + ' ч |');
    lines.push('');
  }
  if (expired.length) {
    lines.push('## Истекли — требуют пересмотра', '', '| правило | тема | срок |', '|---|---|---|');
    for (const r of expired) lines.push('| ' + r.id + ' | ' + (byId[r.id] ? byId[r.id].tag || '' : '') + ' | ' + fmtDate(new Date(r.l.expires).getTime()) + ' |');
    lines.push('');
  }
  if (soon.length) {
    lines.push('## Истекают за сутки', '', '| правило | тема | осталось |', '|---|---|---|');
    for (const r of soon) lines.push('| ' + r.id + ' | ' + (byId[r.id] ? byId[r.id].tag || '' : '') + ' | ' + Math.round(r.left) + ' ч |');
    lines.push('');
  }
  fs.writeFileSync(REPORT, lines.join('\n'), 'utf8');
  console.log('отчёт: RULES_TTL.md · истечение ничего не удаляет');
  return 0;
}

function cmdAuto() {
  const rules = loadRules();
  const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
  const leases = loadLeases();
  if (!Object.keys(leases).length) { console.log('аренд нет — сначала init'); return 2; }
  // Истёкшее и отозванное сначала уходит в архив: auto не продлевает мёртвую аренду.
  let archived = 0;
  try {
    archived = require('./rule_archive').archiveExpired().added;
  } catch (e) {
    console.log('архив недоступен: ' + e.message);
  }
  let renewed = 0;
  const problems = [];
  const review = [];
  const now = Date.now();
  for (const [id, lease] of Object.entries(leases)) {
    if (lease.permanent) continue;
    if (lease.expires && new Date(lease.expires).getTime() < now) continue;
    const rule = byId[id] || {};
    if (isCancelled(rule)) { lease.cancelled = true; continue; }
    const pr = health(rule);
    if (pr.length) { problems.push(id + ': ' + pr.join('; ')); continue; }
    const h = leaseHours(lease, rule);
    lease.priority = priorityOf(rule);
    lease.expires = new Date(Date.now() + hours(h, 'h')).toISOString();
    lease.lease_hours = h;
    renewed++;
    if (idleHours(lease) >= IDLE_REVIEW_H) review.push(id + ' (простой ' + Math.round(idleHours(lease)) + ' ч)');
  }
  saveLeases(leases);
  if (problems.length) {
    console.log('правил требуют пересмотра: ' + problems.length);
    for (const p of problems.slice(0, 10)) console.log('  ' + p);
  }
  if (review.length) {
    console.log('на разбор (простой 1000+ ч): ' + review.length);
    for (const r of review.slice(0, 10)) console.log('  ' + r);
  }
  if (archived) console.log('в архив снято правил: ' + archived);
  if (!problems.length && !review.length) console.log('продлено правил: ' + renewed);
  return 0;
}

function cmdCheck() {
  const id = process.argv[3] || '';
  const rule = loadRules().find((r) => r.id === id);
  const lease = loadLeases()[id];
  if (!lease) { console.log('нет аренды у ' + (id || '—')); return 2; }
  if (lease.permanent) { console.log(id + ' — бессрочное правило, продление не требуется'); return 0; }
  if (!rule) { console.log(id + ' — правило не найдено в реестре'); return 5; }
  if (isCancelled(rule)) { console.log(id + ' — отменено, не продлевается'); return 0; }
  const pr = health(rule);
  if (pr.length) {
    console.log(id + ' — не продлевается:');
    for (const p of pr) console.log('   · ' + p);
    return 5;
  }
  console.log(id + ' — проверки прошли, можно продлевать');
  return 0;
}

function cmdRenew() {
  const id = process.argv[3] || '';
  const leases = loadLeases();
  const lease = leases[id];
  if (!lease) { console.log('нет аренды у ' + (id || '—')); return 2; }
  if (lease.permanent) { console.log(id + ' — бессрочное, менять нечего'); return 0; }
  const rule = loadRules().find((r) => r.id === id) || {};
  const pr = health(rule);
  if (pr.length) {
    console.log('не продлеваю ' + id + ':');
    for (const p of pr) console.log('   · ' + p);
    return 5;
  }
  const h = leaseHours(lease, rule);
  lease.priority = priorityOf(rule);
  lease.expires = new Date(Date.now() + hours(h, 'h')).toISOString();
  lease.lease_hours = h;
  saveLeases(leases);
  console.log(id + ' продлено на ' + h + ' ч (до ' + fmtDate(new Date(lease.expires).getTime()) + ')');
  return 0;
}

const cmd = (process.argv[2] || 'report').toLowerCase();
const map = { add: cmdAdd, init: cmdInit, report: cmdReport, auto: cmdAuto, check: cmdCheck, renew: cmdRenew };
module.exports = { loadLeases, saveLeases, touchUsed, leaseHours, idleHours, health, priorityOf };
if (require.main === module) {
  if (!map[cmd]) {
    console.log('команды: add | init | report | auto | check <id> | renew <id>');
    process.exit(2);
  }
  process.exit(map[cmd]());
}
