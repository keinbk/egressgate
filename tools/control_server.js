// Сервис управления: выдача аренды, правила со сроком, приём сообщений.
//
//   node tools/control_server.js --port 8099
//
// Ручки:
//   GET  /api/health              жив ли, какая версия, сколько участников
//   POST /api/lease               {id, nonce, proof} → аренда: права из роли, срок 72 ч
//   GET  /api/rules               подписанный набор правил со сроком
//   POST /api/relay               {id, text} → сообщение владельцу
//
// Принцип: сотрудник присылает подпись своим ключом, сервер сверяет с публичным ключом
// из удостоверения. Приватный ключ сотрудника никогда не покидает его машину.
//
// Если сервис недоступен, сотрудник переходит в локальный режим: работать со своими
// файлами можно, выпускать что-то наружу — нельзя (код 9).

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const url = require('url');
const signing = require('./lib/signing');
const roles = require('./roles');
const rolePack = require('./role_pack');

const ROOT = path.join(__dirname, '..');
// каталог данных переопределяется: песочница и тесты работают в своём каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const RULES = path.join(DATA, 'rules.json');
const RELAY = path.join(DATA, 'relay.jsonl');
const LEASES = path.join(DATA, 'leases.jsonl');
const TLS_KEY = path.join(DATA, 'tls.key');
const TLS_CRT = path.join(DATA, 'tls.crt');
const PRESENCE = path.join(DATA, 'presence.jsonl');
const SIGS = path.join(DATA, 'signatures');

const LEASE_HOURS = 72;
const RULES_TTL_HOURS = 72;
const nonces = new Map();

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function loadIdentity(id) {
  const p = path.join(DIR, id + '.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function validIdentity(rec) {
  if (!rec) return { ok: false, why: 'нет удостоверения' };
  const copy = { ...rec };
  const sig = copy.signature;
  delete copy.signature;
  if (!signing.verify(copy, sig)) return { ok: false, why: 'подпись не сходится' };
  if (rec.revoked) return { ok: false, why: 'отозвано' };
  if (new Date(rec.expires) < new Date()) return { ok: false, why: 'срок истёк' };
  return { ok: true, why: '' };
}


function lanUrls(port) {
  const os = require('os');
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push('http://' + ni.address + ':' + port);
    }
  }
  return out;
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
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

function append(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
}

