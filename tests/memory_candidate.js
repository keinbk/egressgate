// Проверка кандидатов в память: add не меняет знания, approve — только владелец.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-mcand-'));
process.env.EGRESSGATE_DATA = TMP;
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args) {
  try {
    return { code: 0, out: String(execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: process.env }) || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function add(title, extra) {
  const r = run([path.join('tools', 'memory_candidate.js'), 'add', '--title', title, '--by', 'agent', '--source', 'test', ...(extra || [])]);
  const m = r.out.match(/mc-[a-z0-9-]+/);
  return { ...r, id: m ? m[0] : '' };
}
const knowledgeFile = path.join(TMP, 'knowledge.json');

// владелец — отдельное удостоверение с правом memory:approve
const ownerIssue = run([path.join('tools', 'identity.js'), 'issue', 'Владелец', '--id', 'owner', '--role', 'staff', '--rights', 'memory:approve', '--days', '30']);
check('удостоверение владельца создано', ownerIssue.code === 0 && /owner/.test(ownerIssue.out));
function sign(id, until) {
  const s = run([path.join('tools', 'memory_candidate.js'), 'sign', id, '--as', 'owner', '--valid-until', until, '--ts', String(Date.now())]);
  return { ...s, data: (() => { try { return JSON.parse(s.out); } catch (e) { return null; } })() };
}

const a = add('Проверенный факт из задачи');
check('кандидат создан и получил id', a.code === 0 && /^mc-/.test(a.id), a.id);
check('add не создал knowledge.json', !fs.existsSync(knowledgeFile));
check('новый кандидат виден как pending', /pending/.test(run([path.join('tools', 'memory_candidate.js'), 'list']).out));

const signed = sign(a.id, '2099-12-31');
check('подпись владельца создаётся', signed.code === 0 && signed.data && signed.data.proof && signed.data.ts);
const noProof = run([path.join('tools', 'memory_candidate.js'), 'approve', a.id, '--by', 'owner', '--valid-until', '2099-12-31']);
check('без подписи подтверждение не проходит', noProof.code !== 0);
const approve = run([path.join('tools', 'memory_candidate.js'), 'approve', a.id, '--by', 'owner', '--valid-until', '2099-12-31', '--ts', signed.data.ts, '--proof', signed.data.proof]);
check('владелец подтвердил кандидата', approve.code === 0 && /trust=verified/.test(approve.out));
const k = JSON.parse(fs.readFileSync(knowledgeFile, 'utf8'));
check('после approve запись стала verified', k.length === 1 && k[0].trust === 'verified' && k[0].valid_until === '2099-12-31');
check('в записи сохранён провенанс', Boolean(k[0].provenance && k[0].provenance.candidate === a.id && k[0].provenance.approved_by === 'owner'));
check('в провенансе есть подпись подтверждения', Boolean(k[0].provenance && k[0].provenance.approval_signature));
check('повторное подтверждение запрещено', run([path.join('tools', 'memory_candidate.js'), 'approve', a.id, '--by', 'owner', '--valid-until', '2099-12-31', '--ts', signed.data.ts, '--proof', signed.data.proof]).code !== 0);

const b = add('Кандидат для отклонения');
const reject = run([path.join('tools', 'memory_candidate.js'), 'reject', b.id, '--by', 'owner', '--why', 'не подтверждается']);
check('кандидата можно отклонить', reject.code === 0 && /отклонено/.test(reject.out));
check('отклонение не меняет знания', JSON.parse(fs.readFileSync(knowledgeFile, 'utf8')).length === 1);
check('отклонённый не висит в pending', !run([path.join('tools', 'memory_candidate.js'), 'list']).out.includes(b.id));

const c = add('Кандидат для проверки самоподтверждения');
const self = run([path.join('tools', 'memory_candidate.js'), 'approve', c.id, '--by', 'agent', '--valid-until', '2099-12-31', '--ts', '1', '--proof', 'x']);
check('кандидат не подтверждает сам себя', self.code !== 0 && /сам себя/.test(self.out));
check('самоподтверждение не создало запись', JSON.parse(fs.readFileSync(knowledgeFile, 'utf8')).length === 1);

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('кандидаты в память работают');
