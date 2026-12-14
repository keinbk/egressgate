// Проверка сканера опасных удалений: strict проходит на проекте, но новый
// неразрешённый вызов падает даже при наличии require('./lib/guard') в файле.
//
//   node tests/audit_danger.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'audit_danger.js');
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(root) {
  try {
    const out = execFileSync(process.execPath, [TOOL, '--root', root, '--strict'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

const ok = run(ROOT);
check('проект проходит strict', ok.code === 0, (ok.out.split('\n').slice(-3).join(' ')).slice(0, 100));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-danger-'));
fs.mkdirSync(path.join(tmp, 'tools', 'lib'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'tools', 'evil.js'),
  "const guard = require('./lib/guard');\nfs.rmSync('/user/data', { recursive: true });\n", 'utf8');
const bad = run(tmp);
check('новый вызов удаления не скрывается require guard в файле', bad.code !== 0 && /УДАЛЕНИЕ БЕЗ ЯВНОГО РАЗРЕШЕНИЯ/.test(bad.out),
  bad.out.split('\n').slice(-3).join(' ').slice(0, 120));

fs.mkdirSync(path.join(tmp, 'tools', 'lib'), { recursive: true });
try { fs.unlinkSync(path.join(tmp, 'tools', 'evil.js')); } catch (e) {}
// безопасный технический шаблон допустим только в разрешённом файле (atomic.js)
fs.writeFileSync(path.join(tmp, 'tools', 'lib', 'atomic.js'),
  "const tmp = '/tmp/x'; try { fs.rmSync(tmp, { force: true }); } catch (e) {}\n", 'utf8');
const atomicOk = run(tmp);
check('явно разрешённый технический шаблон в atomic.js проходит', atomicOk.code === 0, 'код ' + atomicOk.code);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('сканер опасных удалений: проверка по строкам, guard больше не прячет новый вызов');
