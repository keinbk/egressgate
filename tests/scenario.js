// Один заход «акт → пакет»: смета, внутренняя смета и КП возвращаются в ящик владельца.
//
//   node tests/scenario.js
//
// Проверяем сценарий целиком: акт уходит в ящик, разбор (локальный работник),
// три документа, проверки сметы/акта/КП и пакет в ящике владельца.
// Если на машине нет python/PyMuPDF — акт кладётся текстовым и сценарий честно
// останавливается на разборе (это тоже проверяется).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'scenario-'));
const DATA = path.join(TMP, 'data');
const ENV = { ...process.env, EGRESSGATE_DATA: DATA, SHARE_DIR: path.join(DATA, 'share') };
const results = [];

function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 180000, env: ENV });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'prices.json'), JSON.stringify({
  discount: 0.1,
  matches: [{ match: 'вентилятор', mat: 2500, work: 900 }, { match: 'кабель', mat: 65, work: 30 }, { match: 'выключатель', mat: 420, work: 150 }],
}), 'utf8');
run('share.js', ['init']);

let canPdf = true;
try { execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import fitz'], { stdio: 'ignore', timeout: 60000 }); } catch (e) { canPdf = false; }
const act = path.join(TMP, canPdf ? 'акт.pdf' : 'акт.txt');
if (canPdf) {
  try { execFileSync(process.platform === 'win32' ? 'python' : 'python3', [path.join(ROOT, 'tools', 'pdf_act.py'), 'make', act], { stdio: 'ignore', timeout: 60000 }); } catch (e) { canPdf = false; }
}
if (!canPdf) fs.writeFileSync(act, 'Акт: вентилятор — 2 шт.', 'utf8');

const out = path.join(TMP, 'пакет');
const r = run('run_act.js', [act, '--local-worker', '--out', out]);
if (canPdf) {
  check('сценарий прошёл до пакета', r.code === 0 && /пакет в ящике owner/.test(r.out), r.out.split('\n').slice(-1)[0]);
  check('три документа созданы', ['Смета по акту.json', 'Внутренняя смета.json', 'КП заказчику.json'].every((f) => fs.existsSync(path.join(out, f))), out);
  check('проверки сметы, акта и КП зелёные', /проверка сметы: ок · акт: ок · КП: ок/.test(r.out), (r.out.match(/проверка[^\n]*/) || [''])[0]);
  const est = JSON.parse(fs.readFileSync(path.join(out, 'Смета по акту.json'), 'utf8'));
  check('договор = себестоимость × 1,4', Math.abs(est.totals.contract - est.totals.cost * 1.4) < 0.01, est.totals.cost + ' → ' + est.totals.contract);
  const kp = JSON.parse(fs.readFileSync(path.join(out, 'КП заказчику.json'), 'utf8'));
  check('в КП нет наших цифр', kp.totals.cost === undefined && kp.positions.every((p) => p.cost === undefined), 'чисто');
  const internal = JSON.parse(fs.readFileSync(path.join(out, 'Внутренняя смета.json'), 'utf8'));
  check('внутренняя ниже розницы и скидка сходится', internal.totals.cost < internal.totals.list_cost && Math.abs((internal.totals.list_cost - internal.totals.cost) - internal.totals.discount_total) < 0.02, internal.totals.list_cost + ' → ' + internal.totals.cost);
  check('пакет лежит в ящике владельца', /пакет в ящике owner:/.test(r.out), 'owner');
} else {
  check('без PyMuPDF сценарий честно останавливается на разборе', /разбор|разбор не удался|локальный разбор/.test(r.out), (r.out.split('\n').slice(-1)[0] || '').slice(0, 60));
}

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('сценарий: акт → смета, внутренняя смета и КП в ящике владельца');
