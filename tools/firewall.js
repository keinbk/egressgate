// «Фаервол агента»: типы потока, conntrack и сертификаты.
//
//   node tools/firewall.js classify "текст сообщения"      определить тип потока
//   node tools/firewall.js open "смета: объект А, корпус 1"   открыть соединение (вернёт id)
//   node tools/firewall.js ask <id> "вопрос"                задать вопрос владельцу (TCP)
//   node tools/firewall.js answer <id> "ответ"              получить ответ
//   node tools/firewall.js certify <id> "файл.xlsx" [--producer <узел> [--lease <задача> --gen N] [--input <файл>]]
//   node tools/firewall.js send <id>                        попытка отдать результат
//   node tools/firewall.js reject <id> "причина"            вернуть в работу
//   node tools/firewall.js status                           таблица соединений
//   node tools/firewall.js route "смета"                    куда маршрутизируется запрос
//
// Смысл: TCP — важное, без ответа не двигаемся; UDP — объёмное, ошибка допустима;
// ICMP — служебное. Наружу (send) уходит только то, у чего есть сертификат.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const signing = require('./lib/signing');
const atomic = require('./lib/atomic');
const { splitCommand } = require('./lib/argv');
const router = require('./router');
const policy = require('./policy');
const delivery = require('./delivery');

const ROOT = path.join(__dirname, '..');
// каталоги можно переопределить: тесты работают во временном каталоге и не трогают настоящие
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const STATE = path.join(DATA, 'conntrack.json');
const CERT_DIR = process.env.EGRESSGATE_CERTS ? String(process.env.EGRESSGATE_CERTS) : path.join(ROOT, 'certs');
const LOG = path.join(DATA, 'firewall_log.jsonl');
const APPROVALS = path.join(DATA, 'approvals.json');
const APPROVAL_TTL_MIN = 15;
const CERT_TTL_HOURS = 24;

// Битое состояние — стоп для всех пишущих команд: иначе первая же запись затрёт историю
// соединений (аудит 13.12.2026, #134: «битое превращалось в пустое»).
function loadState() {
  if (!fs.existsSync(STATE)) return { flows: [], seq: 0 };
  let s;
  try {
    s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch (e) {
    return { flows: [], seq: 0, broken: 'состояние не читается: ' + String(e.message).slice(0, 60) };
  }
  if (!s || typeof s !== 'object' || Array.isArray(s) || !Array.isArray(s.flows)) {
    return { flows: [], seq: 0, broken: 'состояние испорчено: нет списка соединений' };
  }
  return s;
}
function saveState(s) {
  atomic.writeJsonAtomic(STATE, s);
}

// После успешного сертификата появляется только кандидат в память: verified он
// станет лишь после подписанного подтверждения владельца (memory_candidate.js).
// Ошибка записи кандидата не должна отменять уже выданный сертификат.
function rememberCertificate(cert, flow) {
  try {
    const id = 'mc-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');
    const tags = ['сертификат'];
    if (flow && flow.cls === 'tcp') tags.push('выпуск');
    const event = {
      type: 'candidate', id, at: new Date().toISOString(),
      title: String(cert.task || (flow && flow.task) || 'Сертификат ' + cert.id).slice(0, 160),
      text: 'Сертификат ' + cert.id + ': ' + cert.verdict + '; файл ' + cert.file + '; проверок ' + cert.checks.length,
      tags, source: 'certificate:' + cert.id, source_file: '', sha256: cert.hash || '',
      certificate: cert.id, context: cert.context && cert.context.id ? cert.context.id : null,
      created_by: 'firewall', status: 'pending',
    };
    fs.mkdirSync(DATA, { recursive: true });
    fs.appendFileSync(path.join(DATA, 'memory_candidates.jsonl'), JSON.stringify(event) + '\n', 'utf8');
  } catch (e) {
    try { logEvent('memory_candidate_error', flow, { error: String(e.message).slice(0, 80) }); } catch (e2) {}
  }
}
function routeFor(text) {
  // один источник маршрутов: tools/router.js (данные — data/routes.json)
  const d = router.decide(text);
  return { id: d.id, skill: d.skill, checks: d.checks, address: d.address, stream: d.stream, doc_type: d.doc_type || '', matched: d.matched, snapshot: Boolean(d.snapshot) };
}
function now() {
  return new Date().toISOString().replace('T', ' ').slice(0, 16);
}


// Снимок контекста: на каких правилах и знаниях готовилась задача.
// Явный снимок (--context id) — точная привязка. Проверяем его подпись: переписанный
// снимок не должен попасть в сертификат.
function loadContext(ctxId) {
  // тот же каталог данных, что у context.js: data/context (или EGRESSGATE_DATA)
  const dir = path.join(DATA, 'context');
  const name = ctxId ? path.basename(String(ctxId)).replace(/\.json$/, '') : 'latest';
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'));
  } catch (e) {
    return ctxId ? { error: 'нет снимка контекста: ' + ctxId } : null;
  }
  const body = { ...snap };
  const sig = body.signature;
  delete body.signature;
  let sigOk = false;
  try { sigOk = Boolean(sig) && signing.verify(body, sig); } catch (e) { sigOk = false; }
  return {
    exact: Boolean(ctxId),
    id: snap.id,
    task: snap.task,
    context_sha256: snap.context_sha256,
    at: snap.at,
    rules: (snap.rules || []).map((r) => r.id),
    knowledge: (snap.knowledge || []).map((k) => k.id + ' v' + k.version),
    // профиль, под которым готовили задачу: сертификат должен показывать,
    // чьи коэффициенты и поставщики участвовали в расчёте
    profile: snap.profile || null,
    blocking: Boolean(snap.blocking),
    conflicts: snap.conflicts || [],
    signed: sigOk,
  };
}

function sha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (e) {
    return '';
  }
}

function logEvent(kind, flow, extra) {
  const rec = JSON.stringify({
    at: new Date().toISOString().replace('T', ' ').slice(0, 19),
    kind, id: flow ? flow.id : '', task: flow ? String(flow.task).slice(0, 80) : '',
    cls: flow ? flow.cls : '', ...(extra || {}),
  }) + '\n';
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, rec, 'utf8');
  } catch (e) {
    // молчать нельзя: сначала пробуем запасной файл рядом, потом говорим вслух
    try {
      const alt = LOG + '.failed';
      fs.appendFileSync(alt, rec, 'utf8');
    } catch (e2) {
      try { process.stderr.write('аудит не записан: ' + String(e.message).slice(0, 120) + '\n'); } catch (e3) {}
    }
  }
}

