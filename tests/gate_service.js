// Шлюз-сервис: выпуск вне процесса агента, с подписью и без локального отката.
//
//   node tests/gate_service.js
//
// Проверяем главное свойство принуждения: агент просит и получает отказ/разрешение,
// но сертификат и ключи остаются на стороне сервиса; без связи — выпуска нет.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SVC = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-gate-svc-'));
const AGENT = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-gate-agent-'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function envSvc() { return { ...process.env, EGRESSGATE_DATA: SVC, EGRESSGATE_CERTS: path.join(SVC, 'certs') }; }
function envAgent() { return { ...process.env, EGRESSGATE_DATA: AGENT, EGRESSGATE_GATE_URL: '', EGRESSGATE_IDENTITY: '' }; }

function run(args, env) {
  const { execFileSync } = require('child_process');
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: env || envSvc() });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

async function waitHealth(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(url + '/api/health')).ok) return true; } catch (e) { /* ждём */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

(async () => {
  fs.mkdirSync(path.join(SVC, 'certs'), { recursive: true });
  fs.mkdirSync(path.join(AGENT, 'identities'), { recursive: true });

  // сервис: ключи, роль, удостоверение агента, маршрут с настоящей проверкой
  run([path.join('tools', 'keys.js'), 'init']);
  run([path.join('tools', 'roles.js'), 'add', 'agent', '--rights', 'files']);
  run([path.join('tools', 'roles.js'), 'add', 'reader', '--rights', 'acts:read']);
  const issued = run([path.join('tools', 'identity.js'), 'issue', 'Агент', '--role', 'agent', '--days', '3']);
  const agentId = (issued.out.match(/id:\s+(\w+)/) || [])[1];
  const issuedReader = run([path.join('tools', 'identity.js'), 'issue', 'Только чтение', '--role', 'reader', '--days', '3']);
  const readerId = (issuedReader.out.match(/id:\s+(\w+)/) || [])[1];
  fs.writeFileSync(path.join(SVC, 'routes.json'), JSON.stringify({
    version: 1,
    routes: [{ id: 'gate', pattern: 'выпуск|проверк', stream: 'udp', checks: ['command:node -e process.exit(0)'] }],
  }, null, 1), 'utf8');

  // у агента — свой каталог и только приватный ключ, никаких данных сервиса
  for (const id of [agentId, readerId]) {
    fs.copyFileSync(path.join(SVC, 'identities', id + '.key'), path.join(AGENT, 'identities', id + '.key'));
  }
  fs.writeFileSync(path.join(AGENT, 'gate.json'), JSON.stringify({ url: '', id: agentId }, null, 1), 'utf8');

  // 1. без настройки клиент честно говорит «локально»
  {
    const r = run([path.join('tools', 'gate_client.js'), 'open', 'выпуск результата'], envAgent());
    check('без настроенного шлюза клиент не выпускает', r.code === 2 && /не настроен/.test(r.out), 'код ' + r.code);
  }

  const port = 19000 + (process.pid % 1000);
  const url = 'http://127.0.0.1:' + port;
  const srv = spawn(process.execPath, [path.join(ROOT, 'tools', 'gate_server.js'), '--port', String(port)],
    { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: envSvc() });
  const alive = await waitHealth(url);
  check('шлюз-сервис поднимается', alive, url);
  if (!alive) { srv.kill(); process.exit(1); }

  try {
    fs.writeFileSync(path.join(AGENT, 'gate.json'), JSON.stringify({ url, id: agentId }, null, 1), 'utf8');

    const doc = path.join(AGENT, 'result.json');
    fs.writeFileSync(doc, JSON.stringify({ ok: true }), 'utf8');

    // 2. без личности — отказ
    {
      const r = await fetch(url + '/api/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'open', args: ['выпуск'] }) });
      check('без удостоверения шлюз отказывает', r.status === 403, 'код ' + r.status);
    }

    // 3. чужая подпись — отказ
    {
      const n = await (await fetch(url + '/api/nonce?id=' + agentId)).json();
      const other = crypto.generateKeyPairSync('ed25519');
      const proof = crypto.sign(null, Buffer.from([agentId, n.nonce, 'open', JSON.stringify(['выпуск'])].join('\n'), 'utf8'), other.privateKey).toString('base64');
      const r = await fetch(url + '/api/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: agentId, nonce: n.nonce, tool: 'open', args: ['выпуск'], proof }) });
      const d = await r.json();
      check('чужая подпись отклонена', d.ok === false && /подпись/.test(d.error || ''), d.error || '');
    }

    // 4. инструмент вне списка — отказ
    {
      const n = await (await fetch(url + '/api/nonce?id=' + agentId)).json();
      const key = crypto.createPrivateKey(fs.readFileSync(path.join(AGENT, 'identities', agentId + '.key'), 'utf8'));
      const proof = crypto.sign(null, Buffer.from([agentId, n.nonce, 'exec', '[]'].join('\n'), 'utf8'), key).toString('base64');
      const r = await fetch(url + '/api/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: agentId, nonce: n.nonce, tool: 'exec', args: [], proof }) });
      const d = await r.json();
      check('выполнение команд через шлюз запрещено', d.ok === false && /не разрешён/.test(d.error || ''), d.error || '');
    }

    // 5. полный путь: open → certify → send через сервис
    const open = run([path.join('tools', 'gate_client.js'), 'open', 'выпуск результата'], envAgent());
    const flow = (open.out.match(/соединение (f\d+)/) || [])[1];
    check('open выполняется на стороне сервиса', Boolean(flow), (open.out.split('\n')[0] || '').slice(0, 50));
    const cert = run([path.join('tools', 'gate_client.js'), 'certify', flow, doc], envAgent());
    check('certify выдаёт сертификат сервиса', cert.code === 0 && /пройдено/.test(cert.out), (cert.out.split('\n')[0] || '').slice(0, 40));
    check('сертификат лежит на стороне сервиса', fs.existsSync(path.join(SVC, 'certs', flow + '.json')), 'svc/certs/' + flow + '.json');
    check('у агента сертификата нет', !fs.existsSync(path.join(AGENT, 'certs', flow + '.json')), 'agent/certs пуст');

    const sent = run([path.join('tools', 'gate_client.js'), 'send', flow], envAgent());
    check('выпуск выполняет сервис', sent.code === 0, (sent.out.split('\n')[0] || '').slice(0, 40));

    // 6. право нужно: читателю без files сертификат не выдают
    fs.writeFileSync(path.join(AGENT, 'gate.json'), JSON.stringify({ url, id: readerId }, null, 1), 'utf8');
    const denied = run([path.join('tools', 'gate_client.js'), 'certify', 'f999', doc], envAgent());
    check('без права files сертификат не выдаётся', denied.code === 9, (denied.out.split('\n')[0] || '').slice(0, 60));

    // 7. связь пропала — выпуска нет, локального отката нет
    srv.kill();
    await new Promise((r) => setTimeout(r, 400));
    fs.writeFileSync(path.join(AGENT, 'gate.json'), JSON.stringify({ url, id: agentId }, null, 1), 'utf8');
    const offline = run([path.join('tools', 'gate_client.js'), 'send', flow], envAgent());
    check('без связи выпуск запрещён (код 9)', offline.code === 9, 'код ' + offline.code);
    check('и локального отката нет', /Локального выпуска нет/.test(offline.out), (offline.out.split('\n')[1] || '').slice(0, 60));
  } finally {
    try { srv.kill(); } catch (e) { /* уже */ }
  }

  try { fs.rmSync(SVC, { recursive: true, force: true }); } catch (e) { /* занят */ }
  try { fs.rmSync(AGENT, { recursive: true, force: true }); } catch (e) { /* занят */ }

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('шлюз-сервис: подпись агента, права, сертификат на стороне сервиса, без отката');
})();
