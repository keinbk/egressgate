// Адресация: у правил, навыков и документов есть адрес, как у узлов в сети.
//
//   node tools/addresses.js assign --group rules  --id R-131 --mask 16 --tag estimates
//   node tools/addresses.js assign --group skills --id smeta-po-aktu --mask 16
//   node tools/addresses.js assign --group docs   --id rules-registry --mask 8
//   node tools/addresses.js lookup R-131
//   node tools/addresses.js list [--group rules]
//   node tools/addresses.js map                 собрать ADDRESS_MAP.md
//
// Схема:
//   10.1.<группа>.<номер>/<маска>   правила, маска = важность
//   10.2.0.<номер>/16               навыки
//   10.3.0.<номер>/8                документы и базы
//
// Маска — это важность, а не размер сети:
//   /32  бессрочное, нельзя нарушать никогда
//   /24  важное, проверяется часто
//   /16  обычное
//   /8   справочное, может устареть
//
// Зачем: по адресу видно и место в структуре, и важность. Проверки, аренда и отчёты
// ссылаются на адрес, а не на «то правило про сметы».

const fs = require('fs');
const path = require('path');
const atomic = require('./lib/atomic');
const lock = require('./lib/lock');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты и отдельные прогоны не трогают рабочий data/
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'addresses.json');
const MAP = process.env.EGRESSGATE_DATA ? path.join(DATA, 'ADDRESS_MAP.md') : path.join(ROOT, 'ADDRESS_MAP.md');

const GROUPS = {
  rules: { prefix: '10.1', name: 'правила', hasGroupNo: true, defaultGno: 1 },
  skills: { prefix: '10.2.0', name: 'навыки', hasGroupNo: false, defaultGno: 0 },
  docs: { prefix: '10.3.0', name: 'документы', hasGroupNo: false, defaultGno: 0 },
};

const MASKS = [32, 24, 16, 8];

function load() {
  // Файла нет — первая инициализация. Файл есть, но не читается/не JSON —
  // fail-closed: не выдаём адреса поверх повреждённого реестра.
  if (!fs.existsSync(FILE)) return {};
  let d;
  try {
    d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    throw new Error('addresses.json повреждён: ' + e.message);
  }
  if (!d || typeof d !== 'object' || Array.isArray(d)) {
    throw new Error('addresses.json повреждён: ожидался объект');
  }
  return d;
}

function save(obj) {
  atomic.writeJsonAtomic(FILE, obj);
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function parseArgs() {
  const out = {};
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : true;
  }
  return out;
}