// Опасные действия: один список на весь проект (tools/lib/danger.js).
// Раньше здесь и в exec.js были разные списки, и обход зависел от того,
// каким инструментом выполняют команду.
const danger = require('./lib/danger');
const approvalsLib = require('./lib/approvals');
const ids = require('./lib/identities');
const lock = require('./lib/lock');

function aclVerdict(cmd) {
  const v = danger.verdict(cmd);
  if (v.verdict === 'never') return { allow: false, never: true, reason: v.what };
  if (v.verdict === 'approval') return { allow: false, reason: v.what };
  return { allow: true, reason: '' };
}

// Подтверждение команды проверяется подписью владельца в момент применения:
// правка approvals.json без ключа владельца не сработает.
function resolveApprover(actor) {
  const a = loadApprover(actor);
  if (!a.ok) return { ok: false, why: a.why };
  return { ok: true, rec: a.rec };
}

function matchApproval(cmd) {
  return approvalsLib.match(APPROVALS, cmd, resolveApprover);
}

// --- классификация входящего сообщения -------------------------------
function classify(text) {
  // один классификатор на проект: tools/router.js
  const r = router.classify(text);
  return { cls: r.cls, why: r.why };
}
// --- таблица соединений ----------------------------------------------
function find(st, id) {
  return (st.flows || []).find((f) => String(f.id) === String(id));
}

// Действующее удостоверение: одна проверка на весь проект (tools/lib/identities.js).
function loadActor(actor) {
  const a = ids.loadChecked(actor);
  if (!a.ok) return { ok: false, why: a.why };
  return { ok: true, rec: a.rec };
}

// Право danger:approve обязательно: подтверждать опасное может только владелец роли.
function loadApprover(actor) {
  const a = loadActor(actor);
  if (!a.ok) return a;
  if (!ids.hasRight(a.rec, 'danger:approve')) {
    return { ok: false, why: 'у ' + a.rec.name + ' нет права danger:approve' };
  }
  return a;
}

// Подтверждение — подписанная запись на конкретную операцию, а не флаг в файле.
function verifyProof(rec, message, proof) {
  try {
    const key = crypto.createPublicKey(rec.pubkey);
    return crypto.verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(String(proof || ''), 'base64'));
  } catch (e) {
    return false;
  }
}

// Происхождение артефакта: кто его произвёл и по какой аренде.
//
// Ключ узла подтверждает личность, но не правильность результата. Поэтому
// производитель записывается в сертификат отдельным полем producer и входит в
// подпись: по сертификату видно, что файл произвёл узел gen-1 по аренде задачи T1
// поколения 2 от входа с хешем X. Проверка результата (checks) остаётся отдельным,
// независимым доказательством — доверие и исполнение не смешиваются.
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function resolveProducer(opts) {
  const node = String((opts && opts.node) || '').trim();
  if (!node) return { producer: null };

  const w = readJson(path.join(DATA, 'workers.json'), { workers: [] });
  const workers = Array.isArray(w) ? w : (Array.isArray(w.workers) ? w.workers : []);
  const worker = workers.find((x) => x.id === node) || null;

  const identChecked = ids.loadChecked(node);
  const ident = identChecked.ok ? identChecked.rec : null;
  if (!worker && !ident) {
    return { refused: 'производитель «' + node + '» неизвестен: нет ни работника в workers.json, ни действующего удостоверения' };
  }

  const producer = { node, kind: worker ? 'worker' : 'identity', at: new Date().toISOString().replace('T', ' ').slice(0, 16) };
  if (worker) {
    producer.profile = worker.profile_id || '';
    producer.capabilities = worker.capabilities || [];
  }
  if (ident) {
    producer.role = ident.role || '';
    producer.identity = ident.id;
  }

  // аренда: без живой аренды именно этого узла происхождение не подтверждается
  const leaseId = String((opts && opts.lease) || '').trim();
  if (leaseId) {
    const t = readJson(path.join(DATA, 'tasks.json'), { tasks: [] });
    const tasks = Array.isArray(t) ? t : (Array.isArray(t.tasks) ? t.tasks : []);
    const task = tasks.find((x) => x.task_id === leaseId);
    if (!task) return { refused: 'аренды «' + leaseId + '» нет — происхождение не подтверждается' };
    if (task.status !== 'claimed') return { refused: 'задача «' + leaseId + '» не в аренде (' + task.status + ') — производитель её не держал' };
    if (task.lease_owner !== node) return { refused: 'аренда «' + leaseId + '» у «' + task.lease_owner + '», а не у «' + node + '»' };
    if (task.lease_expires_at && new Date(task.lease_expires_at).getTime() <= Date.now()) {
      return { refused: 'аренда «' + leaseId + '» истекла — результат не принимаю, возьмите задачу заново' };
    }
    const gen = Number(opts.gen);
    if (!Number.isFinite(gen)) return { refused: 'с --lease нужен --gen: поколение аренды (task_lease.js show)' };
    if (gen !== Number(task.lease_gen || 0)) {
      return { refused: 'поколение аренды не совпадает: у задачи ' + Number(task.lease_gen || 0) + ', передано ' + gen + ' — аренду перехватили' };
    }
    producer.lease = { task_id: task.task_id, gen, owner: task.lease_owner, expires: task.lease_expires_at };
  } else if (opts && String(opts.gen || '') !== '') {
    return { refused: '--gen без --lease ничего не доказывает: укажите задачу' };
  }

  // вход: чем задача была накормлена — хеш входа связывает артефакт с исходником
  const inputFile = String((opts && opts.input) || '').trim();
  if (inputFile) {
    const h = sha256(inputFile);
    if (!h) return { refused: 'входной файл не читается: ' + path.basename(inputFile) + ' — связь с исходником не доказать' };
    producer.input = { file: path.basename(inputFile), sha256: h };
  }
  return { producer };
}

