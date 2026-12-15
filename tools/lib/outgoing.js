// Отдельный слой исходящих действий: то, что уходит наружу (Telegram, почта,
// файлы на внешний адрес), не должно выполняться как «безопасная shell-команда».
// Используется в tools/exec.js: при совпадении требуется подписанное подтверждение
// владельца (тот же одноразовый механизм approvals).
const RULES = [
  { re: /\b(?:tg_send|notify|evening_report|cost_guard|staleness_check|relay_watch)\.js\b/i, what: 'отправка сообщения в Telegram/почту' },
  { re: /\b(?:send-mailmessage|mail_send|send_mail|sendmail|smtp|upload_file|upload_file_to)\b/i, what: 'отправка письма/файла наружу' },
  { re: /\b(?:scp|sftp|rsync)\b/i, what: 'передача файлов наружу' },
  { re: /curl(?:\.exe)?\b[^\n]*(?:\s-F\b|\s-T\b|--upload-file|--data-binary|\s-d\s+@)/i, what: 'отправка данных через curl' },
  { re: /invoke-webrequest\b[^\n]*-method\s+post/i, what: 'отправка данных через HTTP POST' },
];

function assess(cmd) {
  const s = String(cmd || '');
  for (const r of RULES) {
    if (r.re.test(s)) return { outgoing: true, why: r.what };
  }
  return { outgoing: false, why: '' };
}

module.exports = { assess, RULES };
