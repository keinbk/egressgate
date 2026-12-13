// Узел-не-агент на JavaScript: цены по нашему прайсу, через SDK узла.
//
//   node examples/node-js/price_node.js --root . --worker js-1 --box buyer --reply est \
//        --task T1 --gen 1 --out result.json --prices data/prices.json
//
// Доказывает простую вещь: нода — это не Python и не агент, а процесс, который умеет
// протокол. Здесь то же, что в питоновском узле: ящик, аренда с поколением, конверт
// результата, квитанция, и правило цены — заказчику розница × 1,1, наша закупка отдельно.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const { Node, Box, Result, Refused } = require(path.join(ROOT, 'sdk', 'js', 'egressgate_node'));

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function money(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function loadPrices(file) {
  const book = JSON.parse(fs.readFileSync(file, 'utf8'));
  const note = String(book.note || '');
  const m = note.match(/(\d{2}\.\d{2}\.\d{4})/);
  return { book, note, date: m ? m[1] : '', discount: Number(book.discount || 0) };
}

function lookup(book, name) {
  const needle = String(name).toLowerCase();
  for (const row of book.matches || []) {
    const key = String(row.match || '').toLowerCase();
    if (key && needle.includes(key)) return row;
  }
  return null;
}

function main() {
  const root = arg('--root', ROOT);
  const worker = arg('--worker', 'js-1');
  const boxName = arg('--box', 'buyer');
  const reply = arg('--reply', 'est');
  const task = arg('--task', '');
  const gen = arg('--gen', '');
  const outFile = arg('--out', 'result.json');
  const pricesFile = arg('--prices', path.join(root, 'data', 'prices.json'));

  const node = new Node(worker, { root });
  const box = new Box(boxName, { root, worker });

  let work = { gen: gen || '' };
  if (task) {
    try { work = node.assigned(task); } catch (e) {
      if (e instanceof Refused) { console.log('ОТКАЗ [' + e.code + '] ' + e.reason); return e.code; }
      throw e;
    }
  }

  const taken = box.take();
  if (!taken) { console.log('нет файла в ящике ' + boxName); return 1; }
  const requestPath = path.isAbsolute(taken.path) ? taken.path : path.join(root, taken.path);
  const realSha = require(path.join(ROOT, 'sdk', 'js', 'egressgate_node')).sha256(requestPath);
  if (taken.sha256 && taken.sha256 !== realSha) {
    box.fail(taken.id, 'sha256 не совпал');
    console.log('ОТКАЗ [2] файл изменился по дороге');
    return 2;
  }
  console.log('взял запрос: ' + taken.name + ' · sha ' + realSha.slice(0, 12));

  const payload = JSON.parse(fs.readFileSync(requestPath, 'utf8'));
  let items = payload.items || [];
  if (items.length && typeof items[0] === 'string') items = items.map((name) => ({ name, qty: 1 }));

  const { book, note, date, discount } = loadPrices(pricesFile);
  const result = new Result(worker, 'price_lookup', { task, gen: work.gen });
  result.attachInput(requestPath);
  result.set('prices', {
    file: path.basename(pricesFile), note, date, discount,
    our_rule: 'наша = цена клиента поставщика, если есть; иначе розница − скидка',
  });

  let retailSum = 0;
  let ourSum = 0;
  const positions = [];
  for (const item of items) {
    const qty = Number(item.qty || 1);
    const row = lookup(book, item.name);
    if (!row) {
      result.miss(item.name, 'в прайсе нет — цену не выдумываю', qty);
      continue;
    }
    const retail = Number(row.mat || 0);
    const our = retail * (1 - discount);
    retailSum += retail * qty;
    ourSum += our * qty;
    positions.push({
      name: item.name,
      qty,
      matched: row.match,
      retail: money(retail),
      client: { coef: 1.1, unit: money(retail * 1.1) },
      our: money(our),
      our_source: 'формула: розница − скидка прайса',
      sum_retail: money(retail * qty),
      sum_client: money(retail * 1.1 * qty),
      sum_our: money(our * qty),
      source: note,
      date,
    });
    console.log('  ' + item.name + ' → ' + money(retail).toFixed(2) + ' ₽ (заказчику ' + money(retail * 1.1).toFixed(2) + ')');
  }
  result.set('positions', positions);
  result.set('totals', {
    retail: money(retailSum),
    client: money(retailSum * 1.1),
    our: money(ourSum),
    discount_total: money(retailSum - ourSum),
  });
  if (!positions.length) result.fail('ни одна позиция не нашлась в прайсе');

  const outPath = result.write(outFile);
  const base = path.basename(requestPath, path.extname(requestPath));

  // квитанция до возврата файла: share done убирает вход в архив
  let recPath = null;
  if (task && work.gen) {
    const rec = node.receipt({ work: 'price_lookup', input: requestPath, output: outPath, lease: task, gen: work.gen });
    recPath = path.join(path.dirname(path.resolve(outFile)), 'receipt-js-' + base + '.json');
    fs.writeFileSync(recPath, JSON.stringify(rec, null, 1), 'utf8');
  }

  box.done(taken.id, { to: reply, name: 'result-js-' + base + '.json', result: outPath });
  console.log('результат в ящик ' + reply + ': да · позиций ' + positions.length + ', без цены ' + result.data.missing.length);
  if (recPath) console.log('квитанция: ' + path.basename(recPath));
  if (task && work.gen) console.log('аренда жива: ' + task + ' поколение ' + work.gen);
  console.log('розница ' + money(retailSum).toFixed(2) + ' · заказчику ' + money(retailSum * 1.1).toFixed(2)
    + ' · наша ' + money(ourSum).toFixed(2));
  return 0;
}

process.exit(main());
