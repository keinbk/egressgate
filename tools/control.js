// Клиент сервиса управления: аренда, правила, режим работы.
//
//   node tools/control.js status        жив ли сервис, какой режим
//   node tools/control.js lease <id>    получить аренду (нужен приватный ключ <id>.key)
//   node tools/control.js rules [<id>]  забрать подписанный набор правил (с id — пакет профиля)
//   node tools/control.js mode          online | local-only | standalone
//   node tools/control.js url http://192.168.1.10:8099   записать адрес сервиса
//   node tools/control.js trust <url> --pin <отпечаток>  принять публичный ключ системы
//
// Адрес сервиса: data/control.json {"url": "http://..."} или переменная EGRESSGATE_CONTROL_URL.
//
// Режимы:
//   online       сервис отвечает — аренда, правила и выпуск работают
//   local-only   сервис недоступен — со своими файлами работать можно,
//                наружу ничего не выпускаем (код 9 в firewall send)
//
// Это осознанный выбор: лучше ограничить выпуск, чем выпустить без проверки.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const signing = require('./lib/signing');

const ROOT = path.join(__dirname, '..');
// каталог данных переопределяется: у каждого агента он свой
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const CONFIG = path.join(DATA, 'control.json');
const LEASE = path.join(DATA, 'lease.json');
const RULES = path.join(DATA, 'rules.bundle.json');

// Если сервис на https, а рядом лежит его самоподписанный сертификат (data/tls.crt),
// доверяем именно ему. NODE_EXTRA_CA_CERTS читается только при старте процесса,
// поэтому перезапускаем себя с объединённым файлом: уже заданные CA (корпоративный
// прокси, системный сертификат) + наш tls.crt. Иначе NODE_EXTRA_CA_CERTS из окружения
// молча отключал бы наш сертификат, и клиент навсегда уходил бы в local-only.
if (!process.argv.includes('--insecure')) {
  const crt = path.join(DATA, 'tls.crt');
  let httpsUrl = String(process.env.EGRESSGATE_CONTROL_URL || '').startsWith('https:');
  if (!httpsUrl) {
    try {
      const c = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
      httpsUrl = String(c.url || '').startsWith('https:');
    } catch (e) {}
  }
  if (httpsUrl && fs.existsSync(crt)) {
    const bundle = path.join(DATA, 'tls-ca-bundle.pem');
    const current = process.env.NODE_EXTRA_CA_CERTS || '';
    let needRestart = current !== bundle;
    if (!needRestart) {
      try {
        const have = fs.readFileSync(bundle, 'utf8');
        const ours = fs.readFileSync(crt, 'utf8').trim();
        needRestart = !have.includes(ours);
      } catch (e) {
        needRestart = true;
      }
    }
    if (needRestart) {
      const parts = [];
      if (current && current !== bundle) {
        try { parts.push(fs.readFileSync(current, 'utf8')); } catch (e) {}
      } else if (current === bundle) {
        try { parts.push(fs.readFileSync(bundle, 'utf8')); } catch (e) {}
      }
      parts.push(fs.readFileSync(crt, 'utf8'));
      fs.mkdirSync(DATA, { recursive: true });
      fs.writeFileSync(bundle, parts.join('\n'), 'utf8');
      const { spawnSync } = require('child_process');
      const r = spawnSync(process.execPath, [__filename, ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: { ...process.env, NODE_EXTRA_CA_CERTS: bundle },
      });
      process.exit(r.status == null ? 1 : r.status);
    }
  }
}


function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function currentId() {
  try {
    const keys = fs.readdirSync(DIR).filter((f) => /^p[0-9a-f]+\.key$/.test(f));
    return keys.length ? keys[0].replace('.key', '') : '';
  } catch (e) {
    return '';
  }
}

function baseUrl() {
  if (process.env.EGRESSGATE_CONTROL_URL) return String(process.env.EGRESSGATE_CONTROL_URL).replace(/\/$/, '');
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    if (c && c.url) return String(c.url).replace(/\/$/, '');
  } catch (e) {}
  return '';
}

// Ответ сервиса о живости подписан его ключом. Клиент верит только подписи:
// файл mode.json правит кто угодно, а подпись — нет (аудит 13.12.2026, #142).
function verifyHealth(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { ok: false, why: 'ответ сервиса не разобран' };
  const copy = { ...d };
  const sig = copy.signature;
  delete copy.signature;
  if (!sig) return { ok: false, why: 'ответ сервиса без подписи' };
  return signing.verify(copy, sig)
    ? { ok: true, why: '' }
    : { ok: false, why: 'подпись ответа не сходится (ключ сервиса не закреплён или ответ подменён)' };
}

