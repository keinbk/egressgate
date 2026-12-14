// Живая песочница трёх агентов: регистрация, профили, задача и выпуск.
//
//   node tools/sandbox_two_agents.js            прогон во временном каталоге
//   node tools/sandbox_two_agents.js --keep     оставить файлы прогона
//
// Что показывает (всё на настоящих процессах и файлах, без заглушек):
//   1. ключи сервиса и роли estimator / buyer / owner
//   2. два агента: каждый создаёт ключи у себя и присылает код с публичными ключами
//   3. владелец регистрирует код и выдаёт id; агент привязывает ключи, берёт аренду 72 ч
//   4. GET /api/rules?id=<id> — пакет профиля: права, правила, коэффициенты,
//      поставщики, интеграции, маршруты, проверки и profile_hash
//   5. задача: диспетчер отдаёт сметную задачу только сметчику, закупочную — только
//      закупщику; подмена профиля и чужую задачу взять нельзя
//   6. сметчик делает ведомость, закупщик приносит цены, сметчик собирает смету
//   7. выпуск: снимок контекста с profile_hash → сертификат (ручные проверки
//      снимает владелец подписью) → подпись сметчика → отправка
//   8. отказы: без сертификата (4), без подписи (10), подмена файла (5),
//      подпись без права sign:estimates (6)
//
// Каталог прогона — tmp/sandbox (в git не попадает), наружу ничего не уходит.

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SB = process.env.EGRESSGATE_SANDBOX ? String(process.env.EGRESSGATE_SANDBOX) : path.join(ROOT, 'tmp', 'sandbox');
const KEEP = process.argv.includes('--keep');
const HUB = path.join(SB, 'hub');
const EST = path.join(SB, 'est');
const BUY = path.join(SB, 'buy');
const PAR = path.join(SB, 'par');
const WORK = path.join(SB, 'work');
const CERTS = path.join(SB, 'certs');
const PORT = Number(process.env.SANDBOX_PORT || 8129);
const URL = 'http://127.0.0.1:' + PORT;

let failures = 0;
function step(n, title) { console.log('\n' + n + '. ' + title); }
function say(text) { console.log('   ' + text); }
function expect(name, ok, detail) {
  if (!ok) failures += 1;
  console.log('   ' + (ok ? '✓' : '✗') + ' ' + name + (detail ? ' — ' + detail : ''));
}
function firstLine(out) { return (String(out).split('\n')[0] || '').trim(); }

