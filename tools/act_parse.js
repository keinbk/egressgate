// Разбор акта: PDF / DOCX / старый DOC → текст и позиции дефектации.
//
//   node tools/act_parse.js "<акт.pdf|акт.docx|акт.doc>" [--json]
//
// В рабочем контуре акт уходит на разбор на ASUS (через anycast): OCR, текст,
// позиции. Здесь тот же контракт проверяется локально: если есть python и
// PyMuPDF — PDF читается по-настоящему; если их нет (например, в CI) — честно
// говорим, что разбор недоступен, и не выдумываем позиции.
//
// Старый бинарный .doc конвертируется в .docx через LibreOffice (soffice),
// затем разбирается тем же docx_act.py. Если конвертера нет — честный отказ.
//
// Выход: JSON { ok, text, positions: [{ no, name, unit, qty }], source }
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

// Позиции из выводов акта: «Необходима замена кабельной линии: - Кабель ОТР 4*2 (50 м)»
function itemsFromText(text) {
  const out = [];
  let inConclusions = false;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (/выводы|необходима замена|требуется замена|для восстановления|замена кабельн/i.test(line)) inConclusions = true;
    if (!inConclusions) continue;
    for (const chunk of line.split(/[;,]/)) {
      const m = chunk.match(/(\d+(?:[.,]\d+)?)\s*(шт|м|компл|уп|кг)(?![а-яa-z])/i);
      if (!m) continue;
      let name = chunk.replace(/^[\s\d.)\-–—]+/, '').replace(/\(.*?\)/g, ' ')
        .replace(/(\d+(?:[.,]\d+)?)\s*(шт|м|компл|уп|кг)\.?/i, ' ')
        .replace(/\s+/g, ' ').trim(' .,;:-');
      if (name.length < 3) continue;
      out.push({ name, qty: Number(m[1].replace(',', '.')), unit: m[2] });
    }
  }
  return out;
}

const file = process.argv[2];const asJson = process.argv.includes('--json');

// docx-акт: таблица дефектов и выводы разбираются python-docx (tools/docx_act.py)
function readDocx(docxFile) {
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const { spawnSync } = require('child_process');
  const r = spawnSync(py, [path.join(__dirname, 'docx_act.py'), docxFile], { encoding: 'utf8', timeout: 120000 });
  try { return JSON.parse(String(r.stdout || '').trim().split('\n').pop()); } catch (e) { return null; }
}

function sofficeCandidates() {
  const list = [];
  if (process.env.SOFFICE) list.push(process.env.SOFFICE);
  if (process.platform === 'win32') {
    list.push('C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
      'soffice.exe', 'soffice');
  } else {
    list.push('libreoffice', 'soffice');
  }
  return list;
}

// Старый .doc (OLE) → .docx через LibreOffice → тот же docx_act.py.
// Если файл на самом деле docx с расширением .doc (PK-zip) — читаем сразу.
function readOldDoc(docFile) {
  let head = Buffer.alloc(0);
  try {
    const fd = fs.openSync(docFile, 'r');
    try {
      const b = Buffer.alloc(4);
      fs.readSync(fd, b, 0, 4, 0);
      head = b;
    } finally { fs.closeSync(fd); }
  } catch (e) {}
  if (head.length >= 2 && head[0] === 0x50 && head[1] === 0x4b) {
    return { data: readDocx(docFile), source: 'docx' };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'actdoc-'));
  try {
    const outFile = path.join(dir, path.basename(docFile).replace(/\.[^.]+$/, '') + '.docx');
    const { spawnSync } = require('child_process');
    let lastErr = '';
    for (const bin of sofficeCandidates()) {
      try {
        const r = spawnSync(bin, ['--headless', '--convert-to', 'docx', '--outdir', dir, docFile], { encoding: 'utf8', timeout: 120000 });
        if (r.error) { lastErr = r.error.message; continue; }
        if (fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
          const data = readDocx(outFile);
          if (!data) return { error: 'doc конвертирован в docx, но python-docx его не разобрал' };
          return { data, source: 'doc' };
        }
        lastErr = String(r.stderr || r.stdout || '').trim().slice(0, 120);
      } catch (e) {
        lastErr = String(e.message || e).slice(0, 120);
      }
    }
    return { error: 'старый .doc не разобрался: нужен LibreOffice (soffice) для конвертации в docx' + (lastErr ? ' — ' + lastErr : '') };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
}

// склейка: позиции из таблицы + то, что требуется по выводам, без двойников
function mergeDocx(data) {
  const positions = [];
  const brand = (s) => {
    const m = String(s).match(/[A-ZА-ЯЁ0-9]{2,}[-–][A-ZА-ЯЁ0-9-]{2,}/i);
    return m ? m[0].toLowerCase() : '';
  };
  const seen = new Set();
  for (const p of (data.positions || [])) {
    const key = brand(p.name) || p.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    positions.push({ no: positions.length + 1, name: p.name, qty: p.qty, unit: p.unit || 'шт' });
  }
  for (const it of (data.items || [])) {
    const name = String(it.name || '').trim();
    if (!name || /^для\s/i.test(name)) continue;
    const key = brand(name) || name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    positions.push({ no: positions.length + 1, name, qty: it.qty > 0 ? it.qty : 1, unit: it.unit || 'шт' });
  }
  return positions;
}

