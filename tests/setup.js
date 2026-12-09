// Проверка скрипта подключения сотрудника.
//
//   node tests/setup.js
//
// Скрипт должен: создать ключи и код, не перевыпускать ключи повторно,
// принять id и привязать ключи, показать понятное состояние.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const ROLES = path.join(DATA, 'roles.json');
const CONFIG = path.join(DATA, 'control.json');
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

// чистое состояние
fs.mkdirSync(DIR, { recursive: true });
for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
for (const f of ['roles.json', 'control.json', 'lease.json', 'mode.json', 'rules.bundle.json']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}
run([path.join('tools', 'keys.js'), 'init']);
run([path.join('tools', 'roles.js'), 'add', 'engineer', '--rights', 'acts:read,files,message']);

// 1. первый запуск: ключи и код
const step1 = run([path.join('tools', 'setup_employee.js')]);
const code = (step1.out.split('\n').filter((l) => l.trim().length > 100)[0] || '').trim();
check('шаг 1 печатает код', code.length > 100, code.length + ' символов');
check('ключи остались на машине', fs.existsSync(path.join(DIR, 'pending.key')));

// 2. повторный запуск не перевыпускает ключи молча
const before = fs.readFileSync(path.join(DIR, 'pending.key'), 'utf8');
const step1b = run([path.join('tools', 'setup_employee.js')]);
const after = fs.readFileSync(path.join(DIR, 'pending.key'), 'utf8');
check('повторный шаг 1 не меняет ключи', before === after, step1b.out.includes('код') ? 'код показан' : '');

// 3. владелец регистрирует код
const reg = run([path.join('tools', 'identity.js'), 'register', code, '--name', 'Анна', '--role', 'engineer', '--days', '3']);
const id = (reg.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
check('владелец регистрирует по коду', Boolean(id) && /приватный остался у сотрудника/.test(reg.out), 'id ' + id);

// 4. шаг 2 без адреса сервиса: понятная ошибка, ключи привязаны
const step2noUrl = run([path.join('tools', 'setup_employee.js'), id]);
check('шаг 2 требует адрес сервиса', step2noUrl.code === 2 && /не указан адрес сервиса/.test(step2noUrl.out), 'код ' + step2noUrl.code);

const step2 = run([path.join('tools', 'setup_employee.js'), id, '--url', 'http://127.0.0.1:9']);
check('шаг 2 привязывает ключи к id', fs.existsSync(path.join(DIR, id + '.key')), 'ключ на месте');
check('шаг 2 объясняет недоступность сервиса', /Сервис не отвечает/.test(step2.out), 'локальный режим');

// 5. проверка состояния
const chk = run([path.join('tools', 'setup_employee.js'), '--check']);
check('проверка показывает id и режим', /id:\s+p[0-9a-f]+/.test(chk.out) && /режим:/.test(chk.out), (chk.out.split('\n').filter((l) => /id:/.test(l))[0] || '').trim());

// уборка
for (const f of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
for (const f of ['roles.json', 'control.json', 'lease.json', 'mode.json', 'rules.bundle.json']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('скрипт подключения работает: ключи, код, привязка, понятные ошибки');
