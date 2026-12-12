// Замок на файл состояния: один писатель за раз.
//
// Зачем: каждый вызов читал conntrack.json целиком, менял и писал обратно.
// При 20 параллельных open записались 5 потоков — остальные потерялись.
// Для аренды задач такой замок уже был (tasks.lock.d); здесь он общий.
//
// Замок — каталог (mkdir атомарен). Умерший владелец перестаёт продлевать
// отметку, и замок забирается после staleMs.
const fs = require('fs');
const path = require('path');

function acquire(dir, name, opts) {
  const o = opts || {};
  const waitMs = o.waitMs == null ? 10000 : o.waitMs;
  const staleMs = o.staleMs == null ? 15000 : o.staleMs;
  const lockDir = path.join(dir, (name || 'state') + '.lock.d');
  fs.mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + waitMs;
  const owner = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, 'owner.json'), owner, 'utf8');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = null;
      try { age = Date.now() - fs.statSync(lockDir).mtimeMs; } catch (e2) { continue; }
      if (age != null && age > staleMs) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e3) { /* чужой замок не трогаем */ }
        continue;
      }
      if (Date.now() > deadline) return { ok: false, why: 'замок занят другим процессом', lockDir };
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); } catch (e4) { /* без ожидания */ }
    }
  }
  let released = false;
  return {
    ok: true,
    lockDir,
    release() {
      if (released) return;
      released = true;
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e) { /* уже снят */ }
    },
  };
}

module.exports = { acquire };
