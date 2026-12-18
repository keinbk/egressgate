// Сервис управления: выдача аренды, правила со сроком, приём сообщений.
//
//   node tools/control_server.js --port 8099
//
// Ручки:
//   GET  /api/health              жив ли, какая версия, сколько участников
//   POST /api/lease               {id, nonce, proof} → аренда: права из роли, срок 72 ч
//   GET  /api/rules               подписанный набор правил со сроком
//   POST /api/presence            {id, event, at, proof} → отметка рабочего времени
//   POST /api/relay               {id, text, at, proof} → сообщение владельцу
//   GET  /api/inbox               {id, at, proof} → подписанные сообщения сотруднику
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
const identities = require('./lib/identities');
const roles = require('./roles');
const rolePack = require('./role_pack');

const ROOT = path.join(__dirname, '..');
// каталог данных переопределяется: песочница и тесты работают в своём каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const RULES = path.join(DATA, 'rules.json');
const RELAY = path.join(DATA, 'relay.jsonl');
const MESSAGES = path.join(DATA, 'messages.jsonl');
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

// Имя удостоверения — только буквы, цифры, точка, дефис, подчёркивание (как при выдаче).
// Без этой проверки id вида «../keys/private» уводил чтение из каталога identities
// (аудит 13.12.2026, #144).
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function loadIdentity(id) {
  const s = String(id || '');
  if (!ID_RE.test(s)) return null;
  return identities.load(s).rec;
}

// Подписанный запрос от имени участника: at + proof, сообщение известно серверу,
// подпись проверяется публичным ключом из удостоверения; повтор в окне 5 минут —
// отказ (аудит 0.79.0, EG-10: presence и relay больше не верят одному id).
function signedRequest(rec, at, proof, message, seenKey) {
  const atMs = Date.parse(at);
  if (!at || !proof) return { ok: false, code: 401, why: 'нужна подпись запроса: at и proof' };
  if (!Number.isFinite(atMs) || Math.abs(Date.now() - atMs) > 5 * 60000) {
    return { ok: false, code: 401, why: 'подпись запроса устарела (окно 5 минут)' };
  }
  let proofOk = false;
  try {
    proofOk = crypto.verify(null, Buffer.from(String(message), 'utf8'),
      crypto.createPublicKey(rec.pubkey), Buffer.from(String(proof), 'base64'));
  } catch (e) { proofOk = false; }
  if (!proofOk) return { ok: false, code: 403, why: 'подпись запроса не сходится' };
  const now = Date.now();
  for (const [k, exp] of RULES_SEEN) if (now > exp) RULES_SEEN.delete(k);
  if (RULES_SEEN.has(seenKey)) {
    return { ok: false, code: 409, why: 'подписанный запрос уже использован — получи новый at' };
  }
  RULES_SEEN.set(seenKey, atMs + 5 * 60000);
  while (RULES_SEEN.size > 5000) {
    const old = RULES_SEEN.keys().next();
    if (old.done) break;
    RULES_SEEN.delete(old.value);
  }
  return { ok: true };
}

// Просроченные nonce убираем при каждой выдаче: без этого карта росла вечно.
// Плюс потолок, чтобы память не исчерпал поток запросов.
function sweepNonces() {
  const now = Date.now();
  for (const [k, v] of nonces) if (!v || now > v.exp) nonces.delete(k);
  while (nonces.size > 5000) {
    const oldest = nonces.keys().next();
    if (oldest.done) break;
    nonces.delete(oldest.value);
  }
}

// Ограничение частоты по адресу: 120 запросов в минуту на клиента.
// Офису хватает с запасом, а перебор nonce и подбор подписи становится дорогим.
const RATE = new Map();
const RATE_WINDOW_MS = 60000;
const RATE_MAX = 120;
// Один и тот же подписанный запрос правил нельзя повторять в окне 5 минут.
const RULES_SEEN = new Map();

function rateOk(ip) {
  const key = String(ip || '?');
  const now = Date.now();
  const cur = RATE.get(key);
  if (!cur || now - cur.start > RATE_WINDOW_MS) {
    RATE.set(key, { start: now, count: 1 });
    if (RATE.size > 2000) {
      for (const [k, v] of RATE) if (now - v.start > RATE_WINDOW_MS) RATE.delete(k);
    }
    return true;
  }
  cur.count += 1;
  return cur.count <= RATE_MAX;
}

