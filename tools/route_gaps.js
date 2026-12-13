// Пробелы маршрутизации: журнал задач, которые не попали ни в один маршрут.
//
//   node tools/route_gaps.js add "<текст задачи>" [--by <кто>]   записать пробел
//   node tools/route_gaps.js list [--json]                       что накопилось
//   node tools/route_gaps.js close <id> [--route <id маршрута>]  пробел закрыт маршрутом
//   node tools/route_gaps.js report [--days 7] [--json]          сводка и порог недели
//
// Зачем: маршрут, который не нашёлся, раньше просто отдавал matched: false — и всё.
// Задача шла «как обычно», а тема, под которую нет маршрута, терялась между
// разговорами. Журнал делает дыру видимой: её видно в отчёте, и открытый пробел
// старше недели валит тест, а не ждёт, пока о нём вспомнят.
//
// Файл data/route_gaps.jsonl (data/ в .gitignore) — append-only:
//   • новый пробел   — строка: id, at, text, by, status, route, closed_at, seen, last_at;
//   • повтор текста  — не новый пробел, а строка с тем же id, seen+1 и свежим last_at;
//   • закрытие       — строка с тем же id, status: closed, route, closed_at.
// Состояние — свёртка строк по id: последняя строка важнее, seen не убывает.
// Поэтому «пробелов» в списке ровно столько, сколько тем; строк в файле может быть
// больше — это история, а не дубли.
//
// Дедупликация — по нормализованному тексту: нижний регистр, ё→е, пробелы в один.
// Закрытый пробел, который пришёл снова, открывается заново: тема вернулась, а
// маршрута по-прежнему нет — это регресс, а не «уже разобрались».
//
// Журнал не ломает маршрутизацию: запись вспомогательная, ошибка файла гасится
// (record вернёт null), отказ маршрута остаётся отказом.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILE_NAME = 'route_gaps.jsonl';
const MAX_TEXT = 300;
const DEFAULT_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

// каталог данных можно переопределить — так же, как в router.js: тесты работают
// во временном каталоге и не трогают настоящий data/route_gaps.jsonl
function dataDir() {
  return process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
}

function journalFile() {
  return path.join(dataDir(), FILE_NAME);
}

function normalize(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function nowISO() {
  return new Date().toISOString();
}

function ageDays(iso, now) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 0;
  return Math.floor(((now || Date.now()) - t) / DAY);
}

function short(text, max) {
  const t = String(text || '');
  const lim = max || 50;
  return t.length > lim ? t.slice(0, lim - 1) + '…' : t;
}

// одна запись состояния: все поля на месте, даже если в строке их не было
function entry(g) {
  return {
    id: String(g.id),
    at: String(g.at || ''),
    text: String(g.text || ''),
    by: String(g.by || ''),
    status: g.status === 'closed' ? 'closed' : 'open',
    route: String(g.route || ''),
    closed_at: g.closed_at ? String(g.closed_at) : null,
    seen: Math.max(1, Number(g.seen) || 1),
    last_at: String(g.last_at || g.at || ''),
  };
}

function readLines() {
  try {
    return fs.readFileSync(journalFile(), 'utf8').split('\n').filter((l) => l.trim());
  } catch (e) {
    return [];
  }
}

// строки → пробелы: последняя строка по id важнее, seen не убывает
function all() {
  const byId = new Map();
  for (const line of readLines()) {
    let rec = null;
    try { rec = JSON.parse(line); } catch (e) { continue; }
    if (!rec || typeof rec !== 'object' || !rec.id) continue;
    const id = String(rec.id);
    const prev = byId.get(id) || null;
    const next = prev ? Object.assign({}, prev, rec) : Object.assign({}, rec);
    next.id = id;
    next.seen = Math.max(1, Number(prev && prev.seen) || 1, Number(rec.seen) || 1);
    byId.set(id, entry(next));
  }
  return [...byId.values()];
}

function append(rec) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = journalFile();
  // журнал дописывается, а не переписывается; если последняя строка без перевода
  // строки — ставим его, чтобы не склеить две записи
  let prefix = '';
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(1);
      fs.readSync(fd, buf, 0, 1, st.size - 1);
      fs.closeSync(fd);
      if (buf[0] !== 0x0a) prefix = '\n';
    }
  } catch (e) {}
  fs.appendFileSync(file, prefix + JSON.stringify(rec) + '\n', 'utf8');
}

