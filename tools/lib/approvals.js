// Подтверждения владельца на опасные команды: подписанные и одноразовые.
//
// Было: approve "<команда>" --comment "..." писал запись без личности и подписи,
// а acl/exec верили ей на слово. Агент мог сам себе выдать согласие и применить
// его. Стало: запись подтверждения — это решение владельца, подписанное его
// ключом на конкретную команду, и подпись перепроверяется в момент применения.
//
// ВАЖНО, где это работает: подпись защищает только если ключ владельца и ключ
// агента разведены (отдельный пользователь, отдельный DSH_HOME, телефон). На одной
// машине с общим доступом к data/keys и identities агент выпускает себе удостоверение
// с правом danger:approve и подписывает подтверждение сам — границы доверия нет
// (внешний аудит 13.12.2026, исправление в работе).
//
// Подпись: ed25519, сообщение "approve:<команда>:<ts>", где ts — время в мс,
// ключ берётся из действующего удостоверения (подпись системы, не отозвано,
// не истекло). ts входит в подпись, поэтому его нельзя подменить, чтобы
// «продлить» старое «да»; used и ts дополнительно закрыты подписью системы
// (approvals.json.sig) — правка used или ts руками ломает целостность (аудит 0.79.0).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const atomic = require('./atomic');
const signing = require('./signing');
const lock = require('./lock');

const TTL_MIN = 15;

function message(cmd, ts) {
  return 'approve:' + String(cmd || '') + ':' + String(ts == null ? '' : ts);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sigFile(file) {
  return file + '.sig';
}

function load(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch (e) {
    return [];
  }
}

// Целостность файла подтверждений: подпись системы над текущими байтами файла.
function loadVerified(file) {
  if (!fs.existsSync(file)) return { ok: true, list: [] };
  let raw;
  try { raw = fs.readFileSync(file); } catch (e) { return { ok: false, why: 'файл подтверждений не читается', list: [] }; }
  let d;
  try { d = JSON.parse(raw.toString('utf8')); } catch (e) { return { ok: false, why: 'файл подтверждений не читается', list: [] }; }
  if (!Array.isArray(d)) return { ok: false, why: 'файл подтверждений испорчен', list: [] };
  if (!d.length) return { ok: true, list: d };
  const metaPath = sigFile(file);
  if (!fs.existsSync(metaPath)) {
    return { ok: false, why: 'подтверждение недействительно: нет подписи файла — файл меняли', list: [] };
  }
  let meta;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) {
    return { ok: false, why: 'подтверждение недействительно: подпись файла не читается', list: [] };
  }
  if (!meta || meta.sha256 !== sha256(raw)) {
    return { ok: false, why: 'подтверждение недействительно: файл изменён после подписи', list: [] };
  }
  const body = { ...meta };
  const sig = body.signature;
  delete body.signature;
  if (!signing.verify(body, sig)) {
    return { ok: false, why: 'подтверждение недействительно: подпись файла не сходится', list: [] };
  }
  return { ok: true, list: d };
}

function save(file, list) {
  const rows = list.slice(-200);
  atomic.writeJsonAtomic(file, rows);
  const raw = fs.readFileSync(file);
  const meta = {
    file: path.basename(file),
    sha256: sha256(raw),
    at: new Date().toISOString(),
  };
  meta.signature = signing.sign(meta);
  fs.writeFileSync(sigFile(file), JSON.stringify(meta, null, 1), 'utf8');
}

// resolve(actor) → { ok, rec, why }: действующее удостоверение с публичным ключом.
function verifyRecord(rec, resolve) {
  if (!rec || !rec.actor || !rec.proof) return { ok: false, why: 'подтверждение без подписи владельца' };
  const a = resolve(rec.actor);
  if (!a || !a.ok) return { ok: false, why: (a && a.why) || 'нет удостоверения' };
  const ts = Number(rec.ts);
  if (!Number.isFinite(ts) || ts <= 0) return { ok: false, why: 'в подтверждении нет подписанного времени' };
  const expected = message(rec.cmd, ts);
  if (rec.message !== expected) return { ok: false, why: 'подпись не на эту команду и время' };
  try {
    const key = crypto.createPublicKey(a.rec.pubkey);
    const ok = crypto.verify(null, Buffer.from(expected, 'utf8'), key, Buffer.from(String(rec.proof || ''), 'base64'));
    return ok ? { ok: true, rec: a.rec } : { ok: false, why: 'подпись не сходится' };
  } catch (e) {
    return { ok: false, why: 'подпись не читается' };
  }
}

