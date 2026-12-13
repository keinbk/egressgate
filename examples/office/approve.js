// Человек в цепочке: подтверждение выпуска пакета.
//
//   node examples/office/approve.js --hub /var/lib/egress-office --id 216-Н [--by "ФИО"]
//
// Пока файла подтверждения нет, менеджер возвращает пакет сметчику и на печать не пускает.
// Подтверждение — единственное действие человека в цепочке, поэтому оно отдельной командой:
// кто подтвердил и когда, видно в файле, а пакет возвращается менеджеру на проверку.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
function arg(name, def) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : def; }
const HUB = arg('--hub', process.env.EGRESSGATE_DATA || '/var/lib/egress-office');
const ID = arg('--id', '');
const BY = arg('--by', 'владелец');

const env = { ...process.env, EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: path.join(HUB, 'certs'), SHARE_DIR: process.env.SHARE_DIR || path.join(HUB, 'share') };
function tool(name, args) {
  try {
    return String(execFileSync(process.execPath, [path.join(ROOT, 'tools', name)].concat(args.map(String)), { cwd: ROOT, encoding: 'utf8', timeout: 120000, env }) || '').trim();
  } catch (e) { return (String(e.stdout || '') + String(e.stderr || '')).trim(); }
}

fs.mkdirSync(HUB, { recursive: true });
const body = { by: BY, at: new Date().toISOString(), request: ID || '', note: 'подтверждён выпуск пакета' };
// подтверждение на конкретный запрос; общий файл пишем только без --id
const file = ID ? path.join(HUB, 'human_ok_' + ID + '.json') : path.join(HUB, 'human_ok.json');
fs.writeFileSync(file, JSON.stringify(body, null, 1), 'utf8');
console.log('подтверждение записано: ' + file);

if (!ID) {
  console.log('без --id пакет менеджеру не возвращаю; укажи номер запроса, чтобы продолжить цепочку');
  process.exit(0);
}
// пакет после замечаний лежит в файлах; кладём его менеджеру и ставим задачу проверки
const candidate = [path.join(HUB, 'files', 'package2_' + ID + '.json'), path.join(HUB, 'files', 'package_' + ID + '.json')]
  .find((p) => fs.existsSync(p));
if (!candidate) { console.log('ОТКАЗ: пакета по ' + ID + ' нет в ' + path.join(HUB, 'files')); process.exit(2); }
tool('share.js', ['put', '--to', 'manager', '--kind', 'package', '--file', candidate, '--from', 'owner', '--name', 'package.json']);
const taskId = 'approve-' + ID + '-' + Date.now().toString(36);
tool('task_lease.js', ['add', '--task-id', taskId, '--profile', 'estimator', '--capabilities', 'manage', '--text', 'проверить смету и отправить на печать', '--idem', taskId]);
console.log(tool('dispatch.js', ['dispatch', taskId, '--lease-ms', '900000']).split('\n')[0] || 'задача проверки выдана');
console.log('дальше: печать → подпись → скан → письмо; смотреть journalctl -u "office-*" -f');
