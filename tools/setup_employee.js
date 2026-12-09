// Подключение сотрудника одной командой: ключи, код, привязка, аренда, проверка.
//
//   node tools/setup_employee.js                    шаг 1: создать ключи и получить код
//   node tools/setup_employee.js <id> --url http://192.168.77.10:8099
//                                                   шаг 2: привязать ключи, указать сервис, взять аренду
//   node tools/setup_employee.js --check            проверить, что всё на месте
//
// Скрипт ничего не удаляет и не трогает системные файлы: только data/ внутри проекта.
// Приватные ключи остаются на машине сотрудника, наружу уходит короткий код с публичными.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DIR = path.join(DATA, 'identities');
const CONFIG = path.join(DATA, 'control.json');
const LEASE = path.join(DATA, 'lease.json');

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function line() {
  console.log('─'.repeat(64));
}

function nodeVersionOk() {
  // 18 — минимальная версия: раньше нет global fetch, на котором работает клиент сервиса
  const major = Number(process.versions.node.split('.')[0]);
  return { ok: major >= 18, version: process.versions.node };
}

function currentId() {
  // id ищем по ключам, которые уже привязаны
  try {
    const keys = fs.readdirSync(DIR).filter((f) => /^p[0-9a-f]+\.key$/.test(f));
    return keys.length ? keys[0].replace('.key', '') : '';
  } catch (e) {
    return '';
  }
}

function pendingKey() {
  return fs.existsSync(path.join(DIR, 'pending.key'));
}

function serviceUrl() {
  if (process.env.EGRESSGATE_CONTROL_URL) return process.env.EGRESSGATE_CONTROL_URL;
  try {
    return JSON.parse(fs.readFileSync(CONFIG, 'utf8')).url || '';
  } catch (e) {
    return '';
  }
}

async function step1() {
  line();
  console.log('ШАГ 1. Ключи сотрудника');
  line();

  const nv = nodeVersionOk();
  console.log('node: ' + nv.version + (nv.ok ? ' — подходит' : ' — нужен 18 или новее'));
  if (!nv.ok) return 3;

  const id = currentId();
  if (id) {
    console.log('ключи уже привязаны к id ' + id);
    console.log('если нужен новый сотрудник на этой машине — удалите data/identities и повторите');
    return 0;
  }

  // keygen запускаем ровно один раз: он создаёт новые ключи и печатает код к ним
  const kg = pendingKey() ? { code: 0, out: '' } : run([path.join('tools', 'identity.js'), 'keygen']);
  if (kg.code !== 0) {
    console.log('не удалось создать ключи: ' + kg.out.slice(0, 200));
    return 3;
  }

  let code = (kg.out.split('\n').filter((l) => l.trim().length > 100)[0] || '').trim();
  if (!code) {
    // ключи уже были — просим новый код без перезаписи ключей
    const kg2 = run([path.join('tools', 'identity.js'), 'code']);
    code = (kg2.out.split('\n').filter((l) => l.trim().length > 100)[0] || '').trim();
  }

  console.log('');
  console.log('Ключи созданы. Приватные остались здесь, никуда не уходят.');
  console.log('');
  console.log('ОТПРАВЬТЕ ВЛАДЕЛЬЦУ ЭТОТ КОД (он не секретный):');
  console.log('');
  console.log(code);
  console.log('');
  console.log('Владелец ответит id вида p0f50fd.');
  console.log('Дальше выполните:');
  console.log('  node tools/setup_employee.js <id> --url http://<адрес-владельца>:8099');
  return 0;
}

async function step2(id) {
  line();
  console.log('ШАГ 2. Привязка и аренда');
  line();

  const url = arg('--url', '') || serviceUrl();
  if (!url) {
    console.log('не указан адрес сервиса: --url http://192.168.77.10:8099');
    return 2;
  }

  // привязка ключей к id
  const hasKey = fs.existsSync(path.join(DIR, id + '.key'));
  if (!hasKey) {
    const adopt = run([path.join('tools', 'identity.js'), 'adopt', id]);
    console.log('привязка ключей: ' + (adopt.code === 0 ? 'ок' : adopt.out.slice(0, 120)));
    if (adopt.code !== 0) return 3;
  } else {
    console.log('ключи уже привязаны к ' + id);
  }

  // адрес сервиса
  const setUrl = run([path.join('tools', 'control.js'), 'url', url]);
  console.log(setUrl.out.split('\n').map((l) => '  ' + l).join('\n'));
  const online = /режим сейчас: online/.test(setUrl.out);
  if (!online) {
    console.log('');
    console.log('Сервис не отвечает. Проверьте:');
    console.log('  1. владелец запустил control_server.js');
    console.log('  2. брандмауэр пропускает TCP 8099');
    console.log('  3. адрес правильный: ' + url);
    console.log('Работать можно, выпуск наружу будет закрыт до восстановления связи.');
  }

  // удостоверение
  const show = run([path.join('tools', 'identity.js'), 'show', id]);
  console.log('');
  console.log(show.out.split('\n').map((l) => '  ' + l).join('\n'));

  // аренда
  if (online) {
    const lease = run([path.join('tools', 'control.js'), 'lease', id]);
    console.log('');
    console.log(lease.out.split('\n').map((l) => '  ' + l).join('\n'));
    if (lease.code !== 0) return 3;
  }

  console.log('');
  console.log('Готово. Подключение шлюза к агенту (MCP):');
  console.log(JSON.stringify({
    mcpServers: {
      egressgate: { command: 'node', args: [path.join(ROOT, 'tools', 'mcp.js')] },
    },
  }, null, 2));
  return online ? 0 : 3;
}

async function check() {
  line();
  console.log('ПРОВЕРКА');
  line();

  const id = currentId();
  console.log('id:        ' + (id || 'не привязан — выполните шаг 1 и 2'));
  console.log('сервис:    ' + (serviceUrl() || 'не задан'));

  if (id) {
    const show = run([path.join('tools', 'identity.js'), 'show', id]);
    console.log('удостоверение: ' + (show.code === 0 ? 'действует' : 'НЕ действует'));
    if (show.code !== 0) console.log(show.out.split('\n').join('\n  '));
  }

  const status = run([path.join('tools', 'control.js'), 'status']);
  console.log('режим:     ' + (status.out.match(/режим:\s+(\S+)/) || [])[1] || 'неизвестен');

  try {
    const l = JSON.parse(fs.readFileSync(LEASE, 'utf8'));
    const left = Math.round((new Date(l.expires) - Date.now()) / 36e5);
    console.log('аренда:    ' + (left > 0 ? 'ещё ' + left + ' ч · роль ' + l.role : 'истекла — продлите'));
  } catch (e) {
    console.log('аренда:    нет — выполните control.js lease <id>');
  }

  const mode = (status.out.match(/режим:\s+(\S+)/) || [])[1];
  if (!id) return 3;
  if (mode === 'local-only') return 3;
  return 0;
}

(async () => {
  console.log('');
  console.log('EgressGate · подключение сотрудника');
  fs.mkdirSync(DIR, { recursive: true });

  if (process.argv.includes('--check')) {
    process.exit(await check());
  }

  const id = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '';
  if (id) {
    process.exit(await step2(id));
  }
  process.exit(await step1());
})();
