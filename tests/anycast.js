// Anycast: выбор модели по состоянию устройства и классу задачи.
//
//   node tests/anycast.js
//
// Главное, что здесь проверяется: ssh к устройству больше не идёт с
// StrictHostKeyChecking=no. Чужой ключ — отказ с объяснением, а не «согласимся».

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];

function check(name, ok, detail) {
  results.push(ok);
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}

const anycast = require(path.join(ROOT, 'tools', 'anycast.js'));

// 1. класс задачи: сложная — большая модель, простая — малая
{
  const cold = { online: true, temp: 45, busy: '', error: '' };
  check('сложная задача — большая модель', anycast.decide('разбери акт 216-Н', cold).model === 'qwen3:30b', anycast.decide('разбери акт 216-Н', cold).model);
  check('простая задача — малая модель', anycast.decide('перескажи две строки', cold).model === 'llama3.1:8b', anycast.decide('перескажи две строки', cold).model);
}

// 2. температура: горячо — пауза, тепло — только малая
{
  const hot = anycast.decide('разбери акт', { online: true, temp: 90, busy: '', error: '' });
  check('горячо — малая модель и пауза', hot.model === 'llama3.1:8b' && hot.wait > 0, hot.reason);
  const warm = anycast.decide('разбери акт', { online: true, temp: 78, busy: '', error: '' });
  check('тепло — малая модель без паузы', warm.model === 'llama3.1:8b' && warm.wait === 0, warm.reason);
}

// 3. устройство недоступно: три разные причины, три разных ответа
{
  const unreachable = anycast.decide('разбери акт', { online: false, temp: null, busy: '', error: 'unreachable' });
  check('молчит — только в очередь', unreachable.model === '' && unreachable.wait > 0 && /queue/.test(unreachable.reason), unreachable.reason);

  const untrusted = anycast.decide('разбери акт', { online: false, temp: null, busy: '', error: 'untrusted' });
  check('чужой ключ — отказ и подсказка про trust', untrusted.model === '' && /anycast\.js trust/.test(untrusted.reason), untrusted.reason);

  const auth = anycast.decide('разбери акт', { online: false, temp: null, busy: '', error: 'auth' });
  check('ключ не принят — подсказка про sshKey', auth.model === '' && /sshKey/.test(auth.reason), auth.reason);
}

// 4. ошибки ssh различаются
{
  check('неизвестный ключ хоста — untrusted', anycast.classify('Host key verification failed.') === 'untrusted', 'untrusted');
  check('сменившийся ключ — untrusted', anycast.classify('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@') === 'untrusted', 'untrusted');
  check('отказ по ключу — auth', anycast.classify('root@host: Permission denied (publickey).') === 'auth', 'auth');
  check('таймаут — unreachable', anycast.classify('ssh: connect to host x port 22: Connection timed out') === 'unreachable', 'unreachable');
}

// 5. файл известных ключей: свой путь, по умолчанию data/known_hosts
{
  check('известные ключи — свой файл', /known_hosts$/.test(anycast.knownHosts()), anycast.knownHosts());
}

// 6. в исходнике больше нет «соглашаться со всем» (комментарии не считаем)
{
  const src = fs.readFileSync(path.join(ROOT, 'tools', 'anycast.js'), 'utf8');
  const code = src.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  check('нет StrictHostKeyChecking=no', !/StrictHostKeyChecking=no/.test(code), 'в коде нет');
  check('нет пустого known_hosts', !/UserKnownHostsFile=\/dev\/null/.test(code), 'в коде нет');
  check('стоит StrictHostKeyChecking=yes', /StrictHostKeyChecking=yes/.test(code), 'в коде есть');
  check('ssh не интерактивен (BatchMode)', /BatchMode=yes/.test(code), 'в коде есть');
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('anycast: модель выбирается по железу, ssh — только по известному ключу');
