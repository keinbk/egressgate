// Аренда правил по приоритету: срочное живёт дольше, обычное — меньше.
//
//   node tests/rule_leases.js
//
// Проверяем то, что появилось 10.12.2026: TTL берётся из приоритета меток
// (labels.js: 1 — срочно, 2 — деньги/гарантия, 3 — обычное), а не одинаковые 72 ч.
//   приоритет 1 → 720 ч (30 дней)
//   приоритет 2 → 336 ч (14 дней)
//   приоритет 3 → 168 ч (7 дней)
//   простой 1000+ ч → снова 72 ч и в разбор
//   /32 — бессрочное, срок не ставится
//
// Всё во временном каталоге: EGRESSGATE_DATA.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-leases-'));
const ENV = { ...process.env, EGRESSGATE_DATA: TMP };
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'rule_leases.js')].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: ENV,
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

function leases() {
  try { return JSON.parse(fs.readFileSync(path.join(TMP, 'rule_leases.json'), 'utf8')); } catch (e) { return {}; }
}

fs.mkdirSync(TMP, { recursive: true });
fs.writeFileSync(path.join(TMP, 'rules.json'), JSON.stringify([
  { id: 'R-001', text: 'Срочно: без сертификата не выпускать результат наружу', mask: 16, tag: 'выпуск' },
  { id: 'R-002', text: 'Деньги: смета без подписи сметчика не уходит заказчику', mask: 16, tag: 'сметы' },
  { id: 'R-003', text: 'Обычное: черновики можно отдавать без сертификата', mask: 16, tag: 'общее' },
  { id: 'R-004', text: 'Жёсткий запрет: удаление корня диска', mask: 32, tag: 'безопасность' },
], null, 1), 'utf8');

const init = run(['init']);
check('init создал аренды', init.code === 0 && Object.keys(leases()).length === 4, 'код ' + init.code + ', аренд ' + Object.keys(leases()).length);

const l = leases();
check('приоритет 1 → 720 ч', l['R-001'] && l['R-001'].priority === 1 && l['R-001'].lease_hours === 720,
  l['R-001'] ? 'priority ' + l['R-001'].priority + ', ' + l['R-001'].lease_hours + ' ч' : 'нет аренды');
check('приоритет 2 → 336 ч', l['R-002'] && l['R-002'].priority === 2 && l['R-002'].lease_hours === 336,
  l['R-002'] ? 'priority ' + l['R-002'].priority + ', ' + l['R-002'].lease_hours + ' ч' : 'нет аренды');
check('приоритет 3 → 168 ч', l['R-003'] && l['R-003'].priority === 3 && l['R-003'].lease_hours === 168,
  l['R-003'] ? 'priority ' + l['R-003'].priority + ', ' + l['R-003'].lease_hours + ' ч' : 'нет аренды');
check('/32 бессрочное, без срока', l['R-004'] && l['R-004'].permanent === true && l['R-004'].expires === null,
  l['R-004'] ? 'permanent ' + l['R-004'].permanent : 'нет аренды');

// срочное правило: срок больше, чем у обычного
const days = (id) => {
  const v = leases()[id];
  return v && v.expires ? (new Date(v.expires).getTime() - Date.now()) / 86400000 : 0;
};
check('срочное правило живёт дольше обычного', days('R-001') > days('R-003'),
  Math.round(days('R-001')) + ' дн против ' + Math.round(days('R-003')) + ' дн');

// простой 1000+ часов: возвращаем 72 ч и показываем в разборе
const ll = leases();
ll['R-003'].last_used = new Date(Date.now() - 1100 * 3600000).toISOString();
fs.writeFileSync(path.join(TMP, 'rule_leases.json'), JSON.stringify(ll, null, 1), 'utf8');
const auto = run(['auto']);
const after = leases();
check('простой 1000+ ч → 72 ч', after['R-003'] && after['R-003'].lease_hours === 72, 'код ' + auto.code + ', ' + (after['R-003'] ? after['R-003'].lease_hours + ' ч' : 'нет'));