function run(argv, env) {
  try {
    const out = execFileSync(process.execPath, argv, {
      cwd: ROOT, encoding: 'utf8', timeout: 120000,
      env: { ...process.env, ...(env || {}) },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function tool(name) { return path.join('tools', name); }
// запуск python-инструмента: PDF собирает и разбирает сторона разбора, как на ASUS
function runPy(args) {
  const py = process.platform === 'win32' ? 'python' : 'python3';
  try {
    const out = execFileSync(py, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function hubEnv() {
  const share = process.env.SANDBOX_SHARE ? String(process.env.SANDBOX_SHARE) : path.join(HUB, 'share');
  return { EGRESSGATE_DATA: HUB, EGRESSGATE_CERTS: CERTS, SHARE_DIR: share };
}
// живая шара с настоящим цехом (ASUS): тогда работника локально не запускаем
function realShare() { return Boolean(process.env.SANDBOX_SHARE); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function agentEnv(dir) { return { EGRESSGATE_DATA: dir, EGRESSGATE_CERTS: CERTS, EGRESSGATE_CONTROL_URL: URL }; }

function reset() {
  if (fs.existsSync(SB)) fs.rmSync(SB, { recursive: true, force: true });
  for (const d of [HUB, EST, BUY, PAR, WORK, CERTS]) fs.mkdirSync(d, { recursive: true });
}
function writeJson(file, obj) { fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8'); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } }
async function waitHealth(tries) {
  for (let i = 0; i < (tries || 60); i += 1) {
    try {
      const r = await fetch(URL + '/api/health');
      const d = await r.json();
      if (d && d.ok) return true;
    } catch (e) { /* сервис ещё поднимается */ }
    await new Promise((res) => setTimeout(res, 150));
  }
  return false;
}

async function main() {
  console.log('Песочница двух агентов: сметчик и закупщик');
  reset();
  console.log('каталог прогона: ' + SB);

  // 1. сервис: ключи системы и роли
  step(1, 'сервис управления: ключи и роли');
  const keys = run([tool('keys.js'), 'init'], hubEnv());
  expect('ключи системы созданы', keys.code === 0, firstLine(keys.out));
  const roleEst = run([tool('roles.js'), 'add', 'estimator', '--rights', 'sandbox,message,files,estimates:read,estimates:write,acts:read,acts:parse,sign:estimates'], hubEnv());
  const roleBuy = run([tool('roles.js'), 'add', 'buyer', '--rights', 'sandbox,message,files,suppliers:read,mail:own'], hubEnv());
  const rolePar = run([tool('roles.js'), 'add', 'parser', '--rights', 'sandbox,message,files,acts:read,acts:parse'], hubEnv());
  expect('роли созданы', roleEst.code === 0 && roleBuy.code === 0 && rolePar.code === 0);
  const systemFingerprint = (run([tool('keys.js'), 'info'], hubEnv()).out.match(/отпечаток:\s+([0-9a-f]+)/) || [])[1] || '';
  expect('у системы есть отпечаток ключа', /^[0-9a-f]{16}$/.test(systemFingerprint), systemFingerprint);

  // 1b. реестр правил: агент увидит их в наборе, а снимок отметит использование
  writeJson(path.join(HUB, 'rules.json'), [
    { id: 'R-101', text: 'Смета уходит заказчику только после сертификата и подписи сметчика', mask: 32, tag: 'estimates' },
    { id: 'R-102', text: 'Договор = себестоимость × 1,4; ИТОГО не меньше договора', mask: 24, tag: 'estimates' },
    { id: 'R-103', text: 'Цена материала в смете — только с источником и датой', mask: 16, tag: 'estimates' },
    { id: 'R-104', text: 'Справочно: региональный коэффициент — только при известном регионе', mask: 8, tag: 'estimates' },
  ]);
  const leasesInit = run([tool('rule_leases.js'), 'init'], hubEnv());
  expect('правила получили аренды', leasesInit.code === 0 && /аренд/.test(leasesInit.out), firstLine(leasesInit.out));
  // два правила «давно не спрашивали»: снимок должен снова отметить их использованными
  const leasesAged = readJson(path.join(HUB, 'rule_leases.json')) || {};
  const old = new Date(Date.now() - 2000 * 3600000).toISOString();
  for (const id of ['R-102', 'R-103']) {
    if (leasesAged[id]) { leasesAged[id].last_used = old; leasesAged[id].issued = old; }
  }
  writeJson(path.join(HUB, 'rule_leases.json'), leasesAged);

  const server = spawn(process.execPath, [path.join(ROOT, 'tools', 'control_server.js'), '--port', String(PORT)], {
    cwd: ROOT, env: { ...process.env, ...hubEnv() }, stdio: 'ignore',
  });
  const up = await waitHealth();
  expect('сервис отвечает', up, URL);
  if (!up) { server.kill(); return finish(); }

  // 2. регистрация трёх агентов по коду
  step(2, 'регистрация: код с публичными ключами → id');
  const agents = [
    { dir: EST, name: 'Сметчик (пример)', role: 'estimator' },
    { dir: BUY, name: 'Закупщик (пример)', role: 'buyer' },
    { dir: PAR, name: 'Распознаватель (пример)', role: 'parser' },
  ];
  for (const a of agents) {
    const kg = run([tool('identity.js'), 'keygen'], { EGRESSGATE_DATA: a.dir });
    const code = (kg.out.split('\n').filter((l) => /^[A-Za-z0-9+/=]{100,}$/.test(l.trim()))[0] || '').trim();
    expect(a.role + ': ключи созданы, код получен', kg.code === 0 && code.length > 100, code.length + ' симв');
    const reg = run([tool('identity.js'), 'register', code, '--name', a.name, '--role', a.role, '--days', '90'], hubEnv());
    const id = (reg.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1] || '';
    expect(a.role + ': владелец зарегистрировал код', reg.code === 0 && Boolean(id), id);
    a.id = id;
    const adopt = run([tool('identity.js'), 'adopt', id], { EGRESSGATE_DATA: a.dir });
    expect(a.role + ': ключи привязаны к id', adopt.code === 0, firstLine(adopt.out));
  }

  // 3. аренда 72 ч и выдача профиля
  step(3, 'аренда 72 ч и пакет профиля');
  const bundles = {};
  for (const a of agents) {
    const url = run([tool('control.js'), 'url', URL], agentEnv(a.dir));
    // код 3 — «адрес записан, но режим ещё не online»: без закреплённого ключа
    // подписанного ответа сервиса нет, и это правильное поведение (#142)
    expect(a.role + ': адрес сервиса записан',
      /адрес сервиса записан/.test(url.out) && (url.code === 0 || url.code === 3), firstLine(url.out));
    // ключ системы агент принимает сам, сверяя отпечаток с тем, что сказал владелец
    const trust = run([tool('control.js'), 'trust', URL, '--pin', systemFingerprint], agentEnv(a.dir));
    expect(a.role + ': ключ системы принят (отпечаток сверен)', trust.code === 0 && /сверен/.test(trust.out), firstLine(trust.out));
    // режим online — только после закрепления ключа: ответ сервиса должен быть подписан
    // и проверен (аудит 13.12.2026, #142). До trust любая связь — локальный режим.
    const modeAfterTrust = run([tool('control.js'), 'mode'], agentEnv(a.dir));
    expect(a.role + ': режим online после закрепления ключа', /online/.test(modeAfterTrust.out), firstLine(modeAfterTrust.out));
    const leaseRes = run([tool('control.js'), 'lease', a.id], agentEnv(a.dir));
    expect(a.role + ': аренда выдана и подпись проверена', leaseRes.code === 0, firstLine(leaseRes.out));
    const hours = (leaseRes.out.match(/\((\d+) ч\)/) || [])[1];
    expect(a.role + ': срок аренды 72 ч', hours === '72', hours + ' ч');
    const show = run([tool('identity.js'), 'show', a.id], { EGRESSGATE_DATA: a.dir });
    expect(a.role + ': удостоверение есть на машине агента', show.code === 0 && /действует/.test(show.out), firstLine(show.out));
    const rules = run([tool('control.js'), 'rules', a.id], agentEnv(a.dir));
    expect(a.role + ': пакет профиля получен', rules.code === 0 && /профиль:/.test(rules.out), firstLine(rules.out));
    bundles[a.role] = readJson(path.join(a.dir, 'rules.bundle.json'));
  }
  const est = bundles.estimator || {};
  const buy = bundles.buyer || {};
  const par = bundles.parser || {};
  expect('профили не смешались: у сметчика коэффициенты, у закупщика поставщики',
    (est.coefficients || []).length > 0 && (est.suppliers || []).length === 0
    && (buy.suppliers || []).length > 0 && (buy.coefficients || []).length === 0,
    'коэф ' + (est.coefficients || []).length + ' / поставщиков ' + (buy.suppliers || []).length);
  expect('права не перетекают: у закупщика нет смет и подписи',
    !(buy.rights || []).some((r) => /estimates|sign:estimates/.test(r)), (buy.rights || []).join(','));
  expect('у сметчика есть право подписи смет',
    (est.rights || []).includes('sign:estimates'), (est.rights || []).join(','));
  expect('у распознавателя свои права и ни одной сметной',
    (par.rights || []).includes('acts:parse') && !(par.rights || []).some((r) => /estimates|sign/.test(r)),
    (par.rights || []).join(','));
  const hashes = [est.profile_hash, buy.profile_hash, par.profile_hash].filter(Boolean);
  expect('профили не смешались у трёх ролей: хеши разные',
    new Set(hashes).size === 3, hashes.join(' / '));

  // 4. задача и диспетчер: профиль выбирается до выдачи
  step(4, 'задача: сметная — сметчику, закупочная — закупщику, распознавание — распознавателю');
  const lease = (args) => run([tool('task_lease.js')].concat(args), hubEnv());
  const disp = (args) => run([tool('dispatch.js')].concat(args), hubEnv());
  lease(['add', '--task-id', 'SM-1', '--route', 'estimates', '--profile', 'estimator',
    '--text', 'сделай смету по акту дефектации', '--capabilities', 'estimate_build,estimate_sign', '--idem', 'sm-1']);
  lease(['add', '--task-id', 'PR-1', '--route', 'procurement', '--profile', 'buyer',
    '--text', 'найди цены у поставщиков на вентилятор и кабель', '--capabilities', 'price_lookup', '--idem', 'pr-1']);
  lease(['add', '--task-id', 'PARS-1', '--route', 'acts', '--profile', 'parser',
    '--text', 'распознай скан акта дефектации', '--capabilities', 'ocr', '--idem', 'pars-1']);
  disp(['worker', 'add', '--id', 'est-a', '--profile', 'estimator', '--capabilities', 'estimate_build,estimate_sign']);
  disp(['worker', 'add', '--id', 'buy-a', '--profile', 'buyer', '--capabilities', 'price_lookup,stock_lookup']);
  disp(['worker', 'add', '--id', 'par-a', '--profile', 'parser', '--capabilities', 'ocr']);
  const d1 = disp(['dispatch', 'SM-1']);
  const d2 = disp(['dispatch', 'PR-1']);
  const d3 = disp(['dispatch', 'PARS-1']);
  expect('сметная задача ушла сметчику', d1.code === 0 && /est-a/.test(d1.out), firstLine(d1.out));
  expect('закупочная задача ушла закупщику', d2.code === 0 && /buy-a/.test(d2.out), firstLine(d2.out));
  expect('задача на распознавание ушла распознавателю', d3.code === 0 && /par-a/.test(d3.out), firstLine(d3.out));
  const estTakes = lease(['claim', 'PARS-1', '--owner', 'est-a']);
  expect('сметчик чужую задачу не берёт', estTakes.code !== 0, firstLine(estTakes.out));
  const stolen = lease(['claim', 'SM-1', '--owner', 'buy-a']);
  expect('чужую задачу взять нельзя', stolen.code !== 0 || /занята/.test(stolen.out), firstLine(stolen.out));
  lease(['add', '--task-id', 'BAD-1', '--route', 'estimates', '--profile', 'buyer',
    '--text', 'сделай смету по акту', '--capabilities', 'price_lookup']);
  const bad = disp(['dispatch', 'BAD-1']);
  expect('подмена профиля запрещена', bad.code !== 0 && /не совпадает/.test(bad.out), firstLine(bad.out));
  const idem = lease(['add', '--task-id', 'SM-1', '--profile', 'estimator', '--idem', 'sm-1']);
  expect('повтор по idem не создаёт дубль', idem.code === 0 && /уже есть/.test(idem.out), firstLine(idem.out));

  // 5. работа: сметчик — смета с розничными ценами; закупщик — проверка позиций,
  //    внутренняя смета с нашими ценами и скидками и КП для заказчика без наших расчётов
  step(5, 'работа: письмо с актом (PDF) → разбор → смета с розницей → внутренняя смета → КП');
  // Акт приходит письмом как PDF. Сметчик отправляет его на разбор в цех (ASUS)
  // через anycast: задание с файлом ложится в общую очередь, цех берёт его в
  // аренду, разбирает и возвращает позиции. Если python/PyMuPDF нет — цех честно
  // помечает задание неудачным, и сметчик берёт текстовый акт.
  const actPdf = path.join(WORK, 'Акт 41.pdf');
  const fallbackAct = [
    'Акт дефектации № 41 (учебный, песочница EgressGate)',
    'Объект: узел связи, пример.',
    '1. Вентилятор охлаждения 220 В не вращается — 2 шт.',
    '2. Кабель ВВГнг-LS 3х2,5 повреждён — 40 м.',
    '3. Автоматический выключатель C16 неисправен — 1 шт.',
    'Требуется: демонтаж и монтаж, прокладка кабеля, ПНР.',
    'Регион не указан.',
  ].join('\n') + '\n';
  let actText = fallbackAct;
  let actPositions = [];
  const mk = runPy([path.join(ROOT, 'tools', 'pdf_act.py'), 'make', actPdf]);
  // обмен файлами работает и без python: если PDF собрать нечем — в ящик идёт
  // текстовый акт, разбор цехом будет невозможен, но шлюз и очередь проверяются
  let actFile = actPdf;
  if (mk.code !== 0) {
    actFile = path.join(WORK, 'Акт 41.txt');
    fs.writeFileSync(actFile, fallbackAct, 'utf8');
  }
  {
    // 1) владелец кладёт акт в ящик сметчика — общий шлюз обмена файлами
    const putEst = run([tool('share.js'), 'put', '--to', 'est', '--kind', 'act', '--file', actFile, '--from', 'owner'], hubEnv());
    expect('акт лёг в ящик сметчика', putEst.code === 0 && /положено/.test(putEst.out), firstLine(putEst.out));
    // 2) сметчик забирает: смотрит, что это за документ
    const estTake = run([tool('share.js'), 'take', '--box', 'est', '--worker', 'est-1'], hubEnv());
    let estFile = null;
    try { estFile = JSON.parse(estTake.out.split('\n').filter(Boolean).pop()); } catch (e) { estFile = null; }
    expect('сметчик видит, что пришёл акт', Boolean(estFile && estFile.kind === 'act'), estFile ? estFile.name : 'нет файла');
    if (estFile) {
      // 3) сметчик перекладывает акт в ящик цеха и ставит задание в anycast
      const toAsus = run([tool('share.js'), 'put', '--to', 'asus', '--kind', 'act', '--file', estFile.path, '--from', 'est'], hubEnv());
      const shareRoot = process.env.SANDBOX_SHARE ? String(process.env.SANDBOX_SHARE) : path.join(HUB, 'share');
      const asusShareFile = path.relative(ROOT, path.join(shareRoot, 'inbox', 'asus', estFile.name)).replace(/\\/g, '/');
      const queued = run([tool('anycast.js'), 'job', 'add', '--kind', 'act_parse', '--file', asusShareFile, '--idem', 'act-41'], hubEnv());
      expect('акт переложен в ящик цеха', toAsus.code === 0 && /положено/.test(toAsus.out), firstLine(toAsus.out));
      const jobId = (queued.out.match(/задание в очереди: (\w+)/) || [])[1] || '';
      expect('задание на разбор легло в очередь anycast', queued.code === 0 && Boolean(jobId), firstLine(queued.out));
      // 4) цех: работник (tools/worker.js) берёт задание в аренду, забирает файл
      //    из своего ящика, проверяет sha, разбирает и возвращает результат.
      //    С живой шарой (SANDBOX_SHARE) работник уже крутится на ASUS — ждём его.
      const workerLine = (re, out) => (String(out || '').split('\n').find((l) => re.test(l)) || '').trim();
      if (realShare()) {
        let backFile = null;
        for (let i = 0; i < 30 && !backFile; i += 1) {
          await sleep(1000);
          const t = run([tool('share.js'), 'take', '--box', 'est', '--worker', 'est-1'], hubEnv());
          try { backFile = JSON.parse(t.out.split('\n').filter(Boolean).pop()); } catch (e) { backFile = null; }
          if (backFile && !/act_result/.test(String(backFile.kind || ''))) backFile = null;
        }
        expect('цех на ASUS разобрал акт (живая шара)', Boolean(backFile), backFile ? backFile.name : 'результата нет за 30 с');
        if (backFile) {
          const backAbs = path.isAbsolute(backFile.path) ? backFile.path : path.join(ROOT, backFile.path);
          try {
            const res = JSON.parse(fs.readFileSync(backAbs, 'utf8'));
            actText = (res.text || '') + '\n';
            actPositions = res.positions || [];
          } catch (e) { actPositions = []; }
        }
      } else {
        const worker = run([tool('worker.js'), '--id', 'asus-1', '--box', 'asus', '--once'], hubEnv());
        expect('работник цеха взял задание в аренду', /взял задание:/.test(worker.out), workerLine(/взял задание/, worker.out));
        expect('работник цеха забрал файл из своего ящика', /забрал файл:/.test(worker.out), workerLine(/забрал файл/, worker.out));
        if (actFile === actPdf) {
          expect('работник цеха вернул разбор в ящик сметчика', /вернул результат: в ящик est/.test(worker.out), workerLine(/вернул результат/, worker.out));
          expect('задание в очереди закрыто', /задание закрыто:/.test(worker.out), workerLine(/задание закрыто/, worker.out));
        } else {
          expect('без разбора работник честно пометил неудачу', /разбор не удался/.test(worker.out), workerLine(/разбор не удался/, worker.out));
        }
        if (/вернул результат/.test(worker.out)) {
          // 5) сметчик забирает разбор из своего ящика
          const backTake = run([tool('share.js'), 'take', '--box', 'est', '--worker', 'est-1'], hubEnv());
          let backFile = null;
          try { backFile = JSON.parse(backTake.out.split('\n').filter(Boolean).pop()); } catch (e) { backFile = null; }
          if (backFile) {
            const backAbs = path.isAbsolute(backFile.path) ? backFile.path : path.join(ROOT, backFile.path);
            try {
              const res = JSON.parse(fs.readFileSync(backAbs, 'utf8'));
              actText = (res.text || '') + '\n';
              actPositions = res.positions || [];
            } catch (e) { actPositions = []; }
          }
        }
      }
    }
  }
  if (actPositions.length) {
    expect('сметчик получил разбор из цеха: позиции дефектации', actPositions.length === 3,
      actPositions.map((p) => p.name + ' × ' + p.qty + ' ' + p.unit).join('; ').slice(0, 90));
  } else {
    expect('разбор из цеха недоступен — беру текстовый акт', true, 'нет python/PyMuPDF');
  }
  fs.writeFileSync(path.join(WORK, 'akt.txt'), actText, 'utf8');

  // фото для работ: сметчик прикладывает снимки, в смете — список
  const photos = ['photos/akt-1.jpg', 'photos/akt-2.jpg'];
  fs.mkdirSync(path.join(WORK, 'photos'), { recursive: true });
  for (const rel of photos) fs.writeFileSync(path.join(WORK, rel), 'фото-заглушка песочницы EgressGate\n', 'utf8');

  // сметчик: себестоимость (cost) и розничная цена (price) на каждой позиции.
  // Материалы берутся из разобранного акта — название и количество оттуда,
  // цены подставляет сметчик по своим правилам.
  const PRICES = [{ cost: 2500, price: 3500 }, { cost: 65, price: 91 }, { cost: 420, price: 588 }];
  const actMaterials = actPositions.length
    ? actPositions.map((p, i) => ({ no: p.no, kind: 'materials', name: p.name, unit: p.unit, qty: p.qty, cost: PRICES[i].cost, price: PRICES[i].price }))
    : [
      { no: 1, kind: 'materials', name: 'Вентилятор охлаждения 220 В', unit: 'шт', qty: 2, cost: 2500, price: 3500 },
      { no: 2, kind: 'materials', name: 'Кабель ВВГнг-LS 3х2,5', unit: 'м', qty: 40, cost: 65, price: 91 },
      { no: 3, kind: 'materials', name: 'Автоматический выключатель C16', unit: 'шт', qty: 1, cost: 420, price: 588 },
    ];
  const rows = [
    ...actMaterials,
    { no: 4, kind: 'labor', name: 'Демонтаж и монтаж вентилятора', unit: 'шт', qty: 2, cost: 2500, price: 3500 },
    { no: 5, kind: 'labor', name: 'Прокладка кабеля', unit: 'м', qty: 40, cost: 200, price: 280 },
    { no: 6, kind: 'labor', name: 'ПНР', unit: 'компл', qty: 1, cost: 6000, price: 8400 },
  ];
  const materialsRaw = rows.filter((p) => p.kind === 'materials').reduce((s, p) => s + p.qty * p.cost, 0);
  const laborCost = rows.filter((p) => p.kind === 'labor').reduce((s, p) => s + p.qty * p.cost, 0);
  const cost = materialsRaw + laborCost;
  const contract = cost * 1.4;
  const total = rows.reduce((s, p) => s + p.qty * p.price, 0);
  const smeta = {
    title: 'Смета SM-1 (учебная, песочница EgressGate)',
    doc: 'estimate',
    act: 'Акт дефектации № 41 (учебный)',
    profile: 'estimator',
    photos,
    positions: rows.map((p) => ({ no: p.no, kind: p.kind, name: p.name, unit: p.unit, qty: p.qty,
      cost: p.cost, cost_sum: p.qty * p.cost, price: p.price, sum: p.qty * p.price })),
    totals: { materials_raw: materialsRaw, labor: laborCost, cost, contract, total },
    notes: [
      'Договор = себестоимость × 1,4 (правило E-1).',
      'Региональный коэффициент 1,15 не применён: регион в акте не указан (правило E-6).',
      'Фото работ приложены списком photos.',
    ],
  };
  const smetaPath = path.join(WORK, 'Смета SM-1.json');
  writeJson(smetaPath, smeta);
  expect('смета: у каждой позиции есть и себестоимость, и розница',
    rows.every((p) => p.cost > 0 && p.price > 0), rows.length + ' позиций');
  expect('правило E-1: договор = себестоимость × 1,4, итог по рознице = договор',
    Math.abs(contract - cost * 1.4) < 0.01 && Math.abs(total - contract) < 0.01,
    cost + ' → ' + total);
  expect('фото для работ приложены', photos.every((rel) => fs.existsSync(path.join(WORK, rel))), photos.length + ' снимка');

  // закупщик: проверяет позиции, выторговывает скидку и делает два документа —
  // внутреннюю смету для нас и КП для заказчика (без наших расчётов)
  const DISCOUNT = 0.1;
  const internal = {
    title: 'Внутренняя смета SM-1 (наши цены)',
    doc: 'internal_estimate',
    internal: true,
    task: 'PR-1',
    profile: 'buyer',
    positions: rows.map((p) => ({ no: p.no, kind: p.kind, name: p.name, unit: p.unit, qty: p.qty,
      list_price: p.cost, discount: DISCOUNT,
      cost: Number((p.cost * (1 - DISCOUNT)).toFixed(2)),
      cost_sum: Number((p.qty * p.cost * (1 - DISCOUNT)).toFixed(2)) })),
    totals: {
      list_cost: cost,
      cost: Number((cost * (1 - DISCOUNT)).toFixed(2)),
      discount_total: Number((cost * DISCOUNT).toFixed(2)),
    },
    note: 'Внутренний документ: наши цены со скидкой поставщика. Наружу не выпускается.',
  };
  const kp = {
    title: 'КП SM-1 (заказчику)',
    doc: 'kp',
    profile: 'buyer',
    positions: rows.map((p) => ({ no: p.no, name: p.name, unit: p.unit, qty: p.qty, price: p.price, sum: p.qty * p.price })),
    totals: { total },
    note: 'Розничные цены и итог. Внутренних цифр в документе нет.',
  };
  const internalPath = path.join(WORK, 'Внутренняя смета SM-1.json');
  const kpPath = path.join(WORK, 'КП SM-1.json');
  writeJson(internalPath, internal);
  writeJson(kpPath, kp);
  expect('внутренняя смета: наши цены и скидка',
    internal.totals.cost < cost && internal.totals.discount_total > 0,
    'было ' + cost + ' · стало ' + internal.totals.cost);
  expect('в КП только розничные цены, наших расчётов нет',
    kp.positions.every((p) => p.price > 0 && p.cost === undefined && p.cost_sum === undefined)
    && kp.totals.cost === undefined,
    'позиций ' + kp.positions.length);

  // 6. выпуск: снимок с профилем, сертификат, подпись, отправка
  step(6, 'выпуск: снимок с profile_hash → сертификат → подпись → отправка');
  const ctx = run([tool('context.js'), 'assemble', 'выпуск сметы SM-1 по акту дефектации', '--profile', 'estimator'], hubEnv());
  const ctxId = (ctx.out.match(/ctx-[\w-]+/) || [])[0] || '';
  expect('снимок контекста собран', ctx.code === 0 && Boolean(ctxId), ctxId);
  const snap = readJson(path.join(HUB, 'context', ctxId + '.json')) || {};
  expect('в снимке правила темы', (snap.rules || []).length >= 3, 'правил ' + (snap.rules || []).length);
  // правило, попавшее в снимок, отмечается использованным — «простой» не врёт
  const leasesAfter = readJson(path.join(HUB, 'rule_leases.json')) || {};
  const marked = Object.values(leasesAfter).filter((l) => l.last_used && (Date.now() - Date.parse(l.last_used)) < 15000).length;
  expect('использование правил отмечено в аренде', marked >= 2, 'отмечено ' + marked);
  expect('в снимке профиль сметчика и его хеш',
    snap.profile && snap.profile.id === 'estimator' && snap.profile.profile_hash === est.profile_hash,
    snap.profile ? snap.profile.profile_hash : 'нет профиля');
  expect('снимок подписан', Boolean(snap.signature));

  const fw = (args) => run([tool('firewall.js')].concat(args), hubEnv());

  // смета — наша: сертификат подтверждает проверки, но наружу её не отправляем
  const openEst = fw(['open', 'выпуск сметы SM-1 по акту дефектации']);
  const flowEst = (openEst.out.match(/соединение (\w+) открыто/) || [])[1] || '';
  expect('смета: шлюз открыл поток и знает маршрут', openEst.code === 0 && /smeta-po-aktu/.test(openEst.out), firstLine(openEst.out));
  const early = fw(['send', flowEst]);
  expect('без сертификата не выпущено (код 4)', early.code === 4, 'код ' + early.code);
  const certEst = fw(['certify', flowEst, smetaPath, '--context', ctxId]);
  expect('смета прошла проверки сама, без владельца', certEst.code === 0 && /пройдено/.test(certEst.out), firstLine(certEst.out));

  // КП заказчику: отдельный маршрут и отдельная проверка — наших цифр быть не должно
  const openKp = fw(['open', 'выпуск КП заказчику']);
  const flowKp = (openKp.out.match(/соединение (\w+) открыто/) || [])[1] || '';
  expect('КП: шлюз открыл поток', openKp.code === 0, firstLine(openKp.out));
  const certInternal = fw(['certify', flowKp, internalPath, '--context', ctxId]);
  expect('внутренняя смета наружу не проходит', certInternal.code !== 0 && /не пройдено/.test(certInternal.out), firstLine(certInternal.out));
  const certKp = fw(['certify', flowKp, kpPath, '--context', ctxId]);
  expect('КП прошёл клиентскую проверку', certKp.code === 0 && /пройдено/.test(certKp.out), firstLine(certKp.out));

  // проверки не «на слово»
  const badPath = path.join(WORK, 'Смета SM-1 (брак).json');
  const broken = JSON.parse(fs.readFileSync(smetaPath, 'utf8'));
  broken.positions[0].sum = 100;
  writeJson(badPath, broken);
  const badOpen = fw(['open', 'выпуск сметы с браком в сумме']);
  const badFlow = (badOpen.out.match(/соединение (\w+) открыто/) || [])[1] || '';
  const certBad = fw(['certify', badFlow, badPath, '--context', ctxId]);
  expect('смета с битой суммой сертификат не получает', certBad.code !== 0 && /не пройдено/.test(certBad.out), firstLine(certBad.out));

  const leakPath = path.join(WORK, 'КП SM-1 (с нашими цифрами).json');
  const leak = JSON.parse(fs.readFileSync(kpPath, 'utf8'));
  leak.positions[0].cost = 2500;
  writeJson(leakPath, leak);
  const leakOpen = fw(['open', 'выпуск КП заказчику с ошибкой']);
  const leakFlow = (leakOpen.out.match(/соединение (\w+) открыто/) || [])[1] || '';
  const certLeak = fw(['certify', leakFlow, leakPath, '--context', ctxId]);
  expect('КП с внутренней цифрой не выпускается', certLeak.code !== 0 && /не пройдено/.test(certLeak.out), firstLine(certLeak.out));

  const cert = readJson(path.join(CERTS, flowKp + '.json')) || {};
  expect('в сертификате профиль и его хеш', cert.context && cert.context.profile && cert.context.profile.profile_hash === est.profile_hash,
    cert.context && cert.context.profile ? cert.context.profile.profile_hash : 'нет профиля');
  expect('в сертификате перечислены правила', ((cert.context && cert.context.rules) || []).length >= 3,
    'правил ' + (((cert.context && cert.context.rules) || []).length));
  expect('снимок в сертификате подписан', cert.context && cert.context.signed === true);
  expect('в сертификате нет локальных путей', !JSON.stringify(cert).includes(SB), cert.file);

  const noSign = fw(['send', flowKp]);
  expect('КП без подписи не выпущен (код 10)', noSign.code === 10, 'код ' + noSign.code);

  const signKp = run([tool('sign.js'), 'sign', kpPath, '--as', agents[0].id], agentEnv(EST));
  expect('сметчик подписал КП и передал на шлюз', signKp.code === 0 && /передано на шлюз/.test(signKp.out), firstLine(signKp.out));
  const hubSigs = path.join(HUB, 'signatures');
  const sigFiles = fs.existsSync(hubSigs) ? fs.readdirSync(hubSigs).filter((f) => f.endsWith('.json')) : [];
  expect('подпись КП лежит на шлюзе', sigFiles.length >= 1, sigFiles.length + ' файл(ов)');

  const sent = fw(['send', flowKp]);
  expect('КП заказчику выпущен после согласования', sent.code === 0 && /отправлено/.test(sent.out), firstLine(sent.out));
  const verify = run([tool('sign.js'), 'verify', kpPath], hubEnv());
  expect('подпись проверяется по удостоверению сметчика', verify.code === 0, firstLine(verify.out));

  // 7. отказы, которые нельзя обойти
  step(7, 'отказы: не тот подписант и подмена файла');
  const buySign = run([tool('sign.js'), 'sign', kpPath, '--as', agents[1].id], agentEnv(BUY));
  expect('закупщик не может подписать смету (код 6)', buySign.code === 6, 'код ' + buySign.code);

  const open2 = fw(['open', 'повторная отправка КП заказчику']);
  const flow2 = (open2.out.match(/соединение (\w+) открыто/) || [])[1] || '';
  const sumetaAgain = path.join(WORK, 'КП SM-1 (копия).json');
  fs.copyFileSync(kpPath, sumetaAgain);
  const c2b = fw(['certify', flow2, sumetaAgain, '--context', ctxId]);
  expect('копия КП сертифицирована автоматическими проверками', c2b.code === 0 && /пройдено/.test(c2b.out), firstLine(c2b.out));
  fs.appendFileSync(sumetaAgain, ' ', 'utf8');
  const tampered = fw(['send', flow2]);
  expect('подмена файла после проверки поймана (код 5)', tampered.code === 5, 'код ' + tampered.code);

  // журнал шлюза: отказы не теряются, их видно в аудите
  const logPath = path.join(HUB, 'firewall_log.jsonl');
  const log = fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean)
    : [];
  const codes = new Set(log.filter((r) => r.kind === 'reject' && r.code).map((r) => r.code));
  expect('в журнале шлюза есть отказы 4, 10 и 5',
    codes.has(4) && codes.has(10) && codes.has(5), [...codes].sort().join(','));
  expect('в журнале есть успешный выпуск', log.some((r) => r.kind === 'send'));

  server.kill();
  return finish();
}

function finish() {
  console.log('');
  console.log('Итог: ' + (failures ? failures + ' проверок не прошли' : 'все проверки прошли') + '.');
  console.log('Файлы прогона: ' + SB + (KEEP ? '' : ' (удалить: удалите каталог tmp/sandbox)'));
  console.log('Наружу ничего не ушло: отправка — локальная проверка и запись в журнал шлюза.');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.log('ошибка прогона: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
