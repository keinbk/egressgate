// Проверка шины: дедупликация с TTL и по idem, параллельная доставка, таймаут,
// счётчик ошибок и статус. Запуск: node tests/bus.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BUS = path.join(ROOT, 'tools', 'bus.js');
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

function run(args, env) {
  try {
    const out = execFileSync(process.execPath, [BUS].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env },
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

// запуск другого инструмента проекта (не шины): первый аргумент — путь в репозитории
function tool(args, env) {
  const [file, ...rest] = args;
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, file), ...rest], {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env },
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

function sleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* ждём */ }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bus-test-'));
  const env = { EGRESSGATE_DATA: dir };

  // 1. дедупликация по хешу внутри TTL
  const a = run(['publish', 'акт.разобран', '--json', '{"акт":"216-Н"}'], env);
  const b = run(['publish', 'акт.разобран', '--json', '{"акт":"216-Н"}'], env);
  const rows1 = fs.readFileSync(path.join(dir, 'bus.jsonl'), 'utf8').split('\n').filter(Boolean);
  check('одинаковое событие не публикуется дважды', a.code === 0 && /дедупликация/.test(b.out) && rows1.length === 1, 'записей ' + rows1.length);

  // 2. TTL дедупликации: с малым TTL то же событие проходит снова
  const envTtl = { ...env, BUS_DEDUPE_TTL_MS: '50' };
  run(['publish', 'сводка.день', '--json', '{"день":"11.12"}'], envTtl);
  sleep(120);
  run(['publish', 'сводка.день', '--json', '{"день":"11.12"}'], envTtl);
  const rows2 = fs.readFileSync(path.join(dir, 'bus.jsonl'), 'utf8').split('\n').filter(Boolean);
  check('после TTL событие публикуется снова', rows2.length === 3, 'записей ' + rows2.length);

  // 3. idem: ключ источника не повторяется никогда
  run(['publish', 'задача.выполнена', '--json', '{"idem":"job-1","ok":true}'], env);
  run(['publish', 'задача.выполнена', '--json', '{"idem":"job-1","ok":true}'], env);
  const rows3 = fs.readFileSync(path.join(dir, 'bus.jsonl'), 'utf8').split('\n').filter(Boolean);
  const idemRows = rows3.filter((l) => /job-1/.test(l));
  check('по idem второе событие отклонено', idemRows.length === 1, 'записей с idem ' + idemRows.length);

  // 4. доставка подписчику и отметка в журнале
  const mark = path.join(dir, 'mark.txt');
  run(['subscribe', 'тест.событие', 'получатель', 'node -e "require(\'fs\').writeFileSync(process.env.MARK, process.env.BUS_EVENT)"'], env);
  run(['publish', 'тест.событие', '--json', '{"x":1}'], env);
  const d1 = run(['deliver'], { ...env, MARK: mark });
  const delivered = fs.existsSync(path.join(dir, 'bus_delivered.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'bus_delivered.json'), 'utf8')) : {};
  check('подписчик получил событие', fs.existsSync(mark) && d1.code === 0 && Object.keys(delivered).length >= 1, 'код ' + d1.code);

  // 5. таймаут подписчика и счётчик ошибок, здоровый подписчик не страдает
  const mark2 = path.join(dir, 'mark2.txt');
  run(['subscribe', 'тест.событие', 'медленный', 'node -e "setTimeout(()=>{}, 5000)"'], env);
  run(['subscribe', 'тест.тест', 'быстрый', 'node -e "require(\'fs\').writeFileSync(process.env.MARK2, process.env.BUS_EVENT)"'], env);
  run(['publish', 'тест.тест', '--json', '{"y":2}'], env);
  const started = Date.now();
  const d2 = run(['deliver'], { ...env, MARK2: mark2, BUS_SUB_TIMEOUT_MS: '400', BUS_CONCURRENCY: '4' });
  const took = Date.now() - started;
  const failedFile = path.join(dir, 'bus_failed.json');
  const failed = fs.existsSync(failedFile) ? JSON.parse(fs.readFileSync(failedFile, 'utf8')) : {};
  check('таймаут подписчика записан как ошибка', d2.code === 1 && Object.keys(failed).length >= 1, 'код ' + d2.code + ' · ошибок ' + Object.keys(failed).length);
  check('быстрый подписчик получил событие несмотря на медленного', fs.existsSync(mark2) && took < 4000, 'ждали ' + took + ' мс');

  // 6. status показывает ошибки
  const st = run(['status'], env);
  check('status показывает ошибку', /с ошибками [1-9]/.test(st.out), st.out.split('\n')[0]);

  // 7. подтверждение — точное, как в шлюзе: короткое не покрывает широкое.
  // Подтверждение подписывает владелец: шина проверяет подпись, как и шлюз (аудит 13.12).
  tool(['tools/keys.js', 'init'], env);  tool(['tools/roles.js', 'add', 'owner', '--rights', 'danger:approve,files'], env);
  const issued = tool(['tools/identity.js', 'issue', 'Владелец шины', '--role', 'owner', '--days', '3'], env);
  const ownerId = (issued.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const ownerKey = fs.readFileSync(path.join(dir, 'identities', ownerId + '.key'), 'utf8');
  const ownerSign = (m) => require('crypto').sign(null, Buffer.from(m, 'utf8'), require('crypto').createPrivateKey(ownerKey)).toString('base64');
  const approve = (cmd) => {
    const ts = Date.now();
    return tool(['tools/firewall.js', 'approve', cmd,
      '--as', ownerId, '--ts', String(ts), '--proof', ownerSign('approve:' + cmd + ':' + ts), '--comment', 'проверка шины'], env);
  };

  approve('broadcast привет');
  const wide = run(['broadcast', 'привет', 'мир'], env);
  check('короткое подтверждение не покрывает широкое действие', wide.code === 7, 'код ' + wide.code);

  approve('broadcast привет');
  const exact = run(['broadcast', 'привет'], env);
  check('точное подтверждение срабатывает', exact.code === 0, 'код ' + exact.code);

  approve('broadcast *');
  const masked = run(['broadcast', 'любой текст'], env);
  check('явная маска «broadcast *» разрешает класс', masked.code === 0, 'код ' + masked.code);

  // 7б. подтверждение без подписи владельца не принимается
  fs.writeFileSync(path.join(dir, 'approvals.json'), JSON.stringify([
    { cmd: 'broadcast подделка', comment: 'агент сам разрешил', at: new Date().toISOString(), ts: Date.now(), used: false },
  ], null, 1), 'utf8');
  const forged = run(['broadcast', 'подделка'], env);
  check('неподписанное подтверждение шину не открывает', forged.code === 7, 'код ' + forged.code);

  // 8. команда подписчика не идёт в шелл: «;» и «>» остаются аргументами
  const canary = path.join(dir, 'canary.txt');
  run(['subscribe', 'шест.тест', 'шестерня', 'node -e "process.exit(0)" ; echo > "canary.txt"'], env);
  run(['publish', 'шест.тест', '--json', '{"z":3}'], env);
  run(['deliver'], env);
  check('доставка не выполняет «;» и «>» через шелл', !fs.existsSync(canary), 'canary: ' + (fs.existsSync(canary) ? 'ЕСТЬ' : 'нет'));

  fs.rmSync(dir, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('шина: дедупликация, доставка и ошибки под контролем');
})();
