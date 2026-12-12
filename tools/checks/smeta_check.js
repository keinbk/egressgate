// Проверка сметы (автоматическая): позиции, суммы, договор.
//
//   node tools/checks/smeta_check.js "<файл сметы.json>"
//
// Проверку запускает шлюз при certify, если маршрут её требует. Ошибка — строка
// с ❌ и код 1; шлюз видит ❌ и не выдаёт сертификат.
//
// Что проверяется:
//   1. позиции есть, название/единица/количество на месте, пустых строк нет;
//   2. сумма позиции = количество × цена;
//   3. материалы × индекс 1,1 = материалы с индексом (в смете так и записано);
//   4. себестоимость = материалы с индексом + работы;
//   5. договор = себестоимость × 1,4;
//   6. ИТОГО не меньше договора (меньше — брак).

const fs = require('fs');

const file = process.argv[2];
const problems = [];
const ok = [];

function readJson(path) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch (e) { return null; }
}
function near(a, b) { return typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 0.01; }
function money(n) { return Number(n).toFixed(2); }

if (!file) { console.log('❌ нужен файл сметы'); process.exit(1); }
const smeta = readJson(file);
if (!smeta) { console.log('❌ смета не читается: ' + file); process.exit(1); }

const positions = Array.isArray(smeta.positions) ? smeta.positions : [];
if (!positions.length) problems.push('в смете нет позиций');
for (const [i, p] of positions.entries()) {
  const n = i + 1;
  if (!String(p.name || '').trim()) problems.push('позиция ' + n + ': пустое название');
  if (!String(p.unit || '').trim()) problems.push('позиция ' + n + ': не указана единица');
  if (!(Number(p.qty) > 0)) problems.push('позиция ' + n + ': количество ' + p.qty);
  if (!(Number(p.price) > 0)) problems.push('позиция ' + n + ': цена ' + p.price);
  if (!near(Number(p.sum), Number(p.qty) * Number(p.price))) {
    problems.push('позиция ' + n + ': сумма ' + p.sum + ' ≠ ' + p.qty + ' × ' + p.price);
  }
}
if (positions.length) ok.push('позиций ' + positions.length + ', пустых нет');

const totals = smeta.totals || {};
const materials = positions.filter((p) => p.kind === 'materials').reduce((s, p) => s + Number(p.sum || 0), 0);
const labor = positions.filter((p) => p.kind === 'labor').reduce((s, p) => s + Number(p.sum || 0), 0);

if (!near(Number(totals.materials_raw), materials)) problems.push('материалы: итог ' + totals.materials_raw + ' ≠ сумма позиций ' + money(materials));
if (!near(Number(totals.materials_with_index), materials * 1.1)) problems.push('материалы с индексом ' + totals.materials_with_index + ' ≠ ' + money(materials * 1.1) + ' (×1,1)');
else ok.push('материалы × 1,1 = ' + money(materials * 1.1));
if (!near(Number(totals.labor), labor)) problems.push('работы: итог ' + totals.labor + ' ≠ сумма позиций ' + money(labor));
const cost = Number(totals.materials_with_index || 0) + Number(totals.labor || 0);
if (!near(Number(totals.cost), cost)) problems.push('себестоимость ' + totals.cost + ' ≠ ' + money(cost));
if (!near(Number(totals.contract), cost * 1.4)) problems.push('договор ' + totals.contract + ' ≠ себестоимость × 1,4 = ' + money(cost * 1.4));
else ok.push('договор = себестоимость × 1,4 = ' + money(cost * 1.4));
if (!(Number(totals.total) >= Number(totals.contract))) problems.push('ИТОГО ' + totals.total + ' меньше договора ' + totals.contract);
else ok.push('ИТОГО ' + money(totals.total) + ' не меньше договора');

for (const line of ok) console.log('✅ ' + line);
for (const line of problems) console.log('❌ ' + line);
console.log('смета: ' + (problems.length ? 'проблем ' + problems.length : 'ок'));
process.exit(problems.length ? 1 : 0);
