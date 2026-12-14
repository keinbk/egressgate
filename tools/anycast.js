// Anycast: choose the model by device state and task class, not by memory.
//
//   node tools/anycast.js "разбери акт 216-Н"     which model to use
//   node tools/anycast.js --json "акт"            JSON for scripts
//   node tools/anycast.js trust [--accept]        посмотреть и принять ключ устройства
//
// SSH к устройству идёт строго по известному ключу: StrictHostKeyChecking=yes и свой
// known_hosts (probe.knownHosts, по умолчанию data/known_hosts). Чужой или изменившийся
// ключ — отказ с объяснением, а не «согласимся со всем, что ответит». Раньше стояло
// StrictHostKeyChecking=no с пустым known_hosts: любая подмена устройства прошла бы молча.
//
// Config: config.json in repo root.
//   probe.host       device to poll over ssh (empty = no probe, use defaults)
//   probe.sshKey     private key path
//   probe.knownHosts known_hosts file (default data/known_hosts)
//   probe.tempPath   file with millidegrees
//   probe.psCommand  command listing loaded models
//   models.fast      small model for simple tasks
//   models.deep      large model for complex tasks
//   thresholds.hot / warm / coolWait

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const QUEUE = path.join(DATA, 'anycast_queue.jsonl');
// Отказы не теряются: каждый провал задания оставляет запись «на разбор» с причиной.
// Раньше после трёх попыток задание молча становилось failed и о нём никто не узнавал.
const DEAD = path.join(DATA, 'dead_letter');
function deadLetter(job, why) {
  try {
    fs.mkdirSync(DEAD, { recursive: true });
    const rec = {
      schema: 'egress.dead_letter/1',
      at: new Date().toISOString(),
      id: job.id,
      kind: job.kind || '',
      file: job.file || '',
      task: String(job.task || '').slice(0, 300),
      attempts: Number(job.attempts || 0),
      why: String(why || '').slice(0, 300),
      worker: String((job.claim && job.claim.owner) || ''),
    };
    fs.writeFileSync(path.join(DEAD, String(job.id) + '.json'), JSON.stringify(rec, null, 1), 'utf8');
    return { ok: true };
  } catch (e) {
    // Ошибку записи dead-letter не глотаем: вызывающий сохранит её в задаче
    // (job.dead_letter_error), чтобы причина отказа не потерялась вместе с файлом
    // (аудит 0.79.0, EG-15).
    return { ok: false, error: String(e.message || e).slice(0, 160) };
  }
}
function deadList() {
  if (!fs.existsSync(DEAD)) return [];
  return fs.readdirSync(DEAD).filter((x) => x.endsWith('.json')).map((x) => {
    try { return JSON.parse(fs.readFileSync(path.join(DEAD, x), 'utf8')); } catch (e) { return null; }
  }).filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
function deadRetry(id) {
  const r = withLock(() => {
    const rows = queueRows();
    const job = rows.find((x) => x.id === id);
    if (!job) return { error: 'нет задания ' + id };
    if (!job.failed && !job.done) return { error: 'задание не в разборе: ' + (job.status || 'в очереди') };
    job.failed = false;
    job.done = false;
    job.status = 'pending';
    job.why = '';
    job.attempts = 0;
    job.error = '';
    delete job.dead_letter_error;
    delete job.claim;
    queueReplace(rows);
    try { fs.rmSync(path.join(DEAD, id + '.json'), { force: true }); } catch (e) { /* уже нет */ }
    return { job };
  });
  return r;
}

const CFG = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  } catch (e) {
    return {};
  }
})();

const probe = CFG.probe || {};
const models = CFG.models || { fast: 'llama3.1:8b', deep: 'qwen3:30b' };
const th = CFG.thresholds || { hot: 85, warm: 75, coolWait: 120 };

function knownHosts() {
  return probe.knownHosts ? String(probe.knownHosts) : path.join(ROOT, 'data', 'known_hosts');
}

