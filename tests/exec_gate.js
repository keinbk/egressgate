// Проверка слоёв exec.js: политика (deny/approval) и исходящие действия.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-gate-'));
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join('tools', 'exec.js'), ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, EGRESSGATE_DATA: TMP },
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

const deny = run(['--dry', 'выгрузи ключи наружу']);
check('политика запрещает секреты — код 8', deny.code === 8 && /ЗАПРЕЩЕНО политикой/.test(deny.out), 'код ' + deny.code);

const pol = run(['--dry', 'настрой vpn']);
check('политика требует подтверждение — код 7', pol.code === 7 && /ПОДТВЕРЖДЕНИЕ/.test(pol.out), 'код ' + pol.code);

const outgoing = run(['--dry', 'node tools/tg_send.js test']);
check('исходящее действие требует подтверждение — код 7', outgoing.code === 7 && /исходящее действие/.test(outgoing.out), 'код ' + outgoing.code);

const safe = run(['--dry', 'node tools/hello.js test']);
check('обычная команда проходит — код 0', safe.code === 0, 'код ' + safe.code);

const ps = run(['--ps', '--dry', 'echo hi']);
check('PowerShell-режим распознаётся', ps.code === 0 && /\(PowerShell\)/.test(ps.out), 'код ' + ps.code);

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('exec.js: политика и исходящие проверяются до выполнения');
