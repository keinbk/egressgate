// Опись результата: подпись, хеши файлов, подмена видна, чужие данные не принимаются.
//
//   node tests/inventory.js
//
// Проверяем:
//   1. опись собирается из потока и сертификата: файлы, проверки, производитель;
//   2. подпись системы сходится нашим порядком, правка описи её ломает;
//   3. подмена файла и подмена размера ловятся;
//   4. без сертификата опись не собирается (код 2);
//   5. вложения попадают в опись и тоже проверяются.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-inv-'));
const CERTS = path.join(HUB, 'certs');
const ENV = { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: CERTS };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: ENV });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function read(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

fs.mkdirSync(CERTS, { recursive: true });
fs.writeFileSync(path.join(HUB, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'inv', pattern: 'опись|проверк', stream: 'udp', checks: ['command:node -e process.exit(0)'] }],
}, null, 1), 'utf8');
run('keys.js', ['init']);

// главный файл и вложение
const mainFile = path.join(HUB, 'Смета.json');
fs.writeFileSync(mainFile, JSON.stringify({ positions: 3, total: 1000 }), 'utf8');
const extraFile = path.join(HUB, 'КП.json');
fs.writeFileSync(extraFile, JSON.stringify({ offer: 1400 }), 'utf8');

const opened = run('firewall.js', ['open', 'проверка описи']);
const flow = (opened.out.match(/соединение (f\d+)/) || [])[1];
check('поток открыт по маршруту с проверкой', Boolean(flow), opened.out.split('\n')[0]);

const noCert = run('inventory.js', ['make', '--flow', flow, '--out', path.join(HUB, 'no.json')]);
check('без сертификата опись не собирается', noCert.code === 2 && /сначала certify/.test(noCert.out), noCert.out.split('\n')[0]);

const cert = run('firewall.js', ['certify', flow, mainFile]);
check('сертификат выдан', cert.code === 0, cert.out.split('\n')[0]);

const invFile = path.join(HUB, 'opis.json');
const made = run('inventory.js', ['make', '--flow', flow, '--file', extraFile, '--out', invFile]);
check('опись собрана', made.code === 0 && fs.existsSync(invFile), made.out.split('\n')[0]);
const inv = read(invFile);
check('в описи оба файла с хешами', inv.schema === 'egress.inventory/1' && inv.files.length === 2 && inv.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)), 'файлов ' + inv.files.length);
check('в описи проверки и вердикт сертификата', inv.checks.length === 1 && inv.checks[0].pass === 'да' && inv.certificate.verdict === 'пройдено', JSON.stringify(inv.checks[0]));
check('в описи ключ системы', /^[0-9a-f]{16}$/.test(inv.gate.key), inv.gate.key);

const okVerify = run('inventory.js', ['verify', invFile, '--dir', HUB]);
check('опись проверяется', okVerify.code === 0 && /в порядке/.test(okVerify.out), okVerify.out.split('\n')[0]);

// правка описи ломает подпись
const forged = { ...inv, task: 'другая задача' };
const forgedFile = path.join(HUB, 'forged.json');
fs.writeFileSync(forgedFile, JSON.stringify(forged, null, 1), 'utf8');
const badSig = run('inventory.js', ['verify', forgedFile]);
check('правка описи ломает подпись', badSig.code === 5 && /подпись/.test(badSig.out), badSig.out.split('\n')[0]);

// подмена файла
fs.writeFileSync(extraFile, JSON.stringify({ offer: 99999 }), 'utf8');
const tampered = run('inventory.js', ['verify', invFile, '--dir', HUB]);
check('подмена файла ловится', tampered.code === 5 && /подменён/.test(tampered.out), tampered.out.split('\n')[0]);

// вернуть файл — снова порядок
fs.writeFileSync(extraFile, JSON.stringify({ offer: 1400 }), 'utf8');
const restored = run('inventory.js', ['verify', invFile, '--dir', HUB]);
check('вернули файл — опись снова верна', restored.code === 0, restored.out.split('\n')[0]);

// размер подменён, хеш тот же (нельзя на практике, но проверка должна стоять)
{
  const fake = { ...inv, files: inv.files.map((f) => ({ ...f, size: Number(f.size) + 1 })) };
  const fakeFile = path.join(HUB, 'fake-size.json');
  fs.writeFileSync(fakeFile, JSON.stringify(fake, null, 1), 'utf8');
  const r = run('inventory.js', ['verify', fakeFile]);
  check('правка размера в описи ломает подпись', r.code === 5, r.out.split('\n')[0]);
}

fs.rmSync(HUB, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('опись: файлы с хешами, проверки, производитель; подмена видна');
