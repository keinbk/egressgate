// Адаптер для LangChain (и любого JS-фреймворка агентов).
//
//   const eg = require('./integrations/langchain/egressgate');
//   const tools = eg.asTools();            // готовые описания инструментов
//   const certified = eg.certify(file);    // { ok, id, hash, verdict }
//   const released  = eg.gate(id);         // { ok, allowed, reason }
//
// Зависимостей нет: адаптер зовёт CLI EgressGate. Поэтому он работает и в
// LangChain, и в LangGraph, и в собственном цикле агента — форма одна и та же.
//
// Как подключить в LangChain:
//   const { Tool } = require('langchain/tools');
//   const tools = eg.asTools().map((t) => new Tool(t));
//
// Как подключить как обработчик (после каждого инструмента проверяем результат):
//   const handler = new eg.Callback({ task: 'смета для клиента' });
//   await chain.invoke(input, { callbacks: [handler] });

const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');

function run(args) {
  try {
    const out = execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}

function certify(file, task) {
  const abs = path.isAbsolute(file) ? file : path.resolve(file);
  const open = run([path.join('tools', 'firewall.js'), 'open', task || path.basename(abs)]);
  const flow = (open.out.match(/соединение (\w+) открыто/) || [])[1];
  if (!flow) return { ok: false, error: open.out };
  const r = run([path.join('tools', 'firewall.js'), 'certify', flow, abs]);
  return {
    ok: r.code === 0,
    id: flow,
    verdict: r.code === 0 ? 'пройдено' : 'не пройдено',
    detail: r.out.split('\n')[0],
  };
}

function gate(id) {
  const r = run([path.join('tools', 'firewall.js'), 'send', id]);
  return {
    ok: r.code === 0,
    allowed: r.code === 0,
    code: r.code === 1 ? 4 : r.code,
    reason: r.out.split('\n')[0],
  };
}

function seal(file, to, from) {
  const abs = path.isAbsolute(file) ? file : path.resolve(file);
  const args = [path.join('tools', 'seal.js'), 'seal', abs, '--to', to];
  if (from) args.push('--from', from);
  const r = run(args);
  return { ok: r.code === 0, envelope: abs + '.sealed', detail: r.out.split('\n')[0] };
}

// Описания инструментов в форме, которую принимает LangChain Tool:
// { name, description, func } — лишние поля он игнорирует.
function asTools() {
  return [
    {
      name: 'egress_certify',
      description: 'Проверить файл и получить подписанный сертификат (хеш, срок, проверки). Без сертификата файл нельзя выпустить.',
      func: (input) => {
        const arg = typeof input === 'string' ? { file: input } : (input || {});
        return JSON.stringify(certify(arg.file, arg.task));
      },
    },
    {
      name: 'egress_gate',
      description: 'Выпустить артефакт по сертификату. Возвращает отказ с причиной, если сертификата нет, он просрочен, файл изменился или подпись не сходится.',
      func: (input) => {
        const arg = typeof input === 'string' ? { id: input } : (input || {});
        return JSON.stringify(gate(arg.id));
      },
    },
    {
      name: 'egress_seal',
      description: 'Запечатать файл под получателя: шифрование и подпись. Конверт можно отправить любым каналом.',
      func: (input) => {
        const arg = typeof input === 'string' ? { file: input } : (input || {});
        return JSON.stringify(seal(arg.file, arg.to, arg.from));
      },
    },
  ];
}

// Обработчик в стиле LangChain callbacks: после инструмента проверяем, что он
// вернул файл, и либо сертифицируем, либо говорим «не выпускать».
class Callback {
  constructor(opts) {
    this.task = (opts && opts.task) || 'результат агента';
    this.lastCert = null;
    this.blocked = [];
  }

  async handleToolEnd(output, toolName) {
    const files = extractFiles(output);
    for (const f of files) {
      const cert = certify(f, this.task + (toolName ? ' · ' + toolName : ''));
      this.lastCert = cert;
      if (!cert.ok) {
        this.blocked.push({ file: f, reason: cert.detail });
      }
    }
    return output;
  }

  async handleChainEnd(outputs) {
    const files = extractFiles(outputs);
    for (const f of files) {
      const cert = certify(f, this.task);
      this.lastCert = cert;
      if (!cert.ok) this.blocked.push({ file: f, reason: cert.detail });
    }
    return outputs;
  }

  canRelease() {
    return this.blocked.length === 0 && Boolean(this.lastCert && this.lastCert.ok);
  }
}

function extractFiles(value, acc) {
  const out = acc || [];
  if (!value) return out;
  if (typeof value === 'string') {
    const re = /([\w\-./\\ ]+\.(?:xlsx|docx|pdf|txt|md|json|csv|png|jpg))/g;
    let m;
    while ((m = re.exec(value)) !== null) {
      const p = m[1].trim();
      if (p && !out.includes(p)) out.push(p);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) extractFiles(v, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value)) extractFiles(v, out);
  }
  return out;
}

module.exports = { certify, gate, seal, asTools, Callback, extractFiles };
