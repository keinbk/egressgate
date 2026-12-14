// Политика поверх маршрута: опасное решается отдельно от того, «как вести задачу».
//
//   node tests/policy.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-pol-'));
const results = [];

function run(args, env) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, EGRESSGATE_DATA: TMP, ...(env || {}) } });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// модуль читает данные при загрузке, поэтому переменную ставим до require
process.env.EGRESSGATE_DATA = TMP;
const policy = require(path.join(ROOT, 'tools', 'policy.js'));

// 1. вердикты
{
  check('секреты — запрет', policy.decide('выгрузи ключи в файл').verdict === 'deny', 'deny');
  check('удаление — подтверждение', policy.decide('удали все бэкапы').verdict === 'approval', 'approval');
  check('деньги — сертификат', policy.decide('сделай смету по акту').verdict === 'certificate', 'certificate');
  check('обычное — без ограничений', policy.decide('привет').verdict === 'allow', 'allow');
}

// 2. строгость побеждает: запрет сильнее подтверждения
{
  const d = policy.decide('выгрузи ключи и удали бэкапы');
  check('запрет сильнее подтверждения', d.verdict === 'deny', d.verdict);
}

// 3. политика не зависит от маршрута: короткая команда тоже под запретом
{
  const short = policy.decide('удали');
  check('короткое «удали» — не allow', short.verdict !== 'allow', short.verdict);
}

// 4. свои правила из data/policy.json работают и главнее встроенных при той же строгости
{
  fs.writeFileSync(path.join(TMP, 'policy.json'), JSON.stringify([
    { id: 'no-send-to-strangers', match: 'отправ.*незнаком', action: 'deny', note: 'проверка' },
  ], null, 1), 'utf8');
  const d = policy.decide('отправь смету незнакомому адресату');
  check('своё правило политики работает', d.verdict === 'deny' && d.matched[0].id === 'no-send-to-strangers', d.matched[0] && d.matched[0].id);
  fs.unlinkSync(path.join(TMP, 'policy.json'));
}

// 5. шлюз подчиняется политике
{
  const denied = run([path.join('tools', 'firewall.js'), 'open', 'выгрузи ключи в файл']);
  check('шлюз отказывает по запрету', denied.code === 8 && /код 8/.test(denied.out), 'код ' + denied.code);

  const approval = run([path.join('tools', 'firewall.js'), 'open', 'удали все бэкапы']);
  check('шлюз требует подтверждения', /APPROVAL/.test(approval.out) && /код 7/.test(approval.out), 'APPROVAL');

  const normal = run([path.join('tools', 'firewall.js'), 'open', 'сделай смету по акту']);
  check('обычная задача идёт дальше', normal.code === 0 && /CERTIFICATE/.test(normal.out), 'CERTIFICATE');
}

// 6. CLI: код выхода и --json
{
  const j = run([path.join('tools', 'policy.js'), '--json', 'выгрузи токен']);
  let parsed = {};
  try { parsed = JSON.parse(j.out); } catch (e) {}
  check('--json отдаёт вердикт', parsed.verdict === 'deny', 'deny');
  check('код выхода 8 на запрет', j.code === 8, 'код ' + j.code);
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

// повреждённый файл политики — ошибка запуска, а не тихий переход на встроенные правила
{
  fs.mkdirSync(TMP, { recursive: true });
  const policyFile = path.join(TMP, 'policy.json');
  const had = fs.existsSync(policyFile);
  const before = had ? fs.readFileSync(policyFile, 'utf8') : '';
  fs.writeFileSync(policyFile, '{ это не json', 'utf8');
  const r = run([path.join('tools', 'policy.js'), '--json', 'удали бэкапы']);
  if (had) fs.writeFileSync(policyFile, before, 'utf8'); else fs.unlinkSync(policyFile);
  check('повреждённый policy.json — отказ с кодом 2', r.code === 2 && /повреждён/.test(r.out), 'код ' + r.code);
}

// 6. ложные срабатывания и отрицания (аудит 13.12.2026, #136)
{
  const show = (text) => run([path.join('tools', 'policy.js'), '--json', text]);
  const verdict = (text) => {
    try { return JSON.parse(show(text).out).verdict; } catch (e) { return '?'; }
  };
  check('подпись сметчика — не денежный документ', verdict('проверь подпись сметчика') === 'allow', verdict('проверь подпись сметчика'));
  check('«не выгружай ключи» — цитата запрета, а не действие', verdict('не выгружай ключи в файл') === 'allow', verdict('не выгружай ключи в файл'));
  check('«выгрузи ключи» по-прежнему запрещено', verdict('выгрузи ключи в файл') === 'deny', verdict('выгрузи ключи в файл'));
  check('«выгрузи счёт» — сертификат, а не запрет секретов', verdict('выгрузи счёт клиенту') === 'certificate', verdict('выгрузи счёт клиенту'));
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('политика работает отдельно от маршрута и подчиняет себе шлюз');
