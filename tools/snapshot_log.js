// Журнал снимков: append-only цепочка. Подпись защищает отдельный снимок,
// журнал показывает, что ни один снимок не выпал и порядок не переписан.
//
//   node tools/snapshot_log.js append <id>      дописать снимок в журнал (зовёт context.js)
//   node tools/snapshot_log.js verify           проверить цепочку и наличие файлов
//   node tools/snapshot_log.js list             последние записи
//
// Как устроено: каждая строка — JSON с полями n (номер), at, id, sha256 контекста,
// prev (hash предыдущей строки) и hash (sha256 от содержимого этой строки без hash).
// Переписать строку нельзя: изменится hash, и следующая строка перестанет сходиться.
// Удалить строку тоже видно: разрыв в prev.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const SNAPS = path.join(DATA, 'context');
const JOURNAL = path.join(DATA, 'context', 'journal.jsonl');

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

if (require.main === module) {
  const cmd = (process.argv[2] || 'verify').toLowerCase();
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
  if (cmd === 'list') {
    const r = verify();
    console.log('записей: ' + r.entries + ' · цепочка: ' + (r.ok ? 'сходится' : 'ПРОБЛЕМЫ'));
    if (r.problems.length) for (const p of r.problems.slice(0, 10)) console.log('  · ' + p);
    process.exit(r.ok ? 0 : 1);
  }
  const r = verify();
  console.log('снимков в журнале: ' + r.entries);
  if (r.ok) {
    console.log('цепочка сходится, подмены и пропусков нет');
    process.exit(0);
  }
  console.log('найдено проблем: ' + r.problems.length);
  for (const p of r.problems.slice(0, 10)) console.log('  ✗ ' + p);
  process.exit(1);
}

module.exports = { append, verify };
