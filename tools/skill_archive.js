// Архив навыков: версия и совместимость, новая аренда вместо возврата старой.
//
//   node tools/skill_archive.js archive                 снять в архив истёкшие/отозванные навыки
//   node tools/skill_archive.js list [--tag тема]       что лежит в архиве
//   node tools/skill_archive.js show <id>               одна запись целиком
//   node tools/skill_archive.js revive <id> [--by ...]  новая аренда по записи архива
//
// Источник навыков — data/skills.json (id, version, description, compatible_with),
// аренды — data/skill_leases.json. Архив общий: data/archive.json, kind='skill'.
// Поднять можно только совместимую версию: та же версия или старая версия,
// перечисленная в compatible_with текущей.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const atomic = require('./lib/atomic');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const SKILLS = path.join(DATA, 'skills.json');
const LEASES = path.join(DATA, 'skill_leases.json');
const ARCHIVE = path.join(DATA, 'archive.json');
const TTL_BY_PRIORITY = { 1: 720, 2: 336, 3: 168 };

function readJson(file, fallback) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d == null ? fallback : d;
  } catch (e) {
    return fallback;
  }
}
function loadSkills() {
  const d = readJson(SKILLS, []);
  return Array.isArray(d) ? d : [];
}
function loadLeases() {
  const d = readJson(LEASES, {});
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
}
function loadArchive() {
  const d = readJson(ARCHIVE, { version: 1, entries: {} });
  if (!d || typeof d !== 'object') return { version: 1, entries: {} };
  if (!d.entries || typeof d.entries !== 'object') d.entries = {};
  return d;
}
function hashSkill(skill) {
  return crypto.createHash('sha256').update(String(skill && skill.version || '') + '\n' + String(skill && skill.description || ''), 'utf8').digest('hex');
}
function snapshot(obj) {
  return obj == null ? null : JSON.parse(JSON.stringify(obj));
}
function parseDate(value) {
  const s = String(value || '');
  if (!s) return NaN;
  const iso = Date.parse(s);
  if (Number.isFinite(iso)) return iso;
  const m = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})$/.exec(s);
  if (!m) return NaN;
  return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5])).getTime();
}
function rebuildIndex(archive) {
  const index = { by_kind: {}, by_tag: {}, by_status: {}, by_rule: {}, by_skill: {} };
  for (const e of Object.values(archive.entries || {})) {
    if (!e || typeof e !== 'object') continue;
    const add = (map, key) => {
      if (key == null || key === '') return;
      if (!Array.isArray(map[key])) map[key] = [];
      map[key].push(e.id);
    };
    add(index.by_kind, e.kind || 'rule');
    add(index.by_tag, e.tag || '');
    add(index.by_status, e.status || 'archived');
    add(index.by_rule, e.rule_id || '');
    add(index.by_skill, e.skill_id || '');
  }
  archive.index = index;
}
function saveArchive(archive) {
  rebuildIndex(archive);
  atomic.writeJsonAtomic(ARCHIVE, archive);
}
function nextId(entries) {
  let max = 0;
  for (const id of Object.keys(entries || {})) {
    const m = /^A-(\d+)$/.exec(String(id));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return 'A-' + String(max + 1).padStart(4, '0');
}
function archiveKey(skillId, lease, revoked) {
  return [skillId, lease && lease.issued || '', lease && lease.expires || '', revoked ? 'revoked' : 'expired'].join('|');
}
function isRevoked(skill, lease) {
  return Boolean((skill && skill.revoked) || (lease && (lease.revoked || lease.cancelled)));
}
function compatibleVersion(skill, entry) {
  if (!skill || !skill.version || !entry || !entry.version) return false;
  if (String(skill.version) === String(entry.version)) return true;
  return Array.isArray(skill.compatible_with) && skill.compatible_with.map(String).includes(String(entry.version));
}

function cmdArchive() {
  const skills = loadSkills();
  const byId = Object.fromEntries(skills.map((s) => [s.id, s]));
  const leases = loadLeases();
  const archive = loadArchive();
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  let added = 0;
  for (const [skillId, lease] of Object.entries(leases)) {
    if (!lease || typeof lease !== 'object' || lease.permanent) continue;
    const skill = byId[skillId];
    const revoked = isRevoked(skill, lease);
    const expires = parseDate(lease.expires);
    const expired = Number.isFinite(expires) && expires < now;
    if (!revoked && !expired) continue;
    const key = archiveKey(skillId, lease, revoked);
    if (Object.values(archive.entries).some((e) => e && e.archive_key === key)) continue;
    const id = nextId(archive.entries);
    archive.entries[id] = {
      id,
      kind: 'skill',
      skill_id: skillId,
      archive_key: key,
      version: skill ? String(skill.version || '') : '',
      description: skill ? String(skill.description || '') : null,
      compatible_with: skill && Array.isArray(skill.compatible_with) ? skill.compatible_with.slice() : [],
      hash: skill ? hashSkill(skill) : null,
      reason: revoked ? 'revoked' : 'expired',
      revoked: Boolean(revoked),
      revivable: Boolean(skill && skill.version) && !revoked,
      status: 'archived',
      archived_at: nowIso,
      source: 'skills.json',
      lease: snapshot(lease),
    };
    added++;
  }
  if (added) saveArchive(archive);
  console.log('в архив снято навыков: ' + added + ' · всего записей: ' + Object.keys(archive.entries).length);
  console.log('навыки не удалялись; подъём только совместимой версии');
  return 0;
}

function cmdList() {
  const archive = loadArchive();
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : null;
  };
  const status = arg('--status');
  const skill = arg('--skill');
  const json = process.argv.includes('--json');
  const rows = Object.values(archive.entries || {})
    .filter((e) => e && e.kind === 'skill' && (!status || e.status === status) && (!skill || e.skill_id === skill))
    .sort((a, b) => String(b.archived_at || '').localeCompare(String(a.archived_at || '')));
  if (json) {
    console.log(JSON.stringify(rows, null, 1));
    return 0;
  }
  console.log('архив навыков: ' + rows.length + ' записей');
  console.log('ID       навык                  версия    состояние  причина   текст');
  for (const e of rows) {
    console.log(String(e.id).padEnd(8) + ' ' + String(e.skill_id || '—').padEnd(22) + ' ' +
      String(e.version || '—').padEnd(9) + ' ' + String(e.status || '—').padEnd(10) + ' ' +
      String(e.reason || '—').padEnd(9) + ' ' + String(e.description || '—').replace(/\s+/g, ' ').slice(0, 50));
  }
  if (!rows.length) console.log('  пусто');
  return 0;
}

