// Состояния доставки шины: event+consumer, running lease, повтор после сбоя,
// отказ при повреждённой таблице (аудит 0.79.0, EG-05).
//
//   node tests/bus_deliveries.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BUS = path.join(ROOT, 'tools', 'bus.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bus-deliveries-'));
const mark = path.join(dir, 'ran.txt');
const env = { ...process.env, EGRESSGATE_DATA: dir, MARK: mark };
const results = [];

function run(args, extraEnv) {
  try {
    const out = execFileSync(process.execPath, [BUS].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...env, ...(extraEnv || {}) },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function deliveries() {
  return JSON.parse(fs.readFileSync(path.join(dir, 'bus_deliveries.json'), 'utf8'));
}
const sub = ['subscribe', 'тест', 'c', 'node -e "require(\'fs\').appendFileSync(process.env.MARK, \'x\')"'];

// 1. успешная доставка пишет succeeded и не повторяется
run(sub);
run(['publish', 'тест', '--json', '{"a":1}']);
const d1 = run(['deliver']);
const state1 = deliveries()['e1:c'];
check('успешная доставка записана как succeeded', d1.code === 0 && state1 && state1.state === 'succeeded' && state1.attempts === 1,
  state1 ? state1.state + ' attempts=' + state1.attempts : 'нет');
const count1 = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0;
const d2 = run(['deliver']);
const count2 = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0;
check('повторный deliver не запускает подписчика снова', d2.code === 0 && count1 === 1 && count2 === 1, count1 + ' → ' + count2);

// 2. запись running с истёкшим lease подбирается заново
run(['publish', 'тест', '--json', '{"a":2}']);
{
  const s = deliveries();
  s['e2:c'] = { event_id: 'e2', consumer: 'c', state: 'running', attempts: 1, lease_until: new Date(Date.now() - 1000).toISOString() };
  fs.writeFileSync(path.join(dir, 'bus_deliveries.json'), JSON.stringify(s, null, 1), 'utf8');
}
const d3 = run(['deliver']);
const count3 = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0;
check('зависшая running с истёкшим lease подбирается', d3.code === 0 && count3 === 2 && deliveries()['e2:c'].state === 'succeeded',
  'выполнений ' + count3 + ', состояние ' + deliveries()['e2:c'].state);

// 3. running с живым lease не запускается повторно
run(['publish', 'тест', '--json', '{"a":3}']);
{
  const s = deliveries();
  s['e3:c'] = { event_id: 'e3', consumer: 'c', state: 'running', attempts: 1, lease_until: new Date(Date.now() + 60000).toISOString() };
  fs.writeFileSync(path.join(dir, 'bus_deliveries.json'), JSON.stringify(s, null, 1), 'utf8');
}
const d4 = run(['deliver']);
const count4 = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').length : 0;
check('живой lease не даёт запустить подписчика повторно', d4.code === 0 && count4 === 2 && deliveries()['e3:c'].state === 'running',
  'выполнений ' + count4 + ', состояние ' + deliveries()['e3:c'].state);

// 4. повреждённая таблица состояний — отказ
fs.writeFileSync(path.join(dir, 'bus_deliveries.json'), '{ битое', 'utf8');
const d5 = run(['deliver']);
check('повреждённая таблица доставок не читается как пустая', d5.code !== 0 && /поврежд|не читается/i.test(d5.out), d5.out.split('\n')[0].slice(0, 80));

fs.rmSync(dir, { recursive: true, force: true });
console.log('');
console.log('прошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!results.every(Boolean)) process.exit(1);
console.log('состояния доставки шины: succeeded/running lease, повтор и fail-closed работают');
