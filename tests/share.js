// Шлюз обмена файлами: ящики, атомарная укладка, взял-обработал-вернул.
//
//   node tests/share.js
//
// Проверяем то, без чего обмен между машинами ломается: файл появляется целиком
// (не половиной), чужой не берёт его дважды, результат приходит в нужный ящик,
// журнал показывает кто что сделал.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'share-test-'));
const ENV = { ...process.env, EGRESSGATE_DATA: path.join(TMP, 'data') };
const results = [];

function run(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'share.js')].concat(args), { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: ENV });
    return { code: 0, out: String(out || '').trim() };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, out: (String(e.stdout || '') + String(e.stderr || '')).trim() };
  }
}
function check(name, ok, detail) {
  results.push(Boolean(ok));
  console.log((ok ? '✓ ' : '✗ ') + name + (detail ? ' — ' + detail : ''));
}
const SHARE = path.join(TMP, 'data', 'share');

const init = run(['init']);
check('шлюз создаёт ящики', init.code === 0 && fs.existsSync(path.join(SHARE, 'inbox', 'est')), init.out.split('\n')[0]);

const act = path.join(TMP, 'акт.pdf');
fs.writeFileSync(act, '%PDF-1.4 тестовый акт\n', 'utf8');
const put = run(['put', '--to', 'est', '--kind', 'act', '--file', act, '--from', 'owner']);
const id = (put.out.match(/положено: (\S+)/) || [])[1] || '';
check('файл лёг в ящик целиком', put.code === 0 && Boolean(id) && fs.readdirSync(path.join(SHARE, 'inbox', 'est')).length === 1, put.out.trim().slice(0, 60));

const take = run(['take', '--box', 'est', '--worker', 'est-1']);
let got = null;
try { got = JSON.parse(take.out.split('\n').filter(Boolean).pop()); } catch (e) { got = null; }
check('сметчик взял файл и видит, что это акт', Boolean(got && got.kind === 'act' && got.sha256 && got.path), got ? got.kind : 'нет');
const again = run(['take', '--box', 'est', '--worker', 'est-2']);
check('второй не берёт тот же файл', /нет файлов/.test(again.out), again.out.trim().slice(0, 40));

// сметчик кладёт акт в ящик цеха
const toAsus = run(['put', '--to', 'asus', '--kind', 'act', '--file', act, '--from', 'est']);
check('акт переложен в ящик цеха', toAsus.code === 0 && fs.readdirSync(path.join(SHARE, 'inbox', 'asus')).length === 1, toAsus.out.trim().slice(0, 60));
const asusTake = run(['take', '--box', 'asus', '--worker', 'asus-1']);
let asusFile = null;
try { asusFile = JSON.parse(asusTake.out.split('\n').filter(Boolean).pop()); } catch (e) { asusFile = null; }
check('цех взял акт', Boolean(asusFile && asusFile.id), asusFile ? asusFile.id : 'нет');

const parsed = path.join(TMP, 'разбор.json');
fs.writeFileSync(parsed, JSON.stringify({ ok: true, positions: [{ no: 1, name: 'Вентилятор', qty: 2, unit: 'шт' }] }), 'utf8');
const done = run(['done', asusFile.id, '--to', 'est', '--result', parsed]);
check('результат вернулся сметчику', done.code === 0 && fs.readdirSync(path.join(SHARE, 'inbox', 'est')).length === 1, done.out.trim().slice(0, 60));
const back = run(['take', '--box', 'est', '--worker', 'est-1']);
let backFile = null;
try { backFile = JSON.parse(back.out.split('\n').filter(Boolean).pop()); } catch (e) { backFile = null; }
check('сметчик забрал разбор', Boolean(backFile && backFile.kind === 'act_result'), backFile ? backFile.kind : 'нет');

const st = run(['status']);
check('журнал показывает состояние', /файлов в журнале/.test(st.out) && /inbox\/est/.test(st.out), st.out.split('\n').slice(1, 2)[0]);
const manifest = fs.readFileSync(path.join(SHARE, 'manifest.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
check('в манифесте видно кто взял и что вернул', manifest.some((r) => r.status === 'taken' && r.worker === 'est-1') && manifest.some((r) => r.status === 'done'), 'записей ' + manifest.length);
check('оригинал ушёл в архив', fs.existsSync(path.join(SHARE, 'done')) && fs.readdirSync(path.join(SHARE, 'done')).length >= 1);

fs.rmSync(TMP, { recursive: true, force: true });
const okAll = results.every(Boolean);
console.log('\nпрошло: ' + results.filter(Boolean).length + ' из ' + results.length);
if (!okAll) process.exit(1);
console.log('шлюз обмена: файл целиком, один берёт, результат в нужный ящик');
