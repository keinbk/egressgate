// Работник цеха: берёт файловые задания из anycast, забирает файл из шлюза обмена,
// разбирает и возвращает результат. Это то, что крутится на ASUS.
//
//   node tools/worker.js [--id asus-1] [--box asus] [--once] [--interval 5000] [--share-only]
//
// --share-only: не трогать общую очередь anycast, брать задания прямо из ящика
// шлюза (файл в inbox/<box> и есть задание). Так работает ASUS, у которого шара
// смонтирована локально, а очередь живёт на другой машине.
//
// Как цикл:
//   node tools/worker.js --id asus-1 --interval 5000      работать постоянно
//   node tools/worker.js --id asus-1 --once               один проход (песочница, cron)
//
// Что делает один проход:
//   1. берёт задание из очереди anycast в аренду (job take --worker <id>);
//   2. забирает файл из своего ящика шлюза (share take --box <box> --worker <id>);
//   3. сверяет sha256 с тем, что записано в задании (файл не подменили по дороге);
//   4. разбирает по типу задания (act_parse → tools/act_parse.js);
//   5. кладёт результат в ящик заказчика (share done --to est) и закрывает задание;
//   6. если разбор не удался — задание и файл помечаются неудачными, а не висят.
//
// Смысл: агент и цех не разговаривают напрямую, они обмениваются через шлюз.
// Работник идемпотентен: взял в аренду — только он обработает это задание,
// а повторный запуск после падения подхватит просроченную аренду.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(__dirname);
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flag(name) { return process.argv.includes(name); }
function now() { return new Date().toISOString(); }

function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(TOOLS, tool)].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 300000, env: process.env,
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function lastJson(out) {
  const lines = String(out || '').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch (e) { /* ищем дальше */ }
  }
  return null;
}

const ID = String(arg('--id', 'asus-1'));
const BOX = String(arg('--box', 'asus'));
const ONCE = flag('--once');
const INTERVAL = Number(arg('--interval', 5000));
const REPLY_BOX = String(arg('--reply-to', 'est'));
// режим без общей очереди: ящик шлюза сам служит очередью (ASUS смотрит папку)
const SHARE_ONLY = flag('--share-only');

// один проход: возвращает true, если было задание
function pass() {
  const take = run('anycast.js', ['job', 'take', '--worker', ID]);
  if (take.code !== 0) { console.log('очередь недоступна: ' + take.out.slice(0, 120)); return false; }
  if (!/нет заданий/.test(take.out)) {
    const job = lastJson(take.out);
    if (job && job.id) return handleJob(job);
  }
  // очереди нет — в режиме --share-only ящик сам работает очередью:
  // файл в inbox/<box> и есть задание (kind хранится в манифесте шлюза)
  if (!SHARE_ONLY) return false;
  return handleShareOnly();
}

