// P0: целостность адресов, ARP и /32 в контексте.
//
//   node tests/p0.js
//
// Всё во временном EGRESSGATE_DATA; рабочие data/ не трогаются.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-'));
const ENV = { ...process.env, EGRESSGATE_DATA: TMP };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args, env = ENV) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', args[0])].concat(args.slice(1)), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env,
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}
function write(name, value) {
  const f = path.join(TMP, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value, null, 1), 'utf8');
}

(async () => {
  // EG-17: tombstone, номер не переиспользуется
  const a1 = run(['addresses.js', 'assign', '--group', 'rules', '--id', 'R-001', '--mask', '16']);
  const rem = run(['addresses.js', 'remove', 'R-001']);
  const a2 = run(['addresses.js', 'assign', '--group', 'rules', '--id', 'R-002', '--mask', '16']);
  check('EG-17: после remove новый адрес получает следующий номер',
    a1.code === 0 && rem.code === 0 && a2.code === 0 && /10\.1\.1\.2\/16/.test(a2.out),
    a2.out.trim());
  const db = JSON.parse(fs.readFileSync(path.join(TMP, 'addresses.json'), 'utf8'));
  check('EG-17: удалённая запись остаётся tombstone',
    db['R-001'] && db['R-001'].retired === true && /10\.1\.1\.1/.test(db['R-001'].address),
    db['R-001'] ? 'retired=' + db['R-001'].retired : 'нет записи');

  // EG-18: повреждённый addresses.json — отказ, файл не перезаписывается
  write('addresses.json', '{broken');
  const bad = run(['addresses.js', 'assign', '--group', 'rules', '--id', 'R-003', '--mask', '16']);
  check('EG-18: повреждённый реестр останавливает выдачу', bad.code !== 0 && /повреждён/.test(bad.out), bad.out.trim().slice(0, 80));
  check('EG-18: повреждённый файл не перезаписан', fs.readFileSync(path.join(TMP, 'addresses.json'), 'utf8') === '{broken');

  // EG-20: параллельная выдача не выдаёт одинаковые адреса
  try { fs.unlinkSync(path.join(TMP, 'addresses.json')); } catch (e) {}
  const spawnOne = (id) => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'tools', 'addresses.js'), 'assign', '--group', 'rules', '--id', id, '--mask', '16'], {
      cwd: ROOT, env: ENV, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ id, code, out }));
  });
  const many = await Promise.all(['R-101', 'R-102', 'R-103', 'R-104', 'R-105', 'R-106'].map(spawnOne));
  const pdb = JSON.parse(fs.readFileSync(path.join(TMP, 'addresses.json'), 'utf8'));
  const addrs = Object.values(pdb).map((r) => r.address);
  check('EG-20: параллельная выдача выдала 6 уникальных адресов', many.every((r) => r.code === 0) && new Set(addrs).size === 6,
    'адресов ' + addrs.length + ', уникальных ' + new Set(addrs).size);

  // EG-19: повреждённый ARP-журнал — sync не должен его перезаписать
  write('arp_registry.jsonl', '{"mac":"02:01:01:00:01","type":"rule","id":"R-001"}\n{broken\n');
  const before = fs.readFileSync(path.join(TMP, 'arp_registry.jsonl'), 'utf8');
  const arpBad = run(['arp.js', 'sync']);
  const after = fs.readFileSync(path.join(TMP, 'arp_registry.jsonl'), 'utf8');
  check('EG-19: повреждённый ARP-журнал не синхронизируется', arpBad.code !== 0 && /повреждён/.test(arpBad.out), arpBad.out.trim().slice(0, 80));
  check('EG-19: повреждённый ARP-журнал не перезаписан', before === after);

  // /32 всегда в контексте, даже с темой другого маршрута
  write('rules.json', [
    { id: 'R-001', text: 'Сметное правило', mask: 16, tag: 'estimates' },
    { id: 'R-002', text: 'НИКОГДА не отправлять пароли', mask: 32, tag: 'network' },
    { id: 'R-003', text: 'Ещё одно бессрочное правило', mask: 32, tag: 'other' },
  ]);
  write('rule_leases.json', {
    'R-001': { permanent: false, priority: 2, issued: new Date().toISOString(), expires: new Date(Date.now() + 86400000).toISOString() },
    'R-002': { permanent: true, priority: 2, issued: new Date().toISOString() },
    'R-003': { permanent: true, priority: 2, issued: new Date().toISOString() },
  });
  write('routes.json', [{ id: 'est', pattern: 'смет', stream: 'tcp', skill: 'estimate-flow', tag: 'estimates', checks: [] }]);
  const ctx = run(['context.js', 'assemble', 'сделай смету по акту']);
  check('P0: /32 из другой темы попал в контекст', ctx.code === 0 && /R-002/.test(ctx.out), ctx.out.split('\n').slice(-4).join(' | ').slice(0, 120));
  check('P0: второе /32 тоже попало', ctx.code === 0 && /R-003/.test(ctx.out), 'R-003');

  fs.rmSync(TMP, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('P0: адреса не переиспользуются, реестры fail-closed, /32 всегда в контексте');
})();
