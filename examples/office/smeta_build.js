// Смета в xlsx по эталонному шаблону — без внешних зависимостей.
//
//   const { buildSmeta } = require('./smeta_build');
//   const calc = buildSmeta(spec, 'Смета 214-Н.xlsx');
//
// spec: { request_id, object, customer, contact, phone, contractor, act_no, act_date,
//         author, date, transport, items: [{ name, unit, qty, fot, material }] }
//   material — розница поставщика за единицу (заказчику = розница × 1,1);
//   fot      — ФОТ за единицу; не задан — берём ставку по ключевому слову из rates.json.
//
// Возвращает числа сметы:
//   { matClient, works, cost, contract, k, margin, consumables, transport, total, fot, pnr }
//
// Правила расчёта:
//   материалы заказчику   E = L × 1,1, F = E × qty
//   работы                G = N × K, H = G × qty, K один на всю смету
//   себестоимость         Σ(L×qty) + ΣФОТ + расходники + транспорт (O22)
//   расходники            max(500, 2,5 % материалов заказчику) — M16
//   транспорт             800 ₽ одной поездкой — O16
//   договор               себестоимость × 1,4 (P23), ИТОГО ≥ договора
//   K                     ceil4((договор − материалы заказчику) / ΣФОТ)
//   ПНР                   если по оборудованию K > 3,5 — отдельная строка:
//                         1 комплект, ФОТ 1400, материала нет; потом пересчёт целиком
//
// Шаблон: «Подрядчик 1» → templates/smeta_contractor_a.xlsx, иначе templates/smeta_contractor_b.xlsx.
// Разметка та же, что в эталоне: позиции с 13-й строки (в шаблоне 3 строки — лишние
// прячем hidden, недостающие вставляем копией строки позиции), расходники M16/O16,
// ИТОГО F17/H17/I17/M17/O17, себестоимость O22, договор O23, маржа O24/O25,
// наценка P23, примечание A19, подписи B23/B24, шапка C1/C5–C9.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const TEMPLATES = path.join(__dirname, 'templates');
const RATES_FILE = path.join(__dirname, 'rates.json');
const COMPANY_FILE = path.join(__dirname, 'company.json');

const MARKUP = 1.4;          // наценка: договор = себестоимость × 1,4
const MAT_MARKUP = 1.1;      // материал заказчику = розница поставщика × 1,1
const CONSUM_MIN = 500;      // расходники не меньше 500 ₽
const CONSUM_PCT = 0.025;    // ... и не меньше 2,5 % материалов заказчику
const TRANSPORT_DEFAULT = 800; // одна поездка
const PNR_LIMIT = 3.5;       // K по оборудованию выше — добавляем строку ПНР
const PNR_FOT = 1400;        // ФОТ ПНР за комплект (за все камеры)

// Реквизиты подрядчика в публичный репозиторий не кладём: настоящие приходят файлом
// company.json (его нет в git), без файла — обезличенные заглушки. Телефон-заглушка
// без «+7»: блокирующая проверка tools/leak_check.js считает утечкой любой номер
// в формате +7 (…) … …, а заглушка не должна её валить.
const COMPANY_DEFAULT = {
  contractor_a: {
    name: 'Подрядчик 1', inn: '0000000000', ogrn: '0000000000000', kpp: '000000000',
    address: 'адрес подрядчика', phone: '(000) 000-00-00', mail: '',
  },
  contractor_b: {
    name: 'Подрядчик 2', inn: '0000000000', ogrn: '0000000000000', kpp: '000000000',
    address: 'адрес подрядчика', phone: '(000) 000-00-00', mail: '',
  },
};

