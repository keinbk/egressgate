// Гигиена маршрутов: широкий шаблон, перекрытие, объяснение выбора.
//
// Специфичность считается по длине совпавшего текста, поэтому шаблон «.*» или «.+»
// забирает всё сообщение и выигрывает у точного маршрута. Такой дефект не виден
// в самом решении — только в последствиях. Здесь он ловится заранее.
//
//   node tests/route_hygiene.js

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

// временный каталог данных: настоящий data/routes.json тесты не трогают
function tmpData(routes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-hygiene-'));
  if (routes) fs.writeFileSync(path.join(dir, 'routes.json'), JSON.stringify(routes, null, 1), 'utf8');
  return dir;
}

const router = require(path.join(ROOT, 'tools', 'router.js'));

const codes = (list) => (list || []).map((p) => p.code);

// 1. встроенные маршруты чистые: проверка не выдумывает проблем там, где их нет
{
  const v = router.validate(router.loadRoutes());
  check('встроенные маршруты без проблем', v.problems.length === 0, codes(v.problems).join(', ') || 'чисто');
  check('проверка не съедает маршруты', v.checked === router.loadRoutes().length, v.checked + ' из ' + router.loadRoutes().length);
}

// 2. широкие шаблоны ловятся: пустая строка и «подходит ко всему»
{
  const empty = router.validate([{ id: 'wide', pattern: '.*', skill: 's' }]);
  check('«.*» отклонён', codes(empty.problems).includes('matches-empty'), codes(empty.problems).join(', '));

  const any = router.validate([{ id: 'any', pattern: '.+', skill: 's' }]);
  check('«.+» отклонён', codes(any.problems).includes('matches-all'), codes(any.problems).join(', '));

  const letters = router.validate([{ id: 'letters', pattern: '[а-яё\\s]+', skill: 's' }]);
  check('шаблон «любые русские буквы» отклонён', codes(letters.problems).includes('matches-all'), codes(letters.problems).join(', '));

  const exact = router.validate([{ id: 'ok', pattern: 'смету по акту', skill: 's' }]);
  check('точный шаблон проходит', exact.problems.length === 0, codes(exact.problems).join(', ') || 'чисто');
}

// 3. формальные дефекты: пусто, битая регулярка, дубли
{
  check('пустой шаблон', codes(router.validate([{ id: 'e', pattern: '', skill: 's' }]).problems).includes('empty-pattern'), 'empty-pattern');
  check('битая регулярка', codes(router.validate([{ id: 'b', pattern: '(', skill: 's' }]).problems).includes('bad-regex'), 'bad-regex');

  const dupId = router.validate([
    { id: 'same', pattern: 'смет', skill: 'a' },
    { id: 'same', pattern: 'почт', skill: 'b' },
  ]);
  check('повтор id замечен', codes(dupId.problems).includes('dup-id'), codes(dupId.problems).join(', '));

  const dupPattern = router.validate([
    { id: 'a', pattern: 'смет', skill: 'a' },
    { id: 'b', pattern: 'смет', skill: 'b' },
  ]);
  check('повтор шаблона замечен', codes(dupPattern.problems).includes('dup-pattern'), codes(dupPattern.problems).join(', '));

  const noSkill = router.validate([{ id: 'ns', pattern: 'смет', skill: '' }]);
  check('без навыка — предупреждение, не запрет', noSkill.problems.length === 0 && codes(noSkill.warnings).includes('no-skill'), codes(noSkill.warnings).join(', '));
}

// 4. перекрытие: одинаково точные претенденты — предупреждение, а не молчаливый выбор
{
  const v = router.validate([
    { id: 'a', pattern: 'проверь почту', skill: 'a' },
    { id: 'b', pattern: 'проверь почту', skill: 'b' },
  ]);
  check('два одинаковых по точности шаблона дают предупреждение', codes(v.warnings).includes('tie'), codes(v.warnings).join(', ') || 'нет');
}

// 5. объяснение выбора: кто претендовал и почему победил
{
  const e = router.explain('сделай смету по акту');
  check('выбор объяснён', e.chosen === 'estimate', e.chosen || 'пусто');
  check('причина названа', /самое длинное совпадение/.test(e.reason), e.reason);
  check('претенденты перечислены', e.candidates.length >= 1, String(e.candidates.length));

  const none = router.explain('посчитай что-нибудь интересное');
  check('без совпадений выбранного нет', none.chosen === '' && none.candidates.length === 0, 'пусто');
}

