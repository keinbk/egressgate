// Роли: набор прав с именем. Участник берёт роль, роль держит права.
//
//   node tools/roles.js list
//   node tools/roles.js add engineer  --rights "acts:read,files" --note "инженер: читает акты, передаёт файлы"
//   node tools/roles.js set  engineer  --rights "acts:read,files,acts:parse"
//   node tools/roles.js show engineer
//   node tools/roles.js remove engineer
//
// Зачем роль, а не права на человеке: когда людей пять, права живут в одном месте.
// Сменил права роли — сменились у всех, кто в ней. Ушёл человек — роль остаётся.
//
// Роли лежат в data/roles.json. Участник может переопределить права явно
// (identity.js issue ... --rights "..."), но по умолчанию берёт из роли.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'roles.json');

const KNOWN = new Set([
  'sandbox', 'message', 'files',
  'acts:read', 'acts:parse', 'estimates:read', 'estimates:write',
  'mail:own', 'suppliers:read', 'sign:estimates', 'track:time',
  'danger:approve', 'admin',
]);

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return d && typeof d === 'object' ? d : {};
  } catch (e) {
    return {};
  }
}

function save(obj) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(obj, null, 1), 'utf8');
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function parseRights(s) {
  return String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
}

function cmdList() {
  const roles = load();
  const names = Object.keys(roles);
  if (!names.length) {
    console.log('ролей нет — создай: node tools/roles.js add engineer --rights "acts:read,files"');
    return 0;
  }
  console.log('ролей: ' + names.length);
  for (const name of names.sort()) {
    const r = roles[name];
    console.log('  ' + name.padEnd(14) + String((r.rights || []).join(',') || '—').slice(0, 46).padEnd(48) + (r.note || ''));
  }
  return 0;
}

function cmdAdd() {
  const name = process.argv[3];
  if (!name) {
    console.log('нужно: roles.js add <имя> --rights "a,b" [--note "текст"]');
    return 2;
  }
  const roles = load();
  if (roles[name]) {
    console.log('роль уже есть: ' + name + ' — правь через set');
    return 2;
  }
  const rights = parseRights(arg('--rights', ''));
  const bad = rights.filter((r) => !KNOWN.has(r));
  if (bad.length) {
    console.log('неизвестные права: ' + bad.join(', '));
    console.log('известные: ' + [...KNOWN].join(', '));
    return 2;
  }
  roles[name] = { rights, note: arg('--note', ''), created: new Date().toISOString() };
  save(roles);
  console.log('роль создана: ' + name + ' · ' + rights.join(', '));
  return 0;
}

function cmdSet() {
  const name = process.argv[3];
  const roles = load();
  if (!name || !roles[name]) {
    console.log('нет такой роли: ' + (name || ''));
    return 2;
  }
  const rights = parseRights(arg('--rights', ''));
  const bad = rights.filter((r) => !KNOWN.has(r));
  if (bad.length) {
    console.log('неизвестные права: ' + bad.join(', '));
    return 2;
  }
  roles[name].rights = rights;
  roles[name].updated = new Date().toISOString();
  save(roles);
  console.log('роль обновлена: ' + name + ' · ' + rights.join(', '));
  console.log('у участников с этой ролью права изменятся при следующей проверке.');
  return 0;
}

function cmdShow() {
  const name = process.argv[3];
  const roles = load();
  const r = roles[name];
  if (!r) {
    console.log('нет такой роли: ' + (name || ''));
    return 2;
  }
  console.log('роль:  ' + name);
  console.log('права: ' + ((r.rights || []).join(', ') || '—'));
  console.log('заметка: ' + (r.note || '—'));
  console.log('создана: ' + String(r.created || '').slice(0, 10) + (r.updated ? ' · обновлена ' + String(r.updated).slice(0, 10) : ''));
  return 0;
}

function cmdRemove() {
  const name = process.argv[3];
  const roles = load();
  if (!roles[name]) {
    console.log('нет такой роли: ' + (name || ''));
    return 2;
  }
  delete roles[name];
  save(roles);
  console.log('роль удалена: ' + name);
  console.log('у участников с этой ролью проверка начнёт отказывать — выдай новую роль.');
  return 0;
}

function rightsOf(roleName) {
  const roles = load();
  return (roles[roleName] && roles[roleName].rights) || null;
}

module.exports = { KNOWN,  load, save, rightsOf };

if (require.main === module) {
  const cmd = (process.argv[2] || 'list').toLowerCase();
  let code = 2;
  if (cmd === 'list') code = cmdList();
  else if (cmd === 'add') code = cmdAdd();
  else if (cmd === 'set') code = cmdSet();
  else if (cmd === 'show') code = cmdShow();
  else if (cmd === 'remove') code = cmdRemove();
  else console.log('команды: list | add | set | show | remove');
  process.exit(code);
}
