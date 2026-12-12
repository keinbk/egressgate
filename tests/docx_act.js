// Разбор docx-акта: таблица дефектов и выводы → позиции.
//
//   node tests/docx_act.js
//
// Нужен python-docx. Если его нет (например, чистый раннер CI) — набор честно
// говорит «пропущено» и не валит прогон: ручной разбор проверяется на машине,
// где python-docx есть.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'docx-act-'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

const py = process.platform === 'win32' ? 'python' : 'python3';
let hasDocx = true;
try { execFileSync(py, ['-c', 'import docx'], { stdio: 'ignore', timeout: 60000 }); } catch (e) { hasDocx = false; }

if (!hasDocx) {
  console.log('пропущено: нет python-docx');
  console.log('\nпрошло: 0 из 0');
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
}

// собираем акт, как наши: таблица дефектов + выводы
const docxPath = path.join(TMP, 'акт.docx');
const build = `
import docx
d = docx.Document()
d.add_paragraph('АКТ ДЕФЕКТАЦИИ')
d.add_paragraph('№ 999-Т от 12.12.2026')
t = d.add_table(rows=2, cols=4)
hdr = ['№ п/п', 'Наименование систем', 'Неисправный узел', 'Описание дефекта']
for i, h in enumerate(hdr):
    t.rows[0].cells[i].text = h
row = ['1', 'ОДС, КРИСТАЛЛ', 'Поплавковый датчик ПДУ-Н601-53 3шт.', 'Не поступает сигнал от датчика затопления']
for i, v in enumerate(row):
    t.rows[1].cells[i].text = v
t2 = d.add_table(rows=1, cols=1)
t2.rows[0].cells[0].text = 'Выводы и предложения по устранению дефектов: Требуется замена датчиков 3шт., замена кабелей 30м., монтаж.'
d.save(r'${docxPath.replace(/\\/g, '\\\\')}')
`;
const built = spawnSync(py, ['-c', build], { encoding: 'utf8', timeout: 120000 });
check('собран учебный docx-акт', built.status === 0 && fs.existsSync(docxPath), String((built.stderr || '').split('\n')[0]).slice(0, 60));

let parsed = null;
try {
  const out = execFileSync(py, [path.join(ROOT, 'tools', 'docx_act.py'), docxPath], { encoding: 'utf8', timeout: 120000 });
  parsed = JSON.parse(String(out || '').trim().split('\n').pop());
} catch (e) { parsed = null; }
check('таблица дефектов разобрана', Boolean(parsed && parsed.positions.length === 1 && /ПДУ-Н601-53/.test(parsed.positions[0].name)), parsed ? parsed.positions[0].name : 'нет');
check('количество взято из акта', Boolean(parsed && parsed.positions[0].qty === 3), parsed ? String(parsed.positions[0].qty) : '');
check('выводы дали работы и материалы', Boolean(parsed && parsed.items.length >= 2), parsed ? 'пунктов ' + parsed.items.length : '');
check('«для …» отброшено', Boolean(parsed && parsed.items.every((i) => !/^для\s/i.test(i.name))), '');

// и через act_parse (то, что реально увидит цех)
const cli = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'act_parse.js'), docxPath, '--json'], { encoding: 'utf8', timeout: 120000 });
let res = null;
try { res = JSON.parse(String(cli.stdout || '').trim().split('\n').pop()); } catch (e) { res = null; }
check('act_parse читает docx', Boolean(res && res.ok && res.source === 'docx' && res.positions.length >= 3), res ? 'позиций ' + res.positions.length : 'нет');
check('двойников нет', Boolean(res && new Set(res.positions.map((p) => p.name.toLowerCase())).size === res.positions.length), '');

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('docx-акт: таблица и выводы разбираются, двойников нет');
