// Внешний адаптер доставки: проверенная копия кладётся в ящик общей шары.
//
//   node tools/adapters/share.js
//   firewall.js send <flow> --adapter tools/adapters/share.js [--to <id>]
//
// Куда класть: EGRESSGATE_SHARE_BOX (est | buyer | asus | owner) или получатель,
// если он совпадает с именем ящика; иначе owner. Файл уже проверен шлюзом:
// адаптер получает копию из data/outbox и её хеш, а не исходник.

const path = require('path');
const share = require('../share');

function deliver({ file, flowId, recipient, hash }) {
  const envBox = String(process.env.EGRESSGATE_SHARE_BOX || '');
  const box = [envBox, recipient].find((b) => ['est', 'buyer', 'asus', 'owner'].includes(String(b))) || 'owner';
  const rec = share.putInto(box, file, {
    kind: 'release',
    from: 'egressgate',
    name: path.basename(file),
    id: flowId,
  });
  return { ok: true, adapter: 'share', box, share_id: rec.id, file: rec.name, sha256: hash };
}

module.exports = { deliver };
