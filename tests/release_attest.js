// Манифест релиза: версия, коммит, хеши файлов, подпись; проверка без сети.
//
//   node tests/release_attest.js
//
// Проверяем:
//   1. манифест собирается из git и package.json, версия и коммит на месте;
//   2. подпись системы сходится нашим порядком, правка манифеста её ломает;
//   3. подмена файла в манифесте ловится;
//   4. verify работает без сети и без gh;
//   5. attest без gh честно говорит «не сделана» и возвращает 3, а не делает вид.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-rel-'));

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'release_attest.js')].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

const manFile = path.join(TMP, 'release.json');
const made = run(['make', '--out', manFile]);
check('манифест собран', made.code === 0 && fs.existsSync(manFile), made.out.split('\n')[0]);
const man = read(manFile);
check('схема и версия на месте', man.schema === 'egress.release/1' && /^\d+\.\d+\.\d+/.test(man.version), man.version);
check('коммит записан', /^[0-9a-f]{40}$/.test(man.commit), String(man.commit).slice(0, 12));
check('файлы с хешами есть', (man.files || []).length >= 1 && man.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)), 'файлов ' + (man.files || []).length);
check('ключ системы указан', /^[0-9a-f]{16}$/.test(man.gate.key), man.gate.key);

const ok = run(['verify', manFile]);
check('манифест проверяется офлайн', ok.code === 0 && /в порядке/.test(ok.out), ok.out.split('\n')[0]);

const forged = { ...man, version: '9.9.9' };
const forgedFile = path.join(TMP, 'forged.json');
fs.writeFileSync(forgedFile, JSON.stringify(forged, null, 1), 'utf8');
const bad = run(['verify', forgedFile]);
check('правка манифеста ломает подпись', bad.code === 5 && /подпись/.test(bad.out), bad.out.split('\n')[0]);

// подмена файла из манифеста: берём тот, что лежит рядом (package.json)
const target = man.files.find((f) => f.file === 'package.json') || man.files[0];
const realPath = path.join(ROOT, target.file);
const original = fs.readFileSync(realPath);
const copyDir = fs.mkdtempSync(path.join(TMP, 'dir-'));
for (const f of man.files) fs.copyFileSync(path.join(ROOT, f.file), path.join(copyDir, f.file));
const okCopy = run(['verify', manFile, '--dir', copyDir]);
check('проверка по копии каталога проходит', okCopy.code === 0, okCopy.out.split('\n')[0]);
fs.writeFileSync(path.join(copyDir, target.file), 'подмена', 'utf8');
const tampered = run(['verify', manFile, '--dir', copyDir]);
check('подмена файла ловится', tampered.code === 5 && /подменён/.test(tampered.out), tampered.out.split('\n')[0]);

const att = run(['attest', manFile]);
// на машине без gh — код 3, на машине с gh без входа — код 4: оба раза инструмент
// не делает вид, что аттестация сделана, и прямо говорит, чего не хватает
const attDirect = (att.code === 3 && /gh не установлен/.test(att.out))
  || (att.code === 4 && /не авторизован/.test(att.out));
check('attest без gh говорит прямо', attDirect, att.out.split('\n')[0]);

const showOut = run(['show', manFile]);
check('show читает манифест', showOut.code === 0 && /версия:/.test(showOut.out) && /коммит:/.test(showOut.out), showOut.out.split('\n')[1] || '');

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('релиз: версия, коммит, хеши и подпись; проверка офлайн, аттестация отдельно');
