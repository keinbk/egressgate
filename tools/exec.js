// Единственный путь для опасных команд: проверка ACL -> подписанное подтверждение
// владельца -> выполнение -> журнал.
//
//   node tools/exec.js "rm -rf /tmp/work/мусор"
//   node tools/exec.js --dry "git push"
//   node tools/exec.js --ps "Get-ChildItem 'C:\\work'"   PowerShell-режим (Windows)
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
//   Политика (tools/policy.js) и исходящие действия (tools/lib/outgoing.js)
//   проверяются здесь же, до выполнения; certificate в exec не блокирует запуск.
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const dangerLib = require('./lib/danger');
const approvalsLib = require('./lib/approvals');
const signing = require('./lib/signing');
const identities = require('./lib/identities');
const { splitCommand } = require('./lib/argv');
const policy = require('./policy');
const outgoing = require('./lib/outgoing');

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
  const a = identities.loadChecked(actor);
  if (!a.ok) return { ok: false, why: a.why };
  if (!identities.hasRight(a.rec, 'danger:approve')) return { ok: false, why: 'нет права danger:approve' };
  return { ok: true, rec: a.rec };
}

function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const PS = args.includes('--ps') || args.includes('--powershell');
  const cmd = args.filter((a) => a !== '--dry' && a !== '--ps' && a !== '--powershell').join(' ').trim();
  if (!cmd) {
    console.log('нужно: node tools/exec.js "команда" [--dry] [--ps]');
    return 2;
  }

  const v = dangerLib.verdict(cmd);
  if (v.verdict === 'never') {
    log('blocked', cmd, { reason: v.what });
    console.log('⛔ НИКОГДА: ' + v.what + ' — подтверждение не помогает');
    return 8;
  }

  // Политика — над списком опасных команд. Имена наших исполняемых файлов
  // исключаем из текста для словарных правил (vpn_watchdog.js не должен
  // требовать подтверждение из-за слова vpn); аргументы проверяются.
  let pol = { verdict: 'allow', matched: [] };
  const policyText = cmd
    .replace(/(?:[A-Za-z]:)?[^\s"']*[\\/][^\s"']+\.(?:js|mjs|cjs|py|cmd|ps1|bat|exe)/gi, ' ')
    .replace(/\b[\w.-]+\.(?:js|mjs|cjs|py|cmd|ps1|bat|exe)\b/gi, ' ');
  try { pol = policy.decide(policyText); } catch (e) {
    log('blocked', cmd, { reason: 'политика не читается: ' + String(e.message).slice(0, 80) });
    console.log('⛔ политика не читается — команду не выполняю');
    return 8;
  }
  if (pol.error || pol.verdict === 'refuse') {
    log('blocked', cmd, { reason: 'политика: ' + (pol.error || 'отказ') });
    console.log('⛔ ' + (pol.error || 'политика отказала'));
    return 8;
  }
  if (pol.verdict === 'deny' || pol.deny) {
    const rule = (pol.matched && pol.matched[0]) || {};
    log('blocked', cmd, { reason: 'политика запрещает: ' + (rule.id || 'deny') });
    console.log('⛔ ЗАПРЕЩЕНО политикой: ' + (rule.note || rule.id || 'deny'));
    return 8;
  }
  if (pol.verdict === 'certificate' || pol.requiresCertificate) {
    const rule = (pol.matched && pol.matched[0]) || {};
    log('policy-certificate', cmd, { rule: rule.id || '' });
  }

  const outVerdict = outgoing.assess(cmd);
  const needApproval = v.verdict === 'approval' || pol.verdict === 'approval' || pol.requiresApproval || outVerdict.outgoing;
  if (needApproval) {
    const reason = outVerdict.outgoing
      ? 'исходящее действие: ' + outVerdict.why
      : (v.verdict === 'approval' ? v.what : (((pol.matched || [])[0] || {}).note || 'требуется подтверждение политики'));
    const ap = approvalsLib.match(APPROVALS, cmd, resolveApprover);
    if (!ap.ok) {
      log('need-approval', cmd, { reason, why: ap.why || '' });
      if (ap.why) {
        console.log('⛔ подтверждение недействительно: ' + ap.why);
      } else {
        console.log('✋ НУЖНО ПОДТВЕРЖДЕНИЕ: ' + reason);
      }
      console.log('   подписывает владелец: node tools/firewall.js approve "<команда>" --as <id> --proof <base64> --ts <мс или ISO> --comment "что он сказал"');
      return 7;
    }
    console.log('разрешено владельцем ' + ((ap.by && ap.by.name) || '') + ' в ' + ((ap.rec && ap.rec.at_local) || '') + ': «' + ((ap.rec && ap.rec.comment) || '') + '»');
  }

  if (dry) {
    console.log('--dry: выполнил бы ' + (PS ? '(PowerShell) ' : '') + ': ' + cmd);
    return 0;
  }

  if (PS) {
    if (process.platform !== 'win32') {
      log('exec', cmd, { ok: false, shell: 'powershell', error: 'PowerShell-режим только Windows' });
      console.log('PowerShell-режим (--ps) доступен только на Windows');
      return 1;
    }
    const psPrefix = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ";
    const r = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psPrefix + cmd], {
      cwd: ROOT, encoding: 'utf8', timeout: 600000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    });
    if (r.error) {
      log('exec', cmd, { ok: false, shell: 'powershell', error: String(r.error.message).slice(0, 120) });
      process.stderr.write(String(r.error.message));
      return 1;
    }
    process.stdout.write(String(r.stdout || ''));
    process.stderr.write(String(r.stderr || ''));
    log('exec', cmd, { ok: r.status === 0, shell: 'powershell', code: r.status });
    return r.status == null ? 1 : r.status;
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