// почему ssh не пустил — от этого зависит, что сказать человеку
function classify(err) {
  const e = String(err || '');
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|no .{0,30}host key is known|no matching host key|Проверка ключа хоста|изменился ключ/i.test(e)) return 'untrusted';
  if (/Permission denied|Too many authentication failures|no such identity|Отказано в доступе/i.test(e)) return 'auth';
  return 'unreachable';
}

function sshRaw(cmd) {
  if (!probe.host) return { ok: false, state: 'noprobe', out: '', err: '' };
  const a = [
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UserKnownHostsFile=' + knownHosts(),
    '-o', 'BatchMode=yes',
    '-o', 'LogLevel=ERROR',
    '-o', 'ConnectTimeout=6',
  ];
  if (probe.sshKey) a.unshift('-i', probe.sshKey);
  a.push('root@' + probe.host, cmd);
  try {
    const out = execFileSync('ssh', a, { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, state: 'ok', out: String(out || '').trim(), err: '' };
  } catch (e) {
    const err = String((e.stderr && e.stderr.toString()) || e.message || '');
    return { ok: false, state: classify(err), out: String(e.stdout || ''), err };
  }
}

function state() {
  if (!probe.host) return { online: null, temp: null, busy: '', error: 'noprobe' };
  const r = sshRaw('cat ' + (probe.tempPath || '/sys/class/thermal/thermal_zone0/temp'));
  if (!r.ok) return { online: false, temp: null, busy: '', error: r.state };
  const temp = Math.round(Number(r.out) / 1000);
  const ps = probe.psCommand ? sshRaw(probe.psCommand) : { ok: false, out: '' };
  const busy = ps.ok && ps.out && new RegExp(models.deep.split(':')[0], 'i').test(ps.out) ? 'deep' : ps.ok && ps.out ? 'fast' : '';
  return { online: true, temp, busy, error: '' };
}

function decide(task, st) {
  const complex = /акт|смет|дефект|документ|разбер|анализ|сверь|реестр|отчёт|отчет|report|document|analy/i.test(task);
  if (st.online === false) {
    if (st.error === 'untrusted') {
      return { model: '', wait: th.coolWait, reason: 'host key unknown or changed — check and add it: node tools/anycast.js trust' };
    }
    if (st.error === 'auth') {
      return { model: '', wait: th.coolWait, reason: 'key rejected — check probe.sshKey' };
    }
    return { model: '', wait: th.coolWait, reason: 'device unreachable — queue the task' };
  }
  if (st.temp != null && st.temp >= th.hot) return { model: models.fast, wait: th.coolWait, reason: 'device ' + st.temp + 'C — cool down first' };
  if (st.temp != null && st.temp >= th.warm) return { model: models.fast, wait: 0, reason: 'device ' + st.temp + 'C — small model only' };
  if (complex) return { model: models.deep, wait: 0, reason: 'complex task, ' + (st.temp != null ? st.temp + 'C' : 'no probe') + ' — deep model' };
  return { model: models.fast, wait: 0, reason: 'simple task — fast model' };
}

// --- очередь и доставка работы -------------------------------------------------
// Anycast не только выбирает исполнителя, но и доводит задачу: отдаёт модели на
// устройстве, локальной модели или, если все заняты, кладёт в очередь и публикует
// событие в шину — работу подхватит другой агент.

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (e) {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* ждём */ }
  }
}

function idemKey(task, prompt) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(String(task) + '\u0000' + String(prompt || '')).digest('hex').slice(0, 16);
}

