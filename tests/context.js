// Проверка сборки контекста: правила, знания, конфликты, снимок.
//
//   node tests/context.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const os = require('os');
// данные только во временном каталоге: рабочую систему тест не трогает
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-ctx-'));
process.env.EGRESSGATE_DATA = TMP;
const DATA = TMP;
const SNAP = path.join(DATA, 'context');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: process.env });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function write(name, obj) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, name), JSON.stringify(obj, null, 1), 'utf8');
}

// чистое состояние и данные
fs.mkdirSync(DATA, { recursive: true });
try { fs.rmSync(SNAP, { recursive: true, force: true }); } catch (e) {}

const now = new Date().toISOString();
const later = new Date(Date.now() + 72 * 3600000).toISOString();
write('rules.json', [
  { id: 'R-001', text: 'НЕЛЬЗЯ использовать неподтверждённые цены в смете', mask: 32, tag: 'estimates' },
  { id: 'R-002', text: 'Обязательно проверять договор по формуле себестоимость × 1,4', mask: 24, tag: 'estimates' },
  { id: 'R-003', text: 'На объекте А можно использовать материал поставщика из белого списка', mask: 16, tag: 'estimates' },
  { id: 'R-004', text: 'Справочно: средние цены на кабель смотреть в прайсе', mask: 8, tag: 'estimates' },
  { id: 'R-005', text: 'ОТМЕНЕНО: старое правило про наценку', mask: 16, tag: 'estimates' },
]);
write('rule_leases.json', {
  'R-001': { mask: 32, permanent: true, tag: 'estimates', issued: now, last_used: now, expires: null },
  'R-002': { mask: 24, tag: 'estimates', issued: '2026-01-01T00:00:00Z', last_used: '2026-01-01T00:00:00Z', expires: later },
  'R-003': { mask: 16, tag: 'estimates', issued: now, last_used: now, expires: later },
  'R-004': { mask: 8, tag: 'estimates', issued: now, last_used: '2026-01-01T00:00:00Z', expires: '2020-01-01T00:00:00Z' },
});
write('knowledge.json', [
  // источник пустой: файла нет, проверять хеш нечего (внешний прайс)
  { id: 'K-001', title: 'Прайс поставщика', version: '3', source: '', owner: 'снабжение', trust: 'verified', valid_until: '2099-12-31', tags: ['estimates'], sha256: 'aaa' },
  { id: 'K-002', title: 'Старый прайс 2024', version: '1', source: 'supplier.example', owner: 'снабжение', trust: 'verified', valid_until: '2025-01-01', tags: ['estimates'], sha256: 'bbb' },
  { id: 'K-003', title: 'Черновик норм расхода', version: '0', source: 'внутренний', owner: '—', trust: 'unverified', valid_until: '2099-12-31', tags: ['estimates'], sha256: 'ccc' },
]);
write('routes.json', [{ pattern: 'смет', stream: 'tcp', skill: 'estimate-flow', address: '10.2.0.1/16', checks: ['check-estimate'], tag: 'estimates' }]);

