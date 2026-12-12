// Один список опасных команд на весь проект.
//
// Зачем: раньше списки жили в firewall.js (acl) и exec.js — и разошлись
// (dmz.js drop, DROP TABLE, format были только в одном, TRUNCATE и
// Remove-Item -Recurse — только в другом). Обход одного списка не должен
// зависеть от того, какой инструмент вызвали.
//
// NEVER — не выполняется никогда, даже с подтверждением.
// DANGEROUS — выполняется только после подписанного ответа владельца.
const NEVER = [
  { re: /format\s+[a-z]:/i, what: 'форматирование диска' },
  { re: /rm\s+-rf\s+[/\\]\s*$/i, what: 'удаление корня' },
  { re: /rm\s+-rf\s+[A-Za-z]:[\\/]\s*$/i, what: 'удаление корня диска' },
  { re: /remove-item\s+-recurse\s+-force\s+[A-Za-z]:\\?\s*$/i, what: 'удаление корня диска' },
  { re: /drop\s+database/i, what: 'удаление базы целиком' },
];

const DANGEROUS = [
  // удаление в любом виде: shell, find -delete, unlink, shred, Python, Node
  { re: /\brm\b|remove-item|\bdel\s+\/f|\brmdir\b|\bunlink\b|\bshred\b|find\b[^|;]*-delete|shutil\.rmtree|fs\.rmSync/i, what: 'удаление файлов' },
  // перезапись истории: git -C . push, git push, reset --hard
  { re: /\bgit\b[^|;&]*\bpush\b|\bgit\b[^|;&]*reset\s+--hard/i, what: 'перезапись истории git' },
  { re: /\b(reboot|shutdown|systemctl\s+(stop|restart))\b/i, what: 'перезагрузка или остановка службы' },
  { re: /ros\.js.*\b(set|remove|reboot)\b|\/ip\s+route\s+add/i, what: 'правка конфигурации роутера' },
  { re: /dmz\.js\s+drop|drop\s+table|truncate/i, what: 'уничтожение данных' },
  // уничтожение через /dev/null и изменения на чужой стороне
  { re: /\bmv\b[^|;&]*\/dev\/null/i, what: 'уничтожение файла через /dev/null' },
  { re: /curl\b[^|;&]*-x\s*(delete|put)|invoke-webrequest[^|;&]*-method\s+(delete|put)/i, what: 'изменение на внешней стороне' },
];

function verdict(cmd) {
  const c = String(cmd || '');
  for (const d of NEVER) {
    if (d.re.test(c)) return { verdict: 'never', what: d.what };
  }
  for (const d of DANGEROUS) {
    if (d.re.test(c)) return { verdict: 'approval', what: d.what };
  }
  return { verdict: 'allow', what: '' };
}

module.exports = { NEVER, DANGEROUS, verdict };