function handleShareOnly() {
  const file = run('share.js', ['take', '--box', BOX, '--worker', ID]);
  const shared = lastJson(file.out);
  if (!shared || !shared.path) return false;
  console.log('взял файл из ящика: ' + shared.name + ' · ' + shared.kind);
  const abs = path.isAbsolute(shared.path) ? shared.path : path.join(ROOT, shared.path);
  const resultPath = path.join(DATA, 'worker', 'share-' + shared.id + '.json');
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  let parsed = null;
  if (shared.kind === 'act') parsed = lastJson(run('act_parse.js', [abs, '--json']).out);
  else parsed = { ok: false, why: 'неизвестный тип файла: ' + shared.kind };
  // имя ответа детерминированное: result-<имя акта>.json / failed-<имя акта>.json.
// Так заказчик ждёт конкретный файл и не гоняется с чтением каталога по SMB.
  const base = String(shared.name || 'act').replace(/[\\/:*?"<>|]+/g, '_');
  if (parsed && parsed.ok) {
    fs.writeFileSync(resultPath, JSON.stringify(parsed, null, 1), 'utf8');
    const done = run('share.js', ['done', shared.id, '--to', REPLY_BOX, '--name', 'result-' + base + '.json', '--result', resultPath]);
    console.log('вернул результат: ' + (done.code === 0 ? 'в ящик ' + REPLY_BOX : 'не удалось: ' + done.out.slice(0, 80)));
  } else {
    const why = (parsed && (parsed.why || (parsed.text ? 'распознан, но позиций нет — таблица не разобрана' : 'разбор не удался'))) || 'разбор не удался';
    // маркер отказа рядом с местом, где ждут результат: причина видна без манифеста
    const failPath = path.join(DATA, 'worker', 'failed-' + String(shared.id) + '.json');
    try {
      fs.mkdirSync(path.dirname(failPath), { recursive: true });
      fs.writeFileSync(failPath, JSON.stringify({ ok: false, act: base, why, at: new Date().toISOString() }, null, 1), 'utf8');
      run('share.js', ['put', '--to', REPLY_BOX, '--kind', 'act_failed', '--name', 'failed-' + base + '.json', '--file', failPath, '--from', ID]);
    } catch (e) { /* маркер не вышел — останется манифест */ }
    run('share.js', ['fail', shared.id, '--why', why]);
    console.log('разбор не удался: ' + String(why).slice(0, 120));
  }
  return true;
}

function handleJob(job) {
  console.log('взял задание: ' + job.id + ' · ' + job.kind);

  const file = run('share.js', ['take', '--box', BOX, '--worker', ID]);
  const shared = lastJson(file.out);
  if (!shared || !shared.path) {
    run('anycast.js', ['job', 'fail', job.id, '--worker', ID, '--why', 'нет файла в ящике ' + BOX]);
    console.log('файла в ящике нет — задание помечено неудачным');
    return true;
  }
  console.log('забрал файл: ' + shared.name);
  // файл по дороге не подменили
  if (job.sha256 && shared.sha256 && job.sha256 !== shared.sha256) {
    run('anycast.js', ['job', 'fail', job.id, '--worker', ID, '--why', 'sha256 не совпал']);
    run('share.js', ['fail', shared.id, '--why', 'sha256 не совпал с заданием']);
    console.log('SHA не совпал: задание и файл помечены неудачными');
    return true;
  }

  const abs = path.isAbsolute(shared.path) ? shared.path : path.join(ROOT, shared.path);
  const resultPath = path.join(DATA, 'worker', job.id + '.json');
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });

  let parsed = null;
  if (job.kind === 'act_parse') {
    const r = run('act_parse.js', [abs, '--json']);
    parsed = lastJson(r.out);
  } else {
    parsed = { ok: false, why: 'неизвестный тип задания: ' + job.kind };
  }

  if (parsed && parsed.ok) {
    fs.writeFileSync(resultPath, JSON.stringify(parsed, null, 1), 'utf8');
    const done = run('share.js', ['done', shared.id, '--to', REPLY_BOX, '--result', resultPath]);
    const closed = run('anycast.js', ['job', 'complete', job.id, '--worker', ID, '--result', resultPath]);
    console.log('вернул результат: ' + (done.code === 0 ? 'в ящик ' + REPLY_BOX : 'не удалось: ' + done.out.slice(0, 80)));
    console.log('задание закрыто: ' + job.id + (closed.code === 0 ? '' : ' · ' + closed.out.slice(0, 80)));
  } else {
    const why = (parsed && (parsed.why || (parsed.text ? 'распознан, но позиций нет — таблица не разобрана' : 'разбор не удался'))) || 'разбор не удался';
    run('anycast.js', ['job', 'fail', job.id, '--worker', ID, '--why', why]);
    run('share.js', ['fail', shared.id, '--why', why]);
    console.log('разбор не удался: ' + String(why).slice(0, 120));
  }
  return true;
}

function main() {
  console.log('работник ' + ID + ' · ящик ' + BOX + ' · ' + (ONCE ? 'один проход' : 'цикл ' + INTERVAL + ' мс'));
  if (ONCE) {
    const worked = pass();
    if (!worked) console.log('заданий нет');
    return 0;
  }
  const timer = setInterval(() => {
    try { pass(); } catch (e) { console.log('ошибка прохода: ' + String(e.message).slice(0, 120)); }
  }, INTERVAL);
  // первый проход сразу, не ждём интервала
  try { pass(); } catch (e) { console.log('ошибка прохода: ' + String(e.message).slice(0, 120)); }
  process.on('SIGINT', () => { clearInterval(timer); console.log('работник остановлен'); process.exit(0); });
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
  return null;
}

if (require.main === module) {
  const code = main();
  if (code !== null) process.exit(code);
}

module.exports = { pass, ID, BOX };
