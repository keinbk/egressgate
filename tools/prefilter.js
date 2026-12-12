// Raw: быстрый отсев входящего ДО очереди и разбора.
//
//   node tools/prefilter.js check --text "текст" [--size 12345] [--ext .docx] [--hash abc]
//
// Решает только одно: пропускать дальше или отбросить, и почему.
// Ничего не разбирает, модель не зовёт — поэтому дешёвый и быстрый.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
// каталог данных можно переопределить: примеры и тесты работают во временном каталоге
const DATA = process.env.EGRESSGATE_DATA ? String(process.env.EGRESSGATE_DATA) : path.join(ROOT, 'data');
const SEEN = path.join(DATA, 'prefilter_seen.json');
const ALLOWED = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.jpg', '.jpeg', '.png', '.txt', '.csv', '.json']);
const MAX_MB = 40;
const SPAM = /(unsubscribe|рассылка|вебинар|продвижени|купить базу|seo|крипт|казино)/i;

function loadSeen() {
  try {
    return JSON.parse(fs.readFileSync(SEEN, 'utf8'));
  } catch (e) {
    return {};
  }
}

function saveSeen(s) {
  try {
    fs.mkdirSync(path.dirname(SEEN), { recursive: true });
    fs.writeFileSync(SEEN, JSON.stringify(s, null, 1), 'utf8');
  } catch (e) {}
}

function check({ text = '', size = 0, ext = '', hash = '' }) {
  const reasons = [];
  if (ext && !ALLOWED.has(String(ext).toLowerCase())) {
    return { allow: false, reason: 'тип не разрешён: ' + ext };
  }
  if (size > MAX_MB * 1024 * 1024) {
    return { allow: false, reason: 'слишком большой: ' + Math.round(size / 1048576) + ' МБ' };
  }
  if (size === 0 && ext) {
    reasons.push('пустой файл');
  }
  if (SPAM.test(text)) {
    return { allow: false, reason: 'похоже на рассылку' };
  }
  if (hash) {
    const seen = loadSeen();
    if (seen[hash]) {
      return { allow: false, reason: 'дубликат, уже было ' + (seen[hash].at || '') };
    }
  }
  return { allow: true, reason: reasons.join('; ') || 'ok' };
}

function remember(hash, note) {
  if (!hash) return;
  const seen = loadSeen();
  seen[hash] = { at: new Date().toISOString().slice(0, 16).replace('T', ' '), note: String(note || '').slice(0, 80) };
  saveSeen(seen);
}

module.exports = { check, remember };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : '';
  };
  const payload = {
    text: get('--text'),
    size: Number(get('--size') || 0),
    ext: get('--ext'),
    hash: get('--hash'),
  };
  const res = check(payload);
  console.log(JSON.stringify(res));
  if (res.allow && payload.hash) remember(payload.hash, payload.text.slice(0, 40));
  process.exit(res.allow ? 0 : 1);
}
