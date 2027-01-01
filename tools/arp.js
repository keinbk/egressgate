// ARP-реестр проекта: MAC — личность, хеш — отпечаток, область — версионируемая специфика.
//
//   node tools/arp.js sync | list [--type] [--json] | check | history <id|mac>
//   node tools/arp.js set-scope <id> --scope "a,b" --reason "…" | retire <id> --reason "…"
//
// MAC: 02:01:<тип>:<номер> — 01 правило, 02 навык, 03 знание, 04 маршрут.
// Реестр: data/arp_registry.jsonl, миграции: data/arp_migrations.jsonl.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const router = require('./router');
const atomic = require('./lib/atomic');
const lock = require('./lib/lock');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const REG = path.join(DATA, 'arp_registry.jsonl');
const MIG = path.join(DATA, 'arp_migrations.jsonl');
const RULES = path.join(DATA, 'rules.json');
const KNOWLEDGE = path.join(DATA, 'knowledge.json');
const ADDRESSES = path.join(DATA, 'addresses.json');

const TYPES = { rule: '01', skill: '02', knowledge: '03', route: '04' };

function now() { return new Date().toISOString(); }
function sha(x) { return crypto.createHash('sha256').update(String(x)).digest('hex').slice(0, 16); }
function load(file, def) {
  if (!fs.existsSync(file)) return def;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    throw new Error(path.basename(file) + ' повреждён: ' + e.message);
  }
}
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    throw new Error(path.basename(file) + ' не читается: ' + e.message);
  }
  const out = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch (e) {
      throw new Error(path.basename(file) + ' повреждён: строка ' + (i + 1));
    }
  }
  return out;
}
function append(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
}
function saveAll(file, rows) {
  atomic.writeAtomic(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}
function withAddressLock(fn) {
  const l = lock.acquire(DATA, 'addresses');
  if (!l.ok) throw new Error('адресация занята: ' + l.why);
  try { return fn(); } finally { l.release(); }
}

function nextMac(existing, type) {
  const prefix = '02:01:' + TYPES[type] + ':';
  const used = new Set(existing.filter((r) => r.mac && r.mac.startsWith(prefix)).map((r) => r.mac.slice(prefix.length)));
  for (let n = 1; n < 0x10000; n += 1) {
    const hex = n.toString(16).toUpperCase().padStart(4, '0');
    const tail = hex.slice(0, 2) + ':' + hex.slice(2);
    if (!used.has(tail)) return prefix + tail;
  }
  throw new Error('MAC не выдан: кончился диапазон');
}

function objects() {
  const out = [];
  const addresses = load(ADDRESSES, {});
  const rules = load(RULES, []);
  for (const r of rules) {
    const a = addresses[r.id] || {};
    out.push({
      type: 'rule', id: String(r.id), address: a.address || '', scope: String(r.tag || '').split(',').map((x) => x.trim()).filter(Boolean),
      hash: sha(String(r.id) + '|' + String(r.tag || '') + '|' + String(r.text || '')), file: 'rules.json',
    });
  }
  // файл маршрутов дополняет встроенные: если шаблон повторяется, в реестре
  // должен быть один объект — иначе один и тот же id дважды меняет хеш и дрейф
  // считается на каждом sync (свой маршрут идёт первым, как и при выборе)
  const seenPatterns = new Set();
  const routes = router.loadRoutes().filter((r) => {
    const key = String(r.pattern);
    if (seenPatterns.has(key)) return false;
    seenPatterns.add(key);
    return true;
  });
  const bySkill = new Map();
  for (const r of routes) {
    const tag = String(r.tag || '');
    const list = bySkill.get(r.skill) || [];
    if (tag && !list.includes(tag)) list.push(tag);
    bySkill.set(r.skill, list);
  }
  for (const [skill, tags] of bySkill) {
    const addr = (routes.find((r) => r.skill === skill) || {}).address || '';
    out.push({
      type: 'skill', id: String(skill), address: addr, scope: tags,
      hash: sha(String(skill) + '|' + tags.join(',')), file: 'data/routes.json',
    });
  }
  for (const k of load(KNOWLEDGE, [])) {
    const a = addresses[k.id] || {};
    out.push({
      type: 'knowledge', id: String(k.id), address: a.address || '', scope: (k.tags || []).map(String),
      hash: sha(String(k.id) + '|' + String(k.version || '') + '|' + String(k.sha256 || '')), file: 'knowledge.json',
      trust: k.trust || '', valid_until: k.valid_until || '',
    });
  }
  for (const r of routes) {
    const checks = (r.checks || []).join(',');
    out.push({
      type: 'route', id: String(r.pattern), address: '', scope: [String(r.skill)],
      hash: sha(String(r.pattern) + '|' + String(r.skill) + '|' + checks), file: 'data/routes.json',
    });
  }
  return out;
}

function sync() {
  return withAddressLock(() => {
  readJsonl(MIG); // повреждённая история — отказ до любых изменений
  const reg = readJsonl(REG);
  const objs = objects();
  const byKey = new Map(reg.map((r) => [r.type + '|' + r.id, r]));
  let created = 0; let migrated = 0; let drifted = 0;
  for (const o of objs) {
    const key = o.type + '|' + o.id;
    const cur = byKey.get(key);
    if (!cur) {
      const rec = { mac: nextMac(reg, o.type), type: o.type, id: o.id, address: o.address, hash: o.hash, scope: o.scope, file: o.file, status: 'active', created: now(), updated: now() };
      if (o.trust) rec.trust = o.trust;
      if (o.valid_until) rec.valid_until = o.valid_until;
      reg.push(rec); byKey.set(key, rec);
      append(MIG, { at: now(), mac: rec.mac, id: o.id, field: 'created', from: null, to: { hash: o.hash, scope: o.scope }, reason: 'sync' });
      created += 1;
      continue;
    }
    if (cur.status !== 'active') continue;
    if (cur.hash !== o.hash) {
      append(MIG, { at: now(), mac: cur.mac, id: o.id, field: 'hash', from: cur.hash, to: o.hash, reason: 'sync: содержимое изменилось' });
      cur.hash = o.hash; cur.updated = now(); drifted += 1;
    }
    if (JSON.stringify(cur.scope || []) !== JSON.stringify(o.scope || [])) {
      append(MIG, { at: now(), mac: cur.mac, id: o.id, field: 'scope', from: cur.scope, to: o.scope, reason: 'sync: область изменилась' });
      cur.scope = o.scope; cur.updated = now(); migrated += 1;
    }
    if (cur.address !== o.address) { cur.address = o.address; cur.updated = now(); }
  }
  saveAll(REG, reg);
  return { objects: objs.length, created, migrated, drifted, active: reg.filter((r) => r.status === 'active').length };
  });
}

function check() {
  const reg = readJsonl(REG);
  const problems = [];
  const seen = new Map();
  for (const r of reg) {
    if (seen.has(r.mac)) problems.push('MAC повторяется: ' + r.mac + ' (' + seen.get(r.mac) + ' и ' + r.id + ')');
    seen.set(r.mac, r.id);
  }
  const cur = new Map(objects().map((o) => [o.type + '|' + o.id, o]));
  for (const r of reg) {
    if (r.status !== 'active') continue;
    const o = cur.get(r.type + '|' + r.id);
    if (!o) { problems.push('объект исчез из источника: ' + r.id + ' (' + r.mac + ')'); continue; }
    if (o.hash !== r.hash) problems.push('хеш не совпал с источником: ' + r.id + ' (' + r.mac + ')');
  }
  return { total: reg.length, problems };
}

function history(needle) {
  const reg = readJsonl(REG).find((r) => r.id === needle || r.mac === needle);
  return { record: reg || null, events: readJsonl(MIG).filter((m) => m.id === needle || m.mac === needle) };
}

function setScope(id, scope, reason) {
  return withAddressLock(() => {
  readJsonl(MIG);
  const reg = readJsonl(REG);
  const cur = reg.find((r) => r.id === id && r.status === 'active');
  if (!cur) return { ok: false, why: 'нет активного объекта ' + id };
  const to = String(scope || '').split(',').map((x) => x.trim()).filter(Boolean);
  append(MIG, { at: now(), mac: cur.mac, id: cur.id, field: 'scope', from: cur.scope, to, reason: reason || 'вручную' });
  cur.scope = to; cur.updated = now();
  saveAll(REG, reg);
  return { ok: true, mac: cur.mac, to };
  });
}

function retire(id, reason) {
  return withAddressLock(() => {
  readJsonl(MIG);
  const reg = readJsonl(REG);
  const cur = reg.find((r) => r.id === id && r.status === 'active');
  if (!cur) return { ok: false, why: 'нет активного объекта ' + id };
  append(MIG, { at: now(), mac: cur.mac, id: cur.id, field: 'retired', from: 'active', to: 'retired', reason: reason || 'выведен' });
  cur.status = 'retired'; cur.updated = now();
  saveAll(REG, reg);
  return { ok: true, mac: cur.mac };
  });
}

function list(type) {
  return readJsonl(REG).filter((r) => r.status === 'active' && (!type || r.type === type));
}

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : ''; };
  try {
  if (cmd === 'sync') { const r = sync(); console.log('ARP sync: объектов ' + r.objects + ' · создано ' + r.created + ' · миграций ' + r.migrated + ' · дрейф ' + r.drifted + ' · активных ' + r.active); process.exit(0); }
  if (cmd === 'list') {
    const rows = list(flag('--type'));
    if (rest.includes('--json')) { console.log(JSON.stringify(rows)); process.exit(0); }
    console.log('ARP: ' + rows.length + ' активных');
    for (const r of rows) console.log('  ' + r.mac + '  ' + String(r.id).padEnd(28) + String(r.address || '—').padEnd(16) + (r.scope || []).join(', '));
    process.exit(0);
  }
  if (cmd === 'check') { const r = check(); console.log('ARP check: записей ' + r.total + ' · проблем ' + r.problems.length); for (const p of r.problems) console.log('  ✗ ' + p); process.exit(r.problems.length ? 1 : 0); }
  if (cmd === 'history') {
    const h = history(rest[0]);
    if (!h.record) { console.log('нет объекта ' + rest[0]); process.exit(2); }
    console.log('объект: ' + h.record.id + ' · ' + h.record.mac + ' · ' + h.record.status + ' · область: ' + (h.record.scope || []).join(', '));
    for (const e of h.events) console.log('  ' + e.at + '  ' + e.field + (e.from != null ? ': ' + JSON.stringify(e.from) + ' → ' + JSON.stringify(e.to) : '') + (e.reason ? '  (' + e.reason + ')' : ''));
    process.exit(0);
  }
  if (cmd === 'set-scope') { const r = setScope(rest[0], flag('--scope'), flag('--reason')); console.log(r.ok ? 'область обновлена: ' + r.mac + ' → ' + r.to.join(', ') : r.why); process.exit(r.ok ? 0 : 2); }
  if (cmd === 'retire') { const r = retire(rest[0], flag('--reason')); console.log(r.ok ? 'выведен: ' + r.mac : r.why); process.exit(r.ok ? 0 : 2); }
  console.log('команды: sync | list | check | history <id> | set-scope | retire');
  process.exit(2);
  } catch (e) {
    console.error('ARP остановлен: ' + e.message);
    process.exit(1);
  }
}

module.exports = { sync, check, list, history, setScope, retire, objects, nextMac };
