// Проверка отчёта по токенам: полная память против контекста темы.
// Запуск: node tests/token_report.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'token_report.js');
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-report-'));
const now = new Date().toISOString();
const later = new Date(Date.now() + 86400000).toISOString();

const rules = [];
for (let i = 1; i <= 30; i += 1) {
  rules.push({
    id: 'R-' + String(i).padStart(3, '0'),
    text: (i % 3 === 0 ? 'НЕЛЬЗЯ ' : 'Правило ') + 'номер ' + i + ' про работу; текст достаточной длины, чтобы отчёт был осмысленным.',
    mask: i % 3 === 0 ? 32 : 16,
    tag: i <= 20 ? 'estimates' : 'network',
  });
}
fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify(rules, null, 1), 'utf8');
fs.writeFileSync(path.join(dir, 'knowledge.json'), JSON.stringify([
  { id: 'K-001', title: 'Прайс поставщика', version: '3', source: '', trust: 'verified', valid_until: '2099-12-31', tags: ['estimates'], sha256: 'a' },
  { id: 'K-002', title: 'Схема сети офиса', version: '2', source: '', trust: 'verified', valid_until: '2099-12-31', tags: ['network'], sha256: 'b' },
], null, 1), 'utf8');
const leases = {};
for (const r of rules) leases[r.id] = { mask: r.mask, permanent: true, tag: r.tag, issued: now, last_used: now, expires: null };
fs.writeFileSync(path.join(dir, 'rule_leases.json'), JSON.stringify(leases, null, 1), 'utf8');
fs.writeFileSync(path.join(dir, 'routes.json'), JSON.stringify([
  { pattern: 'смет', stream: 'tcp', skill: 'smeta-po-aktu', address: '10.2.0.1/16', checks: ['smeta_check'], tag: 'estimates' },
  { pattern: 'сеть|vpn', stream: 'tcp', skill: 'set-i-routery', address: '10.2.0.2/16', checks: ['obhod_check'], tag: 'network' },
], null, 1), 'utf8');

const env = { ...process.env, EGRESSGATE_DATA: dir };
function run(args) {
  try {
    const out = execFileSync(process.execPath, [TOOL].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 60000, env });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

(async () => {
  const r1 = run(['сделай смету по акту']);
  const rep1 = JSON.parse(fs.readFileSync(path.join(dir, 'token-report.json'), 'utf8'));
  check('отчёт строится и сохраняется', r1.code === 0 && rep1.route && rep1.route.skill === 'smeta-po-aktu', 'код ' + r1.code);
  check('полная память посчитана по правилам', rep1.full.rules === 30 && rep1.full.tokens > 100, 'правил ' + rep1.full.rules + ' · токенов ' + rep1.full.tokens);
  check('контекст темы меньше полной памяти', rep1.selected.rules > 0 && rep1.selected.rules < 30 && rep1.ratio > 1.5, 'выбрано ' + rep1.selected.rules + ' · экономия ×' + rep1.ratio);
  check('оценка токенов = символы / 3', rep1.full.tokens === Math.round(rep1.full.chars / 3), rep1.full.chars + ' симв');

  const r2 = run(['проверь сеть и vpn']);
  const rep2 = JSON.parse(fs.readFileSync(path.join(dir, 'token-report.json'), 'utf8'));
  check('другая тема — другой набор правил', r2.code === 0 && rep2.route.skill === 'set-i-routery' && rep2.selected.rules < rep1.selected.rules, 'сеть: ' + rep2.selected.rules + ' правил');

  const outFile = path.join(dir, 'TOKEN.md');
  const r3 = run(['сделай смету по акту', '--out', outFile]);
  const md = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
  check('markdown-отчёт пишется', r3.code === 0 && /вся память/.test(md) && /контекст темы/.test(md), 'размер ' + md.length);
  check('в отчёте назван метод', /3 chars per token/.test(md), 'ok');

  fs.rmSync(dir, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('токены: экономия маршрутизации измерена, а не обещана');
})();
