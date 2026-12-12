// Сверка сметы с актом (автоматическая): всё, что в смете, должно быть в акте.
//
//   node tools/checks/smeta_act_check.js "<файл сметы.json>"
//
// Акт ищется рядом со сметой: akt.txt / акт.txt / akt*.txt. Проверяем, что каждая
// позиция сметы упомянута в акте: иначе в смету могло попасть оборудование,
// которого в акте нет (фантомная позиция).
//
// Ошибка — ❌ и код 1. Предупреждение (акт найден, но слово не совпало) — тоже ❌:
// лучше остановить выпуск и посмотреть глазами, чем отправить лишнее.

const fs = require('fs');
const path = require('path');

const file = process.argv[2];
if (!file) { console.log('❌ нужен файл сметы'); process.exit(1); }
if (!fs.existsSync(file)) { console.log('❌ сметы нет: ' + file); process.exit(1); }

let smeta;
try { smeta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.log('❌ смета не читается'); process.exit(1); }

function normalize(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const dir = path.dirname(path.resolve(file));
let actFile = '';
for (const name of fs.readdirSync(dir)) {
  const lower = name.toLowerCase();
  if (!/\.(txt|md)$/.test(lower)) continue;
  if (/^(akt|акт)/.test(lower)) { actFile = path.join(dir, name); break; }
}
if (!actFile) {
  console.log('❌ акт не найден рядом со сметой (akt.txt / акт.txt) — сверять не с чем');
  process.exit(1);
}
const actText = normalize(fs.readFileSync(actFile, 'utf8'));

const positions = Array.isArray(smeta.positions) ? smeta.positions : [];
if (!positions.length) { console.log('❌ в смете нет позиций'); process.exit(1); }

let missing = 0;
for (const [i, p] of positions.entries()) {
  if (p.not_in_act) continue; // расходники и транспорт по определению не из акта
  const words = normalize(p.name).split(' ').filter((w) => w.length >= 4);
  const found = words.length
    ? words.some((w) => actText.includes(w))
    : actText.includes(normalize(p.name));
  if (!found) {
    missing += 1;
    console.log('❌ позиция ' + (i + 1) + ': «' + p.name + '» в акте не найдена');
  }
}
if (!missing) console.log('✅ все позиции сметы есть в акте (' + positions.length + ')');
console.log('акт: ' + path.basename(actFile) + ' · смета: ' + path.basename(file));
process.exit(missing ? 1 : 0);
