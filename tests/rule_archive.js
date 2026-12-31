// Архив правил: истёкшее не удаляется, отозванное не поднимается, подъём — новая аренда.
//
//   node tests/rule_archive.js
//
// Всё во временном каталоге: EGRESSGATE_DATA.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-archive-'));
const ENV = { ...process.env, EGRESSGATE_DATA: TMP };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'rule_archive.js')].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: ENV,
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}
function read(name) {
  try { return JSON.parse(fs.readFileSync(path.join(TMP, name), 'utf8')); } catch (e) { return null; }
}
function write(name, value) {
  fs.writeFileSync(path.join(TMP, name), JSON.stringify(value, null, 1), 'utf8');
}
const now = Date.now();
const past = new Date(now - 86400000).toISOString();
const future = new Date(now + 86400000).toISOString();

fs.mkdirSync(TMP, { recursive: true });
const rules = [
  { id: 'R-001', text: 'Истёкшее правило про выпуск без сертификата', mask: 16, tag: 'выпуск' },
  { id: 'R-002', text: 'Живое правило, его трогать нельзя', mask: 16, tag: 'сметы' },
  { id: 'R-003', text: 'ОТМЕНЕНО: старое правило, владелец отозвал', mask: 16, tag: 'старое' },
  { id: 'R-004', text: 'Бессрочное правило /32', mask: 32, tag: 'безопасность' },
  { id: 'R-005', text: 'Ещё одно истёкшее правило про выпуск', mask: 16, tag: 'выпуск' },
];
write('rules.json', rules);
const leases = {
  'R-001': { mask: 16, tag: 'выпуск', permanent: false, priority: 2, issued: past, last_used: past, lease_hours: 336, expires: past },
  'R-002': { mask: 16, tag: 'сметы', permanent: false, priority: 2, issued: past, last_used: past, lease_hours: 336, expires: future },
  'R-003': { mask: 16, tag: 'старое', permanent: false, priority: 3, issued: past, last_used: past, lease_hours: 168, expires: past },
  'R-004': { mask: 32, tag: 'безопасность', permanent: true, priority: 2, issued: past, expires: null },
  'R-005': { mask: 16, tag: 'выпуск', permanent: false, priority: 3, issued: past, last_used: past, lease_hours: 168, expires: past },
};
write('rule_leases.json', leases);

const arch = run(['archive']);
const archive = read('archive.json');
const entries = archive && archive.entries ? Object.values(archive.entries) : [];
const byRule = (id) => entries.find((e) => e.rule_id === id);
check('archive снял истёкшее и отозванное', arch.code === 0 && entries.length === 3,
  'код ' + arch.code + ', записей ' + entries.length);
check('живое и бессрочное не сняты', !byRule('R-002') && !byRule('R-004'),
  'R-002 ' + Boolean(byRule('R-002')) + ', R-004 ' + Boolean(byRule('R-004')));
check('правила не удалены', (read('rules.json') || []).length === 5, 'правил ' + (read('rules.json') || []).length);
check('истёкшее помечено expired и подлежит подъёму', byRule('R-001') && byRule('R-001').reason === 'expired' && byRule('R-001').revivable === true,
  byRule('R-001') ? byRule('R-001').reason : 'нет');
check('отозванное помечено revoked и не подлежит подъёму', byRule('R-003') && byRule('R-003').reason === 'revoked' && byRule('R-003').revivable === false && byRule('R-003').revoked === true,
  byRule('R-003') ? byRule('R-003').reason : 'нет');
check('есть индекс по тегам и статусам',
  archive && archive.index && Array.isArray(archive.index.by_tag['выпуск']) && archive.index.by_tag['выпуск'].length === 2 &&
  Array.isArray(archive.index.by_status.archived) && archive.index.by_status.archived.length === 3,
  archive && archive.index ? JSON.stringify(archive.index.by_tag['выпуск']) : 'нет');

const listTag = run(['list', '--tag', 'выпуск', '--json']);
let listed = [];
try { listed = JSON.parse(listTag.out); } catch (e) {}
check('list фильтрует по тегу', listTag.code === 0 && Array.isArray(listed) && listed.length === 2 && listed.every((e) => e.tag === 'выпуск'),
  'найдено ' + listed.length);

const entryExpired = byRule('R-001');
const beforeLease = (read('rule_leases.json') || {})['R-001'];
const revive = run(['revive', entryExpired.id, '--by', 'test']);
const leaseAfter = (read('rule_leases.json') || {})['R-001'];
const archiveAfter = read('archive.json');
const revivedEntry = archiveAfter && archiveAfter.entries[entryExpired.id];
check('revive создал новую аренду', revive.code === 0 && leaseAfter && leaseAfter.issued !== beforeLease.issued &&
  new Date(leaseAfter.expires).getTime() > Date.now() && leaseAfter.generation === 1,
  'код ' + revive.code + ', срок ' + (leaseAfter && leaseAfter.expires));
check('новая аренда хранит провенанс архива', leaseAfter && leaseAfter.revival && leaseAfter.revival.archive_id === entryExpired.id &&
  leaseAfter.revival.by === 'test' && leaseAfter.revival.previous_expires === beforeLease.expires,
  leaseAfter && leaseAfter.revival ? 'by ' + leaseAfter.revival.by : 'нет');
check('запись архива помечена revived и хранит историю', revivedEntry && revivedEntry.status === 'revived' && revivedEntry.revived_by === 'test' &&
  Array.isArray(revivedEntry.revivals) && revivedEntry.revivals.length === 1,
  revivedEntry ? revivedEntry.status : 'нет');
check('повторный revive отклоняется', run(['revive', entryExpired.id]).code !== 0 && (read('rule_leases.json') || {})['R-001'].generation === 1,
  'код ' + run(['revive', entryExpired.id]).code);
check('правило после подъёма снова живёт в rules.json', (read('rules.json') || []).some((r) => r.id === 'R-001'), 'правил ' + (read('rules.json') || []).length);

const entryRevoked = byRule('R-003');
const revoked = run(['revive', entryRevoked.id]);
const leaseRevoked = (read('rule_leases.json') || {})['R-003'];
check('отозванное не поднимается', revoked.code === 3 && !leaseRevoked.revival && leaseRevoked.generation === undefined,
  'код ' + revoked.code + ', аренда ' + (leaseRevoked ? 'есть' : 'нет'));

const entryOther = byRule('R-005');
const rulesNow = read('rules.json');
rulesNow.find((r) => r.id === 'R-005').text = 'Изменившееся правило, это уже другой текст';
write('rules.json', rulesNow);
const changed = run(['revive', entryOther.id]);
check('изменившийся текст не поднимается', changed.code === 6, 'код ' + changed.code);

const again = run(['archive']);
const entriesAgain = read('archive.json') && Object.values(read('archive.json').entries);
check('повторный archive не плодит дубли', again.code === 0 && entriesAgain.length === 3, 'записей ' + entriesAgain.length);

const show = run(['show', entryExpired.id]);
check('show отдаёт запись', show.code === 0 && /revived/.test(show.out), (show.out.split('\n')[0] || '').slice(0, 50));

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('архив правил: истёкшее поднимается новой арендой, отозванное не воскресает');
