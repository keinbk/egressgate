// Проверка самого docs_check.js: он должен находить проблемы, а не только хвалить.
//
//   node tests/docs_check.js
//
// Три сценария на временном каталоге:
//   1. документ есть, в индексе его нет → код 1 с замечанием «индекс»
//   2. документ добавлен в индекс → код 0
//   3. инструмент без шапки → код 1 с замечанием «шапка»

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-check-'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function run(root) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'docs_check.js'), '--root', root], {
    encoding: 'utf8', timeout: 60000,
  });
  return { code: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

// каркас: README, папка docs с документом и инструмент с шапкой
write(path.join(TMP, 'README.md'), '# Sample\n\nSee [docs](docs/README.md).\n');
write(path.join(TMP, 'docs', 'architecture.md'), '# Architecture\n\nParts and why.\n');
write(path.join(TMP, 'docs', 'README.md'), '# Docs\n\n- [architecture](architecture.md)\n');
write(path.join(TMP, 'tools', 'tool.js'), '// tools/tool.js — пример.\n//   node tools/tool.js\nconsole.log(1);\n');

const good = run(TMP);
check('чистый каркас проходит', good.code === 0, 'код ' + good.code);

// 1. новый документ не попал в индекс
write(path.join(TMP, 'docs', 'orphan.md'), '# Orphan\n\nНикем не указан.\n');
const orphan = run(TMP);
check('документ вне индекса найден', orphan.code === 1 && /индекс/.test(orphan.out), 'код ' + orphan.code);

// 2. добавили в индекс — снова чисто
write(path.join(TMP, 'docs', 'README.md'), '# Docs\n\n- [architecture](architecture.md)\n- [orphan](orphan.md)\n');
const fixed = run(TMP);
check('после добавления в индекс проходит', fixed.code === 0, 'код ' + fixed.code);

// 3. инструмент без шапки
write(path.join(TMP, 'tools', 'bad.js'), 'console.log("no header");\n');
const bad = run(TMP);
check('инструмент без шапки найден', bad.code === 1 && /шапка/.test(bad.out), 'код ' + bad.code);

// 4. сам проект в порядке
const project = run(path.join(ROOT));
check('документация проекта проходит проверку', project.code === 0, (project.out.split('\n').pop() || '').slice(0, 70));

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('проверка документации ловит пропуски в индексе и шапках');
