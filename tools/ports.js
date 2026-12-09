// Порты: типизированные входы. Каждый канал попадает в свой обработчик,
// а не «куда угадаю по тексту».
//
//   node tools/ports.js list
//   node tools/ports.js add mail:сметы --handler smeta --route "смета" --note "только папка Кати"
//   node tools/ports.js dispatch mail:сметы --text "акт 213-Н, нужна смета" [--file payload.json]
//   node tools/ports.js remove mail:сметы
//
// dispatch: prefilter (raw) → метки (mangle) → класс потока (firewall) → обработчик.
// Результат пишется в данные\порты_журнал.jsonl, чтобы было видно, куда что ушло.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CFG = path.join(ROOT, 'data', 'ports.json');
const LOG = path.join(ROOT, 'data', 'ports_log.jsonl');

const DEFAULT = {
  'mail:acts': { handler: 'acts', route: 'acts', note: 'all engineers, registry only' },
  'mail:estimates': { handler: 'smeta', route: 'estimate', note: 'one trusted folder only' },
  'telegram:voice': { handler: 'voice', route: 'task', note: 'transcribe, then task' },
  'file:drop': { handler: 'quarantine', route: 'acts', note: 'quarantine first' },
  'webhook:alarm': { handler: 'alarm', route: 'alarm', note: 'no document parsing' },
};

function load() {
  try {
    return JSON.parse(fs.readFileSync(CFG, 'utf8'));
  } catch (e) {
    return { ...DEFAULT };
  }
}

function save(cfg) {
  fs.mkdirSync(path.dirname(CFG), { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 1), 'utf8');
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

function run(args) {
  try {
    return execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  } catch (e) {
    return String(e.stdout || '');
  }
}

function main() {
  const cmd = (process.argv[2] || 'list').toLowerCase();
  const cfg = load();

  if (cmd === 'list') {
    const keys = Object.keys(cfg);
    if (!keys.length) {
      console.log('портов нет');
      return 0;
    }
    console.log('портов: ' + keys.length);
    for (const k of keys) {
      const p = cfg[k];
      console.log('  ' + k.padEnd(20) + ' → ' + String(p.handler).padEnd(12) + ' маршрут: ' + String(p.route).padEnd(12) + (p.note ? ' · ' + p.note : ''));
    }
    return 0;
  }

  if (cmd === 'add') {
    const name = process.argv[3];
    if (!name) {
      console.log('нужно: add <порт> --handler x --route y');
      return 2;
    }
    cfg[name] = {
      handler: arg('--handler', 'acts'),
      route: arg('--route', 'акты'),
      note: arg('--note', ''),
      // команда обработчика: без неё dispatch только показывает выбор
      run: arg('--run', ''),
    };
    save(cfg);
    console.log('порт добавлен: ' + name);
    return 0;
  }

  if (cmd === 'remove') {
    const name = process.argv[3];
    if (!name || !cfg[name]) {
      console.log('нет такого порта: ' + (name || ''));
      return 2;
    }
    delete cfg[name];
    save(cfg);
    console.log('порт убран: ' + name);
    return 0;
  }

  if (cmd === 'dispatch') {
    const name = process.argv[3];
    const port = cfg[name];
    if (!port) {
      console.log('нет такого порта: ' + (name || '') + '\nизвестные: ' + Object.keys(cfg).join(', '));
      return 2;
    }
    let text = arg('--text', '');
    const file = arg('--file', '');
    let size = 0, ext = '', hash = '';
    if (file) {
      try {
        const st = fs.statSync(file);
        size = st.size;
        ext = path.extname(file).toLowerCase();
        hash = require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
        if (!text) text = path.basename(file);
      } catch (e) {
        console.log('файла нет: ' + file);
        return 2;
      }
    }

    // raw: отсев до всего остального
    const raw = JSON.parse(run([path.join(__dirname, 'prefilter.js'), 'check', '--text', text, '--size', String(size), '--ext', ext, '--hash', hash]) || '{"allow":true,"reason":"ok"}');
    if (!raw.allow) {
      const rec = { at: new Date().toISOString().slice(0, 19), port: name, dropped: raw.reason, text: text.slice(0, 80) };
      fs.appendFileSync(LOG, JSON.stringify(rec) + '\n', 'utf8');
      console.log('отброшено на входе: ' + raw.reason);
      return 1;
    }

    // mangle: метки
    const labels = JSON.parse(run([path.join(__dirname, 'labels.js'), text]) || '{"labels":[],"priority":3}');

    // класс потока
    const clsOut = run([path.join(__dirname, 'firewall.js'), 'classify', text]);
    const cls = (clsOut.match(/тип потока:\s*(\w+)/) || [])[1] || 'udp';

    const rec = {
      at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      port: name, handler: port.handler, route: port.route, cls,
      labels: labels.labels || [], object: labels.object || '', priority: labels.priority || 3,
      file: file ? path.basename(file) : '', text: text.slice(0, 120),
    };
    fs.appendFileSync(LOG, JSON.stringify(rec) + '\n', 'utf8');

    // обработчик запускается по-настоящему, если в порте задана команда (--run)
    const dry = process.argv.includes('--dry');
    if (port.run) {
      if (dry) {
        console.log('обработчик: ' + port.run + '  (--dry, не запускаю)');
      } else {
        try {
          // cmd.exe есть только в Windows; на других платформах — обычный shell
          const shell = process.platform === 'win32' ? ['cmd.exe', ['/c', port.run]] : ['/bin/sh', ['-c', port.run]];
          const out = execFileSync(shell[0], shell[1], {
            cwd: ROOT, encoding: 'utf8', timeout: 300000,
            env: { ...process.env, PORT_NAME: name, PORT_TEXT: text, PORT_FILE: file || '' },
          });
          rec.handler_exit = 0;
          fs.appendFileSync(LOG, JSON.stringify({ at: rec.at, port: name, handler: port.handler, exit: 0, out: String(out || '').slice(0, 200) }) + '\n', 'utf8');
          console.log('обработчик: выполнен, код 0');
        } catch (e) {
          rec.handler_exit = e.status == null ? 1 : e.status;
          fs.appendFileSync(LOG, JSON.stringify({ at: rec.at, port: name, handler: port.handler, exit: rec.handler_exit, err: String(e.stderr || e.message || '').slice(0, 200) }) + '\n', 'utf8');
          console.log('обработчик: ошибка, код ' + rec.handler_exit);
        }
      }
    }

    console.log('порт:      ' + name + ' → ' + port.handler);
    console.log('маршрут:   ' + port.route);
    console.log('поток:     ' + cls);
    console.log('метки:     ' + (rec.labels.join(', ') || '—') + (rec.object ? ' · объект: ' + rec.object : ''));
    console.log('приоритет: ' + rec.priority);
    if (cls === 'TCP') console.log('правило:   без сертификата результат не отдаю');
    return 0;
  }

  console.log('команды: list | add | remove | dispatch');
  return 2;
}

process.exit(main());
