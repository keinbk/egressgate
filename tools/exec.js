// Единственный путь для опасных команд: проверка ACL -> подписанное подтверждение
// владельца -> выполнение -> журнал.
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
// Что изменилось после аудита:
//   список опасных команд один на проект (tools/lib/danger.js) — раньше здесь и
//   в firewall.js они разошлись, и обход зависел от инструмента;
//   подтверждение проверяется подписью владельца (tools/lib/approvals.js) —
//   запись без ключа владельца не сработает;
//   команда запускается без шелла (splitCommand + execFileSync): пайпы и
//   перенаправления не поддерживаются сознательно — нужен скрипт, а не строка.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const dangerLib = require('./lib/danger');
const approvalsLib = require('./lib/approvals');
const signing = require('./lib/signing');
const { splitCommand } = require('./lib/argv');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const LOG = path.join(DATA, 'firewall_log.jsonl');
const APPROVALS = path.join(DATA, 'approvals.json');
const IDENTITIES = path.join(DATA, 'identities');

function log(kind, cmd, extra) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      kind, cmd: String(cmd).slice(0, 160), ...(extra || {}),
    }) + '\n', 'utf8');
  } catch (e) { /* журнал не пишется — не повод выполнять команду молча */ }
}

function resolveApprover(actor) {
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(path.join(IDENTITIES, actor + '.json'), 'utf8')); } catch (e) {}
  if (!rec) return { ok: false, why: 'нет удостоверения ' + actor };
  const copy = { ...rec };
  const sig = copy.signature;
  delete copy.signature;
  if (!signing.verify(copy, sig)) return { ok: false, why: 'подпись системы не сходится' };
  if (rec.revoked) return { ok: false, why: 'удостоверение отозвано' };
  if (new Date(rec.expires) < new Date()) return { ok: false, why: 'срок истёк' };
  if (!(rec.rights || []).includes('danger:approve')) return { ok: false, why: 'нет права danger:approve' };
  return { ok: true, rec };
}

function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const cmd = args.filter((a) => a !== '--dry').join(' ').trim();
  if (!cmd) {
    console.log('нужно: node tools/exec.js "команда" [--dry]');
    return 2;
  }

  const v = dangerLib.verdict(cmd);
  if (v.verdict === 'never') {
    log('blocked', cmd, { reason: v.what });
    console.log('⛔ НИКОГДА: ' + v.what + ' — подтверждение не помогает');
    return 8;
  }
  if (v.verdict === 'approval') {
    const ap = approvalsLib.match(APPROVALS, cmd, resolveApprover);
    if (!ap.ok) {
      log('need-approval', cmd, { reason: v.what, why: ap.why || '' });
      if (ap.why) {
        console.log('⛔ подтверждение недействительно: ' + ap.why);
      } else {
        console.log('✋ НУЖНО ПОДТВЕРЖДЕНИЕ: ' + v.what);
      }
      console.log('   подписывает владелец: node tools/firewall.js approve "<команда>" --as <id> --proof <base64> --comment "что он сказал"');
      return 7;
    }
    console.log('разрешено владельцем ' + ((ap.by && ap.by.name) || '') + ' в ' + ((ap.rec && ap.rec.at_local) || '') + ': «' + ((ap.rec && ap.rec.comment) || '') + '»');
  }

  if (dry) {
    console.log('--dry: выполнил бы: ' + cmd);
    return 0;
  }

  const argv = splitCommand(cmd);
  if (!argv.length) {
    console.log('пустая команда после разбора');
    return 2;
  }
  try {
    const out = execFileSync(argv[0], argv.slice(1), { cwd: ROOT, encoding: 'utf8', timeout: 600000, maxBuffer: 8 * 1024 * 1024 });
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
