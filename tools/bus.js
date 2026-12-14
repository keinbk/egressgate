// Шина событий: одна обработка — много получателей (мультикаст на практике).
//
//   node tools/bus.js publish акт.разобран --file "путь.json"     опубликовать событие
//   node tools/bus.js publish акт.разобран --json "{\"акт\":\"216-Н\"}"
//   node tools/bus.js subscribe акт.разобран реестр "node tools/..."
//   node tools/bus.js topics                    кто на что подписан
//   node tools/bus.js pending                   сколько событий ждёт доставки
//   node tools/bus.js deliver [--dry]           разослать подписчикам
//
// Дедупликация: одинаковое событие (тот же topic + тот же payload) второй раз не публикуется.
// Подписчик — команда, которой событие отдаётся через переменную окружения BUS_EVENT.
// Команда подписчика разбирается на аргументы и запускается без шелла (tools/lib/argv.js):
// текст события и пути не могут превратиться в команду.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const atomic = require('./lib/atomic');
const approvalsLib = require('./lib/approvals');
const identities = require('./lib/identities');
const lock = require('./lib/lock');
const { splitCommand } = require('./lib/argv');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const BUS = path.join(DATA, 'bus.jsonl');
const SUBS = path.join(DATA, 'bus_subs.json');
const SENT = path.join(DATA, 'bus_delivered.json');
const FAILED = path.join(DATA, 'bus_failed.json');
const DELIVERIES = path.join(DATA, 'bus_deliveries.json');
const DELIVERY_LEASE_MS = Number(process.env.BUS_DELIVERY_LEASE_MS || 60000);
const DEDUPE_TTL_MS = Number(process.env.BUS_DEDUPE_TTL_MS || 24 * 60 * 60 * 1000);
const SUB_TIMEOUT_MS = Number(process.env.BUS_SUB_TIMEOUT_MS || 60000);
const CONCURRENCY = Math.max(1, Number(process.env.BUS_CONCURRENCY || 4));

// Состояние шины: «файла нет» — нормальная инициализация, «файл есть, но
// повреждён» — отказ, а не пустая таблица (аудит 0.79.0, EG-06: иначе сбой
// filesystem превращался в повторную доставку или потерю всех подписок).
function readState(file, what) {
  if (!fs.existsSync(file)) return {};
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    throw new Error(what + ' не читается: ' + String(e.message).slice(0, 80));
  }
  let d;
  try { d = JSON.parse(raw); } catch (e) {
    throw new Error(what + ' повреждён: ' + String(e.message).slice(0, 80));
  }
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error(what + ' испорчен: ожидался объект');
  return d;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    try { out.push(JSON.parse(lines[i])); } catch (e) {
      throw new Error('журнал шины повреждён в строке ' + (i + 1) + ': ' + String(e.message).slice(0, 60));
    }
  }
  return out;
}

function subs() {
  const d = readState(SUBS, 'файл подписчиков bus_subs.json');
  return d;
}

function saveSubs(s) {
  atomic.writeJsonAtomic(SUBS, s);
}

function sent() {
  return readState(SENT, 'таблица доставок bus_delivered.json');
}


function allConsumers() {
  const table = subs();
  const out = {};
  for (const [topic, list] of Object.entries(table)) {
    for (const x of list) out[x.consumer] = { ...x, topic };
  }
  return out;
}

function failedTable() {
  return readState(FAILED, 'таблица ошибок bus_failed.json');
}

function saveFailed(t) {
  atomic.writeJsonAtomic(FAILED, t);
}

function markFailed(ev, x, reason) {
  const t = failedTable();
  t[ev.id] = t[ev.id] || {};
  const prev = t[ev.id][x.consumer] || { count: 0 };
  t[ev.id][x.consumer] = { count: (prev.count || 0) + 1, at: new Date().toISOString(), error: String(reason).slice(0, 200) };
  saveFailed(t);
}

