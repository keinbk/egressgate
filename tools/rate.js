// Rate limiting: не больше N действий за интервал — чтобы поток не захлебнул работу.
//
//   node tools/rate.js take acts_intake --limit 40 --per 3600
//       код 0 — можно (и слот занят), код 1 — лимит исчерпан, код 2 — ошибка аргументов
//   node tools/rate.js show            что сейчас в ведре
//   node tools/rate.js reset <key>     сбросить счётчик (на новый час/сутки)
//
// Ведро простое: храним список времён событий в окне, старое выбрасываем.
// Состояние — данные\rate.json.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const FILE = path.join(DATA, 'rate.json');

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

function save(s) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(s, null, 1), 'utf8');
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) : def;
}

function main() {
  const cmd = (process.argv[2] || '').toLowerCase();
  const st = load();

  if (cmd === 'show') {
    const keys = Object.keys(st);
    if (!keys.length) {
      console.log('счётчиков нет');
      return 0;
    }
    for (const k of keys) {
      console.log('%s · событий в окне: %d', k, (st[k].events || []).length);
    }
    return 0;
  }

  if (cmd === 'reset') {
    const key = process.argv[3];
    if (!key) return 2;
    delete st[key];
    save(st);
    console.log('сброшено: ' + key);
    return 0;
  }

  if (cmd === 'take') {
    const key = process.argv[3];
    if (!key) {
      console.log('нужно: take <ключ> --limit N --per секунд');
      return 2;
    }
    const limit = arg('--limit', 40);
    const per = arg('--per', 3600) * 1000;
    const now = Date.now();
    const bucket = st[key] || { events: [] };
    bucket.events = (bucket.events || []).filter((t) => now - t < per);
    if (bucket.events.length >= limit) {
      const oldest = bucket.events[0];
      const wait = Math.ceil((per - (now - oldest)) / 1000);
      console.log('лимит: %d за %d с исчерпан, ждать ещё %d с', limit, per / 1000, wait);
      st[key] = bucket;
      save(st);
      return 1;
    }
    bucket.events.push(now);
    st[key] = bucket;
    save(st);
    console.log('можно: %d из %d за окно', bucket.events.length, limit);
    return 0;
  }

  console.log('команды: take <ключ> --limit N --per сек | show | reset <ключ>');
  return 2;
}

process.exit(main());
