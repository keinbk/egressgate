// Архив навыков: версия проверяется при подъёме, отозванное не воскресает.
//
//   node tests/skill_archive.js
//
// Всё во временном каталоге: EGRESSGATE_DATA.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-archive-'));
const ENV = { ...process.env, EGRESSGATE_DATA: TMP };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'skill_archive.js')].concat(args), {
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
const skills = [
  { id: 's-expired', version: '1.0.0', description: 'Истёкший навык', compatible_with: [] },
  { id: 's-active', version: '1.0.0', description: 'Живой навык', compatible_with: [] },
  { id: 's-revoked', version: '1.0.0', description: 'Отозванный навык', revoked: true, compatible_with: [] },
  { id: 's-compat', version: '1.0.0', description: 'Совместимый навык', compatible_with: [] },
  { id: 's-incompat', version: '1.0.0', description: 'Несовместимый навык', compatible_with: [] },
  { id: 's-changed', version: '1.0.0', description: 'Навык, который потом поменяют', compatible_with: [] },
];
write('skills.json', skills);
const leases = {
  's-expired': { priority: 2, lease_hours: 336, issued: past, expires: past, uses: 1 },
  's-active': { priority: 2, lease_hours: 336, issued: past, expires: future, uses: 2 },
  's-revoked': { priority: 2, lease_hours: 336, issued: past, expires: past, uses: 0 },
  's-compat': { priority: 2, lease_hours: 336, issued: past, expires: past, uses: 0 },
  's-incompat': { priority: 2, lease_hours: 336, issued: past, expires: past, uses: 0 },
  's-changed': { priority: 2, lease_hours: 336, issued: past, expires: past, uses: 0 },
};
write('skill_leases.json', leases);

const arch = run(['archive']);
const archive = read('archive.json');
const entries = archive && archive.entries ? Object.values(archive.entries) : [];
const bySkill = (id) => entries.find((e) => e.skill_id === id);
check('archive снял истёкшие и отозванное', arch.code === 0 && entries.length === 5,
  'код ' + arch.code + ', записей ' + entries.length);
check('живой навык не снят', !bySkill('s-active'), 'active ' + Boolean(bySkill('s-active')));
check('версия и описание попали в архив', bySkill('s-expired') && bySkill('s-expired').version === '1.0.0' && bySkill('s-expired').description === 'Истёкший навык',
  bySkill('s-expired') ? bySkill('s-expired').version : 'нет');
check('отозванное помечено revoked', bySkill('s-revoked') && bySkill('s-revoked').reason === 'revoked' && bySkill('s-revoked').revivable === false,
  bySkill('s-revoked') ? bySkill('s-revoked').reason : 'нет');
check('индекс по навыкам общий с архивом', archive && archive.index && Array.isArray(archive.index.by_skill['s-expired']) && archive.index.by_kind.skill.length === 5,
  archive && archive.index ? JSON.stringify(archive.index.by_kind.skill) : 'нет');

const list = run(['list', '--skill', 's-expired', '--json']);
let listed = [];
try { listed = JSON.parse(list.out); } catch (e) {}
check('list фильтрует по навыку', list.code === 0 && listed.length === 1 && listed[0].skill_id === 's-expired', 'найдено ' + listed.length);

// новые версии: s-compat принимает старую, s-incompat — нет; s-changed правит описание без версии
const skills2 = JSON.parse(JSON.stringify(skills));
skills2.find((s) => s.id === 's-compat').version = '2.0.0';
skills2.find((s) => s.id === 's-compat').compatible_with = ['1.0.0'];
skills2.find((s) => s.id === 's-incompat').version = '2.0.0';
skills2.find((s) => s.id === 's-incompat').compatible_with = [];
skills2.find((s) => s.id === 's-changed').description = 'Описание поменяли без версии';
write('skills.json', skills2);

const revive = run(['revive', bySkill('s-expired').id, '--by', 'test']);
const leaseAfter = (read('skill_leases.json') || {})['s-expired'];
check('revive создал новую аренду', revive.code === 0 && leaseAfter && new Date(leaseAfter.expires).getTime() > Date.now() &&
  leaseAfter.generation === 1 && leaseAfter.version === '1.0.0',
  'код ' + revive.code + ', срок ' + (leaseAfter && leaseAfter.expires));
check('аренда хранит провенанс', leaseAfter && leaseAfter.revival && leaseAfter.revival.archive_id === bySkill('s-expired').id && leaseAfter.revival.by === 'test',
  leaseAfter && leaseAfter.revival ? 'by ' + leaseAfter.revival.by : 'нет');
check('запись архива revived', (read('archive.json').entries[bySkill('s-expired').id] || {}).status === 'revived', 'status');

const compat = run(['revive', bySkill('s-compat').id]);
const compatLease = (read('skill_leases.json') || {})['s-compat'];
check('совместимая версия поднимается', compat.code === 0 && compatLease && compatLease.version === '2.0.0' && compatLease.revival.previous_version === '1.0.0',
  'код ' + compat.code + ', версия ' + (compatLease && compatLease.version));

const incompat = run(['revive', bySkill('s-incompat').id]);
const incompatLease = (read('skill_leases.json') || {})['s-incompat'];
check('несовместимая версия не поднимается', incompat.code === 7 && incompatLease && incompatLease.generation === undefined,
  'код ' + incompat.code);

const changed = run(['revive', bySkill('s-changed').id]);
check('изменённое описание без версии не поднимается', changed.code === 6, 'код ' + changed.code);

const revoked = run(['revive', bySkill('s-revoked').id]);
check('отозванный навык не поднимается', revoked.code === 3, 'код ' + revoked.code);

const again = run(['archive']);
check('повторный archive не плодит дубли', again.code === 0 && Object.values(read('archive.json').entries).length === 5,
  'записей ' + Object.values(read('archive.json').entries).length);

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('архив навыков: версия и совместимость проверяются при подъёме');
