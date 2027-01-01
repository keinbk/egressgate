// Единый паспорт участника: agent / service / human.
//
//   node tests/participant.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'participant-'));
const results = [];

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'participant.js')].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
    });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

const ex = run(['example', 'agent']);
let p = null;
try { p = JSON.parse(ex.out); } catch (e) {}
check('example выдаёт участника', ex.code === 0 && p && p.schema === 'egress.participant/1' && p.type === 'agent', ex.code + '');
const file = path.join(TMP, 'agent.json');
fs.writeFileSync(file, JSON.stringify(p), 'utf8');
const ok = run(['validate', file]);
check('валидный паспорт проходит', ok.code === 0 && /ОК/.test(ok.out), ok.out.trim());

const bad = { ...p, type: 'robot' };
const badFile = path.join(TMP, 'bad.json');
fs.writeFileSync(badFile, JSON.stringify(bad), 'utf8');
check('неизвестный тип отклоняется', run(['validate', badFile]).code === 2, 'robot');
const noFlow = { ...p, flow: ['request', 'result'] };
const noFlowFile = path.join(TMP, 'noflow.json');
fs.writeFileSync(noFlowFile, JSON.stringify(noFlow), 'utf8');
check('неполный поток отклоняется', run(['validate', noFlowFile]).code === 2, 'flow');
check('поля перечислены', /identity.*capabilities.*provenance/i.test(run(['fields']).out), 'fields');

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('контракт участника: agent / service / human проверяются по единым полям');
