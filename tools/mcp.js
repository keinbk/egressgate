// MCP-сервер: EgressGate как инструмент для любого агента.
//
//   node tools/mcp.js          запускается клиентом (Claude Desktop, Cursor, свой агент)
//
// Протокол: JSON-RPC 2.0 по stdio, сообщения через перевод строки (MCP 2025-06-18).
// Наружу отдаём пять инструментов:
//   certify   проверить файл и получить подписанный сертификат
//   gate      попробовать выпустить артефакт: отказ с причиной, а не тихий дроп
//   sign      подписать файл удостоверением с правом sign:estimates
//   seal      запечатать файл под получателя (шифрование + подпись)
//   identity  состояние удостоверения: права, срок, отзыв
//
// Пример подключения в конфиге клиента:
//   { "mcpServers": { "egressgate": { "command": "node",
//       "args": ["/путь/к/egressgate/tools/mcp.js"] } } }

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CERTS = process.env.EGRESSGATE_CERTS ? String(process.env.EGRESSGATE_CERTS) : path.join(ROOT, 'certs');

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

// ---- инструменты ----

function toolCertify(args) {
  const file = String(args.file || '');
  if (!file) return { ok: false, error: 'нужен файл' };
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(abs)) return { ok: false, error: 'файла нет: ' + file };

  const task = String(args.task || path.basename(abs));
  const to = String(args.to || '');
  const open = run([path.join('tools', 'firewall.js'), 'open', task]);
  const flowId = (open.out.match(/соединение (\w+) открыто/) || [])[1];
  // Код выхода open обязателен: deny (8) и ожидание подтверждения (7) тоже
  // печатают строку «соединение открыто», но продолжать certify нельзя (аудит 0.79.0).
  if (open.code !== 0) {
    const line = (open.out.split('\n').find((l) => /ОТКАЗ|СТОП|нужно подтверждение|политика/i.test(l)) || open.out.split('\n')[0] || 'код ' + open.code).trim();
    return { ok: false, ...(flowId ? { id: flowId } : {}), error: 'соединение не открыто: ' + line.slice(0, 160), code: open.code };
  }
  if (!flowId) return { ok: false, error: 'не удалось открыть соединение: ' + open.out.slice(0, 100) };

  // критичные маршруты требуют снимок контекста: собираем его здесь же, без ручного шага
  let ctxArgs = [];
  if (String(args.context || '')) {
    ctxArgs = ['--context', String(args.context)];
  } else {
    const asm = run([path.join('tools', 'context.js'), 'assemble', task]);
    const snapId = (asm.out.match(/ctx-[\w-]+/) || [])[0];
    if (snapId) ctxArgs = ['--context', snapId];
  }
  const cert = run([path.join('tools', 'firewall.js'), 'certify', flowId, abs].concat(ctxArgs, to ? ['--to', to] : []));
  let data = null;
  const certFile = path.join(CERTS, flowId + '.json');
  if (fs.existsSync(certFile)) {
    try { data = JSON.parse(fs.readFileSync(certFile, 'utf8')); } catch (e) {}
  }
  return {
    ok: cert.code === 0,
    id: flowId,
    verdict: data ? data.verdict : 'не выдан',
    hash: data ? data.hash : '',
    signed: Boolean(data && data.signature),
    checks: data ? data.checks : [],
    certificate: path.relative(ROOT, certFile),
    reason: cert.out.split('\n')[0],
  };
}

