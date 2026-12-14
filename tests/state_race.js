// Состояние шлюза под параллельными вызовами: ни один поток не теряется.
//
//   node tests/state_race.js
//
// Аудит: каждый вызов читал conntrack.json целиком, менял и писал обратно без
// замка. При 20 одновременных open в состоянии оставалось 5 потоков. Теперь
// запись под общим замком (data/state.lock.d), и все 20 должны дойти.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-state-race-'));
const ENV = { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: path.join(HUB, 'certs') };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function openAsync(n) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(ROOT, 'tools', 'firewall.js'), 'open', 'сделай смету по акту ' + n],
      { cwd: ROOT, env: ENV, timeout: 60000 },
      (err, stdout) => resolve({ code: err ? (err.code || 1) : 0, out: String(stdout || '') }));
  });
}
function state() { return JSON.parse(fs.readFileSync(path.join(HUB, 'conntrack.json'), 'utf8')); }

(async () => {
  fs.mkdirSync(path.join(HUB, 'certs'), { recursive: true });
  const N = 20;
  const opened = await Promise.all(Array.from({ length: N }, (_, i) => openAsync(i)));
  const okCalls = opened.filter((r) => r.code === 0).length;
  const flows = state().flows || [];
  const ids = new Set(flows.map((f) => f.id));

  check('все вызовы open прошли', okCalls === N, okCalls + ' из ' + N);
  check('в состоянии ровно столько потоков, сколько открыли', flows.length === N, 'потоков: ' + flows.length);
  check('идентификаторы не повторились', ids.size === N, 'уникальных: ' + ids.size);
  check('замок снят после прогона', !fs.existsSync(path.join(HUB, 'state.lock.d')), 'state.lock.d');

  // 4. замок: живой владелец не теряет его по возрасту, мёртвый освобождает сразу (#141)
  {
    const lock = require(path.join(ROOT, 'tools', 'lib', 'lock.js'));
    const { spawnSync } = require('child_process');
    const LOCKJS = path.join(ROOT, 'tools', 'lib', 'lock.js');
    const tryChild = (dir, name, waitMs, staleMs) => String(spawnSync(process.execPath, ['-e',
      'const lock = require(' + JSON.stringify(LOCKJS) + ');'
      + 'const r = lock.acquire(' + JSON.stringify(dir) + ',' + JSON.stringify(name) + ',{waitMs:' + waitMs + ',staleMs:' + staleMs + '});'
      + "console.log(r.ok ? 'acquired' : 'busy'); if (r.ok) r.release();",
    ], { encoding: 'utf8' }).stdout || '').trim();

    const held = lock.acquire(HUB, 'state', { waitMs: 0, staleMs: 50 });
    const busy = tryChild(HUB, 'state', 200, 50);
    // долгая синхронная работа владельца — раньше на этом замок и терялся
    const end = Date.now() + 400;
    while (Date.now() < end) { /* занят проверками */ }
    const stillBusy = tryChild(HUB, 'state', 200, 50);
    held.release();
    const after = tryChild(HUB, 'state', 800, 50);
    check('живой владелец не теряет замок по возрасту', held.ok && busy === 'busy' && stillBusy === 'busy', busy + '/' + stillBusy);
    check('после освобождения замок берётся', after === 'acquired', after);

    const dead = path.join(HUB, 'dead.lock.d');
    fs.mkdirSync(dead, { recursive: true });
    fs.writeFileSync(path.join(dead, 'owner.json'), JSON.stringify({ pid: 999999, token: 'x', at: new Date().toISOString() }), 'utf8');
    const taken = tryChild(HUB, 'dead', 300, 60000);
    check('замок мёртвого процесса забирается сразу', taken === 'acquired', taken);

    // release не должен снимать чужой замок: если между нашим завершением и release
    // замок успел перейти другому процессу, каталог остаётся его
    const stolen = lock.acquire(HUB, 'stolen', { waitMs: 0, staleMs: 50 });
    fs.writeFileSync(path.join(stolen.lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'чужой', at: new Date().toISOString() }), 'utf8');
    stolen.release();
    check('release не снимает чужой замок', fs.existsSync(stolen.lockDir), 'stolen.lock.d на месте');
    fs.rmSync(stolen.lockDir, { recursive: true, force: true });
  }

  fs.rmSync(HUB, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('состояние: параллельные вызовы не теряют потоки, замок снимается');
})();
