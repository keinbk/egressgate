// Смета в xlsx по эталонному шаблону: файл читаем обратно и сверяем правила.
//
//   node tests/office_smeta.js
//
// Проверяем на собранном файле (не на возвращённых числах):
//   1. материал заказчику E = L × 1,1, всего F = E × qty;
//   2. K один на всю смету и = (договор − материалы заказчику) / ΣФОТ;
//   3. договор O23 = себестоимость O22 × 1,4 (наценка P23 = 1,4);
//   4. ИТОГО не меньше договора, расхождение не больше 2 ₽;
//   5. примечание A19 — фраза по акту, подписи B23/B24;
//   6. ПНР появляется при K > 3,5 и не появляется при K ≤ 3,5;
//   7. лишняя строка позиций спрятана, подрядчик «Подрядчик 1» берёт свой шаблон.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const { buildSmeta } = require(path.join(ROOT, 'examples', 'office', 'smeta_build.js'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-smeta-'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
const fmt = (n) => Number(n).toLocaleString('ru-RU');
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
// заглушка реквизитов: нули собираем в рантайме, чтобы в коде не лежала строка
// с номером ИНН — иначе публичный репозиторий не пройдёт проверку на утечки
const FAKE_INN = '0'.repeat(10);
const looksPlaceholder = (c1, name) => String(c1 || '').startsWith(name) && String(c1).includes('ИНН') && String(c1).includes(FAKE_INN);

