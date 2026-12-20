// Один маршрутизатор: route, context и firewall должны получать один ответ.
//
//   node tests/router.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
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

const router = require(path.join(ROOT, 'tools', 'router.js'));

// 1. базовое решение
{
  const d = router.decide('сделай смету по акту 213-Н');
  check('маршрут найден', d.matched && d.id === 'estimate', d.id || 'не найден');
  check('поток и навык на месте', d.stream === 'tcp' && d.skill === 'smeta-po-aktu', d.stream + ' · ' + d.skill);
  check('проверки переданы', (d.checks || []).includes('smeta_check'), (d.checks || []).join(', '));
  check('есть версия маршрута', Number.isInteger(d.version) && d.version >= 1, 'v' + d.version);

  // «сметы», «смета», «смету» — одна и та же тема: узкий шаблон ловил только две формы
  for (const text of ['выпуск сметы по объекту', 'смета на объект', 'смету проверить']) {
    const f = router.decide(text);
    check('форма «' + text.split(' ')[0] + '» — сметный маршрут', f.id === 'estimate', f.id || 'не найден');
  }
}

// 2. последствия важнее формы
{
  const del = router.decide('удали бэкап');
  check('короткое удаление — TCP', del.cls === 'tcp' && del.stream === 'tcp', del.cls);
  const draft = router.decide('напиши черновик письма');
  check('черновик — UDP', draft.stream === 'udp', draft.stream);
}

// 2b. форма слова не меняет поток действий: «проверь» и «проверка» — один поток
{
  const pairs = [
    ['проверь доступ', 'проверка доступа'],
    ['настрой заголовки', 'настройка заголовков'],
    ['примени правку', 'применение правки'],
    ['исправь ошибку', 'исправление ошибки'],
    ['обнови справку', 'обновление справки'],
    ['установи пакет', 'установка пакета'],
    ['добавь запись', 'добавление записи'],
  ];
  for (const [verb, noun] of pairs) {
    const a = router.classify(verb);
    const b = router.classify(noun);
    check('одна форма: ' + verb + ' / ' + noun, a.cls === 'tcp' && b.cls === 'tcp' && a.cls === b.cls, a.cls + '/' + b.cls);
  }
  const explain = router.classify('объясни, как устроена проверка');
  check('просьба объяснить — UDP даже со словом «проверка»', explain.cls === 'udp', explain.cls);
  const explainRisk = router.classify('объясни, как удалить бэкап');
  check('но объяснение про удаление — TCP', explainRisk.cls === 'tcp', explainRisk.cls);
}