// истёкшее уходит в архив, auto не продлевает мёртвую аренду
{
  const le = leases();
  le['R-001'].expires = new Date(Date.now() - 3600000).toISOString();
  fs.writeFileSync(path.join(TMP, 'rule_leases.json'), JSON.stringify(le, null, 1), 'utf8');
  const autoExp = run(['auto']);
  const archive = (() => { try { return JSON.parse(fs.readFileSync(path.join(TMP, 'archive.json'), 'utf8')); } catch (e) { return null; } })();
  const archived = archive && Object.values(archive.entries || {}).find((e) => e.rule_id === 'R-001');
  check('истёкшее уходит в архив при auto', autoExp.code === 0 && archived && archived.reason === 'expired',
    'код ' + autoExp.code + ', ' + (archived ? archived.reason : 'нет записи'));
  check('auto не продлевает истёкшую аренду', new Date(leases()['R-001'].expires).getTime() < Date.now(), 'срок остался старым');
}
check('простой показан в разборе', /разбор/i.test(auto.out) || /разбор/i.test(run(['report']).out), (auto.out.split('\n').pop() || '').slice(0, 60));

// отчёт пишется и не удаляет правила
const rep = run(['report']);
check('отчёт пишется', rep.code === 0 && /RULES_TTL/.test(rep.out), (rep.out.split('\n').pop() || '').slice(0, 60));
check('реестр правил не тронут', JSON.parse(fs.readFileSync(path.join(TMP, 'rules.json'), 'utf8')).length === 4, 'правил 4');

// новое правило получает приоритет и аренду сразу при добавлении (схема А+Б)
const addOwner = run(['add', 'Срочно: при выпуске денег без подписи не отправлять', '--mask', '16', '--tag', 'выпуск', '--source', 'owner']);
const addAuto = run(['add', 'Обычная заметка про порядок обхода', '--mask', '16', '--tag', 'общее', '--source', 'auto']);
const addPerm = run(['add', 'Никогда не удалять корень диска', '--mask', '32', '--tag', 'безопасность']);
const afterAdd = leases();
check('новое правило от владельца → P2 и 14 дней',
  addOwner.code === 0 && afterAdd['R-005'] && afterAdd['R-005'].priority === 2 && afterAdd['R-005'].lease_hours === 336,
  afterAdd['R-005'] ? 'P' + afterAdd['R-005'].priority + ', ' + afterAdd['R-005'].lease_hours + ' ч' : 'нет аренды');
check('новое правило от авто → P3 и 7 дней',
  addAuto.code === 0 && afterAdd['R-006'] && afterAdd['R-006'].priority === 3 && afterAdd['R-006'].lease_hours === 168,
  afterAdd['R-006'] ? 'P' + afterAdd['R-006'].priority + ', ' + afterAdd['R-006'].lease_hours + ' ч' : 'нет аренды');
check('новое /32 → бессрочное, без срока',
  addPerm.code === 0 && afterAdd['R-007'] && afterAdd['R-007'].permanent === true && afterAdd['R-007'].expires === null,
  afterAdd['R-007'] ? 'permanent ' + afterAdd['R-007'].permanent : 'нет аренды');
check('шапка add объясняет приоритет', /приоритет P/i.test(addOwner.out) || /бессрочное/i.test(addPerm.out), (addOwner.out.split('\\n').pop() || '').slice(0, 60));

// отметка использования: её ставит сборка контекста, а не продление
{
  process.env.EGRESSGATE_DATA = TMP;
  const rl = require(path.join(ROOT, 'tools', 'rule_leases.js'));
  const ls = rl.loadLeases();
  ls['R-003'].last_used = new Date(Date.now() - 2000 * 3600000).toISOString();
  ls['R-003'].issued = ls['R-003'].last_used;
  rl.saveLeases(ls);
  const idleBefore = rl.idleHours(rl.loadLeases()['R-003']);
  const n = rl.touchUsed(['R-003', 'нет-такого']);
  const afterTouch = rl.loadLeases()['R-003'];
  check('использование отмечается отдельно от продления', n === 1 && (Date.now() - Date.parse(afterTouch.last_used)) < 5000,
    'отмечено ' + n + ' правил');
  check('отметка сбрасывает простой', idleBefore > 1000 && rl.idleHours(afterTouch) < 1,
    'было ' + Math.round(idleBefore) + ' ч, стало ' + Math.round(rl.idleHours(afterTouch)) + ' ч');
}

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('аренда по приоритету: срочное 30 дней, деньги 14, обычное 7, простой — в разбор');
