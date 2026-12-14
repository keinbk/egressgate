// Ключи для подписи сертификатов (ed25519).
//
//   node tools/keys.js init     создать пару ключей в data/keys
//   node tools/keys.js info     показать отпечаток
//   node tools/keys.js rotate   ротация: старые ключи в data/keys.old, новый ключ в data/keys
//
// Приватный ключ не попадает в git (data/ в .gitignore) и никуда не отправляется.
//
// Ротация (аудит 13.12.2026): раньше приходилось руками делать `mv keys keys.old` и
// надеяться, что старые подписи ещё проверятся. Теперь verify смотрит и текущий public.pem,
// и data/keys.old/public.pem, а rotate делает всё одной командой: старые ключи отдельно,
// новый ключ на месте, отпечатки напечатаны.

const fs = require('fs');
const path = require('path');
const signing = require('./lib/signing');

const cmd = (process.argv[2] || 'info').toLowerCase();

if (cmd === 'init') {
  if (fs.existsSync(signing.PRIV)) {
    console.log('ключи уже есть · отпечаток ' + signing.fingerprint());
  } else {
    signing.ensureKeys();
    console.log('ключи созданы · отпечаток ' + signing.fingerprint());
  }
  process.exit(0);
}

if (cmd === 'info') {
  if (!fs.existsSync(signing.PRIV)) {
    console.log('ключей нет — создай: node tools/keys.js init');
    process.exit(3);
  }
  console.log('публичный ключ: ' + signing.PUB);
  console.log('отпечаток:      ' + signing.fingerprint());
  console.log('приватный:      ' + signing.PRIV + ' (в git не попадает)');
  const oldPub = path.join(path.dirname(signing.DIR), 'keys.old', 'public.pem');
  if (fs.existsSync(oldPub)) {
    let fp = '';
    try {
      const crypto = require('crypto');
      const der = crypto.createPublicKey(fs.readFileSync(oldPub, 'utf8')).export({ type: 'spki', format: 'der' });
      fp = crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
    } catch (e) { fp = '?'; }
    console.log('старый ключ:    ' + oldPub + ' · отпечаток ' + fp + ' (проверяет старые подписи)');
  }
  process.exit(0);
}

