// Один узел виртуального офиса: один проход по своему ящику.
//
//   node examples/office/node_runner.js --hub <хаб> --role estimator --step parse --task T1 --gen 1
//
// Узлы общаются только ящиками (share) и арендой (task_lease): ни прямых вызовов друг
// друга, ни общей памяти. Роль и шаг задаёт распорядитель, потому что в тесте узлы
// просыпаются по очереди; в жизни они бы ждали в цикле.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const { Node } = require(path.join(ROOT, 'sdk', 'js', 'egressgate_node'));
const suppliers = require(path.join(__dirname, 'suppliers.js'));
const smetaBuild = require(path.join(__dirname, 'smeta_build.js'));

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}
const HUB = arg('--hub');
const ROLE = arg('--role');
const STEP = arg('--step', '');
const TASK = arg('--task', '');
const GEN = arg('--gen', '');
const FILE = arg('--file', '');
const TAKEN = arg('--taken', '');
const FILES = path.join(HUB, 'files');
const node = new Node(ROLE);

if (TASK) {
  try { node.assigned(TASK); } catch (e) {
    console.log('ОТКАЗ [' + e.code + '] ' + e.reason);
    process.exit(e.code || 3);
  }
}

function tool(name, args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', name)].concat(args.map(String)), {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, env: process.env,
    });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function must(name, args) {
  const r = tool(name, args);
  if (r.code !== 0) { console.log('ОТКАЗ [' + r.code + '] ' + name + ': ' + r.out.split('\n')[0]); process.exit(r.code); }
  return r.out;
}
function take(box) {
  // демон уже взял файл из ящика: обрабатываем его, второй раз не трогаем
  if (TAKEN && FILE) return { id: TAKEN, path: path.resolve(FILE), name: path.basename(FILE) };
  const t = tool('share.js', ['take', '--box', box, '--worker', ROLE]);
  if (t.code !== 0) { console.log('ящик ' + box + ' не открылся: ' + t.out.split('\n')[0]); process.exit(2); }
  const line = t.out.split('\n').filter(Boolean).pop() || '';
  if (/нет файлов/.test(line)) return null;
  let j = null;
  try { j = JSON.parse(line); } catch (e) { j = null; }
  if (!j || !j.id || !j.path) { console.log('не понял, что взял из ' + box + ': ' + line.slice(0, 120)); process.exit(2); }
  const p = path.resolve(ROOT, j.path);
  if (!fs.existsSync(p)) { console.log('файл из ящика не найден: ' + p); process.exit(2); }
  return { id: j.id, path: p, name: j.name || path.basename(p) };
}function reply(taken, to, resultFile, name) {
  const args = ['done', taken.id, '--to', to, '--result', resultFile];
  // В ящике получателя имя должно быть уникальным: иначе при пакетном
  // запуске два ответа с общим work_order.json/estimate_order.json
  // затирают друг друга. Результат уже несёт request_id в имени.
  args.push('--name', path.basename(resultFile));
  return must('share.js', args);
}
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
// следующая задача по цепочке: диспетчер сам выберет узла по профилю и операции
function addTask(profile, caps, text) {
  // задачи по цепочке создаёт только демон (асинхронный режим); распорядитель их создаёт сам
  if (process.env.OFFICE_AUTO !== '1') return '';
  const id = 'D' + Date.now().toString(36) + Math.floor(Math.random() * 1000);
  must('task_lease.js', ['add', '--task-id', id, '--profile', profile, '--capabilities', caps.join(','), '--text', text, '--idem', 'office-' + id]);
  must('dispatch.js', ['dispatch', id, '--lease-ms', '600000']);
  return id;
}
function closeTask() {
  if (!TASK) return;
  must('task_lease.js', ['done', TASK, '--owner', ROLE, '--gen', GEN]);
}
function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
function writeFile(name, data) {
  const p = path.join(FILES, name);
  fs.mkdirSync(FILES, { recursive: true });
  fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 1), 'utf8');
  return p;
}
// Разбор настоящего акта делает цех на ASUS: кладём файл в ящик office-asus и ждём
// результат в office-parse. Ждать готовы, пока цех отвечает; молчит — отказ, не выдумка.
function workshopParse(file, timeoutMs) {
  const name = path.basename(file);
  const put = tool('share.js', ['put', '--to', 'office-asus', '--kind', 'act', '--file', file, '--from', ROLE, '--name', name]);
  if (put.code !== 0) { console.log('ОТКАЗ: цех не принял акт: ' + put.out.split('\n')[0]); process.exit(2); }
  const deadline = Date.now() + (timeoutMs || 240000);
  while (Date.now() < deadline) {
    const takenNow = tool('share.js', ['take', '--box', 'office-parse', '--worker', ROLE + '-parse']);
    const line = (takenNow.out || '').split('\n').filter(Boolean).pop() || '';
    if (line && /result-|failed-/.test(line)) {
      let j = null;
      try { j = JSON.parse(line); } catch (e) { j = null; }
      if (j && j.path) {
        let parsed = null;
        try { parsed = readJson(path.resolve(ROOT, j.path)); } catch (e) { parsed = null; }
        if (parsed && parsed.ok && (parsed.positions || []).length) return parsed.positions.map((p) => ({ name: p.name, qty: Number(p.qty || 1), unit: p.unit || 'шт' }));
        console.log('ОТКАЗ: цех не разобрал акт: ' + (parsed && (parsed.why || 'позиций нет')));
        process.exit(5);
      }
    }
    sleep(2000);
  }
  console.log('ОТКАЗ: цех не ответил за отведённое время');
  process.exit(5);
}

