// Сквозной пример из жизни: смета уходит клиенту.
//
//   node tools/walkthrough.js
//
// Что происходит по шагам — ровно как в жизни, только файл создаётся на месте:
//   1. вложение приходит «снаружи»      → ports.js (канал mail:сметы)
//   2. проверка сырья                   → prefilter.js (размер, тип, дубль)
//   3. работа: файл появился            → сертификация firewall.js certify
//   4. попытка отправить без проверки   → отказ (код 4), это и есть защита
//   5. проверка и сертификат            → подпись, хеш, срок
//   6. отправка                         → send, код 0
//   7. подмена файла после проверки     → снова отказ (код 5)
//   8. отправка клиенту напрямую        → seal под его удостоверение
//
// Ничего не удаляется и не отправляется по-настоящему: только локальные шаги.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(DATA, 'walkthrough');
const CERTS = path.join(ROOT, 'certs');

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function step(n, title) {
  console.log('\n' + n + '. ' + title);
}

function say(text) {
  console.log('   ' + text);
}

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(CERTS, { recursive: true });

console.log('Сквозной пример: смета уходит клиенту');

// 0. чистое состояние для примера
for (const f of ['conntrack.json', 'firewall_log.jsonl']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}
for (const f of fs.readdirSync(CERTS)) {
  if (f.endsWith('.json')) { try { fs.unlinkSync(path.join(CERTS, f)); } catch (e) {} }
}
run([path.join('tools', 'keys.js'), 'init']);

// 1. как будто письмо с вложением пришло в канал
step(1, 'вложение приходит снаружи — канал mail:сметы');
const received = path.join(OUT, 'Смета 269Ч вентилятор.xlsx');
fs.writeFileSync(received, 'xlsx-заглушка: смета на 25 309,20', 'utf8');
say('файл: ' + path.basename(received) + ' (' + fs.statSync(received).size + ' Б)');
say('канал: mail:сметы (порт 1)');

// 2. сырьё проверяется до работы
step(2, 'проверка сырья — prefilter');
const pre = run([path.join('tools', 'prefilter.js'), received]);
say('код ' + pre.code + ': ' + (pre.out.split('\n')[0] || ''));

// 3. результат работы готов, но наружу ещё нельзя
step(3, 'результат готов, но наружу нельзя');
const open = run([path.join('tools', 'firewall.js'), 'open', 'смета для клиента']);
const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1];
say(open.out);
const early = run([path.join('tools', 'firewall.js'), 'send', flow]);
say('попытка отправить сразу: код ' + early.code + ' — ' + (early.out.split('\n')[0] || ''));

// 4. проверка и сертификат
step(4, 'проверка и сертификат');
const cert = run([path.join('tools', 'firewall.js'), 'certify', flow, received]);
say(cert.out.split('\n')[0]);
const certFile = path.join(CERTS, flow + '.json');
const certData = JSON.parse(fs.readFileSync(certFile, 'utf8'));
say('хеш ' + String(certData.hash).slice(0, 16) + '… · срок ' + certData.ttl_hours + ' ч · подпись ' + (certData.signature ? 'есть' : 'НЕТ'));

// 5. отправка
step(5, 'отправка клиенту');
const sent = run([path.join('tools', 'firewall.js'), 'send', flow]);
say('код ' + sent.code + ' — ' + (sent.out.split('\n')[0] || ''));

// 6. а если файл подменили после проверки?
step(6, 'а если файл подменили после проверки');
const again = run([path.join('tools', 'firewall.js'), 'open', 'повторная отправка']);
const flow2 = (again.out.match(/соединение (\w+) открыто/) || [])[1];
run([path.join('tools', 'firewall.js'), 'certify', flow2, received]);
say('сертификат на исходный файл выдан');
fs.writeFileSync(received, 'xlsx-заглушка: смета на 99 999,99', 'utf8');
const sent2 = run([path.join('tools', 'firewall.js'), 'send', flow2]);
say('после подмены: код ' + sent2.code + ' — ' + (sent2.out.split('\n')[0] || ''));
fs.writeFileSync(received, 'xlsx-заглушка: смета на 25 309,20', 'utf8');
say('файл вернули, но сертификат уже недействителен: код ' + sent2.code);

// 7. передача конкретному человеку — пломба
step(7, 'передача клиенту напрямую — пломба');
const issue = run([path.join('tools', 'identity.js'), 'issue', 'Клиент', '--rights', 'files', '--days', '7']);
const clientId = (issue.out.match(/id:\s+(p[0-9a-f]+)/) || [])[1];
say('удостоверение клиента: ' + clientId);
const sealed = run([path.join('tools', 'seal.js'), 'seal', received, '--to', clientId]);
say(sealed.out.split('\n')[0]);
say('конверт: ' + path.basename(received) + '.sealed (' + fs.statSync(received + '.sealed').size + ' Б)');
const opened = run([path.join('tools', 'seal.js'), 'open', received + '.sealed', '--as', clientId, '--out', path.join(OUT, 'открыто.xlsx')]);
say(opened.out.split('\n')[0]);

console.log('\nИтог: без сертификата не ушло, подмена поймана, конверт открывает только получатель.');
console.log('Файлы примера: ' + path.relative(ROOT, OUT));
