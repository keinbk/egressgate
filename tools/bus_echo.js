// Тестовый получатель шины: принимает событие через BUS_EVENT и пишет в лог.
//
//   node tools/bus_echo.js <имя получателя>
//
// Используется, чтобы проверить доставку, и как образец для настоящих подписчиков.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LOG = path.join(ROOT, 'data', 'bus_log.jsonl');
const consumer = process.argv[2] || 'получатель';
const raw = process.env.BUS_EVENT || '{}';

let ev;
try {
  ev = JSON.parse(raw);
} catch (e) {
  console.log(consumer + ': плохое событие — ' + e.message);
  process.exit(1);
}

const rec = {
  at: new Date().toISOString().slice(0, 19).replace('T', ' '),
  consumer,
  id: ev.id,
  topic: ev.topic,
  payload: ev.payload,
};
fs.mkdirSync(path.dirname(LOG), { recursive: true });
fs.appendFileSync(LOG, JSON.stringify(rec) + '\n', 'utf8');
console.log(consumer + ' принял ' + ev.topic + ' (' + ev.id + ')');