// add: записывает подтверждение. Без подписи, личности и времени подписи не пишет ничего.
function add(file, cmd, opts) {
  const o = opts || {};
  if (!o.actor) return { ok: false, why: 'нужна личность: --as <id с правом danger:approve>' };
  if (!o.proof) return { ok: false, why: 'нужна подпись владельца: --proof <base64>' };
  if (!String(o.comment || '').trim()) return { ok: false, why: 'нужна причина: --comment "что сказал владелец"' };
  const ts = Number(o.ts);
  if (!Number.isFinite(ts) || ts <= 0) return { ok: false, why: 'нужно время подписи --ts (мс или ISO)' };
  const cur = loadVerified(file);
  if (!cur.ok) return { ok: false, why: cur.why };
  const rec = {
    cmd: String(cmd),
    comment: String(o.comment).slice(0, 200),
    at: new Date(ts).toISOString(),
    at_local: new Date(ts).toTimeString().slice(0, 5),
    ts,
    used: false,
    actor: String(o.actor),
    message: message(cmd, ts),
    proof: String(o.proof),
  };
  const list = cur.list;
  list.push(rec);
  save(file, list);
  return { ok: true, rec };
}

// Маска «*»: tail должен быть одним чистым сегментом без «..» и разделителей,
// иначе «rm -rf /x/*» покрывает «rm -rf /x/../data» (аудит 0.79.0).
function maskMatches(approved, cmd) {
  if (approved === cmd) return true;
  if (!approved.endsWith('*')) return false;
  const prefix = approved.slice(0, -1);
  if (!prefix || !cmd.startsWith(prefix)) return false;
  const tail = cmd.slice(prefix.length);
  if (!tail) return false;
  if (tail.includes('/') || tail.includes('\\') || tail.includes('..')) return false;
  return true;
}

// match: находит непросроченное подтверждение и гасит его.
// Проверка подписи и целостности файла обязательна: правка approvals.json без
// ключа владельца (и подписи системы над файлом) не сработает.
// Чтение, проверка и гашение — под одним общим замком: два процесса не могут
// одновременно потребить одно и то же «да» (аудит 0.79.0, EG-03).
function match(file, cmd, resolve) {
  const held = lock.acquire(path.dirname(file), 'approvals', { waitMs: 15000, staleMs: 20000 });
  if (!held.ok) return { ok: false, why: 'подтверждение занято другим процессом — повтори' };
  try {
    const loaded = loadVerified(file);
    if (!loaded.ok) return { ok: false, why: loaded.why };
    const now = Date.now();
    const all = loaded.list;
    const fresh = all.filter((a) => {
      if (!a || a.used) return false;
      const ts = Number(a.ts);
      return Number.isFinite(ts) && ts > 0 && now - ts >= -60000 && now - ts < TTL_MIN * 60000;
    });
    const hit = fresh.find((a) => maskMatches(String(a.cmd || ''), String(cmd)));
    if (!hit) return { ok: false, why: '' };
    const v = verifyRecord(hit, resolve);
    if (!v.ok) return { ok: false, why: 'подтверждение недействительно: ' + v.why };
    hit.used = true;
    hit.used_at = new Date().toISOString();
    try {
      save(file, all);
    } catch (e) {
      return { ok: false, why: 'не удалось погасить подтверждение: ' + String(e.message).slice(0, 80) };
    }
    return { ok: true, rec: hit, by: v.rec };
  } finally {
    held.release();
  }
}

module.exports = { TTL_MIN, message, load, loadVerified, save, add, match, verifyRecord };
