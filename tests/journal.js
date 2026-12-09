// Журнал снимков: append-only цепочка и обнаружение подмены.
//
//   node tests/journal.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-jrn-'));
const results = [];

function run(args, dataDir) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, EGRESSGATE_DATA: dataDir || TMP } });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function sha(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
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

// 6. якоря: пересчёт всей цепочки виден только снаружи
{
  const T2 = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-anchor-'));
  fs.writeFileSync(path.join(T2, 'routes.json'), JSON.stringify([{ id: 'est', pattern: 'смет', skill: 'estimate-flow', tag: 'estimates', checks: [] }]));
  fs.writeFileSync(path.join(T2, 'rules.json'), JSON.stringify([{ id: 'R-1', text: 'НЕЛЬЗЯ завышать цену материала', mask: 32, tag: 'estimates' }]));
  fs.writeFileSync(path.join(T2, 'rule_leases.json'), JSON.stringify({ 'R-1': { mask: 32, permanent: true } }));
  run([path.join('tools', 'context.js'), 'assemble', 'смета один'], T2);
  run([path.join('tools', 'context.js'), 'assemble', 'смета два'], T2);

  const a0 = run([path.join('tools', 'snapshot_log.js'), 'anchors'], T2);
  check('без якорей проверка проходит', a0.code === 0 && /якорей нет/.test(a0.out), '0 якорей');

  const a1 = run([path.join('tools', 'snapshot_log.js'), 'anchor'], T2);
  const anchorsFile = path.join(T2, 'ANCHORS.md');
  check('якорь записывается', a1.code === 0 && /якорь записан/.test(a1.out) && fs.existsSync(anchorsFile), 'записан');

  const a2 = run([path.join('tools', 'snapshot_log.js'), 'anchors'], T2);
  check('якорь сходится с журналом', a2.code === 0 && /сходится с опубликованными/.test(a2.out), 'ок');

  const a3 = run([path.join('tools', 'snapshot_log.js'), 'anchor'], T2);
  const rows = fs.readFileSync(anchorsFile, 'utf8').split('\n').filter((l) => /^\| [0-9]{4}-/.test(l));
  check('повторный якорь не дублируется', /уже отмечено/.test(a3.out) && rows.length === 1, 'строк ' + rows.length);

  // переписываем цепочку целиком: внутренне сходится, якорь — нет
  const jfile = path.join(T2, 'context', 'journal.jsonl');
  const entries = fs.readFileSync(jfile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  entries[0].at = '2026-01-01T00:00:00.000Z';
  let prev = 'genesis';
  for (let i = 0; i < entries.length; i += 1) {
    entries[i].n = i + 1;
    entries[i].prev = prev;
    entries[i].hash = sha(JSON.stringify({ n: entries[i].n, at: entries[i].at, id: entries[i].id, context_sha256: entries[i].context_sha256, rules: entries[i].rules, knowledge: entries[i].knowledge, prev: entries[i].prev }));
    prev = entries[i].hash;
  }
  fs.writeFileSync(jfile, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  const v = run([path.join('tools', 'snapshot_log.js'), 'verify', '--no-anchors'], T2);
  check('переписанная цепочка внутренне сходится', v.code === 0 && /цепочка сходится/.test(v.out), 'код ' + v.code);
  const a4 = run([path.join('tools', 'snapshot_log.js'), 'anchors'], T2);
  check('переписанный журнал не сходится с якорем', a4.code === 1 && /переписан/.test(a4.out), 'код ' + a4.code);

  // журнал короче якоря — тоже видно
  fs.writeFileSync(jfile, entries.slice(0, 1).map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const a5 = run([path.join('tools', 'snapshot_log.js'), 'anchors'], T2);
  check('журнал короче якоря — видно', a5.code === 1 && /журнал короче/.test(a5.out), 'код ' + a5.code);

  fs.rmSync(T2, { recursive: true, force: true });
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('журнал снимков: цепочка сходится, подмена и удаление видны, якорь ловит пересчёт');