function certify(st, flow, target, ctxId, producer, recipient) {
  // Запрет политики и отклонённое соединение не оживают: сертификат не выдаём.
  // Раньше certify проходил после deny/reject и перезаписывал состояние rejected
  // на certified — запрет политики переставал действовать (аудит 0.79.0, дыра 1).
  if (flow.policy && flow.policy.verdict === 'deny') {
    return { refused: 'политика запрещает операцию — сертификат не выдаётся' };
  }
  if (flow.state === 'rejected') {
    return { refused: 'соединение ' + flow.id + ' отклонено — сертификат не выдаётся; открой новое соединение' };
  }
  if (flow.state === 'sent') {
    return { refused: 'соединение ' + flow.id + ' уже выпущено — повторно сертифицировать нельзя' };
  }
  // одобрение обязательно и должно быть подписанным: флага approved недостаточно
  if (flow.policy && flow.policy.verdict === 'approval') {
    const ap = flow.approval || null;
    if (!ap) return { refused: 'нужно подтверждение владельца: approve-flow ' + flow.id + ' --as <id> --proof <base64>' };
    const a = loadApprover(ap.actor);
    if (!a.ok) return { refused: 'подтверждение недействительно: ' + a.why };
    const msg = 'approve-flow:' + flow.id;
    if (ap.message !== msg || !verifyProof(a.rec, msg, ap.proof)) {
      return { refused: 'подпись подтверждения не сходится — операцию подтвердили не тем ключом' };
    }
  }
  // привязка к снимку: плохой или неподписанный снимок — не сертифицируем
  let snap = loadContext(ctxId);
  if (ctxId && snap && snap.error) return { refused: snap.error };
  if (ctxId && snap && snap.signed === false) return { refused: 'подпись снимка контекста не сходится — снимок правили' };
  if (snap && snap.blocking) return { refused: 'в контексте неразрешённый конфликт памяти одного уровня — нужен владелец' };
  // критичный маршрут без подписанного снимка не сертифицируем: нечем доказать, на чём решили
  if (flow.snapshot_required) {
    if (!snap || snap.error || snap.signed !== true) {
      return { refused: 'маршрут требует подписанный снимок контекста: context.js assemble "<задача>" и certify --context <id>' };
    }
  }
  // автоматический снимок с плохой подписью не подставляем: лучше без ссылки, чем с фальшивой
  if (!ctxId && snap && snap.signed === false) snap = null;
  const id = flow.id;
  const date = now();
  const checks = [];
  let ok = true;

  // Порядок доказательства (аудит 13.12.2026, дыра «проверяли одно, подписали другое»):
  //   1) хеш файла ДО проверок;
  //   2) проверки — на копии рядом с оригиналом (проверяющие скрипты ищут акт и фото
  //      в той же папке, а сам файл во время проверок не трогаем);
  //   3) повторный хеш копии и оригинала ДОЛЖЕН совпасть с первым — иначе файл
  //      менялся, и сертификат на такой хеш ничего не доказывает.
  const targetHash = sha256(target);
  if (!targetHash) {
    return { refused: 'файл не читается: ' + path.basename(String(target || '')) + ' — проверять нечего' };
  }
  const tmpPath = path.join(path.dirname(path.resolve(target)),
    '.certify-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + path.extname(target));
  try {
    fs.copyFileSync(target, tmpPath);
  } catch (e) {
    return { refused: 'не удалось сделать копию для проверки: ' + String(e.message).slice(0, 60) + ' — сертификат не выдаю' };
  }
  const checkFile = tmpPath; // проверки видят копию, сертификат получает хеш оригинала
  const dropCopy = () => { try { fs.rmSync(tmpPath, { force: true }); } catch (e) {} };

  if (sha256(tmpPath) !== targetHash) {
    dropCopy();
    return { refused: 'файл менялся во время копирования — прогоните certify ещё раз' };
  }

  for (const check of flow.required || []) {
    // проверка — либо внешняя команда ("command:node tools/checks/x.js"),
    // либо файл tools/checks/<имя>.js, иначе считается ручной
    try {
      // Проверка — либо внешняя команда ("command:node tools/checks/x.js"),
      // либо файл tools/checks/<имя>.js, иначе считается ручной.
      // Запуск без шелла: команда делится на аргументы, путь к файлу — отдельный
      // аргумент, а не кусок строки (shell: true позволял выполнить имя файла).
      // Имя проверки приходит из состояния: без нормализации «../../x» увело бы
      // путь из tools/checks наружу. Небезопасное имя — просто ручная проверка.
      const checkName = String(check);
      const safeName = /^[\w.-]+$/.test(checkName) ? checkName : '';
      let argv = null;
      if (checkName.startsWith('command:')) {
        argv = splitCommand(checkName.slice(8));
      } else if (safeName && fs.existsSync(path.join(__dirname, 'checks', safeName + '.js'))) {
        argv = [process.execPath, path.join(__dirname, 'checks', safeName + '.js'), String(checkFile)];
      }
      if (argv && argv.length && argv[0] === 'node') argv[0] = process.execPath;
      if (!argv || !argv.length) {
        // ручная проверка без подписанного waive — незавершённая, сертификат не выдаём
        const w = (flow.waivers || {})[check];
        if (w) {
          const a = loadApprover(w.actor);
          const msg = 'waive:' + flow.id + ':' + check;
          if (a.ok && w.message === msg && verifyProof(a.rec, msg, w.proof)) {
            checks.push({ check, pass: 'waived', note: 'waived: ' + a.rec.name });
            continue;
          }
        }
        checks.push({ check, pass: 'pending', note: 'ручная проверка не выполнена: нужен waive с подписью' });
        ok = false;
        continue;
      }
      const out = execFileSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 120000 });
      const good = !/\bFAIL\b|❌/i.test(out);
      checks.push({ check, pass: good, note: good ? 'ok' : 'failed' });
      ok = ok && good;
    } catch (e) {
      checks.push({ check, pass: false, note: String(e.message).slice(0, 120) });
      ok = false;
    }
  }
  // Ни одной проверки — это не «пройдено»: сертификат без проверок ничего не
  // доказывает. Вердикт «без проверок» виден в сертификате, а send его не примет.
  // Раньше неопознанная задача («привет») получала подписанный сертификат с нулём
  // проверок и уходила наружу.
  const noChecks = checks.length === 0;
  if (noChecks) {
    checks.push({ check: 'маршрут', pass: false, note: 'проверок нет: маршрут не определён или пуст — нужен ручной разбор' });
    ok = false;
  }
  // Повторный хеш после проверок: проверка могла изменить копию, а пользователь —
  // сам файл. В обоих случаях подписывать прежний хеш нельзя.
  const copyHashAfter = sha256(tmpPath);
  const targetHashAfter = sha256(target);
  dropCopy();
  if (!copyHashAfter || copyHashAfter !== targetHash) {
    return { refused: 'проверка изменила файл — результат проверки не относится к подписываемому файлу, прогоните certify заново' };
  }
  if (!targetHashAfter || targetHashAfter !== targetHash) {
    return { refused: 'файл изменился во время проверки (хеш не совпал) — прогоните certify заново' };
  }

  const cert = {
    // тег типа документа (аудит 13.12.2026, #135): подпись под сертификатом нельзя
    // предъявить как подпись под другим документом
    type: 'certificate',
    id,
    task: flow.task,
    // наружу (в сертификат) уходит только имя файла: абсолютный путь — это
    // информация о нашей машине, ей не место в доказательстве для клиента
    file: path.basename(target),
    hash: targetHash,
    date,
    created: new Date().toISOString(),
    ttl_hours: CERT_TTL_HOURS,
    checks,
    verdict: ok ? 'пройдено' : (noChecks ? 'без проверок' : 'не пройдено'),
    // снимок контекста входит в подпись: доказательство связано с сертификатом
    context: snap || null,
    // производитель (если назван) входит в подпись тем же порядком: узел, аренда, вход
    ...(producer ? { producer } : {}),
    // получатель (аудит 13.12.2026, #137): если назван при certify, входит в подпись,
    // и send проверит, что выпуск идёт именно ему. Доставка — отдельный адаптер, но
    // без совпадения получателя send не пропускает.
    ...(recipient ? { recipient: String(recipient) } : {}),
  };
  if (cert.context && cert.context.error) return { refused: cert.context.error };
  // подпись обязательна: сертификата без действительной подписи не существует
  try {
    cert.key_fingerprint = signing.fingerprint();
    cert.signature = signing.sign(cert);
  } catch (e) {
    return { refused: 'не удалось подписать сертификат: ' + String(e.message).slice(0, 80) + ' — сертификат не выдан' };
  }
  if (!cert.signature || !signing.verify(cert, cert.signature)) {
    return { refused: 'подпись сертификата не проверяется — сертификат не выдан' };
  }
  fs.mkdirSync(CERT_DIR, { recursive: true });
  fs.writeFileSync(path.join(CERT_DIR, id + '.json'), JSON.stringify(cert, null, 1), 'utf8');
  // путь нужен на send, чтобы проверить хеш после проверки; в сертификат он не идёт
  // состояние потока двигается вместе с вердиктом: send принимает только certified,
  // иначе «сертификат не пройден» можно обойти повторной отправкой
  flow.state = ok ? 'certified' : 'failed';
  flow.file = target;
  flow.certificate = path.join('certs', id + '.json');
  flow.verdict = ok ? 'certified' : 'failed';
  if (ok) rememberCertificate(cert, flow);
  saveState(st);
  return cert;
}

