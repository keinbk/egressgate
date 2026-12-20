// remember.js — DHCP-подобный приём важного в память.
//
//   node tools/remember.js add --title "Важный факт" [--text "подробнее"] \
//        --source "откуда" --by owner [--tags estimates] [--route estimate] \
//        [--mask 16] [--valid-until 2027-12-31] [--json]
//   node tools/remember.js list [--json]
//   node tools/remember.js show <id> [--json]
//
// Что делает add:
//   1. проверяет дубли (по содержимому) и конфликт заголовка — молча не перезаписывает;
//   2. подбирает теги: --tags, --route или маршрут по классификатору router.decide;
//   3. выдаёт адрес (10.3.0.x, группа docs) и обновляет ARP (MAC, область, отпечаток);
//   4. пишет verified-запись в knowledge.json с провенансом (кто отметил и откуда);
//   5. возвращает квитанцию {id, address, tags, routes, mac}.
//
// Это канал уже отмеченного важного (владелец сказал «запомни» / факт подтверждён).
// Предположения агента без такой отметки по-прежнему идут через memory_candidate
// (add → owner approve), а не через remember.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const atomic = require('./lib/atomic');
const router = require('./router');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const KNOWLEDGE = path.join(DATA, 'knowledge.json');
const ADDRESSES = path.join(DATA, 'addresses.json');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flag(name) { return process.argv.includes(name); }
function norm(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}
function sha(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function today() { return new Date().toISOString().slice(0, 10); }
function plusYear() {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}
function finish(code, human, json) {
  if (flag('--json')) console.log(JSON.stringify(json, null, 1));
  else console.log(human);
  process.exit(code);
}
function fail(code, message, extra) {
  finish(code, '✗ ' + message, { ok: false, code, error: message, ...(extra || {}) });
}
function loadJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
}
function loadKnowledge() {
  if (!fs.existsSync(KNOWLEDGE)) return [];
  const d = JSON.parse(fs.readFileSync(KNOWLEDGE, 'utf8'));
  if (!Array.isArray(d)) throw new Error('knowledge.json: ожидался массив');
  return d;
}
function runNode(script, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, script), ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 60000, env: process.env,
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function findRoute(key) {
  const routes = router.loadRoutes();
  return routes.find((r) => String(r.id) === key) || routes.find((r) => String(r.pattern) === key) || null;
}
function routesForTags(tags) {
  const all = router.loadRoutes();
  const set = new Set((tags || []).map((t) => String(t).toLowerCase()));
  if (set.has('общее')) return all.map((r) => r.id || r.pattern).filter(Boolean);
  return all.filter((r) => r.tag && set.has(String(r.tag).toLowerCase()))
    .map((r) => r.id || r.pattern).filter(Boolean);
}
function addressOf(id) {
  const db = loadJson(ADDRESSES, {});
  return (db && db[id] && db[id].address) || '';
}
function arpMac(id) {
  try {
    const r = runNode('arp.js', ['list', '--json']);
    const rows = JSON.parse(r.out);
    const rec = Array.isArray(rows) ? rows.find((x) => x.type === 'knowledge' && x.id === id) : null;
    return rec ? rec.mac || '' : '';
  } catch (e) { return ''; }
}
function receipt(entry, extra) {
  const tags = entry.tags || [];
  const routes = routesForTags(tags);
  const address = addressOf(entry.id);
  return {
    ok: true, duplicate: false, id: entry.id, title: entry.title, text: entry.text || '',
    address, tags, routes, trust: entry.trust, by: entry.owner || '', valid_until: entry.valid_until || '',
    mac: arpMac(entry.id), ...(extra || {}),
  };
}

