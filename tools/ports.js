// Порты: типизированные входы. Каждый канал попадает в свой обработчик,
// а не «куда угадаю по тексту».
//
//   node tools/ports.js list
//   node tools/ports.js add mail:сметы --handler smeta --route estimate --note "только папка Кати"
//   node tools/ports.js dispatch mail:сметы --text "акт 213-Н, нужна смета" [--file payload.json]
//   node tools/ports.js remove mail:сметы
//
// dispatch: prefilter (raw) → метки (mangle) → решение маршрутизатора → сверка с портом → обработчик.
// Маршрут берётся у tools/router.js (RouteDecision целиком), а не из настроек порта:
// у порта записано ожидание (какой маршрут тут уместен), и расхождение — отказ, код 11.
// Обработчик получает решение: PORT_SKILL, PORT_STREAM, PORT_TAG, PORT_CHECKS и файл PORT_DECISION.
// Результат пишется в data/ports_log.jsonl, чтобы было видно, куда что ушло и почему.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const router = require('./router');
const dangerLib = require('./lib/danger');
const approvalsLib = require('./lib/approvals');
const identities = require('./lib/identities');
const { splitCommand } = require('./lib/argv');

function resolveApprover(actor) {
  const a = identities.loadChecked(actor);
  if (!a.ok) return { ok: false, why: a.why };
  if (!identities.hasRight(a.rec, 'danger:approve')) return { ok: false, why: 'нет права danger:approve' };
  return { ok: true, rec: a.rec };
}

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const CFG = path.join(DATA, 'ports.json');
const LOG = path.join(DATA, 'ports_log.jsonl');
const DECISIONS = path.join(DATA, 'decisions');

// route — ожидание: какой маршрут уместен для этого порта (id из router.js).
// Пустая строка — маршрут не проверяется (тревога, служебный канал без документов).
const DEFAULT = {
  'mail:acts': { handler: 'acts', route: 'acts', note: 'all engineers, registry only' },
  'mail:estimates': { handler: 'smeta', route: 'estimate', note: 'one trusted folder only' },
  'telegram:voice': { handler: 'voice', route: 'tasks', note: 'transcribe, then task' },
  'file:drop': { handler: 'quarantine', route: 'acts', note: 'quarantine first' },
  'webhook:alarm': { handler: 'alarm', route: '', note: 'no document parsing' },
};

// старые имена в уже сохранённых портах приводим к id маршрутизатора
const ALIASES = { task: 'tasks', alarms: '', estimate: 'estimate', estimates: 'estimate', acts: 'acts' };

function normalize(cfg) {
  for (const p of Object.values(cfg)) {
    if (!p || typeof p !== 'object') continue;
    const r = String(p.route == null ? '' : p.route);
    if (Object.prototype.hasOwnProperty.call(ALIASES, r)) p.route = ALIASES[r];
  }
  return cfg;
}

// Порты — данные: битый файл не превращается в пустые настройки молча.
// Раньше load() ловил любую ошибку и подставлял DEFAULT: испорченный или подменённый
// ports.json менял поведение шлюза, и об этом никто не узнавал. Теперь «файла нет» —
// это DEFAULT (так и задумано), а «файл есть, но не читается» — отказ.
function load() {
  if (!fs.existsSync(CFG)) {
    return { ok: true, cfg: normalize(JSON.parse(JSON.stringify(DEFAULT))), why: '' };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(CFG, 'utf8'));
  } catch (e) {
    return { ok: false, cfg: {}, why: 'файл портов не читается: ' + String(e.message).slice(0, 60) };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, cfg: {}, why: 'файл портов испорчен: ожидался объект «порт → настройки»' };
  }
  return { ok: true, cfg: normalize(raw), why: '' };
}



function save(cfg) {
  fs.mkdirSync(path.dirname(CFG), { recursive: true });
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 1), 'utf8');
}

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

// Запуск помощника: ошибка запуска — это ошибка, а не «пустой ответ».
function run(args) {
  try {
    return { ok: true, out: execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60000 }) };
  } catch (e) {
    return { ok: false, out: String(e.stdout || ''), err: String(e.stderr || e.message || '') };
  }
}

