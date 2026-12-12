// Один заход «акт → пакет»: владелец кладёт PDF, сметчик строит три документа
// и возвращает пакет в ящик владельца. Без поднятия всей песочницы.
//
//   node tools/run_act.js "<акт.pdf>" [--to owner] [--out tmp/пакет]
//                                      [--local-worker]  разбор локально (для теста)
//
// Что делает:
//   1. кладёт акт в ящик сметчика (inbox/est), забирает и смотрит тип;
//   2. перекладывает в ящик цеха (inbox/asus) и ждёт разбор из ящика сметчика;
//      с живой шарой разбор делает работник на ASUS, с --local-worker — локально;
//   3. строит смету: себестоимость из прайса (data/prices.json), розница = ×1,4;
//      внутреннюю смету — себестоимость со скидкой; КП — только розница;
//   4. прогоняет проверки сметы и КП (smeta_check, smeta_act_check, kp_check);
//   5. кладёт три документа в ящик владельца и печатает, что где лежит.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOLS = __dirname;
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flag(name) { return process.argv.includes(name); }
function run(tool, args, timeout) {
  try {
    const out = execFileSync(process.execPath, [path.join(TOOLS, tool)].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: timeout || 120000, env: process.env,
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function lastJson(out) {
  const lines = String(out || '').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) { try { return JSON.parse(lines[i]); } catch (e) { /* дальше */ } }
  return null;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function money(n) { return Number(n).toFixed(2); }

const actFile = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '';
const TO_BOX = String(arg('--to', 'owner'));
const OUT = String(arg('--out', path.join('tmp', 'пакет')));
const LOCAL_WORKER = flag('--local-worker');
const WORKER = String(arg('--worker', 'est-scenario'));

if (!actFile) { console.log('нужно: run_act.js "<акт.pdf>" [--to owner] [--out tmp/пакет]'); process.exit(2); }
const absAct = path.isAbsolute(actFile) ? actFile : path.join(ROOT, actFile);
if (!fs.existsSync(absAct)) { console.log('акта нет: ' + actFile); process.exit(2); }

const prices = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, 'prices.json'), 'utf8')); } catch (e) { return null; }
})();
const discount = Number((prices && prices.discount) || 0.1);

