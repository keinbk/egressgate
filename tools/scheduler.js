// Планировщик узлов (аудит 0.79.0, EG-16): отдельный слой выбора исполнителя.
//
//   node tools/scheduler.js plan --task-id T1
//   node tools/scheduler.js plan --profile buyer --caps price_lookup
//
// Ядро (dispatch.js) по-прежнему проверяет профиль/маршрут/аренду, а этот модуль
// только упорядочивает уже подходящих работников: активные аренды, свежесть
// heartbeat и, если узел их заявляет, метрики загрузки/стоимости/надёжности
// (worker.metrics: queue, cpu_free, ram_free, gpu_free, cost_per_hour, avg_ms,
// error_rate). Без метрик порядок прежний: меньше активных аренд, затем id.
// Планировщик не претендует на exactly-once и не меняет права/паспорта.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');

function num(v, def) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (def == null ? 0 : def);
}

function rank(candidates, activeTasks, task, opts) {
  const o = opts || {};
  const active = Array.isArray(activeTasks) ? activeTasks : [];
  const now = Number(o.now) || Date.now();
  const rows = (candidates || []).map((w) => {
    const activeCount = active.filter((t) => t && t.status === 'claimed' && t.lease_owner === w.id).length;
    const m = w.metrics && typeof w.metrics === 'object' ? w.metrics : null;
    const hb = new Date(w.heartbeat || 0).getTime();
    const hbAgeMin = Number.isFinite(hb) ? Math.max(0, (now - hb) / 60000) : 9999;
    let score = activeCount * 1000;
    const reasons = { active: activeCount };
    if (m) {
      // метрики узла — только если он их заявляет; меньше — лучше
      const queue = Math.max(0, num(m.queue, activeCount));
      const cost = Math.max(0, num(m.cost_per_hour, 0));
      const avgMs = Math.max(0, num(m.avg_ms, 0));
      const errors = Math.min(1, Math.max(0, num(m.error_rate, 0)));
      const free = Math.max(0, Math.min(100, num(m.ram_free, 50)));
      const cpuFree = Math.max(0, Math.min(100, num(m.cpu_free, 50)));
      score += queue * 20 + cost * 0.05 + avgMs / 100 + errors * 500 + hbAgeMin * 0.1
        + (100 - free) / 20 + (100 - cpuFree) / 20;
      reasons.queue = queue;
      reasons.cost_per_hour = cost;
      reasons.avg_ms = avgMs;
      reasons.error_rate = errors;
      reasons.ram_free = free;
      reasons.cpu_free = cpuFree;
      if (m.gpu_free != null) reasons.gpu_free = num(m.gpu_free, 0);
    }
    reasons.heartbeat_age_min = Math.round(hbAgeMin * 10) / 10;
    return { worker: w, score: Math.round(score * 1000) / 1000, reasons };
  });
  rows.sort((a, b) => a.score - b.score || String(a.worker.id).localeCompare(String(b.worker.id)));
  return rows;
}

function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}

function cliPlan(args) {
  const arg = (name, def) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : def;
  };
  const wd = readJson(path.join(DATA, 'workers.json'), { workers: [] });
  const workers = Array.isArray(wd) ? wd : (Array.isArray(wd.workers) ? wd.workers : []);
  const td = readJson(path.join(DATA, 'tasks.json'), { tasks: [] });
  const tasks = Array.isArray(td) ? td : (Array.isArray(td.tasks) ? td.tasks : []);
  const taskId = String(arg('--task-id', ''));
  const task = taskId ? tasks.find((t) => t.task_id === taskId) : null;
  if (taskId && !task) { console.log('нет задачи ' + taskId); return 1; }
  const profile = String(arg('--profile', task ? task.profile_id : '') || '');
  const caps = String(arg('--caps', task && Array.isArray(task.required_capabilities) ? task.required_capabilities.join(',') : '') || '')
    .split(',').map((x) => x.trim()).filter(Boolean);
  const list = workers.filter((w) => w && (!profile || w.profile_id === profile)
    && caps.every((c) => (w.capabilities || []).includes(c)));
  const ranked = rank(list, tasks, task);
  if (!ranked.length) { console.log('подходящих работников нет'); return 1; }
  for (const r of ranked) {
    const reason = 'active=' + r.reasons.active + ' hb=' + r.reasons.heartbeat_age_min + 'м'
      + (r.reasons.queue != null ? ' queue=' + r.reasons.queue + ' cost=' + r.reasons.cost_per_hour + ' err=' + r.reasons.error_rate : '');
    console.log('  ' + String(r.worker.id).padEnd(14) + 'score ' + String(r.score).padEnd(8) + reason);
  }
  return 0;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const cmd = (args[0] || 'plan').toLowerCase();
  if (cmd === 'plan') process.exit(cliPlan(args.slice(1)));
  console.log('команды: plan --task-id T1 | plan --profile buyer --caps a,b');
  process.exit(2);
}

module.exports = { rank, cliPlan };
