// Сборка контекста задачи: правила, знания и навык под конкретный маршрут.
//
//   node tools/context.js assemble "сделай смету по акту" [--profile <роль>]
//   node tools/context.js show <snapshot-id>
//   node tools/context.js list
//
// Что делает:
//   1. находит маршрут по тексту задачи (поток, навык, адрес, проверки);
//   2. собирает правила по теме маршрута, отбрасывает отменённые и просроченные;
//   3. собирает знания (документы) с проверенным сроком и версией;
//   4. разрешает конфликты по фиксированной иерархии и пишет, кто победил;
//   5. сохраняет неизменяемый снимок: что именно попало в контекст, с хешами;
//   6. отмечает правила из снимка как использованные (rule_leases.last_used).
//
// Иерархия (младший уровень не отменяет запрет старшего):
//   1  глобальные запреты безопасности   маска /32
//   2  обязательные правила организации  маска /24
//   3  правила объекта или проекта       маска /16
//   5  справочные знания                маска /8
//
// Снимок нужен для доказательства: «смета собрана на этих правилах и этих версиях
// документов, вот их хеши». Если через месяц правило поменяли, снимок это покажет.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const signing = require('./lib/signing');
const snapshotLog = require('./snapshot_log');
const rolePack = require('./role_pack');
const ruleLeases = require('./rule_leases');
const atomic = require('./lib/atomic');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const RULES = path.join(DATA, 'rules.json');
const LEASES = path.join(DATA, 'rule_leases.json');
const KNOWLEDGE = path.join(DATA, 'knowledge.json');
const router = require('./router');
const SNAP_DIR = path.join(DATA, 'context');

