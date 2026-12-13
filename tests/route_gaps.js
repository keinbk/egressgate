// Пробелы маршрутов: запись, дедупликация, закрытие, отчёт и красный порог недели.
//
//   node tests/route_gaps.js
//
// Главная проверка — последняя: журнал проекта не должен держать открытый пробел
// старше 7 дней. Если такой есть, тест падает (код 1), и это не случайность, а правило:
// тема без маршрута неделю — значит, её либо не заметили, либо решили не замечать.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join('tools', 'route_gaps.js');
const results = [];

function run(args, env) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, ...(env || {}) } });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eg-gaps-'));
}

function journal(dir) {
  return path.join(dir, 'route_gaps.jsonl');
}

function lines(dir) {
  try {
    return fs.readFileSync(journal(dir), 'utf8').split('\n').filter((l) => l.trim());
  } catch (e) {
    return [];
  }
}

function listJson(dir) {
  const r = run([TOOL, 'list', '--json'], { EGRESSGATE_DATA: dir });
  try { return JSON.parse(r.out); } catch (e) { return null; }
}

function reportJson(dir, days) {
  const args = [TOOL, 'report'];
  if (days) args.push('--days', String(days));
  args.push('--json');
  const r = run(args, { EGRESSGATE_DATA: dir });
  let data = null;
  try { data = JSON.parse(r.out); } catch (e) {}
  return { code: r.code, data, out: r.out };
}

