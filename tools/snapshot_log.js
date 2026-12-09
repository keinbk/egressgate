// Журнал снимков: append-only цепочка. Подпись защищает отдельный снимок,
// журнал показывает, что ни один снимок не выпал и порядок не переписан.
//
//   node tools/snapshot_log.js append <id>      дописать снимок в журнал (зовёт context.js)
//   node tools/snapshot_log.js verify           проверить цепочку и наличие файлов
//   node tools/snapshot_log.js list             последние записи
//   node tools/snapshot_log.js head             отпечаток головы журнала
//   node tools/snapshot_log.js anchor           записать отпечаток головы в ANCHORS.md
//   node tools/snapshot_log.js anchors          сверить журнал с опубликованными якорями
//
// Как устроено: каждая строка — JSON с полями n (номер), at, id, sha256 контекста,
// prev (hash предыдущей строки) и hash (sha256 от содержимого этой строки без hash).
// Переписать строку нельзя: изменится hash, и следующая строка перестанет сходиться.
// Удалить строку тоже видно: разрыв в prev.
//
// Где цепочка бессильна: тот, кто правит журнал, может пересчитать все хеши от начала —
// внутренне цепочка сойдётся. Поэтому голова журнала время от времени публикуется:
// ANCHORS.md (append-only, в git) хранит «на записи N был такой hash». Пересчёт всего
// журнала после публикации сразу виден: якорь не сойдётся.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const SNAPS = path.join(DATA, 'context');
const JOURNAL = path.join(DATA, 'context', 'journal.jsonl');
// якоря: рядом с данными. В рабочем режиме — корень репозитория (публикуется в git),
// во временном каталоге тестов — свой файл, чтобы не мешать настоящим якорям
const ANCHORS = process.env.EGRESSGATE_ANCHORS
  ? path.resolve(String(process.env.EGRESSGATE_ANCHORS))
  : (process.env.EGRESSGATE_DATA ? path.join(DATA, 'ANCHORS.md') : path.join(ROOT, 'ANCHORS.md'));