function main() {
  const cmd = (process.argv[2] || 'list').toLowerCase();
  const loaded = load();
  if (!loaded.ok) {
    console.log('ОТКАЗ: ' + loaded.why);
    console.log('   чини порты (data/ports.json) — на битом конфиге ничего не делаю: ' +
      'вход в шлюз без настроек опаснее, чем без шлюза');
    return 13;
  }
  const cfg = loaded.cfg;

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
      console.log('нужно: add <порт> --handler x --route <id маршрута>');
      return 2;
    }
    const route = String(arg('--route', ''));
    const known = router.loadRoutes().map((r) => r.id);
    if (route && !known.includes(route)) {
      console.log('маршрута «' + route + '» нет: известны ' + known.join(', '));
      console.log('нужен канал без проверки маршрута — оставь --route пустым');
      return 2;
    }
    cfg[name] = {
      handler: arg('--handler', 'acts'),
      route,
      note: arg('--note', ''),
      // команда обработчика: без неё dispatch только показывает выбор
      run: arg('--run', ''),
    };
    save(cfg);
    console.log('порт добавлен: ' + name + (route ? ' · ожидает маршрут ' + route : ' · маршрут не проверяется'));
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

    // raw: отсев до всего остального. Решение берём из ответа, а не из кода выхода:
    // отказ предохранителя — это тоже JSON с allow:false. Не разобрали ответ —
    // вход закрыт: раньше падение prefilter превращалось в allow:true.
    const rawRun = run([path.join(__dirname, 'prefilter.js'), 'check', '--text', text, '--size', String(size), '--ext', ext, '--hash', hash]);
    let raw = null;
    try {
      raw = JSON.parse(rawRun.out);
    } catch (e) {
      raw = null;
    }
    if (!raw || typeof raw.allow !== 'boolean') {
      console.log('ОТКАЗ: предохранитель на входе не дал решения (' + (rawRun.ok ? 'ответ не разобрать' : 'не ответил') + ') — вход закрыт (код 12)');
      return 12;
    }
    if (!raw.allow) {
      const rec = { at: new Date().toISOString().slice(0, 19), port: name, dropped: raw.reason, text: text.slice(0, 80) };
      fs.appendFileSync(LOG, JSON.stringify(rec) + '\n', 'utf8');
      console.log('отброшено на входе: ' + raw.reason);
      return 1;
    }

    // mangle: метки. Сломанные метки — тоже отказ: приоритет и объект не должны
    // подставляться «по умолчанию», иначе задача тихо теряет срочность.
    const labRun = run([path.join(__dirname, 'labels.js'), text]);
    let labels;
    try {
      labels = labRun.ok ? JSON.parse(labRun.out) : null;
    } catch (e) {
      labels = null;
    }
    if (!labels || typeof labels !== 'object') {
      console.log('ОТКАЗ: разметка меток не сработала — вход не принимаю (код 12)');
      return 12;
    }

    // решение маршрутизатора целиком: поток, навык, проверки, причина
    const decision = router.decide(text);
    const want = String(port.route || '');

    // сверка: порт знает, какой маршрут тут уместен; расхождение — отказ, а не «отдал и забыл»
    if (want && (!decision.matched || decision.id !== want)) {
      const got = decision.matched ? decision.id : '(маршрут не найден)';
      const rec = {
        at: new Date().toISOString().slice(0, 19).replace('T', ' '),
        port: name, handler: port.handler, mismatch: true, expected: want, got,
        stream: decision.stream, text: text.slice(0, 120),
      };
      fs.appendFileSync(LOG, JSON.stringify(rec) + '\n', 'utf8');
      console.log('порт:      ' + name + ' → ' + port.handler);
      console.log('отказ:     порт ждёт маршрут ' + want + ', а решение дало ' + got + '   (код 11)');
      console.log('почему так: node tools/router.js explain "' + text.slice(0, 60) + '"');
      return 11;
    }

    // решение сохраняется рядом: обработчику нужны не «догадки», а проверки и навык
    fs.mkdirSync(DECISIONS, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const decisionFile = path.join(DECISIONS, name.replace(/[^\wа-яё-]+/gi, '_') + '-' + stamp + '.json');
    fs.writeFileSync(decisionFile, JSON.stringify({ port: name, at: stamp, decision, labels }, null, 1), 'utf8');

    const rec = {
      at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      port: name, handler: port.handler,
      route: decision.matched ? decision.id : '', expected: want, matched: decision.matched,
      skill: decision.skill, stream: decision.stream, checks: decision.checks, tag: decision.tag, why: decision.why,
      labels: labels.labels || [], object: labels.object || '', priority: labels.priority || 3,
      file: file ? path.basename(file) : '', text: text.slice(0, 120), decision_file: path.basename(decisionFile),
    };
    fs.appendFileSync(LOG, JSON.stringify(rec) + '\n', 'utf8');

    // обработчик запускается по-настоящему, если в порте задана команда (--run)
    const dry = process.argv.includes('--dry');
    if (port.run) {
      if (dry) {
        console.log('обработчик: ' + port.run + '  (--dry, не запускаю)');
      } else {
        // Обработчик порта — тот же опасный запуск: без шелла (splitCommand),
        // с проверкой danger-политики. Раньше здесь была произвольная shell-строка
        // cmd.exe /c, обходившая exec.js и подтверждения владельца (аудит 0.79.0, EG-09).
        const dv = dangerLib.verdict(port.run);
        if (dv.verdict === 'never') {
          rec.handler_exit = 8;
          fs.appendFileSync(LOG, JSON.stringify({ at: rec.at, port: name, handler: port.handler, exit: 8, refused: dv.what }) + '\n', 'utf8');
          console.log('ОТКАЗ: обработчик порта запрещён политикой — ' + dv.what);
          return 8;
        }
        if (dv.verdict === 'approval') {
          const ap = approvalsLib.match(path.join(DATA, 'approvals.json'), port.run, resolveApprover);
          if (!ap.ok) {
            rec.handler_exit = 7;
            fs.appendFileSync(LOG, JSON.stringify({ at: rec.at, port: name, handler: port.handler, exit: 7, refused: 'нужно подтверждение владельца' }) + '\n', 'utf8');
            console.log('ОТКАЗ: обработчик порта требует подтверждения владельца (' + (ap.why || dv.what) + ')');
            return 7;
          }
        }
        try {
          const argv = splitCommand(port.run);
          if (!argv.length) { console.log('ОТКАЗ: пустая команда обработчика'); return 2; }
          if (argv[0] === 'node') argv[0] = process.execPath;
          const out = execFileSync(argv[0], argv.slice(1), {
            cwd: ROOT, shell: false, encoding: 'utf8', timeout: 300000,
            env: {
              ...process.env,
              PORT_NAME: name,
              PORT_TEXT: text,
              PORT_FILE: file || '',
              // решение маршрутизатора, а не статичный route из настроек порта
              PORT_ROUTE: decision.matched ? decision.id : '',
              PORT_SKILL: decision.skill,
              PORT_STREAM: decision.stream,
              PORT_TAG: decision.tag,
              PORT_CHECKS: decision.checks.join(','),
              PORT_DECISION: decisionFile,
            },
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

    console.log('порт:      ' + name + ' → ' + port.handler + (want ? ' (ждёт ' + want + ')' : ' (маршрут не проверяется)'));
    console.log('маршрут:   ' + (decision.matched ? decision.id + ' · ' + decision.skill : 'не найден'));
    console.log('поток:     ' + decision.stream.toUpperCase());
    console.log('проверки:  ' + (decision.checks.join(', ') || '—'));
    console.log('метки:     ' + (rec.labels.join(', ') || '—') + (rec.object ? ' · объект: ' + rec.object : ''));
    console.log('приоритет: ' + rec.priority);
    console.log('решение:   ' + path.basename(decisionFile));
    if (decision.stream === 'tcp') console.log('правило:   без сертификата результат не отдаю');
    return 0;
  }

  console.log('команды: list | add | remove | dispatch');
  return 2;
}

process.exit(main());
