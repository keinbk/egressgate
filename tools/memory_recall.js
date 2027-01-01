// Recall-метрика на golden set: нужные правила и знания попали в снимок?
//
//   node tools/memory_recall.js [--json]
//
// Golden set — data/memory_golden.json:
//   { "cases": [ { "task": "...", "expect": ["R-001", "K-001"] } ] }
// Мерим recall (доля ожидаемого, попавшего в снимок), precision и размер
// фактического набора. Это baseline, а не оценка "красоты" маршрута.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const GOLDEN = path.join(DATA, 'memory_golden.json');
const LATEST = path.join(DATA, 'context', 'latest.json');
const JSON_OUT = process.argv.includes('--json');

function load(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

const golden = load(GOLDEN, { cases: [] });
if (!Array.isArray(golden.cases) || !golden.cases.length) {
  console.log('golden set пуст: ' + GOLDEN);
  process.exit(2);
}

const rows = [];
for (const c of golden.cases) {
  const task = String(c.task || '').trim();
  if (!task) continue;
  execFileSync(process.execPath, [path.join(__dirname, 'context.js'), 'assemble', task], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, EGRESSGATE_DATA: DATA },
  });
  const s = load(LATEST, {});
  const actual = new Set([
    ...(s.rules || []).map((r) => r.id),
    ...(s.knowledge || []).map((k) => k.id),
  ]);
  const expect = (c.expect || []).map(String);
  const hit = expect.filter((id) => actual.has(id));
  const recall = expect.length ? hit.length / expect.length : 1;
  const precision = actual.size ? hit.length / actual.size : 1;
  rows.push({
    task,
    expect,
    actual: [...actual],
    hit,
    recall: Number(recall.toFixed(3)),
    precision: Number(precision.toFixed(3)),
    tokens_est: Math.round(JSON.stringify({ rules: s.rules || [], knowledge: s.knowledge || [] }).length / 3),
  });
}

const avgRecall = rows.reduce((n, r) => n + r.recall, 0) / Math.max(1, rows.length);
const avgPrecision = rows.reduce((n, r) => n + r.precision, 0) / Math.max(1, rows.length);
const summary = {
  cases: rows.length,
  recall: Number(avgRecall.toFixed(3)),
  precision: Number(avgPrecision.toFixed(3)),
  rows,
};
if (JSON_OUT) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log('golden set: ' + summary.cases + ' задач · recall ' + summary.recall + ' · precision ' + summary.precision);
  for (const r of rows) {
    console.log('  ' + (r.recall === 1 ? '✅' : '⚠️ ') + ' recall ' + r.recall + ' · precision ' + r.precision +
      ' · ' + r.task.slice(0, 26) + ' · не хватает: ' + (r.expect.filter((id) => !r.actual.includes(id)).join(', ') || '—'));
  }
}
process.exit(avgRecall === 1 ? 0 : 1);