function queueAdd(job) {
  fs.mkdirSync(DATA, { recursive: true });
  // drain перезаписывает файл целиком, поэтому постановка идёт под тем же замком:
  // иначе dispatch между чтением и записью drain терялся бы вместе с задачей.
  const waitMs = Number(process.env.ANYCAST_QUEUE_WAIT_MS || 30000);
  const deadline = Date.now() + waitMs;
  let locked = lockAcquire();
  while (!locked && Date.now() < deadline) {
    sleepSync(50);
    locked = lockAcquire();
  }
  try {
  const idem = job.idem || idemKey(job.task, job.prompt);
  // идемпотентность постановки: та же задача уже ждёт — вторую не заводим
  const existing = queueRows().find((r) => !r.done && !r.failed && r.idem && r.idem === idem);
  if (existing) return { ...existing, duplicate: true };
  const row = {
    id: 'q' + Date.now().toString(36),
    at: new Date().toISOString(),
    attempts: 0,
    ...job,
    allowLocal: job.allowLocal === true,
    idem,
  };
  fs.appendFileSync(QUEUE, JSON.stringify(row) + '\n', 'utf8');
  return row;
  } finally {
    if (locked) lockRelease();
  }
}

// -------- замок drain: атомарный, с heartbeat и освобождением по владельцу ----
// Каталог создаётся атомарно (mkdir), содержимое пишется внутрь уже созданного
// каталога — второй процесс не может прочитать половину файла. Живость замка —
// mtime каталога, его продлевает heartbeat. Просроченный замок перехватывается
// переименованием: rename может выиграть только один процесс.
const LOCK_DIR = path.join(DATA, 'anycast.lock.d');
const LOCK_OWNER_FILE = path.join(LOCK_DIR, 'owner.json');
const LEASE_MS = Number(process.env.ANYCAST_LEASE_MS || 5 * 60 * 1000);
const HEARTBEAT_MS = Math.max(50, Math.floor(LEASE_MS / 3));
const OWNER = 'drain-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
let heartbeatTimer = null;

function lockOwner() {
  try { return JSON.parse(fs.readFileSync(LOCK_OWNER_FILE, 'utf8')); } catch (e) { return null; }
}

function lockAge() {
  try { return Date.now() - fs.statSync(LOCK_DIR).mtimeMs; } catch (e) { return null; }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    try {
      const owner = lockOwner();
      if (!owner || owner.owner !== OWNER) { stopHeartbeat(); return; }
      fs.utimesSync(LOCK_DIR, new Date(), new Date());
    } catch (e) {
      stopHeartbeat();
    }
  }, HEARTBEAT_MS);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
}

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

function createLockDir() {
  try {
    fs.mkdirSync(LOCK_DIR);
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeFileSync(LOCK_OWNER_FILE, JSON.stringify({ owner: OWNER, pid: process.pid, at: Date.now() }), 'utf8');
  } catch (e) {}
  return true;
}

function lockAcquire() {
  fs.mkdirSync(DATA, { recursive: true });
  for (let i = 0; i < 5; i += 1) {
    if (createLockDir()) { startHeartbeat(); return true; }
    const owner = lockOwner();
    if (owner && owner.owner === OWNER) { startHeartbeat(); return true; }
    const age = lockAge();
    if (age === null) continue;            // каталог исчез между проверками
    if (age <= LEASE_MS) return false;     // замок живой, второй drain ждёт
    // просроченный замок: переименование выигрывает только один процесс
    const tomb = LOCK_DIR + '.stale-' + OWNER + '-' + Date.now();
    try {
      fs.renameSync(LOCK_DIR, tomb);
    } catch (e) {
      continue;
    }
    try { fs.rmSync(tomb, { recursive: true, force: true }); } catch (e) {}
  }
  return false;
}

function lockRelease() {
  stopHeartbeat();
  const owner = lockOwner();
  if (!owner || owner.owner !== OWNER) return false; // чужой замок не трогаем
  try {
    fs.rmSync(LOCK_DIR, { recursive: true, force: true });
    return true;
  } catch (e) {
    return false;
  }
}

