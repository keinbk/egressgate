// Демо за 30 секунд: показать, как система не даёт отдать непроверенный документ.
//
//   node tools/demo.js
//
// Ничего не требует: работает на временных файлах в data/, в конце убирает за собой.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const DOC = path.join(DATA, 'demo_estimate.txt');

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    return { code: 0, out: out.trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function step(n, title) {
  console.log('\n' + '─'.repeat(64));
  console.log('Шаг ' + n + '. ' + title);
  console.log('─'.repeat(64));
}

function show(res) {
  if (res.out) console.log(res.out.split('\n').slice(0, 6).map((l) => '   ' + l).join('\n'));
}

fs.mkdirSync(DATA, { recursive: true });
// чистый старт демо
for (const f of ['conntrack.json', 'approvals.json', 'firewall_log.jsonl', 'prefilter_seen.json']) {
  try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
}
try { fs.unlinkSync(DOC); } catch (e) {}

console.log('EgressGate — демонстрация: что значит «контроль выхода»');
console.log('Ничего не настраиваем, всё на временных файлах.');

step(1, 'Входящее: важная задача с деньгами');
show(run([path.join(__dirname, 'firewall.js'), 'classify', 'посчитай смету для клиента и отправь ему']));
console.log('   → поток TCP: без сертификата результат не уйдёт.');

step(2, 'Открываем соединение и пробуем отправить сразу');
const open = run([path.join(__dirname, 'firewall.js'), 'open', 'смета для клиента']);
show(open);
const fid = (open.out.match(/соединение (\w+) открыто/) || [])[1];
const send1 = run([path.join(__dirname, 'firewall.js'), 'send', fid]);
show(send1);
console.log('   → код ' + send1.code + ': отправка запрещена, результата ещё нет.');

step(3, 'Задаём вопрос владельцу — соединение встаёт');
show(run([path.join(__dirname, 'firewall.js'), 'ask', fid, 'какой объект и какая ставка ФОТ?']));
const cert1 = run([path.join(__dirname, 'firewall.js'), 'certify', fid, DOC]);
show(cert1);
console.log('   → код ' + cert1.code + ': пока вопрос не закрыт, сертификат не выдаётся.');

step(4, 'Владелец ответил, готовим документ и проверяем');
run([path.join(__dirname, 'firewall.js'), 'answer', fid, 'объект А, ФОТ 1800']);
fs.writeFileSync(DOC, 'Смета: объект А, ФОТ 1800, итого 25 309,20', 'utf8');
const cert2 = run([path.join(__dirname, 'firewall.js'), 'certify', fid, DOC]);
show(cert2);
console.log('   → сертификат: хеш файла + срок годности + список проверок.');

step(5, 'Документ отправлен — сертификат совпал');
show(run([path.join(__dirname, 'firewall.js'), 'send', fid]));

step(6, 'А теперь подмена: файл изменили после проверки');
const open2 = run([path.join(__dirname, 'firewall.js'), 'open', 'смета для клиента (вторая попытка)']);
const fid2 = (open2.out.match(/соединение (\w+) открыто/) || [])[1];
fs.writeFileSync(DOC, 'Смета: объект А, ФОТ 1800, итого 99 999,00', 'utf8');
run([path.join(__dirname, 'firewall.js'), 'certify', fid2, DOC]);
fs.writeFileSync(DOC, 'Смета: объект А, ФОТ 1800, итого 999 999,00 — подменили!', 'utf8');
const send2 = run([path.join(__dirname, 'firewall.js'), 'send', fid2]);
show(send2);
console.log('   → код ' + send2.code + ': хеш не совпал. Проверяли один файл — отправляется другой.');

step(7, 'Каналы: порт сам выбирает обработчик');
show(run([path.join(__dirname, 'ports.js'), 'dispatch', 'mail:estimates', '--text', 'act 216-N, estimate needed']));

step(8, 'Мусор отсекается до всякой работы');
show(run([path.join(__dirname, 'prefilter.js'), 'check', '--text', 'вебинар, подпишитесь на рассылку', '--ext', '.docx', '--size', '5000']));

step(9, 'Опасное действие требует подтверждения человека');
const danger = 'rm -rf ' + path.join(DATA, 'demo_dir');
show(run([path.join(__dirname, 'firewall.js'), 'acl', danger]));
console.log('   → код 7: спроси владельца. Подтверждение одноразовое и живёт 15 минут.');

console.log('\n' + '═'.repeat(64));
console.log('Что показали:');
console.log('  • без сертификата результат не уходит');
console.log('  • сертификат привязан к хешу файла и сроку');
console.log('  • подмена файла после проверки отменяет отправку');
console.log('  • канал определяет обработчик, мусор отсекается на входе');
console.log('  • опасные действия — только с ответом человека');
console.log('═'.repeat(64));

// уборка
for (const f of [DOC, path.join(DATA, 'conntrack.json'), path.join(DATA, 'approvals.json')]) {
  try { fs.unlinkSync(f); } catch (e) {}
}
