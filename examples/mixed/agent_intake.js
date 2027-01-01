// Агент A: разбирает акт и готовит запрос цен. Отдельный процесс.
//
//   node examples/mixed/agent_intake.js <акт.txt> <request.json>

const fs = require('fs');

const src = process.argv[2];
const out = process.argv[3];
if (!src || !out) { console.log('нужно: agent_intake.js <акт> <request.json>'); process.exit(2); }

const text = fs.readFileSync(src, 'utf8');
const items = [];
for (const line of text.split(/\r?\n/)) {
  const m = line.match(/^\s*\d+\.\s*(.+?)\s*[—-]\s*(\d+)/);
  if (m) items.push({ name: m[1].trim(), qty: Number(m[2]) });
}
if (!items.length) { console.log('агент A: в акте нет позиций'); process.exit(1); }
fs.writeFileSync(out, JSON.stringify({ note: 'запрос цен из акта', items }, null, 1), 'utf8');
console.log('агент A: разобрал позиций ' + items.length);
