// Поставщики для офиса: живой API или местный прайс.
//
// Живую цену спрашивает наш же проверенный узел (supplier_quote.py), а он берёт логику
// из supplier_a_node.py / supplier_b_node.py. Здесь только обёртка: превратить ответ в формат
// офиса и честно сказать, если поставщик не ответил.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function quote(supplier, items, opts) {
  const o = opts || {};
  const tmp = path.join(os.tmpdir(), 'quote-' + process.pid + '-' + Date.now() + '.json');
  fs.writeFileSync(tmp, JSON.stringify(items), 'utf8');
  const args = [path.join(ROOT, 'examples', 'node-python', 'supplier_quote.py'),
    '--supplier', supplier, '--items', '@' + tmp, '--root', ROOT];
  if (o.api) args.push('--api', o.api);
  if (o.index) args.push('--index', o.index);
  if (o.discount) args.push('--discount', String(o.discount));
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
  try {
    const out = execFileSync(PY, args, { cwd: ROOT, encoding: 'utf8', timeout: Number(o.timeout || 90000), env });
    const line = String(out || '').trim().split('\n').filter(Boolean).pop() || '{}';
    const res = JSON.parse(line);
    if (!res.ok) return { ok: false, why: res.why || ('поставщик отказал: ' + res.code), supplier };
    return { ok: true, supplier: res.supplier, mode: res.mode || 'live', positions: res.positions || [], missing: res.missing || [] };
  } catch (e) {
    return { ok: false, why: 'живой запрос не прошёл: ' + (String(e.message || '').slice(0, 120)), supplier };
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch (e) { /* уже нет */ }
  }
}

module.exports = { quote, PY };
