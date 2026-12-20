// Проверка remember: важное сохраняется сразу с адресом, тегами, маршрутом и ARP,
// а дубли и конфликты не перезаписываются.
//
//   node tests/remember.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-remember-'));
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
function json(r) {
  try { return JSON.parse(r.out); } catch (e) { return null; }
}
const KNOWLEDGE = path.join(TMP, 'knowledge.json');
const ADDRESSES = path.join(TMP, 'addresses.json');
const ARP = path.join(TMP, 'arp_registry.jsonl');

const first = run([
  path.join('tools', 'remember.js'), 'add',
  '--title', 'Правило про сметы',
  '--text', 'В смете на объект учитываем кабель отдельной строкой',
  '--source', 'разговор 20.12', '--by', 'owner', '--tags', 'estimates',
  '--valid-until', '2099-12-31', '--json',
]);
const d1 = json(first);
check('remember сохраняет важное', first.code === 0 && d1 && d1.ok && d1.trust === 'verified', (d1 && d1.id) || first.out.slice(0, 80));
check('выдан адрес 10.3.0.x', Boolean(d1 && /^10\.3\.0\.\d+\/16$/.test(d1.address)), d1 && d1.address);
check('теги и маршрут подобраны', Boolean(d1 && d1.tags.includes('estimates') && d1.routes.includes('estimate')), d1 && d1.tags.join(',') + ' → ' + (d1 && d1.routes.join(',')));

const k1 = JSON.parse(fs.readFileSync(KNOWLEDGE, 'utf8'));
check('запись знанием verified с провенансом', k1.length === 1 && k1[0].trust === 'verified' && k1[0].provenance && k1[0].provenance.intake === 'remember' && k1[0].owner === 'owner', k1.length + ' записей');
const addr1 = JSON.parse(fs.readFileSync(ADDRESSES, 'utf8'));
check('адрес записан в addresses.json', Boolean(addr1[d1.id] && addr1[d1.id].address === d1.address), d1.address);
const arpRows = fs.readFileSync(ARP, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const arpRec = arpRows.find((r) => r.type === 'knowledge' && r.id === d1.id);
check('ARP выдал MAC и адрес', Boolean(arpRec && arpRec.mac && arpRec.address === d1.address), arpRec && arpRec.mac);

const ctx = run([path.join('tools', 'context.js'), 'assemble', 'сделай смету по акту']);
check('знание попало в контекст своей темы', ctx.code === 0 && ctx.out.includes('Правило про сметы') && ctx.out.includes('учитываем кабель'), 'контекст собран');

const dup = run([
  path.join('tools', 'remember.js'), 'add',
  '--title', 'Правило про сметы', '--text', 'В смете на объект учитываем кабель отдельной строкой',
  '--source', 'разговор 20.12', '--by', 'owner', '--tags', 'estimates', '--json',
]);
const dd = json(dup);
check('дубль не создаёт новую запись', dup.code === 0 && dd && dd.duplicate === true && dd.id === d1.id, (dd && dd.id) || dup.out.slice(0, 80));
check('дубль не тратит второй адрес', JSON.parse(fs.readFileSync(KNOWLEDGE, 'utf8')).length === 1 && Object.keys(JSON.parse(fs.readFileSync(ADDRESSES, 'utf8'))).length === 1, 'адресов 1');

const conflict = run([
  path.join('tools', 'remember.js'), 'add',
  '--title', 'Правило про сметы', '--text', 'Совсем другое содержание правила',
  '--source', 'разговор 20.12', '--by', 'owner', '--json',
]);
const dc = json(conflict);
check('конфликт заголовка не перезаписывает', conflict.code === 3 && dc && dc.ok === false && /конфликт/.test(dc.error || ''), conflict.code + ' · ' + ((dc && dc.error) || conflict.out.slice(0, 60)));
check('конфликт не добавил запись', JSON.parse(fs.readFileSync(KNOWLEDGE, 'utf8')).length === 1, 'записей 1');

const auto = run([
  path.join('tools', 'remember.js'), 'add',
  '--title', 'Сеть и VPN: доступ через Aeza',
  '--text', 'Узел доступен, туннель активен',
  '--source', 'проверка 20.12', '--by', 'agent', '--json',
]);
const da = json(auto);
check('маршрут подбирается классификатором', auto.code === 0 && da && da.tags.includes('network') && da.routes.includes('network'), da && da.tags.join(',') + ' → ' + (da && da.routes.join(',')));
check('второй адрес выдан отдельно', Boolean(da && da.address && da.address !== d1.address), da && da.address);

const noSource = run([path.join('tools', 'remember.js'), 'add', '--title', 'Без источника', '--json']);
check('без источника не сохраняет', noSource.code === 2, 'код ' + noSource.code);

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('remember: адрес, теги, маршрут, ARP и защита от дублей работают');
