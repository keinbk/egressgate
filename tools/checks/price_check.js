// Проверка цен: у каждой цены должны быть источник и дата.
//
//   node tools/checks/price_check.js <файл-цен>
//
// Формат: JSON { "prices": [{ "name": "...", "price": 123, "source": "...", "date": "..." }] }
// или текст, где рядом с ценой указаны источник и дата. Пустой/голый список цен — FAIL.

const fs = require('fs');

const file = process.argv[2] || '';
let raw = '';
try { raw = fs.readFileSync(file, 'utf8').trim(); } catch (e) { console.log('FAIL: файл цен не читается'); process.exit(1); }
if (!raw) { console.log('FAIL: файл цен пуст'); process.exit(1); }

let data = null;
try { data = JSON.parse(raw); } catch (e) {}

if (data && Array.isArray(data.prices)) {
  if (!data.prices.length) { console.log('FAIL: цен нет'); process.exit(1); }
  const bad = data.prices.filter((p) => !p || !/source|источник|url|ссылка/i.test(JSON.stringify(p)) || !/date|дата/i.test(JSON.stringify(p)));
  if (bad.length) { console.log('FAIL: у ' + bad.length + ' цен нет источника или даты'); process.exit(1); }
  console.log('OK: цен ' + data.prices.length + ', источник и дата есть у каждой');
} else {
  const hasPrice = /\d/.test(raw);
  const hasSource = /source|источник|url|ссылка|https?:\/\//i.test(raw);
  const hasDate = /date|дата|\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2}/i.test(raw);
  if (!hasPrice) { console.log('FAIL: в файле нет цены'); process.exit(1); }
  if (!hasSource) { console.log('FAIL: у цен нет источника'); process.exit(1); }
  if (!hasDate) { console.log('FAIL: у цен нет даты'); process.exit(1); }
  console.log('OK: цена, источник и дата есть');
}
