// Проверка автоматического учёта времени при запуске агента.
//
//   node tests/launch.js
//
// Скрипт start_agent.js должен: поставить start, запустить команду, после её завершения
// поставить stop. Время сессии должно быть близко к реальному времени работы команды.

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const PRESENCE = path.join(DATA, 'presence.jsonl');
const CONFIG = path.join(DATA, 'control.json');
const ROLES = path.join(DATA, 'roles.json');
const results = [];

function run(args, timeout = 60000) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout });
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
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
  for (const f of ['roles.json', 'presence.jsonl', 'control.json', 'mode.json', 'lease.json']) {
    try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
  }
  run([path.join('tools', 'keys.js'), 'init']);
  run([path.join('tools', 'roles.js'), 'add', 'rabochiy', '--rights', 'files,track:time,message']);
  const iss = run([path.join('tools', 'identity.js'), 'issue', 'Тест Время', '--role', 'rabochiy', '--days', '5']);
  const id = (iss.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  check('сотрудник с track:time создан', Boolean(id), 'id ' + id);
  check('без сервиса запуск не мешает работе', (() => {
    const r = run([path.join('tools', 'start_agent.js'), '--', process.execPath, '-e', 'setTimeout(()=>{},300)'], 30000);
    return r.code === 0 && /локальном режиме/.test(r.out);
  })(), 'автономный режим');

  const port = 19500 + (process.pid % 400);
  const url = 'http://127.0.0.1:' + port;
  const srv = spawn(process.execPath, [path.join(ROOT, 'tools', 'control_server.js'), '--port', String(port)], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
  const alive = await waitHealth(url);
  try {
    check('сервис поднялся', alive, url);
    if (!alive) return;
    run([path.join('tools', 'control.js'), 'url', url]);

    const out = run([path.join('tools', 'start_agent.js'), '--', process.execPath, '-e', 'setTimeout(()=>{},1500)'], 60000);
    check('запуск ставит start и stop', /отметка start/.test(out.out) && /отметка stop/.test(out.out), 'обе отметки');

    const rows = fs.existsSync(PRESENCE) ? fs.readFileSync(PRESENCE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const mine = rows.filter((r) => r.id === id);
    check('в журнале две отметки', mine.length === 2 && mine[0].event === 'start' && mine[1].event === 'stop', mine.length + ' записей');
    if (mine.length === 2) {
      const sec = (new Date(mine[1].at) - new Date(mine[0].at)) / 1000;
      check('длительность близка к работе команды', sec >= 1.2 && sec <= 6, sec.toFixed(1) + ' с');
    } else {
      check('длительность близка к работе команды', false, 'нет пары');
    }

    // код завершения дочерней команды пробрасывается
    const fail = run([path.join('tools', 'start_agent.js'), '--', process.execPath, '-e', 'process.exit(3)'], 30000);
    check('код завершения агента пробрасывается', fail.code === 3, 'код ' + fail.code);
  } finally {
    try { srv.kill(); } catch (e) {}
  }

  for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
  for (const f of ['roles.json', 'presence.jsonl', 'control.json', 'mode.json', 'lease.json']) {
    try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
  }

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('запуск агента учитывает рабочее время автоматически');
})();
