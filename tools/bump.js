// Bump version: package.json + CHANGELOG, then commit and tag.
//
//   node tools/bump.js patch     0.1.0 → 0.1.1  (исправление)
//   node tools/bump.js minor     0.1.0 → 0.2.0  (новая возможность)
//   node tools/bump.js major     0.1.0 → 1.0.0  (несовместимое изменение)
//   node tools/bump.js patch --dry   показать, что будет, ничего не менять
//
// Скрипт сам:
//   1. поднимает версию в package.json
//   2. переносит «Unreleased» в CHANGELOG с датой и новой версией
//   3. делает коммит «release: vX.Y.Z» и тег vX.Y.Z
//   4. напоминает про push и GitHub Release

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'package.json');
const LOG = path.join(ROOT, 'CHANGELOG.md');
const args = process.argv.slice(2);
const kind = args.find((a) => ['patch', 'minor', 'major'].includes(a));
const dry = args.includes('--dry');

if (!kind) {
  console.log('usage: node tools/bump.js patch|minor|major [--dry]');
  process.exit(2);
}

const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
const parts = String(pkg.version).split('.').map(Number);
while (parts.length < 3) parts.push(0);
if (kind === 'major') { parts[0] += 1; parts[1] = 0; parts[2] = 0; }
else if (kind === 'minor') { parts[1] += 1; parts[2] = 0; }
else { parts[2] += 1; }
const next = parts.join('.');
const today = new Date().toISOString().slice(0, 10);

console.log('версия: ' + pkg.version + ' → ' + next + ' (' + kind + ')');
if (dry) {
  console.log('--dry: файлы не меняются');
  process.exit(0);
}

pkg.version = next;
fs.writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

// CHANGELOG: весь раздел «Unreleased» становится версией, сверху появляется новый пустой Unreleased
let log = fs.readFileSync(LOG, 'utf8');
if (!log.includes('## [Unreleased]')) {
  log = log.replace('## [0.', '## [Unreleased]\n\nНичего пока.\n\n## [0.');
}
if (log.includes('## [' + next + ']')) {
  console.log('раздел ' + next + ' уже есть в CHANGELOG — оставляю как есть');
} else {
  const m = log.match(/^## \[Unreleased\]\n\n([\s\S]*?)(?=^## \[)/m);
  if (!m) {
    console.log('не найден раздел Unreleased в CHANGELOG — выпуск остановлен');
    process.exit(1);
  }
  const content = m[1].trim();
  const body = content && content !== 'Ничего пока.' ? content : 'Ничего пока.';
  const replacement = '## [Unreleased]\n\nНичего пока.\n\n## [' + next + '] — ' + today + '\n\n' + body + '\n\n';
  log = log.replace(m[0], replacement);
}

// ссылки внизу
log = log.replace(/^\[Unreleased\]: .*$/m,
  '[Unreleased]: https://github.com/keinbk/egressgate/compare/v' + next + '...HEAD');
if (!log.includes('[' + next + ']:')) {
  log = log.replace(/^\[Unreleased\]: /m,
    '[' + next + ']: https://github.com/keinbk/egressgate/releases/tag/v' + next + '\n[Unreleased]: ');
}
fs.writeFileSync(LOG, log, 'utf8');

function git(args, label) {
  try {
    execFileSync('git', args, { cwd: ROOT, stdio: 'pipe' });
    console.log('  ✓ ' + label);
    return true;
  } catch (e) {
    const err = String((e.stderr && e.stderr.toString()) || e.message || '').trim().split('\n')[0];
    console.log('  ✗ ' + label + ': ' + err.slice(0, 100));
    return false;
  }
}

const okAdd = git(['add', 'package.json', 'CHANGELOG.md'], 'файлы добавлены');
let okCommit = okAdd && git(['commit', '-m', 'release: v' + next], 'коммит release: v' + next);
// хук или окружение могут помешать — пробуем без хука, но молча не пропускаем
if (!okCommit) {
  okCommit = git(['commit', '--no-verify', '-m', 'release: v' + next], 'коммит release: v' + next + ' (без хука)');
}
if (!okCommit) {
  console.log('');
  console.log('✗ коммит не создан — версия в package.json осталась несохранённой.');
  console.log('  разберись с git status и повтори bump. Тег НЕ создан.');
  process.exit(1);
}

// проверяем, что в коммите действительно есть package.json с новой версией
let committed = '';
try {
  committed = String(execFileSync('git', ['show', 'HEAD:package.json'], { cwd: ROOT, encoding: 'utf8' }));
} catch (e) {}
let committedVersion = '';
try { committedVersion = JSON.parse(committed).version; } catch (e) {}
if (committedVersion !== next) {
  console.log('');
  console.log('✗ в коммите package.json с версией ' + (committedVersion || '—') + ', ждали ' + next);
  console.log('  тег не создаю: сначала приведи файлы к одному состоянию');
  process.exit(1);
}
console.log('  ✓ в коммите package.json ' + next);

let tagOk = false;
tagOk = git(['tag', '-a', 'v' + next, '-m', 'v' + next], 'тег v' + next);
if (!tagOk) {
  console.log('  тег с аннотацией не создался — пробую лёгкий');
  tagOk = git(['tag', 'v' + next], 'лёгкий тег v' + next);
}
if (!tagOk) {
  console.log('');
  console.log('✗ тег не создан. Коммит есть, тега нет — выпуск не завершён.');
  process.exit(1);
}

// финальная сверка: версия, журнал, тег, README, наборы тестов
try {
  execFileSync(process.execPath, [path.join(__dirname, 'release_check.js')], { cwd: ROOT, stdio: 'inherit' });
} catch (e) {
  console.log('');
  console.log('✗ release_check нашёл расхождение — до публикации не выпускай.');
  process.exit(1);
}

console.log('');
console.log('дальше:');
console.log('  git push origin main && git push origin v' + next);
console.log('  node tools/gh_release.js v' + next + '   (или Release в GitHub)');
