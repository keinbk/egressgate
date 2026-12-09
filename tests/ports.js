// Проверка портов, меток и raw-фильтра.
//
//   node tools/test_ports.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

function check(name, ok, detail) {
  results.push(ok);
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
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

// порты
const d1 = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:estimates', '--text', 'посчитай смету по акту 213-Н']);
check('порт смет: обработчик smeta, поток TCP', /smeta/.test(d1.out) && /TCP/.test(d1.out), (d1.out.split('\n')[1] || '').trim());

const d2 = run([path.join('tools', 'ports.js'), 'dispatch', 'webhook:alarm', '--text', 'авария, не работает насос']);
check('порт тревоги: обработчик alarm', /alarm/.test(d2.out), (d2.out.split('\n')[1] || '').trim());

const d3 = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:нет-такого', '--text', 'тест']);
check('неизвестный порт: отказ', d3.code === 2, 'код ' + d3.code);

const d4 = run([path.join('tools', 'ports.js'), 'dispatch', 'mail:acts', '--text', 'вебинар, подпишитесь на рассылку']);
check('порт отбрасывает мусор на входе', d4.code === 1 && /отброшено/.test(d4.out), 'код ' + d4.code);

const list = run([path.join('tools', 'ports.js'), 'list']);
check('список портов содержит 5 каналов', /портов: [5-9]/.test(list.out), (list.out.split('\n')[0] || '').trim());


// обработчик порта действительно запускается
{
  const probe = path.join(ROOT, 'data', '_port_probe.js');
  fs.writeFileSync(probe, "console.log('порт', process.env.PORT_NAME);\n", 'utf8');
  run([path.join('tools', 'ports.js'), 'add', 'test:run', '--handler', 'probe', '--run', 'node data/_port_probe.js']);
  const r = run([path.join('tools', 'ports.js'), 'dispatch', 'test:run', '--text', 'проверка обработчика']);
  check('обработчик запускается', /обработчик: выполнен, код 0/.test(r.out), 'код 0');
  const dry = run([path.join('tools', 'ports.js'), 'dispatch', 'test:run', '--text', 'проверка', '--dry']);
  check('с --dry обработчик не запускается', /--dry, не запускаю/.test(dry.out), 'сухой прогон');
  run([path.join('tools', 'ports.js'), 'remove', 'test:run']);
  try { fs.unlinkSync(probe); } catch (e) {}
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('порты, метки и raw работают');
