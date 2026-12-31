// Компас EgressGate: сводка и тихий режим на временном корне.
//
//   node tests/kompas.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kompas-'));
const ENV = { ...process.env, KOMPAS_ROOT: TMP };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'kompas.js')].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: ENV,
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}
function write(name, value) {
  const file = path.join(TMP, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 1), 'utf8');
}

const now = Date.now();
fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
write('package.json', { version: '9.9.9' });
write('data/rules.json', [{ id: 'R-001' }, { id: 'R-002' }, { id: 'R-003' }]);
write('data/rule_leases.json', {
  'R-001': { permanent: false, expires: new Date(now + 3600000).toISOString() },
  'R-002': { permanent: false, expires: new Date(now - 3600000).toISOString() },
  'R-003': { permanent: true, expires: null },
});
write('data/skills.json', [{ id: 's-one' }]);
write('data/skill_leases.json', { 's-one': { expires: new Date(now - 3600000).toISOString() } });
write('data/archive.json', {
  version: 1,
  entries: {
    'A-0001': { id: 'A-0001', kind: 'rule', reason: 'revoked', revoked: true, status: 'archived' },
    'A-0002': { id: 'A-0002', kind: 'skill', reason: 'expired', revoked: false, status: 'archived' },
    'A-0003': { id: 'A-0003', kind: 'rule', reason: 'expired', revoked: false, status: 'revived' },
  },
});
write('data/workers.json', { workers: [
  { heartbeat: new Date(now).toISOString() },
  { heartbeat: new Date(now - 3600000).toISOString() },
] });

const first = run(['--json']);
let j = null;
try { j = JSON.parse(first.out); } catch (e) {}
const c = j && j.current;
check('Компас собирает сводку', first.code === 0 && c && c.version === '9.9.9', 'код ' + first.code);
check('правила: живые, истёкшие, бессрочные',
  c && c.rules.total === 3 && c.rules.live === 2 && c.rules.expired === 1 && c.rules.permanent === 1,
  c ? JSON.stringify(c.rules) : 'нет');
check('навыки: живой и истёкший', c && c.skills.total === 1 && c.skills.expired === 1, c ? JSON.stringify(c.skills) : 'нет');
check('архив считает виды и статусы',
  c && c.archive.total === 3 && c.archive.rules === 2 && c.archive.skills === 1 && c.archive.revoked === 1 && c.archive.revived === 1,
  c ? JSON.stringify(c.archive) : 'нет');
check('ноды: живые и всего', c && c.workers.alive === 1 && c.workers.total === 2, c ? JSON.stringify(c.workers) : 'нет');

const pretty = run([]);
check('обычный вывод содержит картину', pretty.code === 0 && /Компас EgressGate/.test(pretty.out) && /Архив: 3/.test(pretty.out),
  (pretty.out.split('\n')[0] || '').slice(0, 60));
const again = run(['--quiet']);
check('тихий режим молчит без изменений', again.code === 0 && again.out === '', 'вывод ' + JSON.stringify(again.out));

write('data/archive.json', {
  version: 1,
  entries: {
    'A-0001': { id: 'A-0001', kind: 'rule', reason: 'revoked', revoked: true, status: 'archived' },
    'A-0002': { id: 'A-0002', kind: 'skill', reason: 'expired', revoked: false, status: 'archived' },
    'A-0003': { id: 'A-0003', kind: 'rule', reason: 'expired', revoked: false, status: 'revived' },
    'A-0004': { id: 'A-0004', kind: 'rule', reason: 'expired', revoked: false, status: 'archived' },
  },
});
const changed = run(['--quiet']);
check('тихий режим сообщает об изменении', changed.code === 0 && /архив: 3 → 4/.test(changed.out), changed.out.trim());

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('Компас показывает состояние и не шумит без изменений');
