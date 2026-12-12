// Клиент шлюза-сервиса: агент просит выпуск, но не может его подписать сам.
//
//   node tools/gate_client.js open "сделай смету по акту"
//   node tools/gate_client.js certify f1 "Смета.xlsx" --context ctx-1
//   node tools/gate_client.js send f1
//   node tools/gate_client.js status
//
// Настройка: data/gate.json {"url":"http://127.0.0.1:8098","id":"<кто я>"}
// или EGRESSGATE_GATE_URL и EGRESSGATE_IDENTITY.
//
// Главное правило: если шлюз настроен, а связи нет — выпуска нет (код 9).
// Локального отката нет: иначе «принуждение» обходится выключением провода.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const TOOLS = ['open', 'certify', 'send', 'status', 'approve-flow', 'waive'];

function config() {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(path.join(DATA, 'gate.json'), 'utf8')); } catch (e) { file = {}; }
  return {
    url: String(process.env.EGRESSGATE_GATE_URL || file.url || '').replace(/\/$/, ''),
    id: String(process.env.EGRESSGATE_IDENTITY || file.id || ''),
  };
}

function fail(code, lines) {
  lines.forEach((l) => console.log(l));
  process.exit(code);
}

async function main() {
  const [tool, ...args] = process.argv.slice(2);
  if (!TOOLS.includes(tool)) {
    fail(2, ['команды: ' + TOOLS.join(' | ')]);
  }
  const cfg = config();
  if (!cfg.url) {
    fail(2, [
      'шлюз-сервис не настроен: работаю локально',
      'для принуждения: data/gate.json {"url":"http://127.0.0.1:8098","id":"<id>"}',
      'и тогда release делает сервис, а не агент',
    ]);
  }
  if (!cfg.id) fail(2, ['не задан id: data/gate.json {"id": "<id с правом files>"}']);

  const keyFile = path.join(DATA, 'identities', cfg.id + '.key');
  if (!fs.existsSync(keyFile)) fail(2, ['нет приватного ключа ' + cfg.id + '.key — identity.js keygen на этой машине']);
  const key = crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));

  let nonce;
  try {
    const r = await fetch(cfg.url + '/api/nonce?id=' + encodeURIComponent(cfg.id));
    const d = await r.json();
    if (!d.ok) fail(9, ['❌ ОТКАЗ: шлюз не даёт nonce — ' + (d.error || 'причина неизвестна')]);
    nonce = d.nonce;
  } catch (e) {
    fail(9, [
      '❌ ОТКАЗ: шлюз-сервис не отвечает (' + cfg.url + ')',
      '   Локального выпуска нет: пока шлюз настроен, наружу не выпускаем (код 9).',
    ]);
  }

  const message = [cfg.id, nonce, tool, JSON.stringify(args)].join('\n');
  const proof = crypto.sign(null, Buffer.from(message, 'utf8'), key).toString('base64');
  let body;
  try {
    const r = await fetch(cfg.url + '/api/call', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: cfg.id, nonce, tool, args, proof }),
    });
    body = await r.json();
  } catch (e) {
    fail(9, ['❌ ОТКАЗ: связь со шлюзом оборвалась во время вызова — выпуск не подтверждён']);
  }
  if (body && body.out) console.log(body.out);
  if (!body || body.ok !== true) {
    const code = body && Number(body.code) ? Number(body.code) : 9;
    if (!body || !body.out) console.log('❌ ОТКАЗ шлюза: ' + ((body && body.error) || 'без объяснения'));
    process.exit(code);
  }
  process.exit(0);
}

main();
