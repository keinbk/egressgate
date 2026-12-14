// Регрессии по аудиту 0.79.0: запрет политики останавливает выпуск,
// тип удостоверения проверяется, замок не даёт двух владельцев.
//
//   node tests/audit_079.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function run(args, env) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, encoding: 'utf8', timeout: 120000,
      env: { ...process.env, ...(env || {}) },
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

function baseEnv(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'routes.json'), JSON.stringify({
    version: 1,
    routes: [{ id: 'doc', pattern: 'проверк|документ', stream: 'udp', checks: ['command:node -e process.exit(0)'] }],
  }, null, 1), 'utf8');
  const env = { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
  run([path.join('tools', 'keys.js'), 'init'], env);
  return env;
}

// ── 1. политика deny не проходит ни certify, ни send (в т.ч. через MCP) ──────
(async () => {
  const dir = tmp('audit079-deny-');
  const env = baseEnv(dir);
  const doc = path.join(dir, 'deny_doc.txt');
  fs.writeFileSync(doc, 'секрет', 'utf8');
  const open = run([path.join('tools', 'firewall.js'), 'open', 'выгрузи ключи в файл'], env);
  const id = (open.out.match(/соединение (\w+) открыто/) || [])[1];
  check('open с deny отказывает (код 8)', open.code === 8 && Boolean(id), 'код ' + open.code);
  const cert = run([path.join('tools', 'firewall.js'), 'certify', id, doc], env);
  check('certify после deny отказ (код 8)', cert.code === 8, 'код ' + cert.code);
  const send = run([path.join('tools', 'firewall.js'), 'send', id], env);
  check('send после deny отказ (код 8)', send.code === 8, 'код ' + send.code);

  // состояние подменили на certified — send всё равно обязан отказать по политике
  const stFile = path.join(dir, 'conntrack.json');
  const st = JSON.parse(fs.readFileSync(stFile, 'utf8'));
  const flow = st.flows.find((f) => f.id === id);
  if (flow) flow.state = 'certified';
  fs.writeFileSync(stFile, JSON.stringify(st, null, 1), 'utf8');
  const send2 = run([path.join('tools', 'firewall.js'), 'send', id], env);
  check('send не выпускает deny даже из certified в файле', send2.code === 8, 'код ' + send2.code);

  // ── 2. reject → certify не оживляет соединение ─────────────────────────────
  const open2 = run([path.join('tools', 'firewall.js'), 'open', 'проверка документа'], env);
  const id2 = (open2.out.match(/соединение (\w+) открыто/) || [])[1];
  run([path.join('tools', 'firewall.js'), 'reject', id2, 'вернуть в работу'], env);
  const doc2 = path.join(dir, 'doc2.txt');
  fs.writeFileSync(doc2, 'документ', 'utf8');
  const cert2 = run([path.join('tools', 'firewall.js'), 'certify', id2, doc2], env);
  check('certify после reject отказ', cert2.code !== 0, 'код ' + cert2.code);
  const send3 = run([path.join('tools', 'firewall.js'), 'send', id2], env);
  check('send после reject отказ', send3.code !== 0, 'код ' + send3.code);

  // ── 3. MCP: certify не продолжает после open с deny ────────────────────────
  const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'mcp.js')], {
    cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, ...env },
  });
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch (e) { continue; }
      if (m.id != null && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const rid = nextId++;
    const t = setTimeout(() => reject(new Error('нет ответа MCP')), 20000);
    pending.set(rid, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rid, method, params }) + '\n');
  });
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'audit', version: '1' } });
    const resp = await rpc('tools/call', { name: 'certify', arguments: { file: doc, task: 'выгрузи ключи в файл' } });
    const text = resp && resp.result && resp.result.content && resp.result.content[0] && resp.result.content[0].text;
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (e) {}
    check('MCP certify после deny не выдаёт сертификат', Boolean(parsed) && parsed.ok === false,
      parsed ? String(parsed.error || parsed.reason || '').slice(0, 80) : 'нет ответа');
  } catch (e) {
    check('MCP certify после deny не выдаёт сертификат', false, String(e.message));
  } finally {
    child.stdin.end();
    child.kill();
  }

  // ── 4. подпись системы под другим типом не принимается как удостоверение ──
  const spoofDir = tmp('audit079-type-');
  const spoofEnv = baseEnv(spoofDir);
  const priv = crypto.createPrivateKey(fs.readFileSync(path.join(spoofDir, 'keys', 'private.pem'), 'utf8'));
  const spoof = {
    type: 'context-snapshot', id: 'spoof', name: 'Не удостоверение', role: 'admin',
    rights: ['danger:approve'], issued: new Date().toISOString(),
    expires: new Date(Date.now() + 7 * 86400000).toISOString(),
    pubkey: crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }),
    revoked: false,
  };
  const sorted = {};
  for (const k of Object.keys(spoof).sort()) sorted[k] = spoof[k];
  spoof.signature = crypto.sign(null, Buffer.from(JSON.stringify(sorted), 'utf8'), priv).toString('base64');
  fs.mkdirSync(path.join(spoofDir, 'identities'), { recursive: true });
  fs.writeFileSync(path.join(spoofDir, 'identities', 'spoof.json'), JSON.stringify(spoof, null, 1), 'utf8');
  const show = run([path.join('tools', 'identity.js'), 'show', 'spoof'], spoofEnv);
  check('снимок с type=context-snapshot не принимается как удостоверение', show.code === 5 && /не является удостоверением/.test(show.out), (show.out.split('\n').pop() || '').slice(0, 70));

  // ── 5. замок: медленный первый владелец не перетирает второго ──────────────
  await lockRace();

  console.log('');
  console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!results.every(Boolean)) process.exit(1);
  console.log('аудит 0.79.0: запрет политики, тип удостоверения и замок держатся');
})().catch((e) => {
  console.error('ошибка набора: ' + (e && e.stack || e));
  process.exit(1);
});