// --- команды ---------------------------------------------------------
const [cmd, ...rest] = process.argv.slice(2);

// Один писатель состояния за раз: 20 параллельных open раньше записывали
// 5 потоков из 20 — остальные терялись. Замок снимается на любом выходе.
const MUTATING = new Set(['open', 'ask', 'answer', 'certify', 'send', 'reject', 'approve-flow', 'waive', 'approve', 'acl']);
if (MUTATING.has(String(cmd || ''))) {
  const held = lock.acquire(DATA, 'state', { waitMs: 15000, staleMs: 20000 });
  if (!held.ok) {
    console.log('❌ состояние занято другим процессом (' + (held.why || 'замок') + ') — повторите');
    process.exit(6);
  }
  process.on('exit', () => held.release());
}

const st = loadState();

// Битое состояние: пишущие команды не запускаем, иначе история соединений затрётся пустотой
if (st.broken && MUTATING.has(String(cmd || ''))) {
  console.log('❌ ОТКАЗ: состояние соединений повреждено — ' + st.broken);
  console.log('   почини data/conntrack.json или восстанови из бэкапа: перезаписывать историю не буду');
  process.exit(14);
}
if (st.broken && (!cmd || cmd === 'status')) {
  console.log('⚠️ состояние соединений повреждено — ' + st.broken);
  console.log('   пишущие команды откажутся работать, пока файл не починен (код 14)');
}

if (!cmd || cmd === 'status') {
  if (!st.flows.length) {
    console.log('соединений нет');
  } else {
    console.log('id   состояние         тип   задача');
    for (const f of st.flows.slice(-15)) {
      console.log([String(f.id).padEnd(4), String(f.state).padEnd(18), String(f.cls).toUpperCase().padEnd(5), String(f.task).slice(0, 46)].join(' '));
    }
  }
  process.exit(0);
}

if (cmd === 'classify') {
  const r = classify(rest.join(' '));
  console.log('тип потока: ' + r.cls.toUpperCase());
  r.why.forEach((w) => console.log('  · ' + w));
  if (r.cls === 'tcp') console.log('\nправило: не отдаю результат, пока не закрыты вопросы и нет сертификата');
  if (r.cls === 'udp') console.log('\nправило: отвечаю без сертификата, ошибка допустима, если смысл цел');
  process.exit(0);
}

if (cmd === 'route') {
  const d = routeFor(rest.join(' '));
  if (!d.matched) {
    console.log('маршрут не найден — работаю по общим правилам');
    process.exit(0);
  }
  console.log('маршрут: ' + d.id);
  console.log('  навык: ' + d.skill);
  console.log('  проверки: ' + (d.checks || []).join(', '));
  process.exit(0);
}

if (cmd === 'dns') {
  const q = rest.join(' ').toLowerCase();
  let idx = {};
  try {
    idx = JSON.parse(fs.readFileSync(path.join(DATA, 'addr_index.json'), 'utf8'));
  } catch (e) {}
  const hits = Object.entries(idx).filter(([name]) => name.toLowerCase().includes(q));
  if (!hits.length) {
    console.log('имя не найдено: ' + q);
    process.exit(1);
  }
  for (const [name, addr] of hits) console.log(addr.padEnd(16) + ' ' + name);
  process.exit(0);
}

