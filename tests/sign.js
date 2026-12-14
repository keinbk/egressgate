// Проверка подписи смет и учёта рабочего времени.
//
//   node tests/sign.js
//
// Подпись сметы: подписать может только тот, у кого право sign:estimates;
// после подмены файла подпись перестаёт действовать; шлюз не выпускает смету без подписи.
// Учёт времени: отметки start/stop принимаются только с правом track:time.

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const CERTS = path.join(ROOT, 'certs');
const ROLES = path.join(DATA, 'roles.json');
const SIGS = path.join(DATA, 'signatures');
const PRESENCE = path.join(DATA, 'presence.jsonl');
const CONFIG = path.join(DATA, 'control.json');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

async function waitHealth(url) {
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(url + '/api/health')).ok) return true; } catch (e) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

(async () => {
  // чистое состояние
  fs.mkdirSync(DATA, { recursive: true });
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
  for (const f of fs.readdirSync(CERTS)) { try { fs.unlinkSync(path.join(CERTS, f)); } catch (e) {} }
  for (const f of ['roles.json', 'presence.jsonl', 'control.json', 'mode.json', 'lease.json', 'conntrack.json', 'firewall_log.jsonl']) {
    try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
  }
  try { fs.rmSync(SIGS, { recursive: true, force: true }); } catch (e) {}

  run([path.join('tools', 'keys.js'), 'init']);
  run([path.join('tools', 'roles.js'), 'add', 'smetchik', '--rights', 'estimates:write,sign:estimates,files,track:time']);
  run([path.join('tools', 'roles.js'), 'add', 'inzhener', '--rights', 'acts:read,files']);

  const a = run([path.join('tools', 'identity.js'), 'issue', 'Иванов', '--role', 'smetchik', '--days', '30']);
  const idSigner = (a.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const b = run([path.join('tools', 'identity.js'), 'issue', 'Петров', '--role', 'inzhener', '--days', '30']);
  const idOther = (b.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];

  // владелец: ручные проверки снимаются подписью, иначе сертификат не «пройдено»
  run([path.join('tools', 'roles.js'), 'add', 'owner', '--rights', 'danger:approve,files']);
  const o = run([path.join('tools', 'identity.js'), 'issue', 'Владелец', '--role', 'owner', '--days', '30']);
  const ownerId = (o.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const crypto = require('crypto');
  const ownerKey = fs.readFileSync(path.join(DIR, ownerId + '.key'), 'utf8');
  const signProof = (m) => crypto.sign(null, Buffer.from(m, 'utf8'), crypto.createPrivateKey(ownerKey)).toString('base64');

  function certifyWaived(flowId, target) {
    const asm = run([path.join('tools', 'context.js'), 'assemble', 'смета для клиента']);
    const snapId = (asm.out.match(/ctx-[\w-]+/) || [])[0];
    let c = run([path.join('tools', 'firewall.js'), 'certify', flowId, target].concat(snapId ? ['--context', snapId] : []));
    for (let i = 0; i < 5 && c.code !== 0; i += 1) {
      const pend = [...c.out.matchAll(/•\s+(\S+)\s+—\s+ручная проверка/g)].map((m) => m[1]);
      if (!pend.length) break;
      for (const ch of pend) {
        run([path.join('tools', 'firewall.js'), 'waive', flowId, ch, '--as', ownerId, '--proof', signProof('waive:' + flowId + ':' + ch)]);
      }
      c = run([path.join('tools', 'firewall.js'), 'certify', flowId, target].concat(snapId ? ['--context', snapId] : []));
    }
    return c;
  }

  const file = path.join(DATA, 'sign_estimate.xlsx');
  fs.writeFileSync(file, 'смета, итого 25 309,20', 'utf8');

  // 1. подпись без права
  const deny = run([path.join('tools', 'sign.js'), 'sign', file, '--as', idOther]);
  check('без права sign:estimates подписать нельзя', deny.code === 6, 'код ' + deny.code);

  // 2. подпись с правом
  const sign = run([path.join('tools', 'sign.js'), 'sign', file, '--as', idSigner]);
  check('сметчик подписывает', sign.code === 0 && /подписано/.test(sign.out), (sign.out.split('\n')[2] || '').trim().slice(0, 40));

  const verify = run([path.join('tools', 'sign.js'), 'verify', file]);
  check('подпись проверяется', verify.code === 0 && /действительна/.test(verify.out), (verify.out.split('\n')[0] || '').slice(0, 50));

  // 3. подмена файла ломает подпись
  fs.writeFileSync(file, 'смета, итого 99 999,99', 'utf8');
  const verifyBad = run([path.join('tools', 'sign.js'), 'verify', file]);
  check('после подмены подпись не действует', verifyBad.code === 5, 'код ' + verifyBad.code);

  // 4. шлюз не выпускает смету без подписи
  fs.writeFileSync(file, 'смета, итого 25 309,20', 'utf8');
  // файл гейта: настоящая смета в формате проверки — smeta_check и smeta_act_check
  // теперь бегут автоматически, поэтому заглушка «смета без подписи» не пройдёт проверки
  const noSign = path.join(DATA, 'Смета проверка подписи.json');
  fs.writeFileSync(noSign, JSON.stringify({
    doc: 'estimate',
    positions: [
      { kind: 'materials', name: 'Вентилятор 220 В', unit: 'шт', qty: 2, cost: 2500, cost_sum: 5000, price: 3500, sum: 7000 },
      { kind: 'labor', name: 'Монтаж вентилятора', unit: 'шт', qty: 2, cost: 2500, cost_sum: 5000, price: 3500, sum: 7000 },
    ],
    totals: { materials_raw: 5000, labor: 5000, cost: 10000, contract: 14000, total: 14000 },
  }, null, 1), 'utf8');
  fs.writeFileSync(path.join(DATA, 'akt.txt'), 'Акт: вентилятор 220 В — 2 шт; монтаж вентилятора.', 'utf8');
  const open = run([path.join('tools', 'firewall.js'), 'open', 'смета для клиента']);
  const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1];
  // сертификат выдаём с обходом ручных подтверждений: проверяем именно подпись сметчика,
  // а не наличие сертификата (иначе на чистой машине send отвечает 4 и тест врёт)
  certifyWaived(flow, noSign);
  const sendNoSign = run([path.join('tools', 'firewall.js'), 'send', flow]);
  check('смета без подписи не выпускается (код 10)', sendNoSign.code === 10, 'код ' + sendNoSign.code);

  // 5. с подписью — выпускается
  run([path.join('tools', 'sign.js'), 'sign', noSign, '--as', idSigner]);
  const open2 = run([path.join('tools', 'firewall.js'), 'open', 'смета для клиента с подписью']);
  const flow2 = (open2.out.match(/соединение (\w+) открыто/) || [])[1];
  certifyWaived(flow2, noSign);
  const sendSigned = run([path.join('tools', 'firewall.js'), 'send', flow2]);
  check('подписанная смета выпускается', sendSigned.code === 0, 'код ' + sendSigned.code);
  check('в выводе видно, кто подписал', /подпись сметчика: Иванов/.test(sendSigned.out), 'Иванов');

  // 6. учёт времени: без права — отказ
  const port = 19000 + (process.pid % 500);
  const url = 'http://127.0.0.1:' + port;
  const srv = spawn(process.execPath, [path.join(ROOT, 'tools', 'control_server.js'), '--port', String(port)], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
  const alive = await waitHealth(url);
  try {
    check('сервис для учёта времени поднялся', alive, url);
    if (alive) {
      fs.writeFileSync(CONFIG, JSON.stringify({ url }, null, 1), 'utf8');
      const presenceBody = (id, event) => {
        const at = new Date().toISOString();
        const key = crypto.createPrivateKey(fs.readFileSync(path.join(DIR, id + '.key'), 'utf8'));
        const proof = crypto.sign(null, Buffer.from('presence:' + id + ':' + event + ':' + at, 'utf8'), key).toString('base64');
        return { id, event, at, proof };
      };
      const noRight = await (await fetch(url + '/api/presence', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(presenceBody(idOther, 'start')),
      })).json();
      check('без track:time отметка не ставится', noRight.ok === false, noRight.error);

      // неподписанная отметка не принимается даже с правом track:time
      const unsignedPresence = await (await fetch(url + '/api/presence', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: idSigner, event: 'start' }),
      })).json();
      check('presence без подписи ключом отклоняется', unsignedPresence.ok === false, unsignedPresence.error);

      const withRight = await (await fetch(url + '/api/presence', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(presenceBody(idSigner, 'start')),
      })).json();
      check('с track:time отметка ставится', withRight.ok === true, withRight.event);
      await (await fetch(url + '/api/presence', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(presenceBody(idSigner, 'stop')),
      })).json();
      const rows = fs.existsSync(PRESENCE) ? fs.readFileSync(PRESENCE, 'utf8').split('\n').filter(Boolean) : [];
      check('события пишутся в журнал', rows.length >= 2, rows.length + ' записей');
    }
  } finally {
    try { srv.kill(); } catch (e) {}
  }

  // уборка
  for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
  try { fs.rmSync(SIGS, { recursive: true, force: true }); } catch (e) {}
  for (const f of ['roles.json', 'presence.jsonl', 'control.json', 'mode.json', 'lease.json', 'sign_estimate.xlsx', 'sign_estimate_unsigned.xlsx']) {
    try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
  }

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('подпись смет и учёт времени работают');
})();
