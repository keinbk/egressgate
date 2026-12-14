// Единая проверка узла сети (аудит 0.79.0, EG-07):
//   удостоверение (кто это, права, срок, отзыв)
//   + паспорт (что умеет, профиль, отпечаток ключа, подпись узла)
//   + запись работника (heartbeat, runtime-состояние).
//
// Для работника с привязкой (identity) паспорт обязателен: профиль и capabilities
// в workers.json должны совпадать с подписанным паспортом, а паспорт — быть
// подписан ключом удостоверения. Локальный стенд без identity (workers.json без
// привязки) сохраняет прежнее поведение.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const identities = require('./identities');
const passport = require('../passport');

function fingerprint(pem) {
  try {
    const der = crypto.createPublicKey(String(pem)).export({ type: 'spki', format: 'der' });
    return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
  } catch (e) { return ''; }
}

function passportFile(node) {
  return path.join(passport.DIR, String(node) + '.json');
}

function readPassport(node) {
  try { return JSON.parse(fs.readFileSync(passportFile(node), 'utf8')); } catch (e) { return null; }
}

// checkWorker(w) → { ok, why, mode, identity, passport }
function checkWorker(w) {
  if (!w || !w.id) return { ok: false, why: 'нет записи работника', mode: 'local' };
  const hasIdentity = Boolean(w.identity);
  if (!hasIdentity) return { ok: true, why: '', mode: 'local' };

  const a = identities.loadChecked(w.identity);
  if (!a.ok) return { ok: false, why: 'удостоверение работника не действует: ' + a.why, mode: 'identity' };
  const pass = readPassport(w.id);
  if (!pass) return { ok: false, why: 'нет опубликованного паспорта узла ' + w.id, mode: 'identity' };
  const pv = passport.verify(pass);
  if (!pv.ok) return { ok: false, why: 'паспорт узла не прошёл проверку: ' + pv.why, mode: 'identity' };
  if (String(pass.node) !== String(w.id)) return { ok: false, why: 'паспорт принадлежит другому узлу', mode: 'identity' };
  if (pass.signed_by !== 'узел') return { ok: false, why: 'паспорт подписан системой, а не ключом узла', mode: 'identity' };
  if (String(pass.key || '') !== fingerprint(a.rec.pubkey)) {
    return { ok: false, why: 'отпечаток ключа паспорта не совпадает с удостоверением', mode: 'identity' };
  }
  if (String(pass.profile || '') !== String(w.profile_id || '')) {
    return { ok: false, why: 'профиль работника не совпадает с паспортом', mode: 'identity' };
  }
  const can = Array.isArray(pass.can) ? pass.can : [];
  const caps = Array.isArray(w.capabilities) ? w.capabilities : [];
  const missing = caps.filter((c) => !can.includes(c));
  if (missing.length) return { ok: false, why: 'паспорт не подтверждает capabilities: ' + missing.join(', '), mode: 'identity' };
  return { ok: true, why: '', mode: 'identity', identity: a.rec, passport: pass };
}

module.exports = { checkWorker, readPassport, passportFile, fingerprint };
