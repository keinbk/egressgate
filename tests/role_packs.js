// Проверка профилей агентов: сметчик и закупщик получают разные правила,
// коэффициенты, поставщиков и интеграции; хеш профиля меняется при правке.
// Запуск: node tests/role_packs.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'role_pack.js');
const results = [];
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
function run(args, env) {
  try {
    const out = execFileSync(process.execPath, [TOOL].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, ...(env || {}) } });
    return { code: 0, out: String(out || '') };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

(async () => {
  const v = run(['validate']);
  check('профили валидны', v.code === 0 && /проблем 0/.test(v.out), v.out.split('\n')[0]);

  const est = JSON.parse(run(['bundle', 'estimator', '--json']).out);
  const buy = JSON.parse(run(['bundle', 'buyer', '--json']).out);

  check('у профиля есть версия и хеш', est.version === 1 && /^[0-9a-f]{16}$/.test(est.profile_hash), 'хеш ' + est.profile_hash);
  check('сметчик получает сметные права', est.rights.includes('estimates:write') && !est.rights.includes('suppliers:read'), est.rights.join(','));
  check('сметчик получает коэффициенты с условиями', est.coefficients.length === 2 && est.coefficients.every((c) => c.conditions && typeof c.value === 'number'), 'коэф ' + est.coefficients.length);
  check('у коэффициента есть источник и подтверждение', est.coefficients.some((c) => c.source && c.requires_confirmation === true), 'ok');
  check('закупщик получает поставщиков и интеграции', buy.suppliers.length === 2 && buy.integrations.length === 2, 'поставщиков ' + buy.suppliers.length);
  check('секреты только ссылками', buy.integrations.every((i) => !i.secret_ref || /^(vault|env):/.test(i.secret_ref)), buy.integrations.map((i) => i.secret_ref).join(','));
  check('закупщик не получает сметных прав и формулы', !buy.rights.some((r) => /estimates:write|sign:estimates/.test(r)) && !buy.rules.some((r) => /себестоимость × 1,4/.test(r.text)), 'ok');
  check('общие правила есть у обоих', est.rules.some((r) => r.id === 'C-1') && buy.rules.some((r) => r.id === 'C-1'), 'C-1');

  // хеш меняется, если поправить коэффициент
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-'));
  fs.cpSync(path.join(ROOT, 'profiles'), path.join(dir, 'profiles'), { recursive: true });
  const coefFile = path.join(dir, 'profiles', 'estimator', 'coefficients', 'coefficients.json');
  const coefs = JSON.parse(fs.readFileSync(coefFile, 'utf8'));
  coefs[0].value = 1.2;
  fs.writeFileSync(coefFile, JSON.stringify(coefs, null, 1), 'utf8');
  const est2 = JSON.parse(run(['bundle', 'estimator', '--json'], { ROLE_PACKS_DIR: path.join(dir, 'profiles') }).out);
  check('правка коэффициента меняет хеш профиля', est2.profile_hash !== est.profile_hash, est.profile_hash + ' → ' + est2.profile_hash);

  // битый профиль: неизвестное право, коэффициент без условий, секрет значением
  const badProfile = path.join(dir, 'profiles', 'buyer', 'profile.json');
  const bp = JSON.parse(fs.readFileSync(badProfile, 'utf8'));
  bp.rights.push('magic:admin');
  fs.writeFileSync(badProfile, JSON.stringify(bp, null, 1), 'utf8');
  const coefBad = path.join(dir, 'profiles', 'estimator', 'coefficients', 'coefficients.json');
  const cb = JSON.parse(fs.readFileSync(coefBad, 'utf8'));
  cb[0].conditions = null;
  fs.writeFileSync(coefBad, JSON.stringify(cb, null, 1), 'utf8');
  const provBad = path.join(dir, 'profiles', 'buyer', 'integrations', 'providers.json');
  const pb = JSON.parse(fs.readFileSync(provBad, 'utf8'));
  pb[0].secret_ref = 'sk-live-12345';
  fs.writeFileSync(provBad, JSON.stringify(pb, null, 1), 'utf8');
  const bad = run(['validate'], { ROLE_PACKS_DIR: path.join(dir, 'profiles') });
  check('валидатор ловит право, условия и секрет', bad.code === 1 && /magic:admin/.test(bad.out) && /нет условий/.test(bad.out) && /vault:\/env:/.test(bad.out), bad.out.split('\n').slice(1, 3).join(' | '));
  fs.rmSync(dir, { recursive: true, force: true });

  // снимок контекста записывает профиль и его хеш
  const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-profile-'));
  const ctxOut = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'context.js'), 'assemble', 'сделай смету по акту', '--profile', 'estimator'],
    { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env, EGRESSGATE_DATA: snapDir } });
  const snap = JSON.parse(fs.readFileSync(path.join(snapDir, 'context', 'latest.json'), 'utf8'));
  check('снимок хранит профиль и хеш', snap.profile && snap.profile.id === 'estimator' && snap.profile.profile_hash === est.profile_hash, (snap.profile && snap.profile.profile_hash) || 'нет');
  check('в снимке есть версии коэффициентов', snap.profile && snap.profile.coefficients.length === 2 && snap.profile.coefficients.every((c) => c.id && c.version), JSON.stringify(snap.profile && snap.profile.coefficients));
  fs.rmSync(snapDir, { recursive: true, force: true });

  // битый профиль роли — поломка, а не «профиля нет» (аудит 13.12.2026, #134):
  // иначе агент молча остаётся без правил, а сертификат ссылается на «пустой» профиль
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-broken-'));
    fs.mkdirSync(path.join(tmp, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'broken', 'profile.json'), '{ это не json', 'utf8');
    const probe = execFileSync(process.execPath, ['-e',
      "const p=require('" + path.join(ROOT, 'tools', 'role_pack.js').replace(/\\/g, '/') + "');"
      + "const r=p.pack('broken');console.log(JSON.stringify({r:r===null,why:p.lastError()}))"],
    { encoding: 'utf8', cwd: ROOT, env: { ...process.env, ROLE_PACKS_DIR: tmp } });
    let d = null;
    try { d = JSON.parse(String(probe).trim().split('\n').pop()); } catch (e) { d = null; }
    check('битый профиль роли виден как поломка', Boolean(d && d.r === true && /не читается/.test(String(d.why))), d ? String(d.why).slice(0, 40) : 'нет ответа');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('профили: правила, коэффициенты и поставщики под роль, хеш профиля меняется');
})();
