// sdk/js/egressgate_node.js — узел EgressGate на JavaScript: тонкая обёртка над CLI.
//
//   const { Node, Box, Gate, Result, Refused, canonText } = require('./egressgate_node');
//
//   const node = new Node('prices-1');
//   const work = node.assigned('T1');                 // поколение аренды и её срок
//   const box = new Box('buyer', { worker: node.id });
//   const taken = box.take();
//   const rec = node.receipt({ work: 'price_lookup', input: taken.path, output: 'out.json', lease: 'T1', gen: work.gen });
//   box.done(taken.id, { to: 'est', name: 'result.json', result: 'out.json' });
//   // аренду НЕ закрываем: происхождение доказывается живой арендой, закрывает её релиз
//
// Зависимостей нет: только стандартная библиотека Node 18+. Криптографию SDK не
// дублирует — подпись делает один инструмент (receipt.js, passport.js), поэтому байты
// подписи одинаковы на Node и Python по построению.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const CONTRACT_VERSION = 1;

const REFUSALS = {
  2: 'нет задачи, нет файла или нет получателя',
  3: 'происхождение не подтверждается: узел, аренда или вход',
  4: 'нет сертификата — выпуск закрыт',
  5: 'сертификат просрочен или файл подменили после проверки',
  6: 'подпись не сходится',
  7: 'нужно подтверждение владельца',
  8: 'запрещено навсегда',
  9: 'локальный режим: нет связи с сервисом управления',
  10: 'нет подписи сметчика',
};

class Refused extends Error {
  constructor(code, reason, out) {
    const c = Number(code) || 1;
    super('[' + c + '] ' + (reason || REFUSALS[c] || 'отказ'));
    this.name = 'Refused';
    this.code = c;
    this.reason = reason || REFUSALS[c] || 'отказ';
    this.out = out || '';
  }
}

// порядок подписи: тот же, что в tools/lib/canon.js (ключи латиницей, без дробей и null)
class CanonError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CanonError';
  }
}
const CANON_KEY = /^[a-z0-9_.]+$/;

function checkCanon(value, where) {
  const at = where || '';
  if (typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new CanonError('дробное число в подписи: ' + (at || '?') + '=' + value);
    if (!Number.isSafeInteger(value)) throw new CanonError('слишком большое целое: ' + (at || '?'));
    return;
  }
  if (value === null || value === undefined) throw new CanonError('null в подписи: ' + (at || '?'));
  if (Array.isArray(value)) { value.forEach((v, i) => checkCanon(v, at + '[' + i + ']')); return; }
  if (typeof value === 'object') {
    for (const k of Object.keys(value)) {
      if (!CANON_KEY.test(k)) throw new CanonError('ключ не по нашим правилам: ' + k);
      checkCanon(value[k], at ? at + '.' + k : k);
    }
    return;
  }
  throw new CanonError('нечего подписывать: ' + (at || '?') + ' (' + typeof value + ')');
}

function canonText(value) {
  checkCanon(value, '');
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = sort(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function projectRoot() {
  return path.resolve(__dirname, '..', '..');
}

function reasonFrom(out) {
  const lines = String(out || '').split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('❌')) return t.replace(/^❌\s*/, '');
  }
  const rest = lines.map((x) => x.trim()).filter(Boolean);
  return rest.length ? rest[rest.length - 1] : '';
}

class Tools {
  constructor(opts) {
    const o = opts || {};
    this.root = o.root || projectRoot();
    this.node = o.node || process.execPath;
    this.env = o.env || {};
  }
  environ() { return { ...process.env, ...this.env }; }
  run(tool, args, opts) {
    const o = opts || {};
    try {
      const out = execFileSync(this.node, [path.join(this.root, 'tools', tool)].concat(args.map(String)), {
        cwd: this.root, encoding: 'utf8', timeout: o.timeout || 120000, env: this.environ(),
      });
      return { code: 0, out: String(out || '').trim() };
    } catch (e) {
      return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
    }
  }
  jsonLine(tool, args) {
    const r = this.run(tool, args);
    const lines = r.out.split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try { return JSON.parse(lines[i]); } catch (e) { /* ищем дальше */ }
    }
    return null;
  }
  must(tool, args, opts) {
    const r = this.run(tool, args, opts);
    if (r.code !== 0) throw new Refused(r.code, reasonFrom(r.out), r.out);
    return r.out;
  }
  dataDir() {
    return this.env.EGRESSGATE_DATA || process.env.EGRESSGATE_DATA || path.join(this.root, 'data');
  }
  certsDir() {
    return this.env.EGRESSGATE_CERTS || process.env.EGRESSGATE_CERTS || path.join(this.root, 'certs');
  }
}

