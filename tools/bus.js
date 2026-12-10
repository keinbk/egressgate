// Шина событий: одна обработка — много получателей (мультикаст на практике).
//
//   node tools/bus.js publish акт.разобран --file "путь.json"     опубликовать событие
//   node tools/bus.js publish акт.разобран --json "{\"акт\":\"216-Н\"}"
//   node tools/bus.js subscribe акт.разобран реестр "node tools/..."
//   node tools/bus.js topics                    кто на что подписан
//   node tools/bus.js pending                   сколько событий ждёт доставки
//   node tools/bus.js deliver [--dry]           разослать подписчикам
//
// Дедупликация: одинаковое событие (тот же topic + тот же payload) второй раз не публикуется.
// Подписчик — команда, которой событие отдаётся через переменную окружения BUS_EVENT.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const BUS = path.join(DATA, 'bus.jsonl');
const SUBS = path.join(DATA, 'bus_subs.json');
const SENT = path.join(DATA, 'bus_delivered.json');

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch (e) { return null; }
  }).filter(Boolean);
}

function subs() {
  try {
    return JSON.parse(fs.readFileSync(SUBS, 'utf8'));
  } catch (e) {
    return {};
  }
}

function saveSubs(s) {
  fs.mkdirSync(path.dirname(SUBS), { recursive: true });
  fs.writeFileSync(SUBS, JSON.stringify(s, null, 1), 'utf8');
}

function sent() {
  try {
    return JSON.parse(fs.readFileSync(SENT, 'utf8'));
  } catch (e) {
    return {};
  }
}


function allConsumers() {
  const table = subs();
  const out = {};
  for (const [topic, list] of Object.entries(table)) {
    for (const x of list) out[x.consumer] = { ...x, topic };
  }
  return out;
}

function deliverOne(ev, x) {
  try {
    execSync(x.cmd, { cwd: ROOT, encoding: 'utf8', timeout: 600000,
      env: { ...process.env, BUS_EVENT: JSON.stringify(ev) } });
    return true;
  } catch (e) {
    console.log('ошибка у ' + x.consumer + ': ' + String(e.message).slice(0, 100));
    return false;
  }
}

function approved(action) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(DATA, 'approvals.json'), 'utf8'));
    const now = Date.now();
    return list.find((a) => !a.used && now - (a.ts || 0) < 15 * 60000 &&
      (a.cmd === action || action.includes(a.cmd) || a.cmd.includes(action)));
  } catch (e) {
    return null;
  }
}

