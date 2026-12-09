// Проверка меток и извлечения объекта.
//
//   node tests/labels.js
//
// Метки — разметка, а не проверка: они не блокируют, но от них зависит приоритет
// и подсказка маршруту. Объект нужен, чтобы найти карточку и правила по объекту.

const path = require('path');
const { extract, priority } = require(path.join(__dirname, '..', 'tools', 'labels.js'));

const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// 1. метки по смыслу
{
  const a = extract('посчитай смету по акту 213-Н');
  check('смета и акт размечены', a.labels.includes('деньги') && a.labels.includes('акт'), a.labels.join(', '));
  check('приоритет по деньгам — 2', priority(a.labels) === 2, 'P' + priority(a.labels));

  const b = extract('авария, срочно, до конца дня');
  check('срочное — приоритет 1', priority(b.labels) === 1, b.labels.join(', '));

  const c = extract('проверь счётчик Пульсар и EUI');
  check('счётчики размечены', c.labels.includes('счётчики'), c.labels.join(', '));

  const d = extract('доброе утро');
  check('обычное — без меток и P3', d.labels.length === 0 && priority(d.labels) === 3, 'меток ' + d.labels.length);
}

// 2. объект из текста
{
  const cases = [
    ['ЖК Северный', 'Северный'],
    ['смета для ЖК Северный по акту 213-Н', 'Северный'],
    ['ЖК «Северный»', 'Северный'],
    ['ул. Ленина 5', 'Ленина 5'],
    ['проспект Мира 10, кв 3', 'Мира 10'],
  ];
  let ok = 0;
  const bad = [];
  for (const [text, expected] of cases) {
    const got = extract(text).object;
    if (got === expected) ok++;
    else bad.push('«' + text + '» → «' + got + '», ждали «' + expected + '»');
  }
  check('объект извлекается из всех форм адреса', ok === cases.length, bad.join('; ') || ok + ' из ' + cases.length);
}

// 3. объект не выдумывается
{
  const e = extract('посчитай смету по акту');
  check('без названия объекта — пусто', e.object === '', '«' + e.object + '»');
  const f = extract('');
  check('пустой текст не ломает разбор', f.labels.length === 0 && f.object === '', 'ок');
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('метки и объект работают');