function queueRows() {
  try {
    return fs.readFileSync(QUEUE, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) {
    return [];
  }
}

function queueReplace(rows) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(QUEUE, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
}

function ollamaUrl(where) {
  // адреса можно переопределить переменными — это нужно тестам и переносу на другой стенд
  if (where === 'remote' && probe.host) {
    return process.env.ANYCAST_REMOTE_URL || String((CFG.ollama && CFG.ollama.remote) || ('http://' + probe.host + ':11434'));
  }
  return process.env.ANYCAST_LOCAL_URL || String((CFG.ollama && CFG.ollama.local) || 'http://127.0.0.1:11434');
}

function askModel(url, model, prompt, timeoutMs) {
  const payload = JSON.stringify({ model, prompt, stream: false, options: { num_predict: 900 } });
  const req = new (require('http').ClientRequest)(new URL('/api/generate', url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: timeoutMs || 180000,
  });
  return new Promise((resolve) => {
    let body = '';
    req.on('response', (res) => { res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.on('end', () => {
      try { resolve({ ok: true, text: String(JSON.parse(body).response || '') }); } catch (e) { resolve({ ok: false, why: 'ответ не JSON' }); }
    }); });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, why: 'таймаут' }); });
    req.on('error', (e) => resolve({ ok: false, why: String(e.message || e).slice(0, 100) }));
    req.write(payload);
    req.end();
  });
}

function doneEvent(task, delivered, model, extra) {
  const crypto = require('crypto');
  const at = new Date();
  const day = at.toISOString().slice(0, 10);
  const h = crypto.createHash('sha1').update(String(task) + '|' + String(delivered) + '|' + String(model)).digest('hex').slice(0, 12);
  return Object.assign({ task, delivered, model, at: at.toISOString(), idem: 'done-' + h + '-' + day }, extra || {});
}

function busPublish(topic, payload) {
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'bus.js'), 'publish', topic, '--json', JSON.stringify(payload)],
      { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    return true;
  } catch (e) {
    return false;
  }
}

// Доставить задачу: устройство → локальная модель → очередь и шина.
async function dispatch(task, opts) {
  const o = opts || {};
  const st = o.state || state();
  const d = decide(task, st);
  const localModel = (CFG.models && CFG.models.local) || 'qwen2.5:3b';

  // 1. устройство свободно и не перегрето — отдаём ему
  if (probe.host && d.model && !d.wait) {
    const r = await askModel(ollamaUrl('remote'), d.model, o.prompt || task, o.timeoutMs);
    if (r.ok) {
      busPublish('anycast.выполнено', doneEvent(task, 'remote', d.model, { reason: d.reason }));
      return { delivered: 'remote', model: d.model, text: r.text, reason: d.reason };
    }
  }

  // 2. своя машина: маленькая модель, если она вообще есть
  if (o.allowLocal === true) {
    const r = await askModel(ollamaUrl('local'), localModel, o.prompt || task, o.timeoutMs || 60000);
    if (r.ok) {
      busPublish('anycast.выполнено', doneEvent(task, 'local', localModel, { reason: 'remote busy or unavailable' }));
      return { delivered: 'local', model: localModel, text: r.text, reason: 'remote busy or unavailable' };
    }
  }

  // 3. все заняты — в очередь и событие в шину, чтобы подхватил другой агент
  const job = queueAdd({ task, prompt: o.prompt || '', model: d.model || localModel, reason: d.reason, temp: st.temp, busy: st.busy, wanted: 'any', allowLocal: o.allowLocal === true });
  const pub = busPublish('anycast.задача', { id: job.id, task, model: job.model });
  return { delivered: 'queued', queued: job, published: pub, reason: d.reason, busy: st.busy };
}