let companyCache = null;
// company.json: { "contractor_a": {name, inn, ogrn, kpp, address, phone, mail}, "contractor_b": {...} }
function loadCompany() {
  if (companyCache) return companyCache;
  let data = {};
  try { data = JSON.parse(fs.readFileSync(COMPANY_FILE, 'utf8').replace(/^\uFEFF/, '')) || {}; } catch (e) { data = {}; }
  const out = {};
  for (const kind of Object.keys(COMPANY_DEFAULT)) {
    const d = COMPANY_DEFAULT[kind];
    const c = data && typeof data[kind] === 'object' && data[kind] ? data[kind] : {};
    out[kind] = {
      name: c.name || d.name,
      inn: c.inn || d.inn,
      ogrn: c.ogrn || d.ogrn,
      kpp: c.kpp || d.kpp,
      address: c.address || d.address,
      phone: c.phone || d.phone,
      mail: c.mail || d.mail,
    };
  }
  companyCache = out;
  return out;
}

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const r4 = (n) => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
// округление вверх до 4 знаков: ИТОГО не должно оказаться меньше договора
const ceil4 = (n) => Math.ceil((Number(n) - 1e-12) * 10000) / 10000;
const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const norm = (s) => String(s).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

// ── ставки ФОТ по ключевому слову ──────────────────────────────────────────
let ratesCache = null;
function loadRates() {
  if (ratesCache) return ratesCache;
  let rates = {};
  try { rates = JSON.parse(fs.readFileSync(RATES_FILE, 'utf8').replace(/^\uFEFF/, '')) || {}; } catch (e) { rates = {}; }
  ratesCache = rates;
  return rates;
}

// «камера» в ставке должно находить и «камеры», и «камер»: сверяем по основе слова,
// иначе множественное число из акта остаётся без работ
function rateStem(key) {
  const k = norm(key);
  return /[аеиоуыэюя]$/.test(k) ? k.slice(0, -1) : k;
}

function rateKeyFor(name) {
  const n = norm(name);
  let best = '';
  for (const key of Object.keys(loadRates())) {
    const k = norm(key);
    if (!k) continue;
    if ((n.includes(k) || n.includes(rateStem(k))) && k.length > best.length) best = k;
  }
  return best;
}

// ФОТ позиции по ставке; нет ставки — 0, позиция всё равно идёт в смету
function fotByRate(name) {
  const key = rateKeyFor(name);
  return key ? r2(Number(loadRates()[key]) || 0) : 0;
}

