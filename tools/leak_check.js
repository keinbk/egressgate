// Проверка, что в проект не попали наши внутренние данные.
//
//   node tools/leak_check.js            проверить всё, что в git, и упасть при находке
//   node tools/leak_check.js --list     только перечислить, без кода ошибки
//   node tools/leak_check.js --staged   проверить только подготовленное к коммиту (хук)
//
// Что ищем: адреса домашней сети, пути машины, ФИО, реквизиты, телефоны, ключи и токены.
// Архивы zip/xlsx/docx читаются как zip: XML внутри проверяется теми же правилами.
// Проект публичный, поэтому это блокирующая проверка: в CI и в pre-commit (Р-234).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// чем не должны светиться: регулярки проверяются по тексту файла
const FORBIDDEN = [
  { name: 'адрес домашней сети', re: /192\.168\.77\.\d+/ },
  { name: 'путь машины', re: /C:[\\/]+agent/i },
  { name: 'путь пользователя', re: /Users[\\/]keinb|\/home\/keinb/i },
  // реквизиты: ИНН 10/12, ОГРН 13/15, КПП 9 — только рядом с подписью, иначе
  // это обычные числа в расчётах. \b в JS считается по ASCII и с кириллицей
  // не работает, поэтому границы задаём явным «не буква» (Р-234).
  { name: 'ИНН', re: /ИНН[^0-9\n]{0,8}\d{10}(?:\d{2})?/ },
  { name: 'ОГРН', re: /ОГРН[^0-9\n]{0,8}\d{13}(?:\d{2})?/ },
  { name: 'КПП', re: /КПП[^0-9\n]{0,8}\d{9}/ },
  { name: 'расчётный счёт', re: /р\/с[^0-9\n]{0,8}\d{20}/ },
  // ФИО: «Иванов И.И.», «Иванов И.», «Иванов Иван Иванович»
  { name: 'ФИО с инициалами', re: /(?<![А-ЯЁа-яё])[А-ЯЁ][а-яё]{2,}\s+[А-ЯЁ]\.\s?[А-ЯЁ]\./ },
  { name: 'ФИО с одним инициалом', re: /(?<![А-ЯЁа-яё])[А-ЯЁ][а-яё]{3,}\s+[А-ЯЁ]\.(?!\d)/ },
  { name: 'телефон', re: /\+7[\s-]?\(?\d{3}\)?[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}/ },
  // рабочая почта: любой адрес, кроме заведомо ненастоящего example.invalid
  { name: 'рабочая почта', re: /[A-Za-z0-9._%+-]+@(?!example\.invalid)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { name: 'приватный ключ', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'токен GitHub', re: /ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/ },
  { name: 'ключ API', re: /sk-[A-Za-z0-9]{20,}/ },
];

// локальные шаблоны (личные данные, заказчики) — только в data/, не в git
const LOCAL = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'leak_patterns.json'), 'utf8')); } catch (e) { return []; }
})();
for (const p of LOCAL) { try { FORBIDDEN.push({ name: p.name, re: new RegExp(p.re, 'i') }); } catch (e) {} }

// что не считаем утечкой: сам чек-лист, его тест и образцы-приманки
const SKIP = new Set(['tools/leak_check.js', 'tests/privacy.js']);
const BINARY = /\.(png|jpg|jpeg|ico|gif|pdf)$/i;

// zip/xlsx/docx читаем как архив: текст внутри проверяем теми же правилами,
// иначе личные данные в шаблонах xlsx проходили мимо блокирующей проверки
function readZip(buf) {
  let i = buf.length - 22;
  while (i >= 0 && buf.readUInt32LE(i) !== 0x06054b50) i--;
  if (i < 0) throw new Error('не zip');
  const cdOffset = buf.readUInt32LE(i + 16), cdSize = buf.readUInt32LE(i + 12);
  const out = []; let p = cdOffset;
  while (p < cdOffset + cdSize && buf.readUInt32LE(p) === 0x02014b50) {
    const method = buf.readUInt16LE(p + 10), compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(localOff + 26), lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(start, start + compSize);
    out.push({ name, data: method === 0 ? raw : zlib.inflateRawSync(raw) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function files(staged) {
  let list = [];
  try {
    const args = staged ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR'] : ['ls-files'];
    list = execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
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
    .filter((f) => !SKIP.has(f) && !BINARY.test(f) && !f.startsWith('data/') && !f.startsWith('certs/'));
}

function scanText(file, text, hits) {
  const lines = text.split('\n');
  for (const rule of FORBIDDEN) {
    for (let i = 0; i < lines.length; i++) {
      if (!rule.re.test(lines[i])) continue;
      // нули ИНН/ОГРН/КПП и телефон +7 (000) ... — обезличенные заглушки
      if (/^(ИНН|ОГРН|КПП|расчётный счёт)$/.test(rule.name)) {
        const m = lines[i].match(rule.re);
        if (m && !/[1-9]/.test(m[0])) continue;
      }
      if (rule.name === 'телефон') {
        const m = lines[i].match(rule.re);
        if (m && /^70*$/.test(m[0].replace(/\D/g, ''))) continue;
      }
      hits.push({ file, line: i + 1, rule: rule.name, text: lines[i].trim().slice(0, 80) });
    }
  }
}

function main() {
  const onlyList = process.argv.includes('--list');
  const staged = process.argv.includes('--staged');
  const list = files(staged);
  const hits = [];
  // отдельный запрет на файлы с доступами: ключи поставщиков, пароли, токены
  // живут вне репозитория (/etc/egress-office/suppliers.env) и в git не едут
  for (const rel of list) {
    if (/(^|\/)\.env$|(^|\/)[\w.-]+\.env$/i.test(rel)) {
      hits.push({ file: rel, line: 1, rule: 'файл с доступами (.env)', text: rel });
    }
  }
  for (const rel of list) {
    const abs = path.join(ROOT, rel);
    let buf;
    try {
      const st = fs.statSync(abs);
      if (st.size > 2 * 1024 * 1024) continue;
      buf = fs.readFileSync(abs);
    } catch (e) {
      continue;
    }
    if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
      let entries;
      try { entries = readZip(buf); } catch (e) { continue; }
      for (const entry of entries) {
        if (!/\.(xml|rels|txt|json|csv)$/i.test(entry.name)) continue;
        if (entry.data.includes(0)) continue;
        scanText(rel + ' → ' + entry.name, entry.data.toString('utf8'), hits);
      }
      continue;
    }
    scanText(rel, buf.toString('utf8'), hits);
  }

  if (!hits.length) {
    console.log('чисто: внутренних данных в проекте нет (' + list.length + ' файлов проверено' + (staged ? ', подготовленных к коммиту' : '') + ')');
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
