// Замок на файл состояния: один писатель за раз.
//
// Зачем: каждый вызов читал conntrack.json целиком, менял и писал обратно.
// При 20 параллельных open записались 5 потоков — остальные потерялись.
//
// Замок — каталог (mkdir атомарен), внутри owner.json: pid, случайный токен и время.
//
// Что изменилось после аудита 13.12.2026 (#141). Раньше «мёртвость» владельца
// определялась по mtime каталога: длинная проверка (certify с внешними скриптами)
// молча теряла замок через 20 секунд, и второй процесс забирал его как брошенный —
// то есть два писателя одновременно. Теперь:
//   • пока процесс владельца жив, замок не отбирается по возрасту вообще;
//   • мёртвый процесс (pid не отвечает) освобождает замок сразу и без ожидания;
//   • снимает замок только его владелец — по токену, а не «первый, кто удалил»;
//   • у владельца есть отметка времени, её можно продлевать (heartbeat) для
//     долгих операций; при живой отметке возраст не важен.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function readOwner(lockDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}

// Жив ли владелец замка. Чужой pid на другой машине/в другом контейнере не отличить —
// тогда считаем живым: ошибиться в сторону «не трогать» безопаснее, чем в сторону «забрать».
function alive(owner) {
  const pid = Number(owner && owner.pid);
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // процесс есть, но не наш — живой
  }
}

function acquire(dir, name, opts) {
  const o = opts || {};
  const waitMs = o.waitMs == null ? 10000 : o.waitMs;
  const staleMs = o.staleMs == null ? 15000 : o.staleMs;
  const lockDir = path.join(dir, (name || 'state') + '.lock.d');
  fs.mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + waitMs;
  const token = crypto.randomBytes(8).toString('hex');
  const owner = JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() });

  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, 'owner.json'), owner, 'utf8');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const prev = readOwner(lockDir);
    const prevAlive = prev ? alive(prev) : false;
    // Бросок: владелец мёртв — забираем сразу (его никто не отпустит).
    // Файла владельца ещё нет — это либо только что созданный замок (ждём), либо мусор
    // после аварии (забираем по возрасту). Пустой замок моложе двух секунд не трогаем.
    const age = (() => {
      try { return Date.now() - fs.statSync(path.join(lockDir, 'owner.json')).mtimeMs; } catch (e2) {
        // owner.json ещё не записан (окно между mkdir и записью) — смотрим возраст каталога
        try { return Date.now() - fs.statSync(lockDir).mtimeMs; } catch (e3) { return null; }
      }
    })();
    const graceMs = Math.min(staleMs, 2000);
    const abandoned = prev
      ? !prevAlive
      : (age == null || age > graceMs);
    if (abandoned) {
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e3) { /* не трогаем чужой замок */ }
      continue;
    }
    if (Date.now() > deadline) {
      return { ok: false, why: 'замок занят процессом ' + ((prev && prev.pid) || '?'), lockDir, owner: prev };
    }
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } catch (e4) { /* без ожидания */ }
  }

  let released = false;
  return {
    ok: true,
    lockDir,
    token,
    // heartbeat: продлить отметку, если операция длинная
    touch() {
      try { fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), 'utf8'); } catch (e) { /* замок уже не наш */ }
    },
    release() {
      if (released) return;
      released = true;
      const now = readOwner(lockDir);
      // снимаем только свой замок: если он уже перешёл к другому процессу — не трогаем
      if (now && now.token && now.token !== token) return;
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e) { /* уже снят */ }
    },
  };
}

module.exports = { acquire, alive };