function nextId(entries, at) {
  const day = String(at).slice(0, 10).replace(/-/g, '');
  const prefix = 'g-' + day + '-';
  let n = 0;
  for (const g of entries) {
    if (!g.id.startsWith(prefix)) continue;
    const k = Number(g.id.slice(prefix.length));
    if (Number.isFinite(k) && k > n) n = k;
  }
  return prefix + (n + 1);
}

function countOpen(entries, rec) {
  const rest = entries.filter((g) => g.id !== rec.id);
  return rest.filter((g) => g.status === 'open').length + (rec.status === 'open' ? 1 : 0);
}

// записать пробел. Возвращает запись (created/reopened/open) или null, если
// журнал недоступен: сбой записи не должен ломать маршрутизацию.
function record(text, by) {
  try {
    const shown = clip(text);
    if (!shown) return null;
    const key = normalize(shown);
    const entries = all();
    const at = nowISO();
    const same = entries.find((g) => normalize(g.text) === key) || null;

    if (same) {
      const reopen = same.status === 'closed';
      const rec = {
        id: same.id,
        at: same.at || at,
        text: same.text,
        by: same.by || String(by || '').trim() || 'route.js',
        status: 'open',
        route: reopen ? '' : same.route,
        closed_at: reopen ? null : same.closed_at,
        seen: same.seen + 1,
        last_at: at,
      };
      append(rec);
      return { ...entry(rec), created: false, reopened: reopen, open: countOpen(entries, rec) };
    }

    const rec = {
      id: nextId(entries, at),
      at,
      text: shown,
      by: String(by || '').trim() || 'route.js',
      status: 'open',
      route: '',
      closed_at: null,
      seen: 1,
      last_at: at,
    };
    append(rec);
    return { ...entry(rec), created: true, reopened: false, open: countOpen(entries, rec) };
  } catch (e) {
    return null;
  }
}

// закрыть пробел маршрутом (или без него, если тема признана вне проекта)
function close(id, route) {
  try {
    const wanted = String(id || '').trim();
    if (!wanted) return { ok: false, reason: 'нужен id пробела: close <id> [--route <id маршрута>]' };
    const entries = all();
    const found = entries.find((g) => g.id === wanted) || null;
    if (!found) return { ok: false, reason: 'нет такого пробела: ' + wanted };
    if (found.status === 'closed') return { ok: true, already: true, gap: found };
    const rec = {
      id: found.id,
      at: found.at,
      text: found.text,
      by: found.by,
      status: 'closed',
      route: String(route || '').trim() || found.route,
      closed_at: nowISO(),
      seen: found.seen,
      last_at: found.last_at,
    };
    append(rec);
    return { ok: true, already: false, gap: entry(rec) };
  } catch (e) {
    return { ok: false, reason: 'не удалось записать журнал: ' + e.message };
  }
}

// сводка: открытые, закрытые, старые (открытые дольше window дней)
function report(days) {
  const window = Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days) : DEFAULT_DAYS;
  const entries = all();
  const now = Date.now();
  const open = entries.filter((g) => g.status === 'open');
  const closed = entries.filter((g) => g.status === 'closed');
  const isOld = (g) => {
    const t = Date.parse(g.at);
    return Number.isFinite(t) && (now - t) > window * DAY;
  };
  const isFresh = (g) => {
    const t = Date.parse(g.last_at || g.at);
    return Number.isFinite(t) && (now - t) <= window * DAY;
  };
  return {
    days: window,
    file: journalFile(),
    exists: fs.existsSync(journalFile()),
    total: entries.length,
    open: open.length,
    closed: closed.length,
    stale: open.filter(isOld),
    fresh: entries.filter(isFresh),
  };
}

function printReport(r) {
  console.log('пробелы маршрутов: всего ' + r.total + ' · открыто ' + r.open + ' · закрыто ' + r.closed + ' · окно ' + r.days + ' дн');
  if (!r.exists) console.log('журнала ещё нет: ' + r.file);
  else if (!r.total) console.log('журнал пуст: ' + r.file);
  if (r.open) {
    console.log('открытые:');
    for (const g of r.stale) {
      console.log('  ✗ ' + g.id + ' · ' + ageDays(g.at) + ' дн · «' + short(g.text, 60) + '» · ' + (g.by || '—'));
    }
    // открытые в пределах окна: сначала старые, потом свежие
    const freshOpen = r.fresh.filter((g) => g.status === 'open' && !r.stale.some((s) => s.id === g.id));
    if (freshOpen.length) console.log('  открытых старше ' + r.days + ' дн нет, свежих: ' + freshOpen.length);
    else if (!r.stale.length) console.log('  открытых старше ' + r.days + ' дн нет');
  } else {
    console.log('открытых пробелов нет');
  }
  console.log('за последние ' + r.days + ' дн отмечено: ' + r.fresh.length + (r.fresh.length ? ' — ' + r.fresh.slice(0, 5).map((g) => g.id).join(', ') : ''));
  if (r.stale.length) {
    console.log('');
    console.log('красный: открытый пробел висит дольше ' + r.days + ' дн — нужен маршрут или решение «тема вне проекта»');
  }
}

