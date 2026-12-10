// Единственный путь для опасных команд: проверка ACL -> подтверждение владельца -> выполнение -> журнал.
//
//   node tools/exec.js "rm -rf /tmp/work/мусор"
//   node tools/exec.js --dry "git push"
//
// Коды выхода:
//   0  выполнено
//   7  нужно подтверждение владельца (команда НЕ выполнена)
//   8  команда в чёрном списке (не выполняется никогда)
//   1  команда упала
//
// Чёрный список — то, что не делаем даже с разрешения: форматирование диска,
// удаление системных каталогов, DROP DATABASE на живой базе.

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const LOG = path.join(DATA, 'firewall_log.jsonl');
const APPROVALS = path.join(DATA, 'approvals.json');
const TTL_MIN = 15;

const NEVER = [
  { re: /format\s+[a-z]:/i, what: 'форматирование диска' },
  { re: /rm\s+-rf\s+[/\\]\s*$/i, what: 'удаление корня' },
  { re: /rm\s+-rf\s+[A-Za-z]:[\\/]\s*$/i, what: 'удаление корня диска' },
  { re: /DROP\s+DATABASE/i, what: 'удаление базы целиком' },
  { re: /Remove-Item\s+-Recurse\s+-Force\s+[A-Za-z]:\\?\s*$/i, what: 'удаление корня диска' },
];

const DANGEROUS = [
  { re: /\brm\b|Remove-Item|del\s+\/f|rmdir/i, what: 'удаление файлов' },
  { re: /git\s+push|git\s+reset\s+--hard/i, what: 'перезапись истории git' },
  { re: /\b(reboot|shutdown|systemctl\s+(stop|restart))\b/i, what: 'перезагрузка или остановка службы' },
  { re: /ros\.js.*\b(set|remove|reboot)\b|\/ip\s+route\s+add/i, what: 'правка конфигурации роутера' },
  { re: /DROP\s+TABLE|TRUNCATE/i, what: 'уничтожение данных' },
];

function log(kind, cmd, extra) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      kind, cmd: String(cmd).slice(0, 160), ...(extra || {}),
    }) + '\n', 'utf8');
  } catch (e) {}
}

function approvals() {
  try {
    return JSON.parse(fs.readFileSync(APPROVALS, 'utf8'));
  } catch (e) {
    return [];
  }
}

// Согласие владельца — точное совпадение команды; маска допустима только
// звёздочкой в конце и осознанно. Подстроки нельзя: «rm -rf данные» не должно
// разрешать «rm».
function matches(approvedCmd, cmd) {
  const a = String(approvedCmd || '').trim();
  if (!a) return false;
  if (a.endsWith('*')) return cmd.startsWith(a.slice(0, -1));
  return a === cmd;
}

function approvedIn(list, cmd) {
  const now = Date.now();
  return list.find((a) => !a.used && now - (a.ts || 0) < TTL_MIN * 60000 && matches(a.cmd, cmd));
}

function approved(cmd) {
  return approvedIn(approvals(), cmd);
}

function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const cmd = args.filter((a) => a !== '--dry').join(' ').trim();
  if (!cmd) {
    console.log('нужно: node tools/exec.js "команда" [--dry]');
    return 2;
  }

  for (const n of NEVER) {
    if (n.re.test(cmd)) {
      log('blocked', cmd, { reason: n.what });
      console.log('⛔ НИКОГДА: ' + n.what);
      return 8;
    }
  }

  const danger = DANGEROUS.find((d) => d.re.test(cmd));
  if (danger) {
    const list = approvals();
    const ap = approvedIn(list, cmd);
    if (!ap) {
      log('need-approval', cmd, { reason: danger.what });
      console.log('✋ НУЖНО ПОДТВЕРЖДЕНИЕ: ' + danger.what);
      console.log('   спроси владельца, потом: node tools/firewall.js approve "<команда>" --comment "что он сказал"');
      return 7;
    }
    console.log('разрешено владельцем в ' + (ap.at_local || '') + ': «' + (ap.comment || '') + '»');
    // согласие одноразовое: помечаем в том же массиве, который пишем на диск,
    // и без записи команду не выполняем — иначе согласие можно переиспользовать
    ap.used = true;
    ap.used_at = new Date().toISOString();
    try {
      fs.writeFileSync(APPROVALS, JSON.stringify(list, null, 1), 'utf8');
    } catch (e) {
      log('approval-unused', cmd, { error: String(e.message).slice(0, 120) });
      console.log('⛔ согласие не удалось погасить (' + String(e.message).slice(0, 80) + ') — команду не выполняю');
      return 7;
    }
  }

  if (dry) {
    console.log('--dry: выполнил бы: ' + cmd);
    return 0;
  }

  try {
    const out = execSync(cmd, { cwd: ROOT, encoding: 'utf8', timeout: 600000, maxBuffer: 8 * 1024 * 1024 });
    log('exec', cmd, { ok: true });
    process.stdout.write(out || '');
    return 0;
  } catch (e) {
    log('exec', cmd, { ok: false, error: String(e.message).slice(0, 120) });
    process.stdout.write(String(e.stdout || ''));
    process.stderr.write(String(e.stderr || e.message));
    return 1;
  }
}

process.exit(main());