const DENY = /(^|\s)(нельзя|запрещ|запрет|never|deny|forbid)/i;
const ALLOW = /(^|\s)(можно|разреш|allow|may)/i;

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function load(file, def) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d == null ? def : d;
  } catch (e) {
    return def;
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function snapshotId() {
  return 'ctx-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

// sha256 файла-источника знания; нет файла — null
function fileSha(rel) {
  if (!rel) return null;
  const p = path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  } catch (e) {
    return null;
  }
}

function cancelled(rule) {
  const t = String(rule.text || '').replace(/^\*+/, '').trim().toUpperCase();
  return t.startsWith('ОТМЕНЕНО') || t.startsWith('CANCELLED');
}

function level(mask) {
  const m = Number(mask);
  if (m === 32) return 1;
  if (m === 24) return 2;
  if (m === 16) return 3;
  return 5;
}

function classify(text) {
  const d = router.decide(text);
  return { stream: d.cls, why: d.why };
}

function findRoute(text) {
  const d = router.decide(text);
  if (!d.matched) return null;
  // тег нужен, чтобы подобрать правила по теме маршрута
  return { pattern: d.id, id: d.id, skill: d.skill, address: d.address, tag: d.tag || '', checks: d.checks };
}

// правила по теме маршрута: отменённые и просроченные не берём
function collectRules(route) {
  const rules = load(RULES, []);
  const leases = load(LEASES, {});
  const tag = route && route.tag ? String(route.tag).toLowerCase() : '';
  const skill = route && route.skill ? String(route.skill).toLowerCase() : '';
  const out = [];
  const dropped = [];
  for (const r of rules) {
    const text = String(r.text || '');
    const rtag = String(r.tag || '').toLowerCase();
    const mask32 = Number(r.mask) === 32;
    const matches = mask32 || (!tag && !skill ? true
      : (tag && rtag === tag)
        || (skill && text.toLowerCase().includes(skill))
        || /глобальн|безопасн|safety/i.test(rtag));
    if (!matches) continue;
    const why = mask32 ? 'бессрочное правило /32 — берём всегда'
      : (!tag && !skill ? 'нет темы — все правила'
        : (tag && rtag === tag ? 'тема ' + tag
          : (skill && text.toLowerCase().includes(skill) ? 'навык ' + skill : 'глобальное правило')));
    if (cancelled(r)) { dropped.push({ id: r.id, why: 'отменено' }); continue; }
    const lease = leases[r.id];
    if (!lease) {
      dropped.push({ id: r.id, why: 'нет аренды — карантин (rule_leases.js init)' });
      continue;
    }
    if (!lease.permanent) {
      if (!lease.expires || Number.isNaN(new Date(lease.expires).getTime())) {
        dropped.push({ id: r.id, why: 'в аренде нет срока — карантин' });
        continue;
      }
      if (new Date(lease.expires) < new Date()) {
        dropped.push({ id: r.id, why: 'аренда истекла' });
        continue;
      }
    }
    out.push({
      id: r.id, text, mask: r.mask, tag: r.tag || '', lvl: level(r.mask), sha: sha256(text),
      kind: 'rule', trust: 'verified', source: 'rules.json', valid_until: lease.permanent ? null : lease.expires, why,
    });
  }
  out.sort((a, b) => a.lvl - b.lvl || String(a.id).localeCompare(String(b.id)));
  return { rules: out, dropped };
}

// знания: только проверенные и не просроченные
function collectKnowledge(route) {
  const items = load(KNOWLEDGE, []);
  const tag = route && route.tag ? String(route.tag).toLowerCase() : '';
  const out = [];
  const dropped = [];
  for (const k of items) {
    const tags = (k.tags || []).map((x) => String(x).toLowerCase());
    const matches = !tag || tags.includes(tag) || tags.includes('общее');
    if (!matches) continue;
    const why = !tag ? 'нет темы — все знания'
      : (tags.includes(tag) ? 'тег ' + tag : 'общее знание');
    // fail-closed: нет статуса — значит не проверено; сомнительное в контекст не идёт
    if (String(k.trust || '') !== 'verified') { dropped.push({ id: k.id, why: 'не проверено (нет trust=verified)' }); continue; }
    if (k.valid_until && String(k.valid_until) < today()) { dropped.push({ id: k.id, why: 'срок истёк ' + k.valid_until }); continue; }
    // актуальность содержимого: хеш файла-источника должен совпасть с записанным
    // generated: документ собирает инструмент (например, карта структуры) — хеш сверять нечего
    if (k.source && !k.generated && !k.sha256) { dropped.push({ id: k.id, why: 'нет эталонного хеша' }); continue; }
    if (k.source && !k.generated) {
      const actual = fileSha(k.source);
      if (actual === null) { dropped.push({ id: k.id, why: 'источник не найден: ' + k.source }); continue; }
      if (k.sha256 && actual !== k.sha256) { dropped.push({ id: k.id, why: 'файл изменился с проверки — нужна перепроверка' }); continue; }
    }
    out.push({
      id: k.id, title: k.title, text: k.text || '', key: k.key || k.claim || '', version: k.version || '1', source: k.source || '', owner: k.owner || '',
      valid_until: k.valid_until || '', sha: k.sha256 || sha256(k.title + (k.version || '')),
      kind: 'knowledge', trust: 'verified', why,
    });
  }
  return { knowledge: out, dropped };
}

// конфликты: запрет старшего уровня не отменяется разрешением младшего
function resolveConflicts(rules) {
  const findings = [];
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const a = rules[i];
      const b = rules[j];
      const aDeny = DENY.test(a.text);
      const bDeny = DENY.test(b.text);
      const aAllow = ALLOW.test(a.text);
      const bAllow = ALLOW.test(b.text);
      if (aDeny && bAllow && a.lvl < b.lvl) {
        findings.push({ winner: a.id, loser: b.id, why: 'запрет уровня ' + a.lvl + ' сильнее разрешения уровня ' + b.lvl });
      } else if (bDeny && aAllow && b.lvl < a.lvl) {
        findings.push({ winner: b.id, loser: a.id, why: 'запрет уровня ' + b.lvl + ' сильнее разрешения уровня ' + a.lvl });
      } else if ((aDeny && bAllow) || (bDeny && aAllow)) {
        // Один уровень — не выбираем молча: запрет и разрешение равны по силе,
        // решает владелец. Оба выпадают из модели, снимок помечается blocking.
        findings.push({ winner: null, loser: null, ids: [a.id, b.id], blocking: true, why: 'запрет и разрешение одного уровня — нужен владелец' });
      }
    }
  }
  return findings;
}