function nextNumber(db, group, gno) {
  let max = 0;
  for (const rec of Object.values(db)) {
    if (rec.group !== group) continue;
    if ((rec.gno || GROUPS[group].defaultGno) !== gno) continue;
    const n = Number(String(rec.address).split('/')[0].split('.').pop());
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

// 10.1.<группа>.<номер> для правил, 10.2.0.<номер> для навыков, 10.3.0.<номер> для документов
function build(group, num, mask, gno) {
  const g = GROUPS[group];
  if (g.hasGroupNo) return g.prefix + '.' + gno + '.' + num + '/' + mask;
  return g.prefix + '.' + num + '/' + mask;
}

function cmdAssign() {
  const a = parseArgs();
  const group = String(a.group || '');
  const id = String(a.id || '');
  const mask = Number(a.mask || 16);
  const tag = String(a.tag || '');
  if (!GROUPS[group]) {
    console.log('группа: rules | skills | docs');
    return 2;
  }
  if (!id) {
    console.log('нужно: --id <имя правила/навыка/документа>');
    return 2;
  }
  if (!MASKS.includes(mask)) {
    console.log('маска: ' + MASKS.join(' | ') + ' (важность)');
    return 2;
  }
  const db = load();
  if (db[id]) {
    console.log(id + ' уже имеет адрес ' + db[id].address + ' — правь через set');
    return 2;
  }
  const gno = Number(a.gno || GROUPS[group].defaultGno);
  const num = nextNumber(db, group, gno);
  const address = build(group, num, mask, gno);
  db[id] = { id, group, gno, address, mask, tag, at: new Date().toISOString() };
  save(db);
  console.log('адрес выдан: ' + id + ' → ' + address + ' (' + GROUPS[group].name + ', важность /' + mask + ')');
  return 0;
}

function cmdSet() {
  const a = parseArgs();
  const id = String(a.id || '');
  const db = load();
  if (!db[id]) {
    console.log('нет адреса у ' + (id || '—'));
    return 2;
  }
  if (db[id].retired) {
    console.log(id + ' — адрес выведен, менять нечего');
    return 2;
  }
  if (a.mask) {
    const mask = Number(a.mask);
    if (!MASKS.includes(mask)) { console.log('маска: ' + MASKS.join(' | ')); return 2; }
    db[id].mask = mask;
    const parts = db[id].address.split('/');
    db[id].address = parts[0] + '/' + mask;
  }
  if (a.tag) db[id].tag = String(a.tag);
  db[id].updated = new Date().toISOString();
  save(db);
  console.log('обновлено: ' + id + ' → ' + db[id].address);
  return 0;
}

function cmdLookup() {
  const key = process.argv[3] || '';
  if (!key) { console.log('нужно: lookup <id|адрес>'); return 2; }
  const db = load();
  const rec = db[key] || Object.values(db).find((r) => r.address === key || r.address.split('/')[0] === key);
  if (!rec) {
    console.log('не найдено: ' + key);
    return 2;
  }
  console.log('id:      ' + rec.id);
  console.log('адрес:   ' + rec.address);
  console.log('статус:  ' + (rec.retired ? 'retired (не переиспользуется)' : 'active'));
  console.log('группа:  ' + rec.group + ' (' + GROUPS[rec.group].name + ')');
  console.log('важность: /' + rec.mask + (rec.mask === 32 ? ' — бессрочное, нарушать нельзя' : ''));
  if (rec.tag) console.log('тема:    ' + rec.tag);
  return 0;
}

function cmdList() {
  const a = parseArgs();
  const db = load();
  const rows = Object.values(db).filter((r) => !r.retired && (!a.group || r.group === a.group)).sort((x, y) => x.address.localeCompare(y.address));
  if (!rows.length) {
    console.log('адресов нет — начни с assign');
    return 0;
  }
  console.log('адресов: ' + rows.length);
  for (const r of rows) {
    console.log('  ' + r.address.padEnd(18) + r.group.padEnd(8) + String(r.id).slice(0, 30).padEnd(32) + (r.tag || ''));
  }
  return 0;
}

function cmdMap() {
  const db = load();
  const rows = Object.values(db).filter((r) => !r.retired).sort((x, y) => x.address.localeCompare(y.address));
  if (!rows.length) {
    console.log('адресов нет — карту строить не из чего');
    return 2;
  }
  const lines = [
    '# Карта адресов',
    '',
    'Схема: `10.1.<группа>.<номер>/<маска>` для правил, `10.2.0.<номер>/16` для навыков,',
    '`10.3.0.<номер>/8` для документов. Маска — важность:',
    '',
    '```',
    '/32  бессрочное, нарушать нельзя никогда',
    '/24  важное, проверяется часто',
    '/16  обычное',
    '/8   справочное, может устареть',
    '```',
    '',
    '| адрес | группа | что это | тема |',
    '|---|---|---|---|',
  ];
  for (const r of rows) {
    lines.push('| ' + r.address + ' | ' + GROUPS[r.group].name + ' | ' + r.id + ' | ' + (r.tag || '') + ' |');
  }
  lines.push('');
  lines.push('Собрано: ' + new Date().toISOString().slice(0, 10) + ' · записей: ' + rows.length);
  fs.writeFileSync(MAP, lines.join('\n') + '\n', 'utf8');
  console.log('карта собрана: ADDRESS_MAP.md · записей ' + rows.length);
  return 0;
}

function cmdRemove() {
  const id = process.argv[3] || '';
  const db = load();
  if (!db[id]) { console.log('нет адреса у ' + (id || '—')); return 2; }
  if (db[id].retired) { console.log('адрес уже выведен: ' + id); return 0; }
  db[id].retired = true;
  db[id].retired_at = new Date().toISOString();
  save(db);
  console.log('адрес выведен: ' + id + ' (' + db[id].address + ') — номер не переиспользуется');
  return 0;
}

const cmd = (process.argv[2] || 'list').toLowerCase();
const map = { assign: cmdAssign, set: cmdSet, lookup: cmdLookup, list: cmdList, map: cmdMap, remove: cmdRemove };
if (!map[cmd]) {
  console.log('команды: assign | set | lookup | list | map | remove');
  process.exit(2);
}
try {
  if (['assign', 'set', 'remove'].includes(cmd)) {
    const l = lock.acquire(DATA, 'addresses');
    if (!l.ok) {
      console.log('адресация занята: ' + l.why);
      process.exit(1);
    }
    let code;
    try { code = map[cmd](); } finally { l.release(); }
    process.exit(code);
  }
  process.exit(map[cmd]());
} catch (e) {
  console.log('адресация остановлена: ' + e.message);
  process.exit(1);
}