function consumeApproval(action) {
  try {
    const file = path.join(DATA, 'approvals.json');
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    const i = list.findIndex((a) => a.cmd === action || action.includes(a.cmd) || a.cmd.includes(action));
    if (i >= 0) { list[i].used = true; fs.writeFileSync(file, JSON.stringify(list, null, 1), 'utf8'); }
  } catch (e) {}
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  if (!cmd || cmd === 'topics') {
    const s = subs();
    const topics = Object.keys(s);
    if (!topics.length) {
      console.log('подписок нет');
      return 0;
    }
    for (const t of topics) {
      console.log(t + ':');
      for (const x of s[t]) console.log('  ← ' + x.consumer + '  ' + x.cmd);
    }
    return 0;
  }

  if (cmd === 'subscribe') {
    const [topic, consumer, ...cmdParts] = rest;
    if (!topic || !consumer || !cmdParts.length) {
      console.log('нужно: subscribe <тема> <получатель> "<команда>"');
      return 2;
    }
    const s = subs();
    s[topic] = s[topic] || [];
    const cmdStr = cmdParts.join(' ');
    if (!s[topic].some((x) => x.consumer === consumer)) {
      s[topic].push({ consumer, cmd: cmdStr });
      saveSubs(s);
      console.log('подписан: ' + consumer + ' на ' + topic);
    } else {
      console.log('уже подписан: ' + consumer);
    }
    return 0;
  }

  if (cmd === 'unsubscribe') {
    const [topic, consumer] = rest;
    if (!topic || !consumer) {
      console.log('нужно: unsubscribe <тема> <получатель>');
      return 2;
    }
    const s = subs();
    if (!s[topic] || !s[topic].length) {
      console.log('на ' + topic + ' никто не подписан');
      return 2;
    }
    const before = s[topic].length;
    s[topic] = s[topic].filter((x) => x.consumer !== consumer);
    if (s[topic].length === before) {
      console.log('нет подписчика ' + consumer + ' на ' + topic);
      return 2;
    }
    if (!s[topic].length) delete s[topic];
    saveSubs(s);
    console.log('отписан: ' + consumer + ' от ' + topic);
    return 0;
  }

  if (cmd === 'publish') {
    const topic = rest[0];
    if (!topic) {
      console.log('нужно: publish <тема> --json "{...}" | --file путь');
      return 2;
    }
    let payload = null;
    const jIdx = rest.indexOf('--json');
    const fIdx = rest.indexOf('--file');
    if (jIdx >= 0) {
      try {
        payload = JSON.parse(rest[jIdx + 1]);
      } catch (e) {
        console.log('плохой JSON: ' + e.message);
        return 2;
      }
    } else if (fIdx >= 0) {
      try {
        payload = JSON.parse(fs.readFileSync(rest[fIdx + 1], 'utf8'));
      } catch (e) {
        console.log('не прочитать файл: ' + e.message);
        return 2;
      }
    } else {
      payload = { text: rest.slice(1).join(' ') };
    }

    const hash = crypto.createHash('sha1').update(topic + JSON.stringify(payload)).digest('hex').slice(0, 16);
    const existing = readJsonl(BUS);
    if (existing.some((e) => e.hash === hash)) {
      console.log('уже публиковалось (дедупликация): ' + topic);
      return 0;
    }
    const ev = { id: 'e' + (existing.length + 1), topic, hash, at: new Date().toISOString(), payload };
    fs.mkdirSync(path.dirname(BUS), { recursive: true });
    fs.appendFileSync(BUS, JSON.stringify(ev) + '\n', 'utf8');
    console.log('опубликовано: ' + ev.id + ' · ' + topic);
    return 0;
  }


  if (cmd === 'send') {
    const consumer = rest[0];
    if (!consumer) {
      console.log('нужно: send <получатель> --json "{...}" | --file путь');
      return 2;
    }
    const targets = allConsumers();
    const x = targets[consumer];
    if (!x) {
      console.log('нет такого получателя: ' + consumer);
      console.log('известные: ' + Object.keys(targets).join(', '));
      return 2;
    }
    let payload = null;
    const jIdx = rest.indexOf('--json');
    const fIdx = rest.indexOf('--file');
    if (jIdx >= 0) { try { payload = JSON.parse(rest[jIdx + 1]); } catch (e) { console.log('плохой JSON'); return 2; } }
    else if (fIdx >= 0) { try { payload = JSON.parse(fs.readFileSync(rest[fIdx + 1], 'utf8')); } catch (e) { console.log('не прочитать файл'); return 2; } }
    else payload = { text: rest.slice(1).join(' ') };

    const ev = { id: 'u' + Date.now(), topic: x.topic, at: new Date().toISOString(), payload };
    const ok = deliverOne(ev, x);
    console.log(ok ? 'доставлено лично: ' + consumer : 'не доставлено: ' + consumer);
    return ok ? 0 : 1;
  }

  if (cmd === 'broadcast') {
    const text = rest.filter((a) => !a.startsWith('--')).join(' ').trim();
    if (!text) {
      console.log('нужно: broadcast "сообщение"');
      return 2;
    }
    // предохранитель 1: подтверждение владельца
    const action = 'broadcast ' + text;
    const ap = approved(action) || approved('broadcast');
    if (!ap) {
      console.log('✋ broadcast требует подтверждения владельца:');
      console.log('   firewall.js approve "broadcast ' + text.slice(0, 40) + '" --comment "что сказал владелец"');
      return 7;
    }
    // предохранитель 2: лимит в час
    try {
      execFileSync(process.execPath, [path.join(__dirname, 'rate.js'), 'take', 'broadcast', '--limit', '5', '--per', '3600'], { encoding: 'utf8', timeout: 15000 });
    } catch (e) {
      console.log('лимит broadcast исчерпан (5 в час) — это защита от шторма');
      return 6;
    }
    consumeApproval(action);
    const list = subs()['объявление'] || [];
    if (!list.length) {
      console.log('нет подписчиков на «объявление» — рассылать некому');
      return 0;
    }
    const ev = { id: 'b' + Date.now(), topic: 'объявление', at: new Date().toISOString(), payload: { text } };
    let ok = 0;
    for (const x of list) if (deliverOne(ev, x)) ok++;
    console.log('broadcast: доставлено ' + ok + ' из ' + list.length);
    return ok === list.length ? 0 : 1;
  }

  if (cmd === 'pending') {
    const delivered = sent();
    const rows = readJsonl(BUS);
    const waiting = rows.filter((e) => {
      const s = subs()[e.topic] || [];
      const done = delivered[e.id] || [];
      return s.some((x) => !done.includes(x.consumer));
    });
    console.log('событий всего: ' + rows.length + ' · ждут доставки: ' + waiting.length);
    return 0;
  }

  if (cmd === 'deliver') {
    const dry = rest.includes('--dry');
    const table = subs();
    const delivered = sent();
    const rows = readJsonl(BUS);
    let ran = 0, skipped = 0, failed = 0;
    for (const ev of rows) {
      const list = table[ev.topic] || [];
      if (!list.length) { skipped++; continue; }
      delivered[ev.id] = delivered[ev.id] || [];
      for (const x of list) {
        if (delivered[ev.id].includes(x.consumer)) continue;
        if (dry) {
          console.log('[dry] ' + ev.id + ' → ' + x.consumer + ': ' + x.cmd);
          continue;
        }
        try {
          execSync(x.cmd, {
            cwd: ROOT, encoding: 'utf8', timeout: 600000,
            env: { ...process.env, BUS_EVENT: JSON.stringify(ev) },
          });
          delivered[ev.id].push(x.consumer);
          ran++;
        } catch (e) {
          failed++;
          console.log('ошибка у ' + x.consumer + ': ' + String(e.message).slice(0, 100));
        }
      }
    }
    if (!dry) {
      fs.writeFileSync(SENT, JSON.stringify(delivered, null, 1), 'utf8');
      console.log('доставлено: ' + ran + ' · ошибок: ' + failed + ' · без подписчиков: ' + skipped);
    }
    return 0;
  }

  console.log('команды: publish | subscribe | topics | pending | deliver');
  return 2;
}

process.exit(main());