// акт ищем по номеру запроса, а не по угаданному имени файла
function findAct(requestId) {
  if (!fs.existsSync(FILES)) return '';
  const direct = path.join(FILES, 'act_' + requestId + '.json');
  if (fs.existsSync(direct)) return direct;
  const list = fs.readdirSync(FILES).filter((x) => /^act.*\.json$/.test(x));
  for (const name of list) {
    try {
      const text = String(readJson(path.join(FILES, name)).text || '');
      if (requestId && text.includes(requestId)) return path.join(FILES, name);
    } catch (e) { /* не акт */ }
  }
  return list.length === 1 ? path.join(FILES, list[0]) : '';
}
function sha(p) { return require('crypto').createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

// реквизиты для шапки сметы берём из текста акта: номер, дату, объект
function actInfo(requestId) {
  const info = { act_no: '', act_date: '', object: '' };
  const p = findAct(requestId);
  if (!p || !/\.json$/i.test(p)) return info;
  let text = '';
  try { text = String(readJson(p).text || ''); } catch (e) { return info; }
  const m = text.match(/Акт[^\n]*?№\s*([^\s,;]+)(?:\s+от\s+(\d{1,2}\.\d{1,2}\.\d{4}))?/i);
  if (m) { info.act_no = m[1]; info.act_date = m[2] || ''; }
  const o = text.match(/Объект:\s*(.+)/i);
  if (o) info.object = o[1].trim();
  return info;
}

// настоящая смета в xlsx по эталонному шаблону: материал — розница закупщика,
// ФОТ — по ставкам из rates.json, ПНР добавляет сборщик при K > 3,5
function buildOfficeEstimate(req) {
  const info = actInfo(req.request_id);
  const spec = {
    request_id: req.request_id,
    object: info.object,
    customer: req.client || '',
    contact: '',
    phone: '',
    contractor: '',
    act_no: info.act_no,
    act_date: info.act_date,
    date: new Date().toLocaleDateString('ru-RU'),
    transport: 800,
    items: (req.positions || []).map((p) => ({
      name: p.name, unit: p.unit || 'шт.', qty: Number(p.qty || 1), material: Number(p.retail || 0),
    })),
  };
  fs.mkdirSync(FILES, { recursive: true });
  const file = path.join(FILES, 'Смета ' + req.request_id + '.xlsx');
  const calc = smetaBuild.buildSmeta(spec, file);
  return { file, calc };
}

// ── прайсы поставщиков (детерминированные; заказные позиции отдельно) ────────
const SUP_A = {
  'кабель кспв 2х0,5': { retail: 9.79, lead: 0 },
  'гофра пвх 16': { retail: 26.38, lead: 0 },
  'датчик протечки воды': { retail: 1180, lead: 0 },
};
const SUP_B = {
  'кабель кспв 2х0,5': { retail: 14.64, personal: 14.64, lead: 0 },
  'гофра пвх 16': { retail: 28.67, personal: 19.40, lead: 2 },
};
const CUSTOM = {
  'шкаф уличный': { retail: 15500, lead: 5, note: 'заказная позиция, срок поставки 5 дней' },
};
const key = (s) => String(s).toLowerCase().replace(/^[-–—•\s]+/, '').replace(/\s+/g, ' ').trim();
const money = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

// ── разбор акта ────────────────────────────────────────────────────────────
function parseAct(text) {
  const items = [];
  for (const line of String(text).split('\n')) {
    const m = line.trim().match(/^\d+\.\s*(.+?)\s*[—–-]\s*([\d]+(?:[.,]\d+)?)\s*(м|шт|компл|уп)\.?/i);
    if (!m) continue;
    items.push({ name: m[1].trim(), qty: Number(m[2].replace(',', '.')), unit: m[3].toLowerCase() });
  }
  return items;
}

// ── поставщики ─────────────────────────────────────────────────────────────
function supplierRun(box, table, supplierName, apiName) {
  const taken = take(box);
  if (!taken) { console.log(supplierName + ': нечего взять'); process.exit(2); }
  const req = readJson(taken.path);

  // живой режим: спрашиваем настоящий API через наш проверенный узел
  if (process.env.OFFICE_LIVE === '1' && apiName) {
    const idx = process.env.RS_INDEX || path.join(HUB, 'sup_b_index.json');
    const live = suppliers.quote(apiName, req.items || [], fs.existsSync(idx) ? { index: idx } : {});
    if (live.ok) {
      const positions = (live.positions || []).map((p) => ({
        name: p.name, qty: Number(p.qty || 1), unit: p.unit || 'шт',
        retail: Number(p.retail), our: Number(p.our), our_source: p.our_source || '',
        lead_time: Number(p.lead_time || 0), product: p.product || '', link: p.link || '',
      }));
      const missing = (live.missing || []).map((m) => ({ name: m.name, why: m.why }));
      const out = writeFile('supplier_result_' + supplierName + '.json', {
        supplier: supplierName, request_id: req.request_id, mode: live.mode,
        positions, missing,
      });
      reply(taken, 'buyer', out, 'supplier_result_' + supplierName + '.json');
      closeTask();
      console.log(supplierName + ': живой API, дал ' + positions.length + ' позиций, нет ' + missing.length);
      return;
    }
    console.log(supplierName + ': живой API не ответил (' + live.why + '), беру местный прайс');
  }

  const positions = [];
  const missing = [];
  for (const it of req.items || []) {
    const row = table[key(it.name)];
    if (!row) { missing.push({ name: it.name, why: 'нет в прайсе поставщика' }); continue; }
    positions.push({
      name: it.name, qty: Number(it.qty || 1), unit: it.unit || 'шт',
      retail: money(row.retail), our: money(row.personal != null ? row.personal : row.retail * 0.9),
      our_source: row.personal != null ? 'Personal_w_VAT (наша закупка)' : 'формула: розница − 10 %',
      lead_time: Number(row.lead || 0),
    });
  }
  const out = writeFile('supplier_result_' + supplierName + '.json', { supplier: supplierName, request_id: req.request_id, positions, missing });
  reply(taken, 'buyer', out, 'supplier_result_' + supplierName + '.json');
  closeTask();
  console.log(supplierName + ': дал ' + positions.length + ' позиций, нет ' + missing.length);
}

// ── главный распорядитель ролей ────────────────────────────────────────────
const steps = {
  bitrix() {
    const taken = take('bitrix');
    if (!taken) { console.log('Bitrix: нет запроса'); process.exit(2); }
    const raw = readJson(taken.path);
    const actFile = path.resolve(ROOT, raw.act);
    const request = {
      request_id: raw.request_id, client: raw.client, note: raw.note || 'нужно КП и смета',
      act: { file: raw.act, sha256: sha(actFile) },
      created_at: new Date().toISOString(),
    };
    const out = writeFile('work_order_' + request.request_id + '.json', request);
    reply(taken, 'manager', out, 'work_order.json');
    closeTask();
    addTask('estimator', ['manage'], 'акт: выдать задание сметчику');
    console.log('Bitrix: принял ' + request.request_id + ' для «' + request.client + '», передал менеджеру');
  },

  manager() {
    const taken = take('manager');
    if (!taken) { console.log('менеджеру нечего взять'); process.exit(2); }
    const req = readJson(taken.path);
    if (STEP === 'review') {
      // проверка пакета: арифметика, акт, опись, подтверждение человека
      const pkg = req;
      const remarks = [];
      const smeta = readJson(path.resolve(ROOT, pkg.docs.find((d) => d.role === 'smeta').file));
      const kp = readJson(path.resolve(ROOT, pkg.docs.find((d) => d.role === 'kp').file));
      for (const p of smeta.positions) {
        if (Math.abs(p.client - p.retail * 1.1) > 0.02) remarks.push('цена заказчику не равна рознице × 1,1: ' + p.name);
      }
      if (Math.abs(kp.totals.client - smeta.totals.client) > 0.05) remarks.push('итог КП не совпал со сметой');
      // акт сверяем по позициям, которые сметчик получил из цеха: docx/pdf в JSON не читаются
      const reqFile = path.join(FILES, 'price_request_' + pkg.request_id + '.json');
      const actCount = fs.existsSync(reqFile) ? ((readJson(reqFile).items || []).length) : 0;
      if (!actCount) remarks.push('акт к пакету не приложен — сверить не с чем');
      else if (actCount !== smeta.positions.length) remarks.push('в смете ' + smeta.positions.length + ' позиций, а в акте ' + actCount);
      const hasInv = (pkg.docs || []).some((d) => d.role === 'inventory');
      if (!hasInv) remarks.push('нет описи пакета (egress.inventory/1)');
      if (!pkg.flow) remarks.push('в пакете нет сертификата (flow)');
      // подтверждение человека — на конкретный запрос, а не «вообще»
      const humanFile = path.join(HUB, 'human_ok_' + pkg.request_id + '.json');
      const humanDoc = fs.existsSync(path.join(HUB, 'human_ok.json')) ? readJson(path.join(HUB, 'human_ok.json')) : null;
      const humanOk = fs.existsSync(humanFile) || Boolean(humanDoc && String(humanDoc.request || '') === String(pkg.request_id));
      if (!humanOk) remarks.push('нет подтверждения человека на выпуск');
      if (remarks.length) {
        const out = writeFile('remarks_' + pkg.request_id + '.json', { request_id: pkg.request_id, remarks });
        reply(taken, 'est', out, 'remarks.json');
        closeTask();
        addTask('estimator', ['estimate'], 'исправить смету по замечаниям');
        console.log('менеджер: вернул сметчику, замечаний ' + remarks.length + ' — ' + remarks.join('; '));
        return;
      }
      // подтверждение есть: проверяем сертификат сметчика, опись и выпускаем тот же поток
      const flow = String(pkg.flow || '');
      const certFile = path.join(process.env.EGRESSGATE_CERTS || path.join(HUB, 'certs'), flow + '.json');
      const certData = fs.existsSync(certFile) ? readJson(certFile) : null;
      if (!certData || certData.verdict !== 'пройдено') {
        const out = writeFile('remarks_' + pkg.request_id + '.json', { request_id: pkg.request_id, remarks: ['сертификат не пройден или не найден (flow ' + (flow || '—') + ')'] });
        reply(taken, 'est', out, 'remarks.json');
        closeTask();
        console.log('менеджер: сертификат не пройден, вернул сметчику');
        return;
      }
      const invDoc = (pkg.docs || []).find((d) => d.role === 'inventory');
      const invCheck = tool('inventory.js', ['verify', invDoc.file, '--dir', FILES]);
      if (invCheck.code !== 0) {
        const out = writeFile('remarks_' + pkg.request_id + '.json', { request_id: pkg.request_id, remarks: ['опись не сходится: ' + invCheck.out.split('\n')[0]] });
        reply(taken, 'est', out, 'remarks.json');
        closeTask();
        console.log('менеджер: опись не сходится, вернул сметчику');
        return;
      }
      const send = tool('firewall.js', ['send', flow]);
      if (send.code !== 0) {
        const out = writeFile('remarks_' + pkg.request_id + '.json', { request_id: pkg.request_id, remarks: ['шлюз не выпустил пакет: код ' + send.code + ' — ' + send.out.split('\n')[0]] });
        reply(taken, 'est', out, 'remarks.json');
        closeTask();
        console.log('менеджер: шлюз не выпустил (код ' + send.code + '), вернул сметчику');
        return;
      }
      const printOrder = writeFile('print_order_' + pkg.request_id + '.json', {
        request_id: pkg.request_id, client: pkg.client, flow, docs: pkg.docs,
      });
      reply(taken, 'print', printOrder, 'print_order.json');
      closeTask();
      addTask('parser', ['print'], 'распознать пакет для печати');
      console.log('менеджер: проверка пройдена (сертификат ' + certData.verdict + ', опись ok, отправка 0), пакет на печать');
      return;
    }
    // выдача задания сметчику
    const order = {
      request_id: req.request_id, client: req.client, act: req.act, need: 'смета, КП заказчику, внутренняя смета',
      from: 'manager',
    };
    const out = writeFile('estimate_order_' + req.request_id + '.json', order);
    reply(taken, 'est', out, 'estimate_order.json');
    closeTask();
    addTask('estimator', ['estimate', 'parse_act'], 'разобрать акт дефектации');
    console.log('менеджер: создал задачу сметчику по ' + req.request_id + ' (акт ' + req.act.file + ')');
  },

  estimator() {
    const taken = take('est');
    if (!taken) { console.log('сметчику нечего взять'); process.exit(2); }
    const doc = readJson(taken.path);

    if (STEP === 'parse') {
      const actFile = path.resolve(ROOT, doc.act.file);
      // текстовый акт разбираем на месте; PDF/DOCX — отдаём в цех ASUS
      const items = /\.json$/i.test(actFile) ? parseAct(readJson(actFile).text) : workshopParse(actFile);
      if (!items.length) { console.log('ОТКАЗ: акт не разобрался'); process.exit(2); }
      const req = writeFile('price_request_' + doc.request_id + '.json', { request_id: doc.request_id, items });
      reply(taken, 'buyer', req, 'price_request.json');
      closeTask();
      addTask('buyer', ['price_lookup'], 'собрать цены у поставщиков');
      console.log('сметчик: разобрал акт, позиций ' + items.length + ', запросил цены у закупщика');
      return;
    }

    if (STEP === 'compose') {
      const prices = doc;
      const cost = (p) => Number(p.retail);
      const smeta = { doc: 'estimate', title: 'Смета по акту ' + prices.request_id, request_id: prices.request_id, positions: [], totals: { retail: 0, client: 0 } };
      const internal = { doc: 'internal_estimate', title: 'Внутренняя смета ' + prices.request_id, request_id: prices.request_id, positions: [], totals: { retail: 0, our: 0, discount: 0 } };
      const kp = { doc: 'kp', title: 'КП заказчику ' + prices.request_id, request_id: prices.request_id, client_name: prices.client, positions: [], totals: { client: 0 } };
      for (const p of prices.positions) {
        const retail = money(cost(p));
        const client = money(retail * 1.1);
        smeta.positions.push({ name: p.name, unit: p.unit, qty: p.qty, retail, client, sum_client: money(client * p.qty), supplier: p.supplier, lead_time: p.lead_time || 0 });
        smeta.totals.retail = money(smeta.totals.retail + retail * p.qty);
        smeta.totals.client = money(smeta.totals.client + client * p.qty);
        internal.positions.push({ name: p.name, qty: p.qty, retail, our: money(p.our), our_source: p.our_source, sum_our: money(p.our * p.qty), supplier: p.supplier });
        internal.totals.retail = money(internal.totals.retail + retail * p.qty);
        internal.totals.our = money(internal.totals.our + p.our * p.qty);
        kp.positions.push({ name: p.name, unit: p.unit, qty: p.qty, client, sum: money(client * p.qty), lead_time: p.lead_time || 0 });
        kp.totals.client = money(kp.totals.client + client * p.qty);
      }
      if (!smeta.positions.length) {
        // цены не нашлись ни у одного поставщика: пустой документ заказчику не собираем
        console.log('ОТКАЗ: ни одна позиция не нашлась — смету не собираю');
        process.exit(5);
      }
      internal.totals.discount = money(internal.totals.retail - internal.totals.our);
      const smetaFile = writeFile('smeta_' + prices.request_id + '.json', smeta);
      const sig = tool('sign.js', ['sign', smetaFile, '--as', ROLE]);
      if (sig.code !== 0) { console.log('ОТКАЗ: смету не подписал: ' + sig.out.split('\n')[0]); process.exit(sig.code || 10); }
      const internalFile = writeFile('internal_' + prices.request_id + '.json', internal);
      const kpFile = writeFile('kp_' + prices.request_id + '.json', kp);
      // настоящий xlsx по шаблону — заказчику и на печать; JSON-смета остаётся для сверки
      let smetaXlsx = null;
      try {
        smetaXlsx = buildOfficeEstimate(prices);
      } catch (e) {
        console.log('ОТКАЗ: xlsx по шаблону не собрался: ' + e.message);
        process.exit(5);
      }
      const actPath = findAct(prices.request_id);
      const pkg = {
        request_id: prices.request_id, client: prices.client,
        act: fs.existsSync(actPath) ? actPath : '',
        docs: [
          { role: 'smeta', file: smetaFile, sha256: sha(smetaFile) },
          { role: 'internal', file: internalFile, sha256: sha(internalFile) },
          { role: 'kp', file: kpFile, sha256: sha(kpFile) },
          { role: 'smeta_xlsx', file: smetaXlsx.file, sha256: sha(smetaXlsx.file) },
        ],
        totals: { client: smeta.totals.client, our: internal.totals.our },
        comments: prices.comments || [],
      };
      const out = writeFile('package_' + prices.request_id + '.json', pkg);
      reply(taken, 'manager', out, 'package.json');
      closeTask();
      addTask('estimator', ['manage'], 'проверить смету и акт');
      console.log('сметчик: собрал смету (' + smeta.positions.length + ' поз., заказчику ' + smeta.totals.client + ' ₽), внутреннюю, КП и xlsx по шаблону (договор ' + smetaXlsx.calc.contract + ' ₽, K ' + smetaXlsx.calc.k + (smetaXlsx.calc.pnr ? ', с ПНР' : '') + ')');
      return;
    }

    if (STEP === 'fix') {
      // замечания менеджера: добавляем опись пакета (сертификат + inventory), отправляем снова
      const remarks = doc;
      // если не хватает только подтверждения человека — не пересылаем, пока его не будет
      const onlyHuman = (remarks.remarks || []).length > 0
        && (remarks.remarks || []).every((r) => /подтверждени/i.test(r))
        && !fs.existsSync(path.join(HUB, 'human_ok.json'));
      if (onlyHuman) {
        closeTask();
        console.log('сметчик: пакет готов, жду подтверждения человека (approve.js)');
        return;
      }
      const pkgFile = path.join(FILES, 'package_' + remarks.request_id + '.json');
      const pkg = readJson(pkgFile);
      const smetaFile = pkg.docs.find((d) => d.role === 'smeta').file;
      const open = tool('firewall.js', ['open', 'Смета по акту ' + remarks.request_id]);
      const flow = (open.out.match(/соединение (f\d+)/) || [])[1];
      const cert = tool('firewall.js', ['certify', flow, smetaFile]);
      const invFile = path.join(FILES, 'inventory_' + remarks.request_id + '.json');
      const inv = tool('inventory.js', ['make', '--flow', flow, '--out', invFile]);
      if (!fs.existsSync(invFile)) { console.log('ОТКАЗ: опись не собралась: ' + inv.out.split('\n')[0]); process.exit(5); }
      pkg.docs = pkg.docs.filter((d) => d.role !== 'inventory').concat([{ role: 'inventory', file: invFile, sha256: sha(invFile) }]);
      pkg.flow = flow;
      const out = writeFile('package2_' + remarks.request_id + '.json', pkg);
      reply(taken, 'manager', out, 'package.json');
      closeTask();
      addTask('estimator', ['manage'], 'проверить смету и отправить на печать');
      console.log('сметчик: исправил по замечаниям (' + remarks.remarks.length + '), добавил опись, отправил менеджеру');
      return;
    }

    console.log('сметчик: неизвестный шаг ' + STEP);
    process.exit(2);
  },

  buyer() {
    const taken = take('buyer');
    if (!taken) { console.log('закупщику нечего взять'); process.exit(2); }
    const doc = readJson(taken.path);

    if (STEP === 'request') {
      const req = { request_id: doc.request_id, items: doc.items };
      const f1 = writeFile('to_sup_a.json', req);
      const f2 = writeFile('to_sup_b.json', req);
      reply(taken, 'sup-a', f1, 'supplier_request.json');
      const r2 = tool('share.js', ['put', '--to', 'sup-b', '--kind', 'supplier_request', '--file', f2, '--from', ROLE, '--name', 'supplier_request.json']);
      if (r2.code !== 0) { console.log('ОТКАЗ: не смог запросить поставщика B: ' + r2.out.split('\n')[0]); process.exit(2); }
      // ответы поставщиков собираем сами: ждём оба, потом сводим
      closeTask();
      addTask('buyer', ['price_lookup'], 'свести цены поставщиков');
      console.log('закупщик: разослал запрос двум поставщикам, позиций ' + doc.items.length);
      return;
    }

    if (STEP === 'aggregate') {
      // 1. что уже дали поставщики с API (вчерашние ответы берём из кэша)
      const rid = doc.request_id || '';
      const cacheFile = path.join(FILES, 'supplier_cache_' + rid + '.json');
      const cache = fs.existsSync(cacheFile) ? readJson(cacheFile) : { suppliers: {} };
      const results = [];
      for (const name of Object.keys(cache.suppliers || {})) {
        const saved = cache.suppliers[name];
        if (saved && Array.isArray(saved.positions)) results.push({ supplier: name, positions: saved.positions, missing: saved.missing || [] });
      }
      if (doc && doc.supplier && doc.supplier !== 'человек' && !results.some((r) => r.supplier === doc.supplier)) results.push(doc);
      const hasDecisions = fs.existsSync(path.join(FILES, 'decisions_' + rid + '.json'));
      // ждём новых ответов только если кэша мало и человек ещё ничего не решил
      const deadline = (hasDecisions || results.length >= 2) ? Date.now() : Date.now() + 30000;
      while (results.length < 2 && Date.now() < deadline) {
        const takenNow = tool('share.js', ['take', '--box', 'buyer', '--worker', ROLE]);
        const line = (takenNow.out || '').split('\n').filter(Boolean).pop() || '';
        if (!line || /нет файлов/.test(line)) { sleep(1000); continue; }
        let j = null;
        try { j = JSON.parse(line); } catch (e) { j = null; }
        if (!j || !j.path) { sleep(500); continue; }
        let r = null;
        try { r = readJson(path.resolve(ROOT, j.path)); } catch (e) { r = null; }
        if (r && r.supplier && !results.some((x) => x.supplier === r.supplier)) results.push(r);
      }
      // сохраняем ответы: следующий свод возьмёт их без ожидания
      const fresh = { suppliers: { ...(cache.suppliers || {}) } };
      for (const r of results) fresh.suppliers[r.supplier] = { positions: r.positions || [], missing: r.missing || [], at: new Date().toISOString() };
      fs.writeFileSync(cacheFile, JSON.stringify(fresh, null, 1), 'utf8');

      // 2. позиции из запроса сметчика — по ним и сверяем, что закрыто
      let items = [];
      const reqFile = path.join(FILES, 'price_request_' + (doc.request_id || '') + '.json');
      if (fs.existsSync(reqFile)) items = readJson(reqFile).items || [];
      if (!items.length) {
        const seen = {};
        for (const r of results) for (const p of r.positions || []) seen[p.name] = { name: p.name, qty: p.qty };
        items = Object.values(seen);
      }

      const byItem = {};
      const comments = [];
      for (const r of results) {
        for (const p of r.positions || []) {
          const k = key(p.name);
          const cur = byItem[k];
          if (!cur || p.retail < cur.retail) {
            byItem[k] = { name: p.name, qty: p.qty, unit: p.unit, retail: p.retail, our: p.our, our_source: p.our_source, supplier: r.supplier, lead_time: p.lead_time || 0 };
          }
        }
        for (const m of r.missing || []) {
          const custom = CUSTOM[key(m.name)];
          if (custom) {
            const line = m.name + ': ' + custom.note;
            if (!comments.includes(line)) comments.push(line);
            byItem[key(m.name)] = { name: m.name, qty: 1, unit: 'шт', retail: money(custom.retail), our: money(custom.retail * 0.9), our_source: 'формула: розница − 10 %', supplier: 'заказ', lead_time: custom.lead || 0 };
          }
        }
      }

      // 3. что человек уже посмотрел глазами
      const list = JSON.parse(fs.readFileSync(path.join(__dirname, 'suppliers.json'), 'utf8'));
      const decFile = path.join(FILES, 'decisions_' + (doc.request_id || '') + '.json');
      const decisions = fs.existsSync(decFile) ? (readJson(decFile).picks || []) : [];
      for (const d of decisions) {
        const k = key(d.item);
        if (byItem[k]) continue;
        byItem[k] = {
          name: d.item, qty: Number(d.qty || 1), unit: d.unit || 'шт',
          retail: Number(d.retail), our: Number(d.our || d.retail * 0.9),
          our_source: d.our ? 'решено человеком' : 'формула: розница − 10 %',
          supplier: (list.suppliers[d.supplier] || {}).name || d.supplier, lead_time: Number(d.lead_time || 0),
          link: d.link || '', eyes: true,
        };
      }

      // 4. считается закрытым: есть цена с API, заказная строка или решение человека
      const open = items.filter((it) => !byItem[key(it.name)]);
      if (open.length) {
        // глазками: человеку — лист со ссылками по списку поставщиков
        const sheet = {
          request_id: doc.request_id, at: new Date().toISOString(),
          why: 'нет уверенной цены: нужно посмотреть глазами и подтвердить',
          items: open.map((it) => ({
            name: it.name, qty: it.qty, unit: it.unit,
            seen: results.map((r) => ({ supplier: r.supplier, why: (r.missing || []).find((m) => key(m.name) === key(it.name))?.why || 'нет цены' })),
            links: list.order.map((id) => {
              const s = list.suppliers[id];
              if (!s || s.adapter) return null;
              const q = String(it.name).replace(/^[-–—\s]+/, '').replace(/\(с\/н[^)]*\)/gi, '').replace(/\s+/g, ' ').trim();
              return { supplier: s.name, url: s.search.replace('{q}', encodeURIComponent(q)), hint: s.hint };
            }).filter(Boolean),
          })),
        };
        const sheetFile = writeFile('check_' + doc.request_id + '.json', sheet);
        const msg = writeFile('eyes_' + doc.request_id + '.json', {
          request_id: doc.request_id, needs_eyes: open.map((i) => i.name),
          sheet: sheetFile,
          how: 'node examples/office/review.js --hub <хаб> --id ' + doc.request_id + ' --item "<позиция>" --supplier <id> --retail <цена> [--our <наша>] [--link <url>]',
        });
        const put = tool('share.js', ['put', '--to', 'owner', '--kind', 'needs_eyes', '--file', msg, '--from', ROLE, '--name', 'eyes_' + doc.request_id + '.json']);
        tool('share.js', ['done', taken.id, '--to', 'owner', '--result', msg, '--name', 'eyes_' + doc.request_id + '.json']);
        closeTask();
        console.log('закупщик: нужно посмотреть глазами — ' + open.length + ' поз., лист ' + path.basename(sheetFile));
        return;
      }

      const positions = Object.values(byItem);
      const out = writeFile('prices_' + doc.request_id + '.json', {
        request_id: doc.request_id, client: doc.client, positions, comments,
        best: positions.map((p) => p.name + ' — ' + p.supplier).join('; '),
      });
      reply(taken, 'est', out, 'prices.json');
      closeTask();
      addTask('estimator', ['estimate'], 'собрать смету и КП по акту');
      console.log('закупщик: свёл цены (' + positions.length + ' поз.), лучший по каждой: ' + out.split('\\').pop());
      return;
    }


    console.log('закупщик: неизвестный шаг ' + STEP);
    process.exit(2);
  },

  'sup-a'() { supplierRun('sup-a', SUP_A, 'Поставщик A', 'sup-a'); },
  'sup-b'() { supplierRun('sup-b', SUP_B, 'Поставщик B', 'sup-b'); },

  print() {
    const taken = take('print');
    if (!taken) { console.log('принтеру нечего взять'); process.exit(2); }
    const order = readJson(taken.path);
    const printed = order.docs.map((d) => ({ role: d.role, file: path.basename(d.file), sha256: d.sha256 }));
    const rec = writeFile('print_record_' + order.request_id + '.json', {
      request_id: order.request_id, printer: 'virtual-office-printer', at: new Date().toISOString(),
      pages: printed.length, printed,
    });
    const out = writeFile('to_director_' + order.request_id + '.json', { request_id: order.request_id, order, print: rec, print_sha256: sha(rec) });
    reply(taken, 'director', out, 'to_director.json');
    closeTask();
    addTask('estimator', ['sign_approve'], 'подписать смету и КП');
    console.log('принтер: напечатал ' + printed.length + ' документа(ов), передал директору');
  },

  director() {
    const taken = take('director');
    if (!taken) { console.log('директору нечего подписать'); process.exit(2); }
    const doc = readJson(taken.path);
    const sign = writeFile('director_sign_' + doc.request_id + '.json', {
      request_id: doc.request_id, director: 'директор (эмуляция)', at: new Date().toISOString(),
      signed: doc.print_sha256, note: 'подпись на бумаге; в тесте фиксируем факт',
    });
    const out = writeFile('to_scan_' + doc.request_id + '.json', { request_id: doc.request_id, sign, sign_sha256: sha(sign) });
    reply(taken, 'scan', out, 'to_scan.json');
    closeTask();
    addTask('parser', ['scan'], 'сканировать подписанный пакет');
    console.log('директор: подписал пакет (факт подписи зафиксирован)');
  },

  scan() {
    const taken = take('scan');
    if (!taken) { console.log('сканеру нечего сканировать'); process.exit(2); }
    const doc = readJson(taken.path);
    const scan = writeFile('scan_' + doc.request_id + '.json', {
      request_id: doc.request_id, scanner: 'virtual-office-scanner', at: new Date().toISOString(),
      scanned: doc.sign_sha256, format: 'pdf/a', note: 'скан подписанного пакета (эмуляция)',
    });
    const out = writeFile('to_mail_' + doc.request_id + '.json', { request_id: doc.request_id, scan, scan_sha256: sha(scan) });
    reply(taken, 'mail', out, 'to_mail.json');
    closeTask();
    addTask('estimator', ['send_mail'], 'отправить смету заказчику');
    console.log('сканер: скан подписанного пакета готов');
  },

  mail() {
    const taken = take('mail');
    if (!taken) { console.log('почте нечего отправлять'); process.exit(2); }
    const doc = readJson(taken.path);
    const msg = writeFile('mail_' + doc.request_id + '.json', {
      request_id: doc.request_id, to: 'client@example.invalid', from: 'office@example.invalid',
      subject: 'Смета и КП по ' + doc.request_id, message_id: '<' + doc.request_id + '@office.local>',
      attachment_sha256: doc.scan_sha256, at: new Date().toISOString(), sent: true,
    });
    reply(taken, 'archive', msg, 'mail.json');
    closeTask();
    console.log('почта: письмо «отправлено» заказчику, message-id ' + doc.request_id);
  },
};

const fn = steps[ROLE];
if (!fn) { console.log('неизвестная роль ' + ROLE); process.exit(2); }
fn();