// 6. свой маршрут приоритетнее встроенного, и это видно в объяснении
{
  const dir = tmpData([{ id: 'my-mail', pattern: 'смет', skill: 'my-skill', stream: 'tcp', checks: [] }]);
  const r = run(['-e', `process.env.EGRESSGATE_DATA=${JSON.stringify(dir)}; const r=require('./tools/router.js'); console.log(JSON.stringify(r.explain('проверь монтаж по смете')));`]);
  let e = {};
  try { e = JSON.parse(r.out.split('\n').pop()); } catch (err) {}
  check('свой маршрут побеждает', e.chosen === 'my-mail', e.chosen || 'пусто');
  check('объяснение говорит про приоритет своего', /приоритетнее/.test(String(e.reason)), String(e.reason).slice(0, 70));
  fs.rmSync(dir, { recursive: true, force: true });
}

// 7. команды: check выходит 1 на проблемах, 0 на чистых; add не принимает широкий шаблон
{
  const bad = tmpData([{ id: 'wide', pattern: '.*', skill: 's' }]);
  const badRun = run([path.join('tools', 'route.js'), 'check'], { EGRESSGATE_DATA: bad });
  check('check на широком шаблоне выходит 1', badRun.code === 1, 'код ' + badRun.code + ', ' + badRun.out.split('\n').find((l) => l.includes('matches-empty')) || '');
  fs.rmSync(bad, { recursive: true, force: true });

  const clean = tmpData();
  const cleanRun = run([path.join('tools', 'route.js'), 'check'], { EGRESSGATE_DATA: clean });
  check('check на чистых выходит 0', cleanRun.code === 0, 'код ' + cleanRun.code);
  fs.rmSync(clean, { recursive: true, force: true });
}

{
  const dir = tmpData();
  const add = run([path.join('tools', 'route.js'), 'add', '--pattern', '.*', '--stream', 'tcp', '--skill', 'bad'], { EGRESSGATE_DATA: dir });
  const created = fs.existsSync(path.join(dir, 'routes.json'));
  check('add не принимает «.*»', add.code === 2 && !created, 'код ' + add.code + ', файл ' + (created ? 'создан' : 'не создан'));
  fs.rmSync(dir, { recursive: true, force: true });
}

{
  const dir = tmpData();
  const add = run([path.join('tools', 'route.js'), 'add', '--pattern', 'проверь почту', '--stream', 'tcp', '--skill', 'mail-flow', '--id', 'mail-flow'], { EGRESSGATE_DATA: dir });
  const saved = fs.existsSync(path.join(dir, 'routes.json'));
  check('точный шаблон добавить можно', add.code === 0 && saved, 'код ' + add.code);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 8. маршрут без проверок: предупреждение, а в строгом режиме — ошибка
{
  const v = router.validate([{ id: 'nc', pattern: 'проверь почту', skill: 'mail' }]);
  check('без проверок — предупреждение', v.problems.length === 0 && codes(v.warnings).includes('no-checks'), codes(v.warnings).join(', '));

  const dir = tmpData([{ id: 'nc', pattern: 'проверь почту', skill: 'mail', stream: 'tcp' }]);
  const plain = run([path.join('tools', 'router.js'), 'check'], { EGRESSGATE_DATA: dir });
  const strict = run([path.join('tools', 'router.js'), 'check', '--strict'], { EGRESSGATE_DATA: dir });
  check('обычный check на маршруте без проверок выходит 0', plain.code === 0, 'код ' + plain.code);
  check('строгий check --strict выходит 1', strict.code === 1, 'код ' + strict.code);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 9. новые маршруты: дом, память и обход не перебиваются сетью и сметами
{
  const home = router.decide('как устроен домашний роутер');
  check('домашний роутер уходит в дом, а не в сеть', home.skill === 'domashnyaya-infrastruktura', home.skill);

  const mem = router.decide('какое правило про кодировку');
  check('вопрос про правило уходит в память', mem.skill === 'pamyatka', mem.skill);

  const unblock = router.decide('обход блокировки ютуб');
  check('обход блокировки уходит в свой навык', unblock.skill === 'obhod-blokirovok', unblock.skill);

  const net = router.decide('проверь сеть и vpn');
  check('сеть и vpn остаются в сетевом навыке', net.skill === 'set-i-routery', net.skill);

  const est = router.decide('сделай смету по акту');
  check('смета остаётся в сметном навыке', est.skill === 'smeta-po-aktu', est.skill);
}


const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('маршруты проверяются: широкий шаблон отклонён, перекрытие видно, выбор объяснён');
