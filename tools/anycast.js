// Anycast: choose the model by device state and task class, not by memory.
//
//   node tools/anycast.js "разбери акт 216-Н"     which model to use
//   node tools/anycast.js --json "акт"            JSON for scripts
//   node tools/anycast.js trust [--accept]        посмотреть и принять ключ устройства
//
// SSH к устройству идёт строго по известному ключу: StrictHostKeyChecking=yes и свой
// known_hosts (probe.knownHosts, по умолчанию data/known_hosts). Чужой или изменившийся
// ключ — отказ с объяснением, а не «согласимся со всем, что ответит». Раньше стояло
// StrictHostKeyChecking=no с пустым known_hosts: любая подмена устройства прошла бы молча.
//
// Config: config.json in repo root.
//   probe.host       device to poll over ssh (empty = no probe, use defaults)
//   probe.sshKey     private key path
//   probe.knownHosts known_hosts file (default data/known_hosts)
//   probe.tempPath   file with millidegrees
//   probe.psCommand  command listing loaded models
//   models.fast      small model for simple tasks
//   models.deep      large model for complex tasks
//   thresholds.hot / warm / coolWait

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CFG = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  } catch (e) {
    return {};
  }
})();

const probe = CFG.probe || {};
const models = CFG.models || { fast: 'llama3.1:8b', deep: 'qwen3:30b' };
const th = CFG.thresholds || { hot: 85, warm: 75, coolWait: 120 };

function knownHosts() {
  return probe.knownHosts ? String(probe.knownHosts) : path.join(ROOT, 'data', 'known_hosts');
}

// почему ssh не пустил — от этого зависит, что сказать человеку
function classify(err) {
  const e = String(err || '');
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|no .{0,30}host key is known|no matching host key|Проверка ключа хоста|изменился ключ/i.test(e)) return 'untrusted';
  if (/Permission denied|Too many authentication failures|no such identity|Отказано в доступе/i.test(e)) return 'auth';
  return 'unreachable';
}

function sshRaw(cmd) {
  if (!probe.host) return { ok: false, state: 'noprobe', out: '', err: '' };
  const a = [
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UserKnownHostsFile=' + knownHosts(),
    '-o', 'BatchMode=yes',
    '-o', 'LogLevel=ERROR',
    '-o', 'ConnectTimeout=6',
  ];
  if (probe.sshKey) a.unshift('-i', probe.sshKey);
  a.push('root@' + probe.host, cmd);
  try {
    const out = execFileSync('ssh', a, { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, state: 'ok', out: String(out || '').trim(), err: '' };
  } catch (e) {
    const err = String((e.stderr && e.stderr.toString()) || e.message || '');
    return { ok: false, state: classify(err), out: String(e.stdout || ''), err };
  }
}

function state() {
  if (!probe.host) return { online: null, temp: null, busy: '', error: 'noprobe' };
  const r = sshRaw('cat ' + (probe.tempPath || '/sys/class/thermal/thermal_zone0/temp'));
  if (!r.ok) return { online: false, temp: null, busy: '', error: r.state };
  const temp = Math.round(Number(r.out) / 1000);
  const ps = probe.psCommand ? sshRaw(probe.psCommand) : { ok: false, out: '' };
  const busy = ps.ok && ps.out && new RegExp(models.deep.split(':')[0], 'i').test(ps.out) ? 'deep' : ps.ok && ps.out ? 'fast' : '';
  return { online: true, temp, busy, error: '' };
}

function decide(task, st) {
  const complex = /акт|смет|дефект|документ|разбер|анализ|сверь|реестр|отчёт|отчет|report|document|analy/i.test(task);
  if (st.online === false) {
    if (st.error === 'untrusted') {
      return { model: '', wait: th.coolWait, reason: 'host key unknown or changed — check and add it: node tools/anycast.js trust' };
    }
    if (st.error === 'auth') {
      return { model: '', wait: th.coolWait, reason: 'key rejected — check probe.sshKey' };
    }
    return { model: '', wait: th.coolWait, reason: 'device unreachable — queue the task' };
  }
  if (st.temp != null && st.temp >= th.hot) return { model: models.fast, wait: th.coolWait, reason: 'device ' + st.temp + 'C — cool down first' };
  if (st.temp != null && st.temp >= th.warm) return { model: models.fast, wait: 0, reason: 'device ' + st.temp + 'C — small model only' };
  if (complex) return { model: models.deep, wait: 0, reason: 'complex task, ' + (st.temp != null ? st.temp + 'C' : 'no probe') + ' — deep model' };
  return { model: models.fast, wait: 0, reason: 'simple task — fast model' };
}

// Ключ устройства принимается руками: сначала отпечатки, потом --accept.
// Автоматически не доверяем никому — иначе смысл known_hosts теряется.
function trust(args) {
  if (!probe.host) {
    console.log('probe.host не задан в config.json — принимать нечего');
    return 2;
  }
  const accept = args.includes('--accept');
  let scan = '';
  try {
    scan = execFileSync('ssh-keyscan', ['-T', '6', probe.host], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {
    console.log('ssh-keyscan не сработал: ' + String(e.message || '').split('\n')[0]);
    return 2;
  }
  const lines = String(scan || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) {
    console.log('ключи не получены — устройство молчит: ' + probe.host);
    return 2;
  }
  const tmp = path.join(ROOT, 'data', 'keyscan_' + Date.now() + '.tmp');
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
  let prints = '';
  try {
    prints = execFileSync('ssh-keygen', ['-lf', tmp], { encoding: 'utf8', timeout: 20000 });
  } catch (e) {
    prints = lines.join('\n');
  }
  try { fs.unlinkSync(tmp); } catch (e) {}
  console.log('ключи устройства ' + probe.host + ':');
  console.log(String(prints || '').trim());
  console.log('файл ключей: ' + knownHosts());
  if (!accept) {
    console.log('');
    console.log('сверь отпечатки с тем, что знаешь об устройстве, и повтори с --accept');
    return 0;
  }
  const file = knownHosts();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let kept = [];
  try {
    kept = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.split(' ')[0].split(',').includes(probe.host));
  } catch (e) {}
  fs.writeFileSync(file, kept.concat(lines).join('\n') + '\n', 'utf8');
  console.log('принято ключей: ' + lines.length + ' · записано в ' + file);
  return 0;
}

function main() {
  const rest = process.argv.slice(2);
  if ((rest[0] || '').toLowerCase() === 'trust') return trust(rest.slice(1));

  const json = rest.includes('--json');
  const task = rest.filter((a) => a !== '--json').join(' ').trim();
  if (!task) {
    console.log('usage: node tools/anycast.js "task text" | trust [--accept]');
    return 2;
  }
  const st = state();
  const d = decide(task, st);

  if (json) {
    console.log(JSON.stringify({ task, model: d.model, wait: d.wait, reason: d.reason, temp: st.temp, error: st.error }));
  } else {
    console.log('model:   ' + (d.model || '— queue'));
    console.log('reason:  ' + d.reason);
    if (d.wait) console.log('wait:    ' + d.wait + ' s');
    console.log('device:  ' + (st.online === null ? 'no probe configured' : st.online ? st.temp + ' °C' : st.error || 'unreachable'));
  }
  return d.model ? 0 : 3;
}

module.exports = { decide, classify, state, knownHosts };

if (require.main === module) process.exit(main());