function readPdfText(pdf) {
  // python пишет текст в файл сам: через консоль PowerShell ломает кодировку
  const out = path.join(os.tmpdir(), 'eg-act-' + process.pid + '-' + Date.now() + '.txt');
  const script = [
    'import sys',
    'import fitz',
    'doc = fitz.open(sys.argv[1])',
    'text = "\\n".join(page.get_text("text") for page in doc)',
    'doc.close()',
    'open(sys.argv[2], "w", encoding="utf-8").write(text)',
  ].join('\n');
  const py = process.platform === 'win32' ? 'python' : 'python3';
  execFileSync(py, ['-c', script, pdf, out], { timeout: 120000, stdio: 'ignore' });
  const text = fs.readFileSync(out, 'utf8');
  try { fs.unlinkSync(out); } catch (e) {}
  return text;
}

// «1. Вентилятор охлаждения 220 В не вращается — 2 шт.» → позиция
function parsePositions(text) {
  const clean = String(text).replace(/\u00A0/g, ' ').replace(/\u00AD/g, '-');
  const out = [];
  const re = /^\s*(\d+)[.)]\s*(.+?)\s+[—–-]\s*(\d+)\s*(шт|м|компл|комплект)\.?\s*$/gim;
  // \b в JS считает словом только латиницу: для кириллицы берём «слово дефекта»
  // и режем всё от него до конца строки
  const DEFECT = /\s+(не|поврежд|неисправ|сломан|износ|течёт|течет)\S*.*$/i;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const name = m[2].replace(DEFECT, '').trim();
    out.push({ no: Number(m[1]), name, qty: Number(m[3]), unit: m[4] });
  }
  return { text: clean.trim(), positions: out };
}

if (!file) { console.log('нужно: act_parse.js "<акт.pdf|акт.docx|акт.doc>"'); process.exit(2); }
if (!fs.existsSync(file)) { console.log('нет файла: ' + file); process.exit(2); }

let text = '';
let source = 'pdf';
let result = null;

if (/\.docx$/i.test(file)) {
  const data = readDocx(file);
  if (!data) {
    console.log(JSON.stringify({ ok: false, why: 'docx не разобрался (нет python-docx?)', source: 'none' }));
    process.exit(3);
  }
  const positions = mergeDocx(data);
  result = { ok: positions.length > 0, text: data.text || '', positions, notes: data.notes || [], source: 'docx' };
} else if (/\.doc$/i.test(file)) {
  const old = readOldDoc(file);
  if (old.error) {
    console.log(JSON.stringify({ ok: false, why: old.error, source: 'none' }));
    process.exit(3);
  }
  if (!old.data) {
    console.log(JSON.stringify({ ok: false, why: 'doc не разобрался', source: 'none' }));
    process.exit(3);
  }
  const positions = mergeDocx(old.data);
  result = { ok: positions.length > 0, text: old.data.text || '', positions, notes: old.data.notes || [], source: old.source || 'doc' };
} else {
  try {
    text = readPdfText(file);
  } catch (e) {
    console.log(JSON.stringify({ ok: false, why: 'разбор PDF недоступен: ' + String(e.message).slice(0, 120), source: 'none' }));
    process.exit(3);
  }
  // скан без текстового слоя: пробуем OCR (tesseract на цехе), позиции из строк
  let usedOcr = false;
  if (String(text).replace(/\s+/g, '').length < 200) {
    try {
      const { spawnSync } = require('child_process');
      const py = process.platform === 'win32' ? 'python' : 'python3';
      const r = spawnSync(py, [path.join(__dirname, 'ocr_act.py'), file], { encoding: 'utf8', timeout: 300000 });
      const ocr = JSON.parse(String(r.stdout || '').trim().split('\n').pop());
      if (ocr && ocr.ok && ocr.text) { text = ocr.text; usedOcr = true; }
    } catch (e) { /* OCR не вышел — остаёмся с тем, что есть */ }
  }
  const parsed = parsePositions(text);
  let positions = parsed.positions;
  // таблица скана в OCR сливается: берём позиции из выводов акта
  // («Необходима замена кабельной линии: Кабель ОТР 4*2 (50 м)»)
  if (usedOcr) {
    for (const it of itemsFromText(parsed.text)) {
      if (positions.some((p) => p.name.toLowerCase().includes(it.name.toLowerCase().slice(0, 8)))) continue;
      positions.push({ no: positions.length + 1, ...it });
    }
  }
  result = { ok: positions.length > 0, text: parsed.text, positions, source: usedOcr ? 'ocr' : 'pdf' };
}

if (asJson) {
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}

console.log('акт: ' + path.basename(file) + ' · разобран ' + result.source + ' · позиций ' + result.positions.length);
for (const p of result.positions) console.log('  ' + p.no + '. ' + p.name + ' — ' + p.qty + ' ' + p.unit);
process.exit(result.ok ? 0 : 1);
