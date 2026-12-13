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
const shareRows = require('./share.js').rows;
const SHARE = require('./share.js').SHARE;
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flag(name) { return process.argv.includes(name); }
function run(tool, args, timeout, env) {
  try {
    const out = execFileSync(process.execPath, [path.join(TOOLS, tool)].concat(args), {
      cwd: ROOT, encoding: 'utf8', timeout: timeout || 120000, env: env || process.env,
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
const GATE = flag('--gate');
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
  const low = String(name).toLowerCase();
  // из подходящих берём самое длинное совпадение: «кронштейн» важнее «датчика»
  const hits = list.filter((p) => low.includes(String(p.match).toLowerCase()))
    .sort((a, b) => String(b.match).length - String(a.match).length);
  const hit = hits[0];
  if (!hit) return null;
  // старый формат — одна цена за единицу; новый — материалы и работы отдельно
  const mat = hit.mat != null ? Number(hit.mat) : Number(hit.cost || 0);
  const work = Number(hit.work || 0);
  return { mat, work, unit: mat + work, consumable: Boolean(hit.consumable) };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const startedAt = Date.now();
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
  // Ждём конкретные файлы, а не «что-нибудь в ящике»: работник кладёт
  // result-<имя>.json или failed-<имя>.json. Так нет гонки с чтением каталога
  // по SMB (Windows отдаёт кэш) и файл не теряется на take.
  const estDir = path.join(SHARE, 'inbox', 'est');
  const resultName = 'result-' + estFile.name + '.json';
  const failedName = 'failed-' + estFile.name + '.json';
  let resultFile = null;
  let failReason = null;
  for (let i = 0; i < 60 && !resultFile && !failReason; i += 1) {
    await sleep(1000);
    if (fs.existsSync(path.join(estDir, failedName))) {
      try { failReason = JSON.parse(fs.readFileSync(path.join(estDir, failedName), 'utf8')).why || 'разбор не удался'; }
      catch (e) { failReason = 'разбор не удался'; }
      break;
    }
    if (fs.existsSync(path.join(estDir, resultName))) resultFile = path.join(estDir, resultName);
  }
  if (failReason) {
    console.log('цех отказал: ' + failReason);
    console.log('причина: документ не разобрался (' + estFile.name + ') — цех оставил маркер отказа');
    process.exit(6);
  }
  if (!resultFile) { console.log('разбор не пришёл за 60 с'); process.exit(4); }
  const parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  console.log('разбор получен: позиций ' + (parsed.positions || []).length);

  // 3) документы
  const missing = (parsed.positions || []).filter((p) => !priceFor(p.name));
  if (missing.length) {
    console.log('нет цены на: ' + missing.map((p) => p.name).join(', '));
    console.log('заполни ' + path.join('data', 'prices.json') + ' (образец: examples/prices.json)');
    process.exit(3);
  }
  // Позиция акта даёт до двух строк сметы: материалы и работы.
  // Материалы: розница поставщика R → наша = R × (1 − скидка) → цена клиенту ×1,4.
  // Работы: наши расценки, без скидки (это не поставщик).
  const rows = [];
  const consumables = [];
  (parsed.positions || []).forEach((p) => {
    const pr = priceFor(p.name);
    const qty = Number(p.qty) || 1;
    const unit = p.unit || 'шт';
    if (pr.mat + pr.work <= 0) { consumables.push(p.name); return; }
    // L в смете заказчика — РОЗНИЦА поставщика (Р-230): E = L × 1,1 (J).
    // Наша закупка (розница − 10 %) — только для внутренней сметы и маржи.
    // N — ФОТ работ, работы G = N × K, K подбирается под наценку 1,4.
    if (pr.mat > 0) {
      const our = Number((pr.mat * (1 - discount)).toFixed(4));
      rows.push({ no: rows.length + 1, kind: 'materials', name: p.name, unit, qty,
        list_price: pr.mat, base: pr.mat, our, price: pr.mat,
        cost: our, cost_sum: Number((our * qty).toFixed(2)),
        base_sum: Number((pr.mat * qty).toFixed(2)), sum: 0 });
    }
    if (pr.work > 0) {
      const our = pr.work;
      rows.push({ no: rows.length + 1, kind: 'labor', name: p.name + ' — работы', unit, qty,
        list_price: pr.work, base: pr.work, our, price: pr.work,
        cost: our, cost_sum: Number((our * qty).toFixed(2)),
        base_sum: Number((pr.work * qty).toFixed(2)), sum: 0 });
    }
  });
  // расходники и транспорт из наших смет входят в себестоимость (как отдельные
  // строки материалов), поэтому и в формуле K они в ΣL
  const extra = Number((prices && prices.consumables) || 0) + Number((prices && prices.transport) || 0);
  if (extra > 0) {
    rows.push({ no: rows.length + 1, kind: 'materials', name: 'расходники и транспорт', unit: 'компл', qty: 1,
      list_price: extra, base: extra, our: extra, price: extra, cost: extra, cost_sum: extra,
      base_sum: extra, sum: 0, not_in_act: true });
  }
  // J = 1,1 к материалам; K подбираем под наценку 1,4: K = 1,4 + 0,3 × ΣL / ΣN
  // работы обязательны: смета без работ — признак, что их забыли, а не повод
  // накрутить материал на 1,4. Честнее остановиться и сказать об этом.
  if (!rows.some((r) => r.kind === 'labor')) {
    console.log('в акте только материалы, работ не найдено — проверь акт или добавь работы');
    process.exit(3);
  }
  const J = 1.1;
  const sumL = rows.filter((r) => r.kind === 'materials').reduce((s, r) => s + r.base * r.qty, 0);
  const sumN = rows.filter((r) => r.kind === 'labor').reduce((s, r) => s + r.base * r.qty, 0);
  const K = sumN > 0 ? (1.4 + 0.3 * sumL / sumN) : 1.4;
  for (const r of rows) {
    r.price = r.kind === 'materials' ? Number((r.base * J).toFixed(4)) : Number((r.base * K).toFixed(4));
    r.sum = Number((r.price * r.qty).toFixed(2));
  }
  if (!rows.length) { console.log('в разборе нет позиций с ценой — нечего считать'); process.exit(3); }
  // округление: цена за единицу до 4 знаков, суммы до копеек; если сумма позиций
  // вышла на копейку меньше договора, добираем её самой крупной позицией —
  // иначе шлюз справедливо скажет «итог меньше договора»
  const materialsRaw = Number(rows.filter((p) => p.kind === 'materials').reduce((s, p) => s + p.base_sum, 0).toFixed(2));
  const labor = Number(rows.filter((p) => p.kind === 'labor').reduce((s, p) => s + p.base_sum, 0).toFixed(2));
  const cost = Number((materialsRaw + labor).toFixed(2));
  const contract = Number((cost * 1.4).toFixed(2));
  let total = Number(rows.reduce((s, p) => s + Math.round(p.sum * 100), 0) / 100);
  if (total < contract && contract - total < 0.1) {
    const big = rows.slice().sort((a, b) => b.sum - a.sum)[0];
    big.sum = Number((big.sum + (contract - total)).toFixed(2));
    big.price = Number((big.sum / big.qty).toFixed(4));
    total = Number(rows.reduce((s, p) => s + Math.round(p.sum * 100), 0) / 100);
  }
  const smeta = {
    title: 'Смета по акту', doc: 'estimate', profile: 'estimator',
    positions: rows.map((p) => ({ no: p.no, kind: p.kind, name: p.name, unit: p.unit, qty: p.qty, cost: p.base, cost_sum: p.base_sum, price: p.price, sum: p.sum, ...(p.not_in_act ? { not_in_act: true } : {}) })),
    totals: { materials_raw: materialsRaw, labor, cost, contract, total },
  };
  if (consumables.length) {
    smeta.notes = ['расходники учтены в цене работ: ' + consumables.join(', ')];
  }
  // внутренняя смета — для анализа и учёта: наши цены (розница поставщика − 10 %
  // для материалов, наши расценки для работ) и договор ×1,4 для сверки.
  // Метка internal: true держит её вне клиентского пакета.
  const ourTotal = Number(rows.reduce((s, p) => s + Math.round(p.cost_sum * 100), 0) / 100);
  const listTotal = Number(rows.reduce((s, p) => s + p.list_price * p.qty, 0).toFixed(2));
  const internal = {
    title: 'Внутренняя смета', doc: 'internal_estimate', internal: true,
    positions: rows.map((p) => ({ no: p.no, kind: p.kind, name: p.name, unit: p.unit, qty: p.qty,
      list_price: p.list_price, discount: p.kind === 'materials' ? discount : 0,
      cost: p.cost, cost_sum: p.cost_sum, contract: Number((p.cost * 1.4).toFixed(4)) })),
    totals: { list_cost: listTotal, cost: ourTotal, discount_total: Number((listTotal - ourTotal).toFixed(2)),
      contract: Number((ourTotal * 1.4).toFixed(2)) },
  };
  const kp = {
    title: 'КП заказчику', doc: 'kp',
    positions: rows.map((p) => ({ no: p.no, name: p.name, unit: p.unit, qty: p.qty, price: p.price, sum: p.sum })),
    totals: { total },
  };
  const files = { smeta: path.join(OUT, 'Смета по акту.json'), internal: path.join(OUT, 'Внутренняя смета.json'), kp: path.join(OUT, 'КП заказчику.json') };
  fs.writeFileSync(files.smeta, JSON.stringify(smeta, null, 1), 'utf8');
  fs.writeFileSync(files.internal, JSON.stringify(internal, null, 1), 'utf8');
  fs.writeFileSync(files.kp, JSON.stringify(kp, null, 1), 'utf8');
  fs.writeFileSync(path.join(OUT, 'akt.txt'), (parsed.text || '') + '\n', 'utf8');

  // 3.5) шлюз: сертификат на смету и подпись сметчика ДО того, как пакет ляжет
  // владельцу. Без --gate пакет собирается, но помечается «без сертификата».
  if (GATE) {
    const HUB = String(arg('--hub', process.env.EGRESSGATE_DATA || ''));
    const AGENT = String(arg('--agent', HUB));
    const AS = String(arg('--as', ''));
    if (!HUB || !AGENT || !AS) { console.log('--gate требует --hub, --agent и --as <id сметчика>'); process.exit(2); }
    const hubEnv = { ...process.env, EGRESSGATE_DATA: HUB };
    const agentEnv = { ...process.env, EGRESSGATE_DATA: AGENT };
    const open = run('firewall.js', ['open', 'Смета по акту'], 60000, hubEnv);
    const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1] || '';
    if (!flow) { console.log('шлюз не открыл поток: ' + open.out.split('\n')[0]); process.exit(7); }
    const ctx = run('context.js', ['assemble', 'Смета по акту'], 120000, hubEnv);
    const ctxId = (ctx.out.match(/ctx-[\w-]+/) || [])[0] || '';
    const cert = run('firewall.js', ['certify', flow, files.smeta].concat(ctxId ? ['--context', ctxId] : []), 120000, hubEnv);
    if (cert.code !== 0) { console.log('шлюз отказал в сертификате: ' + cert.out.split('\n').filter(Boolean).slice(-2).join(' | ')); process.exit(4); }
    const signed = run('sign.js', ['sign', files.smeta, '--as', AS], 60000, agentEnv);
    if (signed.code !== 0) { console.log('подпись сметчика не прошла: ' + signed.out.split('\n').filter(Boolean).slice(-2).join(' | ')); process.exit(10); }
    console.log('шлюз: поток ' + flow + ' · сертификат ' + cert.out.split('\n')[0].slice(0, 60) + ' · подпись ' + AS);
  } else {
    console.log('ВНИМАНИЕ: пакет без сертификата и подписи (--gate не указан) — наружу не выпускать');
  }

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
