// Проверка, что в проект не попали наши внутренние данные.
//
//   node tools/leak_check.js            проверить и упасть, если что-то нашлось
//   node tools/leak_check.js --list     только перечислить, без кода ошибки
//
// Что ищем: адреса домашней сети, пути машины, имена заказчиков, рабочие адреса почты,
// телефоны, ключи и токены. Проект публичный, поэтому это блокирующая проверка в CI.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// чем не должны светиться: регулярки проверяются по тексту файла
const FORBIDDEN = [
  { name: 'адрес домашней сети', re: /192\.168\.77\.\d+/ },
  { name: 'путь машины', re: /C:[\\/]+agent/i },
  { name: 'путь пользователя', re: /Users[\\/]keinb|\/home\/keinb/i },
  // личные данные и заказчики в коде публичного проекта не хранятся: список
  // подгружается из data/leak_patterns.json (gitignore), а без него проверка
  // работает только по техническим шаблонам
  { name: 'телефон', re: /\+7[\s-]?\(?\d{3}\)?[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}/ },
  { name: 'приватный ключ', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'токен GitHub', re: /ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/ },
  { name: 'ключ API', re: /sk-[A-Za-z0-9]{20,}/ },
];

// локальные шаблоны (личные данные, заказчики) — только в data/, не в git
const LOCAL = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'leak_patterns.json'), 'utf8')); } catch (e) { return []; }
})();
for (const p of LOCAL) { try { FORBIDDEN.push({ name: p.name, re: new RegExp(p.re, 'i') }); } catch (e) {} }

// что не считаем утечкой: сам чек-лист и его тест содержат образцы регулярок
const SKIP = new Set(['tools/leak_check.js', 'tests/privacy.js']);

function files() {
  let list = [];
  try {
    list = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch (e) {
    // не git — обходим дерево
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['.git', 'node_modules', 'data', 'certs'].includes(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else list.push(path.relative(ROOT, p));
      }
    };
    walk(ROOT);
  }
  return list
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => !SKIP.has(f) && !f.startsWith('data/') && !f.startsWith('certs/'));
}

function main() {
  const onlyList = process.argv.includes('--list');
  const hits = [];
  for (const rel of files()) {
    const abs = path.join(ROOT, rel);
    let text;
    try {
      const st = fs.statSync(abs);
      if (st.size > 2 * 1024 * 1024) continue;
      text = fs.readFileSync(abs, 'utf8');
    } catch (e) {
      continue;
    }
    const lines = text.split('\n');
    for (const rule of FORBIDDEN) {
      for (let i = 0; i < lines.length; i++) {
        if (rule.re.test(lines[i])) {
          hits.push({ file: rel, line: i + 1, rule: rule.name, text: lines[i].trim().slice(0, 80) });
        }
      }
    }
  }

  if (!hits.length) {
    console.log('чисто: внутренних данных в проекте нет (' + files().length + ' файлов проверено)');
    return 0;
  }

  console.log('НАЙДЕНО: ' + hits.length);
  for (const h of hits) {
    console.log('  ' + h.file + ':' + h.line + '  [' + h.rule + ']  ' + h.text);
  }
  if (onlyList) return 0;
  console.log('');
  console.log('это публичный проект: уберите или замените на обезличенные примеры');
  return 1;
}

process.exit(main());
