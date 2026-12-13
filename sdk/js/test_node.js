// sdk/js/test_node.js — проверка SDK на JavaScript: конверт, коды, порядок подписи.
//
//   node sdk/js/test_node.js
//
// Проверяем то же, что в Python-SDK, плюс главное для двух языков: канонизация и
// подпись совпадают с tools/lib/canon.js и с Python — иначе узел на Node и проверка
// на Python разойдутся.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sdkjs-'));
process.env.EGRESSGATE_DATA = HUB;
const sdk = require(path.join(__dirname, 'egressgate_node'));
const libCanon = require(path.join(ROOT, 'tools', 'lib', 'canon'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(tool, args, env) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, EGRESSGATE_DATA: HUB, ...(env || {}) },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

(async () => {
  check('корень проекта найден', fs.existsSync(path.join(sdk.projectRoot(), 'tools', 'share.js')), sdk.projectRoot());
  check('контракт v1', sdk.CONTRACT_VERSION === 1, String(sdk.CONTRACT_VERSION));

  // 1. порядок подписи: тот же, что в tools/lib/canon.js
  const sample = { b: 2, a: 'привет', c: [1, { d: true }] };
  check('канонизация совпадает с lib/canon', sdk.canonText(sample) === libCanon.text(sample), sdk.canonText(sample));
  let floatBad = false;
  try { sdk.canonText({ total: 1.5 }); } catch (e) { floatBad = e instanceof sdk.CanonError; }
  check('дробное число в подписи запрещено', floatBad, 'CanonError');
  let nullBad = false;
  try { sdk.canonText({ note: null }); } catch (e) { nullBad = e instanceof sdk.CanonError; }
  check('null в подписи запрещён', nullBad, 'CanonError');
  let pyOk = null;
  try {
    pyOk = execFileSync('python', ['-c',
      'import json,sys;sys.stdout.write(json.dumps({"b":2,"a":"привет","c":[1,{"d":True}]},ensure_ascii=False,separators=(",",":"),sort_keys=True))'],
    { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }).trim();
  } catch (e) { pyOk = null; }
  check('Python печатает то же самое', pyOk === null || pyOk === sdk.canonText(sample), pyOk === null ? 'python недоступен — пропущено' : 'ok');

  // 2. коды отказов
  const r4 = new sdk.Refused(4);
  check('отказ говорит кодом и причиной', r4.code === 4 && /сертификат/.test(r4.reason) && r4.message.startsWith('[4]'), r4.message);
  const r9 = new sdk.Refused(9);
  check('локальный режим узнаётся по коду', /локальный/.test(r9.reason), r9.reason);

  // 3. конверт результата
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sdkjs-res-'));
  const inp = path.join(tmp, 'вход.json');
  fs.writeFileSync(inp, JSON.stringify({ items: ['кабель'] }), 'utf8');
  const res = new sdk.Result('py-1', 'price_lookup', { task: 'T1', gen: 2 });
  res.attachInput(inp).set('positions', [{ name: 'кабель' }]).miss('шкаф', 'в прайсе нет — не выдумываю', 1);
  const outFile = res.write(path.join(tmp, 'result.json'));
  const saved = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  check('конверт v1 на месте', saved.node_contract === 1 && saved.kind === 'price_lookup' && saved.node === 'py-1', saved.node_contract);
  check('хеш входа посчитан', saved.input.sha256 === sdk.sha256(inp), saved.input.sha256.slice(0, 12));
  check('missing назван причиной', saved.missing.length === 1 && /не выдумываю/.test(saved.missing[0].why), saved.missing[0].why);

  // 4. квитанция и паспорт через SDK (у узла своё удостоверение)
  fs.mkdirSync(path.join(HUB, 'identities'), { recursive: true });
  const issued = run('identity.js', ['issue', 'Узел JS', '--rights', 'files', '--days', '3']);
  const identId = (issued.out.match(/id:\s+(\w+)/) || [])[1];
  const rec = JSON.parse(fs.readFileSync(path.join(HUB, 'identities', identId + '.json'), 'utf8'));
  fs.copyFileSync(path.join(HUB, 'identities', identId + '.key'), path.join(HUB, 'identities', 'js-1.key'));
  fs.writeFileSync(path.join(HUB, 'identities', 'js-1.json'), JSON.stringify({ ...rec, id: 'js-1' }, null, 1), 'utf8');

  const node = new sdk.Node('js-1', { root: ROOT, env: { EGRESSGATE_DATA: HUB } });
  const receiptFile = path.join(tmp, 'receipt.json');
  const receipt = node.receipt({ work: 'price_lookup', input: inp, output: outFile, lease: 'T1', gen: 2, out: receiptFile });
  check('SDK делает квитанцию', receipt.schema === 'egress.receipt/1' && receipt.lease.gen === 2 && receipt.signed_by === 'узел', receipt.schema + ' · ' + receipt.signed_by);
  check('SDK проверяет квитанцию', node.verifyReceipt(receiptFile, { input: inp, output: outFile }) === true, 'подпись и файлы сходятся');
  const otherOut = path.join(tmp, 'другой.json');
  fs.writeFileSync(otherOut, JSON.stringify({ positions: 2 }), 'utf8');
  let wrongOut = null;
  try { node.verifyReceipt(receiptFile, { output: otherOut }); } catch (e) { wrongOut = e; }
  check('чужой выход SDK ловит', wrongOut instanceof sdk.Refused && wrongOut.code === 5 && /не тот/.test(wrongOut.reason), wrongOut ? '[' + wrongOut.code + '] ' + wrongOut.reason.slice(0, 30) : 'пропустил');

  const passFile = path.join(tmp, 'passport.json');
  const pass = node.passport({ out: passFile, can: ['echo'], profile: 'buyer', name: 'Узел JS' });
  check('SDK делает паспорт', pass.schema === 'egress.passport/1' && pass.can[0] === 'echo', pass.schema);
  check('SDK проверяет паспорт', node.verifyPassport(passFile) === true, 'подпись сходится');
  node.passport({ out: passFile, can: 'echo', publish: true });
  check('SDK публикует паспорт', fs.existsSync(path.join(HUB, 'passports', 'js-1.json')), 'passports/js-1.json');

  // 5. ручные проверки разбираются так же, как в Python
  const pending = sdk.Gate.pending('  •  ссылка и дата у каждой цены — ручная проверка не выполнена: нужен waive\n');
  check('ручные проверки разбираются по имени', pending.length === 1 && pending[0] === 'ссылка и дата у каждой цены', pending.join(','));

  fs.rmSync(HUB, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('SDK узла на JS: конверт, коды, квитанция, паспорт, канонизация как в Python');
})();