function cmdShow() {
  const id = process.argv[3];
  const archive = loadArchive();
  const e = archive.entries[id];
  if (!e) { console.log('нет записи ' + (id || '—')); return 2; }
  console.log(JSON.stringify(e, null, 1));
  return 0;
}

function cmdRevive() {
  const id = process.argv[3];
  const byIdx = process.argv.indexOf('--by');
  const by = byIdx >= 0 ? String(process.argv[byIdx + 1] || 'cli') : 'cli';
  const archive = loadArchive();
  const entry = archive.entries[id];
  if (!entry) { console.log('нет записи ' + (id || '—')); return 2; }
  if (entry.kind !== 'skill') { console.log(id + ' — не навык'); return 2; }
  if (!entry.revivable || entry.revoked || entry.reason === 'revoked') {
    console.log(id + ' — отозвано/не подлежит подъёму'); return 3;
  }
  if (entry.status !== 'archived') { console.log(id + ' — уже поднято (' + entry.status + ')'); return 4; }
  const skills = loadSkills();
  const skill = skills.find((s) => s.id === entry.skill_id);
  if (!skill) { console.log(id + ' — навык ' + entry.skill_id + ' не найден в skills.json'); return 5; }
  if (isRevoked(skill, null)) { console.log(id + ' — навык отозван'); return 3; }
  if (!compatibleVersion(skill, entry)) {
    console.log(id + ' — версия ' + (skill.version || '—') + ' несовместима с архивной ' + (entry.version || '—')); return 7;
  }
  if (String(skill.version) === String(entry.version) && entry.hash && hashSkill(skill) !== entry.hash) {
    console.log(id + ' — описание изменилось без версии, нужен новый разбор'); return 6;
  }
  const leases = loadLeases();
  const current = leases[entry.skill_id];
  if (current && current.expires && parseDate(current.expires) > Date.now()) {
    console.log(id + ' — у навыка уже есть живая аренда'); return 8;
  }
  if (current && (current.cancelled || current.revoked)) { console.log(id + ' — текущая аренда отозвана'); return 3; }
  const now = new Date();
  const at = now.toISOString();
  const priority = Number((current && current.priority) || (entry.lease && entry.lease.priority) || (skill.priority) || 2);
  const hours = TTL_BY_PRIORITY[priority] || TTL_BY_PRIORITY[2];
  const old = current || entry.lease || {};
  const next = {
    priority,
    lease_hours: hours,
    issued: at,
    expires: new Date(now.getTime() + hours * 3600000).toISOString(),
    uses: 0,
    version: String(skill.version),
    generation: Number(old.generation || 0) + 1,
    revival: {
      archive_id: entry.id,
      at,
      by,
      previous_version: entry.version || null,
      previous_issued: old.issued || null,
      previous_expires: old.expires || null,
      previous_generation: old.generation || 0,
    },
  };
  leases[entry.skill_id] = next;
  atomic.writeJsonAtomic(LEASES, leases);
  entry.status = 'revived';
  entry.revived_at = at;
  entry.revived_by = by;
  entry.revivals = Array.isArray(entry.revivals) ? entry.revivals : [];
  entry.revivals.push({ at, by, version: String(skill.version), lease: snapshot(next) });
  archive.entries[id] = entry;
  saveArchive(archive);
  console.log(id + ' поднято: ' + entry.skill_id + ' v' + skill.version + ' → новая аренда на ' + hours + ' ч, поколение ' + next.generation);
  return 0;
}

const cmd = (process.argv[2] || 'list').toLowerCase();
const map = { archive: cmdArchive, list: cmdList, show: cmdShow, revive: cmdRevive };
module.exports = { loadArchive, loadSkills, loadLeases, parseDate, compatibleVersion, snapshot };
if (require.main === module) {
  if (!map[cmd]) {
    console.log('команды: archive | list [--status ...] [--skill ...] | show <id> | revive <id> [--by ...]');
    process.exit(2);
  }
  process.exit(map[cmd]());
}
