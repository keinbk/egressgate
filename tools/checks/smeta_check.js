// Проверка сметы (автоматическая): позиции, себестоимость, договор, розница, фото.
//
//   node tools/checks/smeta_check.js "<файл сметы.json>"
//
// Проверку запускает шлюз при certify. Ошибка — строка с ❌ и код 1.
//
// Смета сметчика несёт две цены на позицию: себестоимость (`cost`) и розничную
// (`price`). Это честно: закупщик и владелец видят, из чего сложился договор,
// заказчику уходит КП без колонки себестоимости (это проверяет kp_check.js).
//
// Что проверяется:
//   1. позиции есть, название/единица/количество на месте, пустых строк нет;
//   2. сумма = количество × розничная цена; себестоимость позиции = количество × cost;
//   3. материалы (себестоимость) и работы сходятся с итогами;
//   4. себестоимость = материалы + работы, договор = себестоимость × 1,4;
//   5. итог (розница) не меньше договора и равен сумме позиций;
//   6. файлы фото, перечисленные в смете, существуют рядом со сметой.

const fs = require('fs');
const path = require('path');

const file = process.argv[2];
const problems = [];
const ok = [];

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } }
function near(a, b) { return Math.abs(Number(a) - Number(b)) < 0.01; }
function money(n) { return Number(n).toFixed(2); }

if (!file) { console.log('❌ нужен файл сметы'); process.exit(1); }
const smeta = readJson(file);
if (!smeta) { console.log('❌ смета не читается: ' + file); process.exit(1); }

const positions = Array.isArray(smeta.positions) ? smeta.positions : [];
if (!positions.length) problems.push('в смете нет позиций');
let sumRetail = 0;
let sumCost = 0;
for (const [i, p] of positions.entries()) {
  const n = i + 1;
  if (!String(p.name || '').trim()) problems.push('позиция ' + n + ': пустое название');
  if (!String(p.unit || '').trim()) problems.push('позиция ' + n + ': не указана единица');
  if (!(Number(p.qty) > 0)) problems.push('позиция ' + n + ': количество ' + p.qty);
  if (!(Number(p.price) > 0)) problems.push('позиция ' + n + ': розничная цена ' + p.price);
  if (!near(p.sum, Number(p.qty) * Number(p.price))) {
    problems.push('позиция ' + n + ': сумма ' + p.sum + ' ≠ ' + p.qty + ' × ' + p.price);
  }
  if (p.cost != null) {
    if (!(Number(p.cost) > 0)) problems.push('позиция ' + n + ': себестоимость ' + p.cost);
    if (!near(p.cost_sum, Number(p.qty) * Number(p.cost))) {
      problems.push('позиция ' + n + ': себестоимость позиции ' + p.cost_sum + ' ≠ ' + p.qty + ' × ' + p.cost);
    }
    sumCost += Number(p.cost_sum || 0);
  }
  sumRetail += Number(p.sum || 0);
}
if (positions.length) ok.push('позиций ' + positions.length + ', пустых нет');

const totals = smeta.totals || {};
const materialsCost = positions.filter((p) => p.kind === 'materials').reduce((s, p) => s + Number(p.cost_sum || 0), 0);
const laborCost = positions.filter((p) => p.kind === 'labor').reduce((s, p) => s + Number(p.cost_sum || 0), 0);

if (!near(totals.materials_raw, materialsCost)) problems.push('материалы (себестоимость) ' + totals.materials_raw + ' ≠ сумма позиций ' + money(materialsCost));
else ok.push('материалы по себестоимости: ' + money(materialsCost));
if (!near(totals.labor, laborCost)) problems.push('работы ' + totals.labor + ' ≠ сумма позиций ' + money(laborCost));
const cost = Number(totals.materials_raw || 0) + Number(totals.labor || 0);
if (!near(totals.cost, cost)) problems.push('себестоимость ' + totals.cost + ' ≠ ' + money(cost));
if (!near(totals.contract, cost * 1.4)) problems.push('договор ' + totals.contract + ' ≠ себестоимость × 1,4 = ' + money(cost * 1.4));
else ok.push('договор = себестоимость × 1,4 = ' + money(cost * 1.4));
if (!(Number(totals.total) >= Number(totals.contract))) problems.push('итог ' + totals.total + ' меньше договора ' + totals.contract);
if (!near(totals.total, sumRetail)) problems.push('итог ' + totals.total + ' ≠ сумма розничных сумм ' + money(sumRetail));
else ok.push('итог по розничным ценам: ' + money(sumRetail));

const photos = Array.isArray(smeta.photos) ? smeta.photos : [];
const dir = path.dirname(path.resolve(file));
for (const rel of photos) {
  const p = path.join(dir, String(rel));
  if (!fs.existsSync(p)) problems.push('фото не найдено: ' + rel);
}
if (photos.length && !problems.some((x) => x.includes('фото не найдено'))) ok.push('фото на месте: ' + photos.length);

for (const line of ok) console.log('✅ ' + line);
for (const line of problems) console.log('❌ ' + line);
console.log('смета: ' + (problems.length ? 'проблем ' + problems.length : 'ок'));
process.exit(problems.length ? 1 : 0);
