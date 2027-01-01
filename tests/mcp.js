// Проверка MCP-сервера: рукопожатие, список инструментов, вызовы.
//
//   node tests/mcp.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Свой каталог: MCP-тест проверяет инструменты и не должен чистить настоящие data/ и certs/.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-mcp-'));
const CERTS = path.join(DATA, 'certs');
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// чистый старт + маршрут с настоящей проверкой: сертификат без проверок не выдаётся
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });
fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify({
  version: 1,
  routes: [
    { id: 'mcpdoc', pattern: 'документ|проверк', stream: 'udp', checks: ['command:node -e process.exit(0)'] },
    { id: 'mcpest', pattern: 'смет', stream: 'tcp', checks: ['command:node -e process.exit(0)'] },
  ],
}, null, 1), 'utf8');

const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'mcp.js')], {
  cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  env: { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS },
});

let buffer = '';
const pending = new Map();
let nextId = 1;

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { continue; }
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('нет ответа на ' + method)), 20000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function callTool(name, args) {
  return rpc('tools/call', { name, arguments: args }).then((msg) => {
    if (!msg.result) return { ok: false, error: msg.error && msg.error.message };
    const text = msg.result.content[0].text;
    try { return JSON.parse(text); } catch (e) { return { raw: text }; }
  });
}

(async () => {
  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    check('рукопожатие проходит', init.result && init.result.protocolVersion === '2025-06-18',
      init.result ? 'версия ' + init.result.protocolVersion : 'нет ответа');
    check('сервер представляется', init.result && init.result.serverInfo && init.result.serverInfo.name === 'egressgate',
      init.result ? init.result.serverInfo.name + ' ' + init.result.serverInfo.version : '');

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const list = await rpc('tools/list', {});
    const names = (list.result ? list.result.tools : []).map((t) => t.name).sort();
    check('список инструментов', names.join(',') === 'certify,gate,identity,remember,seal,sign', names.join(', '));

    const doc = path.join(DATA, 'mcp_doc.txt');
    fs.writeFileSync(doc, 'Смета для клиента, итого 25 309,20', 'utf8');

    const rem = await callTool('remember', { title: 'Важное для MCP', source: 'mcp test', tags: 'estimates', by: 'owner' });
    check('remember сохраняет важное через MCP', rem && rem.ok === true && rem.trust === 'verified' && /^10\.3\.0\./.test(rem.address || ''), (rem && rem.address) || String(rem && rem.error || ''));

    const cert = await callTool('certify', { file: doc, task: 'документ для проверки' });
    check('certify выдаёт сертификат', cert.ok && cert.signed && cert.hash, 'id ' + cert.id + ', подпись ' + (cert.signed ? 'есть' : 'нет'));

    const gateOk = await callTool('gate', { id: cert.id });
    check('gate выпускает с сертификатом', gateOk.ok && gateOk.allowed, gateOk.reason);

    // смета без подписи сметчика не выпускается и через MCP
    const estDoc = path.join(DATA, 'mcp_estimate.xlsx');
    fs.writeFileSync(estDoc, 'смета, итого 25 309,20', 'utf8');
    const estCert = await callTool('certify', { file: estDoc, task: 'смета для клиента' });
    const estGate = await callTool('gate', { id: estCert.id });
    check('gate не выпускает смету без подписи (код 10)', estGate.ok === false && estGate.code === 10, 'код ' + estGate.code);

    // подпись сметчика: право sign:estimates проверяется удостоверением
    const issue = (name, rights) => {
      const out = require('child_process').execFileSync(process.execPath, [path.join(ROOT, 'tools', 'identity.js'), 'issue', name, '--rights', rights, '--days', '1'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS } });
      return (out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
    };
    const nosign = issue('Тест Без Права', 'files');
    const sid = issue('Тест Сметчик', 'sign:estimates');
    const signBad = await callTool('sign', { file: estDoc, as: nosign });
    check('sign отказывает без права sign:estimates', signBad.ok === false, String(signBad.reason || '').slice(0, 60));
    const signed = await callTool('sign', { file: estDoc, as: sid });
    check('sign подписывает файл сметчика', signed.ok === true, signed.reason);
    const estGate2 = await callTool('gate', { id: estCert.id });
    check('gate выпускает смету после подписи', estGate2.ok && estGate2.allowed, estGate2.reason);
    try { fs.unlinkSync(estDoc); } catch (e) {}

    const gateBad = await callTool('gate', { id: 'f999' });
    check('gate отказывает без сертификата', gateBad.ok === false && gateBad.code === 4, 'код ' + gateBad.code + ' · ' + gateBad.reason);

    // файл изменился после проверки
    fs.writeFileSync(doc, 'Смета для клиента, итого 99 999,99', 'utf8');
    const gateChanged = await callTool('gate', { id: cert.id });
    check('gate ловит изменение файла', gateChanged.ok === false && gateChanged.code === 6 || gateChanged.code === 5,
      'код ' + gateChanged.code + ' · ' + gateChanged.reason);

    // пломба
    const people = require('child_process').execFileSync(process.execPath, [path.join(ROOT, 'tools', 'identity.js'), 'issue', 'Тест Получатель', '--rights', 'files', '--days', '1'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, EGRESSGATE_DATA: DATA, EGRESSGATE_CERTS: CERTS } });
    const pid = (people.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
    const toCert = await callTool('certify', { file: doc, task: 'документ получателю', to: pid });
    const noTo = await callTool('gate', { id: toCert.id });
    check('MCP gate требует получателя, если он зафиксирован (код 15)', noTo.ok === false && noTo.code === 15,
      'код ' + noTo.code + ' · ' + noTo.reason);
    const toOk = await callTool('gate', { id: toCert.id, to: pid });
    check('MCP gate выпускает в правильного получателя', toOk.ok === true && toOk.allowed, toOk.reason);
    const sealed = await callTool('seal', { file: doc, to: pid });
    check('seal создаёт конверт', sealed.ok && fs.existsSync(path.join(DATA, 'mcp_doc.txt.sealed')), path.basename(sealed.envelope || ''));

    const idn = await callTool('identity', { id: pid });
    check('identity показывает состояние', idn.ok === true, (idn.detail || '').slice(0, 40));

    const unknown = await callTool('nope', {});
    check('неизвестный инструмент отклоняется', unknown.ok === false, String(unknown.error || '').slice(0, 40));

    // уборка участника
    try {
      const dir = path.join(DATA, 'identities');
      for (const f of fs.readdirSync(dir)) {
        if ([pid, sid, nosign].some((id) => id && f.startsWith(id))) fs.unlinkSync(path.join(dir, f));
      }
    } catch (e) {}
    try { fs.unlinkSync(doc); } catch (e) {}
    try { fs.unlinkSync(doc + '.sealed'); } catch (e) {}
  } finally {
    child.kill();
  }

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('MCP-сервер работает: агент может звать certify и gate');
})();