function clearFailed(evId, consumer) {
  const t = failedTable();
  if (t[evId] && t[evId][consumer]) {
    delete t[evId][consumer];
    if (!Object.keys(t[evId]).length) delete t[evId];
    saveFailed(t);
  }
}

// Подписчик — отдельный процесс: свой таймаут, падение одного не держит остальных.
// Команда не идёт в шелл: разбираем на аргументы и запускаем напрямую.
function deliverOne(ev, x) {
  return new Promise((resolve) => {
    let err = '';
    let done = false;
    const argv = splitCommand(x.cmd);
    if (!argv.length) { resolve({ ok: false, error: 'пустая команда подписчика' }); return; }
    const ch = spawn(argv[0], argv.slice(1), {
      shell: false, cwd: ROOT,
      env: { ...process.env, BUS_EVENT: JSON.stringify(ev) },
    });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { ch.kill('SIGKILL'); } catch (e) {}
      resolve({ ok: false, error: 'таймаут ' + SUB_TIMEOUT_MS + ' мс' });
    }, SUB_TIMEOUT_MS);
    ch.stderr.on('data', (d) => { err = (err + String(d)).slice(-300); });
    ch.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, error: String(e.message).slice(0, 160) });
    });
    ch.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true } : { ok: false, error: ('код ' + code + ' ' + err).slice(0, 200) });
    });
  });
}

// Подтверждение владельца — через общую библиотеку (tools/lib/approvals.js), как в шлюзе:
// точное совпадение или явная «*» в конце, срок, одноразовость и ПОДПИСЬ владельца.
// Раньше шина читала approvals.json сама и подпись не проверяла: правка файла руками
// давала право на broadcast. Подстрока тоже была опасна — её здесь больше нет.
function resolveApprover(actor) {
  const a = identities.loadChecked(actor);
  if (!a.ok) return { ok: false, why: a.why };
  if (!identities.hasRight(a.rec, 'danger:approve')) {
    return { ok: false, why: 'у ' + a.rec.name + ' нет права danger:approve' };
  }
  return { ok: true, rec: a.rec };
}

// match сам гасит запись (одноразово) и проверяет подпись — повторно её гасить не нужно
function approved(action) {
  const r = approvalsLib.match(path.join(DATA, 'approvals.json'), String(action), resolveApprover);
  return r.ok ? r.rec : null;
}