async function health(timeoutMs) {
  const base = baseUrl();
  if (!base) return { ok: false, error: 'адрес сервиса не задан' };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs || 1500);
    const r = await fetch(base + '/api/health', { signal: ctrl.signal });
    clearTimeout(t);
    const d = await r.json();
    const v = verifyHealth(d);
    return { ok: Boolean(d && d.ok) && v.ok, data: d, why: v.why };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 80) };
  }
}

function mode() {
  if (!baseUrl()) return Promise.resolve('standalone');
  return health(1500).then((h) => {
    const m = h.ok ? 'online' : 'local-only';
    try {
      fs.mkdirSync(DATA, { recursive: true });
      // храним подписанный ответ, а не своё слово о режиме: без подписи отметка не годится
      fs.writeFileSync(path.join(DATA, 'mode.json'), JSON.stringify({
        mode: m, at: new Date().toISOString(), url: baseUrl(), health: h.data || null,
        why: h.ok ? '' : (h.why || h.error || ''),
      }, null, 1), 'utf8');
    } catch (e) {}
    return m;
  });
}

// Был ли сервис настроен раньше. Нужен, чтобы пропажа настройки не выглядела
// как «сервиса тут никогда не было»: удалить control.json и выпускать — так
// код 9 (локальный режим) обходился.
function wasConfigured() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(DATA, 'mode.json'), 'utf8'));
    if (m && m.url) return 'mode.json помнит ' + m.url;
  } catch (e) { /* отметки нет */ }
  if (fs.existsSync(path.join(DATA, 'control.json'))) return 'есть data/control.json';
  return '';
}

// синхронная проверка режима — для шлюза, который вызывается как CLI
function modeSync(maxAgeMs) {
  const base = baseUrl();
  if (!base) {
    const before = wasConfigured();
    // Сервис когда-то был настроен, а теперь настройки нет — это локальный режим,
    // а не разрешение выпускать. Standalone остаётся только для узла, который
    // сервиса никогда не настраивал.
    if (before) return { mode: 'local-only', why: 'настройка сервиса пропала: ' + before };
    return { mode: 'standalone', why: 'адрес сервиса не задан' };
  }
  try {
    const m = JSON.parse(fs.readFileSync(path.join(DATA, 'mode.json'), 'utf8'));
    // отметка о связи действительна только для того же адреса сервиса
    if (String(m.url || '').replace(/\/$/, '') !== String(base).replace(/\/$/, '')) {
      return { mode: 'local-only', why: 'отметка о связи с другим адресом сервиса (' + String(m.url || '—') + ')' };
    }
    // и только если в ней подписанный ответ сервиса: правка mode.json не даёт online
    const v = verifyHealth(m.health);
    if (!v.ok) return { mode: 'local-only', why: v.why };
    const at = new Date((m.health && m.health.at) || m.at).getTime();
    const age = Date.now() - at;
    if (!Number.isFinite(age)) return { mode: 'local-only', why: 'в отметке нет времени' };
    if (age <= (maxAgeMs || 120000)) return { mode: m.mode, age };
    return { mode: 'local-only', why: 'нет свежей проверки связи (' + Math.round(age / 1000) + ' с)' };
  } catch (e) {
    return { mode: 'local-only', why: 'нет отметки о связи с сервисом' };
  }
}

async function lease(id) {
  const base = baseUrl();
  if (!base) return { ok: false, error: 'адрес сервиса не задан — локальный режим' };
  const keyFile = path.join(DIR, id + '.key');
  if (!fs.existsSync(keyFile)) return { ok: false, error: 'нет приватного ключа ' + id };
  if (!(await health(1500)).ok) return { ok: false, error: 'сервис недоступен — локальный режим' };

  const chResp = await fetch(base + '/api/nonce?id=' + encodeURIComponent(id));
  const ch = await chResp.json();
  if (!ch.ok) return { ok: false, error: ch.error || 'не удалось получить nonce' };

  const priv = crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));
  const proof = crypto.sign(null, Buffer.from(ch.nonce, 'utf8'), priv).toString('base64');

  const resp = await fetch(base + '/api/lease', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, proof }),
  });
  const d = await resp.json();
  if (!d.ok) return { ok: false, error: d.error || 'аренда не выдана' };

  // проверяем подпись аренды: её подписал сервис, а не кто попало
  const leaseRec = { ...d.lease };
  const sig = leaseRec.signature;
  delete leaseRec.signature;
  if (!signing.verify(leaseRec, sig)) return { ok: false, error: 'подпись аренды не сходится' };

  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(LEASE, JSON.stringify(d.lease, null, 1), 'utf8');

  // удостоверение: сервис отдаёт его владельцу ключа, чтобы «показать» и «подписать»
  // работали на машине сотрудника. В нём только публичные данные, но подпись системы.
  if (d.identity && d.identity.id === id) {
    const copy = { ...d.identity };
    const idSig = copy.signature;
    delete copy.signature;
    if (signing.verify(copy, idSig)) {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(path.join(DIR, id + '.json'), JSON.stringify(d.identity, null, 1), 'utf8');
    }
  }
  return { ok: true, lease: d.lease };
}

