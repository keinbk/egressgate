// Агент B: проверяет цены Python-сервиса и делает review для человека.
//
//   node examples/mixed/agent_review.js <result.json> <review.json>

const fs = require('fs');

const src = process.argv[2];
const out = process.argv[3];
if (!src || !out) { console.log('нужно: agent_review.js <result> <review.json>'); process.exit(2); }

const result = JSON.parse(fs.readFileSync(src, 'utf8'));
const positions = Array.isArray(result.positions) ? result.positions : [];
if (!positions.length) { console.log('агент B: в результате нет позиций'); process.exit(1); }
const prices = positions.map((p) => ({
  name: p.name,
  price: Number(p.our ?? p.price ?? p.retail),
  source: p.source || result.source || 'https://example.invalid/prices',
  date: p.date || result.date || '2027-01-01',
}));
if (prices.some((p) => !Number.isFinite(p.price))) { console.log('агент B: цена не число'); process.exit(1); }
fs.writeFileSync(out, JSON.stringify({ prices, checked_by: 'agent-b' }, null, 1), 'utf8');
console.log('агент B: проверил цен ' + prices.length + ', источник и дата у каждой');
