// Сообщения сотруднику от владельца/центрального сервера.
//
//   node tools/message.js send <id> "текст сообщения"
//   node tools/message.js list [id]
//
// Сообщение ложится в data/messages.jsonl на центральном сервере.
// Сотрудник получает его через /api/inbox подписанным пакетом и проверяет
// подпись ключом системы. Это канал «центр → исполнитель»; обратный канал —
// tools/control_server.js /api/relay (исполнитель → владелец).
//
// Каталог данных переопределяется EGRESSGATE_DATA.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'messages.jsonl');
const DIR = path.join(DATA, 'identities');
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function fail(text, code = 2) {
  console.log(text);
  process.exit(code);
}

function rows() {
  try {
    return fs.readFileSync(FILE, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean);
  } catch (e) { return []; }
}

function cmdSend() {
  const id = String(process.argv[3] || '');
  const text = process.argv.slice(4).join(' ').trim();
  if (!ID_RE.test(id)) fail('нужно: node tools/message.js send <id> "текст"');
  if (!fs.existsSync(path.join(DIR, id + '.json'))) fail('нет удостоверения: ' + id);
  if (!text) fail('пустой текст сообщения');
  if (text.length > 4000) fail('слишком длинное сообщение (до 4000 символов)');
  fs.mkdirSync(DATA, { recursive: true });
  const rec = { at: new Date().toISOString(), to: id, text, from: 'owner' };
  fs.appendFileSync(FILE, JSON.stringify(rec) + '\n', 'utf8');
  console.log('сообщение отправлено: ' + id + ' · ' + text.length + ' симв.');
}

function cmdList() {
  const id = String(process.argv[3] || '');
  const list = rows().filter((m) => !id || m.to === id);
  if (!list.length) { console.log('сообщений нет'); return; }
  for (const m of list.slice(-100)) {
    console.log((m.at || '').slice(0, 16).replace('T', ' ') + ' · ' + m.to + ' · ' + m.text);
  }
}

const cmd = String(process.argv[2] || '');
if (cmd === 'send') cmdSend();
else if (cmd === 'list') cmdList();
else fail('команды: send <id> "текст" | list [id]');