// Доверие ключу системы: агент забирает публичный ключ и сверяет отпечаток с тем,
// что владелец сообщил отдельно (как отпечаток SSH-хоста). Ключ, взятый по тому же
// каналу, что и подпись, сам по себе ничего не доказывает.
async function trust(urlArg, pin, tofu) {
  const base = String(urlArg || baseUrl()).replace(/\/$/, '');
  if (!base) return { ok: false, error: 'нужен адрес сервиса: trust <url> [--pin <отпечаток>]' };
  let d;
  try {
    const r = await fetch(base + '/api/pubkey');
    d = await r.json();
  } catch (e) {
    return { ok: false, error: 'сервис недоступен: ' + String(e.message).slice(0, 80) };
  }
  if (!d.ok) return { ok: false, error: d.error || 'ключ не выдан' };
  const clean = String(pin || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  if (!clean && !tofu) {
    return { ok: false, error: 'нужен отпечаток владельца: trust ' + base + ' --pin <отпечаток> (или --tofu, если сверять не с чем)' };
  }
  if (clean && clean !== String(d.fingerprint).toLowerCase()) {
    return { ok: false, error: 'отпечаток не совпал: у сервиса ' + d.fingerprint };
  }
  const dir = path.join(DATA, 'keys');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'public.pem'), d.pem, 'utf8');
  fs.writeFileSync(path.join(dir, 'trust.json'), JSON.stringify({
    url: base, fingerprint: d.fingerprint, pinned: Boolean(clean), at: new Date().toISOString(),
  }, null, 1), 'utf8');
  return { ok: true, fingerprint: d.fingerprint, pinned: Boolean(clean) };
}

async function rules(id) {  const base = baseUrl();
  if (!base) return { ok: false, error: 'адрес сервиса не задан' };
  if (!(await health(1500)).ok) return { ok: false, error: 'сервис недоступен' };
  // с id сервис отдаёт пакет профиля роли: права, правила, коэффициенты, поставщики.
  // Пакет не отдаётся по одному id: запрос подписывается ключом сотрудника (аудит #144).
  const me = String(id || '').trim();
  let url = base + '/api/rules';
  if (me) {
    const keyFile = path.join(DIR, me + '.key');
    if (!fs.existsSync(keyFile)) return { ok: false, error: 'нет ключа ' + me + ' — подписать запрос правил нечем' };
    const at = new Date().toISOString();
    const priv = crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));
    const proof = crypto.sign(null, Buffer.from('rules:' + me + ':' + at, 'utf8'), priv).toString('base64');
    url += '?id=' + encodeURIComponent(me) + '&at=' + encodeURIComponent(at) + '&proof=' + encodeURIComponent(proof);
  }
  const r = await fetch(url);
  const d = await r.json();
  if (!d.ok) return { ok: false, error: d.error || (d.why || 'правил нет') };
  const b = { ...d.bundle };
  const sig = b.signature;
  delete b.signature;
  if (!signing.verify(b, sig)) return { ok: false, error: 'подпись набора правил не сходится' };
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(RULES, JSON.stringify(d.bundle, null, 1), 'utf8');
  return { ok: true, bundle: d.bundle };
}

function cachedLease() {
  try { return JSON.parse(fs.readFileSync(LEASE, 'utf8')); } catch (e) { return null; }
}

