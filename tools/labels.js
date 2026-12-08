// Метки (mangle): разметка входящего до маршрутизации.
//
//   node tools/labels.js "посчитай смету по акту 213-Н срочно"
//
// Возвращает метки, которые дальше влияют на маршрут, приоритет и требования.
// Это не проверка и не блокировка — только разметка.

const RULES = [
  { label: 'деньги', re: /смет|кп|коммерческ|цена|стоимост|оплат|счёт|счет|договор|₽|руб/i },
  { label: 'срочно', re: /срочн|авари|сейчас|немедленн|до конца дня|asap/i },
  { label: 'внешнее', re: /письмо|почт|вложени|от инженер|прислал|скачал|из telegram|вебхук/i },
  { label: 'акт', re: /акт|дефектац|обследован|замер/i },
  { label: 'счётчики', re: /счётчик|счетчик|пульсар|eui|lorawan|ипу/i },
  { label: 'сеть', re: /роутер|микротик|vpn|туннел|свитч|wi-?fi|подсет/i },
  { label: 'печать', re: /печат|3d|stl|слайсер|напечатай/i },
  { label: 'оборудование', re: /замок|турникет|контроллер|камер|датчик|шлагбаум/i },
  { label: 'жалоба', re: /не работает|сломал|неисправ|авари|отказ|не отвечает/i },
  { label: 'гарантия', re: /гарант/i },
];

const OBJECTS = [
  /(?:ЖК|жк|ж\.?к\.?)\s*[«"']?([А-ЯЁA-Z][\wЁё\- ]{2,30})/,
  /(?:ул\.|улица)\s*([А-ЯЁ][\wЁё\- ]{2,30})/,
  /(?:пр-?т|проспект)\s*([А-ЯЁ][\wЁё\- ]{2,30})/,
];

function extract(text) {
  const t = String(text || '');
  const labels = [];
  for (const r of RULES) {
    if (r.re.test(t)) labels.push(r.label);
  }
  let object = '';
  for (const re of OBJECTS) {
    const m = t.match(re);
    if (m && m[1]) {
      object = m[1].trim();
      break;
    }
  }
  return { labels, object };
}

function priority(labels) {
  if (labels.includes('срочно')) return 1;
  if (labels.includes('деньги') || labels.includes('гарантия')) return 2;
  return 3;
}

module.exports = { extract, priority };

if (require.main === module) {
  const text = process.argv.slice(2).join(' ').trim();
  if (!text) {
    console.log('usage: node tools/labels.js "текст"');
    process.exit(2);
  }
  const { labels, object } = extract(text);
  console.log(JSON.stringify({ labels, object, priority: priority(labels) }, null, 1));
}
