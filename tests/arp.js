// Проверка ARP-реестра проекта: автовыдача MAC, дрейф, миграции, отмена.
// Запуск: node tests/arp.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ARP = path.join(ROOT, 'tools', 'arp.js');
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arp-project-'));
const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 1), 'utf8');

write('rules.json', [
  { id: 'R-001', text: 'НЕЛЬЗЯ отправлять без сертификата', mask: 32, tag: 'estimates' },
  { id: 'R-002', text: 'Проверять договор по формуле', mask: 24, tag: 'estimates' },
]);
write('addresses.json', {
  'R-001': { address: '10.1.16.1/32', group: 'rules', mask: 32, tag: 'estimates' },
  'R-002': { address: '10.1.16.2/24', group: 'rules', mask: 24, tag: 'estimates' },
});
write('knowledge.json', [
  { id: 'K-001', title: 'Прайс поставщика', version: '3', trust: 'verified', valid_until: '2099-12-31', tags: ['estimates'], sha256: 'aaa' },
]);
write('routes.json', [
  { pattern: 'смет', stream: 'tcp', skill: 'smeta-po-aktu', address: '10.2.0.1/16', checks: ['smeta_check'], tag: 'estimates' },
  { pattern: 'почт', stream: 'tcp', skill: 'proverka-pochty', address: '10.2.0.2/16', checks: ['mail_digest'], tag: 'mail' },
]);

const env = { ...process.env, EGRESSGATE_DATA: dir };
function arp(args) {
  try {
    const out = execFileSync(process.execPath, [ARP].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 60000, env });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}
const reg = () => fs.readFileSync(path.join(dir, 'arp_registry.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const mig = () => fs.readFileSync(path.join(dir, 'arp_migrations.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

(async () => {
  const s1 = arp(['sync']);
  const rows = reg();
  check('sync создал объекты', s1.code === 0 && rows.length >= 7 && rows.some((r) => r.id === 'R-001') && rows.some((r) => r.id === 'K-001') && rows.some((r) => r.id === 'смет'), 'записей ' + rows.length);
  check('MAC уникальны и по типам', new Set(rows.map((r) => r.mac)).size === rows.length && rows.every((r) => /^02:01:0[1-4]:[0-9A-F]{2}:[0-9A-F]{2}$/.test(r.mac)), 'записей ' + rows.length);
  check('правило получило адрес из addresses.js', (rows.find((r) => r.id === 'R-001') || {}).address === '10.1.16.1/32', (rows.find((r) => r.id === 'R-001') || {}).address);

  const s2 = arp(['sync']);
  check('повторный sync стабилен', /создано 0/.test(s2.out) && reg().length === rows.length, s2.out.trim());

  const before = mig().length;
  write('rules.json', [
    { id: 'R-001', text: 'НЕЛЬЗЯ отправлять без сертификата. Уточнено.', mask: 32, tag: 'estimates' },
    { id: 'R-002', text: 'Проверять договор по формуле', mask: 24, tag: 'estimates' },
  ]);
  const s3 = arp(['sync']);
  check('правка правила — дрейф', /дрейф 1/.test(s3.out) && mig().slice(before).some((m) => m.id === 'R-001' && m.field === 'hash'), s3.out.trim());

  write('rules.json', [
    { id: 'R-001', text: 'НЕЛЬЗЯ отправлять без сертификата. Уточнено.', mask: 32, tag: 'estimates,acts' },
    { id: 'R-002', text: 'Проверять договор по формуле', mask: 24, tag: 'estimates' },
  ]);
  const s4 = arp(['sync']);
  check('смена тегов правила — миграция области', mig().some((m) => m.id === 'R-001' && m.field === 'scope') && /миграций 1/.test(s4.out), s4.out.trim());

  write('routes.json', [
    { pattern: 'смет', stream: 'tcp', skill: 'smeta-po-aktu', address: '10.2.0.1/16', checks: ['smeta_check'], tag: 'estimates' },
    { pattern: 'почт', stream: 'tcp', skill: 'zhurnal-zadach', address: '10.2.0.3/16', checks: ['mail_digest'], tag: 'mail' },
  ]);
  const s5 = arp(['sync']);
  check('смена навыка маршрута — миграция', mig().some((m) => m.id === 'почт' && m.field === 'scope'), s5.out.trim());

  check('check на согласованном — 0 проблем', arp(['check']).code === 0, arp(['check']).out.split('\n')[0]);
  const dup = reg(); dup.push({ ...dup[0], id: 'X-999' });
  fs.writeFileSync(path.join(dir, 'arp_registry.jsonl'), dup.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  check('check ловит дубль MAC', arp(['check']).code === 1 && /MAC повторяется/.test(arp(['check']).out), arp(['check']).out.split('\n')[1] || '');

  const s6 = arp(['retire', 'R-002', '--reason', 'тест']);
  check('retire и история', s6.code === 0 && /retired/.test(arp(['history', 'R-002']).out), s6.out.trim());

  fs.rmSync(dir, { recursive: true, force: true });
  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('ARP проекта: MAC — личность, хеш — отпечаток, область — с историей');
})();
