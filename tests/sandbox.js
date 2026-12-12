// Живая песочница двух агентов: весь цикл на настоящих процессах и файлах.
//
//   node tests/sandbox.js
//
// Проверяем то, что нельзя проверить юнитами: регистрация по коду через сервис,
// аренда 72 ч, выдача профиля с profile_hash, задача через диспетчер, сквозной
// выпуск сметы (снимок → сертификат → подпись → отправка) и отказы 4/10/5/6.
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'tools', 'sandbox_two_agents.js');
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sandbox-'));
let out = '';
let code = 0;
try {
  out = execFileSync(process.execPath, [SCRIPT], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000,
    env: { ...process.env, EGRESSGATE_SANDBOX: dir, SANDBOX_PORT: String(process.env.SANDBOX_PORT || 8129) },
  });
} catch (e) {
  code = e.status == null ? 1 : e.status;
  out = (String(e.stdout || '') + String(e.stderr || '')).trim();
}

check('прогон песочницы завершился успешно', code === 0, 'код ' + code);
check('регистрация двух агентов прошла', /estimator: владелец зарегистрировал код/.test(out) && /buyer: владелец зарегистрировал код/.test(out));
check('аренда 72 ч у всех трёх агентов', (out.match(/срок аренды 72 ч/g) || []).length === 3);
check('профили не смешались', /профили не смешались/.test(out) && !/✗ профили не смешались/.test(out));
check('три роли: хеши профилей разные', /профили не смешались у трёх ролей: хеши разные/.test(out) && !/✗ профили не смешались у трёх/.test(out));
check('у распознавателя свои права', /у распознавателя свои права/.test(out) && !/✗ у распознавателя/.test(out));
check('распознавание ушло распознавателю', /задача на распознавание ушла распознавателю/.test(out) && !/✗ задача на распознавание/.test(out));
check('задача ушла по профилю', /сметная задача ушла сметчику/.test(out) && /закупочная задача ушла закупщику/.test(out));
check('подмена профиля запрещена', /подмена профиля запрещена/.test(out) && !/✗ подмена профиля запрещена/.test(out));
check('в снимке и сертификате profile_hash', /в снимке профиль сметчика и его хеш/.test(out) && /в сертификате профиль и его хеш/.test(out));
check('в снимке правила темы', /в снимке правила темы/.test(out) && !/✗ в снимке правила/.test(out));
check('использование правил отмечено', /использование правил отмечено/.test(out) && !/✗ использование правил/.test(out));
check('в сертификате перечислены правила', /в сертификате перечислены правила/.test(out) && !/✗ в сертификате перечислены/.test(out));
check('без сертификата не выпущено (4)', /без сертификата не выпущено \(код 4\)/.test(out) && !/✗ без сертификата/.test(out));
check('ключ системы принят со сверкой отпечатка', /ключ системы принят \(отпечаток сверен\)/.test(out) && !/✗ .*ключ системы принят/.test(out));
check('проверки сметы идут сами', /проверки сметы прошли сами, без владельца/.test(out) && !/✗ проверки сметы/.test(out));
check('битая смета сертификат не получает', /смета с битой суммой сертификат не получает/.test(out) && !/✗ смета с битой/.test(out));
check('подпись доставлена по сети', /передал подпись на шлюз/.test(out) && /подпись лежит на шлюзе \(доставлена по сети\)/.test(out));
check('без подписи не выпущено (10)', /смета без подписи не выпущена \(код 10\)/.test(out) && !/✗ смета без подписи/.test(out));
check('подмена файла поймана (5)', /подмена файла после проверки поймана \(код 5\)/.test(out) && !/✗ подмена/.test(out));
check('не тот подписант отклонён (6)', /закупщик не может подписать смету \(код 6\)/.test(out) && !/✗ закупщик/.test(out));
check('подписанная смета выпущена', /подписанная смета выпущена/.test(out) && !/✗ подписанная/.test(out));
check('отказы попали в журнал шлюза', /в журнале шлюза есть отказы/.test(out) && !/✗ в журнале шлюза/.test(out));
if (code !== 0) console.log('\n' + out.slice(-1500));

fs.rmSync(dir, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('песочница трёх агентов: регистрация, профили, задача и выпуск работают');
