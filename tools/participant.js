// Единый паспорт участника сети: agent / service / human.
//
//   node tools/participant.js validate <файл>
//   node tools/participant.js example [agent|service|human]
//   node tools/participant.js fields
//
// Это формальный контракт для внешних исполнителей: identity, type, capabilities,
// profile, endpoint, trust, rights, availability, provenance и общий поток
// request → accept → lease → execute → result → receipt.

const fs = require('fs');
const path = require('path');

const SCHEMA = 'egress.participant/1';
const FLOW = ['request', 'accept', 'lease', 'execute', 'result', 'receipt'];
const TYPES = ['agent', 'service', 'human'];
const TRUST = ['verified', 'unverified'];

function validate(p) {
  const errors = [];
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, errors: ['ожидался объект'] };
  if (p.schema !== SCHEMA) errors.push('schema должен быть ' + SCHEMA);
  const id = p.identity && typeof p.identity === 'object' ? p.identity : null;
  if (!id || typeof id.id !== 'string' || !id.id.trim()) errors.push('identity.id обязателен');
  if (!TYPES.includes(p.type)) errors.push('type: ' + TYPES.join(' | '));
  if (!Array.isArray(p.capabilities) || !p.capabilities.length || p.capabilities.some((x) => typeof x !== 'string' || !x.trim())) {
    errors.push('capabilities: непустой список строк');
  }
  if (typeof p.profile !== 'string' || !p.profile.trim()) errors.push('profile обязателен');
  if (!p.endpoint || (typeof p.endpoint === 'string' && !p.endpoint.trim()) || (typeof p.endpoint === 'object' && !Object.keys(p.endpoint).length)) {
    errors.push('endpoint обязателен');
  }
  if (!TRUST.includes(p.trust)) errors.push('trust: ' + TRUST.join(' | '));
  if (!Array.isArray(p.rights) || p.rights.some((x) => typeof x !== 'string' || !x.trim())) errors.push('rights: список строк');
  if (!p.availability || (typeof p.availability === 'string' && !p.availability.trim()) || (typeof p.availability === 'object' && !Object.keys(p.availability).length)) {
    errors.push('availability обязательна');
  }
  if (!p.provenance || typeof p.provenance !== 'object' || Array.isArray(p.provenance) || !Object.keys(p.provenance).length) {
    errors.push('provenance обязателен');
  }
  if (!Array.isArray(p.flow) || p.flow.join('>') !== FLOW.join('>')) errors.push('flow должен быть: ' + FLOW.join(' → '));
  return { ok: errors.length === 0, errors };
}

function example(type = 'agent') {
  const t = TYPES.includes(type) ? type : 'agent';
  return {
    schema: SCHEMA,
    identity: { id: t + '-example', kind: t, key: '' },
    type: t,
    capabilities: ['example'],
    profile: 'default',
    endpoint: 'local://' + t + '-example',
    trust: 'unverified',
    rights: ['files'],
    availability: { mode: 'online' },
    provenance: { source: 'manual', by: 'owner' },
    flow: FLOW.slice(),
  };
}

function cmdValidate() {
  const file = process.argv[3];
  if (!file) { console.log('нужно: validate <файл>'); return 2; }
  let p;
  try { p = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); } catch (e) {
    console.log('не разобрал ' + file + ': ' + e.message);
    return 2;
  }
  const r = validate(p);
  if (r.ok) { console.log('ОК: участник ' + p.identity.id + ' (' + p.type + ', ' + p.capabilities.length + ' возможностей)'); return 0; }
  console.log('ОТКАЗ:');
  for (const e of r.errors) console.log('  - ' + e);
  return 2;
}

function cmdExample() {
  console.log(JSON.stringify(example((process.argv[3] || 'agent').toLowerCase()), null, 2));
  return 0;
}

function cmdFields() {
  console.log('поля участника: identity, type, capabilities, profile, endpoint, trust, rights, availability, provenance, flow');
  console.log('type: ' + TYPES.join(' | '));
  console.log('flow: ' + FLOW.join(' → '));
  return 0;
}

const cmd = (process.argv[2] || 'fields').toLowerCase();
const map = { validate: cmdValidate, example: cmdExample, fields: cmdFields };
if (!map[cmd]) { console.log('команды: validate | example | fields'); process.exit(2); }
process.exit(map[cmd]());
