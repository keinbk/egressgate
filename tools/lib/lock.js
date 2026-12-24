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
//   • мёртвый процесс (pid не отвечает) освобождает замок сразу;
//   • снимает замок только его владелец — по токену. Раньше release удалял каталог
//     по факту своего завершения: если в этот момент другой процесс только что создал
//     замок и ещё не записал owner.json, его замок стирался, и в состояние писали двое;
//   • окно между mkdir и записью владельца не считается брошенным (моложе двух секунд);
//   • для долгих операций есть touch() — продлить отметку.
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

// Жив ли владелец замка. Чужой pid в другом контейнере не отличить — тогда считаем живым:
// ошибиться в сторону «не трогать» безопаснее, чем в сторону «забрать».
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

function ageOf(lockDir) {
  try { return Date.now() - fs.statSync(path.join(lockDir, 'owner.json')).mtimeMs; } catch (e) {
    // owner.json ещё не записан — смотрим возраст каталога
    try { return Date.now() - fs.statSync(lockDir).mtimeMs; } catch (e2) { return null; }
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
  const ownerFile = path.join(lockDir, 'owner.json');

  let mine = false;
  for (;;) {
    let created = false;
    try {
      fs.mkdirSync(lockDir);
      created = true;
    } catch (e) {
      // На Windows rmSync чужого lock.d иногда даёт EPERM/EBUSY на мгновение —
      // это не отказ, а гонка; повторяем цикл. Остальные ошибки (права, диск) — вверх.
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'ENOENT'].includes(e.code)) throw e;
    }
    if (created) {
      try {
        // Владелец фиксируется атомарно: O_CREAT|O_EXCL (wx). Раньше писали через
        // rename, и процесс, создавший каталог до паузы, после того как его каталог
        // успели снять и пересоздать, перезаписывал чужой owner.json — получалось
        // два владельца (аудит 0.79.0, дыра 2). С wx запись получает ровно один;
        // если файл уже есть, значит каталог чужой — не трогаем и продолжаем цикл.
        fs.writeFileSync(ownerFile, owner, { encoding: 'utf8', flag: 'wx' });
        mine = true;
        break;
      } catch (e2) {
        if (e2.code !== 'ENOENT' && e2.code !== 'EEXIST') throw e2;
        // EEXIST: каталог пересоздан другим процессом, owner.json уже его —
        // не претендуем на владение, идём на следующую попытку.
        // ENOENT: каталог успели снять между mkdir и записью — пробуем снова.
      }
    } else {
      // Файл владельца есть, но не разобрался (читали в момент записи) — НЕ бросок:
      // ждём. Иначе под нагрузкой можно «увидеть» пустой файл и забрать живой замок.
      const ownerFilePresent = fs.existsSync(path.join(lockDir, 'owner.json'));
      const prev = readOwner(lockDir);
      const prevAlive = prev ? alive(prev) : false;
      const age = ageOf(lockDir);
      // Ждём достаточно долго: под нагрузкой (Node 18, 20 процессов) между
      // mkdir и записью owner.json возможна пауза в несколько секунд. Раньше
      // через 2 с пустой замок объявляли брошенным и забирали у живого процесса.
      const graceMs = Math.min(staleMs, 10000);
      // Бросок: владельца нет в живых — забираем сразу (его никто не отпустит).
      // Файла владельца ещё нет — либо только что созданный замок (ждём), либо мусор
      // после аварии (забираем по возрасту). Пустой замок моложе двух секунд не трогаем.
      // Если каталог уже исчез (age == null), НЕЛЬЗЯ звать rmSync: между проверкой и
      // удалением другой процесс мог успеть создать новый замок, и мы снесём его.
      // Именно так Node 18 под нагрузкой терял один из 20 потоков (дубль f11).
      const abandoned = ownerFilePresent ? (prev ? !prevAlive : false) : (age != null && age > graceMs);
      if (abandoned) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e3) { /* не трогаем чужой замок */ }
        continue;
      }
    }
    if (Date.now() > deadline) {
      const prev = readOwner(lockDir);
      return { ok: false, why: 'замок занят процессом ' + ((prev && prev.pid) || '?'), lockDir, owner: prev };
    }
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } catch (e4) { /* без ожидания */ }
  }

  let released = false;
  return {
    ok: true,
    lockDir,
    token,
    // heartbeat: продлить отметку, если операция длинная; чужой owner.json не трогаем
    touch() {
      try {
        const cur = readOwner(lockDir);
        if (!cur || cur.token !== token) return;
        const tmp = path.join(lockDir, 'owner.tmp.' + token + '.' + process.pid);
        fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), 'utf8');
        fs.renameSync(tmp, ownerFile);
      } catch (e) { /* замок уже не наш */ }
    },
    release() {
      if (released) return;
      released = true;
      // Снимаем ТОЛЬКО свой замок: если owner.json нет или в нём чужой токен — не трогаем.
      // Иначе можно стереть замок процесса, который взял его сразу после нас.
      const now = readOwner(lockDir);
      if (!now || now.token !== token) return;
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (e) { /* уже снят */ }
    },
  };
}

module.exports = { acquire, alive };