if (cmd === 'acl') {
  // --as <id>: проверить, что действует именно этот человек и у него есть право
  const asIdx = rest.indexOf('--as');
  let actor = '';
  if (asIdx >= 0) {
    actor = rest[asIdx + 1] || '';
    rest.splice(asIdx, 2);
  }
  const c = rest.join(' ');
  if (actor) {
    const a = ids.loadChecked(actor);
    if (!a.ok) {
      console.log('ОТКАЗ: удостоверение ' + actor + ' не действует — ' + a.why);
      process.exit(9);
    }
    const rec = a.rec;
    if (!ids.hasRight(rec, 'danger:approve')) {
      console.log('ОТКАЗ: у ' + rec.name + ' нет права danger:approve');
      process.exit(9);
    }
    console.log('действует: ' + rec.name + ' (' + rec.role + ')');
  }
  const v = aclVerdict(c);
  if (v.allow) {
    console.log('РАЗРЕШЕНО: ' + c);
    process.exit(0);
  }
  if (v.never) {
    console.log('ЗАПРЕЩЕНО НАВСЕГДА: ' + v.reason + ' — подтверждение не помогает');
    process.exit(8);
  }
  const ap = matchApproval(c);
  if (ap.ok) {
    const rec = ap.rec;
    console.log('РАЗРЕШЕНО владельцем в ' + (rec.at_local || String(rec.at).slice(11, 16)) + ': «' + (rec.comment || 'без комментария') + '»' + (ap.by && ap.by.name ? ' · ' + ap.by.name : ''));
    process.exit(0);
  }
  if (ap.why) {
    console.log('ОТКАЗ: ' + ap.why + ' — подтверждение не принимаю');
    process.exit(7);
  }
  console.log('НУЖНО ПОДТВЕРЖДЕНИЕ: ' + v.reason);
  console.log('подтверждение подписывает владелец:');
  console.log('  firewall.js approve "<команда>" --as <id> --proof <base64> --ts <мс или ISO> --comment "что он сказал"');
  console.log('  доказательство: подписать строку approve:<команда>:<ts>');
  process.exit(7);
}

if (cmd === 'approve-flow') {
  const flow = find(st, rest[0]);
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  const comment = (() => { const i = rest.indexOf('--comment'); return i >= 0 ? rest[i + 1] : ''; })();
  const asIdx = rest.indexOf('--as');
  const actor = asIdx >= 0 ? rest[asIdx + 1] : '';
  const prIdx = rest.indexOf('--proof');
  const proof = prIdx >= 0 ? rest[prIdx + 1] : '';
  // причина обязательна: «подтверждаю» без объяснения — это не решение владельца
  if (flow.policy && flow.policy.verdict === 'approval' && !comment) {
    console.log('❌ подтверждение без причины не принимаю: добавь --comment "почему можно"');
    process.exit(2);
  }
  if (!actor || !proof) {
    console.log('❌ подтверждение должно быть подписано владельцем:');
    console.log('   node tools/firewall.js approve-flow ' + flow.id + ' --as <id> --proof <base64> --comment "почему можно"');
    console.log('   доказательство: identity.js challenge <id> → подпишите строку своим ключом');
    process.exit(6);
  }
  const a = loadApprover(actor);
  if (!a.ok) { console.log('ОТКАЗ: ' + a.why); process.exit(9); }
  const msg = 'approve-flow:' + flow.id;
  if (!verifyProof(a.rec, msg, proof)) {
    console.log('ОТКАЗ: подпись не сходится — это не подтверждение владельца');
    process.exit(6);
  }
  flow.approved = true;
  flow.approved_at = now();
  flow.approved_comment = String(comment || '').slice(0, 200);
  flow.approval = { actor, at: now(), comment: flow.approved_comment, proof, message: msg };
  flow.state = 'approved';
  saveState(st);
  logEvent('approve', flow, { comment: flow.approved_comment, actor });
  console.log('подтверждено: ' + flow.id + ' · ' + a.rec.name + (flow.approved_comment ? ' · ' + flow.approved_comment : ''));
  console.log('дальше: certify ' + flow.id + ' "<файл>"');
  process.exit(0);
}

if (cmd === 'waive') {
  // снятие ручной проверки: только владелец и только подписью, на конкретную проверку
  const flow = find(st, rest[0]);
  const check = rest[1] || '';
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  if (!check) { console.log('нужно: waive <flow> <проверка> --as <id> --proof <base64>'); process.exit(2); }
  const asIdx = rest.indexOf('--as');
  const actor = asIdx >= 0 ? rest[asIdx + 1] : '';
  const prIdx = rest.indexOf('--proof');
  const proof = prIdx >= 0 ? rest[prIdx + 1] : '';
  if (!actor || !proof) { console.log('❌ waive тоже требует подписи: --as <id> --proof <base64>'); process.exit(6); }
  const a = loadApprover(actor);
  if (!a.ok) { console.log('ОТКАЗ: ' + a.why); process.exit(9); }
  const msg = 'waive:' + flow.id + ':' + check;
  if (!verifyProof(a.rec, msg, proof)) { console.log('ОТКАЗ: подпись waive не сходится'); process.exit(6); }
  flow.waivers = flow.waivers || {};
  flow.waivers[check] = { actor, at: now(), proof, message: msg };
  saveState(st);
  logEvent('waive', flow, { check, actor });
  console.log('проверка снята: ' + check + ' · ' + a.rec.name);
  process.exit(0);
}