// ---------------------------------------------------------------- команды

function parseArgs(argv) {
  const out = { _: [], by: '', route: '', days: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--by') { out.by = argv[i + 1] || ''; i += 1; }
    else if (a === '--route') { out.route = argv[i + 1] || ''; i += 1; }
    else if (a === '--days') { out.days = Number(argv[i + 1]); i += 1; }
    else out._.push(a);
  }
  return out;
}

function usage() {
  console.log('нужно:');
  console.log('  node tools/route_gaps.js add "<текст задачи>" [--by <кто>]');
  console.log('  node tools/route_gaps.js list [--json]');
  console.log('  node tools/route_gaps.js close <id> [--route <id маршрута>]');
  console.log('  node tools/route_gaps.js report [--days 7] [--json]');
}

function cmdAdd(a) {
  const text = a._.join(' ').trim();
  if (!text) { usage(); return 2; }
  const g = record(text, a.by || 'manual');
  if (!g) { console.log('пробел не записан: журнал недоступен (' + journalFile() + ')'); return 2; }
  const what = g.created ? 'записан' : (g.reopened ? 'открыт заново (был закрыт)' : 'уже был, seen ' + g.seen + ', last_at ' + g.last_at);
  console.log('пробел ' + g.id + ' · ' + what + ' · открытых: ' + g.open + ' · «' + short(g.text, 50) + '»');
  return 0;
}

function cmdList(a) {
  const rows = all();
  if (a.json) { console.log(JSON.stringify(rows, null, 1)); return 0; }
  const open = rows.filter((g) => g.status === 'open').length;
  console.log('пробелов: ' + rows.length + ' · открыто: ' + open + ' · закрыто: ' + (rows.length - open) +
    ' · файл: ' + (fs.existsSync(journalFile()) ? journalFile() : journalFile() + ' (ещё нет)'));
  const w = Math.max(9, ...rows.map((g) => g.id.length));
  for (const g of rows) {
    const seen = g.seen > 1 ? 'seen ' + g.seen : '';
    console.log('  ' + String(g.id).padEnd(w + 1) + String(g.status).padEnd(7) + (seen ? seen + ' · ' : '') +
      '«' + short(g.text, 46) + '»' + (g.by ? ' · ' + g.by : '') + (g.route ? ' → ' + g.route : ''));
  }
  return 0;
}

function cmdClose(a) {
  const res = close(a._[0], a.route);
  if (!res.ok) { console.log(res.reason); return 2; }
  const g = res.gap;
  if (res.already) { console.log('пробел ' + g.id + ' уже закрыт' + (g.route ? ' маршрутом ' + g.route : '')); return 0; }
  console.log('пробел ' + g.id + ' закрыт' + (g.route ? ' маршрутом ' + g.route : ' без маршрута (тема вне проекта)') +
    ' · «' + short(g.text, 50) + '»');
  return 0;
}

function cmdReport(a) {
  const r = report(a.days);
  if (a.json) console.log(JSON.stringify(r, null, 1));
  else printReport(r);
  // открытый пробел старше недели — красный: код 1, чтобы это ловил прогон, а не человек
  return r.stale.length ? 1 : 0;
}

module.exports = {
  record, close, report, list: all, all, normalize, clip, journalFile,
  MAX_TEXT, DEFAULT_DAYS, DAY, ageDays, short,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  const cmd = String(argv[0] || '').toLowerCase();
  const a = parseArgs(argv.slice(1));
  let code = 2;
  if (cmd === 'add') code = cmdAdd(a);
  else if (cmd === 'list') code = cmdList(a);
  else if (cmd === 'close') code = cmdClose(a);
  else if (cmd === 'report') code = cmdReport(a);
  else usage();
  process.exit(code);
}
