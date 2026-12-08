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

try {
  execFileSync('git', ['add', 'package.json', 'CHANGELOG.md'], { cwd: ROOT });
  execFileSync('git', ['commit', '-m', 'release: v' + next], { cwd: ROOT });
  execFileSync('git', ['tag', '-a', 'v' + next, '-m', 'v' + next], { cwd: ROOT });
  console.log('коммит и тег v' + next + ' созданы');
} catch (e) {
  console.log('git: ' + String(e.message).slice(0, 120));
  console.log('проверь вручную: git add -A && git commit -m "release: v' + next + '" && git tag -a v' + next);
}

console.log('\nдальше:');
console.log('  git push origin main && git push origin v' + next);
console.log('  на GitHub: Releases → Draft a new release → выбрать тег v' + next + ' → описание из CHANGELOG');