function cmdAdd() {
  const titleIn = String(arg('--title', '') || '').trim();
  const textIn = String(arg('--text', '') || '').trim();
  if (!titleIn && !textIn) return fail(2, 'нужно --title "..." (или --text "...")');
  const title = titleIn || textIn;
  const text = textIn || titleIn;
  const source = String(arg('--source', '') || '').trim();
  if (!source) return fail(2, 'нужен источник: --source "откуда это"');
  const by = String(arg('--by', 'owner') || '').trim() || 'owner';
  const validUntil = String(arg('--valid-until', '') || '').trim() || plusYear();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) return fail(2, '--valid-until должен быть YYYY-MM-DD');
  const mask = Number(arg('--mask', 16));
  if (![32, 24, 16, 8].includes(mask)) return fail(2, 'маска: 32 | 24 | 16 | 8');

  let tags = String(arg('--tags', '') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const routeArg = String(arg('--route', '') || '').trim();
  let tagsSource = tags.length ? 'explicit' : '';
  let chosenRoute = null;
  if (routeArg) {
    const r = findRoute(routeArg);
    if (!r) return fail(2, 'маршрут не найден: ' + routeArg);
    chosenRoute = { id: r.id || r.pattern, skill: r.skill || '', tag: r.tag || '' };
    if (!tags.length) {
      tags = r.tag ? [String(r.tag).toLowerCase()] : ['общее'];
      tagsSource = 'route';
    }
  }
  if (!tags.length) {
    const d = router.decide(title + '. ' + text);
    if (d.matched && d.tag) {
      tags = [String(d.tag).toLowerCase()];
      tagsSource = 'classifier';
      chosenRoute = { id: d.id || d.pattern, skill: d.skill || '', tag: d.tag };
    } else {
      tags = ['общее'];
      tagsSource = 'default';
    }
  }

  let knowledge;
  try { knowledge = loadKnowledge(); } catch (e) { return fail(3, e.message); }

  const contentHash = sha(norm(text));
  const titleKey = norm(title);
  const contentMatch = knowledge.find((k) =>
    (k.content_hash && k.content_hash === contentHash)
    || (k.text && norm(k.text) === norm(text))
    || (!k.text && norm(k.title) === norm(text))
  );
  if (contentMatch) {
    const extra = { duplicate: true, id: contentMatch.id, existing_title: contentMatch.title };
    const r = receipt(contentMatch, extra);
    return finish(0, 'уже помню: ' + contentMatch.id + ' · адрес ' + (r.address || '—') + ' · маршруты: ' + (r.routes.join(', ') || '—'), r);
  }
  const titleMatch = knowledge.find((k) => norm(k.title) === titleKey);
  if (titleMatch) {
    return fail(3, 'конфликт: заголовок уже есть (' + titleMatch.id + '), но содержимое другое — не перезаписываю', {
      existing: { id: titleMatch.id, title: titleMatch.title, address: addressOf(titleMatch.id) },
    });
  }

  let id = '';
  do { id = 'K-' + crypto.randomBytes(4).toString('hex'); } while (knowledge.some((k) => k.id === id));

  const addrRun = runNode('addresses.js', ['assign', '--group', 'docs', '--id', id, '--mask', String(mask), '--tag', tags.join(',')]);
  if (addrRun.code !== 0) return fail(2, 'адрес не выдан: ' + addrRun.out);

  const at = new Date().toISOString();
  const entry = {
    id, title, text, version: '1', source: '', owner: by, trust: 'verified', valid_until: validUntil,
    tags, sha256: contentHash, content_hash: contentHash,
    provenance: {
      intake: 'remember', proposed_by: by, marked_by: by, source_label: source, at,
      route: chosenRoute ? chosenRoute.id : null, tags_source: tagsSource,
    },
  };
  knowledge.push(entry);
  try {
    atomic.writeJsonAtomic(KNOWLEDGE, knowledge);
  } catch (e) {
    // не оставляем висячий адрес, если запись знания не удалась
    runNode('addresses.js', ['remove', id]);
    return fail(3, 'не удалось записать knowledge.json: ' + e.message);
  }
  const sync = runNode('arp.js', ['sync']);
  const r = receipt(entry);
  r.arp_sync = sync.code === 0 ? 'ok' : 'ошибка: ' + sync.out.slice(0, 120);
  finish(0,
    'помню: ' + entry.id + ' · адрес ' + (r.address || '—') + ' · теги ' + tags.join(',')
      + ' · маршруты: ' + (r.routes.join(', ') || '—') + (r.mac ? ' · MAC ' + r.mac : ''),
    r);
}

function cmdList() {
  const knowledge = (() => { try { return loadKnowledge(); } catch (e) { return []; } })();
  if (flag('--json')) {
    console.log(JSON.stringify(knowledge.map((k) => ({ id: k.id, title: k.title, tags: k.tags || [], trust: k.trust, address: addressOf(k.id) })), null, 1));
    return;
  }
  if (!knowledge.length) { console.log('знаний пока нет'); return; }
  for (const k of knowledge) {
    console.log((k.id + '  ' + (addressOf(k.id) || '—')).padEnd(28) + '  ' + String(k.trust || '').padEnd(10) + (k.tags || []).join(',') + '  ' + k.title);
  }
}

function cmdShow() {
  const id = process.argv[3] || '';
  const knowledge = (() => { try { return loadKnowledge(); } catch (e) { return []; } })();
  const k = knowledge.find((x) => x.id === id || x.title === id);
  if (!k) return fail(2, 'не помню: ' + id);
  const r = { ...k, address: addressOf(k.id), mac: arpMac(k.id), routes: routesForTags(k.tags || []) };
  if (flag('--json')) console.log(JSON.stringify(r, null, 1));
  else console.log(k.id + ' · ' + k.title + ' · ' + (r.address || '—') + ' · ' + (k.tags || []).join(','));
}

const cmd = (process.argv[2] || '').toLowerCase();
if (cmd === 'add') cmdAdd();
else if (cmd === 'list') cmdList();
else if (cmd === 'show') cmdShow();
else {
  console.log('команды: add --title "..." --text "..." --source "..." --by owner [--tags a,b] [--route id] [--mask 16] [--valid-until YYYY-MM-DD] [--json] | list | show <id>');
  process.exit(2);
}
