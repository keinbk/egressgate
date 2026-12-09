// Запуск агента с автоматической отметкой рабочего времени.
//
//   node tools/start_agent.js -- dsh
//   node tools/start_agent.js -- node my-agent.js --flag
//
// Что делает: ставит отметку «start», запускает агента, по завершении ставит «stop».
// Если сервис не настроен или недоступен — просто запускает агента (локальный режим),
// отметки не мешают работе.
//
// Зачем: учёт времени не должен зависеть от того, вспомнил ли сотрудник нажать команду.
// Запустил агента через этот скрипт — время пошло; закрыл — остановилось.

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function presence(event) {
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'control.js'), 'presence', event], {
      cwd: ROOT, encoding: 'utf8', timeout: 15000,
    });
    return { ok: r.status === 0, out: String(r.stdout || '').trim() };
  } catch (e) {
    return { ok: false, out: '' };
  }
}

function splitArgs(argv) {
  const i = argv.indexOf('--');
  const rest = i >= 0 ? argv.slice(i + 1) : argv.slice(2);
  return rest;
}

function main() {
  const cmd = splitArgs(process.argv);
  if (!cmd.length) {
    console.log('нужно: node tools/start_agent.js -- <команда агента>');
    console.log('например: node tools/start_agent.js -- dsh');
    return 2;
  }

  const started = presence('start');
  if (started.ok) console.log('рабочее время: отметка start');
  else console.log('рабочее время: сервис недоступен, работаем в локальном режиме');

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (started.ok) presence('stop');
  };
  process.on('exit', stop);
  process.on('SIGINT', () => { stop(); process.exit(130); });
  process.on('SIGTERM', () => { stop(); process.exit(143); });

  // Запуск без shell, чтобы не ломать кавычки в аргументах. Если команда — .cmd/.bat
  // (например dsh), зовём через cmd.exe. Если не нашлась — пробуем через cmd.
  const isScript = /\.(cmd|bat)$/i.test(cmd[0]);
  const opts = { cwd: ROOT, stdio: 'inherit' };
  let child;
  if (isScript) {
    const comspec = process.env.COMSPEC || 'cmd.exe';
    child = spawn(comspec, ['/c', ...cmd], opts);
  } else {
    child = spawn(cmd[0], cmd.slice(1), opts);
  }
  child.on('error', (e) => {
    if (e && e.code === 'ENOENT' && !isScript && process.platform === 'win32') {
      const comspec = process.env.COMSPEC || 'cmd.exe';
      const retry = spawn(comspec, ['/c', ...cmd], opts);
      retry.on('close', (code) => { stop(); if (started.ok) console.log('рабочее время: отметка stop'); process.exit(code == null ? 0 : code); });
      retry.on('error', (e2) => { stop(); console.log('не удалось запустить агента: ' + e2.message); process.exit(1); });
      return;
    }
    stop();
    console.log('не удалось запустить агента: ' + e.message);
    process.exit(1);
  });
  child.on('close', (code) => {
    stop();
    if (started.ok) console.log('рабочее время: отметка stop');
    process.exit(code == null ? 0 : code);
  });
  child.on('error', (e) => {
    stop();
    console.log('не удалось запустить агента: ' + e.message);
    process.exit(1);
  });
  return null;
}

const code = main();
if (typeof code === 'number') process.exit(code);
