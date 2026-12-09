// Самоподписанный сертификат для сервиса управления.
//
//   node tools/tls.js gen --host 192.168.77.10 [--days 825]
//   node tools/tls.js info
//
// Кладёт data/tls.key и data/tls.crt. Сертификат самоподписанный: браузер и клиент
// один раз предупредят, зато канал в локальной сети становится шифрованным.
//
// Нужен openssl (в Windows идёт вместе с Git). Если его нет — команда скажет, где взять.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const KEY = path.join(DATA, 'tls.key');
const CRT = path.join(DATA, 'tls.crt');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function openssl() {
  const candidates = [
    process.env.OPENSSL_BIN,
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      execFileSync(c, ['version'], { stdio: 'pipe', timeout: 10000 });
      return c;
    } catch (e) {}
  }
  return '';
}

function gen(host, days) {
  const bin = openssl();
  if (!bin) {
    console.log('openssl не найден. Поставь Git for Windows (там openssl) или укажи путь:');
    console.log('  set OPENSSL_BIN=C:\\Program Files\\Git\\usr\\bin\\openssl.exe');
    return 3;
  }
  fs.mkdirSync(DATA, { recursive: true });
  const sans = ['IP:' + host, 'DNS:localhost', 'IP:127.0.0.1'].join(',');
  try {
    execFileSync(bin, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', KEY, '-out', CRT,
      '-days', String(days),
      '-subj', '/CN=' + host,
      '-addext', 'subjectAltName=' + sans,
    ], { stdio: 'pipe', timeout: 120000 });
  } catch (e) {
    console.log('openssl не смог создать сертификат: ' + String(e.message).slice(0, 120));
    return 3;
  }
  console.log('сертификат создан');
  console.log('  ключ:  ' + path.relative(ROOT, KEY));
  console.log('  серт:  ' + path.relative(ROOT, CRT));
  console.log('  имя:   ' + host + ' · срок ' + days + ' дней');
  console.log('');
  console.log('запуск сервиса с шифрованием:');
  console.log('  node tools/control_server.js --host 0.0.0.0 --port 8099 --https');
  return 0;
}

function info() {
  if (!fs.existsSync(CRT) || !fs.existsSync(KEY)) {
    console.log('сертификата нет — создай: node tools/tls.js gen --host <адрес>');
    return 3;
  }
  const st = fs.statSync(CRT);
  const days = Math.round((Date.now() - st.mtimeMs) / 86400000);
  console.log('сертификат: ' + path.relative(ROOT, CRT));
  console.log('  выдан:  ' + new Date(st.mtimeMs).toISOString().slice(0, 10) + ' (' + days + ' дн. назад)');
  try {
    const bin = openssl();
    if (bin) {
      const out = execFileSync(bin, ['x509', '-in', CRT, '-noout', '-subject', '-enddate'], { encoding: 'utf8', timeout: 10000 });
      console.log('  ' + out.trim().split('\n').join('\n  '));
    }
  } catch (e) {}
  return 0;
}

const cmd = (process.argv[2] || 'info').toLowerCase();
let code = 2;
if (cmd === 'gen') code = gen(arg('--host', '127.0.0.1'), Number(arg('--days', 825)));
else if (cmd === 'info') code = info();
else console.log('команды: gen --host <адрес> [--days N] | info');
process.exit(code);