// 1. пробел записывается: строка в журнале, все поля на месте
{
  const dir = tmp();
  const add = run([TOOL, 'add', 'Разбери заявку про вентиляцию склада', '--by', 'tester'], { EGRESSGATE_DATA: dir });
  const rows = listJson(dir) || [];
  const g = rows[0] || {};
  check('add пишет пробел и выходит 0', add.code === 0, 'код ' + add.code + ', ' + add.out.slice(0, 60));
  check('в журнале одна запись', lines(dir).length === 1 && rows.length === 1, lines(dir).length + ' стр, ' + rows.length + ' пробелов');
  check('поля на месте: id, at, text, by, status, route, closed_at',
    /^g-\d{8}-\d+$/.test(String(g.id)) && !Number.isNaN(Date.parse(g.at)) && g.text === 'Разбери заявку про вентиляцию склада' &&
      g.by === 'tester' && g.status === 'open' && g.route === '' && g.closed_at === null,
    [g.id, g.status, g.by, g.route].join(' · '));
  check('пробел сразу открытый и учтён один раз', g.seen === 1, 'seen ' + g.seen);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 2. текст обрезается до 300 символов: журнал — не свалка переписки
{
  const dir = tmp();
  run([TOOL, 'add', 'очень длинная задача '.repeat(30), '--by', 'tester'], { EGRESSGATE_DATA: dir });
  const g = (listJson(dir) || [])[0] || {};
  check('текст обрезан до 300 символов', g.text.length === 300, 'длина ' + g.text.length);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 3. дубль не создаёт второй пробел: строк в файле больше (append-only), пробел один
{
  const dir = tmp();
  run([TOOL, 'add', 'наладь отопление в цехе', '--by', 'первый'], { EGRESSGATE_DATA: dir });
  const before = (listJson(dir) || [])[0] || {};
  const dup = run([TOOL, 'add', '  НАЛАДЬ   отопление в цехе ', '--by', 'второй'], { EGRESSGATE_DATA: dir });
  const rows = listJson(dir) || [];
  const after = rows[0] || {};
  check('дубль не создаёт второй записи', rows.length === 1, 'пробелов ' + rows.length);
  check('seen растёт у того же пробела', after.id === before.id && after.seen === 2, before.seen + ' → ' + after.seen);
  check('last_at обновлён, автор остался первым', Date.parse(after.last_at) >= Date.parse(before.last_at) && after.by === 'первый', after.by + ' · ' + after.last_at);
  check('журнал append-only: старая строка цела, история не переписана',
    lines(dir).length === 2 && JSON.parse(lines(dir)[0]).seen === 1, lines(dir).length + ' стр');
  check('дубль не печатается как новый пробел', dup.code === 0 && /seen 2/.test(dup.out), dup.out.slice(0, 70));
  fs.rmSync(dir, { recursive: true, force: true });
}

// 4. нормализация одна: регистр, лишние пробелы, ё и е — одна и та же тема
{
  const dir = tmp();
  run([TOOL, 'add', 'Настрой учёт тепла по объекту', '--by', 'tester'], { EGRESSGATE_DATA: dir });
  run([TOOL, 'add', 'настрой учет тепла по объекту', '--by', 'tester'], { EGRESSGATE_DATA: dir });
  const rows = listJson(dir) || [];
  check('ё и е — одна тема', rows.length === 1 && rows[0].seen === 2, rows.length + ' пробел(ов), seen ' + (rows[0] || {}).seen);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 5. close закрывает пробел и пишет маршрут; report видит закрытый
{
  const dir = tmp();
  run([TOOL, 'add', 'проверь шум в системе вентиляции', '--by', 'tester'], { EGRESSGATE_DATA: dir });
  const id = ((listJson(dir) || [])[0] || {}).id || '';
  const closed = run([TOOL, 'close', id, '--route', 'вентиляция'], { EGRESSGATE_DATA: dir });
  const g = (listJson(dir) || [])[0] || {};
  check('close закрывает и пишет маршрут', closed.code === 0 && g.status === 'closed' && g.route === 'вентиляция', g.status + ' → ' + g.route);
  check('closed_at поставлен', Boolean(g.closed_at) && !Number.isNaN(Date.parse(g.closed_at)), String(g.closed_at));
  const rep = reportJson(dir, 7);
  check('report считает закрытые', rep.code === 0 && rep.data && rep.data.closed === 1 && rep.data.open === 0, JSON.stringify(rep.data && { open: rep.data.open, closed: rep.data.closed }));
  const again = run([TOOL, 'close', id], { EGRESSGATE_DATA: dir });
  check('повторное закрытие не ошибка', again.code === 0 && /уже закрыт/.test(again.out), again.out.slice(0, 60));
  const bad = run([TOOL, 'close', 'g-19700101-9'], { EGRESSGATE_DATA: dir });
  check('закрыть несуществующий пробел — код 2', bad.code === 2, 'код ' + bad.code);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 6. report показывает открытые
{
  const dir = tmp();
  run([TOOL, 'add', 'первая тема вне маршрутов', '--by', 'tester'], { EGRESSGATE_DATA: dir });
  run([TOOL, 'add', 'вторая тема вне маршрутов', '--by', 'tester'], { EGRESSGATE_DATA: dir });
  const r = run([TOOL, 'report', '--days', '7'], { EGRESSGATE_DATA: dir });
  const rep = reportJson(dir, 7);
  check('report выходит 0, пока пробелы свежие', r.code === 0, 'код ' + r.code);
  check('report показывает открытые', rep.data.open === 2 && rep.data.total === 2, 'открыто ' + (rep.data && rep.data.open));
  check('report перечисляет темы', /первая тема вне маршрутов/.test(run([TOOL, 'list'], { EGRESSGATE_DATA: dir }).out), 'список');
  fs.rmSync(dir, { recursive: true, force: true });
}

// 7. маршрутизация пишет пробел сама: route.js и router.js, отказ остаётся отказом
{
  const dir = tmp();
  const viaRoute = run([path.join('tools', 'route.js'), 'составь регламент мойки фильтров'], { EGRESSGATE_DATA: dir });
  const rows = listJson(dir) || [];
  check('route.js: отказ маршрута остаётся отказом', viaRoute.code === 0 && /маршрут не найден/.test(viaRoute.out), 'код ' + viaRoute.code);
  check('route.js: пробел записан сам', rows.length === 1 && rows[0].by === 'route.js', rows.length + ' записей, by ' + (rows[0] || {}).by);

  const greeting = run([path.join('tools', 'route.js'), 'привет'], { EGRESSGATE_DATA: dir });
  check('ICMP-реплика — не задача, пробел не пишется', greeting.code === 0 && (listJson(dir) || []).length === 1, 'записей ' + (listJson(dir) || []).length);
  fs.rmSync(dir, { recursive: true, force: true });
}

{
  const dir = tmp();
  const viaRouter = run([path.join('tools', 'router.js'), 'разбери договор аренды помещения'], { EGRESSGATE_DATA: dir });
  const rows = listJson(dir) || [];
  check('router.js: пробел записан сам', viaRouter.code === 0 && /не найден/.test(viaRouter.out) && rows.length === 1 && rows[0].by === 'router.js', rows.length + ' записей, by ' + (rows[0] || {}).by);

  const dir2 = tmp();
  const asJson = run([path.join('tools', 'router.js'), '--json', 'разбери договор аренды помещения'], { EGRESSGATE_DATA: dir2 });
  let parsed = null;
  try { parsed = JSON.parse(asJson.out); } catch (e) {}
  check('router.js --json остаётся разбираемым JSON', asJson.code === 0 && parsed && parsed.matched === false, 'код ' + asJson.code);
  check('router.js --json тоже пишет пробел', (listJson(dir2) || []).length === 1, 'записей ' + (listJson(dir2) || []).length);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
}

// 8. недоступный журнал не ломает маршрутизацию: запись гасится, решение остаётся
{
  const dir = tmp();
  const blocked = path.join(dir, 'занято');
  fs.writeFileSync(blocked, 'это файл, а не каталог', 'utf8');
  const r = run([path.join('tools', 'route.js'), 'посчитай что-нибудь интересное'], { EGRESSGATE_DATA: blocked });
  check('сбой журнала не роняет route.js', r.code === 0 && /маршрут не найден/.test(r.out), 'код ' + r.code);
  const probe = run(['-e', `process.env.EGRESSGATE_DATA=${JSON.stringify(blocked)}; const g=require('./tools/route_gaps.js'); const d=require('./tools/router.js').decide('посчитай что-нибудь интересное'); console.log(JSON.stringify({rec:g.record('x','t'), matched:d.matched, skill:d.skill}));`]);
  let res = null;
  try { res = JSON.parse(probe.out.split('\n').pop()); } catch (e) {}
  check('record возвращает null, решение на месте', res && res.rec === null && res.matched === false && res.skill === '', probe.out.slice(-60));
  fs.rmSync(dir, { recursive: true, force: true });
}

// 9. красное правило: открытый пробел старше 7 дней валит прогон
{
  const dir = tmp();
  const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(journal(dir), JSON.stringify({
    id: 'g-old-1', at: old, text: 'Тема, которая висит без маршрута', by: 'manual',
    status: 'open', route: '', closed_at: null, seen: 1, last_at: old,
  }) + '\n', 'utf8');

  const r = run([TOOL, 'report', '--days', '7'], { EGRESSGATE_DATA: dir });
  const rep = reportJson(dir, 7);
  check('пробел 10-дневной давности — красный (код 1)', r.code === 1, 'код ' + r.code);
  check('отчёт называет просроченный пробел', /g-old-1/.test(r.out) && /10 дн/.test(r.out) && /красный/.test(r.out), (r.out.split('\n').find((l) => l.includes('✗')) || '').trim());
  check('просроченный попадает в stale', rep.data && rep.data.stale.length === 1 && rep.data.stale[0].id === 'g-old-1', 'stale ' + (rep.data && rep.data.stale.length));

  const fresh = tmp();
  run([TOOL, 'add', 'свежая тема без маршрута', '--by', 'tester'], { EGRESSGATE_DATA: fresh });
  const okFresh = run([TOOL, 'report', '--days', '7'], { EGRESSGATE_DATA: fresh });
  check('свежий пробел красным не считается', okFresh.code === 0, 'код ' + okFresh.code);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(fresh, { recursive: true, force: true });
}

// 10. журнал проекта: открытых пробелов старше недели быть не должно.
// Именно эта проверка делает правило настоящим: закрыл маршрутом или признал тему
// вне проекта — иначе прогон красный.
{
  const r = run([TOOL, 'report', '--days', '7']);
  check('в журнале проекта нет открытых пробелов старше 7 дней', r.code === 0, r.code === 0 ? 'чисто' : r.out.split('\n').slice(0, 4).join(' | '));
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('пробелы маршрутов на учёте: запись, дедупликация, закрытие, недельный порог');