// Проход по очереди: пробуем доставить снова, после трёх попыток — в «на разбор».
async function drain(opts) {
  if (!lockAcquire()) {
    return [{ id: '(lock)', delivered: 'no', attempts: 0, busy: true }];
  }
  // тестовый крючок: удержать замок, чтобы проверить параллельный drain
  const holdMs = Number(process.env.ANYCAST_DRAIN_DELAY_MS || 0);
  if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs));
  try {
    const rows = queueRows();
    // мы единственный владелец замка: заявки прошлого упавшего drain снимаем
    for (const row of rows) {
      if (row.claim && row.claim.owner !== OWNER) delete row.claim;
    }
    const results = [];
    for (const job of rows) {
      if (job.done || job.failed) continue;
      if ((job.attempts || 0) >= 3) continue;
      job.claim = { owner: OWNER, at: Date.now() };
      queueReplace(rows);
      job.attempts = (job.attempts || 0) + 1;
    const st = state();
    const d = decide(job.task, st);
    let delivered = false;
    if (probe.host && d.model && !d.wait) {
      const r = await askModel(ollamaUrl('remote'), d.model, job.prompt || job.task, opts && opts.timeoutMs);
      if (r.ok) { job.done = true; job.delivered = 'remote'; job.answer = r.text; delivered = true; }
    }
    if (!delivered && job.allowLocal === true) {
      const localModel = (CFG.models && CFG.models.local) || 'qwen2.5:3b';
      const r = await askModel(ollamaUrl('local'), localModel, job.prompt || job.task, (opts && opts.timeoutMs) || 60000);
      if (r.ok) { job.done = true; job.delivered = 'local'; job.answer = r.text; delivered = true; }
    }
      if (!delivered && job.attempts >= 3) {
        job.failed = true;
        job.why = 'три попытки, никто не взял';
        const dl = deadLetter(job, job.why);
        if (!dl.ok) job.dead_letter_error = dl.error;
      }
      delete job.claim;
      busPublish('anycast.выполнено', doneEvent(job.task, job.delivered || 'no', job.model, {
        job: job.id,
        attempts: job.attempts,
        failed: Boolean(job.failed),
        idem: 'job-' + job.id + '-' + job.attempts + '-' + (job.failed ? 'fail' : 'ok'),
      }));
      results.push({ id: job.id, delivered: job.delivered || 'no', attempts: job.attempts, failed: Boolean(job.failed) });
      queueReplace(rows);
    }
    return results;
  } finally {
    lockRelease();
  }
}

// Ключ устройства принимается руками: сначала отпечатки, потом --accept.
// Автоматически не доверяем никому — иначе смысл known_hosts теряется.
function trust(args) {
  if (!probe.host) {
    console.log('probe.host не задан в config.json — принимать нечего');
    return 2;
  }
  const accept = args.includes('--accept');
  let scan = '';
  try {
    scan = execFileSync('ssh-keyscan', ['-T', '6', probe.host], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    console.log('ssh-keyscan не сработал: ' + String(e.message || '').split('\n')[0]);
    return 2;
  }
  const lines = String(scan || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) {
    console.log('ключи не получены — устройство молчит: ' + probe.host);
    return 2;
  }
  const tmp = path.join(ROOT, 'data', 'keyscan_' + Date.now() + '.tmp');
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
  let prints = '';
  try {
    prints = execFileSync('ssh-keygen', ['-lf', tmp], { encoding: 'utf8', timeout: 20000 });
  } catch (e) {
    prints = lines.join('\n');
  }
  try { fs.unlinkSync(tmp); } catch (e) {}
  console.log('ключи устройства ' + probe.host + ':');
  console.log(String(prints || '').trim());
  console.log('файл ключей: ' + knownHosts());
  if (!accept) {
    console.log('');
    console.log('сверь отпечатки с тем, что знаешь об устройстве, и повтори с --accept');
    return 0;
  }
  const file = knownHosts();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let kept = [];
  try {
    kept = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.split(' ')[0].split(',').includes(probe.host));
  } catch (e) {}
  fs.writeFileSync(file, kept.concat(lines).join('\n') + '\n', 'utf8');
  console.log('принято ключей: ' + lines.length + ' · записано в ' + file);
  return 0;
}

