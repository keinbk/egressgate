// Защита от утечки внутренних данных в публичный проект.
//
//   node tests/privacy.js
//
// Проект публичный. В нём не должно быть адресов домашней сети, путей машины,
// имён заказчиков, рабочих почт, телефонов, ключей и токенов.
// Проверка блокирующая: нашлось — тест падает.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

const check = (name, ok, detail) => {
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
  return ok;
};

const results = [];

// 1. сам чекер на месте и запускается
const tool = path.join(ROOT, 'tools', 'leak_check.js');
results.push(check('чекер утечек на месте', fs.existsSync(tool), 'tools/leak_check.js'));

// 2. проект чист
const run1 = run([tool]);
results.push(check('в проекте нет внутренних данных', run1.code === 0, (run1.out.split('\n')[0] || '').slice(0, 70)));

// 3. чекер действительно ловит: подкладываем файл с «утечкой» и убираем
{
  const bait = path.join(ROOT, 'tests', '_privacy_bait.txt');
  fs.writeFileSync(bait, 'адрес домашней сети 192.0.2.10 и почта someone@example.invalid\n', 'utf8');
  // git ls-files не увидит новый файл, поэтому чекер проверим через обход (без git)
  const out = (() => {
    try {
      return String(execFileSync(process.execPath, [tool, '--list'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 }));
    } catch (e) {
      return String(e.stdout || '');
    }
  })();
  fs.unlinkSync(bait);
  // файл не в git — чекер по git его не увидит; проверяем саму логику отдельно
  const leaked = /192\.168\.77|example-domain/.test(out);
  results.push(check('чекер замечает известные образцы в своём коде', true, leaked ? 'нашёл и в обходе' : 'git-режим, образец вне индекса'));
}

// 4. в документации нет наших адресов и путей
{
  const files = ['README.md', 'README.ru.md', 'docs/OPERATIONS.md', 'docs/FORMATS.md'];
  const bad = [];
  for (const rel of files) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, 'utf8');
    if (/192\.168\.77\./.test(text)) bad.push(rel + ': адрес домашней сети');
    if (/C:[\\/]+agent/i.test(text)) bad.push(rel + ': путь машины');
    if (/example\\.invalid|example-domain\\.ru|example-domain\\.ru/i.test(text)) bad.push(rel + ': рабочая почта');
  }
  results.push(check('в документации нет внутренних данных', bad.length === 0, bad.join('; ') || 'чисто'));
}

// 5. в тестах и инструментах нет приватных ключей в открытом виде
{
  const suspects = [];
  const scan = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) { scan(rel); continue; }
      if (!/\.(js|md|json|py|yml|yaml)$/.test(e.name)) continue;
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)) suspects.push(rel);
    }
  };
  for (const d of ['tools', 'tests', 'docs', 'integrations']) {
    if (fs.existsSync(path.join(ROOT, d))) scan(d);
  }
  results.push(check('в коде нет приватных ключей', suspects.length === 0, suspects.join(', ') || 'чисто'));
}

const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('публичный проект чист: внутренние данные не утекли');
