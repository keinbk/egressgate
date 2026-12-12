// Разбор PDF-акта: текст из PDF → позиции дефектации.
//
//   node tools/act_parse.js "<акт.pdf>" [--json]
//
// В рабочем контуре PDF уходит на разбор на ASUS (через anycast): OCR, текст,
// позиции. Здесь тот же контракт проверяется локально: если есть python и
// PyMuPDF — PDF читается по-настоящему; если их нет (например, в CI) — честно
// говорим, что разбор недоступен, и не выдумываем позиции.
//
// Выход: JSON { ok, text, positions: [{ no, name, unit, qty }], source }
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const file = process.argv[2];
const asJson = process.argv.includes('--json');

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

if (!file) { console.log('нужно: act_parse.js "<акт.pdf>"'); process.exit(2); }
if (!fs.existsSync(file)) { console.log('нет файла: ' + file); process.exit(2); }

let text = '';
let source = 'pdf';
try {
  text = readPdfText(file);
} catch (e) {
  console.log(JSON.stringify({ ok: false, why: 'разбор PDF недоступен: ' + String(e.message).slice(0, 120), source: 'none' }));
  process.exit(3);
}

const parsed = parsePositions(text);
const result = { ok: parsed.positions.length > 0, text: parsed.text, positions: parsed.positions, source };

if (asJson) {
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}

console.log('акт: ' + path.basename(file) + ' · разобран ' + source + ' · позиций ' + parsed.positions.length);
for (const p of parsed.positions) console.log('  ' + p.no + '. ' + p.name + ' — ' + p.qty + ' ' + p.unit);
process.exit(result.ok ? 0 : 1);
