// Кандидаты в память: предложить → подтвердить владельцем → только потом verified.
//
//   node tools/memory_candidate.js add --title "..." --text "..." --tags estimates \
//        --by agent --source "итог задачи" [--certificate f4] [--context ctx-...]
//   node tools/memory_candidate.js list [--all]
//   node tools/memory_candidate.js show <mc-id>
//   node tools/memory_candidate.js sign <mc-id> --as <owner> --valid-until YYYY-MM-DD
//   node tools/memory_candidate.js approve <mc-id> --by <owner> --valid-until YYYY-MM-DD \
//        --ts <мс> --proof <base64>
//   node tools/memory_candidate.js reject <mc-id> --by owner --why "..."
//
// add только пишет кандидата, knowledge.json не меняет. approve — явное решение
// владельца: подтверждение подписано ключом удостоверения с правом memory:approve
// (sign печатает ts и proof). Только после approve запись попадает в knowledge.json
// как trust=verified. Кандидат не может сам себя подтвердить: by ≠ created_by.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const atomic = require('./lib/atomic');
const signing = require('./lib/signing');
const ids = require('./lib/identities');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const CANDIDATES = path.join(DATA, 'memory_candidates.jsonl');
const KNOWLEDGE = path.join(DATA, 'knowledge.json');
const CERT_DIR = process.env.EGRESSGATE_CERTS ? String(process.env.EGRESSGATE_CERTS) : path.join(ROOT, 'certs');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flag(name) { return process.argv.includes(name); }
function now() { return new Date().toISOString(); }
function sha(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
function loadEvents() {
  if (!fs.existsSync(CANDIDATES)) return [];
  const out = [];
  for (const line of fs.readFileSync(CANDIDATES, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch (e) { throw new Error('memory_candidates.jsonl: битая строка'); }
  }
  return out;
}
function state() {
  const map = new Map();
  for (const e of loadEvents()) {
    if (e.type === 'candidate') map.set(e.id, { ...e, status: 'pending' });
    else if (e.type === 'approved' && map.has(e.id)) Object.assign(map.get(e.id), { status: 'approved', approved: e });
    else if (e.type === 'rejected' && map.has(e.id)) Object.assign(map.get(e.id), { status: 'rejected', rejected: e });
  }
  return map;
}
function append(ev) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.appendFileSync(CANDIDATES, JSON.stringify(ev) + '\n', 'utf8');
}
function loadKnowledge() {
  if (!fs.existsSync(KNOWLEDGE)) return [];
  try { const d = JSON.parse(fs.readFileSync(KNOWLEDGE, 'utf8')); return Array.isArray(d) ? d : []; }
  catch (e) { throw new Error('knowledge.json не читается'); }
}
function validDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function approvalMessage(id, until, ts) { return 'memory-approve:' + id + ':' + until + ':' + String(ts); }
function approveTs(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return s;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? String(ms) : '';
}

// Подпись кандидата ключом удостоверения с правом memory:approve.
// Владелец кладёт приватный ключ в data/identities/<id>.key (путь как у identity.js).
function cmdSign() {
  const id = process.argv[3] || '';
  const as = String(arg('--as', '') || '').trim();
  const until = String(arg('--valid-until', '') || '').trim();
  const ts = approveTs(arg('--ts', String(Date.now())));
  if (!id || !as || !validDate(until) || !ts) {
    console.error('нужно: sign <mc-id> --as <owner-id> --valid-until YYYY-MM-DD [--ts <мс>]');
    return 2;
  }
  const found = ids.loadChecked(as);
  if (!found.ok) { console.error('ОТКАЗ: удостоверение: ' + found.why); return 5; }
  if (!ids.hasRight(found.rec, 'memory:approve')) {
    console.error('ОТКАЗ: у ' + found.rec.name + ' нет права memory:approve'); return 6;
  }
  const keyFile = path.join(DATA, 'identities', as + '.key');
  if (!fs.existsSync(keyFile)) { console.error('ОТКАЗ: нет приватного ключа ' + as); return 5; }
  const priv = crypto.createPrivateKey(fs.readFileSync(keyFile, 'utf8'));
  const proof = crypto.sign(null, Buffer.from(approvalMessage(id, until, ts), 'utf8'), priv).toString('base64');
  console.log(JSON.stringify({ id, by: as, valid_until: until, ts, proof }, null, 1));
  return 0;
}

function verifyCert(id) {
  const file = path.join(CERT_DIR, String(id) + '.json');
  if (!fs.existsSync(file)) throw new Error('нет сертификата: ' + id);
  const cert = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ok = Boolean(cert && cert.signature) && signing.verify(cert, cert.signature);
  if (!ok) throw new Error('подпись сертификата не сходится: ' + id);
  return cert;
}

function cmdAdd() {
  const title = String(arg('--title', '') || '').trim();
  const by = String(arg('--by', '') || '').trim();
  const source = String(arg('--source', '') || '').trim();
  const certId = arg('--certificate');
  const contextId = arg('--context');
  if (!title) { console.error('нужно --title'); return 2; }
  if (!by) { console.error('нужно --by <кто предлагает>'); return 2; }
  if (!source && !certId && !contextId) { console.error('нужен источник: --source, --certificate или --context'); return 2; }
  if (certId) verifyCert(certId);
  const tags = String(arg('--tags', 'общее')).split(',').map((s) => s.trim()).filter(Boolean);
  if (!tags.length) tags.push('общее');
  const sourceFile = String(arg('--source-file', '') || '').trim();
  let sha256 = '';
  if (sourceFile) {
    const p = path.isAbsolute(sourceFile) ? sourceFile : path.join(ROOT, sourceFile);
    if (!fs.existsSync(p)) { console.error('нет файла-источника: ' + sourceFile); return 2; }
    sha256 = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  }
  const id = 'mc-' + now().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');
  append({
    type: 'candidate', id, at: now(), title, text: String(arg('--text', title) || title),
    tags, source, source_file: sourceFile, sha256, certificate: certId || null, context: contextId || null,
    created_by: by, status: 'pending',
  });
  console.log('кандидат: ' + id + ' (pending; knowledge.json не изменён)');
  return 0;
}

function cmdApprove() {
  const id = process.argv[3] && process.argv[3].startsWith('mc-') ? process.argv[3] : '';
  const by = String(arg('--by', '') || '').trim();
  const until = String(arg('--valid-until', '') || '').trim();
  const proof = String(arg('--proof', '') || '').trim();
  const ts = approveTs(arg('--ts', ''));
  if (!id) { console.error('нужно: approve <mc-id> --by <owner> --valid-until YYYY-MM-DD --ts <мс> --proof <base64>'); return 2; }
  if (!by) { console.error('нужно --by <owner>'); return 2; }
  if (!validDate(until)) { console.error('нужно --valid-until YYYY-MM-DD'); return 2; }
  if (!proof || !ts) { console.error('нужно подписанное подтверждение владельца: --ts и --proof (сначала sign)'); return 2; }
  const map = state();
  const c = map.get(id);
  if (!c) { console.error('кандидат не найден: ' + id); return 2; }
  if (c.status !== 'pending') { console.error('кандидат уже ' + c.status + ': ' + id); return 3; }
  if (c.created_by === by) { console.error('кандидат не подтверждает сам себя: by совпадает с created_by'); return 3; }
  const found = ids.loadChecked(by);
  if (!found.ok) { console.error('ОТКАЗ: удостоверение подтверждающего: ' + found.why); return 5; }
  if (!ids.hasRight(found.rec, 'memory:approve')) {
    console.error('ОТКАЗ: у ' + found.rec.name + ' нет права memory:approve'); return 6;
  }
  try {
    const key = crypto.createPublicKey(found.rec.pubkey);
    const okProof = crypto.verify(null, Buffer.from(approvalMessage(id, until, ts), 'utf8'), key, Buffer.from(proof, 'base64'));
    if (!okProof) { console.error('ОТКАЗ: подпись подтверждения не сходится'); return 6; }
  } catch (e) {
    console.error('ОТКАЗ: подпись не читается'); return 6;
  }
  const knowledge = loadKnowledge();
  let target = arg('--id', '');
  if (!target) {
    target = 'K-' + id.slice(-8).replace(/[^a-zA-Z0-9]/g, '') + '-' + crypto.randomBytes(2).toString('hex');
    while (knowledge.some((k) => k.id === target)) target = 'K-' + crypto.randomBytes(4).toString('hex');
  }
  if (knowledge.some((k) => k.id === target)) { console.error('такой id знания уже есть: ' + target); return 3; }
  const at = now();
  const entry = {
    id: target, title: c.title, version: '1', source: c.source_file || '',
    owner: by, trust: 'verified', valid_until: until, tags: c.tags || ['общее'],
    ...(c.sha256 ? { sha256: c.sha256 } : {}),
    provenance: {
      candidate: id, proposed_by: c.created_by, approved_by: by, approved_at: at,
      certificate: c.certificate || null, context: c.context || null, source_label: c.source || null,
      approval_ts: ts, approval_signature: proof,
    },
  };
  knowledge.push(entry);
  atomic.writeJsonAtomic(KNOWLEDGE, knowledge);
  append({ type: 'approved', id, at, by, target_id: target, valid_until: until, ts, proof });
  console.log('подтверждено: ' + id + ' → ' + target + ' (trust=verified, до ' + until + ')');
  return 0;
}

function cmdReject() {
  const id = process.argv[3] && process.argv[3].startsWith('mc-') ? process.argv[3] : '';
  const by = String(arg('--by', '') || '').trim();
  const why = String(arg('--why', '') || '').trim();
  if (!id || !by || !why) { console.error('нужно: reject <mc-id> --by <owner> --why "..."'); return 2; }
  const c = state().get(id);
  if (!c) { console.error('кандидат не найден: ' + id); return 2; }
  if (c.status !== 'pending') { console.error('кандидат уже ' + c.status + ': ' + id); return 3; }
  if (c.created_by === by) { console.error('кандидат не отклоняет сам себя: by совпадает с created_by'); return 3; }
  append({ type: 'rejected', id, at: now(), by, why });
  console.log('отклонено: ' + id);
  return 0;
}

function cmdList() {
  const all = flag('--all');
  const rows = [...state().values()].filter((c) => all || c.status === 'pending');
  if (!rows.length) { console.log(all ? 'кандидатов нет' : 'ожидающих кандидатов нет'); return 0; }
  for (const c of rows) console.log(c.status + '\t' + c.id + '\t' + c.title + (c.approved ? ' → ' + c.approved.target_id : ''));
  return 0;
}

function cmdShow() {
  const id = process.argv[3] || '';
  const c = state().get(id);
  if (!c) { console.error('кандидат не найден: ' + id); return 2; }
  console.log(JSON.stringify(c, null, 1));
  return 0;
}

const cmd = (process.argv[2] || '').toLowerCase();
let code = 2;
if (cmd === 'add') code = cmdAdd();
else if (cmd === 'list') code = cmdList();
else if (cmd === 'show') code = cmdShow();
else if (cmd === 'sign') code = cmdSign();
else if (cmd === 'approve') code = cmdApprove();
else if (cmd === 'reject') code = cmdReject();
else console.log('команды: add | list [--all] | show <id> | sign <id> --as <owner> --valid-until YYYY-MM-DD | approve <id> --by <owner> --valid-until YYYY-MM-DD --ts <мс> --proof <base64> | reject <id> --by <owner> --why "..."');
process.exit(code);