class Node {
  constructor(id, opts) {
    if (!id) throw new Error('нужен id узла');
    this.id = String(id);
    const o = opts || {};
    this.tools = new Tools(o);
  }
  register(profile, capabilities) {
    const caps = Array.isArray(capabilities) ? capabilities.join(',') : String(capabilities);
    return this.tools.must('dispatch.js', ['worker', 'add', '--id', this.id, '--profile', profile, '--capabilities', caps]);
  }
  heartbeat() {
    return this.tools.must('dispatch.js', ['worker', 'heartbeat', '--id', this.id]);
  }
  workers() {
    let d = { workers: [] };
    try { d = JSON.parse(fs.readFileSync(path.join(this.tools.dataDir(), 'workers.json'), 'utf8')); } catch (e) { return []; }
    return Array.isArray(d) ? d : (d.workers || []);
  }
  assigned(taskId) {
    let d = { tasks: [] };
    try { d = JSON.parse(fs.readFileSync(path.join(this.tools.dataDir(), 'tasks.json'), 'utf8')); } catch (e) {
      throw new Refused(2, 'нет файла задач: ' + path.join(this.tools.dataDir(), 'tasks.json'));
    }
    const rows = Array.isArray(d) ? d : (d.tasks || []);
    const t = rows.find((x) => x.task_id === taskId);
    if (!t) throw new Refused(2, 'нет задачи ' + taskId);
    if (t.status !== 'claimed') throw new Refused(3, 'задача «' + taskId + '» не в аренде (' + t.status + ')');
    if (t.lease_owner !== this.id) throw new Refused(3, 'задача «' + taskId + '» у «' + t.lease_owner + '», а не у «' + this.id + '»');
    return {
      task_id: t.task_id,
      gen: Number(t.lease_gen || 0),
      owner: t.lease_owner,
      expires: t.lease_expires_at,
      profile: t.profile_id,
      capabilities: t.required_capabilities || [],
    };
  }
  claim(taskId, leaseMs) {
    const args = ['claim', taskId, '--owner', this.id];
    if (leaseMs) args.push('--lease-ms', String(leaseMs));
    const out = this.tools.must('task_lease.js', args);
    return { ...this.assigned(taskId), out };
  }
  close(taskId, gen) {
    // только когда результат НЕ уходит через шлюз: для выпуска аренда живёт до сертификации
    return this.tools.must('task_lease.js', ['done', taskId, '--owner', this.id, '--gen', String(gen)]);
  }

  // квитанция и паспорт: подпись делает один инструмент, SDK её не повторяет
  receipt(opts) {
    const o = opts || {};
    const args = ['make', '--node', this.id, '--work', o.work];
    if (o.input) args.push('--input', o.input);
    if (o.output) args.push('--output', o.output);
    if (o.lease) args.push('--lease', o.lease, '--gen', String(Number(o.gen || 0)));
    if (o.outcome && o.outcome !== 'готово') args.push('--outcome', o.outcome);
    if (o.failure) args.push('--failure', o.failure);
    if (o.out) {
      this.tools.must('receipt.js', args.concat(['--out', o.out]));
      return JSON.parse(fs.readFileSync(o.out, 'utf8'));
    }
    return JSON.parse(this.tools.must('receipt.js', args));
  }
  verifyReceipt(file, opts) {
    const o = opts || {};
    const args = ['verify', file];
    if (o.input) args.push('--input', o.input);
    if (o.output) args.push('--output', o.output);
    const r = this.tools.run('receipt.js', args);
    if (r.code !== 0) throw new Refused(5, reasonFrom(r.out), r.out);
    return true;
  }
  passport(opts) {
    const o = opts || {};
    const args = ['make', '--node', this.id];
    for (const name of ['name', 'profile', 'can', 'input', 'output', 'hub']) {
      if (!o[name]) continue;
      args.push('--' + name, Array.isArray(o[name]) ? o[name].join(',') : String(o[name]));
    }
    let rec;
    if (o.out) {
      this.tools.must('passport.js', args.concat(['--out', o.out]));
      rec = JSON.parse(fs.readFileSync(o.out, 'utf8'));
    } else {
      rec = JSON.parse(this.tools.must('passport.js', args));
    }
    if (o.publish) {
      if (!o.out) throw new Error('для publish нужен out: паспорт должен быть файлом');
      this.tools.must('passport.js', ['publish', o.out]);
    }
    return rec;
  }
  verifyPassport(file) {
    const r = this.tools.run('passport.js', ['verify', file]);
    if (r.code !== 0) throw new Refused(5, reasonFrom(r.out), r.out);
    return true;
  }
}