function main() {
  const rest = process.argv.slice(2);
  if ((rest[0] || '').toLowerCase() === 'trust') return trust(rest.slice(1));

  const json = rest.includes('--json');
  const task = rest.filter((a) => a !== '--json').join(' ').trim();
  if (!task) {
    console.log('usage: node tools/anycast.js "task text" | trust [--accept]');
    return 2;
  }
  const st = state();
  const d = decide(task, st);

  if (json) {
    console.log(JSON.stringify({ task, model: d.model, wait: d.wait, reason: d.reason, temp: st.temp, error: st.error }));
  } else {
    console.log('model:   ' + (d.model || '— queue'));
    console.log('reason:  ' + d.reason);
    if (d.wait) console.log('wait:    ' + d.wait + ' s');
    console.log('device:  ' + (st.online === null ? 'no probe configured' : st.online ? st.temp + ' °C' : st.error || 'unreachable'));
  }
  return d.model ? 0 : 3;
}

// Подкоманды: доставить работу, разобрать очередь, посмотреть состояние.
async function runSub(sub, rest) {
  const flag = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : ''; };
  if (sub === 'status') {
    const rows = queueRows();
    const waiting = rows.filter((r) => !r.done && !r.failed).length;
    const done = rows.filter((r) => r.done).length;
    const failed = rows.filter((r) => r.failed).length;
    console.log('очередь anycast: ждут ' + waiting + ' · доставлено ' + done + ' · на разборе ' + failed);
    for (const r of rows.filter((x) => !x.done && !x.failed).slice(-5)) {
      console.log('  ' + r.id + ' · попыток ' + (r.attempts || 0) + ' · ' + String(r.task).slice(0, 60));
    }
    return 0;
  }
  if (sub === 'dispatch') {
    const task = rest.filter((a) => !a.startsWith('--') && a !== flag('--prompt')).join(' ').trim();
    if (!task) { console.log('нужно: anycast.js dispatch "задача" [--prompt "текст для модели"]'); return 2; }
    const r = await dispatch(task, { prompt: flag('--prompt'), allowLocal: rest.includes('--local') });
    if (r.delivered === 'queued') {
      console.log('задача в очереди: ' + r.queued.id + ' · причина: ' + r.reason + (r.published ? ' · событие в шине' : ''));
      return 3;
    }
    console.log('исполнитель: ' + r.delivered + ' · модель ' + r.model + ' · ' + r.reason);
    if (r.text) console.log(r.text.slice(0, 4000));
    return 0;
  }
  if (sub === 'drain') {
    const res = await drain({ timeoutMs: Number(flag('--timeout') || 0) || undefined });
    if (!res.length) { console.log('очередь пуста'); return 0; }
    for (const r of res) console.log('  ' + r.id + ' · ' + r.delivered + ' · попыток ' + r.attempts + (r.failed ? ' · на разбор' : ''));
    console.log('разобрано: ' + res.filter((r) => r.delivered !== 'no').length + ' из ' + res.length);
    return 0;
  }
  console.log('неизвестная команда: ' + sub);
  return 2;
}

// -------- задания с файлом: очередь как транспорт между машинами ----------
// Модельное задание спрашивает модель; файловое (например, разбор акта) несёт файл
// и возвращает результат. Задание берётся в аренду worker'ом (на ASUS это его
// рабочий), поэтому два узла не разбирают один и тот же акт.
function fileSha(file) {
  try { return require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (e) { return ''; }
}

function withLock(fn) {
  const waitMs = Number(process.env.ANYCAST_QUEUE_WAIT_MS || 30000);
  const deadline = Date.now() + waitMs;
  let locked = lockAcquire();
  while (!locked && Date.now() < deadline) { sleepSync(50); locked = lockAcquire(); }
  if (!locked) return { error: 'очередь занята другим узлом' };
  try { return fn(); } finally { lockRelease(); }
}

function jobAdd(opts) {
  const file = String(opts.file || '');
  if (!file) return { error: 'нужен --file' };
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(abs)) return { error: 'файла нет: ' + file };
  const sha = fileSha(abs);
  const idem = String(opts.idem || sha.slice(0, 16));
  return withLock(() => {
    const rows = queueRows();
    const dup = rows.find((r) => r.kind && !r.done && !r.failed && r.idem === idem);
    if (dup) return { duplicate: true, job: dup };
    const row = {
      id: 'j' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      at: new Date().toISOString(),
      kind: String(opts.kind || 'act_parse'),
      task: String(opts.task || 'разбери акт'),
      file: path.relative(ROOT, abs).replace(/\\/g, '/'),
      sha256: sha,
      idem,
      status: 'pending',
      claim: null,
      attempts: 0,
    };
    rows.push(row);
    queueReplace(rows);
    return { job: row };
  });
}

