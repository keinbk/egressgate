// Глазки закупщика: человек смотрит лист поставщиков и подтверждает цены.
//
//   node examples/office/review.js --hub /var/lib/egress-office --id 108ДА --show
//   node examples/office/review.js --hub /var/lib/egress-office --id 108ДА \
//        --item "Камера видеонаблюдения LTV-2CNT21-F28" --supplier sup-f --retail 15800 [--our 14000] [--qty 2] [--link url]
//   node examples/office/review.js --hub /var/lib/egress-office --id 108ДА --ready
//
// Лист и решения лежат в файлах хаба: видно, кто, что и когда подтвердил.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
function arg(name, def) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : def; }
function has(name) { return process.argv.includes(name); }
const HUB = arg('--hub', process.env.EGRESSGATE_DATA || '/var/lib/egress-office');
const ID = arg('--id', '');
const FILES = path.join(HUB, 'files');
const env = { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: path.join(HUB, 'certs'), SHARE_DIR: process.env.SHARE_DIR || path.join(HUB, 'share') };

function tool(name, args) {
  try {
    return String(execFileSync(process.execPath, [path.join(ROOT, 'tools', name)].concat(args.map(String)), { cwd: ROOT, encoding: 'utf8', timeout: 120000, env }) || '').trim();
  } catch (e) { return (String(e.stdout || '') + String(e.stderr || '')).trim(); }
}
function readJson(p, def) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return def; } }

if (!ID) { console.log('нужно --id <номер запроса>'); process.exit(2); }
const sheetFile = path.join(FILES, 'check_' + ID + '.json');
const decFile = path.join(FILES, 'decisions_' + ID + '.json');
const list = readJson(path.join(__dirname, 'suppliers.json'), { suppliers: {} });

if (has('--show') || (!arg('--item') && !has('--ready'))) {
  const sheet = readJson(sheetFile, null);
  if (!sheet) { console.log('листа ' + ID + ' нет: закупщик ещё не собрал или всё уже закрыто'); process.exit(0); }
  console.log('на проверку глазами по ' + ID + ' (закупщик):');
  for (const it of sheet.items) {
    console.log('\n• ' + it.name + ' — ' + it.qty + ' ' + (it.unit || ''));
    for (const link of it.links || []) console.log('   ' + link.supplier.padEnd(18) + link.url);
    for (const s of it.seen || []) console.log('   уже смотрели: ' + s.supplier + ' — ' + s.why);
  }
  const dec = readJson(decFile, { picks: [] });
  if (dec.picks.length) {
    console.log('\nподтверждено:');
    for (const p of dec.picks) console.log('  ' + p.item + ' → ' + p.supplier + ' ' + p.retail + ' ₽' + (p.link ? ' · ' + p.link : ''));
  }
  console.log('\nподтвердить: --item "<позиция>" --supplier <id> --retail <цена> [--our <наша>] [--qty N] [--link url]');
  console.log('продолжить: --ready');
  process.exit(0);
}

if (has('--ready')) {
  const dec = readJson(decFile, { picks: [] });
  if (!dec.picks.length) { console.log('решений нет: сначала подтверди цены'); process.exit(2); }
  // возвращаем закупщику работу: он сведёт цены с решениями человека
  const marker = path.join(FILES, 'supplier_result_human.json');
  fs.writeFileSync(marker, JSON.stringify({ supplier: 'человек', request_id: ID, positions: [], missing: [] }, null, 1), 'utf8');
  tool('share.js', ['put', '--to', 'buyer', '--kind', 'supplier_result', '--file', marker, '--from', 'owner', '--name', 'supplier_result_human.json']);
  const taskId = 'eyes-' + ID + '-' + Date.now().toString(36);
  tool('task_lease.js', ['add', '--task-id', taskId, '--profile', 'buyer', '--capabilities', 'price_lookup', '--text', 'свести цены поставщиков', '--idem', taskId]);
  console.log(tool('dispatch.js', ['dispatch', taskId, '--lease-ms', '600000']).split('\n')[0] || 'закупщик получил задачу');
  console.log('дальше: сметчик → менеджер; решения человека подставлены');
  process.exit(0);
}

// одно решение
const item = arg('--item', '');
const supplier = arg('--supplier', '');
const retail = Number(arg('--retail', '0'));
if (!item || !supplier || !retail) { console.log('нужно: --item "<позиция>" --supplier <id> --retail <цена>'); process.exit(2); }
const dec = readJson(decFile, { request_id: ID, picks: [] });
dec.picks = (dec.picks || []).filter((p) => p.item !== item);
dec.picks.push({
  item, supplier, retail,
  our: Number(arg('--our', '0')) || undefined,
  qty: Number(arg('--qty', '1')) || 1,
  unit: arg('--unit', 'шт'),
  link: arg('--link', ''),
  at: new Date().toISOString(),
  by: arg('--by', 'владелец'),
});
fs.writeFileSync(decFile, JSON.stringify(dec, null, 1), 'utf8');
const sname = (list.suppliers[supplier] || {}).name || supplier;
console.log('подтверждено: ' + item + ' → ' + sname + ' ' + retail + ' ₽ (всего решений ' + dec.picks.length + ')');
console.log('когда все позиции закрыты: --ready');