if (cmd === 'rotate') {
  if (!fs.existsSync(signing.PRIV)) {
    console.log('нет текущего ключа — создай: node tools/keys.js init');
    process.exit(3);
  }
  const ROOT = path.join(__dirname, '..');
  const dataDir = path.dirname(signing.DIR);
  const oldDir = path.join(dataDir, 'keys.old');
  const prevDir = path.join(dataDir, 'keys.old.prev');
  const beforeFp = signing.fingerprint();
  const oldPubPem = fs.readFileSync(signing.PUB, 'utf8');

  // Что было подписано до ротации: фиксируем хеши существующих документов.
  // После ротации старый публичный ключ принимается ТОЛЬКО для этих документов
  // (аудит 0.79.0: старый ключ оставался доверенным бессрочно и мог выписать
  // новое удостоверение задним числом).
  const dirs = [path.join(dataDir, 'identities'), path.join(dataDir, 'context'), path.join(dataDir, 'certs')];
  if (process.env.EGRESSGATE_CERTS) dirs.push(String(process.env.EGRESSGATE_CERTS));
  else dirs.push(path.join(ROOT, 'certs'));
  const seen = new Set();
  const allowed = new Set();
  for (const d of dirs) {
    let names;
    try { names = fs.readdirSync(d); } catch (e) { continue; }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      const p = path.resolve(d, n);
      if (seen.has(p)) continue;
      seen.add(p);
      let obj;
      try { obj = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { continue; }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !obj.signature) continue;
      if (!signing.verifyWithPem(oldPubPem, obj, obj.signature)) continue;
      for (const h of signing.signedHashes(obj).keys()) allowed.add(h);
    }
  }

  // RouteDecision в задачах подписан системой — фиксируем его хеши так же, как
  // удостоверения/сертификаты, иначе после ротации старые задачи перестанут
  // проходить проверку подписи маршрута.
  try {
    const tFile = path.join(dataDir, 'tasks.json');
    if (fs.existsSync(tFile)) {
      const doc = JSON.parse(fs.readFileSync(tFile, 'utf8'));
      const tasks = Array.isArray(doc) ? doc : (Array.isArray(doc.tasks) ? doc.tasks : []);
      for (const t of tasks) {
        const rd = t && t.route_decision;
        if (!rd || typeof rd !== 'object' || !rd.signature) continue;
        if (!signing.verifyWithPem(oldPubPem, rd, rd.signature)) continue;
        for (const h of signing.signedHashes(rd).keys()) allowed.add(h);
      }
    }
  } catch (e) { /* повреждённый tasks.json не повод ронять ротацию ключей */ }

  // Журнал удостоверений (index.jsonl) и его подписанная голова тоже подписаны
  // системным ключом — переносим их хеши в список доверия.
  try {
    const idxFile = path.join(dataDir, 'identities', 'index.jsonl');
    if (fs.existsSync(idxFile)) {
      const lines = fs.readFileSync(idxFile, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        let rec; try { rec = JSON.parse(line); } catch (e) { continue; }
        if (!rec || !rec.signature) continue;
        const body = { ...rec };
        delete body.hash;
        delete body.signature;
        if (!signing.verifyWithPem(oldPubPem, body, rec.signature)) continue;
        for (const h of signing.signedHashes(body).keys()) allowed.add(h);
      }
    }
    const headFile = path.join(dataDir, 'identities', 'index.head.json');
    if (fs.existsSync(headFile)) {
      const head = JSON.parse(fs.readFileSync(headFile, 'utf8'));
      if (head && head.signature) {
        const body = { ...head };
        delete body.signature;
        if (signing.verifyWithPem(oldPubPem, body, head.signature)) {
          for (const h of signing.signedHashes(body).keys()) allowed.add(h);
        }
      }
    }
  } catch (e) { /* повреждённый журнал удостоверений не повод ронять ротацию */ }

  // Старые записи доверия переносим, новую — добавляем для уходящего ключа.
  const prevTrust = signing.readTrust();
  const entries = (prevTrust.ok ? prevTrust.keys : []).filter((k) => k && k.fingerprint !== beforeFp);
  entries.push({
    fingerprint: beforeFp,
    pem: oldPubPem,
    retired: new Date().toISOString(),
    allowed: [...allowed],
  });

  // Старый приватный ключ уничтожаем: компрометация после ротации не должна давать
  // новых подписей. Prev-архив больше не храним (третий доверенный ключ не нужен).
  try { fs.rmSync(prevDir, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch (e) {}
  fs.renameSync(signing.DIR, oldDir);
  try { fs.rmSync(path.join(oldDir, 'private.pem'), { force: true }); } catch (e) {}
  signing.ensureKeys();
  const afterFp = signing.fingerprint();

  const trustBody = { type: 'key-trust', updated: new Date().toISOString(), keys: entries };
  const trustSig = signing.sign(trustBody);
  fs.writeFileSync(signing.TRUST, JSON.stringify({ ...trustBody, signature: trustSig }, null, 1), 'utf8');

  console.log('ключ системы ротирован');
  console.log('  старый отпечаток: ' + beforeFp + ' → ' + oldDir);
  console.log('  новый отпечаток:  ' + afterFp);
  console.log('  старый приватный ключ удалён');
  console.log('  старые подписи принимаются только для ' + allowed.size + ' уже существовавших документов');
  console.log('  новые подписи — только новым ключом; перевыпусти сертификаты, которые ещё в работе');
  process.exit(0);
}

console.log('команды: init | info | rotate');
process.exit(2);
