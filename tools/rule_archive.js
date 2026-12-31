// Архив правил: устаревшее не удаляем, а индексируем и поднимаем новой арендой.
//
//   node tools/rule_archive.js archive                 снять в архив истёкшие/отозванные правила
//   node tools/rule_archive.js list [--tag тема]       что лежит в архиве
//   node tools/rule_archive.js show <id>               одна запись целиком
//   node tools/rule_archive.js revive <id> [--by ...]  новая аренда по записи архива
//
// Правила остаются в rules.json — архив только фиксирует снятие с активной аренды.
// Истёкшее можно поднять: revive создаёт новую аренду с новым issued/expires и
// поколением, старую аренду сохраняет в записи. Отозванное владельцем и запись
// с изменившимся текстом не поднимаются.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const atomic = require('./lib/atomic');
const { loadLeases, saveLeases, priorityOf, leaseHours } = require('./rule_leases');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const RULES = path.join(DATA, 'rules.json');
const ARCHIVE = path.join(DATA, 'archive.json');

function readJson(file, fallback) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d == null ? fallback : d;
  } catch (e) {
    return fallback;
  }
}
function loadRules() {
  const d = readJson(RULES, []);
  return Array.isArray(d) ? d : [];
}
function loadArchive() {
  const d = readJson(ARCHIVE, { version: 1, entries: {} });
  if (!d || typeof d !== 'object') return { version: 1, entries: {} };
  if (!d.entries || typeof d.entries !== 'object') d.entries = {};
  return d;
}
function hashText(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}
function isCancelled(rule) {
  const text = String((rule && rule.text) || '').replace(/^\*+/, '').trim().toUpperCase();
  return text.startsWith('ОТМЕНЕНО') || text.startsWith('CANCELLED');
}
function snapshot(obj) {
  return obj == null ? null : JSON.parse(JSON.stringify(obj));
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
function nextId(entries) {
  let max = 0;
  for (const id of Object.keys(entries || {})) {
    const m = /^A-(\d+)$/.exec(String(id));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return 'A-' + String(max + 1).padStart(4, '0');
}
function saveArchive(archive) {
  rebuildIndex(archive);
  atomic.writeJsonAtomic(ARCHIVE, archive);
}
function archiveKey(ruleId, lease, cancelled) {
  return [ruleId, lease && lease.issued || '', lease && lease.expires || '', cancelled ? 'revoked' : 'expired'].join('|');
}

function archiveExpired(now = Date.now()) {
  const rules = loadRules();
  const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
  const leases = loadLeases();
  const archive = loadArchive();
  const nowIso = new Date(now).toISOString();
  let added = 0;
  for (const [ruleId, lease] of Object.entries(leases)) {
    if (!lease || typeof lease !== 'object' || lease.permanent) continue;
    const rule = byId[ruleId];
    const cancelled = isCancelled(rule) || lease.cancelled || lease.revoked;
    const expires = lease.expires ? new Date(lease.expires).getTime() : NaN;
    const expired = Number.isFinite(expires) && expires < now;
    if (!cancelled && !expired) continue;
    const key = archiveKey(ruleId, lease, cancelled);
    if (Object.values(archive.entries).some((e) => e && e.archive_key === key)) continue;
    const id = nextId(archive.entries);
    archive.entries[id] = {
      id,
      kind: 'rule',
      rule_id: ruleId,
      archive_key: key,
      text: rule ? String(rule.text || '') : null,
      mask: rule ? rule.mask : lease.mask,
      tag: rule ? (rule.tag || '') : (lease.tag || ''),
      hash: rule ? hashText(rule.text) : null,
      reason: cancelled ? 'revoked' : 'expired',
      revoked: Boolean(cancelled),
      revivable: Boolean(rule) && !cancelled,
      status: 'archived',
      archived_at: nowIso,
      source: 'rules.json',
      lease: snapshot(lease),
    };
    added++;
  }
  if (added) saveArchive(archive);
  return { added, total: Object.keys(archive.entries).length };
}

function cmdArchive() {
  const r = archiveExpired();
  console.log('в архив снято: ' + r.added + ' · всего записей: ' + r.total);
  console.log('правила не удалялись; активный контекст истёкшие и так не берёт');
  return 0;
}

function cmdList() {
  const archive = loadArchive();
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : null;
  };
  const tag = arg('--tag');
  const status = arg('--status');
  const rule = arg('--rule');
  const json = process.argv.includes('--json');
  const rows = Object.values(archive.entries || {})
    .filter((e) => e && e.kind === 'rule' && (!tag || String(e.tag || '') === tag) && (!status || e.status === status) && (!rule || e.rule_id === rule))
    .sort((a, b) => String(b.archived_at || '').localeCompare(String(a.archived_at || '')));
  if (json) {
    console.log(JSON.stringify(rows, null, 1));
    return 0;
  }
  console.log('архив правил: ' + rows.length + ' записей');
  console.log('ID       правило  состояние  причина   тема          текст');
  for (const e of rows) {
    console.log(String(e.id).padEnd(8) + ' ' + String(e.rule_id || '—').padEnd(8) + ' ' +
      String(e.status || '—').padEnd(10) + ' ' + String(e.reason || '—').padEnd(9) + ' ' +
      String(e.tag || '—').padEnd(13) + ' ' + String(e.text || '—').replace(/\s+/g, ' ').slice(0, 60));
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
  if (entry.kind !== 'rule') { console.log(id + ' — не правило, revive пока только для правил'); return 2; }
  if (!entry.revivable || entry.revoked || entry.reason === 'revoked') {
    console.log(id + ' — отозвано/не подлежит подъёму'); return 3;
  }
  if (entry.status !== 'archived') { console.log(id + ' — уже поднято (' + entry.status + ')'); return 4; }
  const rules = loadRules();
  const rule = rules.find((r) => r.id === entry.rule_id);
  if (!rule) { console.log(id + ' — правило ' + entry.rule_id + ' не найдено в rules.json'); return 5; }
  if (isCancelled(rule)) { console.log(id + ' — правило отменено, не поднимаю'); return 3; }
  if (entry.hash && hashText(rule.text) !== entry.hash) {
    console.log(id + ' — текст правила изменился с момента архивации, нужен новый разбор'); return 6;
  }
  const leases = loadLeases();
  const current = leases[entry.rule_id];
  if (current && !current.permanent && current.expires && new Date(current.expires).getTime() > Date.now()) {
    console.log(id + ' — у правила уже есть живая аренда'); return 7;
  }
  if (current && (current.cancelled || current.revoked)) {
    console.log(id + ' — текущая аренда отозвана'); return 3;
  }
  const now = new Date();
  const at = now.toISOString();
  const priority = priorityOf(rule);
  const hours = leaseHours({ issued: at, last_used: at, permanent: false, priority }, rule);
  const old = current || entry.lease || {};
  const next = {
    mask: rule.mask,
    tag: rule.tag || entry.tag || '',
    permanent: false,
    priority,
    issued: at,
    last_used: at,
    lease_hours: hours,
    expires: new Date(now.getTime() + hours * 3600000).toISOString(),
    generation: Number(old.generation || 0) + 1,
    revival: {
      archive_id: entry.id,
      at,
      by,
      previous_issued: old.issued || null,
      previous_expires: old.expires || null,
      previous_generation: old.generation || 0,
    },
  };
  leases[entry.rule_id] = next;
  saveLeases(leases);
  entry.status = 'revived';
  entry.revived_at = at;
  entry.revived_by = by;
  entry.revivals = Array.isArray(entry.revivals) ? entry.revivals : [];
  entry.revivals.push({ at, by, lease: snapshot(next) });
  archive.entries[id] = entry;
  saveArchive(archive);
  console.log(id + ' поднято: ' + entry.rule_id + ' → новая аренда на ' + hours + ' ч, поколение ' + next.generation);
  return 0;
}

const cmd = (process.argv[2] || 'list').toLowerCase();
const map = { archive: cmdArchive, list: cmdList, show: cmdShow, revive: cmdRevive };
module.exports = { loadArchive, saveArchive, loadRules, rebuildIndex, isCancelled, archiveKey, archiveExpired };
if (require.main === module) {
  if (!map[cmd]) {
    console.log('команды: archive | list [--tag ...] | show <id> | revive <id> [--by ...]');
    process.exit(2);
  }
  process.exit(map[cmd]());
}
