// Проверка портов, меток и raw-фильтра.
//
//   node tests/ports.js
//
// Порты проверяются на временном каталоге данных: настоящий data/ports.json
// и журнал портов тесты не трогают.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];

function run(args, env) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, ...(env || {}) } });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

function check(name, ok, detail) {
  results.push(ok);
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eg-ports-'));
}

// метки
const l1 = JSON.parse(run([path.join('tools', 'labels.js'), 'срочно смета по акту, гарантия']).out || '{}');
check('метки: деньги + срочно + акт', ['деньги', 'срочно', 'акт'].every((x) => (l1.labels || []).includes(x)), (l1.labels || []).join(','));
check('метки: приоритет 1 при срочно', l1.priority === 1, 'приоритет ' + l1.priority);

const l2 = JSON.parse(run([path.join('tools', 'labels.js'), 'расскажи как работает насос']).out || '{}');
check('метки: без денег на простом тексте', !(l2.labels || []).includes('деньги'), (l2.labels || []).join(',') || '—');

// raw-фильтр
const p1 = JSON.parse(run([path.join('tools', 'prefilter.js'), 'check', '--text', 'акт дефектации', '--ext', '.docx', '--size', '5000']).out || '{}');
check('raw: нормальный файл пропускается', p1.allow === true, p1.reason);

const p2 = JSON.parse(run([path.join('tools', 'prefilter.js'), 'check', '--text', 'вебинар, подпишитесь на рассылку', '--ext', '.docx', '--size', '5000']).out || '{}');
check('raw: рассылка отбрасывается', p2.allow === false, p2.reason);

const p3 = JSON.parse(run([path.join('tools', 'prefilter.js'), 'check', '--text', 'акт', '--ext', '.exe', '--size', '5000']).out || '{}');
check('raw: запрещённый тип отбрасывается', p3.allow === false, p3.reason);

const p4 = JSON.parse(run([path.join('tools', 'prefilter.js'), 'check', '--text', 'акт', '--ext', '.pdf', '--size', String(60 * 1024 * 1024)]).out || '{}');
check('raw: слишком большой отбрасывается', p4.allow === false, p4.reason);

// 1. порт получает решение маршрутизатора, а не статичный route из настроек
{
  const dir = tmpDir();
  const env = { EGRESSGATE_DATA: dir };

  const d1 = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:estimates', '--text', 'посчитай смету по акту 213-Н'], env);
  check('порт смет: маршрут из решения', d1.code === 0 && /estimate/.test(d1.out) && /smeta-po-aktu/.test(d1.out), (d1.out.split('\n')[1] || '').trim());
  check('порт смет: поток из решения', /поток:\s+TCP/.test(d1.out), 'TCP');
  check('порт смет: проверки из решения', /smeta_check/.test(d1.out), 'smeta_check');
  check('порт смет: решение сохранено', /решение:\s+\S+\.json/.test(d1.out), 'файл решения');

  // 2. расхождение порт/маршрут — отказ, а не «отдал и забыл»
  const d2 = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:estimates', '--text', 'проверь почту и ответь'], env);
  check('расхождение порт/маршрут — код 11', d2.code === 11 && /порт ждёт маршрут estimate/.test(d2.out), 'код ' + d2.code);

  const log = fs.readFileSync(path.join(dir, 'ports_log.jsonl'), 'utf8');
  check('расхождение записано в журнал', /"mismatch":true/.test(log), 'mismatch');

  // 3. канал без ожидания маршрута пропускает всё, но решение всё равно видно
  const d3 = run([path.join('tools', 'ports.js'), 'dispatch', 'webhook:alarm', '--text', 'авария, не работает насос'], env);
  check('тревога: маршрут не проверяется', d3.code === 0 && /маршрут не проверяется/.test(d3.out), 'код ' + d3.code);

  const d4 = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:нет-такого', '--text', 'тест'], env);
  check('неизвестный порт: отказ', d4.code === 2, 'код ' + d4.code);

  const d5 = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:acts', '--text', 'вебинар, подпишитесь на рассылку'], env);
  check('порт отбрасывает мусор на входе', d5.code === 1 && /отброшено/.test(d5.out), 'код ' + d5.code);

  const list = run([path.join('tools', 'ports.js'), 'list'], env);
  check('список портов содержит 5 каналов', /портов: [5-9]/.test(list.out), (list.out.split('\n')[0] || '').trim());

  fs.rmSync(dir, { recursive: true, force: true });
}