// Одна проверка на весь проект: подпись системы, срок обязателен, отзыв.
function validIdentity(rec) {
  return identities.verify(rec);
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

    // Частота: одна проверка на все /api. Живой офис не замечает, перебор — упирается.
    // /api/health не лимитируем: опрос живости не должен переводить весь NAT-офис
    // в local-only из-за чужих запросов с того же адреса (аудит 0.79.0, вопрос 7).
    if (String(p || '').startsWith('/api/') && p !== '/api/health' &&
        !rateOk(req.socket && req.socket.remoteAddress)) {
      return json(res, 429, { ok: false, error: 'слишком много запросов: не больше 120 в минуту с одного адреса' });
    }

    if (p === '/api/health') {
      const people = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).length : 0;
      // версия — из package.json: раньше в ответе жило захардкоженное «0.12.0»
      let version = '0.0.0';
      try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || version; } catch (e) { /* без версии */ }
      // Ответ подписан ключом системы (аудит 13.12.2026, #142): режим связи нельзя
      // подтверждать файлом mode.json — его правит кто угодно. Клиент проверяет подпись
      // закреплённым ключом (data/keys/public.pem, его ставит control.js trust).
      const health = {
        ok: true, service: 'egressgate-control', version, participants: people,
        lease_hours: LEASE_HOURS, at: new Date().toISOString(),
      };
      health.signature = signing.sign(health);
      return json(res, 200, health);
    }

    // выдача nonce: клиент подписывает его и просит аренду
    if (p === '/api/nonce' && req.method === 'GET') {
      const id = String(parsed.query.id || '');
      const rec = loadIdentity(id);
      if (!rec) return json(res, 404, { ok: false, error: 'нет удостоверения' });
      const nonce = crypto.randomBytes(24).toString('hex');
      nonces.set(id, { nonce, exp: Date.now() + 120000 });
      sweepNonces();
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

      // с id — пакет роли сотрудника: правила, знания, маршруты, проверки, права.
      // Пакет содержит коэффициенты и поставщиков, поэтому одной проверки id мало:
      // клиент подписывает «rules:<id>:<at>» своим ключом, сервер сверяет подпись и время.
      // Без id остаётся общий набор правил — он и так публичен.
      if (q.id) {
        const rec = loadIdentity(String(q.id));
        if (!rec) return json(res, 404, { ok: false, why: 'нет удостоверения' });
        const v = validIdentity(rec);
        if (!v.ok) return json(res, 403, { ok: false, why: 'удостоверение не действует: ' + v.why });
        const at = String(q.at || '');
        const proof = String(q.proof || '');
        const atMs = Date.parse(at);
        if (!at || !proof) return json(res, 401, { ok: false, why: 'нужна подпись запроса: at и proof' });
        if (!Number.isFinite(atMs) || Math.abs(Date.now() - atMs) > 5 * 60000) {
          return json(res, 401, { ok: false, why: 'подпись запроса устарела (окно 5 минут)' });
        }
        let proofOk = false;
        try {
          proofOk = crypto.verify(null, Buffer.from('rules:' + rec.id + ':' + at, 'utf8'),
            crypto.createPublicKey(rec.pubkey), Buffer.from(proof, 'base64'));
        } catch (e) { proofOk = false; }
        if (!proofOk) return json(res, 403, { ok: false, why: 'подпись запроса не сходится' });
        // Повтор того же подписанного запроса (rules:<id>:<at>) в окне 5 минут — отказ:
        // подслушавший в LAN не получает пакет с коэффициентами и поставщиками повторно.
        const seenKey = rec.id + ':' + at + ':' + crypto.createHash('sha256').update(String(proof)).digest('hex').slice(0, 16);
        const nowMs = Date.now();
        for (const [k, exp] of RULES_SEEN) if (nowMs > exp) RULES_SEEN.delete(k);
        if (RULES_SEEN.has(seenKey)) {
          return json(res, 409, { ok: false, why: 'подписанный запрос уже использован — получи новый at' });
        }
        RULES_SEEN.set(seenKey, atMs + 5 * 60000);
        while (RULES_SEEN.size > 5000) {
          const old = RULES_SEEN.keys().next();
          if (old.done) break;
          RULES_SEEN.delete(old.value);
        }
        const p2 = rolePack.pack(rec.role);
        // профиль роли есть, но битый — это поломка, а не «нет профиля»: отказ, чтобы
        // агент не остался молча без правил (аудит 13.12.2026, #134)
        if (!p2 && rolePack.lastError && rolePack.lastError()) {
          return json(res, 500, { ok: false, why: rolePack.lastError() });
        }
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

    if (p === '/api/presence' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { ok: false, error: 'не JSON' }); }
      const rec = loadIdentity(String(body.id || ''));
      const v = validIdentity(rec);
      if (!v.ok) return json(res, 403, { ok: false, error: v.why });
      const event = String(body.event || '').toLowerCase();
      if (event !== 'start' && event !== 'stop') return json(res, 400, { ok: false, error: 'event: start или stop' });
      const at = String(body.at || '');
      const proof = String(body.proof || '');
      const sig = signedRequest(rec, at, proof,
        'presence:' + rec.id + ':' + event + ':' + at,
        'presence:' + rec.id + ':' + at + ':' + crypto.createHash('sha256').update(proof).digest('hex').slice(0, 16));
      if (!sig.ok) return json(res, sig.code, { ok: false, error: sig.why });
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
      const text = String(body.text || '').slice(0, 2000).trim();
      if (!text) return json(res, 400, { ok: false, error: 'пусто' });
      const at = String(body.at || '');
      const proof = String(body.proof || '');
      const sig = signedRequest(rec, at, proof,
        'relay:' + rec.id + ':' + text + ':' + at,
        'relay:' + rec.id + ':' + at + ':' + crypto.createHash('sha256').update(proof).digest('hex').slice(0, 16));
      if (!sig.ok) return json(res, sig.code, { ok: false, error: sig.why });
      if (!(rec.rights || []).includes('message') && !(roles.rightsOf(rec.role) || []).includes('message')) {
        return json(res, 403, { ok: false, error: 'нет права message' });
      }
      append(RELAY, { at: new Date().toISOString(), id: rec.id, name: rec.name, text });
      return json(res, 200, { ok: true });
    }

    // Сообщения от владельца/центральному сотруднику: клиент подписывает запрос,
    // сервер сверяет ключ удостоверения и отдаёт подписанный пакет. Сообщения
    // хранятся на центральном сервере; сотрудник проверяет подпись системы.
    if (p === '/api/inbox' && req.method === 'GET') {
      const q = url.parse(req.url, true).query || {};
      const rec = loadIdentity(String(q.id || ''));
      const v = validIdentity(rec);
      if (!v.ok) return json(res, 403, { ok: false, why: v.why });
      const rights = roles.rightsOf(rec.role) || rec.rights || [];
      if (!rights.includes('message')) return json(res, 403, { ok: false, why: 'нет права message' });
      const at = String(q.at || '');
      const proof = String(q.proof || '');
      const sig = signedRequest(rec, at, proof,
        'inbox:' + rec.id + ':' + at,
        'inbox:' + rec.id + ':' + at + ':' + crypto.createHash('sha256').update(proof).digest('hex').slice(0, 16));
      if (!sig.ok) return json(res, sig.code, { ok: false, why: sig.why });
      let all = [];
      try {
        all = fs.readFileSync(MESSAGES, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => {
          try { return JSON.parse(l); } catch (e) { return null; }
        }).filter(Boolean);
      } catch (e) { all = []; }
      const list = all.filter((m) => m && (m.to === rec.id || m.to === '*')).slice(-200)
        .map((m) => ({ at: m.at, text: m.text }));
      const bundle = {
        version: 1,
        for: rec.id,
        issued: new Date().toISOString(),
        expires: new Date(Date.now() + 5 * 60000).toISOString(),
        messages: list,
      };
      bundle.signature = signing.sign(bundle);
      return json(res, 200, { ok: true, bundle });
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
