// Проверка согласованности выпуска: версия, журнал, тег, README, наборы тестов.
//
//   node tools/release_check.js            проверить текущее состояние
//   node tools/release_check.js --tag v0.25.1   проверить конкретный тег
//
// Зачем: однажды main содержал package.json 0.24.0, CHANGELOG 0.25.0 и тег v0.25.0 —
// внешне это выглядит как рассинхронизация продукта. Скрипт ловит такое до публикации.
//
// Что сверяет:
//   1. версия в package.json = верхний раздел CHANGELOG;
//   2. верхний раздел CHANGELOG датирован;
//   3. последний тег = v<версия> (или указанный тег);
//   4. в коммите этого тега package.json содержит ту же версию;
//   5. число наборов в npm test = числу файлов tests/*.js;
//   6. в README нет упоминания другой версии (кроме истории в CHANGELOG).
//
// Код 0 — всё сходится, 1 — расхождение, 2 — нечего проверять.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'package.json');
const LOG = path.join(ROOT, 'CHANGELOG.md');

function git(args) {
  try {
    return String(execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' })).trim();
  } catch (e) {
    return '';
  }
}

function readAt(ref, file) {
  try {
    return String(execFileSync('git', ['show', ref + ':' + file], { cwd: ROOT, encoding: 'utf8' }));
  } catch (e) {
    return '';
  }
}

const problems = [];
const notes = [];

function check(name, ok, detail) {
  if (ok) {
    notes.push('✓ ' + name + (detail ? ' — ' + detail : ''));
  } else {
    problems.push(name + (detail ? ' — ' + detail : ''));
    notes.push('✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}

const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
const version = String(pkg.version);

// 1. CHANGELOG
const log = fs.readFileSync(LOG, 'utf8');
const top = log.match(/^## \[([0-9]+\.[0-9]+\.[0-9]+)\](?: — (.+))?$/m);
const topVersion = top ? top[1] : '';
const topDate = top ? (top[2] || '') : '';
check('версия package.json совпадает с верхним разделом CHANGELOG',
  topVersion === version, 'package.json ' + version + ' · CHANGELOG ' + (topVersion || '—'));
check('верхний раздел CHANGELOG датирован', /^\d{4}-\d{2}-\d{2}$/.test(topDate), topDate || 'даты нет');

// 2. тег
const tagArg = (() => {
  const i = process.argv.indexOf('--tag');
  return i >= 0 ? process.argv[i + 1] : '';
})();
const tag = tagArg || git(['describe', '--tags', '--abbrev=0']);
check('последний тег соответствует версии', tag === 'v' + version, (tag || 'тегов нет') + ' против v' + version);

// 3. версия внутри коммита тега
if (tag) {
  const pkgAtTag = readAt(tag, 'package.json');
  let tagVersion = '';
  try { tagVersion = JSON.parse(pkgAtTag).version; } catch (e) {}
  check('в коммите тега package.json с той же версией',
    tagVersion === version, tag + ': ' + (tagVersion || 'нет файла'));

  const subject = git(['log', '-1', '--format=%s', tag]);
  check('коммит тега подписан как выпуск', /^release: v/.test(subject), subject || '—');
}

// 4. число наборов тестов
// Красные наборы (падают намеренно, пока дыра открыта) в npm test не входят и
// считаются отдельно. С 14.12.2026 таких нет: audit_holes стал зелёным и вошёл в прогон.
const RED_SUITES = new Set();
const suites = fs.existsSync(path.join(ROOT, 'tests'))
  ? fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.js') && !RED_SUITES.has(f)).length
  : 0;
// в общем прогоне кроме tests/ есть ещё сквозные прогоны (офис, SDK, проверка утечек);
// сравнивать их с файлами tests/ нельзя, поэтому считаем наборы отдельно, а лишние
// прогоны сверяем с известным списком
const ALLOWED_EXTRA = new Set([
  'node examples/office/run_office.js',
  'node examples/mixed/run_mixed.js',
  'node sdk/js/test_node.js',
  'node tools/leak_check.js',
]);
const parts = String(pkg.scripts && pkg.scripts.test || '').split('&&').map((s) => s.trim());
const suiteParts = parts.filter((p) => /^node tests\/[^\s]+\.js$/.test(p));
const extraParts = parts.filter((p) => !/^node tests\/[^\s]+\.js$/.test(p) && p);
check('число наборов в npm test совпадает с файлами tests/',
  suiteParts.length === suites, 'в скрипте ' + suiteParts.length + ' · файлов ' + suites);
check('в прогоне нет посторонних шагов',
  extraParts.every((p) => ALLOWED_EXTRA.has(p)), extraParts.join(' · ') || 'только tests/');

// 5. README: не упоминает чужую версию
for (const readme of ['README.md', 'README.ru.md']) {
  const p = path.join(ROOT, readme);
  if (!fs.existsSync(p)) continue;
  const text = fs.readFileSync(p, 'utf8');
  // не считаем версией куски адресов: 10.2.0.1 и 0.0.0.0 — это не версия проекта
  const mentioned = [...text.matchAll(/(?<![\d.])v?(0\.\d+\.\d+)(?![\d.])/g)].map((m) => m[1]);
  const wrong = mentioned.filter((v) => v !== version);
  check('в ' + readme + ' нет чужой версии', wrong.length === 0, wrong.length ? wrong.slice(0, 3).join(', ') : 'чисто');
}

// 6. рабочее дерево
const dirty = git(['status', '--porcelain']);
check('рабочее дерево без несохранённых изменений', dirty === '', dirty ? dirty.split('\n').slice(0, 3).join('; ') : 'чисто');

// 7. якоря журнала: если журнал есть на этой машине, он должен сходиться с опубликованным
{
  const journal = path.join(ROOT, 'data', 'context', 'journal.jsonl');
  if (!fs.existsSync(journal)) {
    notes.push('· журнала снимков нет — якоря не проверялись (это нормально в чистом клоне)');
  } else {
    const out = (() => {
      try {
        return String(execFileSync(process.execPath, [path.join(__dirname, 'snapshot_log.js'), 'anchors'], { cwd: ROOT, encoding: 'utf8' }));
      } catch (e) {
        return String((e.stdout || '') + (e.stderr || ''));
      }
    })();
    const okAnchors = /сходится с опубликованными якорями|якорей нет/.test(out);
    const count = (out.match(/якорей: (\d+)/) || [])[1] || '0';
    check('журнал снимков сходится с якорями', okAnchors, okAnchors ? 'якорей ' + count : out.split('\n').slice(0, 3).join(' '));
  }
}

console.log(notes.join('\n'));
console.log('');
if (problems.length) {
  console.log('расхождений: ' + problems.length);
  for (const p of problems) console.log('  ✗ ' + p);
  console.log('');
  console.log('перед выпуском приведи к одному состоянию: package.json, CHANGELOG, тег, README');
  process.exit(1);
}
console.log('выпуск согласован: v' + version + ' в package.json, CHANGELOG, теге и README');
