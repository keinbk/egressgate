// Цепочка хешей и подписанная голова журнала удостоверений (аудит 0.79.0, EG-08).
//
//   node tests/index_chain.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'identity.js');
const results = [];

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function run(args, env) {
  try {
    const out = execFileSync(process.execPath, [TOOL].concat(args), {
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
function envFor(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: path.join(dir, 'certs') };
}
function lines(dir) {
  return fs.readFileSync(path.join(dir, 'identities', 'index.jsonl'), 'utf8').split('\n').filter(Boolean);
}

{
  const dir = tmp('identity-index-');
  const env = envFor(dir);
  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'keys.js'), 'init'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });
  run(['issue', 'A', '--id', 'ida', '--rights', 'files', '--days', '3'], env);
  run(['issue', 'B', '--id', 'idb', '--rights', 'files', '--days', '3'], env);
  const rows = lines(dir).map((l) => JSON.parse(l));
  check('журнал удостоверений пишет цепочку и подписи',
    rows.length === 2 && rows[0].n === 1 && rows[1].n === 2 && rows[1].prev === rows[0].hash &&
    rows.every((r) => r.hash && r.signature) && fs.existsSync(path.join(dir, 'identities', 'index.head.json')),
    rows.map((r) => r.n + ':' + (r.hash || '').slice(0, 8)).join(', '));
  const v = run(['index', 'verify'], env);
  check('index verify проходит на целой цепочке', v.code === 0, v.out);
}

{
  const dir = tmp('identity-index-tamper-');
  const env = envFor(dir);
  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'keys.js'), 'init'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });
  run(['issue', 'A', '--id', 'ida', '--rights', 'files', '--days', '3'], env);
  run(['issue', 'B', '--id', 'idb', '--rights', 'files', '--days', '3'], env);
  const file = path.join(dir, 'identities', 'index.jsonl');
  const raw = lines(dir);
  const r0 = JSON.parse(raw[0]);
  r0.rights = ['files', 'danger:approve'];
  raw[0] = JSON.stringify(r0);
  fs.writeFileSync(file, raw.join('\n') + '\n', 'utf8');
  const v = run(['index', 'verify'], env);
  const list = run(['list'], env);
  check('правка строки журнала ломает цепочку', v.code !== 0 && /подмена|подпись|цепочка/.test(v.out), v.out.split('\n')[0].slice(0, 80));
  check('list не показывает подменённый журнал как целый', list.code !== 0 && /повреждён/i.test(list.out), list.out.split('\n')[0].slice(0, 80));
}

{
  const dir = tmp('identity-index-tail-');
  const env = envFor(dir);
  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'keys.js'), 'init'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });
  run(['issue', 'A', '--id', 'ida', '--rights', 'files', '--days', '3'], env);
  run(['issue', 'B', '--id', 'idb', '--rights', 'files', '--days', '3'], env);
  const file = path.join(dir, 'identities', 'index.jsonl');
  const raw = lines(dir);
  fs.writeFileSync(file, raw[0] + '\n', 'utf8'); // удалили хвост
  const v = run(['index', 'verify'], env);
  check('удаление хвоста журнала ловится подписанной головой', v.code !== 0 && /голова|хвост/.test(v.out), v.out.split('\n')[0].slice(0, 80));
}

{
  const dir = tmp('identity-index-rotate-');
  const env = envFor(dir);
  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'keys.js'), 'init'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });
  run(['issue', 'A', '--id', 'ida', '--rights', 'files', '--days', '3'], env);
  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'keys.js'), 'rotate'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });
  run(['issue', 'B', '--id', 'idb', '--rights', 'files', '--days', '3'], env);
  const v = run(['index', 'verify'], env);
  check('после ротации ключа цепочка журнала остаётся проверяемой', v.code === 0, v.out);
}

fs.rmSync(tmp('identity-index-'), { recursive: true, force: true });
console.log('');
console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('журнал удостоверений: хеш-цепочка, подписанная голова, ротация проверены');
