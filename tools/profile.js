// Базовый профиль горячих путей EgressGate (без LLM и внешних исполнителей).
//
//   node tools/profile.js [--tasks N] [--json]
//
// Сценарии: 1 / 3 / 50 / 1000 задач. Меряем локальный выбор маршрута —
// router.decide, RSS и число проходов. Это baseline, а не замена нагрузочному
// тесту сети: LLM и дочерние процессы сюда не входят.

const { performance } = require('perf_hooks');
const { decide, loadRoutes } = require('./router');

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1] || def) : def;
};
const JSON_OUT = args.includes('--json');
const MAX = Math.max(1, Math.min(5000, arg('--tasks', 50)));
const SAMPLES = [
  'сделай смету по акту',
  'проверь почту',
  'посчитай цену материала',
  'проверь сеть и роутеры',
  'разбери акт и заведи задачу',
  'проверь сертификат nextcloud',
  'подготовь отчёт по объекту',
];
const routes = loadRoutes().length;

function one(n) {
  const t0 = performance.now();
  for (let i = 0; i < n; i++) decide(SAMPLES[i % SAMPLES.length]);
  const ms = performance.now() - t0;
  const mem = process.memoryUsage();
  return {
    tasks: n,
    ms: Number(ms.toFixed(2)),
    ms_per_task: Number((ms / n).toFixed(3)),
    rss_mb: Number((mem.rss / 1048576).toFixed(1)),
    heap_used_mb: Number((mem.heapUsed / 1048576).toFixed(1)),
    routes,
    processes: 1,
  };
}

const scenarios = [1, 3, 50, 1000].filter((n) => n <= MAX);
const out = scenarios.map(one);
if (JSON_OUT) console.log(JSON.stringify({ note: 'router.decide only; no LLM/child processes', scenarios: out }, null, 2));
else {
  console.log('EgressGate profile (router.decide, без LLM и дочерних процессов)');
  for (const r of out) console.log('  ' + String(r.tasks).padStart(4) + ' задач · ' + String(r.ms).padStart(8) + ' ms · ' +
    String(r.ms_per_task).padStart(6) + ' ms/задача · RSS ' + r.rss_mb + ' МБ');
  console.log('  маршрутов: ' + routes);
}
