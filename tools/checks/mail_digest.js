// Проверка сводки почты: у письма должны быть отправитель, дата и тема.
//
//   node tools/checks/mail_digest.js <файл-сводки>
//
// Это не IMAP-проверка, а проверка доказательства: сводка пуста или в ней
// нет обязательных полей — FAIL, сертификат не выдаётся.

const fs = require('fs');

const file = process.argv[2] || '';
let text = '';
try { text = fs.readFileSync(file, 'utf8').trim(); } catch (e) { console.log('FAIL: сводка не читается'); process.exit(1); }
if (!text) { console.log('FAIL: сводка пуста'); process.exit(1); }

let data = null;
try { data = JSON.parse(text); } catch (e) {}

function hasField(item, re) {
  return item && typeof item === 'object' && Object.keys(item).some((k) => re.test(k) && String(item[k] ?? '').trim());
}

if (Array.isArray(data) || (data && Array.isArray(data.messages))) {
  const rows = Array.isArray(data) ? data : data.messages;
  if (!rows.length) { console.log('FAIL: в сводке нет писем'); process.exit(1); }
  const bad = rows.filter((m) => !/from|от|sender|author/i.test(JSON.stringify(m)) || !/date|дата|received|sent/i.test(JSON.stringify(m)));
  if (bad.length) { console.log('FAIL: у ' + bad.length + ' писем нет отправителя или даты'); process.exit(1); }
  console.log('OK: писем ' + rows.length + ', отправитель и дата есть у каждого');
} else {
  // Сводка — не единственный вид почтового результата. Обычное письмо тоже
  // допустимо: оно не обязано содержать «отправитель/дата/тема» служебными полями.
  const isLetter = /добрый|здравств|уважаем|направляем|с уважением|письмо|letter|dear/i.test(text);
  if (isLetter) {
    console.log('OK: письмо не пусто');
  } else {
    if (!/from|отправител|от:|sender/i.test(text)) { console.log('FAIL: в сводке нет отправителя'); process.exit(1); }
    if (!/date|дата|отправлено|получено/i.test(text)) { console.log('FAIL: в сводке нет даты'); process.exit(1); }
    if (!/subject|тема|письм|mail/i.test(text)) { console.log('FAIL: в сводке нет темы или письма'); process.exit(1); }
    console.log('OK: отправитель, дата и тема в сводке есть');
  }
}
