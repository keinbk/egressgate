// Планировщик узлов: порядок выбора исполнителя (активные аренды, метрики загрузки/стоимости).
//
//   node tests/scheduler.js

const path = require('path');

const ROOT = path.join(__dirname, '..');
const scheduler = require(path.join(ROOT, 'tools', 'scheduler.js'));
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
const now = 1000000;
const fresh = new Date(now).toISOString();
const active = [{ status: 'claimed', lease_owner: 'busy' }];

{
  const a = { id: 'busy', heartbeat: fresh };
  const b = { id: 'free', heartbeat: fresh };
  const r = scheduler.rank([a, b], active, null, { now });
  check('меньше активных аренд — выше', r[0].worker.id === 'free', r.map((x) => x.worker.id + ':' + x.score).join(', '));
}

{
  const a = { id: 'a', heartbeat: fresh, metrics: { queue: 0, cost_per_hour: 300, avg_ms: 500, error_rate: 0 } };
  const b = { id: 'b', heartbeat: fresh, metrics: { queue: 1, cost_per_hour: 100, avg_ms: 500, error_rate: 0 } };
  const r = scheduler.rank([a, b], [], null, { now });
  check('метрики загрузки/стоимости влияют на порядок', r[0].worker.id === 'a', r.map((x) => x.worker.id + ':' + x.score).join(', '));
  const cheap = { id: 'a', heartbeat: fresh, metrics: { queue: 0, cost_per_hour: 100 } };
  const costly = { id: 'b', heartbeat: fresh, metrics: { queue: 0, cost_per_hour: 500 } };
  const r2 = scheduler.rank([costly, cheap], [], null, { now });
  check('при равной загрузке дешевле — выше', r2[0].worker.id === 'a', r2.map((x) => x.worker.id + ':' + x.score).join(', '));
}

{
  const a = { id: 'b', heartbeat: fresh };
  const b = { id: 'a', heartbeat: fresh };
  const r = scheduler.rank([a, b], [], null, { now });
  check('без метрик порядок детерминированный: id', r.map((x) => x.worker.id).join(',') === 'a,b', r.map((x) => x.worker.id).join(','));
}

{
  const flaky = { id: 'a', heartbeat: fresh, metrics: { queue: 0, error_rate: 0.5 } };
  const solid = { id: 'b', heartbeat: fresh, metrics: { queue: 0, error_rate: 0 } };
  const r = scheduler.rank([flaky, solid], [], null, { now });
  check('надёжность (error_rate) учитывается', r[0].worker.id === 'b', r.map((x) => x.worker.id + ':' + x.score).join(', '));
}

console.log('');
console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('планировщик: загрузка, стоимость, надёжность и детерминированный порядок');