// ── чтение xlsx: zip и лист ────────────────────────────────────────────────
function readZip(buf) {
  let i = buf.length - 22;
  while (i >= 0 && buf.readUInt32LE(i) !== 0x06054b50) i--;
  if (i < 0) throw new Error('не zip');
  const cdOffset = buf.readUInt32LE(i + 16), cdSize = buf.readUInt32LE(i + 12);
  const out = []; let p = cdOffset;
  while (p < cdOffset + cdSize && buf.readUInt32LE(p) === 0x02014b50) {
    const method = buf.readUInt16LE(p + 10), compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(localOff + 26), lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(start, start + compSize);
    out.push({ name, data: method === 0 ? raw : zlib.inflateRawSync(raw) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
const unesc = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function readSmeta(file) {
  const entries = {};
  for (const e of readZip(fs.readFileSync(file))) entries[e.name] = e.data;
  const sheetBuf = entries['xl/worksheets/sheet1.xml'];
  if (!sheetBuf) return null;
  const sheetXml = sheetBuf.toString('utf8');
  const sharedXml = entries['xl/sharedStrings.xml'] ? entries['xl/sharedStrings.xml'].toString('utf8') : '';
  const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unesc([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join('')));
  const cells = {};
  for (const row of sheetXml.matchAll(/<row r="(\d+)"([^>]*)>([\s\S]*?)<\/row>/g)) {
    for (const c of row[3].matchAll(/<c r="([A-Z]{1,2})(\d+)"([^>]*?)(\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = c[1] + c[2];
      const attrs = c[3];
      const inner = c[5] || '';
      const t = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
      const f = (inner.match(/<f>([\s\S]*?)<\/f>/) || [])[1] || '';
      const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      const is = (inner.match(/<is><t[^>]*>([\s\S]*?)<\/t><\/is>/) || [])[1];
      let text;
      if (is !== undefined) text = unesc(is);
      else if (t === 's' && v !== undefined) text = shared[Number(v)];
      else if (t === 'str' && v !== undefined) text = unesc(v);
      cells[ref] = { ref, t, f, text, num: v === undefined ? undefined : Number(v) };
    }
  }
  const rows = {};
  for (const row of sheetXml.matchAll(/<row r="(\d+)"([^>]*)>/g)) rows[row[1]] = row[2];
  return { entries, cells, rows, sheetXml };
}
const num = (doc, ref) => (doc.cells[ref] ? doc.cells[ref].num : undefined);
const str = (doc, ref) => (doc.cells[ref] ? doc.cells[ref].text : undefined);
// позиции идут подряд с 13-й строки; первая пустая строка — конец таблицы
const posRows = (doc) => {
  const out = [];
  for (let row = 13; row < 200; row++) {
    const cell = doc.cells['B' + row];
    if (!cell) continue;
    if (!String(cell.text || '').trim()) break;
    out.push(row);
  }
  return out;
};
const hasPnr = (doc) => posRows(doc).some((row) => /ПНР/i.test(String(str(doc, 'B' + row) || '')));

// ── смета с двумя камерами по 15 800 ───────────────────────────────────────
// реквизиты и имена — обезличенные: репозиторий публичный, настоящие только в company.json
const BASE = {
  request_id: '100ДА',
  object: 'объект А',
  customer: 'УК «Пример»',
  contact: 'Контакт заказчика',
  phone: '(000) 000-00-00',
  contractor: '',
  act_no: '100ДА',
  act_date: '05.12.2026',
  date: '13.12.2026',
  transport: 800,
  items: [{ name: 'Камера видеонаблюдения уличная 4 Мп', unit: 'шт.', qty: 2, material: 15800 }],
};

const file1 = path.join(TMP, 'Смета 100ДА.xlsx');
const calc1 = buildSmeta(BASE, file1);
const doc1 = readSmeta(file1);
check('смета собрана и читается как xlsx', Boolean(doc1) && Object.keys(doc1.entries).length > 10, path.basename(file1) + ', частей ' + (doc1 ? Object.keys(doc1.entries).length : 0));

// шапка
check('шапка: подрядчик Подрядчик 2 с заглушкой ИНН, объект, заказчик, контакт, телефон',
  looksPlaceholder(str(doc1, 'C1'), 'Подрядчик 2') && str(doc1, 'C6') === BASE.object
    && str(doc1, 'C7') === BASE.customer && str(doc1, 'C8') === BASE.contact && str(doc1, 'C9') === BASE.phone,
  'C7 «' + str(doc1, 'C7') + '», C8 «' + str(doc1, 'C8') + '»');

// материалы заказчику
const e13 = num(doc1, 'E13'), l13 = num(doc1, 'L13'), d13 = num(doc1, 'D13'), f13 = num(doc1, 'F13'), j13 = num(doc1, 'J13');
check('материалы заказчику: E = L × 1,1', Math.abs(e13 - r2(l13 * 1.1)) <= 0.005 && e13 === 17380 && j13 === 1.1,
  fmt(e13) + ' ₽ = ' + fmt(l13) + ' × 1,1');
check('всего материала: F = E × qty', Math.abs(f13 - r2(e13 * d13)) <= 0.005 && f13 === 34760,
  fmt(f13) + ' ₽ = ' + fmt(e13) + ' × ' + d13);

// расходники и транспорт
check('расходники = max(500, 2,5 %) в M16, транспорт 800 в O16',
  num(doc1, 'M16') === 869 && num(doc1, 'O16') === 800,
  'M16 ' + fmt(num(doc1, 'M16')) + ' ₽, O16 ' + fmt(num(doc1, 'O16')) + ' ₽');

// себестоимость
const cost1 = num(doc1, 'O22');
check('себестоимость O22 = материалы + ФОТ + расходники + транспорт',
  Math.abs(cost1 - (num(doc1, 'M17') + num(doc1, 'O17') + num(doc1, 'M16') + num(doc1, 'O16'))) <= 0.01 && cost1 === calc1.cost,
  fmt(cost1) + ' ₽');

// договор и наценка
const contract1 = num(doc1, 'O23');
check('договор O23 = себестоимость × 1,4, наценка P23 = 1,4',
  num(doc1, 'P23') === 1.4 && Math.abs(contract1 - r2(cost1 * 1.4)) <= 0.01,
  fmt(contract1) + ' ₽ = ' + fmt(cost1) + ' × 1,4');

// K один на всю смету и по формуле
const kCells = posRows(doc1).map((row) => num(doc1, 'K' + row));
const matClient1 = num(doc1, 'F17'), fot1 = num(doc1, 'O17');
const kFormula = (contract1 - matClient1) / fot1;
check('K один на всю смету', kCells.length >= 2 && kCells.every((k) => k === kCells[0]), 'K = ' + kCells.join(' / '));
check('K = (договор − материалы заказчику) / ΣФОТ, округлён вверх до 4 знаков',
  Math.abs(kCells[0] - kFormula) <= 0.001 && kCells[0] >= kFormula,
  'K ' + kCells[0] + ', по формуле ' + kFormula.toFixed(6));

// ИТОГО
const total1 = num(doc1, 'I17');
check('ИТОГО ≥ договора, расхождение ≤ 2 ₽',
  total1 >= contract1 && total1 - contract1 <= 2,
  'ИТОГО ' + fmt(total1) + ' ₽, договор ' + fmt(contract1) + ' ₽, разница ' + r2(total1 - contract1) + ' ₽');

// примечание и подписи
check('примечание A19 — одна фраза по акту',
  str(doc1, 'A19') === 'Смета составлена по акту дефектации № 100ДА от 05.12.2026.',
  str(doc1, 'A19'));
check('подписи: B23 «Смету составил: Сметчик», B24 «Дата»',
  str(doc1, 'B23') === 'Смету составил: Сметчик' && /^Дата:\s+\d{2}\.\d{2}\.\d{4}$/.test(str(doc1, 'B24') || ''),
  '«' + str(doc1, 'B23') + '» · «' + str(doc1, 'B24') + '»');

// ПНР при K > 3,5
const pnrRow = posRows(doc1).find((row) => /ПНР/i.test(String(str(doc1, 'B' + row) || '')));
check('при K > 3,5 добавлена строка ПНР: 1 комплект, ФОТ 1400, материала нет',
  calc1.pnr === true && kCells[0] > 3.5 && Boolean(pnrRow)
    && num(doc1, 'D' + pnrRow) === 1 && num(doc1, 'N' + pnrRow) === 1400 && num(doc1, 'L' + pnrRow) === 0,
  pnrRow ? 'строка ' + pnrRow + ', K ' + kCells[0] : 'строки нет');

// числа, которые вернул сборщик, и то, что в листе — одно и то же
check('возвращённые числа совпадают с листом',
  calc1.matClient === matClient1 && calc1.works === num(doc1, 'H17') && calc1.total === total1
    && calc1.contract === contract1 && calc1.cost === cost1 && calc1.k === kCells[0],
  'договор ' + fmt(calc1.contract) + ' ₽, ИТОГО ' + fmt(calc1.total) + ' ₽, K ' + calc1.k);
check('маржа O25 = договор − себестоимость',
  Math.abs(num(doc1, 'O25') - (contract1 - cost1)) <= 0.02,
  'O25 ' + fmt(num(doc1, 'O25')) + ' ₽, по разнице ' + fmt(r2(contract1 - cost1)) + ' ₽');

// ── второй прогон: большой ФОТ, K ≤ 3,5 — ПНР не нужна ─────────────────────
const spec2 = JSON.parse(JSON.stringify(BASE));
spec2.items[0].fot = 4000;
const file2 = path.join(TMP, 'Смета 100ДА (большой ФОТ).xlsx');
const calc2 = buildSmeta(spec2, file2);
const doc2 = readSmeta(file2);
const rows2 = posRows(doc2);
const contract2 = num(doc2, 'O23'), cost2 = num(doc2, 'O22'), total2 = num(doc2, 'I17');
const k2 = num(doc2, 'K13');
const kFormula2 = (contract2 - num(doc2, 'F17')) / num(doc2, 'O17');
check('при большом ФОТ K ≤ 3,5 — строки ПНР нет', calc2.pnr === false && k2 <= 3.5 && !hasPnr(doc2),
  'K ' + k2 + ' ≤ 3,5, позиций в смете: ' + rows2.length);
check('второй прогон: в смете одна позиция, строки 14–15 спрятаны',
  rows2.length === 1 && rows2[0] === 13
    && /\bhidden="1"/.test(doc2.rows['14'] || '') && /\bhidden="1"/.test(doc2.rows['15'] || ''),
  'позиция ' + rows2.join(', ') + ', лишние строки скрыты');
check('второй прогон: E = L × 1,1, договор = себестоимость × 1,4',
  Math.abs(num(doc2, 'E13') - r2(num(doc2, 'L13') * 1.1)) <= 0.005
    && Math.abs(contract2 - r2(cost2 * 1.4)) <= 0.01,
  'E13 ' + fmt(num(doc2, 'E13')) + ' ₽, договор ' + fmt(contract2) + ' ₽');
check('второй прогон: K по формуле, ИТОГО ≥ договора (≤ 2 ₽)',
  Math.abs(k2 - kFormula2) <= 0.001 && k2 >= kFormula2 && total2 >= contract2 && total2 - contract2 <= 2,
  'K ' + k2 + ', ИТОГО ' + fmt(total2) + ' ₽ против договора ' + fmt(contract2) + ' ₽');

// ── подрядчик «Подрядчик 1» — его шаблон ────────────────────────────────────────
const spec3 = JSON.parse(JSON.stringify(BASE));
spec3.contractor = 'Подрядчик 1';
const file3 = path.join(TMP, 'Смета contractor-a.xlsx');
buildSmeta(spec3, file3);
const doc3 = readSmeta(file3);
check('подрядчик «Подрядчик 1» → шаблон подрядчика 1',
  Boolean(doc3) && looksPlaceholder(str(doc3, 'C1'), 'Подрядчик 1') && !/Подрядчик 2/.test(str(doc3, 'C1') || ''),
  (str(doc3, 'C1') || '').split('\n')[0]);

const okAll = results.every(Boolean);
console.log('\nсмета с двумя камерами по 15 800 ₽:');
console.log('  материалы заказчику ' + fmt(calc1.matClient) + ' ₽ · ФОТ ' + fmt(calc1.fot) + ' ₽ · себестоимость ' + fmt(calc1.cost) + ' ₽');
console.log('  договор ' + fmt(calc1.contract) + ' ₽ · ИТОГО ' + fmt(calc1.total) + ' ₽ · K ' + calc1.k + (calc1.pnr ? ' (с ПНР)' : ''));
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) { console.log('каталог прогона: ' + TMP); process.exit(1); }
fs.rmSync(TMP, { recursive: true, force: true });
console.log('смета xlsx: шаблон, наценка 1,4, K расчётный, ПНР при K > 3,5, примечание и подписи');