function jobTake(worker, leaseMs) {
  if (!worker) return { error: 'нужен --worker' };
  return withLock(() => {
    const rows = queueRows();
    const now = Date.now();
    const job = rows.find((r) => r.kind && !r.done && !r.failed
      && (!r.claim || !r.claim.until || Date.parse(r.claim.until) < now));
    if (!job) return { job: null };
    job.generation = Number(job.generation || 0) + 1;
    job.claim = { owner: String(worker), until: new Date(now + Number(leaseMs || 60000)).toISOString(), gen: job.generation };
    job.attempts = Number(job.attempts || 0) + 1;
    queueReplace(rows);
    return { job };
  });
}

function jobComplete(id, result, worker) {
  return withLock(() => {
    const rows = queueRows();
    const job = rows.find((r) => r.id === id);
    if (!job) return { error: 'нет задания ' + id };
    const guard = checkOwner(job, worker);
    if (guard) return { error: guard };
    job.result = result;
    job.done = true;
    job.status = 'done';
    job.done_at = new Date().toISOString();
    queueReplace(rows);
    busPublish('anycast.выполнено', { id: job.id, kind: job.kind, task: job.task, by: 'job' });
    return { job };
  });
}

function jobFail(id, why, worker) {
  return withLock(() => {
    const rows = queueRows();
    const job = rows.find((r) => r.id === id);
    if (!job) return { error: 'нет задания ' + id };
    const guard = checkOwner(job, worker);
    if (guard) return { error: guard };
    job.failed = true;
    job.status = 'failed';
    job.error = String(why || '').slice(0, 200);
    const dl = deadLetter(job, why);
    if (!dl.ok) job.dead_letter_error = dl.error;
    queueReplace(rows);
    return { job, dead_letter: dl.ok ? 'ok' : ('error: ' + dl.error) };
  });
}

// завершить или провалить задание может только тот, кто держит живую аренду,
// и только в её текущем поколении (fencing): старый исполнитель после перехвата
// аренды записать результат уже не сможет
function checkOwner(job, worker) {
  if (!worker) return 'нужен --worker (кто завершает задание)';
  if (!job.claim) return 'задание не взято в работу';
  if (job.claim.owner !== worker) return 'задание принадлежит ' + job.claim.owner;
  if (job.claim.gen != null && job.claim.gen !== job.generation) return 'аренда перехвачена другим поколением';
  if (job.claim.until && Date.parse(job.claim.until) < Date.now()) return 'аренда истекла — возьмите задание заново';
  return '';
}

function jobGet(id) { return queueRows().find((r) => r.id === id) || null; }
function jobList() { return queueRows().filter((r) => r.kind); }