// Знания с одним ключом (claim/тема) и разным содержимым — это не «свежая версия»,
// а конфликт: без решения владельца оба факта выпадают из контекста.
function resolveKnowledgeConflicts(knowledge) {
  const groups = new Map();
  for (const k of knowledge || []) {
    const key = String(k.key || k.claim || k.title || '').trim().toLowerCase();
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(k);
  }
  const findings = [];
  for (const [key, items] of groups) {
    if (items.length < 2) continue;
    const hashes = new Set(items.map((k) => String(k.sha || k.sha256 || k.version || '')));
    if (hashes.size > 1) {
      findings.push({
        winner: null, loser: null, ids: items.map((k) => k.id), blocking: true,
        why: 'знания с одним ключом «' + key + '» расходятся — нужен владелец',
      });
    }
  }
  return findings;
}

function packMarkdown(task, cls, route, rules, knowledge, conflicts, dropped, excluded) {
  const lines = [];
  lines.push('# Контекст задачи');
  lines.push('');
  lines.push('Задача: ' + task);
  lines.push('Поток: ' + cls.stream.toUpperCase() + ' (' + cls.why + ')');
  lines.push('Маршрут: ' + (route ? route.pattern + ' → ' + route.skill + (route.address ? ' (' + route.address + ')' : '') : 'не найден'));
  lines.push('');
  if (rules.length) {
    lines.push('## Правила (обязательны)');
    lines.push('');
    for (const r of rules) {
      lines.push('- [' + r.id + ' · уровень ' + r.lvl + '] ' + r.text + (r.tag ? '  _(' + r.tag + ')_' : '') + (r.why ? '  _почему: ' + r.why + '_' : ''));
    }
    lines.push('');
  }
  if (knowledge.length) {
    lines.push('## Знания (проверенные версии)');
    lines.push('');
    for (const k of knowledge) {
      const extra = k.text && k.text !== k.title ? ' — ' + k.text : '';
      lines.push('- ' + k.title + extra + ' · версия ' + k.version + (k.valid_until ? ' · актуально до ' + k.valid_until : '') + (k.source ? ' · источник: ' + k.source : '') + (k.why ? '  _почему: ' + k.why + '_' : ''));
    }
    lines.push('');
  }
  if (route && (route.checks || []).length) {
    lines.push('## Проверки перед выпуском');
    lines.push('');
    for (const c of route.checks) lines.push('- ' + c);
    lines.push('');
  }
  if (excluded && excluded.length) {
    lines.push('## Аудит конфликтов (в контекст не передаётся)');
    lines.push('');
    for (const c of conflicts) {
      if (c.winner) lines.push('- победило ' + c.winner + ', отклонено ' + c.loser + ' — ' + c.why);
      else lines.push('- конфликт: ' + (c.ids || []).join(' ↔ ') + ' — ' + c.why);
    }
    for (const r of excluded) lines.push('- исключено правило ' + r.id + ' (уровень ' + r.lvl + ')');
    if (conflicts.some((c) => c.blocking)) lines.push('- BLOCKING: выпуск с этим снимком запрещён до решения владельца');
    lines.push('');
  }
  if (dropped.length) {
    lines.push('## Не включено');
    lines.push('');
    for (const d of dropped) lines.push('- ' + d.id + ' — ' + d.why);
    lines.push('');
  }
  return lines.join('\n');
}

