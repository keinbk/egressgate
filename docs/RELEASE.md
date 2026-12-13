# Манифест релиза — наш формат (egress.release/1)

Тег в git говорит «вот коммит». Манифест релиза говорит «вот версия, коммит, файлы с
хешами и ключ, которым это подписано» — и проверяется **офлайн**, без сети и без gh.

Формат свой: schema `egress.release/1`, подпись нашим порядком (`lib/canon`).
Чужим спецификациям не соответствуем; GitHub-аттестация — отдельный необязательный шаг.

## Поля

```
schema        "egress.release/1"
version       версия из package.json или --version
commit        полный хеш HEAD
tag           тег, если HEAD помечен (иначе пусто)
clean         рабочее дерево было чистым на момент сборки
created_at    время, RFC 3339 UTC
files[]       { file, sha256, size } — package.json, CHANGELOG.md, README.md и то,
              что добавили флагом --file (можно приложить архив исходников)
gate          { key } — отпечаток ключа системы
signature     ed25519, base64
signed_by     "система"
```

## Команды

```
node tools/release_attest.js make [--version 0.78.0] [--tag v0.78.0] [--out release.json]
node tools/release_attest.js verify release.json [--dir <каталог>]
node tools/release_attest.js show release.json
node tools/release_attest.js attest release.json      GitHub-аттестация, если gh есть
```

Если нужен архив исходников именно коммита: `--archive dist/source.zip` (собирается
`git archive HEAD`, без сети и без npm). Без gh команда `attest` честно отвечает
«не сделана» и возвращает код 3 — манифест при этом уже подписан и проверяется офлайн.

## Проверка

```
tools/release_attest.js verify release.json
```

Сверяет подпись, затем пересчитывает хеши файлов. Отказ, если подпись не сходится
(манифест правили) или файл подменён — код 5.

## Чего это не делает

```
не публикует релиз      публикация — отдельно (gh_release.js, тег, CI)
не заменяет CI          это доказательство того, что выпущено, а не сборка
не прячет версию        версия и коммит видны в манифесте, как и в package.json
```