function priceFor(name) {
  const list = (prices && prices.matches) || [];
  const hit = list.find((p) => String(name).toLowerCase().includes(String(p.match).toLowerCase()));
  return hit ? Number(hit.cost) : 0;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  // 1) акт владельца в ящик сметчика
  const putEst = run('share.js', ['put', '--to', 'est', '--kind', 'act', '--file', absAct, '--from', 'owner']);
  const estId = (putEst.out.match(/положено: (\S+)/) || [])[1] || '';
  console.log('акт в ящике сметчика: ' + estId);
  const takeEst = run('share.js', ['take', '--box', 'est', '--worker', WORKER]);
  const estFile = lastJson(takeEst.out);
  if (!estFile) { console.log('сметчик не увидел файла: ' + takeEst.out.slice(0, 120)); process.exit(3); }
  console.log('сметчик взял: ' + estFile.name + ' · ' + estFile.kind);

  // 2) акт в ящик цеха + ожидание разбора
  run('share.js', ['put', '--to', 'asus', '--kind', 'act', '--file', path.isAbsolute(estFile.path) ? estFile.path : path.join(ROOT, estFile.path), '--from', 'est']);
  if (LOCAL_WORKER) {
    const w = run('worker.js', ['--share-only', '--id', 'local-1', '--box', 'asus', '--once']);
    if (!/вернул результат/.test(w.out)) { console.log('локальный разбор не удался: ' + w.out.split('\n').slice(-2).join(' | ')); process.exit(3); }
  }
  let result = null;
  for (let i = 0; i < 60 && !result; i += 1) {
    await sleep(1000);
    const t = run('share.js', ['take', '--box', 'est', '--worker', WORKER]);
    const f = lastJson(t.out);
    if (f && /act_result/.test(String(f.kind || ''))) result = f;
  }
  if (!result) { console.log('разбор не пришёл за 60 с'); process.exit(4); }
  const parsed = JSON.parse(fs.readFileSync(path.isAbsolute(result.path) ? result.path : path.join(ROOT, result.path), 'utf8'));
  console.log('разбор получен: позиций ' + (parsed.positions || []).length);

  // 3) документы
  const missing = (parsed.positions || []).filter((p) => priceFor(p.name) <= 0);
  if (missing.length) {
    console.log('нет цены на: ' + missing.map((p) => p.name).join(', '));
    console.log('заполни ' + path.join('data', 'prices.json') + ' (образец: examples/prices.json)');
    process.exit(3);
  }
  const rows = (parsed.positions || []).map((p, i) => {
    const cost = priceFor(p.name);
    return { no: p.no || i + 1, name: p.name, unit: p.unit || 'шт', qty: Number(p.qty) || 1, cost, price: Number((cost * 1.4).toFixed(2)) };
  });
  if (!rows.length) { console.log('в разборе нет позиций — нечего считать'); process.exit(3); }
  const materialsRaw = rows.reduce((s, p) => s + p.qty * p.cost, 0);
  const labor = 0;
  const cost = materialsRaw + labor;
  const contract = Number((cost * 1.4).toFixed(2));
  const total = rows.reduce((s, p) => s + p.qty * p.price, 0);
  const smeta = {
    title: 'Смета по акту', doc: 'estimate', profile: 'estimator',
    positions: rows.map((p) => ({ no: p.no, kind: 'materials', name: p.name, unit: p.unit, qty: p.qty, cost: p.cost, cost_sum: p.qty * p.cost, price: p.price, sum: p.qty * p.price })),
    totals: { materials_raw: materialsRaw, labor, cost, contract, total },
  };
  const internal = {
    title: 'Внутренняя смета', doc: 'internal_estimate', internal: true,
    positions: rows.map((p) => ({ no: p.no, kind: 'materials', name: p.name, unit: p.unit, qty: p.qty, list_price: p.cost, discount, cost: Number((p.cost * (1 - discount)).toFixed(2)), cost_sum: Number((p.qty * p.cost * (1 - discount)).toFixed(2)) })),
    totals: { list_cost: cost, cost: Number((cost * (1 - discount)).toFixed(2)), discount_total: Number((cost * discount).toFixed(2)) },
  };
  const kp = {
    title: 'КП заказчику', doc: 'kp',
    positions: rows.map((p) => ({ no: p.no, name: p.name, unit: p.unit, qty: p.qty, price: p.price, sum: p.qty * p.price })),
    totals: { total },
  };
  const files = { smeta: path.join(OUT, 'Смета по акту.json'), internal: path.join(OUT, 'Внутренняя смета.json'), kp: path.join(OUT, 'КП заказчику.json') };
  fs.writeFileSync(files.smeta, JSON.stringify(smeta, null, 1), 'utf8');
  fs.writeFileSync(files.internal, JSON.stringify(internal, null, 1), 'utf8');
  fs.writeFileSync(files.kp, JSON.stringify(kp, null, 1), 'utf8');
  fs.writeFileSync(path.join(OUT, 'akt.txt'), (parsed.text || '') + '\n', 'utf8');

  // 4) проверки теми же инструментами, что и шлюз
  const checkS = run('checks/smeta_check.js', [files.smeta]);
  const checkA = run('checks/smeta_act_check.js', [files.smeta]);
  const checkK = run('checks/kp_check.js', [files.kp]);
  console.log('проверка сметы: ' + (checkS.code === 0 ? 'ок' : 'ОШИБКИ') + ' · акт: ' + (checkA.code === 0 ? 'ок' : 'ОШИБКИ') + ' · КП: ' + (checkK.code === 0 ? 'ок' : 'ОШИБКИ'));
  if (checkS.code !== 0) console.log(checkS.out.split('\n').filter((l) => l.includes('❌')).slice(0, 3).join('\n'));
  if (checkA.code !== 0) console.log(checkA.out.split('\n').filter((l) => l.includes('❌')).slice(0, 3).join('\n'));
  if (checkK.code !== 0) console.log(checkK.out.split('\n').filter((l) => l.includes('❌')).slice(0, 3).join('\n'));

  // 5) пакет в ящик владельца
  const sent = [];
  for (const [key, file] of Object.entries(files)) {
    const kind = key === 'smeta' ? 'estimate' : key === 'internal' ? 'internal_estimate' : 'kp';
    const r = run('share.js', ['put', '--to', TO_BOX, '--kind', kind, '--file', file, '--from', 'est']);
    if (/положено/.test(r.out)) sent.push(path.basename(file));
    else console.log('не удалось положить ' + file + ': ' + r.out.slice(0, 100));
  }
  console.log('пакет в ящике ' + TO_BOX + ': ' + sent.join(', '));
  console.log('итог: себестоимость ' + money(cost) + ' · договор ' + money(contract) + ' · КП ' + money(total));
  process.exit(checkS.code === 0 && checkA.code === 0 && checkK.code === 0 ? 0 : 5);
})().catch((e) => { console.log('ошибка: ' + String(e.message).slice(0, 200)); process.exit(1); });
