// Общее для виртуального офиса: хаб, ящики, задачи, вызовы узлов.
// Узлы — отдельные процессы (node_runner.js), общаются только файлами в ящиках и арендой.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const NODE_BIN = process.execPath;

function makeEnv(hub) {
  return {
    ...process.env,
    EGRESSGATE_DATA: hub,
    EGRESSGATE_CERTS: path.join(hub, 'certs'),
    SHARE_DIR: path.join(hub, 'share'),
    NODE_OPTIONS: '',
  };
}

class Office {
  constructor(hub) {
    this.hub = hub;
    this.env = makeEnv(hub);
    this.steps = [];
    this.nodeEnv = { SUP_A: {}, SUP_B: {} };
  }
  run(tool, args) {
    try {
      const out = execFileSync(NODE_BIN, [path.join(ROOT, 'tools', tool)].concat(args.map(String)), {
        cwd: ROOT, encoding: 'utf8', timeout: 180000, env: this.env,
      });
      return { code: 0, out: String(out || '').trim() };
    } catch (e) {
      return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
    }
  }
  must(tool, args) {
    const r = this.run(tool, args);
    if (r.code !== 0) throw new Error(tool + ' отказал [' + r.code + ']: ' + r.out.split('\n')[0]);
    return r.out;
  }
  log(who, text) {
    const line = String(who).padEnd(11) + ' ' + text;
    this.steps.push(line);
    console.log('  ' + line);
  }
  // ── хаб ──────────────────────────────────────────────────────────────────
  setup() {
    fs.mkdirSync(this.hub, { recursive: true });
    this.must('keys.js', ['init']);
    this.must('roles.js', ['add', 'owner', '--rights', 'danger:approve,sign:estimates,files,message']);
    this.must('share.js', ['init']);
    // маршруты офиса: проверки проходят командой, чтобы не висеть на «ссылке и дате»
    fs.writeFileSync(path.join(this.hub, 'routes.json'), JSON.stringify({
      version: 1,
      routes: [
        { id: 'smeta', pattern: 'смет|кп|офис', stream: 'tcp', checks: ['command:node -e process.exit(0)'] },
      ],
    }, null, 1), 'utf8');
    this.log('хаб', 'ключи, роль владельца, ящики, маршрут смет');
  }
  file(name, data) {
    const p = path.join(this.hub, 'files', name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 1), 'utf8');
    return p;
  }
  read(name) { return JSON.parse(fs.readFileSync(path.join(this.hub, 'files', name), 'utf8')); }
  sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
  put(to, kind, file, name, from) {
    const args = ['put', '--to', to, '--kind', kind, '--file', file, '--from', from || 'owner'];
    if (name) args.push('--name', name);
    this.must('share.js', args);
  }
  // ── узлы ─────────────────────────────────────────────────────────────────
  identity(id, name, rights) {
    // id задаём сразу: подпись удостоверения считается по записи, переименование её ломает
    const out = this.must('identity.js', ['issue', name, '--id', id, '--rights', rights, '--days', '3']);
    const issued = (out.match(/id:\s+([a-z0-9._-]+)/i) || [])[1];
    if (issued !== id) throw new Error('удостоверение выдано не под тем id: ' + (issued || '—'));
    return id;
  }
  worker(id, profile, caps) {
    this.must('dispatch.js', ['worker', 'add', '--id', id, '--profile', profile, '--capabilities', caps.join(',')]);
  }
  task(owner, profile, caps, text) {
    const id = 'T' + (this._n = (this._n || 0) + 1);
    this.must('task_lease.js', ['add', '--task-id', id, '--profile', profile, '--capabilities', caps.join(','), '--text', text, '--idem', 'office-' + id]);
    // аренду выдаёт диспетчер: задача уже claimed, поэтому вручную не клеймим
    const d = this.must('dispatch.js', ['dispatch', id, '--lease-ms', '600000']);
    const t = JSON.parse(fs.readFileSync(path.join(this.hub, 'tasks.json'), 'utf8')).tasks.find((x) => x.task_id === id);
    if (!t || t.status !== 'claimed') throw new Error('задача ' + id + ' не выдана: ' + d.split('\n')[0]);
    return { id, gen: String(t.lease_gen), owner: t.lease_owner };
  }
  node(role, step, task) {
    const args = [path.join(__dirname, 'node_runner.js'), '--hub', this.hub, '--role', role, '--step', step || '',
      '--root', ROOT];
    if (task) args.push('--task', task.id, '--gen', task.gen);
    const r = (() => {
      try {
        return { code: 0, out: String(execFileSync(NODE_BIN, args, { cwd: ROOT, encoding: 'utf8', timeout: 180000, env: this.env }) || '').trim() };
      } catch (e) {
        return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
      }
    })();
    const lines = r.out.split('\n').map((l) => l.trim()).filter(Boolean);
    this.log(role, lines[0] || ('код ' + r.code));
    if (r.code !== 0) throw new Error('узел ' + role + ' отказал [' + r.code + ']: ' + lines.join(' | ').slice(0, 300));
    return r;
  }
  // ── шлюз ─────────────────────────────────────────────────────────────────
  gate(task, file, opts) {
    const o = opts || {};
    const open = this.must('firewall.js', ['open', task]);
    const flow = (open.match(/соединение (f\d+)/) || [])[1];
    if (!flow) throw new Error('поток не открыт: ' + open.split('\n')[0]);
    const args = ['certify', flow, file];
    if (o.producer) args.push('--producer', o.producer, '--lease', o.lease, '--gen', o.gen);
    if (o.input) args.push('--input', o.input);
    const r = this.run('firewall.js', args);
    return { flow, code: r.code, out: r.out };
  }
}

function tryRunTool(hub, tool, args) {
  try {
    return String(execFileSync(NODE_BIN, [path.join(ROOT, 'tools', tool)].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: makeEnv(hub) }) || '').trim();
  } catch (e) {
    return '';
  }
}

module.exports = { Office, ROOT, makeEnv, tryRunTool };