function cmdAssemble() {
  const args = process.argv.slice(3);
  const profIdx = args.indexOf('--profile');
  const roleName = profIdx >= 0 ? args[profIdx + 1] : '';
  const task = args.filter((a, i) => !a.startsWith('--') && !(profIdx >= 0 && i === profIdx + 1)).join(' ').trim();
  if (!task) {
    console.log('нужно: context.js assemble "<задача>" [--profile <роль>]');
    return 2;
  }
  const cls = classify(task);
  const route = findRoute(task);
  const { rules, dropped: droppedRules } = collectRules(route);
  const { knowledge: allKnowledge, dropped: droppedKnowledge } = collectKnowledge(route);
  const ruleConflicts = resolveConflicts(rules);
  const knowledgeConflicts = resolveKnowledgeConflicts(allKnowledge);
  const conflicts = [...ruleConflicts, ...knowledgeConflicts];
  // отклонённые правилом старшего уровня не идут в контекст — только в аудит;
  // при неразрешённом конфликте одного уровня в аудит уходят оба участника
  const losers = new Set();
  const knowledgeLosers = new Set();
  for (const c of ruleConflicts) {
    if (Array.isArray(c.ids)) c.ids.forEach((id) => losers.add(id));
    if (c.loser) losers.add(c.loser);
  }
  for (const c of knowledgeConflicts) {
    if (Array.isArray(c.ids)) c.ids.forEach((id) => knowledgeLosers.add(id));
  }
  const blocking = conflicts.some((c) => c.blocking);
  const effective = rules.filter((r) => !losers.has(r.id));
  const excluded = rules.filter((r) => losers.has(r.id));
  const knowledge = allKnowledge.filter((k) => !knowledgeLosers.has(k.id));
  const excludedKnowledge = allKnowledge.filter((k) => knowledgeLosers.has(k.id));
  const dropped = [...droppedRules, ...droppedKnowledge,
    ...excludedKnowledge.map((k) => ({ id: k.id, why: 'конфликт знания — нужен владелец' }))];

  // роли назвали, а пакет роли не читается — это поломка, а не «роль без правил»:
  // сборка контекста обязана сказать, иначе решение принимается на неполных правилах
  const profile = roleName ? rolePack.pack(roleName) : null;
  if (roleName && !profile && rolePack.lastError && rolePack.lastError()) {
    return { error: rolePack.lastError() };
  }
  let body = packMarkdown(task, cls, route, effective, knowledge, conflicts, dropped, excluded);
  if (profile) {
    body = body + '\nПрофиль: ' + profile.role + ' v' + profile.version + ' · хеш ' + profile.profile_hash
      + ' · коэффициентов ' + profile.coefficients.length
      + ' · поставщиков ' + profile.suppliers.length + '\n';
  }
  const snapshot = {
    type: 'context-snapshot',
    id: snapshotId(),
    at: new Date().toISOString(),
    task,
    stream: cls.stream,
    route: route ? { pattern: route.pattern, skill: route.skill, address: route.address || '', checks: route.checks || [] } : null,
    rules: effective.map((r) => ({
      id: r.id, level: r.lvl, sha256: r.sha, kind: r.kind || 'rule', trust: r.trust || 'verified',
      source: r.source || '', valid_until: r.valid_until || null, why: r.why || '',
    })),
    excluded: excluded.map((r) => ({ id: r.id, level: r.lvl, why: 'проиграл конфликт' })),
    knowledge: knowledge.map((k) => ({
      id: k.id, version: k.version, sha256: k.sha, kind: k.kind || 'knowledge', trust: k.trust || 'verified',
      source: k.source || '', valid_until: k.valid_until || null, why: k.why || '',
    })),
    excluded_knowledge: excludedKnowledge.map((k) => ({ id: k.id, why: 'конфликт знания — нужен владелец' })),
    conflicts,
    blocking,
    dropped,
    not_taken: [
      ...dropped.map((d) => ({ id: d.id, why: d.why, kind: 'dropped' })),
      ...excluded.map((r) => ({ id: r.id, why: 'проиграл конфликт', kind: 'conflict' })),
    ],
    profile: profile ? {
      id: profile.role,
      version: profile.version,
      profile_hash: profile.profile_hash,
      coefficients: profile.coefficients.map((c) => ({ id: c.id, version: c.version })),
      suppliers: profile.suppliers.length,
      integrations: profile.integrations.length,
    } : null,
    context_sha256: sha256(body),
  };
  // подпись: снимок нельзя переписать, не сломав подпись
  const bodyForSign = { ...snapshot };
  delete bodyForSign.signature;
  try {
    snapshot.signature = signing.sign(bodyForSign);
  } catch (e) {
    // без подписи снимок не выдаём: доказательство без подписи — не доказательство
    console.log('✗ не удалось подписать снимок: ' + String(e.message).slice(0, 80));
    process.exit(3);
  }
  if (!snapshot.signature || !signing.verify(bodyForSign, snapshot.signature)) {
    console.log('✗ подпись снимка не проверяется — снимок не выдан');
    process.exit(3);
  }
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  atomic.writeJsonAtomic(path.join(SNAP_DIR, snapshot.id + '.json'), snapshot);
  atomic.writeJsonAtomic(path.join(SNAP_DIR, 'latest.json'), snapshot);
  // правило, попавшее в снимок, считается использованным: иначе «простой» означает
  // «никто не продлевал руками», а не «правило не понадобилось»
  let usedRules = 0;
  try { usedRules = ruleLeases.touchUsed(effective.map((r) => r.id)); } catch (e) { usedRules = 0; }
  // append-only журнал: видно, что ни один снимок не выпал
  try {
    const entry = snapshotLog.append(snapshot);
    snapshot.journal_n = entry.n;
  } catch (e) {
    console.log('✗ снимок не попал в журнал: ' + String(e.message).slice(0, 80));
    console.log('  без журнала доказательство неполное — сборку не выдаю');
    process.exit(3);
  }

  console.log(body);
  console.log('');
  console.log('---');
  console.log('снимок: ' + path.relative(ROOT, path.join(SNAP_DIR, snapshot.id + '.json')));
  console.log('хеш контекста: ' + snapshot.context_sha256.slice(0, 16) + '… · правил ' + rules.length + ' · знаний ' + knowledge.length + ' · конфликтов ' + conflicts.length);
  if (profile) console.log('профиль: ' + profile.role + ' v' + profile.version + ' · хеш ' + profile.profile_hash);
  if (usedRules) console.log('использование отмечено: ' + usedRules + ' правил(а)');
  return 0;
}

