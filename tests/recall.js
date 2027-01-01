// Golden set: recall нужных правил/знаний и negative snapshot.
//
//   node tests/recall.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-'));
const ENV = { ...process.env, EGRESSGATE_DATA: TMP };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function write(name, value) {
  const f = path.join(TMP, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(value, null, 1), 'utf8');
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', args[0])].concat(args.slice(1)), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: ENV,
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

fs.mkdirSync(TMP, { recursive: true });
write('rules.json', [
  { id: 'R-001', text: 'Никогда не отправлять пароли', mask: 32, tag: 'network' },
  { id: 'R-002', text: 'Смета считается из акта', mask: 16, tag: 'estimates' },
  { id: 'R-003', text: 'Сеть проверяется по карте', mask: 16, tag: 'network' },
  { id: 'R-004', text: 'Старое сметное правило', mask: 16, tag: 'estimates' },
  { id: 'R-005', text: 'ОТМЕНЕНО: устаревшее сметное правило', mask: 16, tag: 'estimates' },
]);
const future = new Date(Date.now() + 86400000).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();
write('rule_leases.json', {
  'R-001': { permanent: true, priority: 2, issued: future },
  'R-002': { permanent: false, priority: 2, issued: future, expires: future },
  'R-003': { permanent: false, priority: 2, issued: future, expires: future },
  'R-004': { permanent: false, priority: 2, issued: past, expires: past },
  'R-005': { permanent: false, priority: 2, issued: future, expires: future },
});
write('knowledge.json', [
  { id: 'K-001', title: 'Сметное знание', text: 'Проверено', tags: ['estimates'], trust: 'verified', valid_until: '2099-01-01', version: '1' },
  { id: 'K-002', title: 'Истёкшее знание', text: 'Старое', tags: ['estimates'], trust: 'verified', valid_until: '2020-01-01', version: '1' },
]);
write('routes.json', [
  { id: 'est', pattern: 'смет', stream: 'tcp', skill: 'estimate-flow', tag: 'estimates', checks: [] },
  { id: 'net', pattern: 'сеть', stream: 'udp', skill: 'net-flow', tag: 'network', checks: [] },
]);
write('memory_golden.json', {
  cases: [
    { task: 'сделай смету по акту', expect: ['R-001', 'R-002', 'K-001'] },
    { task: 'проверь сеть', expect: ['R-001', 'R-003'] },
  ],
});

const r = run(['memory_recall.js', '--json']);
let j = null;
try { j = JSON.parse(r.out); } catch (e) {}
check('recall на golden set = 1', r.code === 0 && j && j.recall === 1, 'код ' + r.code + ', recall ' + (j && j.recall));
check('две задачи в golden set', j && j.cases === 2, 'случаев ' + (j && j.cases));
run(['context.js', 'assemble', 'сделай смету по акту']);
const latest = JSON.parse(fs.readFileSync(path.join(TMP, 'context', 'latest.json'), 'utf8'));
check('negative snapshot содержит истёкшее правило', Array.isArray(latest.not_taken) && latest.not_taken.some((x) => x.id === 'R-004'),
  'not_taken: ' + (latest.not_taken || []).map((x) => x.id).join(', '));
check('negative snapshot объясняет причину', latest.not_taken && latest.not_taken.some((x) => x.id === 'R-004' && /аренда истекла|истек/i.test(x.why)),
  latest.not_taken ? (latest.not_taken.find((x) => x.id === 'R-004') || {}).why || '' : 'нет');

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('recall измеряется, negative snapshot показывает не взятое и причину');