function sha(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function lastLine() {
  try {
    const lines = fs.readFileSync(JOURNAL, 'utf8').split('\n').filter(Boolean);
    return lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  } catch (e) {
    return null;
  }
}

function append(snapshot) {
  fs.mkdirSync(SNAPS, { recursive: true });
  const prev = lastLine();
  const entry = {
    n: prev ? prev.n + 1 : 1,
    at: new Date().toISOString(),
    id: snapshot.id,
    context_sha256: snapshot.context_sha256,
    rules: (snapshot.rules || []).length,
    knowledge: (snapshot.knowledge || []).length,
    prev: prev ? prev.hash : 'genesis',
  };
  entry.hash = sha(JSON.stringify({ n: entry.n, at: entry.at, id: entry.id, context_sha256: entry.context_sha256, rules: entry.rules, knowledge: entry.knowledge, prev: entry.prev }));
  fs.appendFileSync(JOURNAL, JSON.stringify(entry) + '\n', 'utf8');
  return entry;
}

function verify() {
  const problems = [];
  let lines = [];
  try {
    lines = fs.readFileSync(JOURNAL, 'utf8').split('\n').filter(Boolean);
  } catch (e) {
    return { ok: true, entries: 0, problems: ['журнала нет — снимки ещё не публиковались'] };
  }
  let prevHash = 'genesis';
  let parsed = [];
  for (let i = 0; i < lines.length; i++) {
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch (err) {
      problems.push('строка ' + (i + 1) + ': не читается как JSON');
      continue;
    }
    parsed.push(e);
    if (e.n !== i + 1) problems.push('строка ' + (i + 1) + ': номер ' + e.n + ', ждали ' + (i + 1));
    const body = { n: e.n, at: e.at, id: e.id, context_sha256: e.context_sha256, rules: e.rules, knowledge: e.knowledge, prev: e.prev };
    if (sha(JSON.stringify(body)) !== e.hash) problems.push('строка ' + (i + 1) + ': hash не сходится — запись правили');
    if (e.prev !== prevHash) problems.push('строка ' + (i + 1) + ': разрыв цепочки (prev ' + String(e.prev).slice(0, 12) + '…, ждали ' + prevHash.slice(0, 12) + '…)');
    prevHash = e.hash;
    const file = path.join(SNAPS, e.id + '.json');
    if (!fs.existsSync(file)) problems.push('строка ' + (i + 1) + ': снимок ' + e.id + ' потерян (файла нет)');
    else {
      try {
        const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (snap.context_sha256 !== e.context_sha256) problems.push('строка ' + (i + 1) + ': снимок ' + e.id + ' подменён (хеш контекста не совпал)');
      } catch (err) {
        problems.push('строка ' + (i + 1) + ': снимок ' + e.id + ' не читается');
      }
    }
  }
  return { ok: problems.length === 0, entries: parsed.length, problems };
}

// ---------------------------------------------------------------- якоря

const ANCHOR_HEADER = [
  '# Якоря журнала снимков',
  '',
  'Каждая строка — отпечаток головы журнала на момент публикации. Файл append-only:',
  'старые строки не правятся. Публикация в git и есть внешняя точка доверия: журнал',
  'можно переписать целиком вместе с хешами, но тогда не сойдётся ни один якорь.',
  '',
  'Сверить: `node tools/snapshot_log.js anchors`. Новый якорь: `node tools/snapshot_log.js anchor`.',
  '',
  '| дата (UTC) | записей | hash головы |',
  '|---|---|---|',
].join('\n');

function head() {
  const last = lastLine();
  if (!last) return null;
  return { n: last.n, at: last.at, id: last.id, hash: last.hash };
}

function parseAnchors() {
  let text = '';
  try { text = fs.readFileSync(ANCHORS, 'utf8'); } catch (e) { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    const m = /^\|\s*([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z)\s*\|\s*(\d+)\s*\|\s*([0-9a-f]{64})\s*\|\s*$/.exec(line.trim());
    if (m) rows.push({ at: m[1], n: Number(m[2]), hash: m[3] });
  }
  return rows;
}

function anchor() {
  const h = head();
  if (!h) return { ok: false, reason: 'журнал пуст — якорить нечего' };
  const rows = parseAnchors();
  const last = rows.length ? rows[rows.length - 1] : null;
  if (last && last.hash === h.hash) return { ok: true, added: false, row: last, reason: 'уже отмечено' };
  const row = { at: h.at, n: h.n, hash: h.hash };
  let text = '';
  try { text = fs.readFileSync(ANCHORS, 'utf8'); } catch (e) {}
  const line = '| ' + row.at + ' | ' + row.n + ' | ' + row.hash + ' |';
  if (!text.trim()) fs.writeFileSync(ANCHORS, ANCHOR_HEADER + '\n' + line + '\n', 'utf8');
  else fs.writeFileSync(ANCHORS, text.replace(/\s*$/, '') + '\n' + line + '\n', 'utf8');
  return { ok: true, added: true, row, reason: 'записано' };
}

// проверка якорей: для каждого «на записи N был hash H» журнал должен это подтверждать
function verifyAnchors() {
  const problems = [];
  const rows = parseAnchors();
  let lines = [];
  const journalExists = fs.existsSync(JOURNAL);
  try { lines = fs.readFileSync(JOURNAL, 'utf8').split('\n').filter(Boolean); } catch (e) {}
  // журнала нет (чистый клон, другой компьютер) — якоря проверить нечем, это не подмена
  if (!journalExists) return { ok: true, anchors: rows.length, checked: false, problems: [] };
  let prevN = 0;
  for (const a of rows) {
    if (a.n > lines.length) {
      problems.push('якорь ' + a.at + ': журнал короче — записей ' + lines.length + ', в якоре ' + a.n);
      continue;
    }
    let e = null;
    try { e = JSON.parse(lines[a.n - 1]); } catch (err) {}
    if (!e) {
      problems.push('якорь ' + a.at + ': строка ' + a.n + ' журнала не читается');
      continue;
    }
    if (e.hash !== a.hash) problems.push('якорь ' + a.at + ': hash головы на записи ' + a.n + ' не совпал — журнал переписан');
    if (e.n !== a.n) problems.push('якорь ' + a.at + ': на записи ' + a.n + ' стоит номер ' + e.n);
    if (a.n < prevN) problems.push('якорь ' + a.at + ': порядок якорей нарушен');
    prevN = a.n;
  }
  return { ok: problems.length === 0, anchors: rows.length, checked: true, problems };
}

if (require.main === module) {
  const cmd = (process.argv[2] || 'verify').toLowerCase();
  if (cmd === 'head') {
    const h = head();
    if (!h) { console.log('журнал пуст'); process.exit(0); }
    console.log('голова журнала: #' + h.n + ' · ' + h.id);
    console.log('hash:  ' + h.hash);
    console.log('время: ' + h.at);
    process.exit(0);
  }
  if (cmd === 'anchor') {
    const r = anchor();
    if (!r.ok) { console.log(r.reason); process.exit(2); }
    if (!r.added) { console.log('уже отмечено: #' + r.row.n + ' · ' + r.row.hash); process.exit(0); }
    console.log('якорь записан в ' + ANCHORS);
    console.log('| ' + r.row.at + ' | ' + r.row.n + ' | ' + r.row.hash + ' |');
    console.log('дальше: закоммитить ANCHORS.md — публикация и есть внешняя точка доверия');
    process.exit(0);
  }
  if (cmd === 'append') {
    const id = process.argv[3];
    if (!id) { console.log('нужно: append <id снимка>'); process.exit(2); }
    let snap = null;
    try { snap = JSON.parse(fs.readFileSync(path.join(SNAPS, id + '.json'), 'utf8')); } catch (e) {}
    if (!snap) { console.log('нет снимка ' + id); process.exit(2); }
    const e = append(snap);
    console.log('в журнал добавлено: #' + e.n + ' · ' + e.id);
    process.exit(0);
  }
  if (cmd === 'anchors') {
    const a = verifyAnchors();
    if (!a.checked) {
      console.log('якорей: ' + a.anchors + ' · журнала нет — проверить нечем (чистый клон?)');
      process.exit(0);
    }
    console.log('якорей: ' + a.anchors);
    if (a.ok) {
      console.log(a.anchors ? 'журнал сходится с опубликованными якорями' : 'якорей нет — цепочка проверена, но внешне не закреплена');
      process.exit(0);
    }
    console.log('найдено проблем: ' + a.problems.length);
    for (const p of a.problems.slice(0, 10)) console.log('  ✗ ' + p);
    process.exit(1);
  }
  if (cmd === 'list') {
    const r = verify();
    console.log('записей: ' + r.entries + ' · цепочка: ' + (r.ok ? 'сходится' : 'ПРОБЛЕМЫ'));
    if (r.problems.length) for (const p of r.problems.slice(0, 10)) console.log('  · ' + p);
    process.exit(r.ok ? 0 : 1);
  }
  const r = verify();
  const withAnchors = !process.argv.includes('--no-anchors');
  const a = withAnchors ? verifyAnchors() : { ok: true, anchors: 0, problems: [] };
  console.log('снимков в журнале: ' + r.entries);
  if (r.ok) {
    console.log('цепочка сходится, подмены и пропусков нет');
  } else {
    console.log('найдено проблем: ' + r.problems.length);
    for (const p of r.problems.slice(0, 10)) console.log('  ✗ ' + p);
  }
  if (withAnchors) {
    console.log('якорей: ' + a.anchors + (a.ok ? '' : ' · ПРОБЛЕМЫ'));
    if (!a.ok) {
      for (const p of a.problems.slice(0, 10)) console.log('  ✗ ' + p);
      console.log('журнал расходится с тем, что было опубликовано');
    }
  } else {
    console.log('якоря: не проверялись (--no-anchors)');
  }
  process.exit(r.ok && a.ok ? 0 : 1);
}

module.exports = { append, verify, verifyAnchors, anchor, head, parseAnchors };
