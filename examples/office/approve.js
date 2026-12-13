// Человек в цепочке: подтверждение выпуска пакета.
//
//   node examples/office/approve.js --hub /var/lib/egress-office [--by "ФИО"]
//
// Пока файла подтверждения нет, менеджер возвращает пакет сметчику и на печать не пускает.
// Подтверждение — единственное действие человека в цепочке, поэтому оно отдельной командой,
// а не флагом демона: кто подтвердил и когда, видно в файле.
const fs = require('fs');
const path = require('path');

const HUB = (() => {
  const i = process.argv.indexOf('--hub');
  return i >= 0 ? process.argv[i + 1] : (process.env.EGRESSGATE_DATA || '/var/lib/egress-office');
})();
const BY = (() => {
  const i = process.argv.indexOf('--by');
  return i >= 0 ? process.argv[i + 1] : 'владелец';
})();

fs.mkdirSync(HUB, { recursive: true });
const file = path.join(HUB, 'human_ok.json');
fs.writeFileSync(file, JSON.stringify({ by: BY, at: new Date().toISOString(), note: 'подтверждён выпуск пакета' }, null, 1), 'utf8');
console.log('подтверждение записано: ' + file);
console.log('менеджер пропустит пакет на печать при следующем проходе');
