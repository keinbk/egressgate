// Маршрут выбирает профиль до диспетчера: кому вообще принадлежит задача.
//
//   node tools/profile_route.js "сделай смету по акту"       → estimator
//   node tools/profile_route.js "найди цены у поставщиков"   → buyer
//   node tools/profile_route.js "..." --json
//
// Побеждает самое длинное совпадение по маршрутам профиля; при равенстве — порядок
// профилей (common пропускается). Дальше dispatch.js только раздаёт задачу внутри
// этого профиля и не имеет права подменить специализацию.
const rolePack = require('./role_pack');

function patterns(role) {
  const p = rolePack.pack(role);
  return p ? p.routes.map((r) => ({ role, pattern: r, re: safe(r) })).filter((x) => x.re) : [];
}
function safe(pattern) {
  try { return new RegExp(pattern, 'i'); } catch (e) { return null; }
}
function resolve(text) {
  const t = String(text || '').toLowerCase();
  let best = null;
  for (const role of rolePack.all()) {
    for (const item of patterns(role)) {
      const m = item.re.exec(t);
      if (!m) continue;
      const hit = { role: item.role, pattern: item.pattern, span: m[0].length };
      if (!best || hit.span > best.span) best = hit;
    }
  }
  return best;
}

if (require.main === module) {
  const args = process.argv.slice(2).filter((a) => a !== '--json');
  const text = args.join(' ').trim();
  if (!text) { console.log('нужно: node tools/profile_route.js "текст задачи"'); process.exit(2); }
  const r = resolve(text);
  if (args.includes('--json') || process.argv.includes('--json')) {
    console.log(JSON.stringify(r));
    process.exit(r ? 0 : 1);
  }
  console.log(r ? 'профиль: ' + r.role + ' · маршрут «' + r.pattern + '» (' + r.span + ' симв)' : 'профиль не определён: работаю по общим правилам');
  process.exit(r ? 0 : 1);
}

module.exports = { resolve };
