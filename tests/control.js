// Проверка сервиса управления: аренда по подписи, правила, локальный режим.
//
//   node tests/control.js
//
// Главное, что проверяем: без связи с сервисом выпуск наружу запрещён (код 9),
// а со связью — работает. Это осознанный выбор в пользу безопасности.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Свой каталог данных: тест не должен чистить настоящие удостоверения и настройки.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-control-'));
const CERTS = path.join(DATA, 'certs');
const DIR = path.join(DATA, 'identities');
const CONFIG = path.join(DATA, 'control.json');
const ROLES = path.join(DATA, 'roles.json');
const MODE = path.join(DATA, 'mode.json');
fs.mkdirSync(DIR, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });
process.env.EGRESSGATE_DATA = DATA;
process.env.EGRESSGATE_CERTS = CERTS;
// signing читает каталог данных при импорте: подключаем после подмены
const signing = require(path.join(ROOT, 'tools', 'lib', 'signing'));
const results = [];

function run(args, env) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS, ...(env || {}) },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

async function waitHealth(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url + '/api/health');
      if (r.ok) return true;
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  fs.mkdirSync(DIR, { recursive: true });
  fs.mkdirSync(CERTS, { recursive: true });

  // маршрут с настоящей проверкой: сертификат без проверок не выдаётся
  fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify({
    version: 1,
    routes: [{ id: 'ctrl', pattern: 'проверк', stream: 'udp', checks: ['command:node -e process.exit(0)'] }],
  }, null, 1), 'utf8');

  run([path.join('tools', 'keys.js'), 'init']);
  run([path.join('tools', 'roles.js'), 'add', 'engineer', '--rights', 'acts:read,files,message']);
  run([path.join('tools', 'roles.js'), 'add', 'estimator', '--rights', 'sign:estimates,files']);

  // 1. автономный режим: сервис не настроен — шлюз работает как раньше
  {
    const m = run([path.join('tools', 'control.js'), 'mode']);
    check('без сервиса режим автономный', /standalone/.test(m.out), m.out.trim());
  }

  // 2. сервис поднимается
  const port = 18000 + (process.pid % 1000);
  const url = 'http://127.0.0.1:' + port;
  const srv = spawn(process.execPath, [path.join(ROOT, 'tools', 'control_server.js'), '--port', String(port)], {
    cwd: ROOT, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS },
  });
  const alive = await waitHealth(url);
  check('сервис управления поднимается', alive, url);
  if (!alive) { srv.kill(); process.exit(1); }

  try {
    // 3. аренда по подписи
    const issue = run([path.join('tools', 'identity.js'), 'issue', 'Инженер', '--role', 'engineer', '--days', '3']);
    const id = (issue.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
    fs.writeFileSync(CONFIG, JSON.stringify({ url }, null, 1), 'utf8');

    const lease = run([path.join('tools', 'control.js'), 'lease', id]);
    check('аренда выдаётся по подписи', lease.code === 0 && /аренда выдана/.test(lease.out), lease.out.split('\n')[0].slice(0, 60));

    const leaseFile = JSON.parse(fs.readFileSync(path.join(DATA, 'lease.json'), 'utf8'));
    check('в аренде права из роли', (leaseFile.rights || []).includes('acts:read'), (leaseFile.rights || []).join(','));

    const leaseOk = (() => {
      const copy = { ...leaseFile };
      const sig = copy.signature;
      delete copy.signature;
      return signing.verify(copy, sig);
    })();
    check('аренда подписана сервисом', leaseOk === true, leaseOk ? 'подпись сходится' : 'нет подписи');

    // 4. чужая подпись не даёт аренду
    const other = crypto.generateKeyPairSync('ed25519');
    const chResp = await (await fetch(url + '/api/nonce?id=' + id)).json();
    const badProof = crypto.sign(null, Buffer.from(chResp.nonce, 'utf8'), other.privateKey).toString('base64');
    const bad = await (await fetch(url + '/api/lease', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, proof: badProof }),
    })).json();
    check('чужая подпись не получает аренду', bad.ok === false, bad.error);

    // 4б. подпись на файл: hash — это sha256, а не путь (аудит: «../../pwn»)
    {
      const est = run([path.join('tools', 'identity.js'), 'issue', 'Сметчик', '--role', 'estimator', '--days', '3']);
      const estId = (est.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
      const key = crypto.createPrivateKey(fs.readFileSync(path.join(DIR, estId + '.key'), 'utf8'));
      const signPayload = (payload) => crypto.sign(null, Buffer.from(JSON.stringify(payload), 'utf8'), key).toString('base64');
      const post = (payload) => fetch(url + '/api/signature', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payload, signature: signPayload(payload) }),
      });

      const evilPayload = { hash: '../../pwn', at: new Date().toISOString(), by: estId };
      const evil = await post(evilPayload);
      const evilBody = await evil.json();
      const escaped = fs.existsSync(path.join(DATA, '..', 'pwn.json')) || fs.existsSync(path.join(DATA, 'pwn.json'));
      check('hash не уводит запись из signatures', evil.status === 400 && evilBody.ok === false && !escaped, 'код ' + evil.status + ', ' + (evilBody.error || ''));

      const goodHash = 'a'.repeat(64);
      const good = await post({ hash: goodHash, at: new Date().toISOString(), by: estId });
      check('правильный sha256 принимается', good.status === 200 && fs.existsSync(path.join(DATA, 'signatures', goodHash + '.json')), 'код ' + good.status);
    }

    // 5. правила со сроком и подписью
    const rules = run([path.join('tools', 'control.js'), 'rules']);
    check('правила забираются и проверяются', rules.code === 0 && /подпись проверена/.test(rules.out), rules.out.split('\n')[0].slice(0, 40));

    // 5б. пакет роли без подписи запроса не отдаётся (#144) — коэффициенты и поставщики
    {
      let noProof = { status: 0, body: {} };
      try {
        const r = await fetch(url + '/api/rules?id=' + encodeURIComponent(id));
        noProof = { status: r.status, body: await r.json() };
      } catch (e) { /* сервис мог не ответить */ }
      check('пакет роли без подписи запроса закрыт', noProof.status === 401 && /подпись/.test(JSON.stringify(noProof.body)), 'статус ' + noProof.status);

      let badId = 0;
      try { const r = await fetch(url + '/api/nonce?id=..%2F..%2Fkeys%2Fprivate'); badId = r.status; } catch (e) { badId = 0; }
      check('id с путём не читается', badId === 404, 'статус ' + badId);
    }

    // 6. со связью выпуск разрешён
    const doc = path.join(DATA, 'ctrl_doc.txt');
    fs.writeFileSync(doc, 'документ для проверки режима', 'utf8');
    const open = run([path.join('tools', 'firewall.js'), 'open', 'проверка режима']);
    const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1];
    run([path.join('tools', 'firewall.js'), 'certify', flow, doc]);
    const status = run([path.join('tools', 'control.js'), 'status']);
    const sendOnline = run([path.join('tools', 'firewall.js'), 'send', flow]);
    check('со связью выпуск проходит', sendOnline.code === 0, 'режим ' + (status.out.match(/режим:\s+(\S+)/) || [])[1] + ', код ' + sendOnline.code);

    // 7. сервис пропал — выпуск запрещён
    srv.kill();
    await new Promise((r) => setTimeout(r, 500));
    run([path.join('tools', 'control.js'), 'mode']);   // отметит local-only
    const open2 = run([path.join('tools', 'firewall.js'), 'open', 'проверка после обрыва']);
    const flow2 = (open2.out.match(/соединение (\w+) открыто/) || [])[1];
    run([path.join('tools', 'firewall.js'), 'certify', flow2, doc]);
    const sendOffline = run([path.join('tools', 'firewall.js'), 'send', flow2]);
    check('без связи выпуск запрещён (код 9)', sendOffline.code === 9, 'код ' + sendOffline.code);
    check('отказ объясняет локальный режим', /локальный режим/.test(sendOffline.out), (sendOffline.out.split('\n')[0] || '').slice(0, 60));

    // 8. работа со своими файлами при этом не ломается
    const show = run([path.join('tools', 'identity.js'), 'show', id]);
    check('при обрыве удостоверение и файлы доступны', show.code === 0 && /действует/.test(show.out), 'show работает');

    // 9. подделка mode.json не открывает выпуск (#142): режим подтверждает подпись сервиса,
    // а не слово в файле. Пишем «online» с выдуманной подписью — шлюз остаётся локальным.
    {
      fs.writeFileSync(MODE, JSON.stringify({
        mode: 'online', url, at: new Date().toISOString(),
        health: { ok: true, at: new Date().toISOString(), signature: 'ZmFrZQ==' },
      }, null, 1), 'utf8');
      const open3 = run([path.join('tools', 'firewall.js'), 'open', 'подделка режима связи']);
      const flow3 = (open3.out.match(/соединение (\w+) открыто/) || [])[1];
      run([path.join('tools', 'firewall.js'), 'certify', flow3, doc]);
      const sendForged = run([path.join('tools', 'firewall.js'), 'send', flow3]);
      check('подделка mode.json не открывает выпуск (код 9)', sendForged.code === 9, 'код ' + sendForged.code);
      check('отказ называет причину: подпись ответа', /подпис|сервис/i.test(sendForged.out), (sendForged.out.split('\n')[0] || '').slice(0, 70));
    }
  } finally {
    try { srv.kill(); } catch (e) {}
  }

  // уборка: каталог теста свой, настоящие data/ и certs/ не тронуты
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {}

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('сервис управления работает: аренда, правила и безопасный локальный режим');
})();
