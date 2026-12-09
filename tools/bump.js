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

// CHANGELOG: «Unreleased» становится версией, сверху появляется новый пустой Unreleased
let log = fs.readFileSync(LOG, 'utf8');
const emptyUnreleased = '## [Unreleased]\n\nНичего пока.\n\n';
if (!log.includes('## [Unreleased]')) {
  log = log.replace('## [0.', '## [Unreleased]\n\nНичего пока.\n\n## [0.');
}
if (log.includes('## [' + next + ']')) {
  console.log('раздел ' + next + ' уже есть в CHANGELOG — оставляю как есть');
} else {
log = log.replace('## [Unreleased]\n\nНичего пока.\n\n',
  '## [Unreleased]\n\nНичего пока.\n\n## [' + next + '] — ' + today + '\n\nНичего пока.\n\n');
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
const okCommit = okAdd && git(['commit', '-m', 'release: v' + next], 'коммит release: v' + next);
let tagOk = false;
if (okCommit) {
  tagOk = git(['tag', '-a', 'v' + next, '-m', 'v' + next], 'тег v' + next);
  if (!tagOk) {
    console.log('  тег с аннотацией не создался — пробую лёгкий');
    tagOk = git(['tag', 'v' + next], 'лёгкий тег v' + next);
  }
  // проверяем, что тег действительно есть: молчаливый провал обходится дорого —
  // однажды релиз ушёл без тега и пришлось ставить вручную
  let list = '';
  try {
    list = String(execFileSync('git', ['tag', '-l', 'v' + next], { cwd: ROOT }));
  } catch (e) {
    list = '';
  }
  if (!list.trim().includes('v' + next)) {
    console.log('  ✗ тег v' + next + ' не появился — остановись и разберись, релиз не публиковать');
    tagOk = false;
  }
} else {
  console.log('  без коммита тег не ставлю');
}

if (!tagOk) process.exitCode = 1;

console.log('\nдальше:');
console.log('  git push origin main && git push origin v' + next);
console.log('  на GitHub: Releases → Draft a new release → выбрать тег v' + next + ' → описание из CHANGELOG');