if (cmd === 'approve') {
  // Подтверждение — решение владельца, а не запись в файле: нужна личность,
  // подпись на конкретную команду и время (ts), причина. Целостность файла
  // подтверждений закрыта подписью системы. При ключе владельца у агента это
  // барьер против ошибок, а не против намеренной подмены агентом (SECURITY.md).
  const val = (name) => { const i = rest.indexOf(name); return i >= 0 ? (rest[i + 1] || '') : ''; };
  const comment = val('--comment');
  const actor = val('--as');
  const proof = val('--proof');
  const tsRaw = val('--ts');
  const args = rest.slice();
  for (const flagName of ['--comment', '--as', '--proof', '--ts']) {
    const i = args.indexOf(flagName);
    if (i >= 0) args.splice(i, 2);
  }
  const c = args.join(' ').trim();
  if (!c) {
    console.log('нужно: approve "<команда>" --as <id> --proof <base64> --ts <мс или ISO> --comment "ответ владельца"');
    process.exit(2);
  }
  if (!actor || !proof) {
    console.log('❌ подтверждение подписывает владелец, а не агент:');
    console.log('   firewall.js approve "<команда>" --as <id> --proof <base64> --ts <мс или ISO> --comment "что он сказал"');
    console.log('   доказательство: подписать строку approve:<команда>:<ts>, ts то же, что в --ts');
    process.exit(6);
  }
  if (!String(comment).trim()) {
    console.log('❌ подтверждение без причины не принимаю: добавь --comment "почему можно"');
    process.exit(2);
  }
  const ts = /^\d+$/.test(String(tsRaw).trim()) ? Number(tsRaw) : Date.parse(String(tsRaw));
  if (!Number.isFinite(ts) || ts <= 0) {
    console.log('❌ нужно время подписи --ts <миллисекунды или ISO-время>: без него подпись не привязать ко времени');
    process.exit(2);
  }
  const a = loadApprover(actor);
  if (!a.ok) { console.log('ОТКАЗ: ' + a.why); process.exit(9); }
  const msg = approvalsLib.message(c, ts);
  if (!verifyProof(a.rec, msg, proof)) {
    console.log('ОТКАЗ: подпись не сходится — это не ответ владельца');
    process.exit(6);
  }
  const added = approvalsLib.add(APPROVALS, c, { actor, proof, comment, ts });
  if (!added.ok) { console.log('ОТКАЗ: ' + added.why); process.exit(2); }
  logEvent('approve', null, { cmd: c.slice(0, 120), comment: String(comment).slice(0, 80), actor: a.rec.id });
  console.log('подтверждение владельца ' + a.rec.name + ' записано на ' + APPROVAL_TTL_MIN + ' минут, одноразово');
  process.exit(0);
}

if (cmd === 'stats') {
  let rows = [];
  try {
    rows = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) {}
  if (!rows.length) {
    console.log('журнал пуст — событий ещё не было');
    process.exit(0);
  }
  const byKind = {};
  const byReason = {};
  for (const r of rows) {
    byKind[r.kind] = (byKind[r.kind] || 0) + 1;
    if (r.kind === 'reject' && r.reason) byReason[r.reason] = (byReason[r.reason] || 0) + 1;
  }
  console.log('событий в журнале: ' + rows.length + ' (с ' + rows[0].at.slice(0, 10) + ')');
  for (const [k, v] of Object.entries(byKind)) console.log('  ' + k.padEnd(8) + ' ' + v);
  const reasons = Object.entries(byReason);
  if (reasons.length) {
    console.log('отказы по причинам:');
    reasons.forEach(([r, v]) => console.log('  ' + r.padEnd(28) + ' ' + v));
  }
  const tcp = rows.filter((r) => r.cls === 'tcp').length;
  const udp = rows.filter((r) => r.cls === 'udp').length;
  if (tcp || udp) console.log('потоки: TCP ' + tcp + ' · UDP ' + udp);
  process.exit(0);
}

if (cmd === 'open') {
  // Явный тип документа важнее угадывания по словам: --type estimate|kp|...
  const typeIdx = rest.indexOf('--type');
  const explicitType = typeIdx >= 0 ? String(rest[typeIdx + 1] || '').toLowerCase() : '';
  const taskParts = rest.filter((a, i) => !(typeIdx >= 0 && (i === typeIdx || i === typeIdx + 1)));
  const task = taskParts.join(' ') || 'без описания';
  st.seq = (st.seq || 0) + 1;
  const id = 'f' + st.seq;
  const cls = classify(task).cls;
  const dst = routeFor(task);
  const pol = policy.decide(task);
  st.flows.push({
    id, task, cls, state: 'new', opened: now(),
    doc_type: explicitType || (dst && dst.doc_type) || '',
    skill: dst && dst.matched ? dst.skill : '', required: dst && dst.matched ? dst.checks : [], questions: [],
    // критичные маршруты (сметы, акты, счётчики) требуют подписанный снимок контекста
    snapshot_required: Boolean(dst && dst.matched && dst.snapshot),
    policy: { verdict: pol.verdict, matched: pol.matched.map((m) => m.id) },
  });
  saveState(st);
  console.log('соединение ' + id + ' открыто · тип ' + cls.toUpperCase() + (dst && dst.matched ? ' · маршрут: ' + dst.skill : ''));
  console.log('политика: ' + pol.verdict.toUpperCase() + (pol.matched.length ? ' (' + pol.matched.map((m) => m.id).join(', ') + ')' : ''));
  // политика важнее маршрута: запрет не зависит от того, что сказал маршрутизатор
  if (pol.deny) {
    const flow = st.flows.find((f) => f.id === id);
    flow.state = 'rejected';
    saveState(st);
    logEvent('reject', flow, { reason: 'политика запрещает', code: 8 });
    console.log('❌ ОТКАЗ: политика запрещает операцию — код 8');
    process.exit(8);
  }
  if (pol.requiresApproval) {
    // поток остаётся ждать: ни certify, ни send дальше не пройдут
    const flow = st.flows.find((f) => f.id === id);
    flow.state = 'waiting-approval';
    flow.approved = false;
    saveState(st);
    console.log('❌ СТОП: нужно подтверждение владельца — код 7');
    console.log('   подтвердить: firewall.js approve-flow ' + id + ' --comment "почему можно"');
    process.exit(7);
  }
  process.exit(0);
}

if (cmd === 'ask') {
  const flow = find(st, rest[0]);
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  flow.questions.push({ at: now(), q: rest.slice(1).join(' ') });
  flow.state = 'waiting-answer';
  saveState(st);
  console.log('вопрос записан (' + flow.questions.length + ') · состояние waiting-answer');
  process.exit(0);
}

if (cmd === 'answer') {
  const flow = find(st, rest[0]);
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  if (flow.questions.length) flow.questions[flow.questions.length - 1].a = rest.slice(1).join(' ');
  flow.state = 'established';
  saveState(st);
  console.log('ответ принят · состояние established');
  process.exit(0);
}

