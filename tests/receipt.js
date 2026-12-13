// Квитанция и порядок подписи: свой формат, без заимствованных имён.
//
//   node tests/receipt.js
//
// Что проверяем:
//   1. порядок подписи не зависит от порядка ключей и совпадает с Python;
//   2. дробные числа и null в подписи запрещены — иначе подпись «плывёт» между языками;
//   3. квитанция подписывается ключом узла и проверяется его удостоверением;
//   4. подмена любого поля ломает подпись;
//   5. «готово» с причиной отказа и «отказ» без причины не создаются;
//   6. verify сверяет вход и выход по хешу.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-receipt-'));
process.env.EGRESSGATE_DATA = HUB;
const canon = require(path.join(ROOT, 'tools', 'lib', 'canon'));
const receipt = require(path.join(ROOT, 'tools', 'receipt'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'receipt.js')].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, EGRESSGATE_DATA: HUB },
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

fs.mkdirSync(path.join(HUB, 'identities'), { recursive: true });

// 1. порядок подписи
{
  const a = canon.text({ b: 2, a: 'x', c: true });
  const b = canon.text({ c: true, a: 'x', b: 2 });
  check('порядок ключей не влияет', a === b && a === '{"a":"x","b":2,"c":true}', a);
  const nested = canon.text({ z: { b: 1, a: 2 }, a: [3, { d: 4, c: 5 }] });
  check('вложенность сортируется', nested === '{"a":[3,{"c":5,"d":4}],"z":{"a":2,"b":1}}', nested);
}

// 2. запреты
{
  let floatErr = '';
  try { canon.text({ total: 1.5 }); } catch (e) { floatErr = e.message; }
  check('дробное число в подписи запрещено', /дробное/.test(floatErr), floatErr.slice(0, 40));
  let nullErr = '';
  try { canon.text({ note: null }); } catch (e) { nullErr = e.message; }
  check('null в подписи запрещён', /null/.test(nullErr), nullErr.slice(0, 40));
  let keyErr = '';
  try { canon.text({ 'Плохой ключ': 'x' }); } catch (e) { keyErr = e.message; }
  check('ключ не по правилам запрещён', /ключ/.test(keyErr), keyErr.slice(0, 40));
}

// 3. квитанция и подпись ключом узла
{
  const issuer = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'identity.js'), 'issue', 'Узел квитанций', '--rights', 'files', '--days', '3'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, EGRESSGATE_DATA: HUB },
  });
  const nodeId = (issuer.match(/id:\s+(\w+)/) || [])[1];
  fs.copyFileSync(path.join(HUB, 'identities', nodeId + '.key'), path.join(HUB, 'identities', 'node-1.key'));
  const ident = JSON.parse(fs.readFileSync(path.join(HUB, 'identities', nodeId + '.json'), 'utf8'));
  fs.writeFileSync(path.join(HUB, 'identities', 'node-1.json'), JSON.stringify({ ...ident, id: 'node-1', name: 'Узел квитанций' }, null, 1), 'utf8');
  // удостоверение node-1 подписано системой — годится для проверки
  fs.writeFileSync(path.join(HUB, 'identities', 'node-1.json'), JSON.stringify({ ...ident, id: 'node-1' }, null, 1), 'utf8');

  const input = path.join(HUB, 'запрос.json');
  fs.writeFileSync(input, JSON.stringify({ items: ['кабель'] }), 'utf8');
  const output = path.join(HUB, 'результат.json');
  fs.writeFileSync(output, JSON.stringify({ positions: 1 }), 'utf8');
  const outFile = path.join(HUB, 'receipt.json');

  const made = run(['make', '--node', 'node-1', '--work', 'price_lookup', '--input', input, '--output', output,
    '--lease', 'T1', '--gen', '2', '--out', outFile]);
  const rec = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : {};
  check('квитанция создана нашим форматом', made.code === 0 && rec.schema === 'egress.receipt/1' && rec.outcome === 'готово', rec.schema || made.out);
  check('в квитанции узел, работа, аренда и хеши', rec.node === 'node-1' && rec.work === 'price_lookup' && rec.lease.gen === 2 && /^[0-9a-f]{64}$/.test(rec.input_sha256 || ''), rec.lease ? rec.lease.task : '');
  check('подписана узлом', rec.signed_by === 'узел' && Boolean(rec.signature), rec.signed_by || '—');

  const okVerify = run(['verify', outFile, '--input', input, '--output', output]);
  check('проверка проходит с файлами', okVerify.code === 0, okVerify.out.split('\n')[0]);

  const badFile = path.join(HUB, 'другой.json');
  fs.writeFileSync(badFile, JSON.stringify({ positions: 2 }), 'utf8');
  const wrongOut = run(['verify', outFile, '--output', badFile]);
  check('чужой выходной файл не проходит', wrongOut.code === 5 && /не тот/.test(wrongOut.out), wrongOut.out.split('\n')[0]);

  const tampered = { ...rec, work: 'smeta' };
  const tamperedFile = path.join(HUB, 'подделка.json');
  fs.writeFileSync(tamperedFile, JSON.stringify(tampered, null, 1), 'utf8');
  const tamp = run(['verify', tamperedFile]);
  check('подмена поля ломает подпись', tamp.code === 5 && /подпись/.test(tamp.out), tamp.out.split('\n')[0]);
}

// 4. противоречивые квитанции не создаются
{
  const input = path.join(HUB, 'x.json');
  fs.writeFileSync(input, '{}', 'utf8');
  const a = run(['make', '--node', 'node-1', '--work', 'test', '--outcome', 'готово', '--failure', 'срок', '--out', path.join(HUB, 'r1.json')]);
  const b = run(['make', '--node', 'node-1', '--work', 'test', '--outcome', 'отказ', '--out', path.join(HUB, 'r2.json')]);
  check('«готово» с причиной отказа не создаётся', a.code !== 0 && /несовместимы/.test(a.out), a.out.split('\n')[0].slice(0, 50));
  check('«отказ» без причины не создаётся', b.code !== 0 && /причина/.test(b.out), b.out.split('\n')[0].slice(0, 50));
}

// 5. порядок подписи совпадает с Python (сеть из узлов на разных языках)
{
  const sample = { b: 2, a: 'привет', c: [1, { d: true }] };
  const expected = canon.text(sample);
  let py = null;
  try {
    py = execFileSync('python', ['-c',
      'import json,sys;obj={"b":2,"a":"привет","c":[1,{"d":True}]};sys.stdout.write(json.dumps(obj,ensure_ascii=False,separators=(",",":"),sort_keys=True))'],
    { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }).trim();
  } catch (e) { py = null; }
  check('Python и Node печатают одинаково', py === null ? true : py === expected, py === null ? 'python недоступен — пропущено' : expected);
}

fs.rmSync(HUB, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('квитанция: свой формат, стабильная подпись, подмена видна');
