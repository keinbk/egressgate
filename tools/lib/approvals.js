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
// Подпись: ed25519, сообщение "approve:<команда>", ключ берётся из действующего
// удостоверения (подпись системы, не отозвано, не истекло).
const fs = require('fs');
const crypto = require('crypto');
const atomic = require('./atomic');

const TTL_MIN = 15;

function message(cmd) {
  return 'approve:' + String(cmd || '');
}

function load(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch (e) {
    return [];
  }
}

function save(file, list) {
  atomic.writeJsonAtomic(file, list.slice(-200));
}

// resolve(actor) → { ok, rec, why }: действующее удостоверение с публичным ключом.
function verifyRecord(rec, resolve) {
  if (!rec || !rec.actor || !rec.proof) return { ok: false, why: 'подтверждение без подписи владельца' };
  const a = resolve(rec.actor);
  if (!a || !a.ok) return { ok: false, why: (a && a.why) || 'нет удостоверения' };
  if (rec.message !== message(rec.cmd)) return { ok: false, why: 'подпись не на эту команду' };
  try {
    const key = crypto.createPublicKey(a.rec.pubkey);
    const ok = crypto.verify(null, Buffer.from(rec.message, 'utf8'), key, Buffer.from(String(rec.proof || ''), 'base64'));
    return ok ? { ok: true, rec: a.rec } : { ok: false, why: 'подпись не сходится' };
  } catch (e) {
    return { ok: false, why: 'подпись не читается' };
  }
}

// add: записывает подтверждение. Без подписи и личности не пишет ничего.
function add(file, cmd, opts) {
  const o = opts || {};
  if (!o.actor) return { ok: false, why: 'нужна личность: --as <id с правом danger:approve>' };
  if (!o.proof) return { ok: false, why: 'нужна подпись владельца: --proof <base64>' };
  if (!String(o.comment || '').trim()) return { ok: false, why: 'нужна причина: --comment "что сказал владелец"' };
  const rec = {
    cmd: String(cmd),
    comment: String(o.comment).slice(0, 200),
    at: new Date().toISOString(),
    at_local: new Date().toTimeString().slice(0, 5),
    ts: Date.now(),
    used: false,
    actor: String(o.actor),
    message: message(cmd),
    proof: String(o.proof),
  };
  const list = load(file);
  list.push(rec);
  save(file, list);
  return { ok: true, rec };
}

// match: находит непросроченное неподписанное-непроверенное подтверждение и гасит его.
// Проверка подписи обязательна: правка approvals.json без ключа владельца не сработает.
function match(file, cmd, resolve) {
  const now = Date.now();
  const all = load(file);
  const fresh = all.filter((a) => !a.used && now - (a.ts || new Date(a.at).getTime()) < TTL_MIN * 60000);
  const hit = fresh.find((a) => {
    const approved = String(a.cmd || '');
    if (approved === cmd) return true;
    if (approved.endsWith('*')) return cmd.startsWith(approved.slice(0, -1));
    return false;
  });
  if (!hit) return { ok: false, why: '' };
  const v = verifyRecord(hit, resolve);
  if (!v.ok) return { ok: false, why: 'подтверждение недействительно: ' + v.why };
  hit.used = true;
  hit.used_at = new Date().toISOString();
  save(file, all);
  return { ok: true, rec: hit, by: v.rec };
}

module.exports = { TTL_MIN, message, load, save, add, match, verifyRecord };