if (cmd === 'certify') {
  const flow = find(st, rest[0]);
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  // аргументы: <id> <файл> [--context ctx-…] [--producer <узел> [--lease <задача> --gen N] [--input <файл>]]
  const args = rest.slice();
  const take = (name) => {
    const i = args.indexOf(name);
    if (i < 0) return '';
    const v = args[i + 1] || '';
    if (!v || v.startsWith('--')) {
      console.log('❌ после ' + name + ' нужно значение');
      process.exit(2);
    }
    args.splice(i, 2);
    return v;
  };
  const ctxId = take('--context');
  const recipient = take('--to');
  const prodNode = take('--producer');
  const prodLease = take('--lease');
  const prodGen = take('--gen');
  const prodInput = take('--input');
  if (prodLease && prodGen === '') {
    console.log('❌ с --lease нужен --gen: поколение аренды (task_lease.js show)');
    process.exit(2);
  }
  const target = args[1] || '';
  if (!target) {
    console.log('❌ не указан файл: certify <id> "<файл>" [--context <id>] [--producer <узел>] [--to <получатель>]');
    process.exit(2);
  }
  if (flow.state === 'waiting-answer') {
    console.log('❌ нельзя: есть неотвеченный вопрос — сначала answer');
    process.exit(2);
  }
  const prod = resolveProducer({ node: prodNode, lease: prodLease, gen: prodGen, input: prodInput });
  if (prod.refused) {
    console.log('❌ ' + prod.refused);
    process.exit(3);
  }
  const cert = certify(st, flow, target, ctxId, prod.producer, recipient);
  if (cert.refused) {
    console.log('❌ ' + cert.refused);
    process.exit(cert.refused.includes('подтверждение') ? 7
      : cert.refused.includes('политика запрещает') ? 8 : 3);
  }
  console.log('сертификат: ' + cert.verdict);
  cert.checks.forEach((c) => console.log('  ' + (c.pass === true ? '✅' : c.pass === false ? '❌' : '• ') + ' ' + c.check + ' — ' + c.note));
  console.log('файл: ' + flow.certificate);
  if (cert.producer) {
    const p = cert.producer;
    console.log('производитель: ' + p.node + ' (' + p.kind + (p.profile ? ', профиль ' + p.profile : '') + (p.role ? ', роль ' + p.role : '') + ')'
      + (p.lease ? ' · аренда ' + p.lease.task_id + ' поколение ' + p.lease.gen : ' · аренда не названа')
      + (p.input ? ' · вход ' + p.input.file + ' sha ' + p.input.sha256.slice(0, 12) : ''));
  }
  if (cert.context) {
    console.log('контекст: ' + cert.context.id + ' (' + (cert.context.exact ? 'выбран явно' : 'последний собранный') + ', подпись ' + (cert.context.signed ? 'сходится' : 'НЕТ') + ')');
  } else {
    console.log('контекст: снимка нет — правила задачи не зафиксированы');
  }
  process.exit(cert.verdict === 'пройдено' ? 0 : 3);
}

