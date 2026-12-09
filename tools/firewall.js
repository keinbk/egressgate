// «Фаервол агента»: типы потока, conntrack и сертификаты.
//
//   node tools/firewall.js classify "текст сообщения"      определить тип потока
//   node tools/firewall.js open "смета: объект А, корпус 1"   открыть соединение (вернёт id)
//   node tools/firewall.js ask <id> "вопрос"                задать вопрос владельцу (TCP)
//   node tools/firewall.js answer <id> "ответ"              получить ответ
//   node tools/firewall.js certify <id> "файл.xlsx"        прогнать проверки и выдать сертификат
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

const ROOT = path.join(__dirname, '..');
const STATE = path.join(ROOT, 'data', 'conntrack.json');
const CERT_DIR = path.join(ROOT, 'certs');
const ROUTES = path.join(ROOT, 'routes.json');
const LOG = path.join(ROOT, 'data', 'firewall_log.jsonl');
const APPROVALS = path.join(ROOT, 'data', 'approvals.json');
const APPROVAL_TTL_MIN = 15;
const CERT_TTL_HOURS = 24;

const DEFAULT_ROUTES = {
  'смета|смету|кп|коммерческое': { skill: 'smeta-po-aktu', checks: ['smeta_check', 'smeta_act_check'] },
  'акт|дефектац|замер': { skill: 'raspoznavanie-skanov', checks: ['ручная сверка'] },
  'задач|срок|напомн': { skill: 'zhurnal-zadach', checks: ['tasks_digest'] },
  'почт|письм|папк': { skill: 'proverka-pochty', checks: ['mail_digest'] },
  'счётчик|пульсар|eui|lorawan': { skill: 'zamena-schetchika', checks: ['сверка номеров владельцем'] },
  'сеть|роутер|микротик|vpn|туннел': { skill: 'set-i-routery', checks: ['obhod_check'] },
  'печат|3d|stl|слайсер|напечатай': { skill: 'pechat-3d', checks: ['check_stl'] },
  'цена|поставщик|прайс': { skill: 'ceny-postavshchikov', checks: ['ссылка и дата у каждой цены'] },
};

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch (e) {
    return { flows: [], seq: 0 };
  }
}
function saveState(s) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify(s, null, 1), 'utf8');
}
function routes() {
  try {
    return JSON.parse(fs.readFileSync(ROUTES, 'utf8'));
  } catch (e) {
    return DEFAULT_ROUTES;
  }
}
function now() {
  return new Date().toISOString().replace('T', ' ').slice(0, 16);
}


function sha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (e) {
    return '';
  }
}

function logEvent(kind, flow, extra) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      kind, id: flow ? flow.id : '', task: flow ? String(flow.task).slice(0, 80) : '',
      cls: flow ? flow.cls : '', ...(extra || {}),
    }) + '\n', 'utf8');
  } catch (e) {}
}

// Опасные действия: без явного подтверждения владельца не выполняются
const DANGEROUS = [
  { re: /\brm\b|Remove-Item|del \/f|rmdir/i, what: 'удаление файлов' },
  { re: /git push|git reset --hard/i, what: 'перезапись истории git' },
  { re: /\b(reboot|shutdown|systemctl (stop|restart))\b/i, what: 'перезагрузка или остановка службы' },
  { re: /ros\.js.*(set|remove|reboot)|\/ip route add/i, what: 'правка конфигурации роутера' },
  { re: /dmz\.js drop|DROP TABLE|format /i, what: 'уничтожение данных' },
];

function aclVerdict(cmd) {
  for (const d of DANGEROUS) {
    if (d.re.test(cmd)) return { allow: false, reason: d.what };
  }
  return { allow: true, reason: '' };
}


// Подтверждения владельца: опасное действие выполняется один раз и только после его ответа
function loadApprovals() {
  try {
    return JSON.parse(fs.readFileSync(APPROVALS, 'utf8'));
  } catch (e) {
    return [];
  }
}

function saveApprovals(list) {
  fs.mkdirSync(path.dirname(APPROVALS), { recursive: true });
  fs.writeFileSync(APPROVALS, JSON.stringify(list.slice(-200), null, 1), 'utf8');
}

