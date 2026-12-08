// Anycast: choose the model by device state and task class, not by memory.
//
//   node tools/anycast.js "разбери акт 216-Н"     which model to use
//   node tools/anycast.js --json "акт"            JSON for scripts
//
// Config: config.json in repo root.
//   probe.host      device to poll over ssh (empty = no probe, use defaults)
//   probe.sshKey    private key path
//   probe.tempPath  file with millidegrees
//   probe.psCommand command listing loaded models
//   models.fast     small model for simple tasks
//   models.deep     large model for complex tasks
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

function args() {
  const rest = process.argv.slice(2);
  return { json: rest.includes('--json'), task: rest.filter((a) => a !== '--json').join(' ').trim() };
}

function ssh(cmd) {
  if (!probe.host) return '';
  const a = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=6'];
  if (probe.sshKey) a.unshift('-i', probe.sshKey);
  a.push('root@' + probe.host, cmd);
  try {
    return execFileSync('ssh', a, { encoding: 'utf8', timeout: 20000 }).trim();
  } catch (e) {
    return '';
  }
}

function state() {
  if (!probe.host) return { online: null, temp: null, busy: '' };
  const raw = ssh('cat ' + (probe.tempPath || '/sys/class/thermal/thermal_zone0/temp'));
  if (!raw) return { online: false, temp: null, busy: '' };
  const temp = Math.round(Number(raw) / 1000);
  const ps = probe.psCommand ? ssh(probe.psCommand) : '';
  const busy = ps && new RegExp(models.deep.split(':')[0], 'i').test(ps) ? 'deep' : ps ? 'fast' : '';
  return { online: true, temp, busy };
}

function decide(task, st) {
  const complex = /акт|смет|дефект|документ|разбер|анализ|сверь|реестр|отчёт|отчет|report|document|analy/i.test(task);
  if (st.online === false) return { model: '', wait: th.coolWait, reason: 'device unreachable — queue the task' };
  if (st.temp != null && st.temp >= th.hot) return { model: models.fast, wait: th.coolWait, reason: 'device ' + st.temp + 'C — cool down first' };
  if (st.temp != null && st.temp >= th.warm) return { model: models.fast, wait: 0, reason: 'device ' + st.temp + 'C — small model only' };
  if (complex) return { model: models.deep, wait: 0, reason: 'complex task, ' + (st.temp != null ? st.temp + 'C' : 'no probe') + ' — deep model' };
  return { model: models.fast, wait: 0, reason: 'simple task — fast model' };
}

const { json, task } = args();
if (!task) {
  console.log('usage: node tools/anycast.js "task text"');
  process.exit(2);
}
const st = state();
const d = decide(task, st);

if (json) {
  console.log(JSON.stringify({ task, model: d.model, wait: d.wait, reason: d.reason, temp: st.temp }));
} else {
  console.log('model:   ' + (d.model || '— queue'));
  console.log('reason:  ' + d.reason);
  if (d.wait) console.log('wait:    ' + d.wait + ' s');
  console.log('device:  ' + (st.online === null ? 'no probe configured' : st.online ? st.temp + ' °C' : 'unreachable'));
}
process.exit(d.model ? 0 : 3);