function toolGate(args) {
  const id = String(args.id || '');
  if (!id) return { ok: false, error: 'нужен id сертификата' };
  const to = String(args.to || '');
  const r = run([path.join('tools', 'firewall.js'), 'send', id].concat(to ? ['--to', to] : []));
  const allowed = r.code === 0;
  // неизвестное соединение — это тот же отказ «нет сертификата», только с кодом 1
  const code = r.code === 1 ? 4 : r.code;
  const reasons = {
    4: 'сертификата нет — сначала certify',
    5: 'сертификат просрочен или файл изменился',
    6: 'подпись не сходится — сертификат подделан',
    7: 'нужно подтверждение владельца',
    8: 'действие запрещено навсегда',
    9: 'локальный режим — связи с сервисом управления нет',
    15: 'получатель не совпадает с сертификатом',
    16: 'не удалось передать проверенную копию адаптеру',
  };
  return { ok: allowed, allowed, id, code, reason: allowed ? 'выпущено' : (reasons[code] || r.out.split('\n')[0]) };
}

function toolSign(args) {
  const file = String(args.file || '');
  const as = String(args.as || '');
  if (!file || !as) return { ok: false, error: 'нужны file и as (id с правом sign:estimates)' };
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!fs.existsSync(abs)) return { ok: false, error: 'файла нет: ' + file };
  const r = run([path.join('tools', 'sign.js'), 'sign', abs, '--as', as]);
  return { ok: r.code === 0, as, file: path.basename(abs), reason: r.out.split('\n')[0] };
}

function toolSeal(args) {
  const file = String(args.file || '');
  const to = String(args.to || '');
  if (!file || !to) return { ok: false, error: 'нужны файл и получатель' };
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
  const cli = [path.join('tools', 'seal.js'), 'seal', abs, '--to', to];
  if (args.from) cli.push('--from', String(args.from));
  const r = run(cli);
  return { ok: r.code === 0, envelope: abs + '.sealed', reason: r.out.split('\n')[0] };
}

function toolIdentity(args) {
  const id = String(args.id || '');
  if (!id) return { ok: false, error: 'нужен id' };
  const r = run([path.join('tools', 'identity.js'), 'show', id]);
  return { ok: r.code === 0, valid: r.code === 0, id, detail: r.out.split('\n').join(' · ') };
}

function toolRemember(args) {
  const cli = [path.join('tools', 'remember.js'), 'add', '--json'];
  if (args.title) cli.push('--title', String(args.title));
  if (args.text) cli.push('--text', String(args.text));
  if (args.source) cli.push('--source', String(args.source));
  if (args.by) cli.push('--by', String(args.by));
  if (args.tags) cli.push('--tags', Array.isArray(args.tags) ? args.tags.join(',') : String(args.tags));
  if (args.route) cli.push('--route', String(args.route));
  if (args.mask) cli.push('--mask', String(args.mask));
  if (args.valid_until) cli.push('--valid-until', String(args.valid_until));
  const r = run(cli);
  try {
    const data = JSON.parse(r.out);
    if (r.code !== 0) return { ...data, ok: false, code: data.code || r.code, error: data.error || r.out.slice(0, 200) };
    return data;
  } catch (e) {
    return { ok: false, code: r.code, error: (r.out || 'remember не ответил').slice(0, 200) };
  }
}