// 3. детерминированность и специфичность
{
  const a = router.decide('пробная задача по смете');
  const b = router.decide('пробная задача по смете');
  check('два вызова — один ответ', a.id === b.id && a.skill === b.skill, a.id);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-router-'));
  fs.writeFileSync(path.join(tmp, 'routes.json'), JSON.stringify([
    { id: 'short', pattern: 'смет', skill: 'short-skill', stream: 'tcp', tag: 'estimates', checks: ['a'] },
    { id: 'long', pattern: 'смету по акту', skill: 'long-skill', stream: 'tcp', tag: 'estimates', checks: ['b'] },
  ], null, 1), 'utf8');
  const r1 = run(['-e', `process.env.EGRESSGATE_DATA=${JSON.stringify(tmp)}; const r=require('./tools/router.js'); console.log(JSON.stringify(r.decide('сделай смету по акту 5')));`]);
  let d1 = {};
  try { d1 = JSON.parse(r1.out.split('\n').pop()); } catch (e) {}
  check('выигрывает более точный шаблон', d1.id === 'long', d1.id || 'нет');
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 4. три потребителя получают одно и то же
{
  const task = 'сделай смету по акту 213-Н';
  const viaRoute = run([path.join('tools', 'route.js'), task]);
  const viaRouter = run([path.join('tools', 'router.js'), '--json', task]);
  let rid = '';
  try { rid = JSON.parse(viaRouter.out).id; } catch (e) {}
  check('route.js и router.js дают один маршрут', viaRoute.out.includes('smeta-po-aktu') && rid === 'estimate', rid);

  // сборка контекста — во временном каталоге: раньше тест писал снимок в настоящий data/context
  const ctxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-router-ctx-'));
  const ctx = run([path.join('tools', 'context.js'), 'assemble', task], { EGRESSGATE_DATA: ctxTmp });
  check('context.js берёт тот же навык', ctx.out.includes('smeta-po-aktu'), 'совпало');
  try { fs.rmSync(ctxTmp, { recursive: true, force: true }); } catch (e) {}

  const fw = run([path.join('tools', 'firewall.js'), 'route', task]);
  check('firewall.js берёт тот же маршрут', fw.out.includes('estimate') && fw.out.includes('smeta-po-aktu'), 'совпало');
}

// 5. нет маршрута — честный ответ, а не выдуманный
{
  const d = router.decide('посчитай что-нибудь интересное');
  check('без маршрута skill пустой и matched false', d.matched === false && d.skill === '', 'matched ' + d.matched);
}

// 6. живая речь: маршрут должен попадать по смыслу, а не по первому совпадению.
// Раньше «цены на кабель» уезжало в монтаж: брался первый вариант альтернативы
// («цены» = 4) вместо самого длинного («поставщик» = 9).
{
  const cases = [
    ['проверь цены на кабель у поставщиков', 'prices'],
    ['узнай цену датчика у поставщика', 'prices'],
    ['купи гофру по прайсу поставщика', 'prices'],
    ['разбери скан акта и вытащи позиции', 'acts'],
    ['проверь память и правила', 'memory'],
    ['подготовь КП заказчику', 'kp'],
    ['напечатай корпус для датчика', 'print'],
  ];
  for (const [text, want] of cases) {
    const d = router.decide(text);
    check('по смыслу: ' + want + ' · ' + text, d.id === want, 'выбран ' + (d.id || 'ничего'));
  }
  // «кабель» в задаче про смету — это всё равно смета (навык и права те же)
  const mixed = router.decide('посчитай смету и проверь цены на кабель');
  check('смета с упоминанием кабеля остаётся сметой', mixed.skill === 'smeta-po-aktu', mixed.id + ' · ' + mixed.skill);
}

// 7. критичный пользовательский маршрут сохраняет требование снимка
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-'));
  fs.writeFileSync(path.join(tmp, 'routes.json'), JSON.stringify([{ id: 'critical', pattern: 'критично', stream: 'tcp', skill: 'smeta-po-aktu', checks: ['smeta_check'], snapshot: true }]), 'utf8');
  const probe = execFileSync(process.execPath, ['-e', "const r=require('" + path.join(ROOT, 'tools', 'router.js').replace(/\\/g, '/') + "');console.log(JSON.stringify(r.decide('критично: посчитай')))"], { encoding: 'utf8', env: { ...process.env, EGRESSGATE_DATA: tmp } });
  let d = null; try { d = JSON.parse(probe.trim().split('\n').pop()); } catch (e) { d = null; }
  check('пользовательский маршрут выбран', Boolean(d && d.id === 'critical'), d ? d.id : 'нет ответа');
  check('критичный маршрут требует снимок', Boolean(d && d.snapshot === true), d ? String(d.snapshot) : '');
  fs.rmSync(tmp, { recursive: true, force: true });
}
// 8. битый файл маршрутов — не «нет своих маршрутов», а поломка (аудит #134):
// раньше он молча подменялся встроенной таблицей, и задачи ехали не туда
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-broken-'));
  fs.writeFileSync(path.join(tmp, 'routes.json'), '{ это не json', 'utf8');
  const probe = execFileSync(process.execPath, ['-e', "const r=require('" + path.join(ROOT, 'tools', 'router.js').replace(/\\/g, '/') + "');console.log(JSON.stringify(r.decide('сделай смету по акту')))"], { encoding: 'utf8', env: { ...process.env, EGRESSGATE_DATA: tmp } });
  let d = null; try { d = JSON.parse(probe.trim().split('\n').pop()); } catch (e) { d = null; }
  check('битый файл маршрутов не даёт маршрута', Boolean(d && d.matched === false && d.broken === true), d ? 'matched ' + d.matched : 'нет ответа');
  check('причина названа: файл не читается', Boolean(d && (d.why || []).some((w) => /не читается/.test(String(w)))), d ? String((d.why || [])[0]).slice(0, 40) : '');
  fs.rmSync(tmp, { recursive: true, force: true });
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('маршрутизация едина: route, context и firewall отвечают одинаково');