async function deliverAll(dry) {
  const table = subs();
  const delivered = sent();
  const rows = readJsonl(BUS);
  const jobs = [];
  let skipped = 0;
  for (const ev of rows) {
    const list = table[ev.topic] || [];
    if (!list.length) { skipped++; continue; }
    delivered[ev.id] = delivered[ev.id] || [];
    for (const x of list) {
      if (delivered[ev.id].includes(x.consumer)) continue;
      jobs.push({ ev, x });
    }
  }

  if (dry) {
    for (const j of jobs) console.log('[dry] ' + j.ev.id + ' → ' + j.x.consumer + ': ' + j.x.cmd);
    return { ran: 0, failed: 0, skipped, dry: true };
  }

  // Одновременно доставляет только один процесс: иначе два deliver запустят
  // одного подписчика на одно событие (аудит 0.79.0, EG-05). Гарантия доставки
  // остаётся at-least-once: после падения между внешним действием и записью
  // отметки событие может прийти повторно, подписчик должен быть идемпотентным.
  const held = lock.acquire(DATA, 'bus-deliver', { waitMs: 0, staleMs: 30000 });
  if (!held.ok) return { ran: 0, failed: 0, skipped, dry: false, busy: true };
  try {
    // Состояние доставки event+consumer (аудит 0.79.0, EG-05): pending/running/
    // succeeded/failed с lease на обработку. Гарантия остаётся at-least-once:
    // падение после внешнего действия может повторить доставку, но зависшая
    // запись running с истёкшим lease подбирается заново, а параллельно уже
    // идущую обработку не запускаем.
    const deliveries = readState(DELIVERIES, 'таблица состояний доставки bus_deliveries.json');
    const nowMs = Date.now();
    const active = [];
    for (const j of jobs) {
      const key = j.ev.id + ':' + j.x.consumer;
      const d = deliveries[key];
      if (d && d.state === 'succeeded') {
        if (!delivered[j.ev.id].includes(j.x.consumer)) delivered[j.ev.id].push(j.x.consumer);
        continue;
      }
      if (d && d.state === 'running' && d.lease_until && Date.parse(d.lease_until) > nowMs) continue;
      active.push(j);
    }
    const saveDeliveries = () => atomic.writeJsonAtomic(DELIVERIES, deliveries);
    let next = 0;
    let ran = 0;
    let failed = 0;
    async function worker() {
      while (next < active.length) {
        const j = active[next++];
        const key = j.ev.id + ':' + j.x.consumer;
        const prev = deliveries[key] || {};
        deliveries[key] = {
          event_id: j.ev.id,
          consumer: j.x.consumer,
          topic: j.ev.topic || '',
          state: 'running',
          attempts: Number(prev.attempts || 0) + 1,
          lease_owner: process.pid,
          lease_until: new Date(Date.now() + DELIVERY_LEASE_MS).toISOString(),
          updated_at: new Date().toISOString(),
        };
        saveDeliveries();
        const r = await deliverOne(j.ev, j.x);
        if (r.ok) {
          deliveries[key].state = 'succeeded';
          deliveries[key].lease_until = null;
          deliveries[key].updated_at = new Date().toISOString();
          delivered[j.ev.id].push(j.x.consumer);
          clearFailed(j.ev.id, j.x.consumer);
          ran += 1;
          saveDeliveries();
        } else {
          deliveries[key].state = 'failed';
          deliveries[key].lease_until = null;
          deliveries[key].error = String(r.error || '').slice(0, 200);
          deliveries[key].updated_at = new Date().toISOString();
          failed += 1;
          markFailed(j.ev, j.x, r.error);
          console.log('ошибка у ' + j.x.consumer + ': ' + String(r.error).slice(0, 120));
          saveDeliveries();
        }
      }
    }
    const workers = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, active.length)) }, () => worker());
    await Promise.all(workers);
    atomic.writeJsonAtomic(SENT, delivered);
    saveDeliveries();
    return { ran, failed, skipped, dry: false };
  } finally {
    held.release();
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  if (!cmd || cmd === 'topics') {
    const s = subs();
    const topics = Object.keys(s);
    if (!topics.length) {
      console.log('подписок нет');
      return 0;
    }
    for (const t of topics) {
      console.log(t + ':');
      for (const x of s[t]) console.log('  ← ' + x.consumer + '  ' + x.cmd);
    }
    return 0;
  }

  if (cmd === 'subscribe') {
    const [topic, consumer, ...cmdParts] = rest;
    if (!topic || !consumer || !cmdParts.length) {
      console.log('нужно: subscribe <тема> <получатель> "<команда>"');
      return 2;
    }
    const s = subs();
    s[topic] = s[topic] || [];
    const cmdStr = cmdParts.join(' ');
    if (!s[topic].some((x) => x.consumer === consumer)) {
      s[topic].push({ consumer, cmd: cmdStr });
      saveSubs(s);
      console.log('подписан: ' + consumer + ' на ' + topic);
    } else {
      console.log('уже подписан: ' + consumer);
    }
    return 0;
  }

  if (cmd === 'unsubscribe') {
    const [topic, consumer] = rest;
    if (!topic || !consumer) {
      console.log('нужно: unsubscribe <тема> <получатель>');
      return 2;
    }
    const s = subs();
    if (!s[topic] || !s[topic].length) {
      console.log('на ' + topic + ' никто не подписан');
      return 2;
    }
    const before = s[topic].length;
    s[topic] = s[topic].filter((x) => x.consumer !== consumer);
    if (s[topic].length === before) {
      console.log('нет подписчика ' + consumer + ' на ' + topic);
      return 2;
    }
    if (!s[topic].length) delete s[topic];
    saveSubs(s);
    console.log('отписан: ' + consumer + ' от ' + topic);
    return 0;
  }

  if (cmd === 'publish') {
    const topic = rest[0];
    if (!topic) {
      console.log('нужно: publish <тема> --json "{...}" | --file путь');
      return 2;
    }
    let payload = null;
    const jIdx = rest.indexOf('--json');
    const fIdx = rest.indexOf('--file');
    if (jIdx >= 0) {
      try {
        payload = JSON.parse(rest[jIdx + 1]);
      } catch (e) {
        console.log('плохой JSON: ' + e.message);
        return 2;
      }
    } else if (fIdx >= 0) {
      try {
        payload = JSON.parse(fs.readFileSync(rest[fIdx + 1], 'utf8'));
      } catch (e) {
        console.log('не прочитать файл: ' + e.message);
        return 2;
      }
    } else {
      payload = { text: rest.slice(1).join(' ') };
    }

    const hash = crypto.createHash('sha1').update(topic + JSON.stringify(payload)).digest('hex').slice(0, 16);
    // idem — ключ источника: такое событие не повторяется никогда.
    // без idem дедупликация по хешу действует только BUS_DEDUPE_TTL_MS (по умолчанию сутки),
    // чтобы ежедневная сводка с тем же текстом не считалась вечным дублем.
    const idemKey = payload && payload.idem ? topic + '|' + String(payload.idem) : '';
    const existing = readJsonl(BUS);
    const dup = idemKey
      ? existing.some((e) => e.idemKey === idemKey)
      : existing.some((e) => e.hash === hash && (Date.now() - Date.parse(e.at || 0)) < DEDUPE_TTL_MS);
    if (dup) {
      console.log('уже публиковалось (дедупликация): ' + topic);
      return 0;
    }
    const ev = { id: 'e' + (existing.length + 1), topic, hash, at: new Date().toISOString(), payload };
    if (idemKey) ev.idemKey = idemKey;
    fs.mkdirSync(path.dirname(BUS), { recursive: true });
    fs.appendFileSync(BUS, JSON.stringify(ev) + '\n', 'utf8');
    console.log('опубликовано: ' + ev.id + ' · ' + topic);
    return 0;
  }


  if (cmd === 'send') {
    const consumer = rest[0];
    if (!consumer) {
      console.log('нужно: send <получатель> --json "{...}" | --file путь');
      return 2;
    }
    const targets = allConsumers();
    const x = targets[consumer];
    if (!x) {
      console.log('нет такого получателя: ' + consumer);
      console.log('известные: ' + Object.keys(targets).join(', '));
      return 2;
    }
    let payload = null;
    const jIdx = rest.indexOf('--json');
    const fIdx = rest.indexOf('--file');
    if (jIdx >= 0) { try { payload = JSON.parse(rest[jIdx + 1]); } catch (e) { console.log('плохой JSON'); return 2; } }
    else if (fIdx >= 0) { try { payload = JSON.parse(fs.readFileSync(rest[fIdx + 1], 'utf8')); } catch (e) { console.log('не прочитать файл'); return 2; } }
    else payload = { text: rest.slice(1).join(' ') };

    const ev = { id: 'u' + Date.now(), topic: x.topic, at: new Date().toISOString(), payload };
    const ok = (await deliverOne(ev, x)).ok;
    console.log(ok ? 'доставлено лично: ' + consumer : 'не доставлено: ' + consumer);
    return ok ? 0 : 1;
  }

  if (cmd === 'broadcast') {
    const text = rest.filter((a) => !a.startsWith('--')).join(' ').trim();
    if (!text) {
      console.log('нужно: broadcast "сообщение"');
      return 2;
    }
    const action = 'broadcast ' + text;
    // предохранитель 1 (сначала): лимит в час — считаем до гашения подтверждения,
    // иначе отказ по лимиту сжигал бы «да» владельца впустую
    try {
      execFileSync(process.execPath, [path.join(__dirname, 'rate.js'), 'take', 'broadcast', '--limit', '5', '--per', '3600'], { encoding: 'utf8', timeout: 15000 });
    } catch (e) {
      console.log('лимит broadcast исчерпан (5 в час) — это защита от шторма');
      return 6;
    }
    // предохранитель 2: подтверждение владельца, точное на этот текст
    // (или запись «broadcast *» с явной звёздочкой, если владелец разрешил класс).
    // match проверяет подпись и гасит запись сам — повторного гашения нет.
    const ap = approved(action) || approved('broadcast *');
    if (!ap) {
      console.log('✋ broadcast требует подтверждения владельца:');
      console.log('   firewall.js approve "broadcast ' + text.slice(0, 40) + '" --as <id> --proof <base64> --ts <мс или ISO> --comment "что сказал владелец"');
      return 7;
    }
    const list = subs()['объявление'] || [];
    if (!list.length) {
      console.log('нет подписчиков на «объявление» — рассылать некому');
      return 0;
    }
    const ev = { id: 'b' + Date.now(), topic: 'объявление', at: new Date().toISOString(), payload: { text } };
    let ok = 0;
    for (const x of list) if ((await deliverOne(ev, x)).ok) ok++;
    console.log('broadcast: доставлено ' + ok + ' из ' + list.length);
    return ok === list.length ? 0 : 1;
  }

  if (cmd === 'pending') {
    const delivered = sent();
    const rows = readJsonl(BUS);
    const waiting = rows.filter((e) => {
      const s = subs()[e.topic] || [];
      const done = delivered[e.id] || [];
      return s.some((x) => !done.includes(x.consumer));
    });
    const failed = failedTable();
    const failedCount = Object.values(failed).reduce((n, t) => n + Object.keys(t).length, 0);
    console.log('событий всего: ' + rows.length + ' · ждут доставки: ' + waiting.length + ' · с ошибками: ' + failedCount);
    return 0;
  }

  if (cmd === 'status') {
    const delivered = sent();
    const rows = readJsonl(BUS);
    const failed = failedTable();
    const table = subs();
    let waiting = 0;
    for (const ev of rows) {
      const list = table[ev.topic] || [];
      const done = delivered[ev.id] || [];
      if (list.some((x) => !done.includes(x.consumer))) waiting += 1;
    }
    const failedCount = Object.values(failed).reduce((n, t) => n + Object.keys(t).length, 0);
    console.log('шина: событий ' + rows.length + ' · ждут ' + waiting + ' · с ошибками ' + failedCount +
      ' · подписок ' + Object.keys(table).length);
    for (const [evId, list] of Object.entries(failed)) {
      for (const [consumer, info] of Object.entries(list)) {
        console.log('  ✗ ' + evId + ' → ' + consumer + ' · попыток ' + info.count + ' · ' + String(info.error).slice(0, 80));
      }
    }
    return failedCount ? 1 : 0;
  }

  if (cmd === 'deliver') {
    const dry = rest.includes('--dry');
    const r = await deliverAll(dry);
    if (r.busy) { console.log('доставка уже идёт другим процессом — жди'); return 3; }
    if (!dry) console.log('доставлено: ' + r.ran + ' · ошибок: ' + r.failed + ' · без подписчиков: ' + r.skipped);
    return r.failed ? 1 : 0;
  }

  console.log('команды: publish | subscribe | topics | pending | deliver');
  return 2;
}

main().then((c) => process.exit(c)).catch((e) => { console.log('ошибка шины: ' + e.message); process.exit(1); });
