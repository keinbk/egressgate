// Клиентский документ (КП): розничные цены и ни одной нашей внутренней цифры.
//
//   node tools/checks/kp_check.js "<файл КП.json>"
//
// Проверку запускает шлюз при certify. Ошибка — ❌ и код 1.
//
// Что проверяется:
//   1. в документе нет внутренних полей: себестоимость, наценка, скидка,
//      закупочная цена, маржа — ни в позициях, ни в итогах;
//   2. документ не помечен как внутренний (internal: true) — такие наружу нельзя;
//   3. у каждой позиции есть розничная цена и сумма, итог сходится.
//
// Смысл: закупщик делает для нас внутреннюю смету с нашими ценами и скидками,
// а заказчику уходит КП, где этих чисел нет. Проверка ловит случай, когда
// правую часть «забыли убрать».

const fs = require('fs');
const path = require('path');

const file = process.argv[2];
if (!file) { console.log('❌ нужен файл КП'); process.exit(1); }
if (!fs.existsSync(file)) { console.log('❌ файла нет: ' + file); process.exit(1); }

let doc;
try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.log('❌ КП не читается как JSON'); process.exit(1); }

const INTERNAL_KEYS = ['cost', 'cost_price', 'purchase', 'purchase_price', 'margin', 'discount', 'discounts', 'contract', 'markup', 'supplier_price', 'internal_cost'];
const problems = [];
const ok = [];

function walk(obj, where) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach((v, i) => walk(v, where + '[' + i + ']')); return; }
  for (const [k, v] of Object.entries(obj)) {
    if (INTERNAL_KEYS.includes(String(k).toLowerCase())) {
      problems.push('внутреннее поле «' + k + '» в ' + where);
    }
    walk(v, where + '.' + k);
  }
}

if (doc.internal === true) problems.push('документ помечен как внутренний — наружу нельзя');
walk(doc.positions || [], 'positions');
walk(doc.totals || {}, 'totals');

const positions = Array.isArray(doc.positions) ? doc.positions : [];
if (!positions.length) problems.push('в КП нет позиций');
let sum = 0;
for (const [i, p] of positions.entries()) {
  const price = Number(p.price != null ? p.price : p.retail);
  const qty = Number(p.qty);
  const s = Number(p.sum);
  if (!(qty > 0)) problems.push('позиция ' + (i + 1) + ': количество ' + p.qty);
  if (!(price > 0)) problems.push('позиция ' + (i + 1) + ': нет розничной цены');
  if (!(Math.abs(s - qty * price) < 0.01)) problems.push('позиция ' + (i + 1) + ': сумма ' + s + ' ≠ ' + qty + ' × ' + price);
  sum += s;
}
if (positions.length) ok.push('позиций ' + positions.length + ', розничные цены на месте');

const total = Number((doc.totals || {}).total);
if (!(total > 0)) problems.push('в КП нет итога');
else if (Math.abs(total - sum) > 0.01) problems.push('итог ' + total + ' ≠ сумма позиций ' + sum.toFixed(2));
else ok.push('итог сходится: ' + total.toFixed(2));

for (const line of ok) console.log('✅ ' + line);
for (const line of problems) console.log('❌ ' + line);
console.log('КП: ' + (problems.length ? 'проблем ' + problems.length : 'чисто, внутренних цифр нет'));
process.exit(problems.length ? 1 : 0);