// 1. сборка
const asm = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
check('контекст собирается', asm.code === 0 && /# Контекст задачи/.test(asm.out), (asm.out.split('\n')[3] || '').slice(0, 50));
check('в контексте есть правила по теме', /R-001/.test(asm.out) && /R-002/.test(asm.out), 'R-001, R-002');
check('отменённое правило не попало', !/R-005 · уровень/.test(asm.out), 'R-005 исключено');
check('правило с истёкшей арендой не попало', !/R-004 · уровень/.test(asm.out), 'R-004 исключено');
check('знание с истёкшим сроком не попало', !/Старый прайс 2024/.test(asm.out), 'K-002 исключено');

// правило, попавшее в снимок, отмечается как использованное (иначе «простой» — враньё)
{
  const ls = JSON.parse(fs.readFileSync(path.join(DATA, 'rule_leases.json'), 'utf8'));
  const fresh = (Date.now() - Date.parse(ls['R-002'].last_used)) < 5000;
  check('правило из снимка отмечено как использованное', fresh, 'R-002 last_used ' + ls['R-002'].last_used);
  check('правило вне снимка отметку не получило', Date.parse(ls['R-004'].last_used) < Date.now() - 1000, 'R-004 не тронуто');
  check('сборка сказала об отметке', /использование отмечено/.test(asm.out), 'видно в выводе');
}
check('непроверенное знание не попало', !/Черновик норм расхода/.test(asm.out), 'K-003 исключено');
check('проверенное знание попало с версией', /Прайс поставщика.*версия 3/.test(asm.out), 'K-001 v3');

// 2. конфликт: запрет сильнее разрешения
check('конфликт показывает победителя', /победило R-001, отклонено R-003/.test(asm.out), 'R-001 > R-003');

// 3. порядок по уровням
const order = (asm.out.match(/\[R-\d+ · уровень \d\]/g) || []).map((s) => Number(s.match(/уровень (\d)/)[1]));
const sorted = order.every((v, i) => i === 0 || order[i - 1] <= v);
check('правила идут от старшего уровня к младшему', sorted, order.join(' → '));

// 4. опасная короткая команда — это TCP
const danger = run([path.join('tools', 'context.js'), 'assemble', 'удали бэкап']);
check('короткая команда удаления — TCP', /Поток: TCP/.test(danger.out), (danger.out.split('\n')[2] || '').slice(0, 40));

// 5. снимок
const snaps = fs.existsSync(SNAP) ? fs.readdirSync(SNAP).filter((f) => f.startsWith('ctx-')) : [];
check('снимок сохранён', snaps.length >= 1, snaps.length + ' снимков');
// берём снимок по задаче со сметой: у «удали бэкап» маршрута нет
const snapFiles = snaps.map((f) => path.join(SNAP, f)).sort();
const smetaSnap = snapFiles.map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))).filter((x) => /смет/.test(x.task)).pop();
if (smetaSnap) {
  const s = smetaSnap;
  check('в снимке зафиксированы правила с хешами', Array.isArray(s.rules) && s.rules.every((r) => r.sha256 && r.level), s.rules.length + ' правил');
  check('в снимке зафиксированы знания с версиями', Array.isArray(s.knowledge) && s.knowledge.every((k) => k.version), s.knowledge.length + ' знаний');
  check('в снимке есть хеш контекста', /^[0-9a-f]{64}$/.test(s.context_sha256 || ''), String(s.context_sha256).slice(0, 12) + '…');
  check('в снимке зафиксирован маршрут', Boolean(s.route && s.route.skill), s.route ? s.route.skill : 'нет');
}

// 6. детерминированность: та же задача — тот же хеш контекста
{
  const a = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  const b = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  const ha = (a.out.match(/хеш контекста: ([0-9a-f]+)/) || [])[1];
  const hb = (b.out.match(/хеш контекста: ([0-9a-f]+)/) || [])[1];
  check('одинаковый вход даёт одинаковый хеш', ha && ha === hb, (ha || '').slice(0, 12) + '…');
}

// 7. show и list работают
{
  const show = run([path.join('tools', 'context.js'), 'show', 'latest']);
  check('show показывает последний снимок', show.code === 0 && /маршрут:/.test(show.out), 'latest');
  const list = run([path.join('tools', 'context.js'), 'list']);
  check('list перечисляет снимки', list.code === 0 && /снимков: [1-9]/.test(list.out), (list.out.split('\n')[0] || ''));
}