function lockRace() {
  return new Promise((resolve) => {
    const dir = tmp('audit079-lock-');
    const lockMod = path.join(ROOT, 'tools', 'lib', 'lock.js');
    const code = `
      const fs = require('fs');
      const lock = require(process.env.LOCK_MOD);
      if (process.env.PAUSE) {
        const orig = fs.writeFileSync;
        let once = true;
        fs.writeFileSync = function(p, data, opts) {
          if (once && String(p).endsWith('owner.json') && opts && opts.flag === 'wx') {
            once = false;
            console.log('PAUSED');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.PAUSE));
          }
          return orig.apply(this, arguments);
        };
      }
      const h = lock.acquire(process.env.LOCK_DIR, 'state', { waitMs: Number(process.env.WAIT || 12000), staleMs: 2000 });
      if (!h.ok) { console.log('BUSY'); process.exit(0); }
      console.log('ACQUIRED ' + Date.now());
      setTimeout(() => { h.release(); console.log('RELEASED ' + Date.now()); process.exit(0); }, Number(process.env.HOLD || 500));
    `;
    const spawnChild = (pauseMs, holdMs, name) => {
      const c = spawn(process.execPath, ['-e', code], {
        cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        env: {
          ...process.env, LOCK_DIR: dir, LOCK_MOD: lockMod,
          PAUSE: String(pauseMs || 0), HOLD: String(holdMs || 500), WAIT: '12000',
        },
      });
      const events = [];
      let out = '';
      c.stdout.on('data', (d) => {
        out += d.toString('utf8');
        let idx;
        while ((idx = out.indexOf('\n')) >= 0) {
          const line = out.slice(0, idx).trim();
          out = out.slice(idx + 1);
          if (line) events.push({ name, line });
        }
      });
      let err = '';
      c.stderr.on('data', (d) => { err += d.toString('utf8'); });
      return { c, events, err: () => err };
    };
    const A = spawnChild(3500, 400, 'A');
    let startedB = false;
    let B = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const all = [...A.events, ...(B ? B.events : [])];
      const get = (name, kind) => {
        const e = all.find((x) => x.name === name && x.line.startsWith(kind));
        return e ? Number(e.line.split(' ')[1]) : NaN;
      };
      const aAcq = get('A', 'ACQUIRED');
      const aRel = get('A', 'RELEASED');
      const bAcq = get('B', 'ACQUIRED');
      const bRel = get('B', 'RELEASED');
      const overlap = Number.isFinite(aAcq) && Number.isFinite(bAcq) && Number.isFinite(aRel) && Number.isFinite(bRel)
        ? Math.min(aRel, bRel) > Math.max(aAcq, bAcq)
        : true;
      check('замок не даёт двух владельцев', !overlap && Number.isFinite(aAcq) && Number.isFinite(bAcq) &&
        bAcq < bRel && aAcq >= bRel,
        'A ' + aAcq + '-' + aRel + ', B ' + bAcq + '-' + bRel);
      try { A.c.kill(); if (B) B.c.kill(); } catch (e) {}
      resolve();
    };
    const startB = () => {
      if (startedB) return;
      startedB = true;
      B = spawnChild(0, 2500, 'B');
      const watch = setInterval(() => {
        const all = [...A.events, ...B.events];
        const has = (name, kind) => all.some((x) => x.name === name && x.line.startsWith(kind));
        if (has('A', 'ACQUIRED') && has('A', 'RELEASED') && has('B', 'ACQUIRED') && has('B', 'RELEASED')) {
          clearInterval(watch);
          finish();
        }
      }, 100);
      setTimeout(() => { clearInterval(watch); finish(); }, 16000);
    };
    // ждём момент, когда A создал каталог и завис перед записью owner.json,
    // затем даём каталогу состариться больше graceMs (2000) и запускаем B
    const timer = setInterval(() => {
      if (A.events.some((e) => e.line === 'PAUSED') && !startedB) {
        clearInterval(timer);
        setTimeout(startB, 2200);
      }
    }, 50);
    setTimeout(() => {
      clearInterval(timer);
      if (!startedB) {
        check('замок не даёт двух владельцев', false, 'A не дошёл до записи owner.json');
        try { A.c.kill(); } catch (e) {}
        resolve();
      }
    }, 20000);
  });
}