function runJob(rest) {
  const sub = (rest[0] || '').toLowerCase();
  const flag = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : ''; };
  if (sub === 'add') {
    const r = jobAdd({ kind: flag('--kind') || 'act_parse', file: flag('--file'), task: flag('--task'), idem: flag('--idem') });
    if (r.error) { console.log('ОТКАЗ: ' + r.error); return 2; }
    if (r.duplicate) { console.log('уже в очереди: ' + r.job.id + ' · ' + r.job.file); return 0; }
    console.log('задание в очереди: ' + r.job.id + ' · ' + r.job.kind + ' · ' + r.job.file.slice(-40) + ' · sha ' + r.job.sha256.slice(0, 12));
    return 0;
  }
  if (sub === 'take') {
    const r = jobTake(flag('--worker'), flag('--lease-ms'));
    if (r.error) { console.log('ОТКАЗ: ' + r.error); return 2; }
    if (!r.job) { console.log('нет заданий'); return 0; }
    console.log(JSON.stringify({ id: r.job.id, kind: r.job.kind, file: r.job.file, sha256: r.job.sha256, task: r.job.task }));
    return 0;
  }
  if (sub === 'complete') {
    const id = rest[1] || '';
    const file = flag('--result');
    if (!id || !file) { console.log('нужно: anycast.js job complete <id> --result <файл.json>'); return 2; }
    const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
    let result;
    try { result = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) { console.log('результат не читается: ' + e.message); return 2; }
    const r = jobComplete(id, result, flag('--worker'));
    if (r.error) { console.log('ОТКАЗ: ' + r.error); return 1; }
    console.log('задание выполнено: ' + r.job.id + ' · позиций ' + ((r.job.result && r.job.result.positions || []).length));
    return 0;
  }
  if (sub === 'fail') {
    const id = rest[1] || '';
    const why = flag('--why') || 'ошибка разбора';
    const r = jobFail(id, why, flag('--worker'));
    if (r.error) { console.log('ОТКАЗ: ' + r.error); return 1; }
    console.log('задание помечено как неудачное: ' + r.job.id + ' · ' + why);
    return 0;
  }
  if (sub === 'get') {
    const id = rest[1] || '';
    const job = jobGet(id);
    if (!job) { console.log('нет задания ' + id); return 1; }
    console.log(JSON.stringify(job));
    return 0;
  }
  if (sub === 'list' || !sub) {
    const jobs = jobList();
    console.log('заданий: ' + jobs.length);
    for (const j of jobs) {
      console.log('  ' + j.id.padEnd(14) + String(j.status).padEnd(9) + (j.file || '').slice(-30) + (j.claim ? ' · владелец ' + j.claim.owner : ''));
    }
    return 0;
  }
  if (sub === 'dead') {
    const what = (rest[1] || 'list').toLowerCase();
    const id = rest[2] || '';
    if (what === 'list') {
      const list = deadList();
      if (!list.length) { console.log('на разборе пусто'); return 0; }
      console.log('на разборе: ' + list.length);
      for (const d of list) {
        console.log('  ' + String(d.id).padEnd(14) + String(d.kind).padEnd(10) + String(d.file).slice(-26) + ' · ' + String(d.why).slice(0, 60));
      }
      console.log('дальше: anycast.js dead show <id> · anycast.js dead retry <id>');
      return 0;
    }
    if (what === 'show') {
      const d = deadList().find((x) => x.id === id);
      if (!d) { console.log('нет записи ' + id); return 1; }
      console.log(JSON.stringify(d, null, 1));
      return 0;
    }
    if (what === 'retry') {
      const r = deadRetry(id);
      if (r.error) { console.log('ОТКАЗ: ' + r.error); return 1; }
      console.log('задание вернулось в очередь: ' + r.job.id + ' · попытки обнулены');
      return 0;
    }
    console.log('команды: dead list | dead show <id> | dead retry <id>');
    return 2;
  }
  console.log('команды: job add|take|complete|fail|get|list · dead list|show|retry');
  return 2;
}

module.exports = { decide, classify, state, knownHosts, dispatch, drain, queueAdd, queueRows, lockAcquire, lockRelease, lockOwner, LOCK_DIR, OWNER, idemKey, jobAdd, jobTake, jobComplete, jobFail, jobGet, jobList, deadLetter, deadList, deadRetry, DEAD };

if (require.main === module) {
  const rest = process.argv.slice(2);
  const sub = (rest[0] || '').toLowerCase();
  if (sub === 'dispatch' || sub === 'drain' || sub === 'status') {
    runSub(sub, rest.slice(1)).then((c) => process.exit(c)).catch((e) => { console.log('ошибка: ' + e.message); process.exit(1); });
  } else if (sub === 'job') {
    process.exit(runJob(rest.slice(1)));
  } else if (sub === 'dead') {
    // внутри runJob ветка dead ждёт полный список аргументов: ['dead', 'list', id]
    process.exit(runJob(rest));
  } else {
    process.exit(main());
  }
}
