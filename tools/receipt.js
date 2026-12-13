// Квитанция работы: что узел сделал, по какой задаче и с какими файлами.
//
//   node tools/receipt.js make --node py-prices-1 --work price_lookup \
//        --input "запрос.json" --output "результат.json" \
//        --lease T1 --gen 2 --out receipt.json
//   node tools/receipt.js verify receipt.json [--input file] [--output file]
//   node tools/receipt.js show receipt.json
//
// Зачем отдельно от сертификата. Сертификат говорит «этот файл проверен и его можно
// выпускать». Квитанция говорит «этот узел сделал эту работу по этой аренде» — она
// нужна до сертификата и остаётся рядом с результатом. Сертификат выпускает релиз,
// квитанцию подписывает исполнитель: это разные вещи, и права у них разные.
//
// Формат наш: schema «egress.receipt/1», имена полей и порядок подписи описаны
// в docs/RECEIPT.md. Чужим спецификациям мы не соответствуем и не заявляем об этом:
// общие только идеи (хеши, подпись, время), а не формат.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const canon = require('./lib/canon');
const signing = require('./lib/signing');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const SCHEMA = 'egress.receipt/1';
const OUTCOMES = ['готово', 'отказ'];
const FAILURES = ['', 'срок', 'вход', 'внутри'];

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function sha(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (e) { return ''; }
}

function isoNow() { return new Date().toISOString(); }

// Ключ квитанции: узел подписывает своим ключом, если он у нас есть; иначе ключом системы.
function nodeKey(node) {
  const own = path.join(DATA, 'identities', String(node || '') + '.key');
  if (node && fs.existsSync(own)) return { key: fs.readFileSync(own, 'utf8'), by: 'узел' };
  signing.ensureKeys();
  return { key: fs.readFileSync(signing.PRIV, 'utf8'), by: 'система' };
}

function build(opts) {
  const o = opts || {};
  const input = o.input ? sha(o.input) : '';
  const output = o.output ? sha(o.output) : '';
  if (o.input && !input) throw new Error('входной файл не читается: ' + o.input);
  if (o.output && !output) throw new Error('выходной файл не читается: ' + o.output);
  const body = {
    schema: SCHEMA,
    node: String(o.node || ''),
    client: String(o.client || 'owner'),
    work: String(o.work || ''),
    profile: String(o.profile || ''),
    input_sha256: input,
    output_sha256: output,
    outcome: OUTCOMES.includes(o.outcome) ? o.outcome : 'готово',
    failure: FAILURES.includes(o.failure) ? (o.failure || '') : '',
    finished_at: String(o.at || isoNow()),
    lease: { task: String(o.lease || ''), gen: Number(o.gen || 0) },
  };
  if (body.outcome === 'готово' && body.failure) throw new Error('«готово» и причина отказа несовместимы');
  if (body.outcome === 'отказ' && !body.failure) throw new Error('у отказа должна быть причина: срок · вход · внутри');
  if (!body.node) throw new Error('нужен --node');
  if (!body.work) throw new Error('нужен --work');

  const { key, by } = nodeKey(body.node);
  const signature = crypto.sign(null, canon.bytes(body), crypto.createPrivateKey(key)).toString('base64');
  return { ...body, signature, signed_by: by };
}

function verify(rec, opts) {
  const o = opts || {};
  if (!rec || rec.schema !== SCHEMA) return { ok: false, why: 'это не квитанция нашего формата' };
  const body = { ...rec };
  const signature = body.signature;
  delete body.signature;
  delete body.signed_by;
  if (!signature) return { ok: false, why: 'нет подписи' };

  let pub = null;
  // ключ узла берём из его удостоверения; нет удостоверения — проверяем ключом системы
  try {
    const ident = JSON.parse(fs.readFileSync(path.join(DATA, 'identities', String(rec.node || '') + '.json'), 'utf8'));
    if (ident && ident.pubkey) pub = ident.pubkey;
  } catch (e) { /* у узла может не быть удостоверения */ }
  if (!pub && fs.existsSync(signing.PUB)) pub = fs.readFileSync(signing.PUB, 'utf8');
  if (!pub) return { ok: false, why: 'нечем проверять: нет публичного ключа' };

  let ok = false;
  try {
    ok = crypto.verify(null, canon.bytes(body), crypto.createPublicKey(pub), Buffer.from(String(signature), 'base64'));
  } catch (e) { ok = false; }
  if (!ok) return { ok: false, why: 'подпись не сходится' };

  if (o.input) {
    const h = sha(o.input);
    if (!h) return { ok: false, why: 'входной файл не читается' };
    if (h !== rec.input_sha256) return { ok: false, why: 'входной файл не тот, что в квитанции' };
  }
  if (o.output) {
    const h = sha(o.output);
    if (!h) return { ok: false, why: 'выходной файл не читается' };
    if (h !== rec.output_sha256) return { ok: false, why: 'выходной файл не тот, что в квитанции' };
  }
  return { ok: true, why: '' };
}

function main() {
  const [cmd, file] = process.argv.slice(2);
  if (cmd === 'make') {
    const rec = build({
      node: arg('--node'), client: arg('--client'), work: arg('--work'), profile: arg('--profile'),
      input: arg('--input'), output: arg('--output'), lease: arg('--lease'), gen: arg('--gen'),
      outcome: arg('--outcome'), failure: arg('--failure'), at: arg('--at'),
    });
    const out = arg('--out', '');
    if (!out) { process.stdout.write(JSON.stringify(rec, null, 1) + '\n'); return 0; }
    fs.writeFileSync(out, JSON.stringify(rec, null, 1), 'utf8');
    console.log('квитанция: ' + out + ' · ' + rec.schema + ' · ' + rec.outcome + (rec.failure ? ' (' + rec.failure + ')' : ''));
    console.log('подписана: ' + rec.signed_by + ' · узел ' + rec.node + ' · работа ' + rec.work);
    return 0;
  }
  if (cmd === 'verify') {
    if (!file) { console.log('нужно: receipt.js verify <файл> [--input f] [--output f]'); return 2; }
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    const r = verify(rec, { input: arg('--input'), output: arg('--output') });
    console.log(r.ok ? 'квитанция в порядке: ' + rec.schema + ' · ' + rec.outcome : 'ОТКАЗ: ' + r.why);
    return r.ok ? 0 : 5;
  }
  if (cmd === 'show') {
    if (!file) { console.log('нужно: receipt.js show <файл>'); return 2; }
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    console.log('схема:     ' + rec.schema);
    console.log('узел:      ' + rec.node + (rec.profile ? ' · профиль ' + rec.profile : ''));
    console.log('работа:    ' + rec.work + ' · заказчик ' + rec.client);
    console.log('аренда:    ' + (rec.lease ? rec.lease.task + ' поколение ' + rec.lease.gen : '—'));
    console.log('итог:      ' + rec.outcome + (rec.failure ? ' · ' + rec.failure : ''));
    console.log('вход:      ' + (rec.input_sha256 || '—').slice(0, 16) + '…');
    console.log('выход:     ' + (rec.output_sha256 || '—').slice(0, 16) + '…');
    console.log('время:     ' + rec.finished_at);
    console.log('подпись:   ' + (rec.signature || 'нет').slice(0, 24) + '… (' + (rec.signed_by || '?') + ')');
    return 0;
  }
  console.log('команды: make | verify <файл> | show <файл>');
  return 2;
}

if (require.main === module) process.exit(main());

module.exports = { build, verify, SCHEMA, OUTCOMES, FAILURES };