async function handler(req, res) {
    const parsed = url.parse(req.url, true);
    const p = parsed.pathname;

    if (p === '/api/health') {
      const people = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).length : 0;
      // версия — из package.json: раньше в ответе жило захардкоженное «0.12.0»
      let version = '0.0.0';
      try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || version; } catch (e) { /* без версии */ }
      return json(res, 200, { ok: true, service: 'egressgate-control', version, participants: people, lease_hours: LEASE_HOURS });
    }

    // выдача nonce: клиент подписывает его и просит аренду
    if (p === '/api/nonce' && req.method === 'GET') {
      const id = String(parsed.query.id || '');
      const rec = loadIdentity(id);
      if (!rec) return json(res, 404, { ok: false, error: 'нет удостоверения' });
      const nonce = crypto.randomBytes(24).toString('hex');
      nonces.set(id, { nonce, exp: Date.now() + 120000 });
      return json(res, 200, { ok: true, nonce });
    }

    if (p === '/api/lease' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'не JSON' }); }
      const rec = loadIdentity(String(body.id || ''));
      const v = validIdentity(rec);
      if (!v.ok) return json(res, 403, { ok: false, error: v.why });

      const ch = nonces.get(rec.id);
      if (!ch || Date.now() > ch.exp) return json(res, 400, { ok: false, error: 'сначала nonce' });
      let proofOk = false;
      try {
        const key = crypto.createPublicKey(rec.pubkey);
        proofOk = crypto.verify(null, Buffer.from(ch.nonce, 'utf8'), key, Buffer.from(String(body.proof || ''), 'base64'));
      } catch (e) { proofOk = false; }
      if (!proofOk) return json(res, 403, { ok: false, error: 'подпись не сходится' });
      nonces.delete(rec.id);

      // права пересчитываются из роли: сменилась роль — сменились права
      const roleRights = roles.rightsOf(rec.role);
      if (rec.role && !roleRights && !(rec.rights || []).length) {
        return json(res, 403, { ok: false, error: 'роль «' + rec.role + '» не существует' });
      }
      const rights = roleRights || rec.rights || [];
      const lease = {
        id: rec.id,
        name: rec.name,
        role: rec.role,
        rights,
        issued: new Date().toISOString(),
        expires: new Date(Date.now() + LEASE_HOURS * 3600000).toISOString(),
        hours: LEASE_HOURS,
      };
      lease.signature = signing.sign(lease);
      append(LEASES, { at: lease.issued, id: rec.id, role: rec.role, hours: LEASE_HOURS });
      // удостоверение отдаём владельцу ключа: оно подписано системой и содержит
      // только публичные данные (имя, роль, права, публичные ключи). Без него
      // на машине сотрудника нельзя ни подписать документ, ни показать удостоверение.
      return json(res, 200, { ok: true, lease, identity: rec });
    }

    if (p === '/api/rules' && req.method === 'GET') {
      const q = url.parse(req.url, true).query || {};
      let rules = [];
      try { rules = JSON.parse(fs.readFileSync(RULES, 'utf8')); } catch (e) { rules = []; }

      const base = {
        version: 1,
        issued: new Date().toISOString(),
        expires: new Date(Date.now() + RULES_TTL_HOURS * 3600000).toISOString(),
        ttl_hours: RULES_TTL_HOURS,
      };

      // с id — пакет роли сотрудника: правила, знания, маршруты, проверки, права
      if (q.id) {
        const rec = loadIdentity(String(q.id));
        if (!rec) return json(res, 404, { ok: false, why: 'нет удостоверения' });
        const p2 = rolePack.pack(rec.role);
        if (p2) {
          const bundle = Object.assign({}, base, {
            role: p2.role,
            profile_version: p2.version,
            profile_hash: p2.profile_hash,
            rights: rec.rights || p2.rights,
            rules: p2.rules,
            coefficients: p2.coefficients,
            suppliers: p2.suppliers,
            integrations: p2.integrations,
            knowledge: p2.knowledge,
            routes: p2.routes,
            checks: p2.checks,
          });
          bundle.signature = signing.sign(bundle);
          return json(res, 200, { ok: true, bundle });
        }
        // роль без пакета: отдаём общий набор, чтобы агент не остался без правил
      }

      const bundle = Object.assign({}, base, { rules });
      bundle.signature = signing.sign(bundle);
      return json(res, 200, { ok: true, bundle });
    }

    // публичный ключ системы: без него агент не проверит ни аренду, ни правила.
    // Ключ, взятый по тому же каналу, что и подпись, сам по себе ничего не доказывает —
    // поэтому агент сверяет отпечаток с тем, что владелец сказал ему отдельно.
    if (p === '/api/pubkey' && req.method === 'GET') {
      if (!fs.existsSync(signing.PUB)) return json(res, 409, { ok: false, error: 'у системы нет ключей (keys.js init)' });
      return json(res, 200, { ok: true, pem: fs.readFileSync(signing.PUB, 'utf8'), fingerprint: signing.fingerprint() });
    }

    // подпись сотрудника на файл: сервер сам сверяет её публичным ключом из
    // удостоверения, поэтому верить присланной записи на слово не нужно.
    // Подпись ложится в data/signatures/<hash>.json — там её ищет шлюз при отправке.
    if (p === '/api/signature' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'не JSON' }); }
      const rec = loadIdentity(String((body.payload && body.payload.by) || ''));
      const v = validIdentity(rec);
      if (!v.ok) return json(res, 403, { ok: false, error: v.why });
      const rights = roles.rightsOf(rec.role) || rec.rights || [];
      if (!rights.includes('sign:estimates')) {
        return json(res, 403, { ok: false, error: 'у ' + rec.name + ' нет права sign:estimates' });
      }
      const payload = body.payload || {};
      if (!payload.hash || !payload.at) return json(res, 400, { ok: false, error: 'в подписи нет hash или at' });
      // hash — это sha256 файла, а не путь. Без проверки «../../x» уводил запись
      // из data/signatures наружу (аудит: файл можно было положить куда угодно).
      if (!/^[0-9a-f]{64}$/.test(String(payload.hash))) {
        return json(res, 400, { ok: false, error: 'hash должен быть sha256 в hex (64 символа)' });
      }
      if (String(payload.by) !== rec.id) return json(res, 403, { ok: false, error: 'подпись не от того, кто её прислал' });
      let ok = false;
      try {
        ok = crypto.verify(null, Buffer.from(JSON.stringify(payload), 'utf8'),
          crypto.createPublicKey(rec.pubkey), Buffer.from(String(body.signature || ''), 'base64'));
      } catch (e) { ok = false; }
      if (!ok) return json(res, 403, { ok: false, error: 'подпись не сходится' });
      fs.mkdirSync(SIGS, { recursive: true });
      const sigPath = path.resolve(SIGS, String(payload.hash) + '.json');
      if (path.dirname(sigPath) !== path.resolve(SIGS)) {
        return json(res, 400, { ok: false, error: 'путь подписи вне каталога signatures' });
      }
      fs.writeFileSync(sigPath, JSON.stringify({ ...payload, signature: body.signature }, null, 1), 'utf8');
      return json(res, 200, { ok: true, hash: payload.hash, by: rec.name });
    }

    if (p === '/api/presence' && req.method === 'POST') {      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'не JSON' }); }
      const rec = loadIdentity(String(body.id || ''));
      const v = validIdentity(rec);
      if (!v.ok) return json(res, 403, { ok: false, error: v.why });
      const event = String(body.event || '').toLowerCase();
      if (event !== 'start' && event !== 'stop') return json(res, 400, { ok: false, error: 'event: start или stop' });
      const rights = roles.rightsOf(rec.role) || rec.rights || [];
      if (!rights.includes('track:time')) return json(res, 403, { ok: false, error: 'нет права track:time' });
      append(PRESENCE, { at: new Date().toISOString(), id: rec.id, name: rec.name, event });
      return json(res, 200, { ok: true, event });
    }

    if (p === '/api/relay' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'не JSON' }); }
      const rec = loadIdentity(String(body.id || ''));
      const v = validIdentity(rec);
      if (!v.ok) return json(res, 403, { ok: false, error: v.why });
      if (!(rec.rights || []).includes('message') && !(roles.rightsOf(rec.role) || []).includes('message')) {
        return json(res, 403, { ok: false, error: 'нет права message' });
      }
      const text = String(body.text || '').slice(0, 2000).trim();
      if (!text) return json(res, 400, { ok: false, error: 'пусто' });
      append(RELAY, { at: new Date().toISOString(), id: rec.id, name: rec.name, text });
      return json(res, 200, { ok: true });
    }

  return json(res, 404, { ok: false, error: 'нет такого адреса' });
}

function server() {
  return http.createServer(handler);
}

if (require.main === module) {
  const port = Number(arg('--port', process.env.CONTROL_PORT || 8099));
  const host = arg('--host', '127.0.0.1');
  const useTls = process.argv.includes('--https') || process.env.CONTROL_TLS === '1';
  const scheme = useTls ? 'https' : 'http';
  let srv;
  if (useTls) {
    const keyFile = arg('--key', TLS_KEY);
    const certFile = arg('--cert', TLS_CRT);
    if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
      console.log('нет сертификата: ' + certFile);
      console.log('создай: node tools/tls.js gen --host <адрес>');
      process.exit(4);
    }
    srv = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, handler);
  } else {
    srv = http.createServer(handler);
  }
  srv.listen(port, host, () => {
    console.log('сервис управления: ' + scheme + '://' + host + ':' + port);
    if (host === '0.0.0.0' || host === '::') {
      for (const u of lanUrls(port)) console.log('  в локальной сети: ' + u);
    }
    console.log('аренда ' + LEASE_HOURS + ' ч · правила ' + RULES_TTL_HOURS + ' ч');
    console.log('участников: ' + (fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).length : 0));
  });
}

module.exports = { server };