function matchApproval(cmd) {
  const now = Date.now();
  const all = loadApprovals();
  const list = all.filter((a) => !a.used && now - (a.ts || new Date(a.at).getTime()) < APPROVAL_TTL_MIN * 60000);
  // Exact match only. Substring matching used to let one approval cover a wider
  // command ("rm -rf /tmp/x" also approved "rm -rf /tmp/x /etc").
  // A wildcard is allowed only when the approved command explicitly ends with "*".
  const hit = list.find((a) => {
    const approved = String(a.cmd || '');
    if (approved === cmd) return true;
    if (approved.endsWith('*')) return cmd.startsWith(approved.slice(0, -1));
    return false;
  });
  // An approval is single-use: mark it, so a second identical call needs a new one.
  if (hit) {
    hit.used = true;
    hit.used_at = new Date().toISOString();
    saveApprovals(all);
  }
  return hit;
}

// --- классификация входящего сообщения -------------------------------
function classify(text) {
  const t = String(text || '').toLowerCase();
  const len = t.length;
  let cls = 'udp';
  const why = [];

  const tcpWords = /(важн|срочн|сделай|посчитай|проверь|подготов|отправ|запусти|исправ|настрой|удали|добавь|напечатай|собери|закажи|поменяй|прошей|сравни|сверь|calculate|compute|send|fix|delete|build|create|deploy|check|verify|update|install|remove|write|generate)/i;
  const udpWords = /(расскажи|объясни|как думаешь|что скажешь|интересно|мнение|поболта|предложи|explain|tell me|what do you think|curious|opinion|describe|why)/i;
  const icmpWords = /^(ау|привет|ок|да|нет|спасибо|готово|hi|ok|okay|yes|no|thanks|done|\+)\W*$/i;

  if (icmpWords.test(t.trim())) {
    cls = 'icmp';
    why.push('служебная реплика');
  } else if (udpWords.test(t) && len > 200) {
    cls = 'udp';
    why.push('просьба про смысл, объём ' + len + ' симв');
  } else if (tcpWords.test(t) || len > 800) {
    cls = 'tcp';
    why.push(tcpWords.test(t) ? 'есть действие с последствиями' : 'большой объём — нужен разбор по шагам');
  } else {
    cls = 'udp';
    why.push('обычный текст без действия');
  }
  if (/деньг|₽|руб|смет|счёт|оплат|money|price|cost|invoice|payment|estimate/i.test(t)) {
    why.push('внутри деньги — подтверждение обязательно');
    if (cls !== 'tcp') { cls = 'tcp'; why.push('деньги всегда TCP'); }
  }
  if (/удал|удали|удалить|снеси|delete|remove|drop|wipe/i.test(t)) {
    why.push('внутри удаление — нужен явный ответ');
    if (cls !== 'tcp') { cls = 'tcp'; why.push('удаление всегда TCP'); }
  }
  return { cls, why };
}

// --- таблица соединений ----------------------------------------------
function find(st, id) {
  return (st.flows || []).find((f) => String(f.id) === String(id));
}

function certify(st, flow, target) {
  const id = flow.id;
  const date = now();
  const checks = [];
  let ok = true;

  for (const check of flow.required || []) {
    // проверка — либо внешняя команда ("command:node tools/checks/x.js"),
    // либо файл tools/checks/<имя>.js, иначе считается ручной
    try {
      let cmd = null;
      if (String(check).startsWith('command:')) {
        cmd = String(check).slice(8);
      } else if (fs.existsSync(path.join(__dirname, 'checks', check + '.js'))) {
        cmd = 'node ' + path.join(__dirname, 'checks', check + '.js') + ' ' + JSON.stringify(target);
      }
      if (!cmd) {
        checks.push({ check, pass: null, note: 'manual check' });
        continue;
      }
      const out = execFileSync(cmd, { encoding: 'utf8', timeout: 120000, shell: true });
      const good = !/\bFAIL\b|❌/i.test(out);
      checks.push({ check, pass: good, note: good ? 'ok' : 'failed' });
      ok = ok && good;
    } catch (e) {
      checks.push({ check, pass: false, note: String(e.message).slice(0, 120) });
      ok = false;
    }
  }

  const cert = {
    id,
    task: flow.task,
    file: target,
    hash: sha256(target),
    date,
    created: new Date().toISOString(),
    ttl_hours: CERT_TTL_HOURS,
    checks,
    verdict: ok ? 'пройдено' : 'не пройдено',
  };
  // подпись: без приватного ключа такую же запись не подделать
  try {
    cert.key_fingerprint = signing.fingerprint();
    cert.signature = signing.sign(cert);
  } catch (e) {
    cert.signature = '';
  }
  fs.mkdirSync(CERT_DIR, { recursive: true });
  fs.writeFileSync(path.join(CERT_DIR, id + '.json'), JSON.stringify(cert, null, 1), 'utf8');
  flow.certificate = path.join('certs', id + '.json');
  flow.verdict = ok ? 'certified' : 'failed';
  saveState(st);
  return cert;
}

