// Компас EgressGate: короткая сводка состояния проекта и памяти.
//
//   node tools/kompas.js            текущая картина + изменения с прошлого раза
//   node tools/kompas.js --quiet    только изменения; пусто, если всё как было
//   node tools/kompas.js --json     машиночитаемый вид
//   node tools/kompas.js --no-save  не обновлять снимок
//
// Читает только локальные источники: package.json, git, data/rules.json,
// data/rule_leases.json, data/skills.json, data/skill_leases.json,
// data/archive.json, data/workers.json, встроенные маршруты. Снимок для
// сравнения — tmp/kompas_state.json. Ничего не меняет, кроме этого снимка.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadRoutes } = require('./router');

const ROOT = process.env.KOMPAS_ROOT ? path.resolve(process.env.KOMPAS_ROOT) : path.join(__dirname, '..');
const STATE = path.join(ROOT, 'tmp', 'kompas_state.json');
const args = new Set(process.argv.slice(2));
const QUIET = args.has('--quiet');
const JSON_OUT = args.has('--json');
const NO_SAVE = args.has('--no-save');

function readJson(file, fallback) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d == null ? fallback : d;
  } catch (e) {
    return fallback;
  }
}
function parseDate(v) {
  const s = String(v || '');
  if (!s) return NaN;
  const iso = Date.parse(s);
  if (Number.isFinite(iso)) return iso;
  const m = /^(\d{2})\.(\d{2})\.(\d{4})(?: (\d{2}):(\d{2}))?$/.exec(s);
  if (!m) return NaN;
  return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[5] || 0), Number(m[6] || 0)).getTime();
}
function gitState() {
  let commit = '', dirty = null, branch = '';
  try {
    commit = execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    branch = execFileSync('git', ['-C', ROOT, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    dirty = execFileSync('git', ['-C', ROOT, 'status', '--porcelain'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
  } catch (e) {}
  return { commit, branch, dirty };
}
function active(leases, now) {
  let live = 0, expired = 0, permanent = 0;
  for (const lease of Object.values(leases || {})) {
    if (!lease || typeof lease !== 'object') continue;
    if (lease.permanent) { permanent++; live++; continue; }
    const exp = parseDate(lease.expires);
    if (Number.isFinite(exp) && exp < now) expired++;
    else live++;
  }
  return { live, expired, permanent };
}

function current() {
  const now = Date.now();
  const pkg = readJson(path.join(ROOT, 'package.json'), {});
  const rules = readJson(path.join(ROOT, 'data', 'rules.json'), []);
  const ruleLeases = readJson(path.join(ROOT, 'data', 'rule_leases.json'), {});
  const skills = readJson(path.join(ROOT, 'data', 'skills.json'), []);
  const skillLeases = readJson(path.join(ROOT, 'data', 'skill_leases.json'), {});
  const archive = readJson(path.join(ROOT, 'data', 'archive.json'), { entries: {} });
  const entries = archive && archive.entries && typeof archive.entries === 'object' ? Object.values(archive.entries) : [];
  const workers = readJson(path.join(ROOT, 'data', 'workers.json'), { workers: [] });
  const ws = Array.isArray(workers.workers) ? workers.workers : [];
  const alive = ws.filter((w) => {
    const t = new Date(w && w.heartbeat || 0).getTime();
    return Number.isFinite(t) && now - t <= 5 * 60 * 1000;
  }).length;
  let routes = 0;
  try { routes = loadRoutes().length; } catch (e) { routes = 0; }
  return {
    at: new Date().toISOString(),
    version: pkg.version || '',
    git: gitState(),
    rules: {
      total: Array.isArray(rules) ? rules.length : 0,
      ...active(ruleLeases, now),
    },
    skills: {
      total: Array.isArray(skills) ? skills.length : 0,
      ...active(skillLeases, now),
    },
    archive: {
      total: entries.length,
      rules: entries.filter((e) => e && e.kind === 'rule').length,
      skills: entries.filter((e) => e && e.kind === 'skill').length,
      revoked: entries.filter((e) => e && (e.revoked || e.reason === 'revoked')).length,
      revived: entries.filter((e) => e && e.status === 'revived').length,
    },
    routes,
    workers: { alive, total: ws.length },
  };
}

function diff(prev, cur) {
  const out = [];
  if (!prev) return out;
  if (prev.version !== cur.version) out.push(`версия: ${prev.version || '—'} → ${cur.version || '—'}`);
  if (prev.git && cur.git && prev.git.commit !== cur.git.commit) out.push(`коммит: ${prev.git.commit || '—'} → ${cur.git.commit || '—'}`);
  if (prev.archive && cur.archive && prev.archive.total !== cur.archive.total) out.push(`архив: ${prev.archive.total} → ${cur.archive.total}`);
  if (prev.rules && cur.rules && (prev.rules.live !== cur.rules.live || prev.rules.expired !== cur.rules.expired)) {
    out.push(`правила: живых ${cur.rules.live}, истёкших ${cur.rules.expired}`);
  }
  if (prev.skills && cur.skills && (prev.skills.live !== cur.skills.live || prev.skills.expired !== cur.skills.expired)) {
    out.push(`навыки: живых ${cur.skills.live}, истёкших ${cur.skills.expired}`);
  }
  if (prev.workers && cur.workers && prev.workers.alive !== cur.workers.alive) out.push(`ноды: ${prev.workers.alive}/${prev.workers.total} → ${cur.workers.alive}/${cur.workers.total}`);
  if (prev.routes !== cur.routes) out.push(`маршруты: ${prev.routes} → ${cur.routes}`);
  return out;
}

function render(cur) {
  const g = cur.git || {};
  const lines = [];
  lines.push('🧭 Компас EgressGate — ' + (cur.version || '—') + (g.commit ? ' (' + g.commit + (g.dirty ? ', есть правки' : ', чисто') + ')' : ''));
  lines.push(`Архив: ${cur.archive.total} записей · правил ${cur.archive.rules} · навыков ${cur.archive.skills} · отозвано ${cur.archive.revoked} · поднято ${cur.archive.revived}`);
  lines.push(`Правила: живых ${cur.rules.live} · истёкших ${cur.rules.expired} · бессрочных ${cur.rules.permanent}`);
  lines.push(`Навыки: живых ${cur.skills.live} · истёкших ${cur.skills.expired}`);
  lines.push(`Маршруты: ${cur.routes}`);
  lines.push(`Ноды: ${cur.workers.alive}/${cur.workers.total} живых`);
  return lines;
}

const cur = current();
const prev = readJson(STATE, null);
const changes = diff(prev, cur);
if (!NO_SAVE) {
  try {
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify(cur, null, 1), 'utf8');
  } catch (e) {}
}
if (JSON_OUT) {
  console.log(JSON.stringify({ current: cur, changes }, null, 2));
  process.exit(0);
}
if (QUIET) {
  if (!changes.length) process.exit(0);
  for (const c of changes) console.log('• ' + c);
  process.exit(0);
}
for (const line of render(cur)) console.log(line);
if (changes.length) {
  console.log('');
  console.log('Изменилось с прошлого раза:');
  for (const c of changes) console.log('  • ' + c);
} else if (prev) {
  console.log('Изменений с прошлого раза нет.');
}
