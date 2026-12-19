// Проверка read-only аудита памяти: конфликты, сроки, доверие и запрет выпуска.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-memaudit-'));
process.env.EGRESSGATE_DATA = TMP;
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function write(name, obj) { fs.writeFileSync(path.join(TMP, name), JSON.stringify(obj, null, 1), 'utf8'); }
function run(args) {
  try {
    return { code: 0, out: String(execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: process.env }) || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
const now = new Date().toISOString();
const later = new Date(Date.now() + 72 * 3600000).toISOString();
write('rules.json', [
  { id: 'R-A', text: 'НЕЛЬЗЯ завышать цену', mask: 16, tag: 'estimates' },
  { id: 'R-B', text: 'Можно завышать цену', mask: 16, tag: 'estimates' },
  { id: 'R-C', text: 'НЕЛЬЗЯ без аренды', mask: 32, tag: 'estimates' },
]);
write('rule_leases.json', {
  'R-A': { mask: 16, expires: later },
  'R-B': { mask: 16, expires: later },
});
write('knowledge.json', [
  { id: 'K-A', title: 'Проверенный прайс', version: '1', trust: 'verified', valid_until: '2099-12-31', tags: ['estimates'], sha256: 'a' },
  { id: 'K-B', title: 'Черновик', version: '1', trust: 'unverified', valid_until: '2099-12-31', tags: ['estimates'] },
  { id: 'K-C', title: 'Просроченный', version: '1', trust: 'verified', valid_until: '2020-01-01', tags: ['estimates'] },
  { id: 'K-D', title: 'Прайс A', key: 'price', version: '1', trust: 'verified', valid_until: '2099-12-31', tags: ['estimates'], sha256: 'd' },
  { id: 'K-E', title: 'Прайс B', key: 'price', version: '2', trust: 'verified', valid_until: '2099-12-31', tags: ['estimates'], sha256: 'e' },
]);
write('routes.json', [{ pattern: 'смет', stream: 'tcp', skill: 'estimate-flow', address: '10.2.0.1/16', checks: ['check'], tag: 'estimates' }]);
const before = fs.readdirSync(TMP).join('|');

const audit = run([path.join('tools', 'memory_audit.js'), '--json']);
const a = JSON.parse(audit.out);
check('аудит находит конфликт одного уровня', a.blocking === true && a.conflicts.some((c) => c.ids && c.ids.includes('R-A') && c.ids.includes('R-B')));
check('аудит видит правило без аренды', a.rules.dropped.some((d) => d.id === 'R-C'));
check('аудит видит непроверенное знание', a.knowledge.dropped.some((d) => d.id === 'K-B'));
check('аудит видит просроченное знание', a.knowledge.dropped.some((d) => d.id === 'K-C'));
check('аудит находит конфликт знаний по ключу', a.conflicts.some((c) => c.ids && c.ids.includes('K-D') && c.ids.includes('K-E')));
check('аудит возвращает код 1 при блокировке', audit.code === 1);
check('аудит ничего не записал', fs.readdirSync(TMP).join('|') === before);

const ctx = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
check('контекст помечает конфликт как BLOCKING', /BLOCKING/.test(ctx.out) && /конфликт:/i.test(ctx.out));
const snaps = fs.readdirSync(path.join(TMP, 'context')).filter((f) => f.startsWith('ctx-'));
const snap = JSON.parse(fs.readFileSync(path.join(TMP, 'context', snaps[0]), 'utf8'));
check('снимок хранит blocking', snap.blocking === true);
check('снимок хранит вид и доверие', snap.knowledge.every((k) => k.kind && k.trust));
check('снимок объясняет, почему знание здесь', snap.knowledge.every((k) => Boolean(k.why)));
check('конфликтующие правила не попали в контекст', !snap.rules.some((r) => r.id === 'R-A' || r.id === 'R-B'));

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('аудит памяти работает');