async function main() {
  const cmd = (process.argv[2] || 'status').toLowerCase();

  if (cmd === 'status') {
    const base = baseUrl();
    if (!base) {
      console.log('адрес сервиса не задан: data/control.json или EGRESSGATE_CONTROL_URL');
      console.log('режим: автономный (одна машина) — шлюз работает как раньше');
      return 0;
    }
    const m = await mode();
    const h = await health(1500);
    console.log('сервис: ' + base);
    console.log('режим:  ' + m);
    if (h.ok) console.log('данные: ' + JSON.stringify(h.data));
    else console.log('ошибка: ' + (h.error || 'нет ответа'));
    const l = cachedLease();
    if (l) console.log('аренда: ' + String(l.expires).slice(0, 16).replace('T', ' ') + ' · роль ' + l.role + ' · права ' + (l.rights || []).join(','));
    return m === 'online' ? 0 : 3;
  }

  if (cmd === 'mode') {
    console.log(await mode());
    return 0;
  }

  if (cmd === 'lease') {
    const id = process.argv[3];
    if (!id) { console.log('нужно: control.js lease <id>'); return 2; }
    const r = await lease(id);
    if (!r.ok) { console.log('ОТКАЗ: ' + r.error); return 3; }
    console.log('аренда выдана: ' + r.lease.name + ' · роль ' + r.lease.role + ' · права ' + (r.lease.rights || []).join(','));
    console.log('  до: ' + String(r.lease.expires).slice(0, 16).replace('T', ' ') + ' (' + r.lease.hours + ' ч)');
    return 0;
  }

  if (cmd === 'url') {
    const value = process.argv[3] || '';
    if (!value) {
      console.log(baseUrl() || 'адрес не задан');
      return baseUrl() ? 0 : 3;
    }
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(CONFIG, JSON.stringify({ url: value.replace(/\/$/, '') }, null, 1), 'utf8');
    console.log('адрес сервиса записан: ' + value);
    const m = await mode();
    console.log('режим сейчас: ' + m);
    return m === 'online' ? 0 : 3;
  }

  if (cmd === 'trust') {
    const urlArg = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '';
    const pinIdx = process.argv.indexOf('--pin');
    const pin = pinIdx >= 0 ? process.argv[pinIdx + 1] : '';
    const tofu = process.argv.includes('--tofu');
    const r = await trust(urlArg, pin, tofu);
    if (!r.ok) { console.log('ОТКАЗ: ' + r.error); return 3; }
    console.log('ключ системы принят · отпечаток ' + r.fingerprint + (r.pinned ? ' (сверен с вашим)' : ' (НЕ сверен — доверие наугад)'));
    return 0;
  }

  if (cmd === 'presence') {
    const event = (process.argv[3] || '').toLowerCase();
    if (event !== 'start' && event !== 'stop') { console.log('нужно: control.js presence start|stop'); return 2; }
    const me = currentId();
    if (!me) { console.log('нет привязанного id — выполните setup_employee.js'); return 2; }
    const base = baseUrl();
    if (!base) { console.log('адрес сервиса не задан'); return 3; }
    if (!(await health(1500)).ok) { console.log('сервис недоступен — отметку не ставим'); return 3; }
    const keyFile = path.join(DIR, me + '.key');
    if (!fs.existsSync(keyFile)) { console.log('нет ключа ' + me + ' — подписать отметку нечем'); return 3; }
    const at = new Date().toISOString();
    const proof = crypto.sign(null, Buffer.from('presence:' + me + ':' + event + ':' + at, 'utf8'),
      crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'))).toString('base64');
    const r = await fetch(base + '/api/presence', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: me, event, at, proof }),
    });
    const d = await r.json();
    if (!d.ok) { console.log('ОТКАЗ: ' + d.error); return 3; }
    console.log('отметка поставлена: ' + event + ' · ' + new Date().toLocaleTimeString('ru-RU'));
    return 0;
  }

  if (cmd === 'rules') {
    const id = process.argv[3] || currentId();
    const r = await rules(id);
    if (!r.ok) { console.log('ОТКАЗ: ' + r.error); return 3; }
    const b = r.bundle;
    console.log('правил в наборе: ' + (b.rules || []).length + ' · до ' + String(b.expires).slice(0, 10));
    if (b.role) {
      console.log('профиль: ' + b.role + ' v' + b.profile_version + ' · хеш ' + b.profile_hash
        + ' · коэффициентов ' + (b.coefficients || []).length
        + ' · поставщиков ' + (b.suppliers || []).length
        + ' · интеграций ' + (b.integrations || []).length);
      console.log('  права:      ' + ((b.rights || []).join(', ') || '—'));
      console.log('  маршруты:   ' + ((b.routes || []).join(', ') || '—'));
      console.log('  проверки:   ' + ((b.checks || []).join(', ') || '—'));
    }
    console.log('подпись проверена, сохранил в data/rules.bundle.json');
    return 0;
  }

  console.log('команды: status | mode | url <адрес> | lease <id> | rules | presence start|stop');
  return 2;
}

if (require.main === module) {
  main().then((c) => process.exit(c));
}

module.exports = { health, mode, modeSync, lease, rules, cachedLease, baseUrl, currentId };