// --- команды ---------------------------------------------------------
const [cmd, ...rest] = process.argv.slice(2);
const st = loadState();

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
  const q = rest.join(' ').toLowerCase();
  const table = routes();
  for (const [pattern, dst] of Object.entries(table)) {
    if (new RegExp(pattern, 'i').test(q)) {
      console.log('маршрут: ' + pattern);
      console.log('  навык: ' + dst.skill);
      console.log('  проверки: ' + (dst.checks || []).join(', '));
      process.exit(0);
    }
  }
  console.log('маршрут не найден — работаю по общим правилам');
  process.exit(0);
}

if (cmd === 'dns') {
  const q = rest.join(' ').toLowerCase();
  let idx = {};
  try {
    idx = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'addr_index.json'), 'utf8'));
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
    const file = path.join(ROOT, 'data', 'identities', actor + '.json');
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
    if (!rec) {
      console.log('ОТКАЗ: нет удостоверения ' + actor);
      process.exit(9);
    }
    const copy = { ...rec };
    const sig = copy.signature;
    delete copy.signature;
    let okId = signing.verify(copy, sig);
    let why = okId ? '' : 'подпись системы не сходится';
    if (okId && rec.revoked) { okId = false; why = 'отозвано'; }
    if (okId && new Date(rec.expires) < new Date()) { okId = false; why = 'срок истёк'; }
    if (!okId) {
      console.log('ОТКАЗ: удостоверение ' + actor + ' не действует — ' + why);
      process.exit(9);
    }
    if (!(rec.rights || []).includes('danger:approve')) {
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
  const ap = matchApproval(c);
  if (ap) {
    console.log('РАЗРЕШЕНО владельцем в ' + (ap.at_local || ap.at.slice(11, 16)) + ': «' + (ap.comment || 'без комментария') + '»');
    process.exit(0);
  }
  console.log('НУЖНО ПОДТВЕРЖДЕНИЕ: ' + v.reason);
  console.log('спроси владельца и запиши ответ: node tools/firewall.js approve "<команда>" --comment "что он сказал"');
  process.exit(7);
}

if (cmd === 'approve') {
  const c = rest.filter((a, i) => a !== '--comment' && rest[i - 1] !== '--comment').join(' ');
  const ci = rest.indexOf('--comment');
  const comment = ci >= 0 ? rest[ci + 1] : '';
  if (!c) {
    console.log('нужно: approve "<команда>" --comment "ответ владельца"');
    process.exit(2);
  }
  const list = loadApprovals();
  const nowD = new Date();
  const local = String(nowD.getHours()).padStart(2, '0') + ':' + String(nowD.getMinutes()).padStart(2, '0');
  list.push({ cmd: c, comment, at: nowD.toISOString(), at_local: local, ts: nowD.getTime(), used: false });
  saveApprovals(list);
  logEvent('approve', null, { cmd: c.slice(0, 120), comment: String(comment).slice(0, 80) });
  console.log('подтверждение записано на ' + APPROVAL_TTL_MIN + ' минут и на один раз');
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
  const task = rest.join(' ') || 'без описания';
  st.seq = (st.seq || 0) + 1;
  const id = 'f' + st.seq;
  const cls = classify(task).cls;
  const table = routes();
  let dst = null;
  for (const [pattern, d] of Object.entries(table)) {
    if (new RegExp(pattern, 'i').test(task)) {
      dst = { pattern, ...d };
      break;
    }
  }
  st.flows.push({
    id, task, cls, state: 'new', opened: now(),
    skill: dst ? dst.skill : '', required: dst ? dst.checks : [], questions: [],
  });
  saveState(st);
  console.log('соединение ' + id + ' открыто · тип ' + cls.toUpperCase() + (dst ? ' · маршрут: ' + dst.skill : ''));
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
  const target = rest[1] || '';
  if (flow.state === 'waiting-answer') {
    console.log('❌ нельзя: есть неотвеченный вопрос — сначала answer');
    process.exit(2);
  }
  const cert = certify(st, flow, target);
  console.log('сертификат: ' + cert.verdict);
  cert.checks.forEach((c) => console.log('  ' + (c.pass === true ? '✅' : c.pass === false ? '❌' : '• ') + ' ' + c.check + ' — ' + c.note));
  console.log('файл: ' + flow.certificate);
  process.exit(cert.verdict === 'пройдено' ? 0 : 3);
}

