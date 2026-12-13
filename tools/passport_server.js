// Адрес паспортов узлов: /noda/<id>.json
//
//   node tools/passport_server.js --port 8097 [--host 127.0.0.1]
//
// Отдаёт то, что узлы опубликовали через passport.js publish:
//   GET /health            жив ли сервис
//   GET /noda              список паспортов (кому что заявлено)
//   GET /noda/<id>.json    паспорт узла
//
// Ничего не решает и не выпускает: только раздаёт подписанные паспорта. Поэтому
// его можно смело держать на хабе и читать с любой машины в локальной сети.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'passports');
const TLS_KEY = path.join(DATA, 'tls.key');
const TLS_CRT = path.join(DATA, 'tls.crt');
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function listPassports() {
  if (!fs.existsSync(DIR)) return [];
  const out = [];
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json'))) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      out.push({ node: p.node, name: p.name, profile: p.profile, can: p.can || [], key: p.key || '', url: '/noda/' + p.node + '.json' });
    } catch (e) { /* битый паспорт в список не идёт */ }
  }
  return out.sort((a, b) => String(a.node).localeCompare(String(b.node)));
}

function handler(req, res) {
  const parsed = url.parse(req.url, true);
  const p = decodeURIComponent(parsed.pathname);

  if (p === '/health') {
    let version = '0.0.0';
    try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || version; } catch (e) { /* без версии */ }
    return json(res, 200, { ok: true, service: 'egress-noda', version, passports: listPassports().length });
  }
  if (p === '/noda' || p === '/noda/') {
    return json(res, 200, { ok: true, count: listPassports().length, nodes: listPassports() });
  }
  const m = p.match(/^\/noda\/([^/]+)\.json$/);
  if (m) {
    const id = m[1];
    // имя узла проверяем до файловой системы: ../ и / сюда не проходят
    if (!ID.test(id)) return json(res, 400, { ok: false, error: 'плохое имя узла' });
    const file = path.resolve(DIR, id + '.json');
    if (path.dirname(file) !== path.resolve(DIR)) return json(res, 400, { ok: false, error: 'путь вне каталога паспортов' });
    if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: 'паспорта нет: ' + id });
    try {
      return json(res, 200, JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      return json(res, 500, { ok: false, error: 'паспорт не читается' });
    }
  }
  return json(res, 404, { ok: false, error: 'нет такого адреса' });
}

function server() { return http.createServer(handler); }

if (require.main === module) {
  const port = Number(arg('--port', process.env.NODA_PORT || 8097));
  const host = arg('--host', '127.0.0.1');
  const useTls = process.argv.includes('--https') || process.env.NODA_TLS === '1';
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
    console.log('адрес паспортов: ' + (useTls ? 'https' : 'http') + '://' + host + ':' + port + '/noda');
    console.log('каталог: ' + DIR + ' · паспортов: ' + listPassports().length);
  });
}

module.exports = { server, handler, listPassports };
