// Журнал снимков: append-only цепочка и обнаружение подмены.
//
//   node tests/journal.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-jrn-'));
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, EGRESSGATE_DATA: TMP } });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// данные
fs.writeFileSync(path.join(TMP, 'routes.json'), JSON.stringify([{ id: 'est', pattern: 'смет', skill: 'estimate-flow', tag: 'estimates', checks: [] }]));
fs.writeFileSync(path.join(TMP, 'rules.json'), JSON.stringify([{ id: 'R-1', text: 'НЕЛЬЗЯ завышать цену материала', mask: 32, tag: 'estimates' }]));
fs.writeFileSync(path.join(TMP, 'rule_leases.json'), JSON.stringify({ 'R-1': { mask: 32, permanent: true } }));

// 1. журнал пуст — это не ошибка
{
  const r = run([path.join('tools', 'snapshot_log.js'), 'verify']);
  check('пустой журнал не считается поломкой', r.code === 0, (r.out.split('\n')[0] || '').slice(0, 50));
}

// 2. три сборки — три записи, цепочка сходится
{
  for (let i = 0; i < 3; i++) run([path.join('tools', 'context.js'), 'assemble', 'сделай смету ' + i]);
  const r = run([path.join('tools', 'snapshot_log.js'), 'verify']);
  check('снимки попадают в журнал', /снимков в журнале: 3/.test(r.out), '3 записи');
  check('цепочка сходится', r.code === 0 && /подмены и пропусков нет/.test(r.out), 'ок');
  const j = fs.readFileSync(path.join(TMP, 'context', 'journal.jsonl'), 'utf8').split('\n').filter(Boolean);
  const first = JSON.parse(j[0]);
  check('первая запись ссылается на genesis', first.prev === 'genesis', first.prev);
  check('номера идут подряд', JSON.parse(j[2]).n === 3, 'n=3');
}

// 3. подмена снимка видна
{
  const dir = path.join(TMP, 'context');
  const victim = fs.readdirSync(dir).filter((f) => f.startsWith('ctx-'))[0];
  const file = path.join(dir, victim);
  const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
  const backup = JSON.stringify(snap);
  snap.context_sha256 = '0'.repeat(64);
  fs.writeFileSync(file, JSON.stringify(snap), 'utf8');
  const r = run([path.join('tools', 'snapshot_log.js'), 'verify']);
  check('подмена снимка обнаружена', r.code === 1 && /подменён/.test(r.out), 'нашёл');
  fs.writeFileSync(file, backup, 'utf8');
}

// 4. удаление снимка видно
{
  const dir = path.join(TMP, 'context');
  const victim = fs.readdirSync(dir).filter((f) => f.startsWith('ctx-'))[0];
  const file = path.join(dir, victim);
  const copy = fs.readFileSync(file);
  fs.unlinkSync(file);
  const r = run([path.join('tools', 'snapshot_log.js'), 'verify']);
  check('пропавший снимок обнаружен', r.code === 1 && /потерян/.test(r.out), 'нашёл');
  fs.writeFileSync(file, copy);
}

// 5. правка строки журнала видна
{
  const file = path.join(TMP, 'context', 'journal.jsonl');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const e = JSON.parse(lines[0]);
  e.rules = 99;
  lines[0] = JSON.stringify(e);
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  const r = run([path.join('tools', 'snapshot_log.js'), 'verify']);
  check('правка журнала обнаружена', r.code === 1 && /hash не сходится|разрыв цепочки/.test(r.out), 'нашёл');
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('журнал снимков: цепочка сходится, подмена и удаление видны');