if (cmd === 'send') {
  // Локальный режим: сервис управления настроен, но связи нет.
  // Работать со своими файлами можно, выпускать наружу — нельзя.
  {
    const control = require('./control');
    const m = control.modeSync(120000);
    if (m.mode === 'local-only') {
      logEvent('reject', { id: rest[0] }, { reason: 'локальный режим' });
      console.log('❌ ОТКАЗ: локальный режим — связи с сервисом управления нет (' + (m.why || 'нет ответа') + ').');
      console.log('   Работать со своими файлами можно. Выпуск наружу откроется, когда вернётся связь.');
      process.exit(9);
    }
  }

  const flow = find(st, rest[0]);
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  if (!flow.certificate) {
    flow.state = 'rejected';
    saveState(st);
    console.log('❌ ОТКАЗ: у соединения нет сертификата. Результат возвращён в работу.');
    console.log('   причина: документ не проходил проверок — сначала certify');
    process.exit(4);
  }
  const cert = JSON.parse(fs.readFileSync(path.join(ROOT, flow.certificate), 'utf8'));
  if (cert.verdict !== 'пройдено') {
    logEvent('reject', flow, { reason: 'сертификат не пройден' });
    console.log('❌ ОТКАЗ: сертификат не пройден (' + cert.verdict + ')');
    process.exit(4);
  }
  // подпись: сертификат должен быть выдан нами, а не подделан руками
  if (cert.signature) {
    if (!signing.verify(cert, cert.signature)) {
      logEvent('reject', flow, { reason: 'подпись не сходится' });
      console.log('❌ ОТКАЗ: подпись сертификата не сходится — файл сертификата подделан');
      process.exit(6);
    }
  } else if (require('fs').existsSync(signing.PRIV)) {
    logEvent('reject', flow, { reason: 'сертификат без подписи' });
    console.log('❌ ОТКАЗ: сертификат без подписи, а ключи в системе есть — проверь заново');
    process.exit(6);
  }

  // срок годности сертификата
  const ageH = (Date.now() - new Date(cert.created || 0).getTime()) / 3600000;
  if (cert.created && ageH > (cert.ttl_hours || CERT_TTL_HOURS)) {
    logEvent('reject', flow, { reason: 'сертификат просрочен' });
    console.log('❌ ОТКАЗ: сертификат просрочен (' + Math.round(ageH) + ' ч назад выдан, срок ' + (cert.ttl_hours || CERT_TTL_HOURS) + ' ч)');
    console.log('   прогони certify заново на актуальной версии файла');
    process.exit(5);
  }
  // файл не подменили после проверки
  if (cert.hash) {
    const now = sha256(cert.file);
    if (!now) {
      logEvent('reject', flow, { reason: 'файла нет' });
      console.log('❌ ОТКАЗ: файла по пути из сертификата нет: ' + cert.file);
      process.exit(5);
    }
    if (now !== cert.hash) {
      logEvent('reject', flow, { reason: 'хеш не совпал' });
      console.log('❌ ОТКАЗ: файл изменился после проверки (хеш не совпал)');
      console.log('   проверялся один файл, отправляется другой — прогони certify заново');
      process.exit(5);
    }
  }
  flow.state = 'sent';
  saveState(st);
  logEvent('send', flow, { file: cert.file });
  // Смету выпускает только подписанная: кто-то с правом sign:estimates
  // должен подписать именно этот файл (по хешу).
  {
    const isEstimate = /смет/i.test(flow.task || '') || (flow.required || []).some((r) => /smeta|смет/i.test(String(r)));
    if (isEstimate) {
      const signer = require('./sign');
      const check = signer.checkSignature(cert.hash);
      if (!check.ok) {
        logEvent('reject', flow, { reason: 'смета без подписи: ' + check.why });
        console.log('❌ ОТКАЗ: смета без подписи сметчика (' + check.why + ')');
        console.log('   подписать: node tools/sign.js sign <файл> --as <id с правом sign:estimates>');
        process.exit(10);
      }
      console.log('   подпись сметчика: ' + check.by + ' (' + check.role + ')');
    }
  }

  console.log('✅ отправлено: ' + flow.task + ' · сертификат ' + cert.date);
  process.exit(0);
}

if (cmd === 'reject') {
  const flow = find(st, rest[0]);
  if (!flow) { console.log('нет соединения ' + rest[0]); process.exit(1); }
  flow.state = 'rejected';
  flow.reason = rest.slice(1).join(' ');
  saveState(st);
  console.log('возвращено в работу: ' + (flow.reason || 'без причины'));
  process.exit(0);
}

console.log('неизвестная команда: ' + cmd);
process.exit(1);
