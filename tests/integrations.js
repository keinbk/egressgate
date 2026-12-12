// Проверка адаптеров к фреймворкам: форма инструментов и настоящие вызовы.
//
//   node tests/integrations.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Свой каталог: адаптеры проверяются без вмешательства в настоящие data/ и certs/.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-integrations-'));
const CERTS = path.join(DATA, 'certs');
process.env.EGRESSGATE_DATA = DATA;
process.env.EGRESSGATE_CERTS = CERTS;
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// чистое состояние + маршрут с настоящей проверкой: сертификат без проверок не выдаётся
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });
fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [{ id: 'integ', pattern: 'проверк|txt', stream: 'udp', checks: ['command:node -e process.exit(0)'] }],
}, null, 1), 'utf8');

const eg = require(path.join(ROOT, 'integrations', 'langchain', 'egressgate'));

(async () => {
  // 1. форма инструментов совместима с LangChain Tool
  const tools = eg.asTools();
  const names = tools.map((t) => t.name).join(',');
  check('три инструмента в форме LangChain', names === 'egress_certify,egress_gate,egress_seal', names);
  check('у каждого есть описание и функция', tools.every((t) => t.description && typeof t.func === 'function'), '');

  // 2. настоящий вызов через инструмент
  const doc = path.join(DATA, 'lc_doc.txt');
  fs.writeFileSync(doc, 'смета для клиента, итого 25 309,20', 'utf8');

  const certRaw = tools[0].func(doc);
  const cert = JSON.parse(certRaw);
  check('egress_certify выдаёт сертификат', cert.ok === true && cert.id, 'id ' + cert.id + ', ' + cert.verdict);

  const gateRaw = tools[1].func(cert.id);
  const gate = JSON.parse(gateRaw);
  check('egress_gate выпускает по сертификату', gate.ok === true && gate.allowed === true, gate.reason);

  const gateBad = JSON.parse(tools[1].func('f404'));
  check('egress_gate отказывает без сертификата', gateBad.ok === false && gateBad.code === 4, 'код ' + gateBad.code);

  // 3. обработчик цепочки ловит файл из вывода и считает, можно ли выпускать
  const handler = new eg.Callback({ task: 'проверка цепочки' });
  await handler.handleChainEnd({ answer: 'готово, файл ' + doc });
  check('обработчик нашёл файл в выводе', Boolean(handler.lastCert), handler.lastCert ? 'id ' + handler.lastCert.id : 'нет');
  check('обработчик разрешает выпуск', handler.canRelease() === true, 'блокировок ' + handler.blocked.length);

  // 4. пломба через инструмент
  const issue = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'identity.js'), 'issue', 'Тест Получатель', '--rights', 'files', '--days', '2'], { cwd: ROOT, encoding: 'utf8' });
  const pid = (issue.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
  const sealed = JSON.parse(tools[2].func({ file: doc, to: pid }));
  check('egress_seal создаёт конверт', sealed.ok === true && fs.existsSync(doc + '.sealed'), path.basename(sealed.envelope || ''));

  // 5. питоновский адаптер: синтаксис и запуск, если есть python
  const py = path.join(ROOT, 'integrations', 'llamaindex', 'egressgate.py');
  check('файл питоновского адаптера на месте', fs.existsSync(py), 'integrations/llamaindex/egressgate.py');

  const candidates = ['python', 'python3'];
  let pyRun = null;
  for (const bin of candidates) {
    try {
      pyRun = execFileSync(bin, ['-c', 'import sys; print(sys.version)'], { encoding: 'utf8', timeout: 15000 });
      break;
    } catch (e) { pyRun = null; }
  }
  if (pyRun) {
    try {
      const out = execFileSync('python', [py, doc], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
      const ok = /"ok": ?true/.test(out);
      check('питоновский адаптер вызывает CLI', ok, out.split('\n')[1] ? 'вердикт получен' : '');
    } catch (e) {
      // пробуем python3
      try {
        const out = execFileSync('python3', [py, doc], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
        check('питоновский адаптер вызывает CLI', /"ok": ?true/.test(out), '');
      } catch (e2) {
        check('питоновский адаптер вызывает CLI', false, String(e2.message).slice(0, 60));
      }
    }
  } else {
    console.log('• python не найден — проверка питоновского адаптера пропущена');
  }

  // уборка
  try { fs.unlinkSync(doc); } catch (e) {}
  try { fs.unlinkSync(doc + '.sealed'); } catch (e) {}
  try {
    const dir = path.join(DATA, 'identities');
    for (const f of fs.readdirSync(dir)) if (f.startsWith(pid)) fs.unlinkSync(path.join(dir, f));
  } catch (e) {}

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('адаптеры работают: инструменты LangChain и вызовы LlamaIndex');
})();