// ── zip без зависимостей ───────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
// в Node 18 zlib.crc32 ещё нет — считаем сами
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function readZip(buf) {
  let i = buf.length - 22;
  while (i >= 0 && buf.readUInt32LE(i) !== 0x06054b50) i--;
  if (i < 0) throw new Error('это не zip/xlsx: не найден конец оглавления');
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
    out.push({ name, method, data: method === 0 ? raw : zlib.inflateRawSync(raw) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function zip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = e.data;
    const crc = crc32(data);
    const comp = zlib.deflateRawSync(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8); lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    local.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([Buffer.concat(local), cd, end]);
}

// ── строки листа ───────────────────────────────────────────────────────────
// В шаблоне три строки позиций (13–15). Если позиций больше — вставляем копии
// последней строки и сдвигаем всё, что ниже (так же, как в рабочей сборке смет).
const TEMPLATE_LAST_ITEM = 15;

function remapCellRefs(body, newRow, mapRow) {
  return body.replace(/<c r="([A-Z]{1,2})\d+"([^>]*?)(\/>|>([\s\S]*?)<\/c>)/g, (all, col, attrs, tail, inner) => {
    const ref = col + newRow;
    if (tail === '/>') return '<c r="' + ref + '"' + attrs + '/>';
    const fixed = String(inner).replace(/<f>([\s\S]*?)<\/f>/g, (m, f) => '<f>' + f.replace(/\$?([A-Z]{1,2})\$?(\d{1,3})/g, (mm, c, r) => c + mapRow(Number(r))) + '</f>');
    return '<c r="' + ref + '"' + attrs + '>' + fixed + '</c>';
  });
}

function cloneRow(body, newRow) {
  // в новой строке оставляем оформление: значения и формулы заполним сами
  return body.replace(/<c r="([A-Z]{1,2})\d+"([^>]*?)(\/>|>([\s\S]*?)<\/c>)/g, (all, col, attrs) => {
    const clean = String(attrs).replace(/\s+t="[^"]*"/g, '');
    return '<c r="' + col + newRow + '"' + clean + '/>';
  });
}

function expandRows(sheet, delta) {
  if (!delta) return sheet;
  const rows = [...sheet.matchAll(/<row r="(\d+)"([^>]*)>([\s\S]*?)<\/row>/g)].map((m) => ({
    num: Number(m[1]), attrs: m[2], body: m[3],
  }));
  const mapRow = (n) => (n > TEMPLATE_LAST_ITEM ? n + delta : n);
  const out = [];
  for (const row of rows) {
    if (row.num < TEMPLATE_LAST_ITEM) { out.push(row); continue; }
    if (row.num === TEMPLATE_LAST_ITEM) {
      out.push(row);
      for (let d = 1; d <= delta; d++) {
        out.push({ num: row.num + d, attrs: row.attrs, body: cloneRow(row.body, row.num + d) });
      }
      continue;
    }
    out.push({ num: row.num + delta, attrs: row.attrs, body: remapCellRefs(row.body, row.num + delta, mapRow) });
  }
  const data = '<sheetData>' + out.map((r) => '<row r="' + r.num + '"' + r.attrs + '>' + r.body + '</row>').join('') + '</sheetData>';
  let grown = sheet.replace(/<sheetData>[\s\S]*?<\/sheetData>/, () => data);

  // объединения: кто ниже вставки — сдвигается, накрывающие её — растягиваются
  grown = grown.replace(/(<mergeCells[^>]*>)([\s\S]*?)(<\/mergeCells>)/, (m, open, body, close) => {
    const fixed = body.replace(/ref="([A-Z]{1,2}\d+):([A-Z]{1,2}\d+)"/g, (mm, a, b) => {
      const na = mapRow(Number(a.replace(/[A-Z]/g, '')));
      const nb = mapRow(Number(b.replace(/[A-Z]/g, '')));
      return 'ref="' + a.replace(/\d+/, na) + ':' + b.replace(/\d+/, nb) + '"';
    });
    return open + fixed + close;
  });

  // область листа должна включать новые строки, иначе читатель их обрежет
  grown = grown.replace(/<dimension ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/, (m, c1, r1, c2, r2v) => {
    return '<dimension ref="' + c1 + r1 + ':' + c2 + (Number(r2v) + delta) + '"';
  });
  return grown;
}

// ── расчёт ─────────────────────────────────────────────────────────────────
function resolveItems(spec) {
  return (spec.items || []).map((it) => {
    const qty = it.qty === undefined || it.qty === null || it.qty === '' ? 1 : Number(it.qty);
    const material = r2(Number(it.material) || 0);
    const given = it.fot !== undefined && it.fot !== null && it.fot !== '';
    return {
      name: String(it.name == null ? '' : it.name),
      unit: it.unit ? String(it.unit) : 'шт.',
      qty: qty > 0 ? qty : 1,
      fot: given ? r2(Number(it.fot) || 0) : fotByRate(it.name),
      material,
    };
  });
}

function transportOf(spec) {
  const t = spec.transport;
  return t === undefined || t === null || t === '' ? TRANSPORT_DEFAULT : r2(Number(t) || 0);
}

// суммы по позициям при данном наборе и коэффициенте K
function calcRows(items, k) {
  let matClient = 0, works = 0, materialCost = 0, fot = 0;
  for (const it of items) {
    const e = r2(it.material * MAT_MARKUP);       // E: розница × 1,1
    const f = r2(e * it.qty);                     // F: E × qty
    const g = r2(it.fot * k);                     // G: ФОТ × K
    const h = r2(g * it.qty);                     // H: G × qty
    matClient = r2(matClient + f);
    works = r2(works + h);
    materialCost = r2(materialCost + r2(it.material * it.qty));
    fot = r2(fot + r2(it.fot * it.qty));
  }
  return { matClient, works, materialCost, fot };
}

function consumablesFor(matClient) {
  return r2(Math.max(CONSUM_MIN, r2(matClient * CONSUM_PCT)));
}

function totalsFor(items, spec, k) {
  const s = calcRows(items, k);
  const consumables = consumablesFor(s.matClient);
  const transport = transportOf(spec);
  const cost = r2(s.materialCost + s.fot + consumables + transport);
  const contract = r2(cost * MARKUP);
  return { ...s, consumables, transport, cost, contract };
}

function noteFor(spec) {
  const no = String(spec.act_no || '').trim();
  const date = String(spec.act_date || '').trim();
  if (!no) return 'Смета составлена по акту дефектации.';
  return 'Смета составлена по акту дефектации № ' + no + (date ? ' от ' + date : '') + '.';
}

function headerFor(contractor, spec) {
  const companies = loadCompany();
  const text = String(contractor || '').trim();
  const kind = text === companies.contractor_a.name || /подрядчик\s*1|contractor[_-]?a/i.test(text)
    ? 'contractor_a' : 'contractor_b';
  const c = companies[kind];
  const full = spec.companyFull || (
    (spec.contractor || c.name) +
    ' ИНН: ' + (spec.inn || c.inn) +
    ' ОГРН: ' + (spec.ogrn || c.ogrn) +
    ' КПП: ' + (spec.kpp || c.kpp) + '\n' +
    (spec.address || c.address) + '\n' +
    'Телефон: ' + (spec.companyPhone || c.phone) +
    (c.mail ? '  E-mail: ' + (spec.companyMail || c.mail) : '')
  );
  return { kind, template: path.join(TEMPLATES, kind === 'contractor_a' ? 'smeta_contractor_a.xlsx' : 'smeta_contractor_b.xlsx'), full };
}

// ── сборка файла ───────────────────────────────────────────────────────────
function buildSmeta(spec, outPath) {
  if (!spec || typeof spec !== 'object') throw new Error('нет спеки сметы');
  if (!outPath) throw new Error('не указан файл, куда писать смету');
  const baseItems = resolveItems(spec);
  if (!baseItems.length) throw new Error('в спеке нет позиций (items)');

  // 1. предварительный расчёт: нужна ли строка ПНР
  const pre = totalsFor(baseItems, spec, 0);
  const preK = pre.fot > 0 ? (pre.contract - pre.matClient) / pre.fot : Infinity;
  let items = baseItems;
  let pnr = false;
  const hasPnrRow = baseItems.some((it) => /пнр/i.test(it.name));
  if (preK > PNR_LIMIT && !hasPnrRow) {
    // оборудование/материалы без работ: K улетает выше 3,5 — добавляем пусконаладку
    const pnrRate = fotByRate('пнр') || PNR_FOT;
    items = baseItems.concat([{
      name: 'ПНР: пусконаладочные работы, комплект (все камеры)',
      unit: 'компл.', qty: 1, fot: pnrRate, material: 0,
    }]);
    pnr = true;
  }

  // 2. один K на всю смету: округляем вверх до 4 знаков и поднимаем, пока
  // ИТОГО не дотянет до договора (округления по строкам съедают копейки)
  const base = totalsFor(items, spec, 0);
  if (!(base.fot > 0)) throw new Error('нечем считать K: ФОТ по всем позициям нулевой');
  let k = ceil4((base.contract - base.matClient) / base.fot);
  if (!isFinite(k) || k < 0) k = 0;
  let total = r2(base.matClient + calcRows(items, k).works);
  let guard = 0;
  while (total < base.contract - 0.005 && guard < 10000) {
    k = r4(k + 0.0001);
    total = r2(base.matClient + calcRows(items, k).works);
    guard++;
  }

  const s = calcRows(items, k);
  const totals = totalsFor(items, spec, k);
  const marginPct = totals.contract ? r2(1 - totals.cost / totals.contract) : 0;
  const margin = r2(totals.contract - totals.cost);
  const totalSum = r2(s.matClient + s.works);

  // 3. шаблон: подрядчик 1 или подрядчик 2
  const head = headerFor(spec.contractor, spec);
  let template = head.template;
  if (!fs.existsSync(template)) {
    const alt = path.join(TEMPLATES, 'smeta_contractor_b.xlsx');
    if (!fs.existsSync(alt)) throw new Error('нет шаблона сметы в ' + TEMPLATES);
    template = alt;
  }

  // 4. правим лист
  const entries = readZip(fs.readFileSync(template));
  const sheetEntry = entries.find((e) => e.name === 'xl/worksheets/sheet1.xml');
  if (!sheetEntry) throw new Error('в шаблоне нет листа xl/worksheets/sheet1.xml');
  const TL = Math.max(items.length, 3);            // строк под позиции
  const SH = TL - 3;                                // сдвиг разметки
  const R = (n) => n + SH;                          // строка шаблона → строка листа
  let sheet = expandRows(sheetEntry.data.toString('utf8'), SH);

  // ячейка: сохраняем оформление шаблона, меняем только значение и формулу
  function setCell(addr, value, formula) {
    const re = new RegExp('<c r="' + addr + '"([^>]*?)(/>|>([\\s\\S]*?)</c>)');
    const m = sheet.match(re);
    let attr = '';
    if (m) {
      const sm = m[1].match(/\bs="(\d+)"/);
      if (sm) attr = ' s="' + sm[1] + '"';
    }
    let inner;
    if (typeof value === 'string') {
      attr += ' t="inlineStr"';
      inner = '<is><t xml:space="preserve">' + escXml(value) + '</t></is>';
    } else {
      inner = (formula ? '<f>' + formula + '</f>' : '') + '<v>' + value + '</v>';
    }
    const cell = '<c r="' + addr + '"' + attr + '>' + inner + '</c>';
    if (m) { sheet = sheet.replace(re, () => cell); return; }
    // ячейки в шаблоне нет — вставляем в строку по порядку колонок
    const rowNum = addr.replace(/[A-Z]+/, '');
    const col = addr.replace(/\d+/, '');
    const colIdx = col.split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0);
    const rowRe = new RegExp('<row r="' + rowNum + '"([^>]*)>([\\s\\S]*?)</row>');
    const rm = sheet.match(rowRe);
    if (!rm) throw new Error('нет строки ' + rowNum + ' для ячейки ' + addr);
    const cells = [...rm[2].matchAll(/<c r="([A-Z]+)\d+"/g)].map((c) => c[1]);
    let insertBefore = null;
    for (const c of cells) {
      const ci = c.split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0);
      if (ci > colIdx) { insertBefore = c; break; }
    }
    let body = rm[2];
    if (insertBefore) body = body.replace(new RegExp('(<c r="' + insertBefore + '")'), () => cell + '<c r="' + insertBefore + '"');
    else body = body + cell;
    sheet = sheet.replace(rowRe, () => '<row r="' + rowNum + '"' + rm[1] + '>' + body + '</row>');
  }

  // позиции: строка 13 и дальше; лишние строки шаблона чистим и прячем
  items.forEach((it, idx) => {
    const row = 13 + idx;
    const e = r2(it.material * MAT_MARKUP);
    const f = r2(e * it.qty);
    const g = r2(it.fot * k);
    const h = r2(g * it.qty);
    setCell('A' + row, idx + 1);
    setCell('B' + row, it.name);
    setCell('C' + row, it.unit);
    setCell('D' + row, it.qty, null);
    setCell('E' + row, e, 'L' + row + '*J' + row);
    setCell('F' + row, f, 'E' + row + '*D' + row);
    setCell('G' + row, g, 'N' + row + '*K' + row);
    setCell('H' + row, h, 'G' + row + '*D' + row);
    setCell('I' + row, r2(f + h), 'H' + row + '+F' + row);
    setCell('J' + row, MAT_MARKUP, null);
    setCell('K' + row, k, null);
    setCell('L' + row, it.material, null);
    setCell('M' + row, r2(it.material * it.qty), 'L' + row + '*D' + row);
    setCell('N' + row, it.fot, null);
    setCell('O' + row, r2(it.fot * it.qty), 'N' + row + '*D' + row);
  });
  for (let row = 13 + items.length; row <= TEMPLATE_LAST_ITEM + SH; row++) {
    setCell('A' + row, '');
    setCell('B' + row, '');
    setCell('C' + row, '');
    setCell('D' + row, 0, null);
    setCell('E' + row, 0, 'L' + row + '*J' + row);
    setCell('F' + row, 0, 'E' + row + '*D' + row);
    setCell('G' + row, 0, 'N' + row + '*K' + row);
    setCell('H' + row, 0, 'G' + row + '*D' + row);
    setCell('I' + row, 0, 'H' + row + '+F' + row);
    setCell('J' + row, MAT_MARKUP, null);
    setCell('K' + row, k, null);
    setCell('L' + row, 0, null);
    setCell('M' + row, 0, 'L' + row + '*D' + row);
    setCell('N' + row, 0, null);
    setCell('O' + row, 0, 'N' + row + '*D' + row);
    sheet = sheet.replace(new RegExp('<row r="' + row + '"([^>]*)>'), (all, attrs) => {
      const clean = String(attrs).replace(/\s(hidden|ht|customHeight)="[^"]*"/g, '');
      return '<row r="' + row + '"' + clean + ' hidden="1" customHeight="1" ht="0">';
    });
  }

  // шапка
  setCell('C1', head.full);
  setCell('C5', spec.title || ('Смета на выполнение работ' + (spec.act_no ? ' по акту дефектации № ' + spec.act_no : '')));
  setCell('C6', spec.object || '');
  setCell('C7', spec.customer || '');
  setCell('C8', spec.contact || '');
  setCell('C9', spec.phone || '');

  // итоги: расходники и транспорт (M16/O16), ИТОГО (F17/H17/I17/M17/O17),
  // себестоимость O22, договор O23, маржа O24/O25
  const CONS = 13 + TL;
  const TOT = 14 + TL;
  const LAST = 12 + TL;
  setCell('M' + CONS, totals.consumables, null);
  setCell('O' + CONS, totals.transport, null);
  setCell('O' + R(19), 0, null);
  setCell('O' + R(20), 0, null);
  setCell('O' + R(21), 0, null);
  setCell('F' + TOT, s.matClient, 'SUM(F13:F' + LAST + ')');
  setCell('H' + TOT, s.works, 'SUM(H13:H' + LAST + ')');
  setCell('I' + TOT, totalSum, 'SUM(I13:I' + LAST + ')');
  setCell('M' + TOT, s.materialCost, 'SUM(M13:M' + LAST + ')');
  setCell('O' + TOT, s.fot, 'SUM(O13:O' + LAST + ')');
  setCell('O' + R(22), totals.cost, 'M' + CONS + '+O' + CONS + '+O' + R(19) + '+O' + R(20) + '+O' + R(21) + '+M' + TOT + '+O' + TOT);
  setCell('O' + R(23), totals.contract, 'O' + R(22) + '*P' + R(23));
  setCell('O' + R(24), marginPct, '1-O' + R(22) + '/O' + R(23));
  setCell('O' + R(25), margin, 'O' + R(23) + '*O' + R(24));
  setCell('P' + R(23), MARKUP, null);

  // примечание — ровно одна фраза по акту; подписи
  setCell('A' + R(19), noteFor(spec));
  setCell('B' + R(23), 'Смету составил: ' + (spec.author || 'Сметчик'));
  setCell('B' + R(24), 'Дата: ' + (spec.date || new Date().toLocaleDateString('ru-RU')));

  // шаблон уже содержит нужные склейки, ширины и высоты — пишем копию с новыми значениями
  sheetEntry.data = Buffer.from(sheet, 'utf8');
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, zip(entries));

  return {
    matClient: s.matClient,
    works: s.works,
    cost: totals.cost,
    contract: totals.contract,
    k,
    margin,
    consumables: totals.consumables,
    transport: totals.transport,
    total: totalSum,
    fot: s.fot,
    pnr,
  };
}

module.exports = { buildSmeta, fotByRate, loadRates, noteFor, MARKUP, TEMPLATES };