function cmdShow() {
  const id = process.argv[3] || 'latest';
  const file = path.join(SNAP_DIR, id + '.json');
  if (!fs.existsSync(file)) { console.log('нет снимка: ' + id); return 2; }
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log('снимок:   ' + s.id);
  console.log('когда:    ' + String(s.at).slice(0, 16).replace('T', ' '));
  console.log('задача:   ' + s.task);
  console.log('поток:    ' + s.stream.toUpperCase());
  console.log('маршрут:  ' + (s.route ? s.route.skill + (s.route.address ? ' (' + s.route.address + ')' : '') : 'нет'));
  console.log('правила:  ' + (s.rules.map((r) => r.id + '/L' + r.level).join(', ') || '—'));
  for (const r of s.rules) if (r.why) console.log('  ' + r.id + ': ' + r.why);
  console.log('знания:   ' + (s.knowledge.map((k) => k.id + ' v' + k.version).join(', ') || '—'));
  for (const k of s.knowledge) if (k.why) console.log('  ' + k.id + ': ' + k.why);
  console.log('конфликты: ' + (s.conflicts.map((c) => c.winner ? c.winner + '>' + c.loser : (c.ids || []).join('↔') + ' (нужен владелец)').join(', ') || 'нет'));
  if (Array.isArray(s.not_taken) && s.not_taken.length) {
    console.log('не взято:  ' + s.not_taken.map((d) => d.id + ' (' + d.why + ')').join('; '));
  }
  if (s.blocking) console.log('BLOCKING: выпуск запрещён до решения владельца');
  console.log('хеш:      ' + s.context_sha256);
  const body = { ...s };
  const sig = body.signature;
  delete body.signature;
  let ok = false;
  try { ok = Boolean(sig) && signing.verify(body, sig); } catch (e) { ok = false; }
  console.log('подпись:  ' + (ok ? 'сходится' : 'НЕТ или не сходится — снимок могли переписать'));
  return 0;
}

function cmdList() {
  if (!fs.existsSync(SNAP_DIR)) { console.log('снимков нет'); return 0; }
  const files = fs.readdirSync(SNAP_DIR).filter((f) => f.endsWith('.json') && f !== 'latest.json');
  if (!files.length) { console.log('снимков нет'); return 0; }
  console.log('снимков: ' + files.length);
  for (const f of files.slice(-15)) {
    const s = JSON.parse(fs.readFileSync(path.join(SNAP_DIR, f), 'utf8'));
    console.log('  ' + String(s.at).slice(0, 16).replace('T', ' ') + '  ' + String(s.task).slice(0, 40).padEnd(42) + 'правил ' + s.rules.length + ' · знаний ' + s.knowledge.length);
  }
  return 0;
}

module.exports = { classify, findRoute, collectRules, collectKnowledge, resolveConflicts, resolveKnowledgeConflicts, level };

if (require.main === module) {
  const cmd = (process.argv[2] || '').toLowerCase();
  let code = 2;
  if (cmd === 'assemble') code = cmdAssemble();
  else if (cmd === 'show') code = cmdShow();
  else if (cmd === 'list') code = cmdList();
  else console.log('команды: assemble "<задача>" | show [id] | list');
  process.exit(code);
}