if (cmd === 'send') {
  // Локальный режим: сервис управления настроен, но связи нет.
  // Работать со своими файлами можно, выпускать наружу — нельзя.
  {
    const control = require('./control');
    const m = control.modeSync(120000);
    if (m.mode === 'local-only') {
      logEvent('reject', { id: rest[0] }, { reason: 'локальный режим', code: 9 });
      console.log('❌ ОТКАЗ: локальный режим — связи с сервисом управления нет (' + (m.why || 'нет ответа') + ').');
      console.log('   Работать со своими файлами можно. Выпуск наружу откроется, когда вернётся связь.');
      process.exit(9);
    }
  }

  const flow = find(st, rest[0]);
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  // Запрет политики проверяем и на выпуске, а не только при открытии/сертификации:
  // даже старое состояние с certified не должно выпускать запрещённое (аудит 0.79.0).
  if (flow.policy && flow.policy.verdict === 'deny') {
    logEvent('reject', flow, { reason: 'политика запрещает', code: 8 });
    console.log('❌ ОТКАЗ: политика запрещает операцию — код 8');
    process.exit(8);
  }
  // Выпуск только из certified и только один раз: раньше send не смотрел на
  // состояние, и по одному соединению файл можно было отправить повторно.
  if (flow.state === 'sent') {
    logEvent('reject', flow, { reason: 'повторная отправка', code: 5 });
    console.log('❌ ОТКАЗ: соединение уже выпущено (состояние sent) — повторно не отправляю');
    console.log('   новый выпуск — новое соединение: firewall.js open "<задача>"');
    process.exit(5);
  }
  if (flow.state !== 'certified') {
    logEvent('reject', flow, { reason: 'не сертифицировано: ' + flow.state, code: 4 });
    console.log('❌ ОТКАЗ: соединение в состоянии «' + flow.state + '», выпускать можно только из certified');
    console.log('   сначала certify на актуальной версии файла');
    process.exit(4);
  }
  if (!flow.certificate) {
    flow.state = 'rejected';
    saveState(st);
    logEvent('reject', flow, { reason: 'нет сертификата', code: 4 });
    console.log('❌ ОТКАЗ: у соединения нет сертификата. Результат возвращён в работу.');
    console.log('   причина: документ не проходил проверок — сначала certify');
    process.exit(4);
  }
  if (flow.policy && flow.policy.verdict === 'approval' && !flow.approved) {
    logEvent('reject', flow, { reason: 'нет подтверждения владельца', code: 7 });
    console.log('❌ ОТКАЗ: политика требует подтверждения владельца (код 7)');
    console.log('   подтвердить: firewall.js approve-flow ' + flow.id + ' --comment "почему можно"');
    process.exit(7);
  }
  // путь к сертификату берём из CERT_DIR: каталог может быть временным (тесты)
  const certPath = path.join(CERT_DIR, path.basename(flow.certificate || (flow.id + '.json')));
  const cert = JSON.parse(fs.readFileSync(certPath, 'utf8'));
  // подпись: сертификат должен быть выдан нами, а не подделан руками
  // подпись обязательна всегда: нет подписи — нет сертификата
  if (!cert.signature) {
    logEvent('reject', flow, { reason: 'сертификат без подписи', code: 6 });
    console.log('❌ ОТКАЗ: у сертификата нет подписи — такой сертификат недействителен');
    process.exit(6);
  }
  if (!signing.verify(cert, cert.signature)) {
    logEvent('reject', flow, { reason: 'подпись не сходится', code: 6 });
    console.log('❌ ОТКАЗ: подпись сертификата не сходится — файл сертификата подделан');
    process.exit(6);
  }

  // Получатель (аудит 13.12.2026, #137). Если сертификат выдан на конкретного получателя
  // (certify --to <имя>), выпуск идёт только ему. Без --to и с чужим получателем — отказ.
  // Если получателя в сертификате нет, а в send его назвали — тоже отказ: адресата
  // нельзя назначить после проверки, это решение принимается до сертификата.
  {
    const toIdx = rest.indexOf('--to');
    const wantTo = toIdx >= 0 ? String(rest[toIdx + 1] || '') : '';
    if (cert.recipient && wantTo !== cert.recipient) {
      logEvent('reject', flow, { reason: 'получатель не совпадает', code: 15 });
      console.log('❌ ОТКАЗ: сертификат выдан на получателя «' + cert.recipient + '»' +
        (wantTo ? ', а выпуск идёт «' + wantTo + '»' : ', а получатель не назван (--to)') + ' (код 15)');
      process.exit(15);
    }
    if (!cert.recipient && wantTo) {
      logEvent('reject', flow, { reason: 'получатель назван после certify', code: 15 });
      console.log('❌ ОТКАЗ: получатель назван в send, а сертификат выдан без получателя (код 15)');
      console.log('   получатель фиксируется до проверок: certify ' + flow.id + ' "<файл>" --to ' + wantTo);
      process.exit(15);
    }
  }

  // срок годности сертификата
  const ageH = (Date.now() - new Date(cert.created || 0).getTime()) / 3600000;
  if (cert.created && ageH > (cert.ttl_hours || CERT_TTL_HOURS)) {
    logEvent('reject', flow, { reason: 'сертификат просрочен', code: 5 });
    console.log('❌ ОТКАЗ: сертификат просрочен (' + Math.round(ageH) + ' ч назад выдан, срок ' + (cert.ttl_hours || CERT_TTL_HOURS) + ' ч)');
    console.log('   прогони certify заново на актуальной версии файла');
    process.exit(5);
  }
  // файл не подменили после проверки
  if (cert.hash) {
    const target = flow.file || cert.file;
    const now = sha256(target);
    if (!now) {
      logEvent('reject', flow, { reason: 'файла нет', code: 5 });
      console.log('❌ ОТКАЗ: файла нет: ' + target);
      process.exit(5);
    }
    if (now !== cert.hash) {
      logEvent('reject', flow, { reason: 'хеш не совпал', code: 5 });
      console.log('❌ ОТКАЗ: файл изменился после проверки (хеш не совпал)');
      console.log('   проверялся один файл, отправляется другой — прогони certify заново');
      process.exit(5);
    }
  }
  // Смету выпускает только подписанная: кто-то с правом sign:estimates
  // должен подписать именно этот файл (по хешу). Проверка — ДО отметки «отправлено»:
  // иначе поток считался выпущенным, а результат оставался на месте.
  {
    // Тип определяем не только по тексту задачи (его пишет агент), но и по имени
    // файла: «смета_клиент.xlsx» под задачей «доклад для клиента» — всё равно смета.
    const estimateWords = /смет|кп|коммерческ|estimate|\bkp\b|kp[-_ ]/i;
    const explicitType = String(flow.doc_type || '').toLowerCase();
    const isEstimate = explicitType
      ? ['estimate', 'kp'].includes(explicitType)
      : estimateWords.test(flow.task || '')
        || estimateWords.test(cert.file || '')
        || (flow.required || []).some((r) => /smeta|смет|kp_check/i.test(String(r)));
    if (isEstimate) {
      const signer = require('./sign');
      const check = signer.checkSignature(cert.hash);
      if (!check.ok) {
        logEvent('reject', flow, { reason: 'смета без подписи: ' + check.why, code: 10 });
        console.log('❌ ОТКАЗ: смета без подписи сметчика (' + check.why + ')');
        console.log('   подписать: node tools/sign.js sign <файл> --as <id с правом sign:estimates>');
        process.exit(10);
      }
      console.log('   подпись сметчика: ' + check.by + ' (' + check.role + ')');
    }
  }
  // вердикт проверяем последним: сначала честно говорим, что смета без подписи (код 10),
  // а не прячем это за общим «сертификат не пройден»
  if (cert.verdict !== 'пройдено') {
    logEvent('reject', flow, { reason: 'сертификат не пройден', code: 4 });
    console.log('❌ ОТКАЗ: сертификат не пройден (' + cert.verdict + ')');
    process.exit(4);
  }

  // Проверенная копия и получатель уходят адаптеру вместе. Отметка sent ставится
  // только после того, как копия уложена и её хеш сверен повторно.
  const adapterIdx = rest.indexOf('--adapter');
  const adapter = adapterIdx >= 0 ? String(rest[adapterIdx + 1] || '') : 'file';
  let delivered;
  try {
    delivered = delivery.deliver({
      flowId: flow.id,
      file: flow.file || cert.file,
      hash: cert.hash,
      recipient: cert.recipient || '',
      certificate: cert.id,
      adapter,
    });
  } catch (e) {
    logEvent('reject', flow, { reason: 'ошибка доставки адаптеру: ' + String(e.message).slice(0, 120), code: 16 });
    console.log('❌ ОТКАЗ: не удалось передать проверенную копию адаптеру: ' + e.message + ' (код 16)');
    process.exit(16);
  }
  flow.delivery = { adapter: delivered.adapter, dir: delivered.dir, file: delivered.file, hash: delivered.hash, recipient: delivered.recipient };
  flow.state = 'sent';
  saveState(st);
  logEvent('send', flow, { file: cert.file, delivery: flow.delivery });

  console.log('✅ отправлено: ' + flow.task + ' · сертификат ' + cert.date + ' · копия: ' + path.relative(ROOT, delivered.file));
  process.exit(0);
}

if (cmd === 'reject') {
  const flow = find(st, rest[0]);
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  flow.state = 'rejected';
  flow.reason = rest.slice(1).join(' ');
  saveState(st);
  logEvent('reject', flow, { reason: flow.reason || 'без причины', by: 'команда' });
  console.log('возвращено в работу: ' + (flow.reason || 'без причины'));
  process.exit(0);
}

console.log('неизвестная команда: ' + cmd);
process.exit(1);
