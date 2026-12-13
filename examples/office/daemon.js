// Демон узла: крутится в цикле, берёт файл из своего ящика, обрабатывает, спит.
//
//   node examples/office/daemon.js --role estimator --hub /var/lib/egress-office
//
// Аренда: берём задачу, выданную диспетчером этому узлу, обрабатываем файл, закрываем.
// Между узлами только ящики и задачи — как в жизни, никакого общего состояния.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HUB = (() => {
  const i = process.argv.indexOf('--hub');
  return i >= 0 ? process.argv[i + 1] : (process.env.EGRESSGATE_DATA || '/var/lib/egress-office');
})();
const ROLE = (() => {
  const i = process.argv.indexOf('--role');
  return i >= 0 ? process.argv[i + 1] : '';
})();
if (!ROLE) { console.log('нужно: --role <роль>'); process.exit(2); }

const INTERVAL = Number((() => {
  const i = process.argv.indexOf('--interval');
  return i >= 0 ? process.argv[i + 1] : 1500;
})()) || 1500;

// ящики берём из окружения службы: у офиса на ASUS своя шара /srv/egress/office,
// и цех ходит в неё же. Свой каталог — только если ничего не задано.
const env = { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: path.join(HUB, 'certs'), SHARE_DIR: process.env.SHARE_DIR || path.join(HUB, 'share'), OFFICE_AUTO: '1' };
const BOX = { bitrix: 'bitrix', manager: 'manager', estimator: 'est', buyer: 'buyer', 'sup-a': 'sup-a', 'sup-b': 'sup-b', print: 'print', director: 'director', scan: 'scan', mail: 'mail' }[ROLE] || ROLE;

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function tool(name, args) {
  try {
    return String(execFileSync(process.execPath, [path.join(ROOT, 'tools', name)].concat(args.map(String)), { cwd: ROOT, encoding: 'utf8', timeout: 180000, env }) || '').trim();
  } catch (e) { return ''; }
}
function log(text) { console.log(new Date().toISOString() + ' [' + ROLE + '] ' + text); }

function myTask() {
  try {
    const tasks = JSON.parse(fs.readFileSync(path.join(HUB, 'tasks.json'), 'utf8')).tasks || [];
    return tasks.find((t) => t.status === 'claimed' && t.lease_owner === ROLE) || null;
  } catch (e) { return null; }
}
function stepFor(name) {
  const n = String(name);
  if (ROLE === 'manager') return /package/.test(n) ? 'review' : '';
  if (ROLE === 'estimator') return /estimate_order/.test(n) ? 'parse' : (/prices/.test(n) ? 'compose' : (/remarks/.test(n) ? 'fix' : ''));
  if (ROLE === 'buyer') return /price_request/.test(n) ? 'request' : (/supplier_result/.test(n) ? 'aggregate' : '');
  return '';
}

log('старт, ящик ' + BOX + ', хаб ' + HUB);
let lastBeat = 0;
function beat() {
  // без пульса диспетчер через время считает узел мёртвым и не выдаёт задачи
  if (Date.now() - lastBeat < 30000) return;
  lastBeat = Date.now();
  tool('dispatch.js', ['worker', 'heartbeat', '--id', ROLE]);
}
for (;;) {
  let taken = null;
  try {
    const out = tool('share.js', ['take', '--box', BOX, '--worker', ROLE]);
    const line = out.split('\n').filter(Boolean).pop() || '';
    if (line && !/нет файлов/.test(line)) taken = JSON.parse(line);
  } catch (e) { taken = null; }
  if (!taken) { beat(); sleep(INTERVAL); continue; }
  beat();

  const task = myTask();
  const step = stepFor(taken.name);
  const args = [path.join(__dirname, 'node_runner.js'), '--hub', HUB, '--role', ROLE, '--step', step,
    '--file', path.resolve(ROOT, taken.path), '--taken', taken.id, '--root', ROOT];
  if (task) args.push('--task', task.task_id, '--gen', String(task.lease_gen || 0));
  log('взял ' + taken.name + (step ? ' (шаг ' + step + ')' : ''));
  try {
    const out = String(execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 300000, env }) || '').trim();
    out.split('\n').filter(Boolean).forEach((l) => log(l.trim()));
  } catch (e) {
    const text = (String(e.stdout || '') + String(e.stderr || '')).trim();
    log('ошибка: ' + (text.split('\n').slice(-2).join(' | ') || e.message));
    // файл не теряем: возвращаем в ящик тем же именем, чтобы не зациклиться молча
    const back = path.join(HUB, 'files', 'failed_' + Date.now() + '_' + taken.name);
    try { fs.copyFileSync(path.resolve(ROOT, taken.path), back); } catch (err) { /* нет файла */ }
  }
  sleep(INTERVAL);
}
