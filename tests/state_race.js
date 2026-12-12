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

  fs.rmSync(HUB, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('состояние: параллельные вызовы не теряют потоки, замок снимается');
})();
