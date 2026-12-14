// Регрессия по полному аудиту 0.79.0 (P1): целостность состояния задач и шины,
// общий замок, атомарное потребление подтверждений, порты без shell, подписи
// presence/relay, защита путей обмена, валидация id удостоверений.
//
//   node tests/audit_p1.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function run(args, env, timeout) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: timeout || 120000,
      env: { ...process.env, ...(env || {}) },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function runAsync(args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...(env || {}) }, windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out: out.trim() }));
  });
}
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function tool(name) { return path.join(ROOT, 'tools', name); }
function envFor(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
}
function routes(env, extra) {
  const list = [{ id: 'doc', pattern: 'проверк|документ|акт', stream: 'udp', checks: ['command:node -e process.exit(0)'] }].concat(extra || []);
  fs.writeFileSync(path.join(env.EGRESSGATE_DATA, 'routes.json'), JSON.stringify({ version: 1, routes: list }, null, 1), 'utf8');
}

(async () => {
  // ── 1. EG-02: повреждённые tasks.json и workers.json — отказ, файл не затёрт
  {
    const dir = tmp('audit-p1-state-');
    const env = envFor(dir);
    run([tool('task_lease.js'), 'add', '--task-id', 'T1', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
    const bad = '{ это не json';
    fs.writeFileSync(path.join(dir, 'tasks.json'), bad, 'utf8');
    const add = run([tool('task_lease.js'), 'add', '--task-id', 'T2', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
    const claim = run([tool('task_lease.js'), 'claim', 'T1', '--owner', 'w1'], env);
    const show = run([tool('task_lease.js'), 'show'], env);
    check('повреждённый tasks.json не принимает новые задачи', add.code !== 0 && /повреждено|не читается/i.test(add.out), add.out.split('\n')[0].slice(0, 80));
    check('повреждённый tasks.json не выдаёт аренду', claim.code !== 0, claim.out.split('\n')[0].slice(0, 60));
    check('show на повреждённом tasks.json — отказ', show.code !== 0, 'код ' + show.code);
    check('повреждённый tasks.json не затёрт', fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8') === bad, 'файл на месте');

    run([tool('dispatch.js'), 'worker', 'add', '--id', 'w1', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
    // возвращаем корректный tasks.json: проверяем именно повреждённый реестр работников
    fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify({ tasks: [{
      task_id: 'T1', status: 'pending', profile_id: 'buyer', required_capabilities: ['price_lookup'],
      lease_owner: null, lease_expires_at: null, lease_gen: 0, attempts: 0,
    }] }, null, 1), 'utf8');
    const badW = '{ тоже не json';
    fs.writeFileSync(path.join(dir, 'workers.json'), badW, 'utf8');
    const d = run([tool('dispatch.js'), 'dispatch', 'T1'], env);
    const wa = run([tool('dispatch.js'), 'worker', 'add', '--id', 'w2', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
    check('повреждённый workers.json закрывает dispatch', d.code !== 0 && /реестр работников/i.test(d.out), d.out.split('\n')[0].slice(0, 80));
    check('повреждённый workers.json не затёрт', fs.readFileSync(path.join(dir, 'workers.json'), 'utf8') === badW && wa.code !== 0, 'файл на месте');
  }

  // ── 2. EG-01: два диспетчера одновременно раздают одну задачу — один победитель
  {
    const dir = tmp('audit-p1-dispatch-');
    const env = envFor(dir);
    run([tool('task_lease.js'), 'add', '--task-id', 'T1', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
    run([tool('dispatch.js'), 'worker', 'add', '--id', 'buyer-a', '--profile', 'buyer', '--capabilities', 'price_lookup'], env);
    const rs = await Promise.all(Array.from({ length: 6 }, () => runAsync([tool('dispatch.js'), 'dispatch', 'T1'], env)));
    const winners = rs.filter((r) => r.code === 0);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks[0];
    check('параллельные диспетчеры дают одного победителя', winners.length === 1 && st.status === 'claimed' && st.lease_gen === 1,
      'побед: ' + winners.length + ', gen ' + st.lease_gen);
  }

  // ── 3. EG-03: два процесса не потребляют одно подтверждение
  {
    const dir = tmp('audit-p1-approve-');
    const env = envFor(dir);
    run([tool('keys.js'), 'init'], env);
    run([tool('roles.js'), 'add', 'approver', '--rights', 'danger:approve,files'], env);
    const iss = run([tool('identity.js'), 'issue', 'Владелец', '--role', 'approver', '--days', '3'], env);
    const ownerId = (iss.out.match(/id:\s+(\w+)/) || [])[1];
    const key = crypto.createPrivateKey(fs.readFileSync(path.join(dir, 'identities', ownerId + '.key'), 'utf8'));
    const cmd = 'rm -rf ' + path.join(dir, '_race_approval');
    const ts = Date.now();
    const proof = crypto.sign(null, Buffer.from('approve:' + cmd + ':' + ts, 'utf8'), key).toString('base64');
    const ap = run([tool('firewall.js'), 'approve', cmd, '--as', ownerId, '--ts', String(ts), '--proof', proof, '--comment', 'гонка'], env);
    const rs = await Promise.all(Array.from({ length: 6 }, () => runAsync([tool('firewall.js'), 'acl', cmd], env)));
    const okCount = rs.filter((r) => r.code === 0).length;
    check('одно подтверждение одновременно получает только один процесс', ap.code === 0 && okCount === 1,
      'approve ' + ap.code + ', разрешений ' + okCount + ' из ' + rs.length);
  }

  // ── 4. EG-09: ports.run без shell и с проверкой опасной политики
  {
    const dir = tmp('audit-p1-ports-');
    const env = envFor(dir);
    fs.writeFileSync(path.join(dir, 'routes.json'), JSON.stringify({
      version: 1, routes: [{ id: 'acts', pattern: 'акт', stream: 'udp', checks: [] }],
    }, null, 1), 'utf8');
    const probe = path.join(dir, 'probe.js');
    const mark = path.join(dir, 'probe-ran.json');
    fs.writeFileSync(probe, "require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\n", 'utf8');
    // метасимволы команды не должны исполняться шеллом: они станут аргументами node
    const evil = path.join(dir, 'evil-marker.txt');
    const runCmd = 'node ' + probe + ' ' + mark + ' && node -e "require(\'fs\').writeFileSync(\'' + evil.replace(/\\/g, '\\\\') + '\',1)"';
    run([tool('ports.js'), 'add', 'test:shell', '--handler', 'probe', '--route', 'acts', '--run', runCmd], env);
    const r = run([tool('ports.js'), 'dispatch', 'test:shell', '--text', 'акт дефектации'], env, 120000);
    check('ports.run запускает без shell (метасимволы — аргументы)', r.code === 0 && fs.existsSync(mark) && !fs.existsSync(evil), 'код ' + r.code);

    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'не удалять', 'utf8');
    run([tool('ports.js'), 'add', 'test:danger', '--handler', 'danger', '--route', 'acts', '--run', 'rm -rf ' + victim], env);
    const d = run([tool('ports.js'), 'dispatch', 'test:danger', '--text', 'акт дефектации'], env);
    check('опасный ports.run без подтверждения отклоняется (код 7)', d.code === 7 && fs.existsSync(victim), 'код ' + d.code);
  }

  // ── 5. EG-10: presence/relay требуют подписи ключом участника
  {
    const dir = tmp('audit-p1-presence-');
    const env = envFor(dir);
    run([tool('keys.js'), 'init'], env);
    run([tool('roles.js'), 'add', 'worker', '--rights', 'track:time,message'], env);
    const iss = run([tool('identity.js'), 'issue', 'Сотрудник', '--role', 'worker', '--days', '3'], env);
    const id = (iss.out.match(/id:\s+(\w+)/) || [])[1];
    const port = 21000 + (process.pid % 500);
    const url = 'http://127.0.0.1:' + port;
    const srv = spawn(process.execPath, [tool('control_server.js'), '--port', String(port)], {
      cwd: ROOT, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, ...env },
    });
    const alive = await (async () => {
      for (let i = 0; i < 50; i++) {
        try { if ((await fetch(url + '/api/health')).ok) return true; } catch (e) {}
        await new Promise((r) => setTimeout(r, 120));
      }
      return false;
    })();
    try {
      const unsigned = await (await fetch(url + '/api/presence', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, event: 'start' }),
      })).json();
      check('presence без подписи отклоняется', unsigned.ok === false, unsigned.error || '');
      const unsignedRelay = await (await fetch(url + '/api/relay', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, text: 'привет' }),
      })).json();
      check('relay без подписи отклоняется', unsignedRelay.ok === false, unsignedRelay.error || '');
      const key = crypto.createPrivateKey(fs.readFileSync(path.join(dir, 'identities', id + '.key'), 'utf8'));
      const at = new Date().toISOString();
      const proof = crypto.sign(null, Buffer.from('relay:' + id + ':привет:' + at, 'utf8'), key).toString('base64');
      const signedRelay = await (await fetch(url + '/api/relay', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, text: 'привет', at, proof }),
      })).json();
      check('relay с подписью принимается', signedRelay.ok === true, signedRelay.error || 'ok');
    } finally {
      try { srv.kill(); } catch (e) {}
    }
  }

  // ── 6. EG-11: обмен файлами не выпускает путь из шары
  {
    const dir = tmp('audit-p1-share-');
    const env = envFor(dir);
    run([tool('share.js'), 'init'], env);
    const f = path.join(dir, 'акт.pdf');
    fs.writeFileSync(f, 'акт', 'utf8');
    const badPut = run([tool('share.js'), 'put', '--to', '../escape', '--file', f, '--from', 'owner'], env);
    const badTakeBox = run([tool('share.js'), 'take', '--box', '../est', '--worker', 'w'], env);
    const badTakeWorker = run([tool('share.js'), 'take', '--box', 'est', '--worker', '../w'], env);
    check('put в ../ящик отклоняется', badPut.code === 2, 'код ' + badPut.code);
    check('take с ../ящиком отклоняется', badTakeBox.code === 2, 'код ' + badTakeBox.code);
    check('take с ../работником отклоняется', badTakeWorker.code === 2, 'код ' + badTakeWorker.code);
    check('вне шары ничего не создано', !fs.existsSync(path.join(path.dirname(path.join(dir, 'share')), 'escape')), 'чисто');
  }

  // ── 7. EG-12: id удостоверения — не путь
  {
    const dir = tmp('audit-p1-id-');
    const env = envFor(dir);
    run([tool('keys.js'), 'init'], env);
    const bad = run([tool('identity.js'), 'show', '../keys/private'], env);
    check('id с ../ не читается как удостоверение', bad.code !== 0 && !/проверка: действует/.test(bad.out), 'код ' + bad.code);
  }

  // ── 8. EG-15: dead-letter сообщает об ошибке записи, а не глотает её
  {
    const dir = tmp('audit-p1-dead-');
    const env = envFor(dir);
    fs.writeFileSync(path.join(dir, 'dead_letter'), 'это файл, а не каталог', 'utf8');
    const code = `process.env.EGRESSGATE_DATA=${JSON.stringify(dir)};` +
      `const a=require(${JSON.stringify(tool('anycast.js'))});` +
      `const r=a.deadLetter({id:'x',task:'t'},'why');` +
      `console.log(JSON.stringify(r)); process.exit(r && r.ok===false && r.error ? 0 : 1);`;
    const r = run(['-e', code], env);
    check('ошибка записи dead-letter возвращается вызывающему', r.code === 0, r.out.slice(0, 100));
  }

  // ── 9. EG-06: повреждённое состояние шины — отказ, а не пустая таблица
  {
    const dir = tmp('audit-p1-bus-');
    const env = envFor(dir);
    run([tool('bus.js'), 'subscribe', 'тест', 'c', 'node -e 0'], env);
    fs.writeFileSync(path.join(dir, 'bus_delivered.json'), '{ битое', 'utf8');
    const r = run([tool('bus.js'), 'pending'], env);
    check('повреждённая таблица доставок не читается как пустая', r.code !== 0 && /поврежд|не читается/i.test(r.out), r.out.split('\n')[0].slice(0, 80));
    fs.writeFileSync(path.join(dir, 'bus_subs.json'), '{ битые подписки', 'utf8');
    const t = run([tool('bus.js'), 'topics'], env);
    check('повреждённые подписки не читаются как пустые', t.code !== 0 && /поврежд|не читается/i.test(t.out), t.out.split('\n')[0].slice(0, 80));
  }

  console.log('');
  console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!results.every(Boolean)) process.exit(1);
  console.log('аудит P1: состояние, замки, подписи и пути держатся');
})().catch((e) => {
  console.error('ошибка набора: ' + (e && e.stack || e));
  process.exit(1);
});