// 4. обработчик получает решение: навык, поток, проверки и файл решения
{
  const dir = tmpDir();
  const env = { EGRESSGATE_DATA: dir };
  const probe = path.join(dir, '_probe.js');
  const envOut = path.join(dir, 'env.json');
  fs.writeFileSync(probe, "const fs=require('fs');fs.writeFileSync(process.argv[2], JSON.stringify({name:process.env.PORT_NAME, route:process.env.PORT_ROUTE, skill:process.env.PORT_SKILL, stream:process.env.PORT_STREAM, checks:process.env.PORT_CHECKS, tag:process.env.PORT_TAG, decision:process.env.PORT_DECISION}));\n", 'utf8');

  const add = run([path.join('tools', 'ports.js'), 'add', 'test:run', '--handler', 'probe', '--route', 'acts', '--run', 'node ' + probe + ' ' + envOut], env);
  check('порт добавляется с известным маршрутом', add.code === 0 && /ожидает маршрут acts/.test(add.out), 'код ' + add.code);

  const bad = run([path.join('tools', 'ports.js'), 'add', 'test:bad', '--handler', 'probe', '--route', 'нет-такого'], env);
  check('порт с неизвестным маршрутом не добавляется', bad.code === 2, 'код ' + bad.code);

  const r = run([path.join('tools', 'ports.js'), 'dispatch', 'test:run', '--text', 'акт дефектации 213-Н'], env);
  check('обработчик запускается', /обработчик: выполнен, код 0/.test(r.out), 'код 0');

  let passed = {};
  try { passed = JSON.parse(fs.readFileSync(envOut, 'utf8')); } catch (e) {}
  check('обработчику передан маршрут', passed.route === 'acts', passed.route || '—');
  check('обработчику передан навык', passed.skill === 'raspoznavanie-skanov', passed.skill || '—');
  check('обработчику передан поток', passed.stream === 'tcp', passed.stream || '—');
  check('обработчику переданы проверки', String(passed.checks || '').includes('ручная сверка'), passed.checks || '—');
  check('обработчику передан файл решения', Boolean(passed.decision) && fs.existsSync(passed.decision), passed.decision ? path.basename(passed.decision) : '—');

  const dry = run([path.join('tools', 'ports.js'), 'dispatch', 'test:run', '--text', 'акт дефектации', '--dry'], env);
  check('с --dry обработчик не запускается', /--dry, не запускаю/.test(dry.out), 'сухой прогон');

  fs.rmSync(dir, { recursive: true, force: true });
}

// 5. битый конфиг портов — отказ, а не тихие настройки по умолчанию (аудит 13.12)
{
  const dir = tmpDir();
  const env = { EGRESSGATE_DATA: dir };
  fs.writeFileSync(path.join(dir, 'ports.json'), '{ это не json', 'utf8');
  const list = run([path.join('tools', 'ports.js'), 'list'], env);
  check('битый ports.json не подменяется настройками по умолчанию', list.code === 13 && /ОТКАЗ/.test(list.out), 'код ' + list.code);
  const disp = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:acts', '--text', 'акт 213-Н'], env);
  check('на битом конфиге dispatch закрыт', disp.code === 13, 'код ' + disp.code);

  // «файла нет» — это не битый файл: работают значения по умолчанию
  fs.rmSync(path.join(dir, 'ports.json'), { force: true });
  const fresh = run([path.join('tools', 'ports.js'), 'list'], env);
  check('без файла портов работают значения по умолчанию', fresh.code === 0 && /портов: \d+/.test(fresh.out), 'код ' + fresh.code);
  fs.rmSync(dir, { recursive: true, force: true });
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);if (!okAll) process.exit(1);
console.log('порты, метки и raw работают');
