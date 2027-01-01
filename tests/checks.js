// Проверки почты/цен и явный тип документа.
//
//   node tests/checks.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-'));
const DATA = path.join(TMP, 'data');
const ENV = { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: path.join(TMP, 'certs') };
process.env.EGRESSGATE_DATA = DATA;
const router = require(path.join(ROOT, 'tools', 'router'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(tool, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool)].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 60000, env: ENV,
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}
function file(name, value) {
  const f = path.join(TMP, name);
  fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  return f;
}
fs.mkdirSync(DATA, { recursive: true });

const mail = file('mail.json', { messages: [{ from: 'a@b', date: '2027-01-01', subject: 'акт' }] });
check('mail_digest принимает полную сводку', run('checks/mail_digest.js', [mail]).code === 0, 'валидная');
const emptyMail = file('empty.json', { messages: [] });
check('mail_digest отклоняет пустую сводку', run('checks/mail_digest.js', [emptyMail]).code === 1, 'пустая');
const letter = file('letter.txt', 'Добрый день. Направляем документы. С уважением.');
check('mail_digest принимает обычное письмо', run('checks/mail_digest.js', [letter]).code === 0, 'письмо');

const prices = file('prices.json', { prices: [{ name: 'кабель', price: 65, source: 'https://x', date: '2027-01-01' }] });
check('price_check принимает цену с источником и датой', run('checks/price_check.js', [prices]).code === 0, 'валидная');
const noSource = file('prices_bad.json', { prices: [{ name: 'кабель', price: 65, date: '2027-01-01' }] });
check('price_check отклоняет цену без источника', run('checks/price_check.js', [noSource]).code === 1, 'без источника');

// Проверки подключены к встроенным маршрутам.
const rMail = router.decide('проверь почту');
check('маршрут почты использует mail_digest', rMail.checks.includes('mail_digest'), rMail.checks.join(', '));
const rPrice = router.decide('посчитай цену материала');
check('маршрут цен использует price_check', rPrice.checks.includes('price_check'), rPrice.checks.join(', '));
const rEst = router.decide('сделай смету');
check('смета имеет явный тип estimate', rEst.doc_type === 'estimate', 'doc_type=' + rEst.doc_type);

const open = run('firewall.js', ['open', 'документ без слов о типе', '--type', 'estimate']);
let flow = null;
try {
  const st = JSON.parse(fs.readFileSync(path.join(DATA, 'conntrack.json'), 'utf8'));
  flow = st.flows[st.flows.length - 1];
} catch (e) {}
check('open --type сохраняет явный тип', open.code === 0 && flow && flow.doc_type === 'estimate', flow ? 'doc_type=' + flow.doc_type : 'нет потока');

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('проверки почты/цен подключены, тип документа задаётся явно');
