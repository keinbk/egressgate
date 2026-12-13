// Засеять офис запросом из Битрикса: акт, запрос, задача менеджеру.
//
//   node examples/office/seed.js --hub /var/lib/egress-office [--id 214-Н]
//
// Дальше всё идёт само: демоны берут файлы из ящиков. Это точка входа тестовой сети —
// её дёргают руками или из вебхука Битрикса, когда он появится.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
function arg(name, def) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : def; }
const HUB = arg('--hub', process.env.EGRESSGATE_DATA || '/var/lib/egress-office');
const ID = arg('--id', '214-Н');
const CLIENT = arg('--client', 'УК «Пример»');
const ACT_PATH = arg('--act', '');

const env = { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: path.join(HUB, 'certs'), SHARE_DIR: process.env.SHARE_DIR || path.join(HUB, 'share') };
function tool(name, args) {
  return String(execFileSync(process.execPath, [path.join(ROOT, 'tools', name)].concat(args.map(String)), { cwd: ROOT, encoding: 'utf8', timeout: 120000, env }) || '').trim();
}
function write(name, data) {
  const p = path.join(HUB, 'files', name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // Buffer (настоящий акт) пишем как есть; объекты — JSON
  const body = Buffer.isBuffer(data) ? data : (typeof data === 'string' ? data : JSON.stringify(data, null, 1));
  fs.writeFileSync(p, body);
  return p;
}

const ACT = [
  'Акт дефектации № ' + ID + ' от 05.12.2026',
  'Объект: объект А',
  '',
  '1. Кабель КСПВ 2х0,5 — 200 м',
  '2. Гофра ПВХ 16 — 100 м',
  '3. Датчик протечки воды — 4 шт',
  '4. Шкаф уличный — 1 шт',
].join('\n');

// настоящий акт важнее заглушки: текст пишем только когда своего акта нет
let actFile = null;
if (!ACT_PATH) actFile = write('act_' + ID + '.json', { text: ACT });
if (ACT_PATH) {
  // настоящий акт: сметчик отдаст его в цех на разбор (PDF/DOCX), в запрос кладём ссылку
  const abs = path.isAbsolute(ACT_PATH) ? ACT_PATH : path.resolve(process.cwd(), ACT_PATH);
  if (!fs.existsSync(abs)) { console.log('ОТКАЗ: акта нет: ' + abs); process.exit(2); }
  actFile = write('act_' + ID + path.extname(abs), fs.readFileSync(abs));
}
const request = write('bitrix_request.json', { request_id: ID, client: CLIENT, act: actFile, note: 'нужно КП и смета' });
tool('share.js', ['put', '--to', 'bitrix', '--kind', 'bitrix_task', '--file', request, '--from', 'bitrix', '--name', 'bitrix_request.json']);

const taskId = 'seed-' + ID;
tool('task_lease.js', ['add', '--task-id', taskId, '--profile', 'parser', '--capabilities', 'task_intake', '--text', 'сканировать запрос из Битрикса', '--idem', taskId]);
const disp = tool('dispatch.js', ['dispatch', taskId, '--lease-ms', '900000']);
console.log('запрос ' + ID + ' положен в ящик bitrix, задача ' + taskId + ' выдана: ' + disp.split('\n')[0]);
console.log('дальше демоны работают сами; смотреть: journalctl -u "office-*" -f');
