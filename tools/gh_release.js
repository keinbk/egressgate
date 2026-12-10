// Релиз на GitHub с русским текстом — без «???» из-за кодировки.
//
//   node tools/gh_release.js --list                     что уже опубликовано
//   node tools/gh_release.js --check                    искать битые тексты (???)
//   node tools/gh_release.js v0.42.0 "заголовок" "описание"
//
// Почему отдельный инструмент: PowerShell 5.1 отправляет тело запроса в кодировке
// Windows-1251/ASCII, и кириллица превращается в «?????» прямо в интерфейсе GitHub.
// Здесь тело — байты UTF-8, а после публикации проверяется, что русский текст цел.
//
// Токен: переменная GITHUB_TOKEN или vault (~/.dsh/vault/secrets.json).

const fs = require('fs');
const path = require('path');
const os = require('os');

const REPO = process.env.GH_REPO || 'keinbk/egressgate';

function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const file = path.join(os.homedir(), '.dsh', 'vault', 'secrets.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j.GITHUB_TOKEN || '';
  } catch (e) {
    return '';
  }
}

async function api(url, opts) {
  const t = token();
  if (!t) throw new Error('нет GITHUB_TOKEN и vault недоступен');
  // таймаут обязателен: без него запрос может висеть бесконечно (так и было 10.12)
  const r = await fetch('https://api.github.com' + url, {
    signal: AbortSignal.timeout(20000),
    ...opts,
    headers: {
      Authorization: 'token ' + t,
      'User-Agent': 'egressgate-release',
      'Content-Type': 'application/json; charset=utf-8',
      ...((opts && opts.headers) || {}),
    },
  });
  const body = await r.text();
  if (!r.ok) throw new Error(r.status + ' ' + body.slice(0, 200));
  return body ? JSON.parse(body) : null;
}

const broken = (s) => /\?{3,}/.test(String(s || ''));

(async () => {
  const args = process.argv.slice(2);
  const mode = args[0] || '';

  if (mode === '--list' || mode === '--check') {
    const list = await api('/repos/' + REPO + '/releases?per_page=100');
    let bad = 0;
    for (const rel of list) {
      const isBad = broken(rel.name) || broken(rel.body);
      if (isBad) bad += 1;
      const mark = isBad ? '✗' : '✓';
      console.log(mark + ' ' + rel.tag_name.padEnd(10) + ' ' + String(rel.name || '').slice(0, 80));
    }
    console.log('\nвсего релизов: ' + list.length + ' · с битым текстом: ' + bad);
    process.exit(mode === '--check' && bad ? 1 : 0);
  }

  const tag = mode;
  const name = args[1] || tag;
  const body = args[2] || '';
  if (!tag) {
    console.log('нужно: node tools/gh_release.js v0.42.0 "name" "body" | --list | --check');
    process.exit(2);
  }

  const list = await api('/repos/' + REPO + '/releases?per_page=100');
  const existing = list.find((r) => r.tag_name === tag);
  const payload = JSON.stringify({ tag_name: tag, name, body, draft: false, prerelease: false });
  const rel = existing
    ? await api('/repos/' + REPO + '/releases/' + existing.id, { method: 'PATCH', body: payload })
    : await api('/repos/' + REPO + '/releases', { method: 'POST', body: payload });

  if (broken(rel.name) || broken(rel.body)) {
    console.log('❌ GitHub снова получил «???» — проверь кодировку тела');
    process.exit(1);
  }
  console.log((existing ? 'обновлён' : 'создан') + ' релиз ' + rel.tag_name + ': ' + rel.name);
  console.log(rel.html_url);
})().catch((e) => {
  console.log('ошибка: ' + e.message);
  process.exit(1);
});
