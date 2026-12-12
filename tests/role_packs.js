// Проверка шаблонов ролей: сметчик и закупщик получают разные правила и права.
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
  check('пакеты валидны', v.code === 0 && /проблем 0/.test(v.out), v.out.split('\n')[0]);

  const est = JSON.parse(run(['bundle', 'estimator', '--json']).out);
  const buy = JSON.parse(run(['bundle', 'buyer', '--json']).out);

  check('сметчик получает сметные права', est.rights.includes('estimates:write') && !est.rights.includes('suppliers:read'), est.rights.join(','));
  check('сметчик получает формулу и проверки сметы', est.rules.some((r) => /себестоимость × 1,4/.test(r.text)) && est.checks.includes('smeta_check'), 'правил ' + est.rules.length);
  check('закупщик получает поставщиков и свежесть цен', buy.rights.includes('suppliers:read') && buy.rules.some((r) => /ссылк.*дата/.test(r.text)), buy.rights.join(','));
  check('закупщик не получает сметных прав', !buy.rights.some((r) => /estimates:write|sign:estimates/.test(r)), buy.rights.join(','));
  check('закупщику не уходит формула смет', !buy.rules.some((r) => /себестоимость × 1,4/.test(r.text)), 'проверено');
  check('общие правила есть у обоих', est.rules.some((r) => r.id === 'C-1') && buy.rules.some((r) => r.id === 'C-1'), 'C-1');

  const mr = run(['bundle', 'buyer', '--json']);
  check('у закупщика свои маршруты', /цен|поставщик/.test(buy.routes.join(',')) && !/смет/.test(buy.routes.join(',')), buy.routes.join(','));

  // битый пакет: неизвестное право и маска ловятся валидатором
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'role-pack-'));
  fs.mkdirSync(path.join(dir, 'role_packs'), { recursive: true });
  for (const f of ['common.json', 'estimator.json', 'buyer.json']) {
    fs.copyFileSync(path.join(ROOT, 'role_packs', f), path.join(dir, 'role_packs', f));
  }
  const bad = JSON.parse(fs.readFileSync(path.join(dir, 'role_packs', 'buyer.json'), 'utf8'));
  bad.rights.push('magic:admin');
  bad.rules.push({ id: 'B-X', mask: 7, tag: 'prices', text: 'Плохая маска.' });
  fs.writeFileSync(path.join(dir, 'role_packs', 'buyer.json'), JSON.stringify(bad, null, 1), 'utf8');
  const badRes = run(['validate'], { ROLE_PACKS_DIR: path.join(dir, 'role_packs') });
  check('валидатор ловит неизвестное право и маску', badRes.code === 1 && /magic:admin/.test(badRes.out) && /маска 7/.test(badRes.out), badRes.out.split('\n')[1] || '');
  fs.rmSync(dir, { recursive: true, force: true });

  const okAll = results.every(Boolean);
  console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
  if (!okAll) process.exit(1);
  console.log('роли: у сметчика форма и проверки, у закупщика поставщики и API');
})();
