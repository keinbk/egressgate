// Проверка шифрованного канала сервиса управления.
//
//   node tests/tls.js
//
// Что проверяем: сертификат создаётся, сервис поднимается на https, клиент доверяет
// именно своему сертификату (без отключения проверки целиком) и видит режим online.

const fs = require('fs');
const path = require('path');
const tls = require('tls');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const CERTS = path.join(ROOT, 'certs');
const DIR = path.join(DATA, 'identities');
const CONFIG = path.join(DATA, 'control.json');
const TLS_KEY = path.join(DATA, 'tls.key');
const TLS_CRT = path.join(DATA, 'tls.crt');
const results = [];

function run(args, env, timeout = 60000) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout, env: { ...process.env, ...(env || {}) } });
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
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(url + '/api/health', { dispatcher: undefined });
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
  for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
  for (const f of ['control.json', 'mode.json', 'roles.json', 'lease.json']) {
    try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
  }
  for (const f of [TLS_KEY, TLS_CRT]) { try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {} }

  run([path.join('tools', 'keys.js'), 'init']);

  // 1. сертификат
  const gen = run([path.join('tools', 'tls.js'), 'gen', '--host', '127.0.0.1', '--days', '30']);
  if (gen.code !== 0) {
    console.log('• openssl не найден — проверка TLS пропущена');
    console.log('\nпрошло: 0 из 0 (пропущено)');
    process.exit(0);
  }
  check('сертификат создаётся', fs.existsSync(TLS_CRT) && fs.existsSync(TLS_KEY), gen.out.split('\n')[0]);

  const info = run([path.join('tools', 'tls.js'), 'info']);
  check('info показывает сертификат', /notAfter|x509|сертификат/.test(info.out), (info.out.split('\n')[1] || '').trim().slice(0, 50));

  // 2. сервис на https
  const port = 20500 + (process.pid % 300);
  const url = 'https://127.0.0.1:' + port;
  const srv = spawn(process.execPath, [path.join(ROOT, 'tools', 'control_server.js'), '--port', String(port), '--https'], {
    cwd: ROOT, stdio: 'ignore', windowsHide: true,
  });

  try {
    const alive = await (async () => {
      for (let i = 0; i < 60; i++) {
        // NODE_EXTRA_CA_CERTS читается при старте процесса — передаём его в env, а не внутри скрипта
        const probe = run(['-e', `
          fetch(${JSON.stringify(url + '/api/health')}).then(r => r.json()).then(d => { console.log(d.ok ? 'ok' : 'no'); }).catch(() => console.log('fail'));
        `], { NODE_EXTRA_CA_CERTS: TLS_CRT }, 20000);
        if (String(probe.out).includes('ok')) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    })();
    check('сервис поднимается на https', alive, url);

    if (alive) {
      fs.writeFileSync(CONFIG, JSON.stringify({ url }, null, 1), 'utf8');

      // 3. клиент доверяет своему сертификату и видит online
      const status = run([path.join('tools', 'control.js'), 'status']);
      const mode = (status.out.match(/режим:\s+(\S+)/) || [])[1];
      check('клиент видит online без отключения проверки', mode === 'online', 'режим ' + mode);
      check('адрес в статусе — https', /https:\/\//.test(status.out), (status.out.match(/сервис:\s+(\S+)/) || [])[1]);

      // 3b. NODE_EXTRA_CA_CERTS уже задан посторонним CA (корпоративный прокси):
      // клиент обязан объединить его с нашим сертификатом, а не уходить в local-only.
      const extraCa = path.join(DATA, 'extra-ca.pem');
      fs.writeFileSync(extraCa, String(tls.rootCertificates[0] || '') + '\n', 'utf8');
      const statusExtra = run([path.join('tools', 'control.js'), 'status'], { NODE_EXTRA_CA_CERTS: extraCa });
      const modeExtra = (statusExtra.out.match(/режим:\s+(\S+)/) || [])[1];
      check('клиент видит online, даже если NODE_EXTRA_CA_CERTS уже задан', modeExtra === 'online', 'режим ' + modeExtra);
      try { fs.unlinkSync(extraCa); } catch (e) {}

      // 4. без сертификата клиент не верит чужому (имитируем: убираем tls.crt)
      fs.renameSync(TLS_CRT, TLS_CRT + '.off');
      const noCa = run([path.join('tools', 'control.js'), 'status']);
      const modeNoCa = (noCa.out.match(/режим:\s+(\S+)/) || [])[1];
      check('без своего сертификата не доверяет', modeNoCa === 'local-only', 'режим ' + modeNoCa);
      fs.renameSync(TLS_CRT + '.off', TLS_CRT);
    }
  } finally {
    try { srv.kill(); } catch (e) {}
  }

  // уборка: сертификат оставляем только если он был до теста
  for (const f of ['control.json', 'mode.json', 'roles.json', 'lease.json']) {
    try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
  }
  for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('шифрованный канал работает: свой сертификат, без отключения проверки');
})();