const TOOLS = [
  {
    name: 'certify',
    title: 'Сертифицировать файл',
    description: 'Проверяет файл (существует, хеш, содержимое) и выдаёт подписанный сертификат со сроком. Без сертификата артефакт нельзя выпустить.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'путь к файлу' },
        task: { type: 'string', description: 'что это за работа (для журнала)' },
        to: { type: 'string', description: 'id получателя (фиксируется до проверок; send должен назвать того же)' },
      },
      required: ['file'],
    },
  },
  {
    name: 'gate',
    title: 'Выпустить артефакт',
    description: 'Проверяет сертификат и выпускает артефакт. Отказ всегда с причиной: нет сертификата, просрочен, файл изменился, подпись не сходится.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id сертификата из certify' },
        to: { type: 'string', description: 'id получателя; должен совпасть с получателем в сертификате (код 15)' },
      },
      required: ['id'],
    },
  },
  {
    name: 'sign',
    title: 'Подписать файл',
    description: 'Подписывает файл удостоверением с правом sign:estimates. Смета без такой подписи не выпускается (код 10).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'путь к файлу' },
        as: { type: 'string', description: 'id сотрудника с правом sign:estimates' },
      },
      required: ['file', 'as'],
    },
  },
  {
    name: 'seal',
    title: 'Запечатать файл',
    description: 'Шифрует файл под получателя и подписывает отправителем. Конверт можно отправить любым каналом — прочитает только получатель.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        to: { type: 'string', description: 'id получателя' },
        from: { type: 'string', description: 'id отправителя (необязательно)' },
      },
      required: ['file', 'to'],
    },
  },
  {
    name: 'identity',
    title: 'Состояние удостоверения',
    description: 'Показывает права, срок и отзыв удостоверения участника.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'remember',
    title: 'Запомнить важное',
    description: 'Сохраняет уже отмеченное важное в память: проверяет дубли и конфликты, присваивает адрес, подбирает теги и маршрут, обновляет ARP. Возвращает квитанцию с id, адресом и MAC. Для предположений агента без отметки используй memory_candidate (кандидат до подтверждения владельцем).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'что запоминаем (главная формулировка факта)' },
        text: { type: 'string', description: 'подробности (необязательно)' },
        source: { type: 'string', description: 'откуда это: разговор, документ, проверка' },
        by: { type: 'string', description: 'кто отметил: owner или agent' },
        tags: { type: 'string', description: 'теги темы через запятую; если пусто — маршрут подберётся классификатором' },
        route: { type: 'string', description: 'id маршрута, к которому привязать (необязательно)' },
        mask: { type: 'integer', description: 'маска важности: 32, 24, 16 или 8' },
        valid_until: { type: 'string', description: 'срок годности YYYY-MM-DD' },
      },
      required: ['title', 'source'],
    },
  },
];

const HANDLERS = { certify: toolCertify, gate: toolGate, sign: toolSign, seal: toolSeal, identity: toolIdentity, remember: toolRemember };

// ---- протокол ----

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

// версия берётся из package.json: иначе она расходится с релизом (было 0.8.0 при 0.41.0)\
const PKG = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')); } catch (e) { return {}; } })();
const SERVER_INFO = { name: 'egressgate', title: 'EgressGate — контроль выпуска артефактов', version: String(PKG.version || '0.0.0') };

function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const asked = (params && params.protocolVersion) || '2025-06-18';
    return reply(id, {
      protocolVersion: asked,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        'Перед выпуском любого артефакта вызови certify, затем gate. ' +
        'Если gate вернул код 10, подпиши файл через sign (удостоверение с правом sign:estimates) и повтори gate. ' +
        'gate может отказать: это нормальный результат, передай причину человеку. ' +
        'Для передачи документа конкретному человеку используй seal. ' +
        'Отмеченное важное запоминай через remember (адрес, теги, маршрут и ARP — автоматически).',
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = params && params.name;
    const fn = HANDLERS[name];
    if (!fn) return fail(id, -32602, 'неизвестный инструмент: ' + name);
    let result;
    try {
      result = fn((params && params.arguments) || {});
    } catch (e) {
      result = { ok: false, error: String(e.message).slice(0, 200) };
    }
    return reply(id, {
      content: [{ type: 'text', text: JSON.stringify(result, null, 1) }],
      isError: result.ok === false,
    });
  }
  if (method && method.startsWith('resources/') || method && method.startsWith('prompts/')) {
    return fail(id, -32601, 'не поддерживается: ' + method);
  }
  return fail(id, -32601, 'неизвестный метод: ' + method);
}

if (require.main === module) {
  // Пока сервер работает, ничего лишнего в stdout — только MCP-сообщения
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch (e) {
      return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'не JSON' } });
    }
    if (Array.isArray(msg)) return msg.forEach(handle);
    handle(msg);
  });
  rl.on('close', () => process.exit(0));
}

module.exports = { handle, TOOLS };
