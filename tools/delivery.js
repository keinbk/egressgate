// Доставка проверенной копии адаптеру.
//
//   node tools/delivery.js          (модуль; запускается из firewall.js send)
//
// Шлюз не отдаёт наружу исходный файл «после проверки»: он кладёт в outbox
// копию, повторно сверяет её хеш и только её передаёт адаптеру.
//
//   const delivery = require('./delivery');
//   delivery.deliver({ flowId, file, hash, recipient, certificate, adapter: 'file' })
//
// Встроенный адаптер file кладёт копию в data/outbox/<flow>/ и пишет delivery.json.
// Внешний адаптер получает путь к проверенной копии и получателя, а не исходник.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const atomic = require('./lib/atomic');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function deliver({ flowId, file, hash, recipient, certificate, adapter }) {
  if (!flowId) throw new Error('нет id потока');
  if (!file) throw new Error('нет файла');
  if (!hash) throw new Error('нет эталонного хеша');
  if (!fs.existsSync(file)) throw new Error('файла нет: ' + file);
  const before = sha256(file);
  if (before !== hash) throw new Error('файл изменился до передачи адаптеру');

  const dir = path.join(DATA, 'outbox', String(flowId).replace(/[^\w.-]+/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(file);
  const tmp = path.join(dir, '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8));
  const dest = path.join(dir, base);
  fs.copyFileSync(file, tmp);
  const copyHash = sha256(tmp);
  if (copyHash !== hash) {
    try { fs.unlinkSync(tmp); } catch (e) {}
    throw new Error('хеш копии не совпал с сертификатом');
  }
  fs.renameSync(tmp, dest);
  const adapterName = String(adapter || 'file');
  const meta = {
    flow: String(flowId),
    file: base,
    source: path.resolve(file),
    hash: copyHash,
    recipient: String(recipient || ''),
    certificate: certificate ? String(certificate) : '',
    adapter: adapterName,
    at: new Date().toISOString(),
  };
  // Внешний адаптер получает только проверенную копию и получателя.
  // file — встроенный outbox; остальное — модуль с функцией deliver().
  if (adapterName !== 'file') {
    const adapterFile = path.isAbsolute(adapterName) ? adapterName : path.resolve(ROOT, adapterName);
    if (!fs.existsSync(adapterFile)) throw new Error('адаптер не найден: ' + adapterName);
    const mod = require(adapterFile);
    if (!mod || typeof mod.deliver !== 'function') throw new Error('адаптер не экспортирует deliver(): ' + adapterName);
    const ack = mod.deliver({ file: dest, flowId, hash: copyHash, recipient: meta.recipient, certificate, meta });
    if (!ack || ack.ok === false) throw new Error('адаптер отказал: ' + ((ack && ack.error) || 'нет подтверждения'));
    meta.ack = ack;
    meta.adapter = adapterName;
  }
  atomic.writeJsonAtomic(path.join(dir, 'delivery.json'), meta);
  return { ok: true, adapter: meta.adapter, dir, file: dest, hash: copyHash, recipient: meta.recipient, ack: meta.ack || null };
}

module.exports = { deliver, sha256 };