// 8. хеш файла-источника знания
{
  const crypto = require('crypto');
  const src = path.join(ROOT, 'docs', '_knowledge_probe.md');
  fs.writeFileSync(src, '# пробный документ\n\nставка кабеля 80\n', 'utf8');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');

  write('knowledge.json', [
    { id: 'K-100', title: 'Пробный документ', version: '1', source: 'docs/_knowledge_probe.md', owner: 'проверка', trust: 'verified', valid_until: '2099-12-31', tags: ['estimates'], sha256: sha },
  ]);

  const okRun = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  check('знание с совпадающим хешем попадает', /Пробный документ/.test(okRun.out), 'K-100');

  fs.appendFileSync(src, '\nправка после проверки\n', 'utf8');
  const badRun = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  check('изменённый файл выкидывает знание', !/Пробный документ/.test(badRun.out), 'K-100 выпало');
  check('причина указана', /файл изменился с проверки/.test(badRun.out), 'в «Не включено»');

  fs.unlinkSync(src);
  const goneRun = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  check('пропавший источник выкидывает знание', /источник не найден/.test(goneRun.out), 'K-100');
}


// 9. generated: сгенерированный документ по хешу не сверяется
{
  const crypto = require('crypto');
  const gen = path.join(ROOT, 'docs', '_generated_probe.md');
  fs.writeFileSync(gen, '# собрано инструментом\n', 'utf8');
  write('knowledge.json', [
    { id: 'K-200', title: 'Собранный документ', version: '1', source: 'docs/_generated_probe.md', generated: true, owner: 'инструмент', trust: 'verified', valid_until: '2099-12-31', tags: ['estimates'], sha256: crypto.createHash('sha256').update('не совпадёт').digest('hex') },
  ]);
  const r = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  check('generated не сверяется по хешу', /Собранный документ/.test(r.out), 'K-200');
  fs.appendFileSync(gen, '\nправка\n', 'utf8');
  const r2 = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  check('generated не выпадает после правки', /Собранный документ/.test(r2.out), 'K-200');
  fs.unlinkSync(gen);
}


// 10. fail-closed: знание без trust и без хеша не проходит
{
  write('knowledge.json', [
    { id: 'K-300', title: 'Без статуса доверия', version: '1', tags: ['estimates'], valid_until: '2099-12-31' },
    { id: 'K-301', title: 'Источник без хеша', version: '1', source: 'docs/FORMATS.md', trust: 'verified', tags: ['estimates'], valid_until: '2099-12-31' },
  ]);
  const r = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  check('знание без trust не попадает', !/Без статуса доверия/.test(r.out), 'K-300');
  check('источник без хеша не попадает', !/Источник без хеша/.test(r.out), 'K-301');
  check('причина названа', /не проверено|нет эталонного хеша/.test(r.out), 'в «Не включено»');
}

// 11. fail-closed: правило без аренды уходит в карантин
{
  write('rules.json', [
    { id: 'R-400', text: 'НЕЛЬЗЯ что-то делать без аренды', mask: 32, tag: 'estimates' },
  ]);
  write('rule_leases.json', {});
  const r = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  check('правило без аренды не в контексте', !/R-400 · уровень/.test(r.out), 'R-400');
  check('сказано про карантин', /нет аренды — карантин/.test(r.out), 'причина есть');
}

// 12. конфликт: проигравшее правило не передаётся модели
{
  write('rules.json', [
    { id: 'R-500', text: 'НЕЛЬЗЯ завышать цену материала в смете', mask: 32, tag: 'estimates' },
    { id: 'R-501', text: 'Можно завышать цену материала по желанию', mask: 16, tag: 'estimates' },
  ]);
  write('rule_leases.json', {
    'R-500': { mask: 32, permanent: true },
    'R-501': { mask: 16, expires: new Date(Date.now() + 72 * 3600e3).toISOString() },
  });
  const r = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
  const rulesBlock = (r.out.match(/## Правила[\s\S]*?(?=\n## |\n---)/) || [''])[0];
  check('проигравшее правило не в списке обязательных', !rulesBlock.includes('R-501'), 'R-501 вне контекста');
  check('аудит конфликта сохранён', /победило R-500, отклонено R-501/.test(r.out), 'видно в аудите');
}

// уборка
for (const f of ['rules.json', 'rule_leases.json', 'knowledge.json', 'routes.json']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}
try { fs.rmSync(SNAP, { recursive: true, force: true }); } catch (e) {}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('сборка контекста работает: правила, знания, конфликты, снимок');