class Box {
  constructor(box, opts) {
    this.box = String(box);
    const o = opts || {};
    this.worker = o.worker || '';
    this.tools = new Tools(o);
  }
  take(worker) {
    const w = worker || this.worker;
    if (!w) throw new Error('нужен worker: new Box(box, { worker }) или take(worker)');
    const taken = this.tools.jsonLine('share.js', ['take', '--box', this.box, '--worker', w]);
    if (!taken || !taken.path) return null;
    return taken;
  }
  put(opts) {
    const o = opts || {};
    const args = ['put', '--to', o.to, '--kind', o.kind || 'file', '--file', o.file, '--from', o.from || 'owner'];
    if (o.name) args.push('--name', o.name);
    return this.tools.must('share.js', args);
  }
  done(fileId, opts) {
    const o = opts || {};
    const args = ['done', String(fileId), '--to', o.to, '--result', o.result];
    if (o.name) args.push('--name', o.name);
    return this.tools.must('share.js', args);
  }
  fail(fileId, why) {
    return this.tools.must('share.js', ['fail', String(fileId), '--why', String(why).slice(0, 200)]);
  }
}

class Gate {
  constructor(opts) {
    this.tools = new Tools(opts || {});
  }
  open(task) {
    const out = this.tools.must('firewall.js', ['open', task]);
    const flow = (out.match(/соединение (f\d+)/) || [])[1];
    if (!flow) throw new Refused(2, 'поток не открыт: ' + (out.split('\n')[0] || ''));
    return flow;
  }
  certify(flow, file, opts) {
    const o = opts || {};
    const args = ['certify', flow, file];
    if (o.context) args.push('--context', o.context);
    if (o.producer) args.push('--producer', o.producer);
    if (o.lease) args.push('--lease', o.lease);
    if (o.gen !== undefined && o.gen !== '') args.push('--gen', String(o.gen));
    if (o.input) args.push('--input', o.input);
    const r = this.tools.run('firewall.js', args);
    if (r.code !== 0) throw new Refused(r.code, reasonFrom(r.out), r.out);
    return { cert: this.certificate(flow), out: r.out };
  }
  certificate(flow) {
    return JSON.parse(fs.readFileSync(path.join(this.tools.certsDir(), flow + '.json'), 'utf8'));
  }
  send(flow) {
    const r = this.tools.run('firewall.js', ['send', flow]);
    if (r.code !== 0) throw new Refused(r.code, reasonFrom(r.out), r.out);
    return r.out;
  }
  static pending(out) {
    const names = [];
    for (const line of String(out || '').split('\n')) {
      const t = line.trim();
      if (!t.startsWith('•') || !t.includes('ручная проверка')) continue;
      const name = t.replace(/^•\s*/, '').split('—')[0].trim();
      if (name) names.push(name);
    }
    return names;
  }
}

class Result {
  constructor(node, kind, opts) {
    const o = opts || {};
    this.data = {
      node_contract: CONTRACT_VERSION,
      ok: true,
      kind: String(kind),
      node: String(node),
      task: o.task == null ? '' : String(o.task),
      gen: o.gen == null ? '' : String(o.gen),
      input: null,
      missing: [],
    };
  }
  attachInput(file) {
    this.data.input = { file: path.basename(file), sha256: sha256(file) };
    return this;
  }
  set(key, value) { this.data[key] = value; return this; }
  miss(name, why, qty) {
    const row = { name: String(name), why: String(why || 'в источнике нет — не выдумываю') };
    if (qty !== undefined) row.qty = qty;
    this.data.missing.push(row);
    return this;
  }
  fail(why) { this.data.ok = false; this.data.why = String(why); return this; }
  write(file) {
    const dir = path.dirname(path.resolve(file));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(this.data, null, 1), 'utf8');
    return file;
  }
}

module.exports = { Node, Box, Gate, Result, Refused, CanonError, canonText, sha256, projectRoot, Tools, CONTRACT_VERSION, REFUSALS, CONTRACT: CONTRACT_VERSION };
