// Шлюз как сервис: выпуск вне процесса агента.
//
//   node tools/gate_server.js --port 8098 [--host 127.0.0.1]
//
// Зачем: пока firewall.js работает в процессе агента, тот может править
// состояние и читать ключ системы — шлюз советует, а не запрещает. Сервис
// запускается под отдельной учётной записью и владеет data/ и ключами; агент
// приходит по HTTP и может только просить.
//
// Ручки:
//   GET  /api/health                    жив ли, какая версия
//   GET  /api/nonce?id=<agent>          строка на подпись (одна на запрос)
//   POST /api/call                      {id, nonce, proof, tool, args}
//
// Агент подписывает строку "<id>\n<nonce>\n<tool>\n<args json>" своим ключом.
// Инструменты по списку: open, certify, send, status, waive, approve-flow.
// Каждый вызов запускается как отдельный процесс с каталогом данных сервиса:
// агент не может ни подписать сертификат, ни поправить соединение.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const url = require('url');

const ROOT = path.join(__dirname, '..');
// данные сервиса: тот каталог, к которому у агента нет записи
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const CERTS = process.env.EGRESSGATE_CERTS ? String(process.env.EGRESSGATE_CERTS) : path.join(ROOT, 'certs');
const DIR = path.join(DATA, 'identities');
const CALLS = path.join(DATA, 'gate_calls.jsonl');
const TLS_KEY = path.join(DATA, 'tls.key');
const TLS_CRT = path.join(DATA, 'tls.crt');

// что агенту разрешено просить. Опасные действия (выполнение команд) сюда не входят.
const TOOLS = {
  open: ['open'],
  certify: ['certify'],
  send: ['send'],
  status: ['status'],
  'approve-flow': ['approve-flow'],
  waive: ['waive'],
};
const RIGHTS = { certify: 'files', send: 'files', open: 'files' };

const nonces = new Map();

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('слишком большой запрос')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function loadIdentity(id) {
  if (!id || !/^[\w.-]+$/.test(String(id))) return null;
  const p = path.join(DIR, id + '.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function validIdentity(rec) {
  if (!rec) return { ok: false, why: 'нет удостоверения' };
  const copy = { ...rec };
  const sig = copy.signature;
  delete copy.signature;
  // подпись системы проверяется тем же ключом, что лежит у сервиса
  const signing = require('./lib/signing');
  if (!signing.verify(copy, sig)) return { ok: false, why: 'подпись системы не сходится' };
  if (rec.revoked) return { ok: false, why: 'отозвано' };
  if (new Date(rec.expires) < new Date()) return { ok: false, why: 'срок истёк' };
  return { ok: true, why: '' };
}

function message(id, nonce, tool, args) {
  return [id, nonce, tool, JSON.stringify(args || {})].join('\n');
}

function append(file, rec) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) { /* журнал не пишется — не повод выполнять */ }
}

function runTool(tool, args) {
  const argv = (TOOLS[tool] || []).slice();
  if (!argv.length) return { code: 2, out: 'инструмент «' + tool + '» сервису не разрешён' };
  // аргументы — только строками: ничего не подставляем в оболочку
  const extra = Array.isArray(args) ? args.map((a) => String(a)) : [];
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'firewall.js')].concat(argv, extra), {
      cwd: ROOT, encoding: 'utf8', timeout: 300000,
      env: { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

async function handler(req, res) {
  const parsed = url.parse(req.url, true);
  const p = parsed.pathname;

  if (p === '/api/health') {
    let version = '0.0.0';
    try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || version; } catch (e) { /* без версии */ }
    return json(res, 200, { ok: true, service: 'egressgate-gate', version, tools: Object.keys(TOOLS) });
  }

  if (p === '/api/nonce' && req.method === 'GET') {
    const id = String(parsed.query.id || '');
    const rec = loadIdentity(id);
    const v = validIdentity(rec);
    if (!v.ok) return json(res, 404, { ok: false, error: v.why });
    const nonce = crypto.randomBytes(24).toString('hex');
    nonces.set(rec.id, { nonce, exp: Date.now() + 120000 });
    return json(res, 200, { ok: true, nonce });
  }

  if (p === '/api/call' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'не JSON' }); }
    const tool = String(body.tool || '');
    const id = String(body.id || '');
    const nonce = String(body.nonce || '');
    const args = body.args;

    if (!TOOLS[tool]) return json(res, 403, { ok: false, error: 'инструмент «' + tool + '» сервису не разрешён' });
    if (typeof args !== 'string' && !Array.isArray(args)) return json(res, 400, { ok: false, error: 'args: строка или массив' });

    const rec = loadIdentity(id);
    const v = validIdentity(rec);
    if (!v.ok) return json(res, 403, { ok: false, error: v.why });

    const ch = nonces.get(id);
    if (!ch || Date.now() > ch.exp) return json(res, 400, { ok: false, error: 'сначала nonce' });
    if (ch.nonce !== nonce) return json(res, 403, { ok: false, error: 'nonce не тот' });
    nonces.delete(id);

    // право на инструмент: сертификат и выпуск — не всем
    const roles = require('./roles');
    const rights = roles.rightsOf(rec.role) || rec.rights || [];
    const need = RIGHTS[tool];
    if (need && !rights.includes(need)) {
      return json(res, 403, { ok: false, error: 'у «' + rec.name + '» нет права ' + need });
    }

    let ok = false;
    try {
      ok = crypto.verify(null, Buffer.from(message(id, nonce, tool, args), 'utf8'),
        crypto.createPublicKey(rec.pubkey), Buffer.from(String(body.proof || ''), 'base64'));
    } catch (e) { ok = false; }
    if (!ok) {
      append(CALLS, { at: new Date().toISOString(), id, tool, result: 'подпись не сходится' });
      return json(res, 403, { ok: false, error: 'подпись не сходится' });
    }

    const r = runTool(tool, args);
    append(CALLS, { at: new Date().toISOString(), id, name: rec.name, tool, code: r.code });
    return json(res, 200, { ok: r.code === 0, code: r.code, out: r.out });
  }

  return json(res, 404, { ok: false, error: 'нет такого адреса' });
}

function server() { return http.createServer(handler); }

if (require.main === module) {
  const port = Number(arg('--port', process.env.GATE_PORT || 8098));
  const host = arg('--host', '127.0.0.1');
  const useTls = process.argv.includes('--https') || process.env.GATE_TLS === '1';
  let srv;
  if (useTls) {
    if (!fs.existsSync(TLS_KEY) || !fs.existsSync(TLS_CRT)) {
      console.log('нет сертификата: ' + TLS_CRT + ' — создай: node tools/tls.js gen --host <адрес>');
      process.exit(4);
    }
    srv = https.createServer({ key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CRT) }, handler);
  } else {
    srv = http.createServer(handler);
  }
  srv.listen(port, host, () => {
    console.log('шлюз-сервис: ' + (useTls ? 'https' : 'http') + '://' + host + ':' + port);
    console.log('данные: ' + DATA);
    console.log('инструменты: ' + Object.keys(TOOLS).join(', '));
  });
}

module.exports = { server, handler, TOOLS, message };
